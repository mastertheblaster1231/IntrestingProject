/**
 * Client-side Physics Engines for Cyclone Predictor & Volcano / Tsunami Predictor
 * ================================================================================
 * Strictly synchronized 1-to-1 with backend/services/hazardPredictors.js (Modules 1 & 2):
 *  - Cyclone: Leipper & Volgenau (1972) TCHP (c_p=3990), Bolton (1980) q(e,P),
 *    Emanuel MPI (V_10m = 0.8 * V_grad; True Carnot (Ts-T0)/Ts vs dissipative (Ts-T0)/T0),
 *    Emanuel & Nolan (2004) GPI with |phi|<4 deg equatorial gate & calibrated tiers,
 *    shear-penalized SHIPS-RII RI score (capped <=15% when V_shear > 12.5 m/s),
 *    Active System Status gate, and BLT/ILD/MLD Cold Wake Risk.
 *  - Volcano & Tsunami: Live Monitoring vs What-If Simulation separation (unmonitored = null, w=0),
 *    USGS 150 km shallow swarm & 0 J formatting, corrected 0/100/500/2950 m boiling regimes,
 *    Argo <=100 km plume gate, Mogi point source (mu=10 GPa, a=1000 m) in Simulation Mode only,
 *    active-sensor normalized Risk, and Tsunami Threat Gate.
 */

const CP_SEAWATER = 3990;
const OMEGA = 7.2921e-5;
const LV_LATENT = 2.501e6;
const CP_AIR = 1005.7;
const GRAVITY = 9.80665;
const RHO_DEEP = 1028;
const CRITICAL_PRESSURE_MPA = 29.8;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v, d = 2) {
  const n = finiteOrNull(v);
  if (n === null) return null;
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export const INDIAN_OCEAN_VOLCANOES = [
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

function quickSigma0(T, S) {
  const t = Number.isFinite(T) ? T : 24;
  const s = Number.isFinite(S) ? S : 35;
  const rhow = 999.842594 + 6.793952e-2 * t - 9.09529e-3 * t * t + 1.001685e-4 * t ** 3;
  const a = 0.824493 - 4.0899e-3 * t + 7.6438e-5 * t * t;
  const b = -5.72466e-3 + 1.0227e-4 * t;
  return rhow + a * s + b * Math.pow(Math.max(0, s), 1.5) + 4.8314e-4 * s * s - 1000;
}

export function extractArgoCycloneSeed(argoProfile, latFallback = 12, lonFallback = 85) {
  const pts = argoProfile?.profile || argoProfile?.levels || argoProfile?.physics?.levels || [];
  const valid = pts
    .filter((p) => p && Number.isFinite(Number(p.depth)) && Number.isFinite(Number(p.temp ?? p.temperature)))
    .map((p) => {
      const temp = Number(p.temp ?? p.temperature);
      const salinity = Number.isFinite(Number(p.salinity ?? p.psal)) ? Number(p.salinity ?? p.psal) : 35.0;
      const sigma = quickSigma0(temp, salinity);
      return { depth: Number(p.depth), temp, salinity, rho: 1000 + sigma, sigma };
    })
    .sort((a, b) => a.depth - b.depth);

  if (valid.length === 0) {
    return { sst: 28.5, d26: 75, d20: 135, tchp: 72, salinitySfc: 33.8, salinity50: 34.5, blt: 8, ild: null, mld: null, deltaS50: 0.7, lat: latFallback, lon: lonFallback };
  }

  if (valid[0].depth > 0) valid.unshift({ ...valid[0], depth: 0 });
  const sst = valid[0].temp;

  const findCross = (threshold, getter, below = true, startZ = 0) => {
    for (let i = 0; i < valid.length - 1; i++) {
      if (valid[i + 1].depth < startZ) continue;
      const v1 = getter(valid[i]);
      const v2 = getter(valid[i + 1]);
      if (below && v1 >= threshold && v2 < threshold) {
        return valid[i].depth + ((threshold - v1) / (v2 - v1)) * (valid[i + 1].depth - valid[i].depth);
      }
      if (!below && v1 <= threshold && v2 > threshold) {
        return valid[i].depth + ((threshold - v1) / (v2 - v1)) * (valid[i + 1].depth - valid[i].depth);
      }
    }
    return null;
  };

  let d26 = 0;
  let tchp = 0;
  if (sst >= 26) {
    const crossed = findCross(26, (p) => p.temp, true, 0);
    d26 = crossed ?? valid[valid.length - 1].depth;
    const clipped = valid.filter((p) => p.depth < d26);
    clipped.push({ depth: d26, temp: 26, rho: 1022 });
    for (let i = 0; i < clipped.length - 1; i++) {
      const dz = Math.max(0, clipped[i + 1].depth - clipped[i].depth);
      const y1 = clipped[i].rho * CP_SEAWATER * Math.max(0, clipped[i].temp - 26);
      const y2 = clipped[i + 1].rho * CP_SEAWATER * Math.max(0, clipped[i + 1].temp - 26);
      tchp += (0.5 * (y1 + y2) * dz) / 1e7;
    }
  }

  const d20 = sst >= 20 ? (findCross(20, (p) => p.temp, true, 0) ?? valid[valid.length - 1].depth) : 0;

  const interp = (zTarget, field) => {
    const c = Math.max(valid[0].depth, Math.min(valid[valid.length - 1].depth, zTarget));
    for (let i = 0; i < valid.length - 1; i++) {
      if (valid[i].depth <= c && valid[i + 1].depth >= c) {
        const f = (c - valid[i].depth) / Math.max(1e-6, valid[i + 1].depth - valid[i].depth);
        return valid[i][field] + f * (valid[i + 1][field] - valid[i][field]);
      }
    }
    return valid[0][field];
  };

  const refZ = valid[valid.length - 1].depth >= 10 ? 10 : valid[0].depth;
  const t10 = interp(refZ, 'temp');
  const s10sig = interp(refZ, 'sigma');
  const ild = findCross(t10 - 0.5, (p) => p.temp, true, refZ);
  const mld = findCross(s10sig + 0.125, (p) => p.sigma, false, refZ);
  const blt = ild != null && mld != null ? Math.max(0, ild - mld) : 0;

  const s5 = interp(5, 'salinity');
  const s50 = interp(50, 'salinity');

  return {
    sst: Number(sst.toFixed(2)),
    d26: Number(d26.toFixed(1)),
    d20: Number(d20.toFixed(1)),
    tchp: Number(tchp.toFixed(2)),
    salinitySfc: Number(s5.toFixed(2)),
    salinity50: Number(s50.toFixed(2)),
    deltaS50: Number((s50 - s5).toFixed(2)),
    ild: ild != null ? Number(ild.toFixed(1)) : null,
    mld: mld != null ? Number(mld.toFixed(1)) : null,
    blt: Number(blt.toFixed(1)),
    lat: Number.isFinite(argoProfile?.lat) ? argoProfile.lat : latFallback,
    lon: Number.isFinite(argoProfile?.lon) ? argoProfile.lon : lonFallback,
  };
}

export function computeCycloneModel({
  sst = 28.5,
  d26 = 75,
  d20 = 135,
  tchp = null,
  salinitySfc = 33.8,
  salinity50 = 34.5,
  ild = null,
  mld = null,
  blt = 0,
  deltaS50 = null,
  lat = 12,
  lon = 85,
  airTemp2mC = null,
  rh2mPct = 80,
  rh600 = 70,
  windShear = 9,
  outflowTempC = -73,
  envPressureHpa = 1010,
  zeta850 = 0,
  hasActiveCyclone = false,
  activeCyclone = null,
}) {
  const sstVal = clamp(finiteOrNull(sst) ?? 28.5, 15, 34);
  const d26Val = sstVal < 26 ? 0 : clamp(finiteOrNull(d26) ?? 0, 0, 350);
  const d20Val = clamp(finiteOrNull(d20) ?? 130, 0, 450);
  const latVal = clamp(finiteOrNull(lat) ?? 12, -45, 45);
  const absLat = Math.abs(latVal);
  const t2m = finiteOrNull(airTemp2mC) ?? sstVal - 1.0;
  const rh2m = clamp(finiteOrNull(rh2mPct) ?? 80, 30, 100);
  const rh600Val = clamp(finiteOrNull(rh600) ?? 70, 15, 98);
  const shearVal = clamp(finiteOrNull(windShear) ?? 9, 0, 40);
  const t0Val = clamp(finiteOrNull(outflowTempC) ?? (-80 + 0.35 * Math.min(30, absLat)), -92, -35);
  const pMsl = clamp(finiteOrNull(envPressureHpa) ?? 1010, 960, 1030);

  const tchpVal =
    sstVal < 26
      ? 0
      : finiteOrNull(tchp) !== null
        ? Math.max(0, finiteOrNull(tchp))
        : (1022 * CP_SEAWATER * 0.52 * (sstVal - 26) * d26Val) / 1e7;

  const TsK = sstVal + 273.15;
  const TaK = t2m + 273.15;
  const T0K = t0Val + 273.15;
  const esBolton = (Tc) => 6.112 * Math.exp((17.67 * Tc) / (Tc + 243.5));
  const specificQ = (e, P) => (0.622 * e) / Math.max(100, P - 0.378 * e);

  const q0Star = specificQ(esBolton(sstVal), pMsl);
  const qaAir = specificQ((rh2m / 100) * esBolton(t2m), pMsl);

  const k0Star = CP_AIR * TsK + LV_LATENT * q0Star;
  const kaAir = CP_AIR * TaK + LV_LATENT * qaAir;

  const carnotEfficiencyPct = clamp(((TsK - T0K) / TsK) * 100, 0, 60);
  const dissFactor = Math.max(0, (TsK - T0K) / T0K);
  const vGradMs = Math.sqrt(Math.max(0, 0.9 * dissFactor * Math.max(0, k0Star - kaAir)));
  const vMpi10mMs = 0.8 * vGradMs;
  const mpiKt = vMpi10mMs * 1.94384;
  const mpiKmh = vMpi10mMs * 3.6;
  const minPressureHpa = mpiKt > 5 ? pMsl - Math.pow(mpiKt / 6.7, 1 / 0.644) : pMsl;

  const latRad = (latVal * Math.PI) / 180;
  const f = 2 * OMEGA * Math.sin(latRad);
  const etaAbs = Math.abs(f + (Number(zeta850) || 0));
  const gpi =
    Math.pow(1e5 * etaAbs, 1.5) *
    Math.pow(rh600Val / 50, 3) *
    Math.pow(vMpi10mMs / 70, 3) *
    Math.pow(1 + 0.1 * shearVal, -2);

  let gpiTier = 'Low';
  let gpiReason = 'Weak Climatological Genesis Support';
  const equatorialCapped = absLat < 4;
  if (equatorialCapped) {
    gpiTier = 'Very Low';
    gpiReason = 'Insufficient Coriolis Force (|φ| < 4°)';
  } else if (gpi > 25) {
    gpiTier = 'Very High';
    gpiReason = 'Strong Climatological Genesis Support';
  } else if (gpi >= 10) {
    gpiTier = 'High';
    gpiReason = 'Favorable Genesis Potential';
  } else if (gpi >= 2) {
    gpiTier = 'Moderate';
    gpiReason = 'Moderate Climatological Genesis Support';
  }

  const zRi =
    -2.5 +
    0.025 * (tchpVal - 50) +
    0.06 * (rh600Val - 65) -
    0.35 * (shearVal - 6.0) +
    0.03 * (mpiKt - 100);
  let riEnvPct = 100 / (1 + Math.exp(-clamp(zRi, -20, 20)));
  const riShearCapped = shearVal > 12.5;
  if (riShearCapped) riEnvPct = Math.min(riEnvPct, 15);

  const dS50 = deltaS50 !== null && Number.isFinite(Number(deltaS50)) ? Number(deltaS50) : Number(salinity50) - Number(salinitySfc);
  const bltVal = Number.isFinite(Number(blt)) ? Math.max(0, Number(blt)) : 0;

  let coldWakeRisk = 'Moderate';
  if (d26Val > 70 || (bltVal > 15 && dS50 > 0.5)) coldWakeRisk = 'Low';
  else if (d26Val < 40 && bltVal < 10) coldWakeRisk = 'High';

  let category = 'Sub-Cyclonic / Low Thermodynamic Ceiling';
  if (mpiKt >= 137) category = 'Super Cyclonic Storm (Cat 5 Ceiling)';
  else if (mpiKt >= 120) category = 'Super Cyclonic Storm (Cat 4 Ceiling)';
  else if (mpiKt >= 96) category = 'Extremely Severe Cyclonic Storm (ESCS / Cat 3)';
  else if (mpiKt >= 64) category = 'Very Severe Cyclonic Storm (VSCS / Cat 1)';
  else if (mpiKt >= 48) category = 'Severe Cyclonic Storm (SCS Ceiling)';
  else if (mpiKt >= 34) category = 'Cyclonic Storm (CS Ceiling)';
  else if (mpiKt >= 28) category = 'Deep Depression (DD Ceiling)';

  let fuelLabel = 'Insufficient (< 30 kJ/cm²)';
  if (tchpVal >= 120) fuelLabel = 'Extreme Core Fuel (≥ 120 kJ/cm²)';
  else if (tchpVal >= 80) fuelLabel = 'High Cyclone Fuel (80–120 kJ/cm²)';
  else if (tchpVal >= 50) fuelLabel = 'Moderate Sustaining Fuel (50–80 kJ/cm²)';
  else if (tchpVal >= 30) fuelLabel = 'Marginal Fuel (30–50 kJ/cm²)';

  return {
    lon,
    hasActiveCyclone,
    activeCyclone,
    mpiLabel: 'Theoretical Intensity Ceiling (MPI) — NOT an active storm warning',
    tchp: round(tchpVal, 2),
    fuelLabel,
    d26: round(d26Val, 1),
    d20: round(d20Val, 1),
    mpiGradMs: round(vGradMs, 1),
    mpiMs: round(vMpi10mMs, 1),
    mpiKt: round(mpiKt, 1),
    mpiKmh: round(mpiKmh, 1),
    minCentralPressureHpa: round(minPressureHpa, 0),
    category,
    carnotEfficiencyPct: round(carnotEfficiencyPct, 1),
    gpi: round(gpi, 2),
    gpiTier,
    gpiReason,
    equatorialCapped,
    riDisplay: hasActiveCyclone ? `${Math.round(riEnvPct)}%` : 'N/A — No Active Vortex',
    riEnvironmentScorePct: Math.round(riEnvPct),
    riShearCapped,
    coldWakeRisk,
    deltaS50: round(dS50, 2),
    blt: round(bltVal, 1),
    ild,
    mld,
  };
}

export function extractArgoAbyssalPlume(argoProfile, volcano = null) {
  const pts = argoProfile?.profile || argoProfile?.levels || argoProfile?.physics?.levels || [];
  const valid = pts
    .filter((p) => p && Number.isFinite(Number(p.depth)) && Number.isFinite(Number(p.temp ?? p.temperature)))
    .sort((a, b) => Number(a.depth) - Number(b.depth));

  if (!valid.length || !Number.isFinite(argoProfile?.lat) || !Number.isFinite(argoProfile?.lon)) {
    return {
      available: false,
      inRange: false,
      distanceKm: null,
      deepestDepthM: null,
      deepestTempC: null,
      deltaThetaC: null,
      status: 'No Argo CTD profile attached',
    };
  }

  const floatMaxDepth = Number(valid[valid.length - 1].depth);
  const vDepth = Number(volcano?.ventDepthM ?? 2000);
  const distKm = volcano ? haversineKm(argoProfile.lat, argoProfile.lon, volcano.lat, volcano.lon) : 0;

  if (distKm > 100) {
    return {
      available: false,
      inRange: false,
      distanceKm: round(distKm, 1),
      deepestDepthM: round(floatMaxDepth, 1),
      deepestTempC: round(Number(valid[valid.length - 1].temp ?? valid[valid.length - 1].temperature), 3),
      deltaThetaC: null,
      status: `Out of Sensor Range (${Math.round(distKm)} km > 100 km)`,
    };
  }

  if (floatMaxDepth < Math.max(0, vDepth - 400)) {
    return {
      available: false,
      inRange: true,
      distanceKm: round(distKm, 1),
      deepestDepthM: round(floatMaxDepth, 1),
      deepestTempC: round(Number(valid[valid.length - 1].temp ?? valid[valid.length - 1].temperature), 3),
      deltaThetaC: null,
      status: `Insufficient Depth (${Math.round(floatMaxDepth)} m vs vent ${vDepth} m)`,
    };
  }

  const deepest = valid[valid.length - 1];
  const z = Number(deepest.depth);
  const t = Number(deepest.temp ?? deepest.temperature);
  const climT = z >= 2500 ? 1.75 : z >= 1500 ? 1.75 + ((2500 - z) / 1000) * 2.1 : 2.0 + 25 * Math.exp(-z / 360);
  const dt = t - climT;

  return {
    available: true,
    inRange: true,
    distanceKm: round(distKm, 1),
    deepestDepthM: round(z, 1),
    deepestTempC: round(t, 3),
    deltaThetaC: round(dt, 3),
    status: dt > 0.05 ? `Plume Δθ +${dt.toFixed(2)}°C (In Range)` : `Normal Baseline (${Math.round(distKm)} km)`,
  };
}

export function computeVolcanoModel({
  volcanoId = 'barren-island',
  observerLat = 12,
  observerLon = 85,
  simulationMode = false,
  liveSeismic = null,
  livePlume = null,
  liveAlert = null,
  simQuakes30d = 0,
  simMaxMagnitude = 0,
  upliftCm = 0,
  tiltUrad = 0,
  chamberDepthKm = 4.5,
  so2FluxTonnesDay = 0,
  simPlumeDeltaTheta = 0,
  ventDepthM = null,
  oceanDepthM = null,
}) {
  const cat = INDIAN_OCEAN_VOLCANOES.find((v) => v.id === volcanoId) || INDIAN_OCEAN_VOLCANOES[0];
  const vDepth = finiteOrNull(ventDepthM) !== null ? clamp(finiteOrNull(ventDepthM), 0, 6000) : cat.ventDepthM;
  const hOcean = clamp(finiteOrNull(oceanDepthM) ?? cat.oceanDepthM, 50, 6000);
  const dKm = clamp(finiteOrNull(chamberDepthKm) ?? 4.5, 0.5, 25);

  const seismicLive = Boolean(liveSeismic?.live);
  const n30 = simulationMode ? Math.max(0, Math.round(Number(simQuakes30d) || 0)) : (seismicLive ? liveSeismic.n30d : null);
  const n7 = simulationMode ? Math.round((n30 / 30) * 7) : (seismicLive ? liveSeismic.n7d : null);
  const mMax = simulationMode ? (n30 > 0 ? clamp(Number(simMaxMagnitude) || 2.5, 0, 9.5) : null) : (seismicLive ? liveSeismic.maxMagnitude : null);

  let energyDisplay = 'Seismic Feed Offline';
  let equivMag = null;
  let swarmAccel = null;
  if (n30 !== null) {
    if (n30 === 0) {
      energyDisplay = '0 J';
      swarmAccel = 0;
    } else {
      const E = n30 * Math.pow(10, 4.8 + 1.5 * Math.max(0, (mMax ?? 2.5) - 0.35));
      const logE = Math.log10(E);
      equivMag = round((logE - 4.8) / 1.5, 2);
      energyDisplay = `${E.toExponential(2)} J (10^${round(logE, 2)} J)`;
      swarmAccel = round((n7 / 7) / Math.max(0.1, n30 / 30), 2);
    }
  }

  // Corrected boiling regimes
  const pHydroMpa = 0.101325 + (RHO_DEEP * GRAVITY * Math.max(0, vDepth)) / 1e6;
  let boilingZone = 'Subaerial (Atmospheric — Explosive Potential)';
  let explosivitySuppressed = false;
  if (vDepth > 0 && vDepth <= 100) boilingZone = 'Surtseyan / Phreatomagmatic Explosive Zone';
  else if (vDepth > 100 && vDepth <= 500) boilingZone = 'Transitional Gas-Driven Explosive Zone';
  else if (vDepth > 500 && vDepth <= 2950) {
    boilingZone = 'High-Pressure Suppressed Boiling (Effusive Pillow Lava)';
    explosivitySuppressed = true;
  } else if (vDepth > 2950) {
    boilingZone = 'Supercritical Regime (Boiling Physically Impossible)';
    explosivitySuppressed = true;
  }

  // Mogi ONLY when Simulation Mode active
  let deltaVolumeM3 = null;
  let overpressureMPa = null;
  let predictedMaxTiltUrad = null;
  if (simulationMode) {
    const nu = 0.25;
    const mu = 10e9;
    const aM = 1000;
    const dhM = clamp(Number(upliftCm) || 0, 0, 500) / 100;
    const dM = dKm * 1000;
    deltaVolumeM3 = Math.round((Math.PI * dhM * dM * dM) / (1 - nu));
    predictedMaxTiltUrad = round(((0.858 * (1 - nu) * deltaVolumeM3) / (Math.PI * dM ** 3)) * 1e6, 1);
    overpressureMPa = round(((mu * deltaVolumeM3) / (Math.PI * aM ** 3)) / 1e6, 2);
  }

  // Active sensors risk weighted average
  const activeSignals = [];
  if (n30 !== null) {
    const seisScore =
      n30 === 0
        ? 0
        : clamp(
            15 * Math.max(0, (mMax ?? 2) - 2.5) +
              10 * Math.log(1 + (n7 ?? 0)) +
              10 * Math.max(0, (swarmAccel ?? 0) - 1.5),
            0,
            100
          );
    activeSignals.push({ score: seisScore, weight: 0.55 });
  }
  const activeDt = simulationMode ? Number(simPlumeDeltaTheta) : (livePlume?.available ? livePlume.deltaThetaC : null);
  if (activeDt !== null && Number.isFinite(activeDt)) {
    activeSignals.push({ score: clamp((activeDt - 0.03) * 400, 0, 100), weight: 0.35 });
  }
  if (liveAlert?.score != null && liveAlert?.weight > 0) {
    activeSignals.push({ score: liveAlert.score, weight: liveAlert.weight });
  }
  if (simulationMode) {
    const defS = clamp((Number(upliftCm) / 25) * 80 + (Number(so2FluxTonnesDay) / 3000) * 20, 0, 100);
    activeSignals.push({ score: defS, weight: 0.4 });
  }

  let riskPct = null;
  let riskDisplay = 'Unmonitored / Feed Offline';
  let status = 'SENSORS OFFLINE';
  let estVei = 'N/A (Feed Offline)';
  if (activeSignals.length > 0) {
    const wSum = activeSignals.reduce((s, x) => s + x.weight, 0);
    const raw = wSum > 0 ? activeSignals.reduce((s, x) => s + x.weight * x.score, 0) / wSum : 0;
    const allZero = !simulationMode && activeSignals.every((s) => s.score === 0);
    riskPct = Math.round(raw);
    if (allZero || raw < 5) {
      riskDisplay = '< 5% — Background / Quiet';
      status = 'BACKGROUND / QUIET';
      estVei = 'N/A (No Unrest)';
    } else if (raw >= 70) {
      riskDisplay = `${riskPct}% — High Unrest`;
      status = 'WARNING';
      estVei = explosivitySuppressed ? 'Effusive (Suppressed)' : 'Est. VEI 3–4';
    } else if (raw >= 45) {
      riskDisplay = `${riskPct}% — Watch`;
      status = 'WATCH';
      estVei = explosivitySuppressed ? 'Effusive Potential' : 'Est. VEI 2–3';
    } else {
      riskDisplay = `${riskPct}% — Advisory`;
      status = 'ADVISORY';
      estVei = 'Est. VEI 1–2';
    }
  }

  const cMs = Math.sqrt(GRAVITY * hOcean);
  const cKmh = cMs * 3.6;
  const distanceKm = haversineKm(cat.lat, cat.lon, observerLat, observerLon);
  const bearing = bearingDeg(cat.lat, cat.lon, observerLat, observerLon);
  const etaMinutes = (distanceKm / Math.max(1, cKmh)) * 60;
  const activeExplosive = Boolean(riskPct !== null && riskPct >= 45 && vDepth < 500 && !explosivitySuppressed);
  const tsunamiPotential = activeExplosive ? 'Elevated — Shallow Explosive Unrest' : 'Negligible';

  return {
    simulationMode,
    volcano: {
      ...cat,
      ventDepthM: vDepth,
      oceanDepthM: hOcean,
      distanceKm: round(distanceKm, 1),
      bearingDeg: Math.round(bearing),
    },
    seismic: {
      live: seismicLive,
      status: liveSeismic?.status || (simulationMode ? 'SIMULATED' : 'Seismic Feed Offline'),
      n30d: n30,
      n7d: n7,
      maxMagnitude: mMax,
      swarmAcceleration: swarmAccel,
      energyDisplay,
      equivMag,
    },
    hydrostatic: {
      pressureMpa: round(pHydroMpa, 2),
      criticalPressureMpa: CRITICAL_PRESSURE_MPA,
      zone: boilingZone,
      explosivitySuppressed,
    },
    mogi: {
      active: simulationMode,
      deltaVolumeM3,
      overpressureMPa,
      predictedMaxTiltUrad,
      upliftCm: simulationMode ? upliftCm : null,
      tiltUrad: simulationMode ? tiltUrad : null,
      so2FluxTonnesDay: simulationMode ? so2FluxTonnesDay : null,
    },
    riskPct,
    riskDisplay,
    status,
    estVei,
    tsunami: {
      potential: tsunamiPotential,
      celerityMs: round(cMs, 1),
      celerityKmh: round(cKmh, 1),
      etaMinutes: round(etaMinutes, 1),
      etaLabel: 'First-Order Constant-Depth Estimate',
      midOceanRidgeNote:
        vDepth >= 1500
          ? `Deep mid-ocean ridge eruptions at ${vDepth} m rarely generate tsunamis.`
          : null,
    },
  };
}
