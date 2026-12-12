import fetch from 'node-fetch';
import { createCache } from './erddap.js';
import {
  computePotentialTemperature,
  computeSeawaterDensity,
  computeSigmaTheta,
} from './aiPredictor.js';

/**
 * Real-Time Oceanographic & Geophysical Hazard Predictors (Modules 1 & 2)
 * =========================================================================
 * Module 1: Cyclone Predictor
 *  - Separates Active System Status (GDACS TC <= 500 km or P_msl < 1005 hPa & Wind10m > 17 kt)
 *    from Environmental Potential (Thermodynamic Ceiling: TCHP, MPI, GPI, RI, Cold Wake / BLT).
 *  - Exact constants: c_p = 3990 J/(kg*K), c_pd = 1005.7 J/(kg*K), L_v = 2.501e6 J/kg.
 *  - True Carnot efficiency (Ts - T0)/Ts vs Dissipative Heating factor (Ts - T0)/T0 in V_grad.
 *  - Vector wind shear (200/250 hPa vs 850 hPa) & 4-point central-difference zeta_850 vorticity grid.
 *
 * Module 2: Volcano & Tsunami Predictor
 *  - Strict separation of Live Monitoring (unmonitored deformation/SO2 = null, weight 0)
 *    and explicit What-If Simulation Mode (Mogi Delta V, tau_max, Delta P with a=1000m, mu=10 GPa).
 *  - USGS ComCat 150 km volcanic-tectonic swarm (depth < 25 km) + 400 km regional check,
 *    with offline guard (never assumes 0 quakes on failure) and E_total = 0 J formatting.
 *  - Hydrostatic boiling thresholds: 0 / 100 / 500 / 2950 m (critical pressure 29.8 MPa).
 *  - Argo Deep Plume <= 100 km spatial gate & isopycnal potential temp/salinity check.
 *  - Normalized active-sensor Risk & Tsunami Trigger Gate.
 */

const atmoCache = createCache(10 * 60 * 1000);
const gdacsCache = createCache(10 * 60 * 1000);
const seismicCache = createCache(10 * 60 * 1000);
const gvpCache = createCache(30 * 60 * 1000);

const CP_SEAWATER = 3990; // J/(kg*K) per Leipper & Volgenau (1972)
const OMEGA = 7.2921e-5; // rad/s Earth rotation rate
const LV_LATENT = 2.501e6; // J/kg latent heat of vaporization
const CP_AIR = 1005.7; // J/(kg*K) specific heat of dry air at constant pressure
const GRAVITY = 9.80665; // m/s^2
const RHO_DEEP = 1028; // kg/m^3 deep-ocean column average density
const CRITICAL_PRESSURE_MPA = 29.8; // MPa seawater critical pressure

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(val, decimals = 2) {
  const n = finiteOrNull(val);
  if (n === null) return null;
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// ============================================================================
// MODULE 1: REAL CYCLONE PREDICTOR
// ============================================================================

function findCrossingDepth(pts, valueFn, threshold, startDepth = 0, comparison = 'below') {
  const valid = pts.filter((p) => Number.isFinite(p.depth) && Number.isFinite(valueFn(p)));
  if (valid.length === 0) return null;

  for (let i = 0; i < valid.length - 1; i++) {
    const z1 = valid[i].depth;
    const z2 = valid[i + 1].depth;
    if (z2 < startDepth) continue;
    const v1 = valueFn(valid[i]);
    const v2 = valueFn(valid[i + 1]);
    if (comparison === 'below' && v1 >= threshold && v2 < threshold) {
      if (v1 === v2) return z1;
      return z1 + ((threshold - v1) / (v2 - v1)) * (z2 - z1);
    }
    if (comparison === 'above' && v1 <= threshold && v2 > threshold) {
      if (v1 === v2) return z1;
      return z1 + ((threshold - v1) / (v2 - v1)) * (z2 - z1);
    }
  }
  return null;
}

function interpolateField(levels, targetDepth, field) {
  const pts = levels
    .filter((l) => Number.isFinite(l.depth) && finiteOrNull(l[field]) !== null)
    .sort((a, b) => a.depth - b.depth);
  if (!pts.length) return null;
  if (targetDepth <= pts[0].depth) return Number(pts[0][field]);
  if (targetDepth >= pts[pts.length - 1].depth) return Number(pts[pts.length - 1][field]);
  for (let i = 0; i < pts.length - 1; i++) {
    if (pts[i].depth <= targetDepth && pts[i + 1].depth >= targetDepth) {
      const f = (targetDepth - pts[i].depth) / Math.max(1e-6, pts[i + 1].depth - pts[i].depth);
      return Number(pts[i][field]) + f * (Number(pts[i + 1][field]) - Number(pts[i][field]));
    }
  }
  return null;
}

/**
 * Computes D_26, D_20, TCHP (Leipper & Volgenau 1972 trapezoidal integration),
 * plus Isothermal Layer Depth (ILD), Mixed Layer Depth (MLD), Barrier Layer Thickness (BLT),
 * and upper-50m salinity stratification directly from sorted Argo CTD levels.
 */
export function computeTchpFromProfile(rawLevels = [], marineSstC = null) {
  const valid = (rawLevels || [])
    .filter((l) => l && finiteOrNull(l.depth) !== null && finiteOrNull(l.temp) !== null)
    .map((l) => {
      const s = finiteOrNull(l.salinity ?? l.psal) ?? 35.0;
      const z = finiteOrNull(l.depth);
      const t = finiteOrNull(l.temp);
      const rho = computeSeawaterDensity(t, s, z) || 1022;
      const sigmaTheta = computeSigmaTheta(t, s, z);
      return {
        depth: z,
        temp: t,
        salinity: s,
        rho,
        sigmaTheta,
      };
    })
    .sort((a, b) => a.depth - b.depth);

  if (valid.length === 0) {
    return {
      sst: null,
      sstSource: 'Missing',
      d26: 0,
      d20: 0,
      tchp: 0,
      ild: null,
      mld: null,
      blt: 0,
      salinitySfc: null,
      salinity50: null,
      deltaS50: 0,
      anchoredToMarineSst: false,
    };
  }

  let sstSource = `Argo CTD (${round(valid[0].depth, 1)} m)`;
  let anchoredToMarineSst = false;
  const levels = [...valid];

  // Missing-Value Rule (Module 1.2): If shallowest Argo point > 10 m, anchor z=0 with Open-Meteo Marine SST
  if (levels[0].depth > 10 && finiteOrNull(marineSstC) !== null) {
    const mSst = finiteOrNull(marineSstC);
    const s0 = levels[0].salinity;
    levels.unshift({
      depth: 0,
      temp: mSst,
      salinity: s0,
      rho: computeSeawaterDensity(mSst, s0, 0) || 1022,
      sigmaTheta: computeSigmaTheta(mSst, s0, 0),
    });
    sstSource = 'Open-Meteo Marine SST (Anchored z=0; shallowest Argo > 10m)';
    anchoredToMarineSst = true;
  } else if (levels[0].depth > 0) {
    // Mixed-layer extension to z = 0 for trapezoidal bounds [0, D26]
    levels.unshift({ ...levels[0], depth: 0 });
  }

  const sst = levels[0].temp;
  let d26 = 0;
  let tchp = 0;

  if (sst >= 26) {
    const found26 = findCrossingDepth(levels, (p) => p.temp, 26, 0, 'below');
    d26 = found26 !== null ? found26 : levels[levels.length - 1].depth;

    // Build profile truncated cleanly at z = D26 (interpolated T = 26°C) for exact trapezoidal rule
    const clipped = [];
    for (const pt of levels) {
      if (pt.depth < d26) {
        clipped.push(pt);
      } else {
        break;
      }
    }
    const sAtD26 = interpolateField(levels, d26, 'salinity') ?? levels[0].salinity;
    clipped.push({
      depth: d26,
      temp: 26,
      salinity: sAtD26,
      rho: computeSeawaterDensity(26, sAtD26, d26) || 1022,
    });

    for (let i = 0; i < clipped.length - 1; i++) {
      const p1 = clipped[i];
      const p2 = clipped[i + 1];
      const dz = Math.max(0, p2.depth - p1.depth);
      const y1 = p1.rho * CP_SEAWATER * Math.max(0, p1.temp - 26);
      const y2 = p2.rho * CP_SEAWATER * Math.max(0, p2.temp - 26);
      // 1 m^2 = 10,000 cm^2 and 1 kJ = 1,000 J -> 10^7 conversion factor
      tchp += (0.5 * (y1 + y2) * dz) / 1e7;
    }
  }

  const d20 =
    sst >= 20
      ? findCrossingDepth(levels, (p) => p.temp, 20, 0, 'below') ?? levels[levels.length - 1].depth
      : 0;

  // Barrier Layer Thickness (BLT = max(0, ILD - MLD)) referenced to 10 m
  const refDepth = levels.some((l) => l.depth >= 10) ? 10 : levels[0].depth;
  const temp10 = interpolateField(levels, refDepth, 'temp') ?? sst;
  const sig10 =
    interpolateField(levels, refDepth, 'sigmaTheta') ??
    levels[0].sigmaTheta ??
    22;

  const ild = findCrossingDepth(levels, (p) => p.temp, temp10 - 0.5, refDepth, 'below');
  const mld = findCrossingDepth(
    levels,
    (p) => (Number.isFinite(p.sigmaTheta) ? p.sigmaTheta : sig10),
    sig10 + 0.125,
    refDepth,
    'above'
  );
  const blt = ild !== null && mld !== null ? Math.max(0, ild - mld) : 0;

  const sal5 = interpolateField(levels, Math.min(5, levels[levels.length - 1].depth), 'salinity') ?? levels[0].salinity;
  const sal50 = interpolateField(levels, Math.min(50, levels[levels.length - 1].depth), 'salinity') ?? levels[levels.length - 1].salinity;

  return {
    sst: round(sst, 2),
    sstSource,
    anchoredToMarineSst,
    d26: round(d26, 1),
    d20: round(d20, 1),
    tchp: round(tchp, 2),
    ild: ild !== null ? round(ild, 1) : null,
    mld: mld !== null ? round(mld, 1) : null,
    blt: round(blt, 1),
    salinitySfc: round(sal5, 2),
    salinity50: round(sal50, 2),
    deltaS50: round(sal50 - sal5, 2),
  };
}

export function buildCycloneInputsFromArgoProfile(profileData, marineSstC = null) {
  if (!profileData) return null;
  const levels = profileData.physics?.levels || profileData.levels || profileData.profile || [];
  if (!levels.length) return null;
  const hydro = computeTchpFromProfile(levels, marineSstC);
  return {
    lat: profileData.lat,
    lon: profileData.lon,
    ...hydro,
    source: `IFREMER Live Argo #${profileData.platform_number || 'float'} (Cycle #${profileData.cycle_number || '—'})`,
  };
}

/**
 * Fetches live active tropical cyclones from GDACS RSS (7d feed) and checks whether any
 * ongoing cyclone is within 500 km of (lat, lon).
 */
export async function fetchActiveCyclones(lat = 12, lon = 85) {
  const allActive = await gdacsCache.wrap('gdacs-tc-active', async () => {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 5000);
      const res = await fetch('https://www.gdacs.org/xml/rss_7d.xml', { signal: controller.signal });
      clearTimeout(t);
      if (!res.ok) return { ok: false, cyclones: [] };

      const xml = await res.text();
      const items = xml.split('<item>').slice(1);
      const cyclones = [];

      const extract = (block, tag) => {
        const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
        return m ? m[1].trim() : null;
      };
      const extractAttr = (block, tag, attr) => {
        const m = block.match(new RegExp(`<${tag}[^>]*${attr}="([^"]+)"`, 'i'));
        return m ? m[1].trim() : null;
      };

      for (const item of items) {
        const type = extract(item, 'gdacs:eventtype');
        if (type !== 'TC') continue;

        const isCurrentStr = (extract(item, 'gdacs:iscurrent') || '').toLowerCase();
        const toDateStr = extract(item, 'gdacs:todate');
        const toDateMs = toDateStr ? new Date(toDateStr).getTime() : NaN;
        const recentlyActive = Number.isFinite(toDateMs) && Date.now() - toDateMs <= 24 * 3600000;
        if (isCurrentStr !== 'true' && !recentlyActive) continue;

        const tcLat = parseFloat(extract(item, 'geo:lat'));
        const tcLon = parseFloat(extract(item, 'geo:long'));
        if (!Number.isFinite(tcLat) || !Number.isFinite(tcLon)) continue;

        const name = extract(item, 'gdacs:eventname') || 'Unnamed Tropical System';
        const alertLevel = extract(item, 'gdacs:alertlevel') || 'Green';
        const severityText = extract(item, 'gdacs:severity') || '';
        const kmhVal = parseFloat(extractAttr(item, 'gdacs:severity', 'value'));
        const maxWindKt = Number.isFinite(kmhVal) ? round(kmhVal * 0.539957, 1) : null;
        const link = extract(item, 'link');

        cyclones.push({
          name,
          lat: tcLat,
          lon: tcLon,
          alertLevel,
          severity: severityText,
          maxWindKmh: Number.isFinite(kmhVal) ? round(kmhVal, 1) : null,
          maxWindKt,
          fromDate: extract(item, 'gdacs:fromdate'),
          toDate: toDateStr,
          isCurrent: isCurrentStr === 'true',
          link,
        });
      }

      return { ok: true, cyclones };
    } catch (_) {
      return { ok: false, cyclones: [] };
    }
  });

  const evaluated = (allActive.cyclones || []).map((c) => {
    const dist = round(haversineKm(lat, lon, c.lat, c.lon), 0);
    return { ...c, distanceKm: dist };
  }).sort((a, b) => a.distanceKm - b.distanceKm);

  const nearbyWithin500Km = evaluated.filter((c) => c.distanceKm <= 500);
  return {
    feedAvailable: allActive.ok,
    activeWithin500Km: nearbyWithin500Km,
    nearestBasinCyclone: evaluated[0] || null,
  };
}

/**
 * Fetches live 5-point Open-Meteo GFS atmospheric grid (+-0.5 deg N/S/E/W + center)
 * in m/s wind units, PLUS Open-Meteo Marine sea_surface_temperature,
 * computing 2D Vector Shear and 850 hPa central-difference relative vorticity.
 */
export async function fetchLiveAtmosphere({ lat = 12, lon = 85 } = {}) {
  const cLat = clamp(Number(lat) || 12, -88, 88);
  const cLon = clamp(Number(lon) || 85, -179, 179);
  const key = `atmo5:${cLat.toFixed(2)},${cLon.toFixed(2)}`;

  return atmoCache.wrap(key, async () => {
    const dDeg = 0.5;
    const ptsLat = [cLat, clamp(cLat + dDeg, -89, 89), clamp(cLat - dDeg, -89, 89), cLat, cLat];
    const ptsLon = [cLon, cLon, cLon, clamp(cLon + dDeg, -180, 180), clamp(cLon - dDeg, -180, 180)];

    const gfsUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${ptsLat.map((v) => v.toFixed(3)).join(',')}` +
      `&longitude=${ptsLon.map((v) => v.toFixed(3)).join(',')}` +
      `&wind_speed_unit=ms` +
      `&current=temperature_2m,relative_humidity_2m,pressure_msl,wind_speed_10m,wind_direction_10m` +
      `&hourly=relative_humidity_600hPa,relative_humidity_500hPa,relative_humidity_700hPa,` +
      `wind_speed_200hPa,wind_direction_200hPa,wind_speed_250hPa,wind_direction_250hPa,` +
      `wind_speed_850hPa,wind_direction_850hPa,temperature_100hPa,temperature_150hPa,temperature_200hPa` +
      `&forecast_days=1`;

    const marineUrl =
      `https://marine-api.open-meteo.com/v1/marine?latitude=${cLat.toFixed(3)}&longitude=${cLon.toFixed(3)}&current=sea_surface_temperature`;

    const fetchWithTimeout = async (url, ms = 4500) => {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), ms);
      try {
        const r = await fetch(url, { signal: c.signal });
        return r.ok ? await r.json() : null;
      } catch (_) {
        return null;
      } finally {
        clearTimeout(t);
      }
    };

    const [gfsData, marineData] = await Promise.all([
      fetchWithTimeout(gfsUrl),
      fetchWithTimeout(marineUrl),
    ]);

    const marineSstC = finiteOrNull(marineData?.current?.sea_surface_temperature) !== null
      ? round(marineData.current.sea_surface_temperature, 2)
      : null;

    const grid = Array.isArray(gfsData) ? gfsData : gfsData ? [gfsData] : [];
    const center = grid[0];
    if (!center?.hourly) {
      return {
        live: false,
        marineSstC,
        source: 'Open-Meteo GFS unreachable (Climatological Fallbacks)',
      };
    }

    const times = center.hourly.time || [];
    const currentPrefix = String(center.current?.time || '').slice(0, 13);
    const idx = Math.max(0, times.findIndex((t) => String(t).startsWith(currentPrefix)));

    const pick = (node, field) => finiteOrNull(node?.hourly?.[field]?.[idx]);

    const airTemp2mC = round(center.current?.temperature_2m, 2);
    const rh2mPct = round(center.current?.relative_humidity_2m, 1);
    const pressureMslHpa = round(center.current?.pressure_msl, 1);
    const wind10mMs = round(center.current?.wind_speed_10m, 2);
    const wind10mKt = wind10mMs !== null ? round(wind10mMs * 1.94384, 1) : null;

    // RH600 with 500/700 hPa average fallback
    let rh600Pct = pick(center, 'relative_humidity_600hPa');
    let rh600Source = 'Open-Meteo GFS 600 hPa';
    if (rh600Pct === null) {
      const rh500 = pick(center, 'relative_humidity_500hPa');
      const rh700 = pick(center, 'relative_humidity_700hPa');
      if (rh500 !== null && rh700 !== null) {
        rh600Pct = (rh500 + rh700) / 2;
        rh600Source = 'Open-Meteo GFS (500/700 hPa Avg)';
      }
    }

    // Upper wind: 200 hPa -> fallback 250 hPa; Lower wind: strictly 850 hPa (never surface)
    let w200 = pick(center, 'wind_speed_200hPa');
    let d200 = pick(center, 'wind_direction_200hPa');
    let upperLevelUsed = '200 hPa';
    if (w200 === null || d200 === null) {
      w200 = pick(center, 'wind_speed_250hPa');
      d200 = pick(center, 'wind_direction_250hPa');
      upperLevelUsed = '250 hPa Fallback';
    }
    const w850 = pick(center, 'wind_speed_850hPa');
    const d850 = pick(center, 'wind_direction_850hPa');

    const toUv = (spd, deg) => {
      const r = (deg * Math.PI) / 180;
      return { u: -spd * Math.sin(r), v: -spd * Math.cos(r) };
    };

    let windShearMs = null;
    if (w200 !== null && d200 !== null && w850 !== null && d850 !== null) {
      const uvUp = toUv(w200, d200);
      const uvLo = toUv(w850, d850);
      windShearMs = round(Math.hypot(uvUp.u - uvLo.u, uvUp.v - uvLo.v), 2);
    }

    // Outflow Temperature T_0: 100 hPa or min across 100/150/200 hPa
    const tCand = [
      pick(center, 'temperature_100hPa'),
      pick(center, 'temperature_150hPa'),
      pick(center, 'temperature_200hPa'),
    ].filter((v) => v !== null);
    const outflowTemp100hPaC = tCand.length > 0 ? round(Math.min(...tCand), 1) : null;

    // 4-point central finite difference 850 hPa relative vorticity:
    // zeta_850 = (v_east - v_west)/dx - (u_north - u_south)/dy
    let zeta850 = null;
    let zetaSource = 'Planetary-Only Baseline';
    if (grid.length === 5) {
      const nW = pick(grid[1], 'wind_speed_850hPa');
      const nD = pick(grid[1], 'wind_direction_850hPa');
      const sW = pick(grid[2], 'wind_speed_850hPa');
      const sD = pick(grid[2], 'wind_direction_850hPa');
      const eW = pick(grid[3], 'wind_speed_850hPa');
      const eD = pick(grid[3], 'wind_direction_850hPa');
      const wW = pick(grid[4], 'wind_speed_850hPa');
      const wD = pick(grid[4], 'wind_direction_850hPa');
      if ([nW, nD, sW, sD, eW, eD, wW, wD].every((x) => x !== null)) {
        const uvN = toUv(nW, nD);
        const uvS = toUv(sW, sD);
        const uvE = toUv(eW, eD);
        const uvW = toUv(wW, wD);
        const dy = 2 * dDeg * 111320;
        const dx = Math.max(10000, dy * Math.cos((cLat * Math.PI) / 180));
        zeta850 = (uvE.v - uvW.v) / dx - (uvN.u - uvS.u) / dy;
        zetaSource = 'Open-Meteo GFS 4-Point Finite Diff (zeta_850)';
      }
    }

    return {
      live: true,
      marineSstC,
      airTemp2mC,
      rh2mPct,
      pressureMslHpa,
      wind10mMs,
      wind10mKt,
      rh600Pct: rh600Pct !== null ? round(rh600Pct, 1) : null,
      rh600Source,
      wind200Ms: w200 !== null ? round(w200, 1) : null,
      wind200DirDeg: d200,
      wind850Ms: w850 !== null ? round(w850, 1) : null,
      wind850DirDeg: d850,
      windShearMs,
      upperLevelUsed,
      outflowTemp100hPaC,
      zeta850,
      zetaSource,
      validTime: times[idx] || center.current?.time || new Date().toISOString(),
      source: 'Open-Meteo GFS (4-Pt Grid + Upper-Air + Marine SST)',
    };
  });
}

function classifySaffirSimpsonAndImd(kt) {
  if (kt >= 137) return { category: 'Super Cyclonic Storm (Cat 5)', imd: 'Super Cyclonic Storm', sshs: 'Category 5' };
  if (kt >= 120) return { category: 'Super Cyclonic Storm (Cat 4)', imd: 'Super Cyclonic Storm', sshs: 'Category 4' };
  if (kt >= 96) return { category: 'Extremely Severe Cyclonic Storm (ESCS / Cat 3)', imd: 'ESCS', sshs: 'Category 2–3' };
  if (kt >= 64) return { category: 'Very Severe Cyclonic Storm (VSCS / Cat 1)', imd: 'VSCS', sshs: 'Category 1' };
  if (kt >= 48) return { category: 'Severe Cyclonic Storm (SCS)', imd: 'SCS', sshs: 'Tropical Storm' };
  if (kt >= 34) return { category: 'Cyclonic Storm (CS)', imd: 'CS', sshs: 'Tropical Storm' };
  if (kt >= 28) return { category: 'Deep Depression (DD)', imd: 'Deep Depression', sshs: 'Tropical Depression' };
  return { category: 'Sub-Cyclonic / Low Thermodynamic Ceiling', imd: 'Low Potential', sshs: 'Minimal' };
}

function classifyGpiTier(gpi, absLat) {
  if (absLat < 4) {
    return {
      tier: 'Very Low',
      reason: 'Insufficient Coriolis Force (|φ| < 4°)',
      equatorialCapped: true,
    };
  }
  if (gpi > 25) return { tier: 'Very High', reason: 'Strong Climatological Genesis Support', equatorialCapped: false };
  if (gpi >= 10) return { tier: 'High', reason: 'Favorable Genesis Potential', equatorialCapped: false };
  if (gpi >= 2) return { tier: 'Moderate', reason: 'Moderate Climatological Genesis Support', equatorialCapped: false };
  return { tier: 'Low', reason: 'Weak Climatological Genesis Support', equatorialCapped: false };
}

/**
 * Physically Exact Cyclone Predictor & Thermodynamic Intensity Ceiling Calculator
 */
export function calculateCyclonePrediction({
  sst = 28.5,
  d26 = 75,
  d20 = 135,
  tchp = null,
  salinitySfc = 33.8,
  salinity50 = 34.5,
  ild = null,
  mld = null,
  blt = null,
  deltaS50 = null,
  lat = 12,
  lon = 85,
  airTemp2mC = null,
  rh2mPct = null,
  rh600 = null,
  windShear = null,
  outflowTempC = null,
  envPressureHpa = null,
  wind10mKt = null,
  zeta850 = null,
  zetaSource = null,
  activeCycloneFeed = null,
  sstSource = null,
}) {
  const sstVal = clamp(finiteOrNull(sst) ?? 28.0, 15, 34);
  const d26Val = sstVal < 26 ? 0 : clamp(finiteOrNull(d26) ?? 65, 0, 350);
  const d20Val = clamp(finiteOrNull(d20) ?? 130, 0, 450);
  const latVal = clamp(finiteOrNull(lat) ?? 12, -45, 45);
  const lonVal = finiteOrNull(lon) ?? 85;
  const absLat = Math.abs(latVal);

  // Fallbacks with explicit provenance flags
  const provenance = {
    sst: sstSource || 'Input / Argo CTD',
    airTemp2m: finiteOrNull(airTemp2mC) !== null ? 'Open-Meteo GFS' : 'Estimated (SST - 1.0°C)',
    rh2m: finiteOrNull(rh2mPct) !== null ? 'Open-Meteo GFS' : 'Estimated (80%)',
    pressureMsl: finiteOrNull(envPressureHpa) !== null ? 'Open-Meteo GFS' : 'Climatology (1010 hPa)',
    rh600: finiteOrNull(rh600) !== null ? 'Open-Meteo GFS' : 'Climatology (60%)',
    windShear: finiteOrNull(windShear) !== null ? 'Open-Meteo GFS Vector Shear' : 'Climatology Default (9 m/s — 850 hPa missing)',
    outflowTemp: finiteOrNull(outflowTempC) !== null ? 'Open-Meteo GFS (100–200 hPa min)' : 'Climatology (-80.0 + 0.35|φ|)',
    vorticity850: finiteOrNull(zeta850) !== null ? (zetaSource || 'Open-Meteo GFS 4-Pt Central Diff') : 'Planetary-Only Baseline (ζ_850 = 0)',
  };

  const t2m = finiteOrNull(airTemp2mC) ?? sstVal - 1.0;
  const rh2m = clamp(finiteOrNull(rh2mPct) ?? 80, 30, 100);
  const pMsl = clamp(finiteOrNull(envPressureHpa) ?? 1010, 960, 1030);
  const rh600Val = clamp(finiteOrNull(rh600) ?? 60, 15, 98);
  const shearVal = clamp(finiteOrNull(windShear) ?? 9.0, 0, 40);
  const t0Climo = -80.0 + 0.35 * Math.min(30, absLat);
  const t0Val = clamp(finiteOrNull(outflowTempC) ?? t0Climo, -92, -35);

  // Step 1: Ocean Heat Content / TCHP (Leipper & Volgenau, 1972)
  const tchpVal =
    sstVal < 26
      ? 0
      : finiteOrNull(tchp) !== null
        ? Math.max(0, finiteOrNull(tchp))
        : (1022 * CP_SEAWATER * 0.52 * (sstVal - 26) * d26Val) / 1e7;

  // Step 3: Emanuel MPI (1988/1995) — Bolton (1980) saturation vapor pressure
  const TsK = sstVal + 273.15;
  const TaK = t2m + 273.15;
  const T0K = t0Val + 273.15;

  const esBolton = (Tc) => 6.112 * Math.exp((17.67 * Tc) / (Tc + 243.5)); // hPa
  const specificHumidity = (eHpa, P_hPa) => (0.622 * eHpa) / Math.max(100, P_hPa - 0.378 * eHpa);

  const e0Star = esBolton(sstVal);
  const q0Star = specificHumidity(e0Star, pMsl);
  const eaAir = (rh2m / 100) * esBolton(t2m);
  const qaAir = specificHumidity(eaAir, pMsl);

  const k0Star = CP_AIR * TsK + LV_LATENT * q0Star;
  const kaAir = CP_AIR * TaK + LV_LATENT * qaAir;

  // True thermodynamic Carnot Efficiency vs Dissipative Heating factor in V_grad
  const trueCarnotEfficiencyPct = clamp(((TsK - T0K) / TsK) * 100, 0, 60);
  const dissipativeHeatingFactor = Math.max(0, (TsK - T0K) / T0K);
  const disequilibrium = Math.max(0, k0Star - kaAir);
  const ckCdRatio = 0.9;

  const vGradMs = Math.sqrt(Math.max(0, ckCdRatio * dissipativeHeatingFactor * disequilibrium));
  const vMpi10mMs = 0.8 * vGradMs;
  const vMpiKt = vMpi10mMs * 1.94384;
  const vMpiKmh = vMpi10mMs * 3.6;
  // Atkinson & Holliday (1977) pressure-wind drop
  const pMinHpa = vMpiKt > 5 ? pMsl - Math.pow(vMpiKt / 6.7, 1 / 0.644) : pMsl;
  const ceilingClass = classifySaffirSimpsonAndImd(vMpiKt);

  // Step 4: Emanuel & Nolan (2004) GPI using 4-point zeta_850 (or f baseline)
  const latRad = (latVal * Math.PI) / 180;
  const fCoriolis = 2 * OMEGA * Math.sin(latRad);
  const zetaVal = zeta850 !== null && Number.isFinite(Number(zeta850)) ? Number(zeta850) : 0;
  const etaAbs = Math.abs(fCoriolis + zetaVal);
  const gpi =
    Math.pow(1e5 * etaAbs, 1.5) *
    Math.pow(rh600Val / 50, 3) *
    Math.pow(vMpi10mMs / 70, 3) *
    Math.pow(1 + 0.1 * shearVal, -2);

  const gpiClassification = classifyGpiTier(gpi, absLat);

  // Check Step 1.1: Active System Status (GDACS within 500km OR P_msl < 1005 && Wind_10m > 17 kt)
  const localMetTrigger =
    pMsl < 1005 && wind10mKt !== null && Number.isFinite(Number(wind10mKt)) && Number(wind10mKt) > 17;
  const gdacsActive = activeCycloneFeed?.activeWithin500Km?.[0] || null;
  const hasActiveCyclone = Boolean(gdacsActive || localMetTrigger);

  const activeSystemStatus = {
    hasActiveCyclone,
    bannerLevel: hasActiveCyclone ? 'ACTIVE' : 'NEUTRAL',
    bannerText: hasActiveCyclone
      ? gdacsActive
        ? `ACTIVE CYCLONE WITHIN 500 KM — ${gdacsActive.name} (${gdacsActive.severity || `${gdacsActive.maxWindKt || '?'} kt`})`
        : `ACTIVE LOW-PRESSURE VORTEX — P_msl ${round(pMsl, 1)} hPa & 10m Wind ${round(wind10mKt, 1)} kt`
      : 'NO ACTIVE CYCLONE — Environmental Potential Only',
    activeCyclone: gdacsActive,
    nearestBasinCyclone: activeCycloneFeed?.nearestBasinCyclone || null,
    localVortexCheck: {
      pMslHpa: round(pMsl, 1),
      wind10mKt: wind10mKt !== null ? round(wind10mKt, 1) : null,
      triggered: localMetTrigger,
      criteria: 'P_msl < 1005 hPa AND Wind_10m > 17 kt',
    },
    gdacsFeedAvailable: activeCycloneFeed?.feedAvailable ?? false,
  };

  // Step 5: Shear-Penalized Rapid Intensification (RI) Score (SHIPS-RII logistic)
  const zRi =
    -2.5 +
    0.025 * (tchpVal - 50) +
    0.06 * (rh600Val - 65) -
    0.35 * (shearVal - 6.0) +
    0.03 * (vMpiKt - 100);
  let riScorePct = 100 / (1 + Math.exp(-clamp(zRi, -20, 20)));
  let shearCapped = false;
  if (shearVal > 12.5) {
    riScorePct = Math.min(riScorePct, 15);
    shearCapped = true;
  }

  // Step 6: Cold Wake & Barrier Layer Assessment
  const salSfcVal = Number.isFinite(Number(salinitySfc)) ? Number(salinitySfc) : 34.0;
  const sal50Val = Number.isFinite(Number(salinity50)) ? Number(salinity50) : salSfcVal;
  const deltaS50Val = deltaS50 !== null && Number.isFinite(Number(deltaS50)) ? Number(deltaS50) : sal50Val - salSfcVal;
  const bltVal = blt !== null && Number.isFinite(Number(blt)) ? Number(blt) : 0;

  let coldWakeRisk = 'Moderate';
  let coldWakeReason = 'Intermediate thermocline depth (40–70 m)';
  if (d26Val > 70 || (bltVal > 15 && deltaS50Val > 0.5)) {
    coldWakeRisk = 'Low';
    coldWakeReason =
      bltVal > 15 && deltaS50Val > 0.5
        ? `Strong Barrier Layer (BLT ${round(bltVal, 1)} m, ΔS₅₀ +${round(deltaS50Val, 2)} PSU) limits cooling`
        : `Deep 26°C Isotherm (D26 = ${round(d26Val, 1)} m > 70 m)`;
  } else if (d26Val < 40 && bltVal < 10) {
    coldWakeRisk = 'High';
    coldWakeReason = `Shallow D26 (${round(d26Val, 1)} m < 40 m) & thin Barrier Layer (BLT ${round(bltVal, 1)} m < 10 m) — rapid surface cooling`;
  }

  let heatFuelLabel = 'Insufficient (< 30 kJ/cm²)';
  if (tchpVal >= 120) heatFuelLabel = 'Extreme Core Fuel (≥ 120 kJ/cm²)';
  else if (tchpVal >= 80) heatFuelLabel = 'High Cyclone Fuel (80–120 kJ/cm²)';
  else if (tchpVal >= 50) heatFuelLabel = 'Moderate Sustaining Fuel (50–80 kJ/cm²)';
  else if (tchpVal >= 30) heatFuelLabel = 'Marginal Fuel (30–50 kJ/cm²)';

  return {
    activeSystemStatus,
    inputs: {
      sst: round(sstVal, 2),
      d26: round(d26Val, 1),
      d20: round(d20Val, 1),
      tchp: round(tchpVal, 2),
      lat: round(latVal, 3),
      lon: round(lonVal, 3),
      airTemp2mC: round(t2m, 2),
      rh2mPct: round(rh2m, 1),
      rh600: round(rh600Val, 1),
      windShear: round(shearVal, 2),
      outflowTempC: round(t0Val, 1),
      envPressureHpa: round(pMsl, 1),
      salinitySfc: round(salSfcVal, 2),
      salinity50: round(sal50Val, 2),
      ild: ild !== null ? round(ild, 1) : null,
      mld: mld !== null ? round(mld, 1) : null,
      blt: round(bltVal, 1),
      deltaS50: round(deltaS50Val, 2),
    },
    provenance,
    tchp: round(tchpVal, 2),
    heatFuelLabel,
    d26: round(d26Val, 1),
    d20: round(d20Val, 1),
    mpiLabel: 'Theoretical Intensity Ceiling (MPI) — NOT an active storm warning',
    mpiGradMs: round(vGradMs, 1),
    mpiMs: round(vMpi10mMs, 1),
    mpiKt: round(vMpiKt, 1),
    mpiKmh: round(vMpiKmh, 1),
    minCentralPressureHpa: round(pMinHpa, 0),
    category: ceilingClass.category,
    imdClass: ceilingClass.imd,
    sshsClass: ceilingClass.sshs,
    carnotEfficiencyPct: round(trueCarnotEfficiencyPct, 1),
    dissipativeHeatingRatio: round(dissipativeHeatingFactor, 3),
    gpi: round(gpi, 2),
    gpiTier: gpiClassification.tier,
    gpiReason: gpiClassification.reason,
    equatorialCapped: gpiClassification.equatorialCapped,
    zeta850: round(zetaVal, 7),
    fCoriolis: round(fCoriolis, 7),
    riDisplay: hasActiveCyclone ? `${Math.round(riScorePct)}%` : 'N/A — No Active Vortex',
    riEnvironmentScorePct: Math.round(riScorePct),
    riShearCapped: shearCapped,
    coldWakeRisk,
    coldWakeReason,
    deltaS50: round(deltaS50Val, 2),
    blt: round(bltVal, 1),
    ild: ild !== null ? round(ild, 1) : null,
    mld: mld !== null ? round(mld, 1) : null,
    formulas: {
      tchp: 'TCHP = (1/10^7) ∫₀^D26 ρ(z)·c_p·(T(z)-26) dz  [c_p=3990 J/kg·K] (Leipper & Volgenau 1972)',
      mpi: 'V_grad = √(0.9·((Ts-T0)/T0)·(k0*-ka)), V_10m = 0.8·V_grad; ε_Carnot = (Ts-T0)/Ts (Emanuel 1995)',
      gpi: 'GPI = |10^5 η|^(3/2)·(RH600/50)^3·(V_10m/70)^3·(1+0.1 V_shear)^-2 (Emanuel & Nolan 2004)',
    },
  };
}

// ============================================================================
// MODULE 2: REAL VOLCANO & TSUNAMI PREDICTOR
// ============================================================================

export const VOLCANO_CATALOG = [
  {
    id: 'barren-island',
    name: 'Barren Island',
    region: 'Andaman Volcanic Arc (India)',
    type: 'Stratovolcano (Active)',
    ventType: 'SUBAERIAL_ISLAND',
    lat: 12.278,
    lon: 93.858,
    summitElevationM: 354,
    ventDepthM: 0,
    oceanDepthM: 1800,
    lastKnownEruption: '2022',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'narcondam',
    name: 'Narcondam',
    region: 'Andaman Volcanic Arc (India)',
    type: 'Stratovolcano (Dormant)',
    ventType: 'SUBAERIAL_ISLAND',
    lat: 13.43,
    lon: 94.28,
    summitElevationM: 710,
    ventDepthM: 0,
    oceanDepthM: 1650,
    lastKnownEruption: 'Holocene',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'krakatau',
    name: 'Anak Krakatau',
    region: 'Sunda Strait Volcanic Arc',
    type: 'Caldera / Phreatomagmatic',
    ventType: 'SUBMARINE_SHALLOW',
    lat: -6.102,
    lon: 105.423,
    summitElevationM: 157,
    ventDepthM: 25,
    oceanDepthM: 250,
    lastKnownEruption: '2024',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'piton-fournaise',
    name: 'Piton de la Fournaise',
    region: 'Réunion Hotspot (SW Indian Ocean)',
    type: 'Shield Volcano (Frequent)',
    ventType: 'SUBAERIAL_ISLAND',
    lat: -21.244,
    lon: 55.708,
    summitElevationM: 2632,
    ventDepthM: 0,
    oceanDepthM: 3500,
    lastKnownEruption: '2023',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'karthala',
    name: 'Karthala',
    region: 'Comoros Archipelago (W Indian Ocean)',
    type: 'Shield Volcano',
    ventType: 'SUBAERIAL_ISLAND',
    lat: -11.75,
    lon: 43.35,
    summitElevationM: 2361,
    ventDepthM: 0,
    oceanDepthM: 2800,
    lastKnownEruption: '2007',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'kairei-vent',
    name: 'Kairei Hydrothermal Vent Field',
    region: 'Central Indian Ridge Triple Junction',
    type: 'Submarine Black-Smoker Rift',
    ventType: 'SUBMARINE_DEEP',
    lat: -25.32,
    lon: 70.04,
    summitElevationM: -2420,
    ventDepthM: 2420,
    oceanDepthM: 2420,
    lastKnownEruption: 'Active Hydrothermal Venting',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'edmond-vent',
    name: 'Edmond Hydrothermal Field',
    region: 'Central Indian Ridge',
    type: 'Submarine Rift Vent',
    ventType: 'SUBMARINE_DEEP',
    lat: -23.878,
    lon: 69.597,
    summitElevationM: -3290,
    ventDepthM: 3290,
    oceanDepthM: 3290,
    lastKnownEruption: 'Active Hydrothermal Venting',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'andaman-rift',
    name: 'Andaman Back-Arc Rift',
    region: 'Andaman Sea Spreading Center',
    type: 'Submarine Rift Zone',
    ventType: 'SUBMARINE_DEEP',
    lat: 10.5,
    lon: 94.3,
    summitElevationM: -1900,
    ventDepthM: 1900,
    oceanDepthM: 2100,
    lastKnownEruption: 'Seismic-Hydrothermal Zone',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
  {
    id: 'carlsberg-ridge',
    name: 'Carlsberg Ridge Vent Zone',
    region: 'NW Indian Ocean Mid-Ocean Ridge',
    type: 'Submarine Spreading Ridge',
    ventType: 'SUBMARINE_DEEP',
    lat: 5.5,
    lon: 61.5,
    summitElevationM: -2800,
    ventDepthM: 2800,
    oceanDepthM: 3100,
    lastKnownEruption: 'Active Mid-Ocean Spreading',
    baselineAlert: 'UNMONITORED_BASELINE',
  },
];

export function findNearestVolcano(lat = 10, lon = 80) {
  const la = Number.isFinite(Number(lat)) ? Number(lat) : 10;
  const lo = Number.isFinite(Number(lon)) ? Number(lon) : 80;
  let best = VOLCANO_CATALOG[0];
  let bestDist = Infinity;
  for (const v of VOLCANO_CATALOG) {
    const d = haversineKm(la, lo, v.lat, v.lon);
    if (d < bestDist) {
      bestDist = d;
      best = v;
    }
  }
  return { ...best, distanceKm: round(bestDist, 1) };
}

/**
 * Fetches live 30-day USGS ComCat seismicity for BOTH:
 *  - 150 km volcanic-tectonic swarm window (filtered to shallow depth < 25 km for unrest scoring)
 *  - 400 km regional tectonic context (checked for Mw >= 6.5 & depth < 70 km tsunami trigger)
 * Never assumes 0 quakes if the API fails (marks `Seismic Feed Offline`).
 */
export async function fetchNearbySeismicity(lat, lon, _radiusKm = 150, days = 30) {
  const key = `usgs2:${Number(lat).toFixed(2)},${Number(lon).toFixed(2)},${days}`;
  return seismicCache.wrap(key, async () => {
    const end = new Date();
    const start = new Date(end.getTime() - days * 86400000);
    const sevenDaysAgoMs = end.getTime() - 7 * 86400000;

    const url400 =
      `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson` +
      `&starttime=${start.toISOString()}&endtime=${end.toISOString()}` +
      `&latitude=${lat}&longitude=${lon}&maxradiuskm=400&minmagnitude=2.0&orderby=time`;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url400, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const features = json?.features || [];

      const all400 = features.map((f) => {
        const coords = f.geometry?.coordinates || [lon, lat, 10];
        const eqLon = Number(coords[0]);
        const eqLat = Number(coords[1]);
        const eqDepthKm = Number.isFinite(Number(coords[2])) ? Number(coords[2]) : 10;
        const distKm = haversineKm(lat, lon, eqLat, eqLon);
        return {
          id: f.id,
          mag: Number(f.properties?.mag),
          place: f.properties?.place,
          time: f.properties?.time ? new Date(f.properties.time).toISOString() : null,
          timeMs: f.properties?.time || 0,
          depthKm,
          distanceKm: round(distKm, 1),
          lat: eqLat,
          lon: eqLon,
        };
      }).filter((e) => Number.isFinite(e.mag));

      // Vent swarm filter: <= 150 km and shallow volcanic-tectonic (< 25 km)
      const swarm150 = all400.filter((e) => e.distanceKm <= 150 && e.depthKm < 25);
      const swarm7d = swarm150.filter((e) => e.timeMs >= sevenDaysAgoMs);
      const mags150 = swarm150.map((e) => e.mag);
      const maxMag150 = mags150.length ? Math.max(...mags150) : null;
      const meanDepth150 = swarm150.length
        ? swarm150.reduce((s, e) => s + e.depthKm, 0) / swarm150.length
        : null;

      // Regional tsunamigenic quake check: Mw >= 6.5 and depth < 70 km within 400 km
      const tsunamigenicQuakes = all400.filter((e) => e.mag >= 6.5 && e.depthKm < 70);
      const regionalMags = all400.map((e) => e.mag);

      return {
        live: true,
        status: 'LIVE',
        count150KmShallow: swarm150.length,
        count7dShallow: swarm7d.length,
        count400KmRegional: all400.length,
        quakesPerDay150: round(swarm150.length / days, 2),
        maxMagnitude150: maxMag150 !== null ? round(maxMag150, 1) : null,
        maxMagnitude400: regionalMags.length ? round(Math.max(...regionalMags), 1) : null,
        meanDepthKm150: meanDepth150 !== null ? round(meanDepth150, 1) : null,
        tsunamigenicQuake: tsunamigenicQuakes[0] || null,
        events: swarm150.slice(0, 8),
        allRegionalEvents: all400.slice(0, 8),
        source: 'USGS ComCat Live FDSN (150km shallow swarm + 400km regional)',
      };
    } catch (err) {
      return {
        live: false,
        status: 'Seismic Feed Offline',
        error: err.message,
        count150KmShallow: null,
        count7dShallow: null,
        count400KmRegional: null,
        quakesPerDay150: null,
        maxMagnitude150: null,
        meanDepthKm150: null,
        tsunamigenicQuake: null,
        events: [],
        source: 'Seismic Feed Offline (USGS ComCat unreachable)',
      };
    }
  });
}

/**
 * Fetches official Smithsonian GVP Weekly Volcanic Activity RSS feed to see if any
 * catalog volcano has a current Weekly Report (defaults to Unmonitored / Baseline if silent).
 */
export async function fetchVolcanoAlertStatus(volcano) {
  if (!volcano) return { available: false, status: 'Unmonitored / Baseline', score: null, weight: 0 };

  const gvpData = await gvpCache.wrap('gvp-weekly-rss', async () => {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4500);
      const res = await fetch('https://volcano.si.edu/news/WeeklyVolcanoRSS.xml', { signal: c.signal });
      clearTimeout(t);
      if (!res.ok) return { ok: false, items: [] };
      const xml = await res.text();
      const rawItems = xml.split('<item>').slice(1);
      const items = rawItems.map((b) => {
        const title = (b.match(/<title>([\s\S]*?)<\/title>/i) || [])[1]?.trim() || '';
        const ptStr = (b.match(/<georss:point>([\s\S]*?)<\/georss:point>/i) || [])[1]?.trim() || '';
        const [pLat, pLon] = ptStr.split(/\s+/).map(Number);
        const link = (b.match(/<link>([\s\S]*?)<\/link>/i) || [])[1]?.trim() || null;
        return { title, lat: pLat, lon: pLon, link };
      });
      return { ok: true, items };
    } catch (_) {
      return { ok: false, items: [] };
    }
  });

  if (!gvpData.ok) {
    return {
      available: false,
      status: 'Unmonitored / Baseline (GVP Feed Offline)',
      alertTier: 'UNMONITORED',
      score: null,
      weight: 0,
      firmsStatus: volcano.ventDepthM > 0 ? 'N/A (Submarine Vent)' : 'Unmonitored',
    };
  }

  const nameLower = volcano.name.toLowerCase();
  const match = (gvpData.items || []).find((item) => {
    const tMatch = item.title.toLowerCase().includes(nameLower);
    const dMatch =
      Number.isFinite(item.lat) &&
      Number.isFinite(item.lon) &&
      haversineKm(volcano.lat, volcano.lon, item.lat, item.lon) <= 50;
    return tMatch || dMatch;
  });

  if (match) {
    const isNewEruption = /new eruptive|continuing eruptive/i.test(match.title);
    return {
      available: true,
      status: isNewEruption ? 'GVP Active Eruptive Report (Advisory)' : 'GVP Weekly Report',
      alertTier: 'ADVISORY',
      reportTitle: match.title,
      reportLink: match.link,
      score: 45,
      weight: 0.25,
      firmsStatus: volcano.ventDepthM > 0 ? 'N/A (Submarine Vent)' : 'See GVP Satellite Summary',
    };
  }

  return {
    available: true,
    status: 'Quiet / Baseline (No active GVP report)',
    alertTier: 'BASELINE',
    score: null,
    weight: 0, // Quiet / baseline (no active GVP report -> zero unrest penalty)
    firmsStatus: volcano.ventDepthM > 0 ? 'N/A (Submarine Vent)' : 'No active GVP thermal anomaly',
  };
}

/**
 * Regional Indian Ocean climatological potential temperature theta_clim(sigma_theta)
 * approximated from WOA18 deep Indian Ocean thermocline/abyssal T-S structure.
 */
function woaIndianOceanClimatologyAtSigma(sigmaTheta, depthM) {
  if (depthM >= 2500) return { thetaClim: 1.75, salClim: 34.72 };
  if (depthM >= 1500) return { thetaClim: 1.75 + ((2500 - depthM) / 1000) * 2.1, salClim: 34.75 };
  if (Number.isFinite(sigmaTheta) && sigmaTheta > 27.3) {
    return { thetaClim: Math.max(1.5, 4.0 - (sigmaTheta - 27.3) * 4.5), salClim: 34.8 };
  }
  return { thetaClim: Math.max(1.8, 2.0 + 25.0 * Math.exp(-depthM / 360)), salClim: 34.9 };
}

/**
 * Module 2 Step 3: Argo Deep Plume Check with <= 100 km spatial gate & vent_depth - 400 depth gate.
 */
export function extractAbyssalPlumeFromProfile(profileData, volcano = null) {
  const levels = profileData?.physics?.levels || profileData?.levels || profileData?.profile || [];
  if (!levels.length || !Number.isFinite(profileData?.lat) || !Number.isFinite(profileData?.lon)) {
    return {
      available: false,
      inRange: false,
      distanceKm: null,
      weight: 0,
      deepestDepthM: null,
      deepestTempC: null,
      potentialTempC: null,
      climatologyThetaC: null,
      deltaThetaC: null,
      deltaSalinityPsu: null,
      hydrothermalAnomalyFlag: false,
      thermalPlumeStatus: 'No live Argo CTD profile attached',
    };
  }

  const valid = levels
    .filter((l) => Number.isFinite(Number(l.depth)) && Number.isFinite(Number(l.temp)))
    .sort((a, b) => Number(a.depth) - Number(b.depth));

  if (!valid.length) {
    return {
      available: false,
      inRange: false,
      distanceKm: null,
      weight: 0,
      thermalPlumeStatus: 'No valid QC 1–2 Argo levels',
    };
  }

  const floatMaxDepth = Number(valid[valid.length - 1].depth);
  const vLat = volcano?.lat ?? profileData.lat;
  const vLon = volcano?.lon ?? profileData.lon;
  const ventDepth = Number(volcano?.ventDepthM ?? 2000);
  const distKm = volcano ? haversineKm(profileData.lat, profileData.lon, vLat, vLon) : 0;

  if (distKm > 100) {
    return {
      available: false,
      inRange: false,
      distanceKm: round(distKm, 1),
      floatMaxDepthM: round(floatMaxDepth, 1),
      ventDepthM: ventDepth,
      weight: 0,
      deepestDepthM: round(floatMaxDepth, 1),
      deepestTempC: round(Number(valid[valid.length - 1].temp), 3),
      deltaThetaC: null,
      hydrothermalAnomalyFlag: false,
      thermalPlumeStatus: `Out of Sensor Range (${Math.round(distKm)} km > 100 km gate) — Plume undetectable`,
    };
  }

  const requiredDepth = Math.max(0, ventDepth - 400);
  if (floatMaxDepth < requiredDepth) {
    return {
      available: false,
      inRange: true,
      distanceKm: round(distKm, 1),
      floatMaxDepthM: round(floatMaxDepth, 1),
      ventDepthM: ventDepth,
      weight: 0,
      deepestDepthM: round(floatMaxDepth, 1),
      deepestTempC: round(Number(valid[valid.length - 1].temp), 3),
      deltaThetaC: null,
      hydrothermalAnomalyFlag: false,
      thermalPlumeStatus: `Insufficient Depth (Float max ${Math.round(floatMaxDepth)} m vs vent ${ventDepth} m)`,
    };
  }

  // Pick level closest to vent depth within ventDepth +- 300 m (or deepest level if ventDepth <= 400 m)
  const targetDepth = ventDepth > 0 ? clamp(ventDepth, valid[0].depth, floatMaxDepth) : valid[valid.length - 1].depth;
  const nearestLvl = valid.reduce((best, cur) =>
    Math.abs(Number(cur.depth) - targetDepth) < Math.abs(Number(best.depth) - targetDepth) ? cur : best
  );

  const z = Number(nearestLvl.depth);
  const t = Number(nearestLvl.temp);
  const s = Number.isFinite(Number(nearestLvl.salinity ?? nearestLvl.psal)) ? Number(nearestLvl.salinity ?? nearestLvl.psal) : 34.75;
  const theta = computePotentialTemperature(t, s, z) ?? t;
  const sigmaTheta = computeSigmaTheta(t, s, z);
  const clim = woaIndianOceanClimatologyAtSigma(sigmaTheta, z);
  const deltaTheta = theta - clim.thetaClim;
  const deltaS = s - clim.salClim;
  const hydrothermalAnomaly = deltaTheta > 0.05 && Math.abs(deltaS) > 0.005;

  return {
    available: true,
    inRange: true,
    distanceKm: round(distKm, 1),
    floatMaxDepthM: round(floatMaxDepth, 1),
    ventDepthM: ventDepth,
    weight: 0.35,
    deepestDepthM: round(z, 1),
    deepestTempC: round(t, 3),
    potentialTempC: round(theta, 3),
    sigmaTheta: round(sigmaTheta, 3),
    climatologyThetaC: round(clim.thetaClim, 3),
    deltaThetaC: round(deltaTheta, 3),
    deltaSalinityPsu: round(deltaS, 3),
    hydrothermalAnomalyFlag: hydrothermalAnomaly,
    thermalPlumeStatus: hydrothermalAnomaly
      ? `ACTIVE PLUME ANOMALY (Δθ +${round(deltaTheta, 2)}°C, ΔS ${deltaS >= 0 ? '+' : ''}${round(deltaS, 3)} PSU)`
      : `Within Range (${Math.round(distKm)} km) — Baseline Normal (Δθ ${deltaTheta >= 0 ? '+' : ''}${round(deltaTheta, 2)}°C)`,
  };
}

function classifyHydrostaticBoiling(depthM) {
  const z = Math.max(0, Number(depthM) || 0);
  const pHydroMpa = 0.101325 + (RHO_DEEP * GRAVITY * z) / 1e6;
  let zone;
  let explosivitySuppressed = false;
  if (z === 0) {
    zone = 'Subaerial (Atmospheric — Explosive Potential)';
  } else if (z <= 100) {
    zone = 'Surtseyan / Phreatomagmatic Explosive Zone';
  } else if (z <= 500) {
    zone = 'Transitional Gas-Driven Explosive Zone';
  } else if (z <= 2950) {
    zone = 'High-Pressure Suppressed Boiling (Effusive Pillow Lava)';
    explosivitySuppressed = true;
  } else {
    zone = 'Supercritical Regime (Boiling Physically Impossible)';
    explosivitySuppressed = true;
  }

  return {
    pressureMpa: round(pHydroMpa, 2),
    criticalPressureMpa: CRITICAL_PRESSURE_MPA,
    zone,
    explosivitySuppressed,
    criticalRatio: round(pHydroMpa / CRITICAL_PRESSURE_MPA, 2),
  };
}

/**
 * Physically Validated Volcano, Mogi Deformation & Tsunami Predictor.
 */
export function calculateVolcanoPrediction({
  volcanoId = 'barren-island',
  lat = 12.278,
  lon = 93.858,
  observerLat = 12.278,
  observerLon = 93.858,
  simulationMode = false,
  seismicData = null,
  plumeData = null,
  alertStatus = null,
  // Simulation-only overrides (MUST remain null in Live Mode when unmonitored)
  simQuakes30d = null,
  simQuakes7d = null,
  simMaxMagnitude = null,
  upliftCm = null,
  tiltUrad = null,
  chamberDepthKm = 4.5,
  so2FluxTonnesDay = null,
  simPlumeDeltaTheta = null,
  ventDepthM = null,
  oceanDepthM = null,
  tsunamiAdvisoryActive = false,
}) {
  const cat = VOLCANO_CATALOG.find((v) => v.id === volcanoId) || VOLCANO_CATALOG[0];
  const vLat = finiteOrNull(lat) ?? cat.lat;
  const vLon = finiteOrNull(lon) ?? cat.lon;
  const obsLat = finiteOrNull(observerLat) ?? vLat;
  const obsLon = finiteOrNull(observerLon) ?? vLon;
  const vDepth = finiteOrNull(ventDepthM) !== null ? clamp(finiteOrNull(ventDepthM), 0, 6000) : cat.ventDepthM;
  const hOcean = finiteOrNull(oceanDepthM) !== null ? clamp(finiteOrNull(oceanDepthM), 50, 6000) : cat.oceanDepthM;
  const dKm = clamp(finiteOrNull(chamberDepthKm) ?? 4.5, 0.5, 25);

  const ventType =
    cat.ventType ||
    (vDepth === 0 ? 'SUBAERIAL_ISLAND' : vDepth <= 500 ? 'SUBMARINE_SHALLOW' : 'SUBMARINE_DEEP');

  // ---- Step 1: Seismic Energy & Swarm Anomaly (fix 10^0 J bug) ----
  const seismicFeedLive = Boolean(seismicData?.live);
  let n30d = seismicFeedLive ? seismicData.count150KmShallow : null;
  let n7d = seismicFeedLive ? seismicData.count7dShallow : null;
  let mMax = seismicFeedLive ? seismicData.maxMagnitude150 : null;
  let meanDepthKm = seismicFeedLive ? seismicData.meanDepthKm150 : null;
  let seismicEventsList = seismicFeedLive ? (seismicData.events || []) : [];

  if (simulationMode) {
    if (finiteOrNull(simQuakes30d) !== null) {
      n30d = Math.max(0, Math.round(finiteOrNull(simQuakes30d)));
      n7d = finiteOrNull(simQuakes7d) !== null
        ? Math.max(0, Math.round(finiteOrNull(simQuakes7d)))
        : Math.round((n30d / 30) * 7);
    } else if (n30d === null) {
      n30d = 0;
      n7d = 0;
    }
    if (finiteOrNull(simMaxMagnitude) !== null && n30d > 0) {
      mMax = clamp(finiteOrNull(simMaxMagnitude), 0, 9.5);
    }
  }

  let totalEnergyJ = null;
  let energyDisplay = 'Seismic Feed Offline';
  let log10Energy = null;
  let equivMag = null;
  let swarmAccel = null;

  if (n30d !== null) {
    if (n30d === 0) {
      totalEnergyJ = 0;
      energyDisplay = '0 J';
      equivMag = null;
      swarmAccel = 0;
    } else {
      if (seismicEventsList.length > 0 && !simulationMode) {
        totalEnergyJ = seismicEventsList.reduce((acc, e) => acc + Math.pow(10, 4.8 + 1.5 * e.mag), 0);
      } else {
        const mag = mMax ?? 2.5;
        totalEnergyJ = n30d * Math.pow(10, 4.8 + 1.5 * (mag - 0.35));
      }
      log10Energy = Math.log10(totalEnergyJ);
      equivMag = (log10Energy - 4.8) / 1.5;
      energyDisplay = `${totalEnergyJ.toExponential(2)} J (10^${round(log10Energy, 2)} J)`;
      swarmAccel = (n7d / 7) / Math.max(0.1, n30d / 30);
    }
  }

  // ---- Step 2: Hydrostatic Pressure & Boiling Regimes ----
  const hydrostatic = classifyHydrostaticBoiling(vDepth);

  // ---- Step 3: Argo Deep Plume (with <= 100 km spatial gate) ----
  const activeDeltaTheta =
    simulationMode && finiteOrNull(simPlumeDeltaTheta) !== null
      ? finiteOrNull(simPlumeDeltaTheta)
      : plumeData?.available
        ? plumeData.deltaThetaC
        : null;

  // ---- Step 4: Mogi Crustal Deformation (Simulation Mode ONLY unless verified GNSS feed) ----
  const mogiActive = Boolean(simulationMode && finiteOrNull(upliftCm) !== null);
  let mogi = {
    active: false,
    nu: 0.25,
    muGpa: 10,
    assumedChamberRadiusM: 1000,
    chamberDepthKm: dKm,
    upliftCm: null,
    tiltUrad: null,
    so2FluxTonnesDay: null,
    deltaVolumeM3: null,
    predictedMaxTiltUrad: null,
    overpressureMPa: null,
    status: 'Unmonitored in Live Mode (Weight = 0) — Toggle Simulation Mode to run Mogi forward model',
  };

  if (mogiActive) {
    const dhM = clamp(Number(upliftCm), 0, 500) / 100;
    const dM = dKm * 1000;
    const nu = 0.25;
    const muPa = 10e9; // 10 GPa crustal shear modulus
    const aM = 1000; // explicitly stated assumed chamber radius a = 1000 m
    const deltaVolumeM3 = (Math.PI * dhM * dM * dM) / (1 - nu);
    const tauMaxRad = (0.858 * (1 - nu) * deltaVolumeM3) / (Math.PI * Math.pow(dM, 3));
    const overpressurePa = (muPa * deltaVolumeM3) / (Math.PI * Math.pow(aM, 3));
    mogi = {
      active: true,
      nu,
      muGpa: 10,
      assumedChamberRadiusM: aM,
      chamberDepthKm: dKm,
      upliftCm: round(Number(upliftCm), 2),
      tiltUrad: tiltUrad !== null && Number.isFinite(Number(tiltUrad)) ? round(Number(tiltUrad), 1) : round(tauMaxRad * 1e6, 1),
      so2FluxTonnesDay: so2FluxTonnesDay !== null && Number.isFinite(Number(so2FluxTonnesDay)) ? round(Number(so2FluxTonnesDay), 0) : null,
      deltaVolumeM3: round(deltaVolumeM3, 0),
      predictedMaxTiltUrad: round(tauMaxRad * 1e6, 1),
      overpressureMPa: round(overpressurePa / 1e6, 2),
      status: 'Simulation Mode (Mogi 1958 point source; μ = 10 GPa, assumed radius a = 1000 m)',
    };
  }

  // ---- Step 5: Normalized Risk Over Active Sensors ONLY ----
  const activeSignals = [];
  let seisScore = null;
  if (n30d !== null) {
    if (n30d === 0) {
      seisScore = 0;
    } else {
      const mVal = mMax ?? 2.0;
      const shallowBonus = meanDepthKm !== null && meanDepthKm < 10 ? 15 : 0;
      seisScore = clamp(
        15 * Math.max(0, mVal - 2.5) +
          10 * Math.log(1 + (n7d ?? 0)) +
          10 * Math.max(0, (swarmAccel ?? 0) - 1.5) +
          shallowBonus,
        0,
        100
      );
    }
    activeSignals.push({ name: 'USGS Swarm Seismicity (<150 km, <25 km depth)', score: seisScore, weight: 0.55 });
  }

  let plumeScore = null;
  if (activeDeltaTheta !== null && (simulationMode || plumeData?.available)) {
    plumeScore = clamp((activeDeltaTheta - 0.03) * 400, 0, 100);
    activeSignals.push({ name: 'Argo Deep Plume (Δθ)', score: plumeScore, weight: 0.35 });
  }

  if (alertStatus?.score !== null && alertStatus?.score !== undefined && alertStatus?.weight > 0) {
    activeSignals.push({ name: 'GVP / Thermal Alert', score: alertStatus.score, weight: alertStatus.weight });
  }

  if (simulationMode && mogiActive) {
    const defScore = clamp((Number(upliftCm) / 25) * 80 + ((Number(so2FluxTonnesDay) || 0) / 3000) * 20, 0, 100);
    activeSignals.push({ name: 'Simulated Deformation / SO₂', score: defScore, weight: 0.4 });
  }

  let rawRisk = null;
  if (activeSignals.length > 0) {
    const wSum = activeSignals.reduce((s, x) => s + x.weight, 0);
    const wScore = activeSignals.reduce((s, x) => s + x.weight * x.score, 0);
    rawRisk = wSum > 0 ? wScore / wSum : 0;
  }

  const allLiveZero = !simulationMode && activeSignals.length > 0 && activeSignals.every((s) => s.score === 0);
  let riskPct = rawRisk !== null ? Math.round(rawRisk) : null;
  let riskDisplay;
  let statusBanner;
  let estVei;

  if (rawRisk === null) {
    riskDisplay = 'Unmonitored / Feed Offline';
    statusBanner = 'SENSORS OFFLINE';
    estVei = 'N/A (Feed Offline)';
  } else if (allLiveZero || rawRisk < 5) {
    riskPct = Math.max(0, Math.round(rawRisk));
    riskDisplay = '< 5% — Background / Quiet';
    statusBanner = 'BACKGROUND / QUIET';
    estVei = 'N/A (No Unrest)';
  } else if (rawRisk >= 70) {
    riskDisplay = `${riskPct}% — High Unrest / Critical`;
    statusBanner = 'WARNING — ELEVATED UNREST';
    estVei = hydrostatic.explosivitySuppressed ? 'Effusive (Suppressed)' : 'Est. VEI 3–4';
  } else if (rawRisk >= 45) {
    riskDisplay = `${riskPct}% — Watch`;
    statusBanner = 'WATCH';
    estVei = hydrostatic.explosivitySuppressed ? 'Effusive Potential' : 'Est. VEI 2–3';
  } else {
    riskDisplay = `${riskPct}% — Advisory`;
    statusBanner = 'ADVISORY';
    estVei = 'Est. VEI 1–2';
  }

  // ---- Step 6: Tsunami Celerity & Trigger Validation ----
  const cMs = Math.sqrt(GRAVITY * hOcean);
  const cKmh = cMs * 3.6;
  const distToObsKm = haversineKm(vLat, vLon, obsLat, obsLon);
  const bearingToObsDeg = bearingDeg(vLat, vLon, obsLat, obsLon);
  const etaMinutes = (distToObsKm / Math.max(1, cKmh)) * 60;

  const tsunamigenicEq = seismicData?.tsunamigenicQuake || null;
  const activeShallowExplosive = Boolean((rawRisk !== null && rawRisk >= 45) && vDepth < 500 && !hydrostatic.explosivitySuppressed);
  const tsunamiTriggerMet = Boolean(tsunamigenicEq || activeShallowExplosive || tsunamiAdvisoryActive);

  let tsunamiPotential = 'Negligible';
  let tsunamiReason =
    vDepth > 1500
      ? `No active tsunamigenic trigger. Deep mid-ocean ridge basaltic eruptions at ${vDepth} m rarely generate tsunamis.`
      : 'No M_w ≥ 6.5 shallow (<70 km) earthquake, shallow explosive eruption, or tsunami advisory active.';

  if (tsunamiTriggerMet) {
    tsunamiPotential = 'Elevated — Active Trigger Detected';
    tsunamiReason = tsunamigenicEq
      ? `Regional M_w ${tsunamigenicEq.mag} shallow earthquake (${tsunamigenicEq.depthKm} km depth)`
      : activeShallowExplosive
        ? `Elevated shallow explosive unrest (vent depth ${vDepth} m < 500 m)`
        : 'NOAA / INCOIS Tsunami Advisory active';
  }

  return {
    simulationMode: Boolean(simulationMode),
    modeLabel: simulationMode ? 'WHAT-IF SIMULATION MODE' : 'LIVE MONITORING MODE',
    volcano: {
      ...cat,
      ventType,
      ventDepthM: vDepth,
      oceanDepthM: hOcean,
    },
    inputs: {
      ventDepthM: vDepth,
      oceanDepthM: hOcean,
      chamberDepthKm: dKm,
      upliftCm: mogi.upliftCm,
      tiltUrad: mogi.tiltUrad,
      so2FluxTonnesDay: mogi.so2FluxTonnesDay,
      simQuakes30d: n30d,
      simMaxMagnitude: mMax,
      simPlumeDeltaTheta: activeDeltaTheta,
    },
    observerDistanceKm: round(distToObsKm, 1),
    observerBearingDeg: Math.round(bearingToObsDeg),
    seismic: {
      live: seismicFeedLive,
      status: seismicData?.status || (simulationMode ? 'SIMULATED' : 'Seismic Feed Offline'),
      n30d,
      n7d,
      maxMagnitude: mMax,
      meanDepthKm,
      swarmAcceleration: swarmAccel !== null ? round(swarmAccel, 2) : null,
      totalEnergyJ: totalEnergyJ !== null ? totalEnergyJ : null,
      energyDisplay,
      equivMag: equivMag !== null ? round(equivMag, 2) : null,
      score: seisScore !== null ? Math.round(seisScore) : null,
    },
    mogi,
    hydrostatic,
    abyssalPlume: {
      deltaThetaC: activeDeltaTheta !== null ? round(activeDeltaTheta, 3) : null,
      status: plumeData?.thermalPlumeStatus || (simulationMode && activeDeltaTheta != null ? `Simulated Δθ +${round(activeDeltaTheta, 2)}°C` : 'No float attached'),
      inRange: Boolean(plumeData?.inRange),
      distanceKm: plumeData?.distanceKm ?? null,
      hydrothermalAnomalyFlag: Boolean(plumeData?.hydrothermalAnomalyFlag),
      score: plumeScore !== null ? Math.round(plumeScore) : null,
    },
    externalAlert: alertStatus || {
      available: false,
      status: 'Quiet / Baseline',
      weight: 0,
      firmsStatus: vDepth > 0 ? 'N/A (Submarine Vent)' : 'Baseline',
    },
    activeSensorCount: activeSignals.length,
    activeSignals,
    riskPct,
    riskDisplay,
    status: statusBanner,
    estVei,
    tsunami: {
      potential: tsunamiPotential,
      triggerMet: tsunamiTriggerMet,
      reason: tsunamiReason,
      celerityMs: round(cMs, 1),
      celerityKmh: round(cKmh, 1),
      etaMinutes: round(etaMinutes, 1),
      etaLabel: 'First-Order Constant-Depth Estimate',
      averageBasinDepthM: hOcean,
      midOceanRidgeNote:
        vDepth >= 1500
          ? `Deep submarine vents (${vDepth} m) erupting effusively under >${hydrostatic.pressureMpa} MPa hydrostatic pressure rarely displace sufficient water column to generate transoceanic tsunamis.`
          : null,
    },
    formulas: {
      seismic: 'E = Σ 10^(4.8 + 1.5·M_i) [0 J if N=0]; M_eq = (log10(E) - 4.8)/1.5 (Gutenberg-Richter 1956)',
      hydrostatic: 'P_hydro = 0.101325 + (ρ·g·z)/10⁶ [Critical Pressure = 29.8 MPa at ~2,950 m]',
      mogi: 'ΔV = π·Δh·d²/(1-ν); τ_max = 0.858(1-ν)ΔV/(πd³); ΔP = μΔV/(πa³) [ν=0.25, μ=10 GPa, a=1000 m]',
      tsunami: 'c = √(g·H) (Shallow-water First-Order Constant-Depth Estimate)',
    },
  };
}
