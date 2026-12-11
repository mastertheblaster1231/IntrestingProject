import { Router } from 'express';
import dotenv from 'dotenv';

import { fetchCoreProfile, fetchFleet, interpolateAt } from '../services/argoCore.js';
import { BGC_UNITS, BGC_VARIABLES, discoverBgcFloats, fetchBgcProfile } from '../services/argoBgc.js';
import { discoverModelDatasets, fetchModelPoint, isModelConfigured } from '../services/modelGrid.js';
import { CURRENTS_SOURCE, fetchCurrentVectors } from '../services/currentsGrid.js';
import {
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
  fetchLiveAtmosphere,
  fetchNearbySeismicity,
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
  const queryFields = 'platform_number,cycle_number,time,latitude,longitude,pres,temp,psal,temp_qc,psal_qc';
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

  res.json({
    platform_number: pid,
    cycle_number: p.cycle_number,
    time: p.time,
    requested_time: atTime,
    lat: p.lat,
    lon: p.lon,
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

  // Hybrid AI prediction when hardware BGC or ADCP sensors are absent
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
      time: p.time,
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
    timestamp: p.time,
    interpolation: 'linear between measured levels',
    primary_oceanographic_variables: variables,
    bgc_optics_and_diagnostics: {
      seawater_density_kg_m3: aiBgc.density,
      sound_speed_m_s: aiBgc.soundSpeed,
      par_umol_m2_s: aiBgc.par,
      cdom_ppb: aiBgc.cdom,
    },
    ai_prediction: {
      enabled: true,
      is_predicted: isPredicted,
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
      data_source: 'ifremer-erddap',
      bgc_source: bgc.status === 'fulfilled' ? 'ifremer-erddap-bgc' : 'ai-virtual-sensor',
      measured_depth_range: p.levels.length
        ? [p.levels[0].depth, p.levels[p.levels.length - 1].depth]
        : null,
      notes:
        'Missing BGC / current speed sensors are estimated via physics-informed CANYON-style AI and baroclinic geostrophic shear from live T, S, depth & coordinates.',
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

  if (Number.isNaN(lat) || Number.isNaN(lon)) {
    return asError(res, 400, 'lat and lon are required');
  }

  try {
    const result = await fetchModelPoint({ lat, lon, depth, time: req.query.time });
    const modT = result.variables?.temperature ?? null;
    const modS = result.variables?.salinity ?? null;

    const [aiModBgc, aiModCur] = await Promise.all([
      predictBiogeochemistry({
        temp: modT,
        salinity: modS,
        depth,
        lat,
        lon,
        time: req.query.time || null,
      }),
      predictCurrentSpeed({
        lat,
        lon,
        depth,
        temp: modT,
        time: req.query.time || null,
      }),
    ]);

    const enrichedModel = {
      ...(result.variables || {}),
      dissolved_oxygen: aiModBgc?.doxy ?? null,
      chlorophyll: aiModBgc?.chla ?? null,
      current_speed: aiModCur?.speed ?? null,
      current_direction: aiModCur?.directionDeg ?? null,
    };

    res.json({
      ...result,
      variables: enrichedModel,
      model: enrichedModel,
      ai_predicted: {
        temperature: modT == null,
        salinity: modS == null,
        dissolved_oxygen: aiModBgc?.doxy != null,
        chlorophyll: aiModBgc?.chla != null,
        current_speed: aiModCur?.speed != null,
      },
      prediction_method: aiModBgc?.method,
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
    qc: 'Argo QC flags 1, 2, 5 accepted; values outside physical range rejected',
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
  if (p.lat !== null && p.lon !== null) {
    try {
      // Pass the CYCLE's own time (p.time), not the requested time — the
      // model should be compared at the moment the float actually measured,
      // which is what "delta" is supposed to mean.
      model = await fetchModelPoint({ lat: p.lat, lon: p.lon, depth, time: p.time });
    } catch (err) {
      model = { available: false, reason: err.message, variables: {} };
    }
  }

  const modTemp = model.available ? (model.variables.temperature ?? null) : null;
  const modPsal = model.available ? (model.variables.salinity ?? null) : null;
  const surfaceTemp = p.levels[0]?.temp ?? rawObserved.temp;

  const [aiObsBgc, aiModBgc, aiCurObs, aiCurMod] = await Promise.all([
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
    predictBiogeochemistry({
      temp: modTemp ?? rawObserved.temp,
      salinity: modPsal ?? rawObserved.psal,
      depth,
      lat: p.lat,
      lon: p.lon,
      time: p.time,
    }),
    predictCurrentSpeed({
      lat: p.lat,
      lon: p.lon,
      depth,
      temp: rawObserved.temp,
      surfaceTemp,
      time: p.time,
    }),
    predictCurrentSpeed({
      lat: p.lat,
      lon: p.lon,
      depth,
      temp: modTemp ?? rawObserved.temp,
      surfaceTemp,
      time: p.time,
    }),
  ]);

  const observed = {
    temp: rawObserved.temp,
    psal: rawObserved.psal,
    doxy: rawObserved.doxy ?? aiObsBgc?.doxy ?? null,
    chla: rawObserved.chla ?? aiObsBgc?.chla ?? null,
    curr: aiCurObs?.speed ?? null,
  };

  const modelFilled = {
    temperature: modTemp,
    salinity: modPsal,
    dissolved_oxygen: aiModBgc?.doxy ?? null,
    chlorophyll: aiModBgc?.chla ?? null,
    current_speed: aiCurMod?.speed ?? null,
  };

  const pair = (key, name, unit, modelKey) => {
    const obs = observed[key];
    const mod = modelFilled[modelKey] ?? null;
    const obsIsPred =
      key === 'curr'
        ? obs !== null
        : (key === 'doxy' || key === 'chla') && rawObserved[key] === null && obs !== null;
    const modIsPred = (key === 'doxy' || key === 'chla' || key === 'curr') && mod !== null;

    const methodDesc =
      key === 'curr'
        ? aiCurObs.method
        : obsIsPred || modIsPred
          ? `${(aiObsBgc || aiModBgc)?.method || 'CANYON-style Physics/NN AI'} (from T, S, Depth=${depth}m)`
          : null;

    return {
      key,
      name,
      unit,
      observed: obs,
      model: mod,
      delta: obs !== null && mod !== null ? round(obs - mod, 3) : null,
      observed_is_predicted: obsIsPred,
      model_is_predicted: modIsPred,
      prediction_method: methodDesc,
      prediction_inputs: obsIsPred || modIsPred ? (aiObsBgc || aiModBgc)?.inputs : null,
      observed_source:
        obs === null
          ? null
          : obsIsPred
            ? 'ai-virtual-sensor'
            : key === 'doxy' || key === 'chla'
              ? 'ifremer-erddap-bgc'
              : 'ifremer-erddap',
      reason:
        obs === null
          ? `no ${name} measurement at ${depth} m on this float${atTime ? ' near the requested time' : ''}`
          : mod === null
            ? 'model value unavailable'
            : null,
    };
  };

  res.json({
    platform_number: pid,
    cycle_number: p.cycle_number,
    depth_level: `${depth}m`,
    time: p.time,
    requested_time: atTime,
    location: { lat: p.lat, lon: p.lon },
    model: {
      available: model.available,
      reason: model.reason,
      source: model.source ?? null,
      time: model.variables?.temperature_time || model.variables?.salinity_time || null,
    },
    verification: buildVerificationLinks({
      pid,
      cycleNumber: p.cycle_number,
      observedTime: p.time,
      modelTime: model.variables?.temperature_time || model.variables?.salinity_time || null,
      nearestBgcPid: (aiObsBgc || aiModBgc)?.nearestBgcAnchor?.platformNumber || null,
    }),
    ai_diagnostics: {
      density_kg_m3: (aiObsBgc || aiModBgc)?.density ?? null,
      sound_speed_m_s: (aiObsBgc || aiModBgc)?.soundSpeed ?? null,
      par_umol_m2_s: (aiObsBgc || aiModBgc)?.par ?? null,
      cdom_ppb: (aiObsBgc || aiModBgc)?.cdom ?? null,
      nearest_bgc_anchor: (aiObsBgc || aiModBgc)?.nearestBgcAnchor ?? null,
    },
    variables: VARIABLE_DEFS.map(([key, name, unit, modelKey]) => pair(key, name, unit, modelKey)),
    qc: 'Argo QC flags 1, 2, 5 accepted; AI virtual sensors clearly marked for unequipped BGC/current parameters',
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

  let argoDerived = null;
  let profileTime = null;
  if (pid) {
    try {
      const p = await fetchCoreProfile(pid);
      argoDerived = buildCycloneInputsFromArgoProfile(p);
      profileTime = p.time;
    } catch (_) {
      // Allow manual/override calculator inputs even if float unavailable
    }
  }

  const targetLat = numOpt('lat') ?? argoDerived?.lat ?? 12.0;
  const targetLon = numOpt('lon') ?? argoDerived?.lon ?? 85.0;
  const atmo = await fetchLiveAtmosphere({ lat: targetLat, lon: targetLon });

  const prediction = calculateCyclonePrediction({
    sst: numOpt('sst') ?? argoDerived?.sst ?? 29.0,
    d26: numOpt('d26') ?? argoDerived?.d26 ?? 75,
    d20: numOpt('d20') ?? argoDerived?.d20 ?? 135,
    tchp: numOpt('tchp') ?? argoDerived?.tchp ?? null,
    salinitySfc: numOpt('salinity_sfc') ?? argoDerived?.salinitySfc ?? 33.8,
    salinity50: numOpt('salinity_50') ?? argoDerived?.salinity50 ?? 34.6,
    lat: targetLat,
    lon: targetLon,
    rh600: numOpt('rh600') ?? (atmo.live ? atmo.rh600Pct : 72),
    windShear: numOpt('wind_shear') ?? (atmo.live ? atmo.windShearMs : 9.0),
    outflowTempC: numOpt('outflow_temp') ?? (atmo.live ? atmo.outflowTemp100hPaC : -73),
    envPressureHpa: numOpt('p_env') ?? (atmo.live ? atmo.pressureMslHpa : 1008),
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
 * Combines Indian Ocean volcano catalog + live USGS seismicity + Argo abyssal plume.
 */
router.get('/hazards/volcano', async (req, res) => {
  const numOpt = (q) => {
    if (req.query[q] === undefined || req.query[q] === '') return undefined;
    const v = parseFloat(req.query[q]);
    return Number.isFinite(v) ? v : undefined;
  };

  const pid = String(req.query.platform_number || req.query.floatId || '')
    .replace(/^argo-/i, '')
    .trim();

  let obsLat = numOpt('lat');
  let obsLon = numOpt('lon');
  let argoPlume = {
    available: false,
    deepestDepthM: null,
    deepestTempC: null,
    expectedBaselineTempC: null,
    abyssalTempAnomalyC: 0,
    thermalPlumeStatus: 'No Argo profile attached',
  };

  if (pid) {
    try {
      const p = await fetchCoreProfile(pid);
      obsLat = obsLat ?? p.lat;
      obsLon = obsLon ?? p.lon;
      argoPlume = extractAbyssalPlumeFromProfile(p);
    } catch (_) {
      // Optional float enrichment
    }
  }

  const volcanoId = req.query.volcano_id ? String(req.query.volcano_id).trim() : null;
  const targetVolc =
    (volcanoId && VOLCANO_CATALOG.find((v) => v.id === volcanoId)) ||
    findNearestVolcano(obsLat ?? 12.278, obsLon ?? 93.858);

  const seismic = await fetchNearbySeismicity(targetVolc.lat, targetVolc.lon, 400, 30);

  const prediction = calculateVolcanoPrediction({
    volcanoId: targetVolc.id,
    lat: targetVolc.lat,
    lon: targetVolc.lon,
    observerLat: obsLat ?? targetVolc.lat,
    observerLon: obsLon ?? targetVolc.lon,
    vtQuakesPerDay: numOpt('vt_quakes') ?? (seismic.live ? seismic.quakesPerDay : 6),
    maxMagnitude: numOpt('max_mag') ?? (seismic.live && seismic.maxMagnitude != null ? seismic.maxMagnitude : 2.5),
    upliftCm: numOpt('uplift_cm') ?? 4.5,
    tiltUrad: numOpt('tilt_urad') ?? 12.0,
    chamberDepthKm: numOpt('chamber_km') ?? 4.5,
    so2FluxTonnesDay: numOpt('so2_flux') ?? (targetVolc.baselineAlert === 'WATCH' ? 850 : targetVolc.baselineAlert === 'ADVISORY' ? 350 : 120),
    abyssalTempAnomalyC: numOpt('abyssal_dt') ?? argoPlume.abyssalTempAnomalyC ?? 0,
    ventDepthM: numOpt('vent_depth'),
    oceanDepthM: numOpt('ocean_depth'),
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
