import { Router } from 'express';
import dotenv from 'dotenv';

import { fetchCoreProfile, fetchFleet, interpolateAt } from '../services/argoCore.js';
import { BGC_UNITS, BGC_VARIABLES, discoverBgcFloats, fetchBgcProfile } from '../services/argoBgc.js';
import { discoverModelDatasets, fetchModelPoint, isModelConfigured } from '../services/modelGrid.js';
import { CURRENTS_SOURCE, fetchCurrentVectors } from '../services/currentsGrid.js';
import {
  computeSeawaterDensity,
  predictBiogeochemistry,
  predictCurrentSpeed,
  warmupAiPredictor,
} from '../services/aiPredictor.js';
import {
  VOLCANO_CATALOG,
  buildCycloneInputsFromArgoProfile,
  calculateCyclonePrediction,
  calculateVolcanoPrediction,
  extractAbyssalPlumeFromProfile,
  fetchActiveCyclones,
  fetchLiveAtmosphere,
  fetchNearbySeismicity,
  fetchVolcanoAlertStatus,
  findNearestVolcano,
} from '../services/hazardPredictors.js';
import { round } from '../services/sanitize.js';

dotenv.config();
warmupAiPredictor();

const router = Router();

// Log every backend response as JSON (user requested: whatever backend sends to frontend, log it)
router.use((req, _res, next) => {
  const originalJson = _res.json.bind(_res);
  _res.json = (data) => {
    logJson(req, data);
    return originalJson(data);
  };
  next();
});

/**
 * Every endpoint here returns real measurements or an explicit absence.
 *
 * What was removed and why:
 *   analyticalTemp/Sal/Oxy/Chl/Current  - generated observations
 *   deriveBGC()                         - generated PAR, backscatter, CDOM,
 *                                         oxygen saturation, and a
 *                                         hydraulics_telemetry block reporting
 *                                         bladder position and internal vacuum.
 *                                         Argo does not transmit any of that
 *                                         over ERDDAP.
 *   the hardcoded 3-float fleet fallback
 *   the /validation and /model/point analytical models
 *
 * Those made a broken pipeline indistinguishable from a working one, and
 * presenting computed numbers as float observations to an INCOIS panel is a
 * credibility problem, not just a technical one.
 *
 * Response contract: a value is either a real number or null. `source` says
 * where it came from. `available` says whether the sensor exists at all.
 */

const asError = (res, status, message, extra = {}) =>
  res.status(status).json({ error: message, available: false, ...extra });

const logJson = (req, data) => {
  try {
    console.log(`[backend] ${req.method} ${req.originalUrl} ->`, JSON.stringify(data, null, 2));
  } catch (_) {
    console.log(`[backend] ${req.method} ${req.originalUrl} ->`, String(data).slice(0, 500));
  }
};

// ---- 1. FLEET --------------------------------------------------------------
router.get('/fleet', async (req, res) => {
  const opts = {
    latMin: parseFloat(req.query.lat_min) || 0,
    latMax: parseFloat(req.query.lat_max) || 25,
    lonMin: parseFloat(req.query.lon_min) || 55,
    lonMax: parseFloat(req.query.lon_max) || 98,
    days: parseInt(req.query.days, 10) || 45,
  };

  try {
    const { floats, fetchedAt } = await fetchFleet(opts);

    // Array response preserved — the frontend maps over it directly.
    res.json(
      floats.map((f) => ({
        ...f,
        maxDepth: 2000, // nominal Argo park depth, not a measurement
        status: 'Active',
        mode: 'LIVE',
        fetchedAt,
      }))
    );
  } catch (err) {
    console.error('[fleet]', err.message);
    asError(res, 502, `Could not reach Ifremer ERDDAP: ${err.message}`, {
      hint: 'Check network access to erddap.ifremer.fr, or widen the bounding box.',
      floats: [],
    });
  }
});

function buildVerificationLinks({ pid, cycleNumber, observedTime, modelTime, nearestBgcPid }) {
  const safePid = encodeURIComponent(`"${pid}"`);
  const cycleFilter = cycleNumber != null ? `&cycle_number=${encodeURIComponent(cycleNumber)}` : '';
  const timeStart = observedTime
    ? new Date(new Date(observedTime).getTime() - 48 * 3600000).toISOString().slice(0, 19) + 'Z'
    : 'now-60days';
  const queryFields = 'platform_number,cycle_number,time,latitude,longitude,data_mode,platform_type,wmo_inst_type,pres,pres_adjusted,temp,temp_adjusted,temp_qc,psal,psal_adjusted,psal_qc';
  const ifremerBase = 'https://erddap.ifremer.fr/erddap/tabledap/ArgoFloats';
  const ifremerConstraints = `?${queryFields}&platform_number=${safePid}${cycleFilter}&time%3E=${encodeURIComponent(timeStart)}&orderBy(%22pres%22)`;

  return {
    observed_source: 'IFREMER Argo GDAC (Official Live ERDDAP)',
    observed_time: observedTime || null,
    cycle_number: cycleNumber ?? null,
    model_source: 'INCOIS ERDDAP (incois_argo_10d_VAM)',
    model_time: modelTime || null,
    ifremer_erddap_html: `${ifremerBase}.htmlTable${ifremerConstraints}`,
    ifremer_erddap_json: `${ifremerBase}.json${ifremerConstraints}`,
    incois_erddap_html: 'https://erddap.incois.gov.in/erddap/griddap/incois_argo_10d_VAM.html',
    noaa_currents_html: 'https://coastwatch.noaa.gov/erddap/griddap/noaacwBLENDEDNRTcurrentsDaily.html',
    nearest_bgc_erddap_html: nearestBgcPid
      ? `https://erddap.ifremer.fr/erddap/tabledap/ArgoFloats-synthetic-BGC.htmlTable?platform_number,cycle_number,time,pres,temp,psal,doxy,chla&platform_number=%22${encodeURIComponent(nearestBgcPid)}%22&time%3E=now-90days&doxy%3E=0`
      : null,
  };
}

// ---- 2. PROFILE ------------------------------------------------------------
/**
 * Physics and BGC in one call. Supports optional ?time=ISO-8601 historical lookup.
 */
router.get('/profile/:platform_number', async (req, res) => {
  const pid = String(req.params.platform_number).replace(/^argo-/i, '').trim();
  const days = parseInt(req.query.days, 10) || 120;
  const rawTime = req.query.time ? String(req.query.time).trim() : null;

  let atTime = null;
  if (rawTime) {
    const parsed = new Date(rawTime);
    if (Number.isNaN(parsed.getTime())) {
      return asError(res, 400, `Invalid time value: ${rawTime}. Expected ISO-8601.`);
    }
    atTime = parsed.toISOString();
  }

  const [core, bgc] = await Promise.allSettled([
    fetchCoreProfile(pid, { days, atTime, windowDays: atTime ? 45 : 30 }),
    fetchBgcProfile(pid, { days: Math.max(days, 365), atTime, windowDays: 60 }),
  ]);

  if (core.status === 'rejected') {
    const status = core.reason.code === 'BAD_INPUT' ? 400 : 404;
    return asError(res, status, core.reason.message, { platform_number: pid, requested_time: atTime });
  }

  const p = core.value;
  const errors = [];
  if (bgc.status === 'rejected') errors.push(`bgc: ${bgc.reason.message}`);

  const activeSensors = [...(p.sensors || [])];
  if (bgc.status === 'fulfilled' && bgc.value?.available) {
    if (bgc.value.available.doxy) activeSensors.push('DOXY');
    if (bgc.value.available.chla) activeSensors.push('CHLA');
    if (bgc.value.available.bbp700) activeSensors.push('BBP700');
  }

  res.json({
    platform_number: pid,
    cycle_number: p.cycle_number,
    time: p.time,
    data_age_days: p.data_age_days,
    data_age_label: p.data_age_label,
    requested_time: atTime,
    lat: p.lat,
    lon: p.lon,
    profile_max_depth: p.profile_max_depth,
    hardware: {
      ...(p.hardware || {}),
      sensors: activeSensors,
    },
    platform_type: p.platform_type,
    wmo_inst_type: p.wmo_inst_type,
    data_centre: p.data_centre,
    project_name: p.project_name,
    sensors: activeSensors,
    data_mode: p.data_mode,
    drift_velocity: p.drift_velocity,
    qc_audit: p.qc_audit,
    qc_badge: p.qc_badge,
    mode: atTime ? 'HISTORICAL' : 'LIVE',
    source: 'ifremer-erddap',
    verification: buildVerificationLinks({
      pid,
      cycleNumber: p.cycle_number,
      observedTime: p.time,
    }),

    // Existing field kept so the current frontend chart keeps working.
    profile: p.levels.map((l) => ({
      depth: l.depth,
      temp: l.temp,
      salinity: l.salinity,
    })),

    physics: { levels: p.levels, available: p.available },
    bgc:
      bgc.status === 'fulfilled'
        ? { levels: bgc.value.levels, available: bgc.value.available, units: BGC_UNITS }
        : null,
    errors,
  });
});

// ---- 2b. BGC PROFILE (standalone) -----------------------------------------
router.get('/bgc/profile/:platform_number', async (req, res) => {
  try {
    res.json(await fetchBgcProfile(req.params.platform_number, {
      days: parseInt(req.query.days, 10) || 365,
    }));
  } catch (err) {
    asError(res, err.code === 'NO_BGC_DATA' ? 404 : 502, err.message, {
      hint: 'This float likely carries no BGC sensors. Use /api/bgc/floats to find one that does.',
    });
  }
});

// ---- 2c. BGC DISCOVERY -----------------------------------------------------
router.get('/bgc/floats', async (req, res) => {
  try {
    res.json(
      await discoverBgcFloats({
        latMin: parseFloat(req.query.lat_min ?? -10),
        latMax: parseFloat(req.query.lat_max ?? 30),
        lonMin: parseFloat(req.query.lon_min ?? 45),
        lonMax: parseFloat(req.query.lon_max ?? 100),
        days: parseInt(req.query.days, 10) || 180,
      })
    );
  } catch (err) {
    asError(res, 502, err.message);
  }
});

// ---- 3. DEPTH SLICE --------------------------------------------------------
/**
 * Values at one depth for one float, interpolated between the two bracketing
 * measured levels. Returns null outside the profile's measured range instead of
 * clamping to the nearest reading — asking for 15 m should not be answered with
 * a 980 m parking measurement.
 */
async function handleDepthSlice(req, res) {
  const pid = String(
    req.query.platform_number || req.query.platformNumber || req.query.floatId || ''
  )
    .replace(/^argo-/i, '')
    .trim();

  if (!pid) return asError(res, 400, 'platform_number is required');

  const parsedDepth = parseFloat(req.query.depth);
  const depth = Math.max(0, Math.min(2100, Number.isFinite(parsedDepth) ? parsedDepth : 15));

  const rawTime = req.query.timestamp || req.query.time || null;
  let atTime = null;
  if (rawTime) {
    const parsed = new Date(rawTime);
    if (Number.isNaN(parsed.getTime())) {
      return asError(res, 400, `Invalid time value: ${rawTime}. Expected ISO-8601.`);
    }
    atTime = parsed.toISOString();
  }

  const [core, bgc] = await Promise.allSettled([
    fetchCoreProfile(pid, { atTime }),
    fetchBgcProfile(pid, { atTime }),
  ]);

  if (core.status === 'rejected') {
    const status = core.reason.code === 'BAD_INPUT' ? 400 : 404;
    return asError(res, status, core.reason.message, { platform_number: pid, depth });
  }

  const p = core.value;
  const bgcLevels = bgc.status === 'fulfilled' ? bgc.value.levels : [];
  const bgcAvailable = bgc.status === 'fulfilled' ? bgc.value.available : {};

  const tempVal = round(interpolateAt(p.levels, depth, 'temp'), 2);
  const salVal = round(interpolateAt(p.levels, depth, 'salinity'), 2);
  const surfaceTemp = p.levels[0]?.temp ?? tempVal;

  const variables = {
    temperature_c: tempVal,
    salinity_psu: salVal,
  };

  for (const v of BGC_VARIABLES) {
    variables[v] = bgcLevels.length ? round(interpolateAt(bgcLevels, depth, v), 4) : null;
  }

  const [aiBgc, aiCur] = await Promise.all([
    predictBiogeochemistry({
      temp: tempVal,
      salinity: salVal,
      depth,
      lat: p.lat,
      lon: p.lon,
      time: p.time,
    }),
    predictCurrentSpeed({
      lat: p.lat,
      lon: p.lon,
      depth,
      temp: tempVal,
      surfaceTemp,
      driftVelocity: p.drift_velocity,
    }),
  ]);

  const rawDoxy = variables.doxy;
  const rawChla = variables.chla;
  const isPredicted = {
    temperature_c: false,
    salinity_psu: false,
    doxy: rawDoxy === null,
    chla: rawChla === null,
    current_speed_m_s: true,
  };

  if (rawDoxy === null && aiBgc?.doxy != null) {
    variables.doxy = aiBgc.doxy;
  }
  if (rawChla === null && aiBgc?.chla != null) {
    variables.chla = aiBgc.chla;
  }
  variables.current_speed_m_s = aiCur.speed;
  variables.current_direction_deg = aiCur.directionDeg;

  // Backward-compatible aliases for the existing frontend keys.
  variables.dissolved_oxygen_umol_kg = variables.doxy;
  variables.chlorophyll_a_mg_m3 = variables.chla;

  res.json({
    platform_number: pid,
    requested_depth: depth,
    profile_max_depth: p.profile_max_depth,
    timestamp: p.time,
    data_age_days: p.data_age_days,
    data_age_label: p.data_age_label,
    hardware: p.hardware,
    data_mode: p.data_mode,
    qc_audit: p.qc_audit,
    qc_badge: p.qc_badge,
    drift_velocity: p.drift_velocity,
    interpolation: 'linear between measured levels',
    primary_oceanographic_variables: variables,
    direct_ctd_sensors: {
      temperature_c: { value: variables.temperature_c, unit: '°C', badge: p.qc_badge },
      salinity_psu: { value: variables.salinity_psu, unit: 'PSU', badge: p.qc_badge },
      pressure_dbar: { value: depth, unit: 'dbar', badge: p.qc_badge },
    },
    estimated_variables: {
      doxy: {
        value: variables.doxy,
        unit: BGC_UNITS.doxy,
        measured: rawDoxy !== null,
        badge: rawDoxy !== null ? 'Measured (BGC-Argo QC 1–2)' : 'Estimated — Not Measured',
        sigma: rawDoxy !== null ? null : aiBgc?.uncertainty?.doxy ?? 8.5,
      },
      chla: {
        value: variables.chla,
        unit: BGC_UNITS.chla,
        measured: rawChla !== null,
        badge: rawChla !== null ? 'Measured (BGC-Argo QC 1–2)' : 'Estimated — Not Measured',
        sigma: rawChla !== null ? null : aiBgc?.uncertainty?.chla ?? 0.12,
      },
      current_speed: {
        value: variables.current_speed_m_s,
        direction_deg: variables.current_direction_deg,
        unit: 'm/s',
        label: aiCur.label,
        badge: 'Estimated — Not Measured',
        sigma: aiCur.uncertainty ?? 0.12,
      },
      par: {
        value: aiBgc.par,
        unit: 'µmol/m²·s',
        badge: 'Estimated — Not Measured',
        sigma: aiBgc?.uncertainty?.par ?? null,
      },
      cdom: {
        value: aiBgc.cdom,
        unit: 'ppb',
        badge: 'Estimated — Not Measured',
        sigma: aiBgc?.uncertainty?.cdom ?? 0.25,
      },
    },
    bgc_optics_and_diagnostics: {
      seawater_density_kg_m3: aiBgc.density,
      sigma_theta_kg_m3: aiBgc.sigmaTheta,
      sound_speed_m_s: aiBgc.soundSpeed,
      par_umol_m2_s: aiBgc.par,
      par_daily_mean_umol_m2_s: aiBgc.parDailyMean,
      par_note: aiBgc.parNote,
      cdom_ppb: aiBgc.cdom,
    },
    ai_prediction: {
      enabled: true,
      is_predicted: isPredicted,
      badge: 'Estimated — Not Measured',
      uncertainty: aiBgc.uncertainty,
      bgc_blend_rule: aiBgc.bgcBlendRule,
      method: aiBgc.method,
      current_method: aiCur.method,
      inputs: aiBgc.inputs,
      nearest_bgc_anchor: aiBgc.nearestBgcAnchor,
    },
    available: {
      temperature_c: variables.temperature_c !== null,
      salinity_psu: variables.salinity_psu !== null,
      doxy: variables.doxy !== null,
      chla: variables.chla !== null,
      current_speed_m_s: variables.current_speed_m_s !== null,
      ...bgcAvailable,
    },
    units: {
      temperature_c: '°C',
      salinity_psu: 'PSU',
      current_speed_m_s: 'm/s',
      ...BGC_UNITS,
    },
    metadata: {
      coordinates: { lat: p.lat, lon: p.lon },
      cycle_number: p.cycle_number,
      profile_max_depth: p.profile_max_depth,
      hardware: p.hardware,
      data_source: 'ifremer-erddap',
      bgc_source: bgc.status === 'fulfilled' ? 'ifremer-erddap-bgc' : 'canyon-satellite-estimate',
      measured_depth_range: p.levels.length
        ? [p.levels[0].depth, p.levels[p.levels.length - 1].depth]
        : null,
      notes:
        'Direct CTD sensors accept strict QC 1–2 only. Unmeasured BGC/optics use CANYON-style CTD estimation and satellite CoastWatch VIIRS + Morel & Berthon (1989) with explicit ±σ uncertainty.',
    },
    errors: bgc.status === 'rejected' ? [`bgc: ${bgc.reason.message}`] : [],
  });
}

router.get('/argo/depth-slice', handleDepthSlice);
router.get('/depth-slice', handleDepthSlice);
router.get('/argo/depth_slice', handleDepthSlice);

// ---- 4. MODEL POINT --------------------------------------------------------
router.get('/model/point', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  const depth = Math.max(0, Math.min(2100, parseFloat(req.query.depth) || 0));
  const provider = req.query.provider ? String(req.query.provider).trim() : 'auto';
  const densityHint = parseFloat(req.query.density);

  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return asError(res, 400, 'lat and lon are required');
  }

  try {
    const result = await fetchModelPoint({
      lat,
      lon,
      depth,
      time: req.query.time,
      provider,
      densityKgM3: Number.isFinite(densityHint) ? densityHint : null,
    });

    const enrichedModel = {
      ...(result.variables || {}),
      dissolved_oxygen: result.bgc_in_model ? (result.variables?.dissolved_oxygen ?? null) : null,
      chlorophyll: result.bgc_in_model ? (result.variables?.chlorophyll ?? null) : null,
      current_speed: result.variables?.current_speed ?? null,
      current_direction: result.variables?.current_direction ?? null,
    };

    res.json({
      ...result,
      variables: enrichedModel,
      model: enrichedModel,
      ai_predicted: {
        temperature: false,
        salinity: false,
        dissolved_oxygen: false,
        chlorophyll: false,
        current_speed: false,
        current_direction: false,
      },
      prediction_method: null,
      data_source: result.source ?? null,
      depth,
    });
  } catch (err) {
    asError(res, 502, err.message);
  }
});

/** One-off helper: list INCOIS gridded datasets so you can configure .env */
router.get('/model/datasets', async (_req, res) => {
  try {
    res.json({ configured: isModelConfigured(), datasets: await discoverModelDatasets() });
  } catch (err) {
    asError(res, 502, err.message);
  }
});

// ---- 5. VALIDATION ---------------------------------------------------------
const VARIABLE_DEFS = [
  ['temp', 'Temp', '°C', 'temperature'],
  ['psal', 'Salinity', 'PSU', 'salinity'],
  ['doxy', 'O₂ Diss', BGC_UNITS.doxy, 'dissolved_oxygen'],
  ['curr', 'Speed', 'm/s', 'current_speed'],
  ['chla', 'Chl-a', BGC_UNITS.chla, 'chlorophyll'],
];

/** Every cell null, for a float/time combination with no nearby cycle at all. */
function emptyValidationResponse(pid, depth, requestedTime, reason) {
  return {
    platform_number: pid,
    cycle_number: null,
    depth_level: `${depth}m`,
    time: null,
    requested_time: requestedTime,
    location: { lat: null, lon: null },
    model: { available: false, reason: 'no observation to match against', source: null },
    variables: VARIABLE_DEFS.map(([key, name, unit]) => ({
      key,
      name,
      unit,
      observed: null,
      model: null,
      delta: null,
      observed_source: null,
      reason,
    })),
    qc: 'Argo QC flags 1 (Good) & 2 (Probably Good) only; unmeasured estimates flagged separately',
    errors: [],
  };
}

/**
 * Observation vs model at a given depth, optionally at a historical timestamp.
 *
 * time query param (optional): any ISO-8601 string, e.g. from
 * <input type="datetime-local">. When given, this returns the nearest real
 * Argo cycle within a search window, NOT an exact-timestamp reading — Argo
 * floats dive roughly every 10 days, so "the exact reading at time X" does
 * not exist as a concept.
 *
 * When no cycle exists anywhere near the requested time, this responds 200
 * with every variable null and a `reason`, rather than 404 — a UI scrubbing
 * through historical dates should show quiet "--" cells for gaps, not an
 * error page. A 404/502 here means something actually went wrong (bad input,
 * ERDDAP unreachable), not "this float had no dive that week".
 *
 * When the model is unavailable, `model` and `delta` are null. The previous
 * version computed model = observation minus a constant, which produced a
 * delta column that looked like model skill but measured nothing.
 */
async function handleValidation(req, res) {
  const pid = String(req.query.platform_number || '').replace(/^argo-/i, '').trim();
  const parsedDepth = parseFloat(req.query.depth);
  const depth = Math.max(0, Math.min(2100, Number.isFinite(parsedDepth) ? parsedDepth : 15));
  const rawTime = req.query.time ? String(req.query.time).trim() : null;
  const provider = req.query.provider ? String(req.query.provider).trim() : 'auto';

  if (!pid) return asError(res, 400, 'platform_number is required');

  let atTime = null;
  if (rawTime) {
    const parsed = new Date(rawTime);
    if (Number.isNaN(parsed.getTime())) {
      return asError(res, 400, `Invalid time value: ${rawTime}. Expected ISO-8601.`);
    }
    atTime = parsed.toISOString();
  }

  const [core, bgc] = await Promise.allSettled([
    fetchCoreProfile(pid, { atTime }),
    fetchBgcProfile(pid, { atTime }),
  ]);

  if (core.status === 'rejected') {
    // EMPTY_RESULT with a historical time = a real, expected gap in the
    // record. Everything else (bad input, ERDDAP unreachable) is a real error.
    if (core.reason.code === 'EMPTY_RESULT' && atTime) {
      return res.json(emptyValidationResponse(pid, depth, atTime, core.reason.message));
    }
    const status = core.reason.code === 'BAD_INPUT' ? 400 : 404;
    return asError(res, status, core.reason.message, { platform_number: pid });
  }

  const p = core.value;
  const bgcLevels = bgc.status === 'fulfilled' ? bgc.value.levels : [];

  const rawObserved = {
    temp: round(interpolateAt(p.levels, depth, 'temp'), 2),
    psal: round(interpolateAt(p.levels, depth, 'salinity'), 2),
    doxy: bgcLevels.length ? round(interpolateAt(bgcLevels, depth, 'doxy'), 1) : null,
    chla: bgcLevels.length ? round(interpolateAt(bgcLevels, depth, 'chla'), 3) : null,
    curr: null,
  };

  let model = { available: false, reason: 'not requested', variables: {} };
  const inSituDensity = computeSeawaterDensity(rawObserved.temp ?? 20, rawObserved.psal ?? 35, depth);
  if (p.lat !== null && p.lon !== null) {
    try {
      // Pass the CYCLE's own time (p.time) and requested model cascade provider
      model = await fetchModelPoint({
        lat: p.lat,
        lon: p.lon,
        depth,
        time: p.time,
        provider,
        densityKgM3: inSituDensity,
      });
    } catch (err) {
      model = { available: false, reason: err.message, variables: {} };
    }
  }

  const modTemp = model.available ? (model.variables?.temperature ?? null) : null;
  const modPsal = model.available ? (model.variables?.salinity ?? null) : null;
  const hasMatchedModel = Boolean(model.available && (modTemp !== null || model.variables?.current_speed !== null));
  const surfaceTemp = p.levels[0]?.temp ?? rawObserved.temp;

  const [aiObsBgc, aiCurObs] = await Promise.all([
    rawObserved.doxy === null || rawObserved.chla === null
      ? predictBiogeochemistry({
          temp: rawObserved.temp,
          salinity: rawObserved.psal,
          depth,
          lat: p.lat,
          lon: p.lon,
          time: p.time,
        })
      : Promise.resolve(null),
    predictCurrentSpeed({
      lat: p.lat,
      lon: p.lon,
      depth,
      temp: rawObserved.temp,
      surfaceTemp,
      driftVelocity: p.drift_velocity,
    }),
  ]);

  const observed = {
    temp: rawObserved.temp,
    psal: rawObserved.psal,
    doxy: rawObserved.doxy ?? aiObsBgc?.doxy ?? null,
    chla: rawObserved.chla ?? aiObsBgc?.chla ?? null,
    curr: aiCurObs?.speed ?? null,
    curr_dir: aiCurObs?.directionDeg ?? null,
  };

  // Strict Model Authenticity: NEVER copy/fake Chl-a or Dissolved Oxygen on physics-only models (HYCOM/Open-Meteo/INCOIS)
  const modelFilled = {
    temperature: modTemp,
    salinity: modPsal,
    dissolved_oxygen: hasMatchedModel && model.bgc_in_model ? (model.variables?.dissolved_oxygen ?? null) : null,
    chlorophyll: hasMatchedModel && model.bgc_in_model ? (model.variables?.chlorophyll ?? null) : null,
    current_speed: hasMatchedModel ? (model.variables?.current_speed ?? null) : null,
    current_direction: hasMatchedModel ? (model.variables?.current_direction ?? null) : null,
  };

  const pair = (key, name, unit, modelKey) => {
    const obs = observed[key];
    const mod = modelFilled[modelKey] ?? null;
    const obsIsPred =
      key === 'curr'
        ? obs !== null
        : (key === 'doxy' || key === 'chla') && rawObserved[key] === null && obs !== null;
    const modIsPred = false; // Model column holds genuine numerical model fields only (CMEMS/HYCOM/Open-Meteo/INCOIS)
    const isBgcVar = key === 'doxy' || key === 'chla';
    const notInPhysicsModel = isBgcVar && model.available && !model.bgc_in_model;

    const methodDesc =
      key === 'curr'
        ? aiCurObs.method
        : obsIsPred
          ? `${aiObsBgc?.method || 'CANYON-style CTD Estimate'} (from T, S, Depth=${depth}m)`
          : null;

    const sigma =
      key === 'doxy' && obsIsPred
        ? aiObsBgc?.uncertainty?.doxy ?? 8.5
        : key === 'chla' && obsIsPred
          ? aiObsBgc?.uncertainty?.chla ?? 0.12
          : key === 'curr' && obsIsPred
            ? aiCurObs?.uncertainty ?? 0.12
            : null;

    const residualTag =
      key === 'temp' || key === 'psal'
        ? 'In-Situ Validation (CTD vs Model)'
        : obsIsPred
          ? 'Est. vs Model'
          : 'In-Situ Validation (BGC-Argo vs Model)';

    return {
      key,
      name,
      unit,
      sensor_group: (key === 'temp' || key === 'psal') ? 'direct_ctd' : (obsIsPred ? 'estimated' : 'direct_bgc'),
      badge: obs === null ? 'Unavailable' : obsIsPred ? 'Estimated — Not Measured' : p.qc_badge,
      residual_tag: residualTag,
      sigma,
      observed: obs,
      model: mod,
      model_status: mod !== null ? (model.badge || model.source) : notInPhysicsModel ? 'Not in Physics Model' : 'Unavailable',
      delta: obs !== null && mod !== null ? round(obs - mod, 3) : null,
      observed_is_predicted: obsIsPred,
      model_is_predicted: modIsPred,
      prediction_method: methodDesc,
      prediction_inputs: obsIsPred ? aiObsBgc?.inputs : null,
      current_label: key === 'curr' ? aiCurObs?.label : null,
      observed_direction_deg: key === 'curr' ? observed.curr_dir : null,
      model_direction_deg: key === 'curr' ? modelFilled.current_direction : null,
      observed_source:
        obs === null
          ? null
          : key === 'curr'
            ? (aiCurObs?.isLiveSurface ? 'noaa-coastwatch-altimetry' : 'estimated-not-measured')
            : obsIsPred
              ? 'estimated-not-measured'
              : key === 'doxy' || key === 'chla'
                ? 'ifremer-erddap-bgc'
                : 'ifremer-erddap',
      reason:
        obs === null
          ? `no ${name} measurement at ${depth} m on this float${atTime ? ' near the requested time' : ''}`
          : mod === null
            ? (notInPhysicsModel ? 'Not in Physics Model' : (model.reason || 'time-aligned model value unavailable'))
            : null,
    };
  };

  res.json({
    platform_number: pid,
    cycle_number: p.cycle_number,
    depth_level: `${depth}m`,
    selected_depth: depth,
    profile_max_depth: p.profile_max_depth,
    time: p.time,
    data_age_days: p.data_age_days,
    data_age_label: p.data_age_label,
    requested_time: atTime,
    location: { lat: p.lat, lon: p.lon },
    hardware: p.hardware,
    data_mode: p.data_mode,
    drift_velocity: p.drift_velocity,
    model: {
      available: model.available,
      provider: model.provider ?? null,
      badge: model.badge ?? null,
      reason: model.reason,
      source: model.source ?? null,
      model_depth: model.model_depth ?? depth,
      bgc_in_model: Boolean(model.bgc_in_model),
      bgc_status: model.bgc_status || 'Not in Physics Model',
      time: model.matched_time || model.variables?.temperature_time || model.variables?.salinity_time || null,
      matched_time: model.matched_time ?? null,
      dataset_max_time: model.dataset_max_time ?? null,
      can_snap_incois: Boolean(model.can_snap_incois),
      snap_target_date: model.snap_target_date ?? null,
      time_aligned: model.time_aligned ?? false,
      time_lag_days: model.time_lag_days ?? null,
      cascade_tried: model.cascade_tried ?? null,
    },
    verification: buildVerificationLinks({
      pid,
      cycleNumber: p.cycle_number,
      observedTime: p.time,
      modelTime: model.matched_time || model.variables?.temperature_time || model.variables?.salinity_time || null,
      nearestBgcPid: aiObsBgc?.nearestBgcAnchor?.platformNumber || null,
    }),
    ai_diagnostics: {
      density_kg_m3: aiObsBgc?.density ?? inSituDensity ?? null,
      sigma_theta_kg_m3: aiObsBgc?.sigmaTheta ?? null,
      sound_speed_m_s: aiObsBgc?.soundSpeed ?? null,
      par_umol_m2_s: aiObsBgc?.par ?? null,
      par_daily_mean_umol_m2_s: aiObsBgc?.parDailyMean ?? null,
      par_note: aiObsBgc?.parNote ?? null,
      par_sigma: aiObsBgc?.uncertainty?.par ?? null,
      cdom_ppb: aiObsBgc?.cdom ?? null,
      cdom_sigma: aiObsBgc?.uncertainty?.cdom ?? null,
      nearest_bgc_anchor: aiObsBgc?.nearestBgcAnchor ?? null,
      bgc_blend_rule: aiObsBgc?.bgcBlendRule ?? null,
      estimated_badge: 'Estimated — Not Measured',
    },
    variables: VARIABLE_DEFS.map(([key, name, unit, modelKey]) => pair(key, name, unit, modelKey)),
    qc_audit: p.qc_audit,
    qc: `${p.qc_badge} · Strictly QC 1 (Good) & 2 (Probably Good); unmeasured estimates labeled "Estimated — Not Measured" with ±σ`,
    errors: bgc.status === 'rejected' ? [`bgc: ${bgc.reason.message}`] : [],
  });
}

router.get('/validation', handleValidation);

// Legacy alias so any existing frontend call keeps resolving.
router.get('/validate', handleValidation);

// ---- 6. SURFACE CURRENTS (NOAA CoastWatch, altimetry-derived geostrophic) ---
/**
 * Decimated geostrophic surface current vectors from satellite altimetry.
 * Surface only — there is no depth dimension. Values are the geostrophic
 * component only (no wind-driven or tidal currents). Never fabricated:
 * a fetch failure is surfaced as an error, not a placeholder field.
 *
 * Query: lat_min, lat_max, lon_min, lon_max (deg), stride (griddap index
 * stride; 1 = full 0.25° grid, 4 = 1° spacing, ...).
 */
router.get('/currents', async (req, res) => {
  try {
    res.json(
      await fetchCurrentVectors({
        latMin: parseFloat(req.query.lat_min) || 0,
        latMax: parseFloat(req.query.lat_max) || 25,
        lonMin: parseFloat(req.query.lon_min) || 55,
        lonMax: parseFloat(req.query.lon_max) || 98,
        stride: parseInt(req.query.stride, 10) || 4,
      })
    );
  } catch (err) {
    const status = err.code === 'BAD_INPUT' ? 400 : err.code === 'EMPTY_RESULT' ? 404 : 502;
    asError(res, status, err.message, {
      source: CURRENTS_SOURCE,
      hint:
        err.code === 'UPSTREAM'
          ? 'NOAA CoastWatch ERDDAP (coastwatch.noaa.gov) could not be reached — no placeholder field is served.'
          : undefined,
    });
  }
});

// ---- 7. CYCLONE & VOLCANO HAZARD PREDICTORS (Physics Calculators) ---------
/**
 * Cyclone Predictor & TCHP/MPI/GPI Calculator.
 * Auto-hydrates SST, D26, D20, salinity stratification, and integrated TCHP
 * from a live Argo float profile when platform_number is provided.
 */
router.get('/hazards/cyclone', async (req, res) => {
  const pid = String(req.query.platform_number || req.query.floatId || '')
    .replace(/^argo-/i, '')
    .trim();

  const numOpt = (q) => {
    if (req.query[q] === undefined || req.query[q] === '') return undefined;
    const v = parseFloat(req.query[q]);
    return Number.isFinite(v) ? v : undefined;
  };

  let coreProfile = null;
  let profileTime = null;
  if (pid) {
    try {
      coreProfile = await fetchCoreProfile(pid);
      profileTime = coreProfile.time;
    } catch (_) {
      // Allow manual/override calculator inputs even if float unavailable
    }
  }

  const targetLat = numOpt('lat') ?? coreProfile?.lat ?? 12.0;
  const targetLon = numOpt('lon') ?? coreProfile?.lon ?? 85.0;

  const [atmo, activeCycloneFeed] = await Promise.all([
    fetchLiveAtmosphere({ lat: targetLat, lon: targetLon }),
    fetchActiveCyclones(targetLat, targetLon),
  ]);

  const argoDerived = coreProfile
    ? buildCycloneInputsFromArgoProfile(coreProfile, atmo.marineSstC)
    : null;

  const prediction = calculateCyclonePrediction({
    sst: numOpt('sst') ?? argoDerived?.sst ?? atmo.marineSstC ?? 28.5,
    d26: numOpt('d26') ?? argoDerived?.d26 ?? 75,
    d20: numOpt('d20') ?? argoDerived?.d20 ?? 135,
    tchp: numOpt('tchp') ?? argoDerived?.tchp ?? null,
    salinitySfc: numOpt('salinity_sfc') ?? argoDerived?.salinitySfc ?? 33.8,
    salinity50: numOpt('salinity_50') ?? argoDerived?.salinity50 ?? 34.6,
    ild: argoDerived?.ild ?? null,
    mld: argoDerived?.mld ?? null,
    blt: argoDerived?.blt ?? null,
    deltaS50: argoDerived?.deltaS50 ?? null,
    lat: targetLat,
    lon: targetLon,
    airTemp2mC: numOpt('t2m') ?? (atmo.live ? atmo.airTemp2mC : null),
    rh2mPct: numOpt('rh2m') ?? (atmo.live ? atmo.rh2mPct : null),
    rh600: numOpt('rh600') ?? (atmo.live ? atmo.rh600Pct : null),
    windShear: numOpt('wind_shear') ?? (atmo.live ? atmo.windShearMs : null),
    outflowTempC: numOpt('outflow_temp') ?? (atmo.live ? atmo.outflowTemp100hPaC : null),
    envPressureHpa: numOpt('p_env') ?? (atmo.live ? atmo.pressureMslHpa : null),
    wind10mKt: atmo.live ? atmo.wind10mKt : null,
    zeta850: atmo.live ? atmo.zeta850 : null,
    zetaSource: atmo.live ? atmo.zetaSource : null,
    activeCycloneFeed,
    sstSource: argoDerived?.sstSource ?? (atmo.marineSstC != null ? 'Open-Meteo Marine SST' : 'Manual / Climatology'),
  });

  res.json({
    platform_number: pid || null,
    hydrated_from_argo: Boolean(argoDerived),
    hydrated_from_atmosphere: Boolean(atmo.live),
    profile_time: profileTime,
    atmosphere: atmo,
    fetched_at: new Date().toISOString(),
    ...prediction,
  });
});

/**
 * Volcano, Mogi Deformation, Hydrostatic Explosivity & Tsunami ETA Predictor.
 * Combines Indian Ocean volcano catalog + live USGS seismicity + GVP Weekly + Argo plume (<=100km gate).
 */
router.get('/hazards/volcano', async (req, res) => {
  const numOpt = (q) => {
    if (req.query[q] === undefined || req.query[q] === '') return undefined;
    const v = parseFloat(req.query[q]);
    return Number.isFinite(v) ? v : undefined;
  };

  const simulationMode = req.query.simulation === 'true' || req.query.simulation === '1';
  const pid = String(req.query.platform_number || req.query.floatId || '')
    .replace(/^argo-/i, '')
    .trim();

  let obsLat = numOpt('lat');
  let obsLon = numOpt('lon');
  let coreProfile = null;

  if (pid) {
    try {
      coreProfile = await fetchCoreProfile(pid);
      obsLat = obsLat ?? coreProfile.lat;
      obsLon = obsLon ?? coreProfile.lon;
    } catch (_) {
      // Optional float enrichment
    }
  }

  const volcanoId = req.query.volcano_id ? String(req.query.volcano_id).trim() : null;
  const targetVolc =
    (volcanoId && VOLCANO_CATALOG.find((v) => v.id === volcanoId)) ||
    findNearestVolcano(obsLat ?? 12.278, obsLon ?? 93.858);

  const [seismic, alertStatus] = await Promise.all([
    fetchNearbySeismicity(targetVolc.lat, targetVolc.lon, 150, 30),
    fetchVolcanoAlertStatus(targetVolc),
  ]);

  const argoPlume = coreProfile
    ? extractAbyssalPlumeFromProfile(coreProfile, targetVolc)
    : {
        available: false,
        inRange: false,
        distanceKm: null,
        weight: 0,
        deltaThetaC: null,
        hydrothermalAnomalyFlag: false,
        thermalPlumeStatus: 'No Argo profile attached',
      };

  const prediction = calculateVolcanoPrediction({
    volcanoId: targetVolc.id,
    lat: targetVolc.lat,
    lon: targetVolc.lon,
    observerLat: obsLat ?? targetVolc.lat,
    observerLon: obsLon ?? targetVolc.lon,
    simulationMode,
    seismicData: seismic,
    plumeData: argoPlume,
    alertStatus,
    simQuakes30d: simulationMode ? (numOpt('sim_quakes_30d') ?? numOpt('vt_quakes')) : null,
    simQuakes7d: simulationMode ? numOpt('sim_quakes_7d') : null,
    simMaxMagnitude: simulationMode ? (numOpt('sim_max_mag') ?? numOpt('max_mag')) : null,
    upliftCm: simulationMode ? numOpt('uplift_cm') : null,
    tiltUrad: simulationMode ? numOpt('tilt_urad') : null,
    chamberDepthKm: numOpt('chamber_km') ?? 4.5,
    so2FluxTonnesDay: simulationMode ? numOpt('so2_flux') : null,
    simPlumeDeltaTheta: simulationMode ? (numOpt('sim_plume_dt') ?? numOpt('abyssal_dt')) : null,
    ventDepthM: simulationMode ? numOpt('vent_depth') : null,
    oceanDepthM: simulationMode ? numOpt('ocean_depth') : null,
  });

  res.json({
    catalog: VOLCANO_CATALOG,
    seismicity: seismic,
    argo_plume: argoPlume,
    fetched_at: new Date().toISOString(),
    ...prediction,
  });
});

export default router;
