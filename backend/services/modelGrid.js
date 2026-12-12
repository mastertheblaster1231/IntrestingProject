import fetch from 'node-fetch';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildGridUrl, createCache, fetchErddapJson, parseTable } from './erddap.js';
import { computeSeawaterDensity } from './aiPredictor.js';
import { round, sanitize } from './sanitize.js';

const execFileAsync = promisify(execFile);

/**
 * 3-Tier 4D Ocean Numerical Model Cascade Client
 * ==============================================
 * Tier 1: Copernicus Marine (CMEMS) GLO12 Physics + BGC (thetao, so, uo, vo, chl, o2)
 * Tier 2: Automatic No-Auth Fallback:
 *         - 3D HYCOM THREDDS/NCSS (ESPC-D-V02 FMRC operational 1/12° or GLBy0.08 historical)
 *         - Open-Meteo Marine API surface fallback ONLY if selected depth <= 15 m
 * Tier 3: INCOIS ERDDAP Griddap (`incois_argo_10d_VAM`) aligned within ±5 days (plus snap metadata)
 *
 * Physics models without BGC never fabricate Chl-a or Dissolved Oxygen — they leave
 * both null with explicit `bgc_status: 'Not in Physics Model'`.
 */

const INCOIS_ERDDAP = process.env.ERDDAP_INCOIS_BASE || 'https://erddap.incois.gov.in/erddap';
const MODEL_DATASET_ID = process.env.MODEL_DATASET_ID || 'incois_argo_10d_VAM';

const MODEL_VARIABLE_MAP = parseVariableMap(
  process.env.MODEL_VARIABLES || 'temperature:TEMP,salinity:SAL'
);

const MODEL_DIMENSIONS = (process.env.MODEL_DIMENSIONS || 'time,ZAX,latitude,longitude')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const HYCOM_FMRC_TS_URL = 'https://ncss.hycom.org/thredds/ncss/grid/FMRC_ESPC-D-V02_ts3z/FMRC_ESPC-D-V02_ts3z_best.ncd';
const HYCOM_FMRC_UV_URL = 'https://ncss.hycom.org/thredds/ncss/grid/FMRC_ESPC-D-V02_uv3z/FMRC_ESPC-D-V02_uv3z_best.ncd';
const HYCOM_HIST_URL = 'https://ncss.hycom.org/thredds/ncss/grid/GLBy0.08/expt_93.0';

const modelCache = createCache(10 * 60 * 1000);
const boundsCache = createCache(30 * 60 * 1000);
let _latestModelTimeMs = null;

function parseVariableMap(raw) {
  const map = {};
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [canonical, actual] = pair.split(':').map((s) => s.trim());
    if (canonical && actual) map[canonical] = actual;
  }
  return map;
}

export function isModelConfigured() {
  return Boolean(MODEL_DATASET_ID && Object.keys(MODEL_VARIABLE_MAP).length > 0);
}

function toIsoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export async function listIncoisDatasets() {
  return discoverModelDatasets();
}

export async function discoverModelDatasets() {
  const url =
    `${INCOIS_ERDDAP}/tabledap/allDatasets.json` +
    `?datasetID,title,institution,dataStructure,minLongitude,maxLongitude,minLatitude,maxLatitude`;

  const rows = parseTable(await fetchErddapJson(url, { timeoutMs: 20000 }));

  return rows
    .filter((r) => r.dataStructure === 'grid')
    .filter((r) => {
      const lonOk = Number(r.maxLongitude) >= 60 && Number(r.minLongitude) <= 100;
      const latOk = Number(r.maxLatitude) >= 0 && Number(r.minLatitude) <= 30;
      return lonOk && latOk;
    })
    .map((r) => ({
      datasetID: r.datasetID,
      title: r.title,
      institution: r.institution,
      ddsUrl: `${INCOIS_ERDDAP}/griddap/${r.datasetID}.dds`,
    }));
}

export async function getIncoisTimeBounds() {
  return boundsCache.wrap(`incois-bounds:${MODEL_DATASET_ID}`, async () => {
    try {
      const infoUrl = `${INCOIS_ERDDAP}/info/${MODEL_DATASET_ID}/index.json`;
      const json = await fetchErddapJson(infoUrl, { retries: 0, timeoutMs: 5500 });
      const row = (json?.table?.rows || []).find(
        (r) => r[0] === 'attribute' && r[1] === 'time' && r[2] === 'actual_range'
      );
      if (row && row[4]) {
        const parts = String(row[4]).split(',').map((s) => Number(s.trim()));
        if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
          const minMs = parts[0] * 1000;
          const maxMs = parts[1] * 1000;
          _latestModelTimeMs = maxMs;
          return { minMs, maxMs, maxIso: toIsoSeconds(maxMs) };
        }
      }
    } catch (_) {
      // Non-fatal
    }
    return null;
  });
}

async function getHycomFmrcTimeBounds() {
  return boundsCache.wrap('hycom-fmrc-bounds', async () => {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 5000);
      const res = await fetch(`${HYCOM_FMRC_TS_URL}/dataset.xml`, { signal: c.signal });
      clearTimeout(t);
      if (!res.ok) return null;
      const xml = await res.text();
      const beginStr = xml.match(/<begin>([^<]+)<\/begin>/i)?.[1]?.trim();
      const endStr = xml.match(/<end>([^<]+)<\/end>/i)?.[1]?.trim();
      const minMs = beginStr ? new Date(beginStr).getTime() : NaN;
      const maxMs = endStr ? new Date(endStr).getTime() : NaN;
      if (Number.isFinite(minMs) && Number.isFinite(maxMs)) {
        return { minMs, maxMs, beginIso: beginStr, endIso: endStr };
      }
    } catch (_) {
      // Non-fatal
    }
    return null;
  });
}

/**
 * TIER 1: Copernicus Marine / CMEMS (GLOBAL_ANALYSISFORECAST_PHY_001_024 + BGC_001_028)
 * Active whenever CMEMS credentials (CMEMS_USERNAME/PASSWORD or COPERNICUSMARINE_SERVICE_USERNAME/PASSWORD)
 * or CMEMS_API_URL are configured. Otherwise returns quickly so Tier 2 fallback runs cleanly.
 */
async function fetchCmemsPoint({ lat, lon, depth = 0, time = null, densityKgM3 = null } = {}) {
  const username = process.env.CMEMS_USERNAME || process.env.COPERNICUSMARINE_SERVICE_USERNAME;
  const password = process.env.CMEMS_PASSWORD || process.env.COPERNICUSMARINE_SERVICE_PASSWORD;
  const cmemsApiUrl = process.env.CMEMS_API_URL;

  if (!cmemsApiUrl && (!username || !password)) {
    return {
      available: false,
      provider: 'cmems',
      reason: 'CMEMS credentials not configured in environment (Tier 2 fallback active)',
      variables: {},
    };
  }

  const targetMs = time ? new Date(time).getTime() : Date.now();
  const iso = toIsoSeconds(Number.isFinite(targetMs) ? targetMs : Date.now());
  const dateOnly = iso.slice(0, 10);

  try {
    let raw = null;
    if (cmemsApiUrl) {
      const url = `${cmemsApiUrl}?lat=${lat}&lon=${lon}&depth=${depth}&time=${encodeURIComponent(iso)}`;
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 8000);
      const r = await fetch(url, { signal: c.signal });
      clearTimeout(t);
      if (r.ok) raw = await r.json();
    } else {
      // Attempt Python Copernicus Marine Toolbox extraction within +-2 days at exact lat/lon/depth
      const pyScript = [
        'import json, os, sys',
        'from datetime import datetime, timedelta',
        'import copernicusmarine as cm',
        'lat, lon, depth = float(sys.argv[1]), float(sys.argv[2]), float(sys.argv[3])',
        't0 = datetime.fromisoformat(sys.argv[4].replace("Z", "+00:00"))',
        'start, end = (t0 - timedelta(days=2)).isoformat(), (t0 + timedelta(days=2)).isoformat()',
        'phy = cm.open_dataset(dataset_id="cmems_mod_glo_phy-cur_anfc_0.083deg_P1D-m", variables=["uo","vo"], minimum_longitude=lon-0.2, maximum_longitude=lon+0.2, minimum_latitude=lat-0.2, maximum_latitude=lat+0.2, minimum_depth=max(0,depth-25), maximum_depth=depth+25, start_datetime=start, end_datetime=end)',
        't_ds = cm.open_dataset(dataset_id="cmems_mod_glo_phy-thetao_anfc_0.083deg_P1D-m", variables=["thetao"], minimum_longitude=lon-0.2, maximum_longitude=lon+0.2, minimum_latitude=lat-0.2, maximum_latitude=lat+0.2, minimum_depth=max(0,depth-25), maximum_depth=depth+25, start_datetime=start, end_datetime=end)',
        's_ds = cm.open_dataset(dataset_id="cmems_mod_glo_phy-so_anfc_0.083deg_P1D-m", variables=["so"], minimum_longitude=lon-0.2, maximum_longitude=lon+0.2, minimum_latitude=lat-0.2, maximum_latitude=lat+0.2, minimum_depth=max(0,depth-25), maximum_depth=depth+25, start_datetime=start, end_datetime=end)',
        'bgc = cm.open_dataset(dataset_id="cmems_mod_glo_bgc-bio_anfc_0.25deg_P1D-m", variables=["o2","chl"], minimum_longitude=lon-0.4, maximum_longitude=lon+0.4, minimum_latitude=lat-0.4, maximum_latitude=lat+0.4, minimum_depth=max(0,depth-25), maximum_depth=depth+25, start_datetime=start, end_datetime=end)',
        'sel = dict(latitude=lat, longitude=lon, depth=depth, time=t0.replace(tzinfo=None), method="nearest")',
        'th = float(t_ds["thetao"].sel(**sel).values)',
        'so = float(s_ds["so"].sel(**sel).values)',
        'uo = float(phy["uo"].sel(**sel).values)',
        'vo = float(phy["vo"].sel(**sel).values)',
        'chl = float(bgc["chl"].sel(**sel).values)',
        'o2 = float(bgc["o2"].sel(**sel).values)',
        'ts = str(t_ds["thetao"].sel(**sel).coords["time"].values)[:19] + "Z"',
        'print(json.dumps({"thetao": th, "so": so, "uo": uo, "vo": vo, "chl": chl, "o2_mmol_m3": o2, "time": ts}))',
      ].join('\n');

      const { stdout } = await execFileAsync('python', ['-c', pyScript, String(lat), String(lon), String(depth), iso], {
        timeout: 12000,
        env: {
          ...process.env,
          COPERNICUSMARINE_SERVICE_USERNAME: username,
          COPERNICUSMARINE_SERVICE_PASSWORD: password,
        },
      });
      raw = JSON.parse(stdout.trim().split('\n').pop());
    }

    if (!raw || (raw.thetao == null && raw.temperature == null)) {
      return { available: false, provider: 'cmems', reason: 'CMEMS query returned no grid data', variables: {} };
    }

    const temp = sanitize('temp', raw.thetao ?? raw.temperature);
    const sal = sanitize('psal', raw.so ?? raw.salinity);
    const uo = Number.isFinite(Number(raw.uo)) ? Number(raw.uo) : null;
    const vo = Number.isFinite(Number(raw.vo)) ? Number(raw.vo) : null;
    const speed = uo !== null && vo !== null ? round(Math.hypot(uo, vo), 3) : null;
    const dir = uo !== null && vo !== null ? round(((Math.atan2(uo, vo) * 180) / Math.PI + 360) % 360, 1) : null;
    const rhoInSitu =
      Number.isFinite(Number(densityKgM3)) && Number(densityKgM3) > 900
        ? Number(densityKgM3)
        : computeSeawaterDensity(temp ?? 20, sal ?? 35, depth) || 1025;
    const o2UmolKg =
      raw.o2_mmol_m3 != null && Number.isFinite(Number(raw.o2_mmol_m3))
        ? round(Number(raw.o2_mmol_m3) / (rhoInSitu / 1000), 1)
        : raw.o2 != null && Number.isFinite(Number(raw.o2))
          ? round(Number(raw.o2) / (rhoInSitu / 1000), 1)
          : null;
    const chla = raw.chl != null && Number.isFinite(Number(raw.chl)) ? round(Number(raw.chl), 3) : null;
    const matchedTime = raw.time || iso;
    const matchedDate = String(matchedTime).slice(0, 10) || dateOnly;

    return {
      available: true,
      provider: 'cmems',
      datasetID: 'GLOBAL_ANALYSISFORECAST_PHY_001_024 + BGC_001_028',
      source: 'Copernicus Marine (CMEMS GLO12 + BGC)',
      badge: `LIVE · CMEMS GLO12 + BGC (${matchedDate})`,
      matched_time: matchedTime,
      time_aligned: true,
      time_lag_days: round(Math.abs(new Date(matchedTime).getTime() - targetMs) / 86400000, 2),
      bgc_in_model: o2UmolKg !== null || chla !== null,
      bgc_status: o2UmolKg !== null || chla !== null ? 'Copernicus BGC_001_028' : 'Partial BGC',
      variables: {
        temperature: round(temp, 3),
        salinity: round(sal, 3),
        current_speed: speed,
        current_direction: dir,
        chlorophyll: chla,
        dissolved_oxygen: o2UmolKg,
        temperature_time: matchedTime,
        salinity_time: matchedTime,
      },
      errors: [],
    };
  } catch (err) {
    return {
      available: false,
      provider: 'cmems',
      reason: `CMEMS offline / skipped: ${err.message}`,
      variables: {},
    };
  }
}

function parseNcssCsv(csvText) {
  const lines = String(csvText || '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;
  const headers = lines[0].split(',').map((h) => h.replace(/\[[^\]]*\]/g, '').trim());
  const values = lines[1].split(',').map((v) => v.trim());
  const row = {};
  headers.forEach((h, i) => {
    row[h] = values[i];
  });
  return row;
}

/**
 * TIER 2A: Automatic No-Auth HYCOM THREDDS/NCSS 3D Model
 * Queries ESPC-D-V02 FMRC (present & forecast) or GLBy0.08/expt_93.0 (2018-2024 historical).
 */
async function fetchHycomPoint({ lat, lon, depth = 0, time = null } = {}) {
  const la = Number(lat);
  const rawLon = Number(lon);
  const lo = rawLon < 0 ? rawLon + 360 : rawLon; // HYCOM grid uses 0..359.92 E
  const z = Math.max(0, Math.min(5000, Number(depth) || 0));

  const targetMs = time ? new Date(time).getTime() : Date.now();
  const requestedMs = Number.isFinite(targetMs) ? targetMs : Date.now();
  const histEndMs = new Date('2024-09-05T09:00:00Z').getTime();
  const histBeginMs = new Date('2018-12-04T12:00:00Z').getTime();

  let useHistorical = requestedMs >= histBeginMs && requestedMs <= histEndMs;
  let tsBase = HYCOM_FMRC_TS_URL;
  let uvBase = HYCOM_FMRC_UV_URL;
  let datasetLabel = 'HYCOM ESPC-D-V02 (1/12° Global 3D)';

  if (useHistorical) {
    tsBase = HYCOM_HIST_URL;
    uvBase = HYCOM_HIST_URL;
    datasetLabel = 'HYCOM GLBy0.08/expt_93.0 (1/12° Historical 3D)';
  } else {
    const bounds = await getHycomFmrcTimeBounds();
    if (bounds) {
      // Allow up to +-3 day snap near edge of live FMRC window
      if (requestedMs < bounds.minMs - 3 * 86400000 || requestedMs > bounds.maxMs + 3 * 86400000) {
        return {
          available: false,
          provider: 'hycom',
          reason: `Requested time (${toIsoSeconds(requestedMs)}) outside HYCOM FMRC window (${bounds.beginIso} to ${bounds.endIso})`,
          variables: {},
        };
      }
    }
  }

  let queryMs = requestedMs;
  if (!useHistorical) {
    const bounds = await getHycomFmrcTimeBounds();
    if (bounds) {
      queryMs = Math.max(bounds.minMs, Math.min(bounds.maxMs, requestedMs));
    }
  }
  const timeIso = toIsoSeconds(queryMs);

  const fetchCsv = async (base, vars) => {
    const url =
      `${base}?var=${vars}&latitude=${la.toFixed(4)}&longitude=${lo.toFixed(4)}` +
      `&vertCoord=${z.toFixed(1)}&time=${encodeURIComponent(timeIso)}&accept=csv`;
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 9000);
    try {
      const r = await fetch(url, { signal: c.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return parseNcssCsv(await r.text());
    } finally {
      clearTimeout(t);
    }
  };

  const [tsRes, uvRes] = await Promise.allSettled([
    fetchCsv(tsBase, 'water_temp,salinity'),
    fetchCsv(uvBase, 'water_u,water_v'),
  ]);

  const tsRow = tsRes.status === 'fulfilled' ? tsRes.value : null;
  const uvRow = uvRes.status === 'fulfilled' ? uvRes.value : null;

  const temp = sanitize('temp', tsRow?.water_temp);
  const sal = sanitize('psal', tsRow?.salinity);
  const u = uvRow?.water_u != null && Number.isFinite(Number(uvRow.water_u)) ? Number(uvRow.water_u) : null;
  const v = uvRow?.water_v != null && Number.isFinite(Number(uvRow.water_v)) ? Number(uvRow.water_v) : null;
  const speed = u !== null && v !== null && Math.hypot(u, v) < 5 ? round(Math.hypot(u, v), 3) : null;
  const dir =
    u !== null && v !== null && Math.hypot(u, v) < 5
      ? round(((Math.atan2(u, v) * 180) / Math.PI + 360) % 360, 1)
      : null;

  if (temp === null && sal === null && speed === null) {
    return {
      available: false,
      provider: 'hycom',
      reason: 'HYCOM NCSS returned no valid ocean grid cell',
      variables: {},
    };
  }

  const matchedTime = tsRow?.time || uvRow?.time || timeIso;
  const matchedDate = String(matchedTime).slice(0, 10);
  const modelDepth = Number.isFinite(Number(tsRow?.vertCoord)) ? round(Number(tsRow.vertCoord), 1) : z;
  const lagDays = round(Math.abs(new Date(matchedTime).getTime() - requestedMs) / 86400000, 2);

  return {
    available: true,
    provider: 'hycom',
    datasetID: useHistorical ? 'HYCOM_GLBy0.08_expt_93.0' : 'HYCOM_ESPC-D-V02',
    source: datasetLabel,
    badge: `LIVE · HYCOM GLO 1/12° (${matchedDate})`,
    matched_time: matchedTime,
    model_depth: modelDepth,
    time_aligned: lagDays !== null ? lagDays <= 3.5 : true,
    time_lag_days: lagDays,
    bgc_in_model: false,
    bgc_status: 'Not in Physics Model',
    variables: {
      temperature: temp !== null ? round(temp, 3) : null,
      salinity: sal !== null ? round(sal, 3) : null,
      current_speed: speed,
      current_direction: dir,
      chlorophyll: null,
      dissolved_oxygen: null,
      temperature_time: matchedTime,
      salinity_time: matchedTime,
    },
    errors: [],
  };
}

/**
 * TIER 2B: Open-Meteo Marine Surface Model Fallback (strictly ONLY when depth <= 15 m).
 */
async function fetchOpenMeteoMarinePoint({ lat, lon, depth = 0, time = null } = {}) {
  const z = Number(depth) || 0;
  if (z > 15) {
    return {
      available: false,
      provider: 'open-meteo-marine',
      reason: `Open-Meteo Marine covers surface <= 15 m only (requested ${z} m)`,
      variables: {},
    };
  }

  const requestedMs = time ? new Date(time).getTime() : Date.now();
  const baseDate = new Date(Number.isFinite(requestedMs) ? requestedMs : Date.now());
  const startDate = new Date(baseDate.getTime() - 86400000).toISOString().slice(0, 10);
  const endDate = new Date(baseDate.getTime() + 86400000).toISOString().slice(0, 10);

  const url =
    `https://marine-api.open-meteo.com/v1/marine?latitude=${Number(lat).toFixed(4)}&longitude=${Number(lon).toFixed(4)}` +
    `&hourly=sea_surface_temperature,ocean_current_velocity,ocean_current_direction` +
    `&start_date=${startDate}&end_date=${endDate}`;

  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 5000);
    const res = await fetch(url, { signal: c.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const times = json?.hourly?.time || [];
    if (!times.length) return { available: false, provider: 'open-meteo-marine', reason: 'Empty Open-Meteo Marine grid', variables: {} };

    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < times.length; i++) {
      const diff = Math.abs(new Date(`${times[i]}:00Z`).getTime() - requestedMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }

    if (bestDiff > 48 * 3600000) {
      return { available: false, provider: 'open-meteo-marine', reason: 'No Open-Meteo Marine frame within 48h', variables: {} };
    }

    const sst = sanitize('temp', json.hourly.sea_surface_temperature?.[bestIdx]);
    const velKmh = json.hourly.ocean_current_velocity?.[bestIdx];
    const speedMs = velKmh != null && Number.isFinite(Number(velKmh)) ? round(Number(velKmh) / 3.6, 3) : null;
    const dirDeg =
      json.hourly.ocean_current_direction?.[bestIdx] != null && Number.isFinite(Number(json.hourly.ocean_current_direction[bestIdx]))
        ? round(Number(json.hourly.ocean_current_direction[bestIdx]), 1)
        : null;

    if (sst === null && speedMs === null) {
      return { available: false, provider: 'open-meteo-marine', reason: 'Open-Meteo Marine returned nulls', variables: {} };
    }

    const matchedTime = `${times[bestIdx]}:00Z`;
    const matchedDate = matchedTime.slice(0, 10);

    return {
      available: true,
      provider: 'open-meteo-marine',
      datasetID: 'Open-Meteo-Marine-Sfc',
      source: 'Open-Meteo Marine Surface (≤15m)',
      badge: `LIVE · Open-Meteo Marine ≤15m (${matchedDate})`,
      matched_time: matchedTime,
      model_depth: 0,
      time_aligned: true,
      time_lag_days: round(bestDiff / 86400000, 2),
      bgc_in_model: false,
      bgc_status: 'Not in Physics Model',
      variables: {
        temperature: sst !== null ? round(sst, 3) : null,
        salinity: null,
        current_speed: speedMs,
        current_direction: dirDeg,
        chlorophyll: null,
        dissolved_oxygen: null,
        temperature_time: matchedTime,
      },
      errors: [],
    };
  } catch (err) {
    return {
      available: false,
      provider: 'open-meteo-marine',
      reason: `Open-Meteo Marine failed: ${err.message}`,
      variables: {},
    };
  }
}

/**
 * TIER 3: INCOIS ERDDAP Griddap (`incois_argo_10d_VAM`), snapped within +-5 days.
 */
async function fetchIncoisPoint({ lat, lon, depth = 0, time = null } = {}) {
  if (!isModelConfigured()) {
    return { available: false, provider: 'incois', reason: 'INCOIS MODEL_DATASET_ID not configured', variables: {} };
  }

  const requestedMs = time ? new Date(time).getTime() : NaN;
  const hasExplicitTime = Boolean(time && Number.isFinite(requestedMs));
  const stamp = hasExplicitTime ? toIsoSeconds(requestedMs) : 'last';

  const base = `${INCOIS_ERDDAP}/griddap/${MODEL_DATASET_ID}.json`;
  const variables = {};
  const errors = [];

  const buildRanges = (tVal, tEnd = null) =>
    MODEL_DIMENSIONS.map((dim) => {
      if (dim === 'time') return tEnd ? [tVal, tEnd] : [tVal];
      if (dim === 'depth' || dim === 'altitude' || dim === 'LEV' || dim === 'ZAX') return [depth];
      if (dim === 'latitude' || dim === 'lat') return [lat];
      if (dim === 'longitude' || dim === 'lon') return [lon];
      return [0];
    });

  const MAX_ALIGNMENT_LAG_DAYS = 5;
  const WINDOW_HALF_SPAN_DAYS = 5.5;
  const bounds = await getIncoisTimeBounds();

  await Promise.all(
    Object.entries(MODEL_VARIABLE_MAP).map(async ([canonical, actual]) => {
      try {
        let rows = [];
        if (hasExplicitTime) {
          const rawLoMs = requestedMs - WINDOW_HALF_SPAN_DAYS * 86400000;
          const rawHiMs = requestedMs + WINDOW_HALF_SPAN_DAYS * 86400000;
          const loMs = bounds ? Math.max(bounds.minMs, rawLoMs) : rawLoMs;
          const hiMs = bounds ? Math.min(bounds.maxMs, rawHiMs) : rawHiMs;

          if (bounds && loMs > hiMs) {
            errors.push(`${canonical}: closest INCOIS grid run (${bounds.maxIso}) is outside ±${MAX_ALIGNMENT_LAG_DAYS} days of Argo cycle (${stamp})`);
            return;
          }

          const urlWindow = buildGridUrl(base, actual, buildRanges(toIsoSeconds(loMs), toIsoSeconds(hiMs)));
          rows = parseTable(await fetchErddapJson(urlWindow, { timeoutMs: 12000 }));
          if (rows.length > 1) {
            rows.sort((a, b) => Math.abs(new Date(a.time).getTime() - requestedMs) - Math.abs(new Date(b.time).getTime() - requestedMs));
          }
        } else {
          const urlLast = buildGridUrl(base, actual, buildRanges('last'));
          rows = parseTable(await fetchErddapJson(urlLast, { timeoutMs: 12000 }));
        }

        if (rows.length === 0) {
          errors.push(`${canonical}: no INCOIS grid frame matching cycle (${stamp}) within ±${MAX_ALIGNMENT_LAG_DAYS}d`);
          return;
        }

        const picked = rows[0];
        const pickedMs = picked.time ? new Date(picked.time).getTime() : NaN;
        if (hasExplicitTime && Number.isFinite(pickedMs)) {
          const lagDays = Math.abs(pickedMs - requestedMs) / 86400000;
          if (lagDays > WINDOW_HALF_SPAN_DAYS) {
            errors.push(`${canonical}: closest INCOIS grid (${picked.time}) differs by ${round(lagDays, 1)}d from cycle`);
            return;
          }
        }

        const value = sanitize(canonical, picked[actual]);
        variables[canonical] = value === null ? null : round(value, 3);
        if (picked.time) {
          variables[`${canonical}_time`] = picked.time;
          if (stamp === 'last' && Number.isFinite(pickedMs)) _latestModelTimeMs = pickedMs;
        }
      } catch (err) {
        errors.push(`${canonical}: ${err.message}`);
      }
    })
  );

  const gotSomething = Object.values(variables).some((v) => typeof v === 'number');
  const matchedTime = variables.temperature_time || variables.salinity_time || null;
  const lagDays =
    hasExplicitTime && matchedTime
      ? round(Math.abs(new Date(matchedTime).getTime() - requestedMs) / 86400000, 2)
      : null;

  const snapTargetDate = bounds?.maxIso ? bounds.maxIso.slice(0, 10) : null;
  const isStaleBeyond5d = Boolean(hasExplicitTime && bounds && requestedMs - bounds.maxMs > WINDOW_HALF_SPAN_DAYS * 86400000);

  return {
    available: gotSomething,
    provider: 'incois',
    reason: gotSomething ? null : errors.join(' | ') || 'no time-aligned INCOIS frame available within ±5 days',
    datasetID: MODEL_DATASET_ID,
    source: `incois-erddap-griddap:${MODEL_DATASET_ID}`,
    badge: gotSomething && matchedTime ? `INCOIS VAM 3D (${String(matchedTime).slice(0, 10)})` : 'INCOIS VAM 3D (Unavailable)',
    requested: { lat, lon, depth, time: stamp },
    matched_time: matchedTime,
    dataset_max_time: bounds?.maxIso || (_latestModelTimeMs ? toIsoSeconds(_latestModelTimeMs) : null),
    can_snap_incois: Boolean(snapTargetDate && (!gotSomething || isStaleBeyond5d)),
    snap_target_date: snapTargetDate,
    time_aligned: gotSomething ? (hasExplicitTime ? lagDays !== null && lagDays <= WINDOW_HALF_SPAN_DAYS : true) : false,
    time_lag_days: lagDays,
    bgc_in_model: false,
    bgc_status: 'Not in Physics Model',
    variables: {
      ...variables,
      chlorophyll: null,
      dissolved_oxygen: null,
      current_speed: null,
      current_direction: null,
    },
    errors,
  };
}

/**
 * Main 3-Tier Cascade Entry Point.
 * @param {object} opts
 * @param {string} [opts.provider='auto']  'auto' | 'cmems' | 'hycom' | 'open-meteo-marine' | 'incois'
 */
export async function fetchModelPoint({
  lat,
  lon,
  depth = 0,
  time = null,
  provider = 'auto',
  densityKgM3 = null,
} = {}) {
  const mode = String(provider || 'auto').toLowerCase();
  const stampKey = time ? new Date(time).toISOString().slice(0, 13) : 'latest';
  const cacheKey = `cascade:${mode}:${Number(lat).toFixed(2)}:${Number(lon).toFixed(2)}:${depth}:${stampKey}`;

  return modelCache.wrap(cacheKey, async () => {
    const incoisBounds = await getIncoisTimeBounds();
    const reqMs = time ? new Date(time).getTime() : Date.now();
    const incoisMaxIso = incoisBounds?.maxIso || '2026-07-30T00:00:00Z';
    const incoisMaxMs = incoisBounds?.maxMs ?? new Date(incoisMaxIso).getTime();
    const incoisSnapInfo = {
      dataset_max_time: incoisMaxIso,
      snap_target_date: incoisMaxIso.slice(0, 10),
      can_snap_incois: Number.isFinite(reqMs) && Math.abs(reqMs - incoisMaxMs) > 5 * 86400000,
    };

    const decorate = (res, chainTried) => ({
      ...incoisSnapInfo,
      ...res,
      cascade_tried: chainTried,
      bgc_in_model: Boolean(res.bgc_in_model),
      bgc_status: res.bgc_status || (res.bgc_in_model ? 'BGC Model Available' : 'Not in Physics Model'),
    });

    if (mode === 'incois') {
      const inc = await fetchIncoisPoint({ lat, lon, depth, time });
      return decorate(inc, ['incois']);
    }
    if (mode === 'cmems') {
      const cm = await fetchCmemsPoint({ lat, lon, depth, time, densityKgM3 });
      return decorate(cm, ['cmems']);
    }
    if (mode === 'hycom') {
      const hy = await fetchHycomPoint({ lat, lon, depth, time });
      if (hy.available) return decorate(hy, ['hycom']);
      if (Number(depth) <= 15) {
        const om = await fetchOpenMeteoMarinePoint({ lat, lon, depth, time });
        return decorate(om, ['hycom', 'open-meteo-marine']);
      }
      return decorate(hy, ['hycom']);
    }
    if (mode === 'open-meteo-marine') {
      const om = await fetchOpenMeteoMarinePoint({ lat, lon, depth, time });
      return decorate(om, ['open-meteo-marine']);
    }

    // Default: Full 3-Tier Cascade (CMEMS -> HYCOM 3D -> Open-Meteo <=15m -> INCOIS)
    const tried = [];

    // Tier 1: CMEMS
    tried.push('cmems');
    const cmems = await fetchCmemsPoint({ lat, lon, depth, time, densityKgM3 });
    if (cmems.available) {
      return decorate(cmems, tried);
    }

    // Tier 2A: HYCOM Global 3D (ESPC-D-V02 / GLBy0.08)
    tried.push('hycom');
    const hycom = await fetchHycomPoint({ lat, lon, depth, time });
    if (hycom.available) {
      return decorate(hycom, tried);
    }

    // Tier 2B: Open-Meteo Marine Surface (ONLY when depth <= 15 m)
    if (Number(depth) <= 15) {
      tried.push('open-meteo-marine');
      const marine = await fetchOpenMeteoMarinePoint({ lat, lon, depth, time });
      if (marine.available) {
        return decorate(marine, tried);
      }
    }

    // Tier 3: INCOIS VAM 3D (within +-5 days of cycle date)
    tried.push('incois');
    const incois = await fetchIncoisPoint({ lat, lon, depth, time });
    return decorate(incois, tried);
  });
}

const isMain = typeof process !== 'undefined' && process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`;
if (isMain) {
  discoverModelDatasets()
    .then((list) => {
      console.log(`${list.length} candidate datasets:`);
      for (const d of list.slice(0, 15)) console.log(`  ${d.datasetID}: ${d.title}`);
    })
    .catch((e) => {
      console.error('Discovery failed:', e.message);
      process.exit(1);
    });
}
