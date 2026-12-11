/**
 * hazardCalculators.js
 * ====================
 * Pure client-side precision oceanographic & geophysical calculators matching
 * backend/services/hazardPredictors.js for instant 0ms interactive calculations:
 *
 * Cyclone Physics:
 *   - Leipper & Volgenau (1972) TCHP integration above 26C isotherm (kJ/cm^2)
 *   - Emanuel (1988, 1995) Maximum Potential Intensity (MPI) & Central Pressure
 *   - Emanuel & Nolan (2004) Genesis Potential Index (GPI)
 *   - SHIPS-style Rapid Intensification (RI) Probability (%)
 *
 * Volcano & Tsunami Physics:
 *   - Mogi (1958) Crustal Inflation Volume & Magma Chamber Overpressure (MPa)
 *   - Hydrostatic Submarine Boiling & Phreatomagmatic Explosivity (MPa)
 *   - Gutenberg-Richter Daily Seismic Energy (log10 J)
 *   - Shallow/Deep-Water Tsunami Celerity c = sqrt(g * H) & Propagation ETA
 */

const CP_SEAWATER = 4178; // J / (kg * degC)
const OMEGA = 7.292115e-5; // rad/s
const LV_LATENT = 2.5e6; // J/kg
const CP_AIR = 1004; // J/(kg*K)
const GRAVITY = 9.80665; // m/s^2

const round = (v, dec = 2) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** dec;
  return Math.round(v * f) / f;
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(clamp(a, 0, 1)));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLam = toRad(lon2 - lon1);
  const y = Math.sin(dLam) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLam);
  return Math.round((toDeg(Math.atan2(y, x)) + 360) % 360);
}

export const INDIAN_OCEAN_VOLCANOES = [
  {
    id: 'barren-island',
    name: 'Barren Island',
    region: 'Andaman Volcanic Arc (India)',
    type: 'Stratovolcano (Active)',
    lat: 12.278,
    lon: 93.858,
    summitElevationM: 354,
    ventDepthM: 0,
    oceanDepthM: 1800,
    lastKnownEruption: '2022',
    baselineAlert: 'ADVISORY',
  },
  {
    id: 'narcondam',
    name: 'Narcondam',
    region: 'Andaman Volcanic Arc (India)',
    type: 'Stratovolcano (Dormant)',
    lat: 13.43,
    lon: 94.28,
    summitElevationM: 710,
    ventDepthM: 0,
    oceanDepthM: 1650,
    lastKnownEruption: 'Holocene',
    baselineAlert: 'NORMAL',
  },
  {
    id: 'krakatau',
    name: 'Anak Krakatau',
    region: 'Sunda Strait Volcanic Arc',
    type: 'Caldera / Phreatomagmatic',
    lat: -6.102,
    lon: 105.423,
    summitElevationM: 157,
    ventDepthM: 25,
    oceanDepthM: 250,
    lastKnownEruption: '2024',
    baselineAlert: 'WATCH',
  },
  {
    id: 'piton-fournaise',
    name: 'Piton de la Fournaise',
    region: 'Réunion Hotspot (SW Indian Ocean)',
    type: 'Shield Volcano (Frequent)',
    lat: -21.244,
    lon: 55.708,
    summitElevationM: 2632,
    ventDepthM: 0,
    oceanDepthM: 3500,
    lastKnownEruption: '2023',
    baselineAlert: 'ADVISORY',
  },
  {
    id: 'karthala',
    name: 'Karthala',
    region: 'Comoros Archipelago (W Indian Ocean)',
    type: 'Shield Volcano',
    lat: -11.75,
    lon: 43.35,
    summitElevationM: 2361,
    ventDepthM: 0,
    oceanDepthM: 2800,
    lastKnownEruption: '2007',
    baselineAlert: 'NORMAL',
  },
  {
    id: 'kairei-vent',
    name: 'Kairei Hydrothermal Vent Field',
    region: 'Central Indian Ridge Triple Junction',
    type: 'Submarine Black-Smoker Rift',
    lat: -25.32,
    lon: 70.04,
    summitElevationM: -2420,
    ventDepthM: 2420,
    oceanDepthM: 2420,
    lastKnownEruption: 'Active Hydrothermal Venting',
    baselineAlert: 'NORMAL',
  },
  {
    id: 'edmond-vent',
    name: 'Edmond Hydrothermal Field',
    region: 'Central Indian Ridge',
    type: 'Submarine Rift Vent',
    lat: -23.878,
    lon: 69.597,
    summitElevationM: -3290,
    ventDepthM: 3290,
    oceanDepthM: 3290,
    lastKnownEruption: 'Active Hydrothermal Venting',
    baselineAlert: 'NORMAL',
  },
  {
    id: 'andaman-rift',
    name: 'Andaman Back-Arc Rift',
    region: 'Andaman Sea Spreading Center',
    type: 'Submarine Rift Zone',
    lat: 10.5,
    lon: 94.3,
    summitElevationM: -1900,
    ventDepthM: 1900,
    oceanDepthM: 2100,
    lastKnownEruption: 'Seismic-Hydrothermal Zone',
    baselineAlert: 'NORMAL',
  },
  {
    id: 'carlsberg-ridge',
    name: 'Carlsberg Ridge Vent Zone',
    region: 'NW Indian Ocean Mid-Ocean Ridge',
    type: 'Submarine Spreading Ridge',
    lat: 5.5,
    lon: 61.5,
    summitElevationM: -2800,
    ventDepthM: 2800,
    oceanDepthM: 3100,
    lastKnownEruption: 'Active Mid-Ocean Spreading',
    baselineAlert: 'NORMAL',
  },
];

export function extractArgoCycloneSeed(argoProfile, latFallback = 12, lonFallback = 85) {
  const levels = argoProfile?.profile || argoProfile?.levels || [];
  const sorted = [...levels]
    .filter((l) => Number.isFinite(l.depth) && Number.isFinite(l.temperature ?? l.temp))
    .sort((a, b) => a.depth - b.depth);
  if (sorted.length < 2) return null;

  const sfc = sorted[0];
  const sst = sfc.temperature ?? sfc.temp;
  const salinitySfc = sfc.salinity ?? 34.0;
  const lvl50 = sorted.reduce((best, cur) =>
    Math.abs(cur.depth - 50) < Math.abs(best.depth - 50) ? cur : best
  );
  const salinity50 = lvl50.salinity ?? salinitySfc;

  const findIso = (target) => {
    if ((sorted[0].temperature ?? sorted[0].temp) < target) return 0;
    for (let i = 0; i < sorted.length - 1; i++) {
      const tA = sorted[i].temperature ?? sorted[i].temp;
      const tB = sorted[i + 1].temperature ?? sorted[i + 1].temp;
      if (tA >= target && tB < target) {
        const f = (tA - target) / Math.max(1e-6, tA - tB);
        return sorted[i].depth + f * (sorted[i + 1].depth - sorted[i].depth);
      }
    }
    return sorted[sorted.length - 1].depth;
  };

  let tchpJ = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const z1 = sorted[i].depth;
    const z2 = sorted[i + 1].depth;
    const t1 = sorted[i].temperature ?? sorted[i].temp;
    const t2 = sorted[i + 1].temperature ?? sorted[i + 1].temp;
    if (t1 <= 26 && t2 <= 26) break;
    let dz = z2 - z1;
    let excess = (t1 - 26 + (t2 - 26)) / 2;
    if (t1 > 26 && t2 <= 26) {
      dz *= (t1 - 26) / Math.max(1e-6, t1 - t2);
      excess = (t1 - 26) / 2;
    }
    if (excess > 0 && dz > 0) tchpJ += CP_SEAWATER * 1022 * excess * dz;
  }

  return {
    sst: round(sst, 2),
    d26: round(findIso(26), 1),
    d20: round(findIso(20), 1),
    tchp: round(tchpJ * 1e-7, 2),
    salinitySfc: round(salinitySfc, 2),
    salinity50: round(salinity50, 2),
    lat: argoProfile?.lat ?? latFallback,
    lon: argoProfile?.lon ?? lonFallback,
  };
}

export function computeCycloneModel({
  sst = 29.0,
  d26 = 75,
  d20 = 135,
  tchp = null,
  salinitySfc = 33.8,
  salinity50 = 34.6,
  lat = 12.0,
  rh600 = 72,
  windShear = 9.0,
  outflowTempC = -73,
  envPressureHpa = 1008,
  relVorticity1e5 = 1.8,
  ckCdRatio = 0.9,
} = {}) {
  const num = (v, fb) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : fb);
  const Ts = clamp(num(sst, 28.5), 18, 35);
  const T0 = clamp(num(outflowTempC, -73), -90, -45);
  const depth26 = clamp(num(d26, 0), 0, 300);
  const depth20 = clamp(num(d20, 120), 0, 500);
  const latDeg = clamp(num(lat, 10), -45, 45);
  const rh = clamp(num(rh600, 70), 15, 100);
  const shear = clamp(num(windShear, 10), 0, 45);
  const pEnv = clamp(num(envPressureHpa, 1008), 980, 1025);
  const ckCd = clamp(num(ckCdRatio, 0.9), 0.5, 1.4);

  const estTchp =
    tchp != null && Number.isFinite(Number(tchp))
      ? Math.max(0, Number(tchp))
      : Ts > 26 && depth26 > 0
        ? round(CP_SEAWATER * 1022 * 0.62 * (Ts - 26) * depth26 * 1e-7, 2)
        : 0;

  const esSfc = 6.112 * Math.exp((17.67 * Ts) / (Ts + 243.5));
  const qsSfc = (0.622 * esSfc) / Math.max(100, pEnv - esSfc);
  const Ta = Ts - 1.0;
  const eaAir = 0.8 * 6.112 * Math.exp((17.67 * Ta) / (Ta + 243.5));
  const qaAir = (0.622 * eaAir) / Math.max(100, pEnv - eaAir);

  const TsK = Ts + 273.15;
  const T0K = T0 + 273.15;
  const efficiency = Math.max(0, (TsK - T0K) / T0K);
  const deltaK = Math.max(0, CP_AIR * (Ts - Ta) + LV_LATENT * (qsSfc - qaAir));

  const oceanCoupling = clamp(0.68 + 0.32 * (1 - Math.exp(-depth26 / 45)), 0.65, 1.04);
  const shearDamping = 1 / (1 + 0.011 * Math.max(0, shear - 12));
  const latFactor = clamp(Math.sin((Math.abs(latDeg) * Math.PI) / 180) / Math.sin((8 * Math.PI) / 180), 0.35, 1.0);

  const mpiMs = Math.sqrt(Math.max(0, ckCd * efficiency * deltaK * 0.52) * oceanCoupling) *
    (depth26 <= 0 && Ts < 26.2 ? 0.55 : 1.0);
  const achievableMs = mpiMs * shearDamping * clamp(0.7 + 0.3 * (rh / 75), 0.55, 1.08);
  const mpiKnots = round(achievableMs * 1.94384, 1);
  const mpiKmh = round(achievableMs * 3.6, 1);
  const centralPressureHpa = round(pEnv - Math.pow(mpiKnots / 6.3, 1 / 0.644), 1);

  const coriolis = Math.abs(2 * OMEGA * Math.sin((latDeg * Math.PI) / 180));
  const absVort1e5 = coriolis * 1e5 + Math.abs(Number(relVorticity1e5) || 1.5);
  const gpi = round(
    Math.pow(absVort1e5, 1.5) *
      Math.pow(rh / 50, 3) *
      Math.pow(mpiMs / 70, 3) *
      Math.pow(1 + 0.1 * shear, -2),
    2
  );

  const haloclineDeltaS = Math.max(0, (Number(salinity50) || 34.5) - (Number(salinitySfc) || 33.8));
  const barrierLayerBonus = clamp(haloclineDeltaS * 8, 0, 14);
  const riScoreRaw =
    clamp((estTchp - 35) * 0.55, -15, 32) +
    clamp((rh - 55) * 0.75, -18, 24) +
    clamp((15 - shear) * 2.1, -28, 24) +
    clamp((Ts - 26.5) * 6.5, -15, 18) +
    barrierLayerBonus;
  const riProbabilityPct = round(clamp(riScoreRaw * latFactor, 2, 94), 0);
  const genesisProbabilityPct = round(
    clamp((1 - Math.exp(-gpi / 18)) * 92 * (Math.abs(latDeg) < 3.5 ? 0.15 : 1), 2, 95),
    0
  );

  let category = 'Sub-Threshold / Disturbance';
  let alertColor = '#38bdf8';
  if (mpiKnots >= 120) {
    category = 'Super Cyclonic Storm (IMD SuCS / Cat 4–5)';
    alertColor = '#ef4444';
  } else if (mpiKnots >= 90) {
    category = 'Extremely Severe Cyclonic Storm (ESCS / Cat 3)';
    alertColor = '#f97316';
  } else if (mpiKnots >= 64) {
    category = 'Very Severe Cyclonic Storm (VSCS / Cat 1–2)';
    alertColor = '#f59e0b';
  } else if (mpiKnots >= 48) {
    category = 'Severe Cyclonic Storm (SCS)';
    alertColor = '#eab308';
  } else if (mpiKnots >= 34) {
    category = 'Cyclonic Storm (CS)';
    alertColor = '#22d3ee';
  } else if (mpiKnots >= 28) {
    category = 'Deep Depression';
    alertColor = '#60a5fa';
  }

  return {
    tchpKjCm2: estTchp,
    d26Meters: round(depth26, 1),
    d20Meters: round(depth20, 1),
    mpiKnots,
    mpiKmh,
    centralPressureHpa,
    gpi,
    genesisProbabilityPct,
    riProbabilityPct,
    carnotEfficiencyPct: round(efficiency * 100, 1),
    haloclineDeltaS: round(haloclineDeltaS, 2),
    coldWakeCoolingRisk:
      depth26 < 35 ? 'High (Shallow Thermocline Upwelling)' : depth26 < 70 ? 'Moderate' : 'Low (Deep Warm Core Fuel)',
    category,
    alertColor,
  };
}

export function extractArgoAbyssalPlume(argoProfile) {
  const levels = argoProfile?.profile || argoProfile?.levels || [];
  const deep = levels
    .filter((l) => Number.isFinite(l.depth) && l.depth >= 1000 && Number.isFinite(l.temperature ?? l.temp))
    .sort((a, b) => a.depth - b.depth);

  if (deep.length === 0) {
    return {
      available: false,
      deepestDepthM: null,
      deepestTempC: null,
      expectedBaselineTempC: null,
      abyssalTempAnomalyC: 0,
      thermalPlumeStatus: 'No deep levels (>=1000m)',
    };
  }

  const deepest = deep[deep.length - 1];
  const z = deepest.depth;
  const tMeas = deepest.temperature ?? deepest.temp;
  const knots = [
    [1000, 6.2],
    [1400, 4.6],
    [1700, 3.5],
    [2000, 2.7],
    [3000, 1.7],
  ];
  let expectedT = 1.7;
  if (z <= knots[0][0]) expectedT = knots[0][1];
  else {
    for (let i = 0; i < knots.length - 1; i++) {
      if (z >= knots[i][0] && z <= knots[i + 1][0]) {
        const f = (z - knots[i][0]) / (knots[i + 1][0] - knots[i][0]);
        expectedT = knots[i][1] + f * (knots[i + 1][1] - knots[i][1]);
        break;
      }
    }
  }
  const deltaT = round(tMeas - expectedT, 2);
  const status =
    deltaT >= 1.2 ? 'Active Hydrothermal Plume' : deltaT >= 0.45 ? 'Mild Geothermal Warming' : 'Normal Deep Baseline';

  return {
    available: true,
    deepestDepthM: round(z, 1),
    deepestTempC: round(tMeas, 2),
    expectedBaselineTempC: round(expectedT, 2),
    abyssalTempAnomalyC: Math.max(0, deltaT),
    rawAnomalyC: deltaT,
    thermalPlumeStatus: status,
  };
}

export function computeVolcanoModel({
  volcanoId = 'barren-island',
  observerLat = 12.0,
  observerLon = 85.0,
  vtQuakesPerDay = 6,
  maxMagnitude = 3.6,
  upliftCm = 4.5,
  tiltUrad = 12.0,
  chamberDepthKm = 4.5,
  so2FluxTonnesDay = 350,
  abyssalTempAnomalyC = 0.05,
  ventDepthM = null,
  oceanDepthM = null,
} = {}) {
  const selected = INDIAN_OCEAN_VOLCANOES.find((v) => v.id === volcanoId) || INDIAN_OCEAN_VOLCANOES[0];
  const distKm = Math.round(haversineKm(observerLat, observerLon, selected.lat, selected.lon));
  const bearing = bearingDeg(observerLat, observerLon, selected.lat, selected.lon);

  const zVent = clamp(Number(ventDepthM ?? selected.ventDepthM ?? 0), 0, 6000);
  const hOcean = clamp(Number(oceanDepthM ?? selected.oceanDepthM ?? 1500), 10, 6000);
  const vt = clamp(Number(vtQuakesPerDay) || 0, 0, 500);
  const mag = clamp(Number(maxMagnitude) || 0, 0, 8.5);
  const upliftM = clamp(Number(upliftCm) || 0, 0, 250) / 100;
  const tilt = clamp(Number(tiltUrad) || 0, 0, 500);
  const dChamberM = clamp(Number(chamberDepthKm) || 4.0, 0.5, 30) * 1000;
  const so2 = clamp(Number(so2FluxTonnesDay) || 0, 0, 25000);
  const dT = clamp(Number(abyssalTempAnomalyC) || 0, -0.5, 10);

  const deltaVm3 = (Math.PI * upliftM * dChamberM * dChamberM) / 0.75;
  const deltaVMillionM3 = round(deltaVm3 / 1e6, 2);
  const effRadiusM = Math.max(250, 0.22 * dChamberM);
  const chamberOverpressureMpa = round(((1.5e10 * deltaVm3) / (Math.PI * effRadiusM ** 3)) * 1e-6, 2);

  const dailyEnergyJ = vt * Math.pow(10, 4.8 + 1.5 * mag);
  const logEnergy = round(dailyEnergyJ > 0 ? Math.log10(dailyEnergyJ) : 0, 2);

  const hydrostaticMPa = round(0.1013 + (1028 * GRAVITY * zVent) / 1e6, 2);
  const pressureSuppression = clamp(1 - hydrostaticMPa / 30.0, 0.12, 1.0);
  const phreatomagmaticZone =
    zVent === 0
      ? 'Subaerial / Flank Contact (Surtseyan Risk)'
      : hydrostaticMPa < 10
        ? 'Shallow Phreatomagmatic Explosive (<1000m)'
        : hydrostaticMPa < 29.8
          ? 'Transitional Deep Submarine'
          : 'Supercritical Hydrothermal Suppression (>29.8 MPa)';

  const seismicTerm = clamp((vt / 45) * 28 + Math.max(0, mag - 2.0) * 6.5, 0, 38);
  const deformTerm = clamp(((upliftM * 100) / 20) * 22 + (tilt / 45) * 14, 0, 32);
  const degasTerm = clamp((so2 / 2500) * 22 + dT * 4.5, 0, 24);
  const eruptionProbPct = round(clamp(seismicTerm + deformTerm + degasTerm, 1, 96), 0);

  const expectedVei = round(
    clamp(pressureSuppression * clamp(1.2 + Math.log10(Math.max(1, deltaVMillionM3 + 1)) * 1.1 + so2 / 4000, 0, 5.5), 0, 6),
    1
  );

  const tsunamiSpeedMs = round(Math.sqrt(GRAVITY * hOcean), 1);
  const tsunamiSpeedKmh = round(tsunamiSpeedMs * 3.6, 1);
  const tsunamiEtaMinutes = tsunamiSpeedMs > 0 ? round((distKm * 1000) / tsunamiSpeedMs / 60, 1) : null;

  let alertLevel = 'NORMAL';
  let alertColor = '#4ade80';
  if (eruptionProbPct >= 70) {
    alertLevel = 'WARNING (Eruption Imminent)';
    alertColor = '#ef4444';
  } else if (eruptionProbPct >= 45) {
    alertLevel = 'WATCH (Elevated Unrest)';
    alertColor = '#f97316';
  } else if (eruptionProbPct >= 22) {
    alertLevel = 'ADVISORY (Anomalous Signals)';
    alertColor = '#eab308';
  }

  return {
    volcano: { ...selected, distanceKm: distKm, bearingDeg: bearing },
    eruptionProbPct,
    alertLevel,
    alertColor,
    expectedVei,
    mogiVolumeMillionM3: deltaVMillionM3,
    chamberOverpressureMpa,
    dailySeismicLogEnergy: logEnergy,
    hydrostaticMPa,
    phreatomagmaticZone,
    tsunamiSpeedMs,
    tsunamiSpeedKmh,
    tsunamiEtaMinutes,
    tsunamiHazard:
      zVent < 800 && eruptionProbPct >= 45
        ? 'Elevated (Subaerial Flank Collapse / Shallow Caldera Risk)'
        : 'Low (Deep Hydrostatic Containment)',
  };
}
