import { createCache } from './erddap.js';
import { computeSeawaterDensity } from './aiPredictor.js';

/**
 * Oceanic Cyclone & Submarine/Arc Volcano Hazard Predictors
 * =========================================================
 * Precision physics-based calculators driven by live Argo float depth profiles
 * and real Indian Ocean volcanic / USGS seismic telemetry:
 *
 * Cyclone Predictors:
 *   1. Tropical Cyclone Heat Potential (TCHP) — Leipper & Volgenau (1972)
 *   2. Emanuel Maximum Potential Intensity (MPI) & Min Central Pressure — Emanuel (1988, 1995)
 *   3. Genesis Potential Index (GPI) — Emanuel & Nolan (2004)
 *   4. Rapid Intensification (RI) Risk Score — SHIPS-calibrated Indian Ocean index
 *
 * Volcano & Tsunami Predictors:
 *   1. Real Indian Ocean / Andaman / Sunda / Ridge Volcano Catalog + Haversine Tracker
 *   2. Live USGS FDSN Earthquake Swarm Ingestion
 *   3. Mogi (1958) Crustal Magma Chamber Overpressure & Volume Inflation Calculator
 *   4. Submarine Hydrostatic Boiling & Phreatomagmatic Explosivity Calculator
 *   5.Shallow/Deep-Water Tsunami Celerity & Wave Arrival (ETA) Calculator
 */

const CP_SEAWATER = 4178; // J / (kg * degC)
const OMEGA = 7.292115e-5; // Earth angular velocity rad/s
const LV_LATENT = 2.5e6; // Latent heat of vaporization J/kg
const CP_AIR = 1004; // J / (kg * K)
const GRAVITY = 9.80665; // m/s^2

const seismicCache = createCache(15 * 60 * 1000);
const atmoCache = createCache(10 * 60 * 1000);

function round(val, decimals = 2) {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  const f = 10 ** decimals;
  return Math.round(val * f) / f;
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

/** Interpolate exact depth where temperature crosses targetTempC (e.g., 26C or 20C). */
function findIsothermDepth(levels, targetTempC) {
  if (!Array.isArray(levels) || levels.length === 0) return null;
  const sorted = [...levels]
    .filter((l) => Number.isFinite(l.depth) && Number.isFinite(l.temp ?? l.temperature))
    .sort((a, b) => a.depth - b.depth);
  if (sorted.length === 0) return null;

  const t0 = sorted[0].temp ?? sorted[0].temperature;
  if (t0 < targetTempC) return 0;

  for (let i = 0; i < sorted.length - 1; i++) {
    const tA = sorted[i].temp ?? sorted[i].temperature;
    const tB = sorted[i + 1].temp ?? sorted[i + 1].temperature;
    if (tA >= targetTempC && tB < targetTempC) {
      const frac = (tA - targetTempC) / Math.max(1e-6, tA - tB);
      return sorted[i].depth + frac * (sorted[i + 1].depth - sorted[i].depth);
    }
  }
  return sorted[sorted.length - 1].depth;
}

/**
 * Compute Tropical Cyclone Heat Potential (TCHP, kJ/cm^2) from vertical Argo profile levels.
 * Formula: TCHP = cp * integral_0^D26 rho(z) * (T(z) - 26) dz
 */
export function computeTchpFromProfile(levels) {
  if (!Array.isArray(levels) || levels.length < 2) return null;
  const sorted = [...levels]
    .filter((l) => Number.isFinite(l.depth) && Number.isFinite(l.temp ?? l.temperature))
    .sort((a, b) => a.depth - b.depth);
  if (sorted.length < 2) return null;

  let tchpJm2 = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    const z1 = sorted[i].depth;
    const z2 = sorted[i + 1].depth;
    const t1 = sorted[i].temp ?? sorted[i].temperature;
    const t2 = sorted[i + 1].temp ?? sorted[i + 1].temperature;
    const s1 = sorted[i].salinity ?? 34.5;
    const s2 = sorted[i + 1].salinity ?? 34.5;

    if (t1 <= 26 && t2 <= 26) break;

    let effDz = z2 - z1;
    let avgExcess = ((t1 - 26) + (t2 - 26)) / 2;

    if (t1 > 26 && t2 <= 26) {
      const frac = (t1 - 26) / Math.max(1e-6, t1 - t2);
      effDz = (z2 - z1) * frac;
      avgExcess = (t1 - 26) / 2;
    }

    const rho = computeSeawaterDensity((t1 + t2) / 2, (s1 + s2) / 2, (z1 + z2) / 2) || 1023;
    if (avgExcess > 0 && effDz > 0) {
      tchpJm2 += CP_SEAWATER * rho * avgExcess * effDz;
    }
  }

  // 1 J/m^2 = 1e-7 kJ/cm^2 (since 1 m^2 = 10,000 cm^2 and 1 kJ = 1,000 J)
  return round(tchpJm2 * 1e-7, 2);
}

/**
 * Full Cyclone Prediction Suite using Emanuel MPI + GPI + TCHP + RI Probability.
 */
export function calculateCyclonePrediction({
  sst = 29.0,
  d26 = 75,
  d20 = 135,
  tchp = null,
  salinitySfc = 33.8,
  salinity50 = 34.6,
  lat = 12.0,
  lon = 85.0,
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

  // If TCHP wasn't numerically integrated from raw Argo levels, integrate triangular-trapezoidal approximation above D26
  const estTchp =
    tchp != null && Number.isFinite(Number(tchp))
      ? Math.max(0, Number(tchp))
      : Ts > 26 && depth26 > 0
        ? round((CP_SEAWATER * 1022 * 0.62 * (Ts - 26) * depth26) * 1e-7, 2)
        : 0;

  // Saturation vapor pressure (Bolton 1980) in hPa and saturation mixing ratio q*
  const esSfc = 6.112 * Math.exp((17.67 * Ts) / (Ts + 243.5));
  const qsSfc = (0.622 * esSfc) / Math.max(100, pEnv - esSfc);
  // Boundary layer air typically ~1C cooler than SST and at ~80% surface RH
  const Ta = Ts - 1.0;
  const eaAir = 0.80 * 6.112 * Math.exp((17.67 * Ta) / (Ta + 243.5));
  const qaAir = (0.622 * eaAir) / Math.max(100, pEnv - eaAir);

  // Thermodynamic efficiency & air-sea enthalpy disequilibrium (Emanuel 1995)
  const TsK = Ts + 273.15;
  const T0K = T0 + 273.15;
  const efficiency = Math.max(0, (TsK - T0K) / T0K);
  const deltaK = Math.max(0, CP_AIR * (Ts - Ta) + LV_LATENT * (qsSfc - qaAir));

  // Subsurface cold-wake feedback reduces effective MPI when D26 < 45m
  const oceanCouplingFactor = clamp(0.68 + 0.32 * (1 - Math.exp(-depth26 / 45)), 0.65, 1.04);
  const shearDamping = 1 / (1 + 0.011 * Math.max(0, shear - 12));
  const latFactor = clamp(Math.sin((Math.abs(latDeg) * Math.PI) / 180) / Math.sin((8 * Math.PI) / 180), 0.35, 1.0);

  const vMaxSquared = Math.max(0, ckCd * efficiency * deltaK * 0.52) * oceanCouplingFactor;
  const mpiMs = Math.sqrt(vMaxSquared) * (depth26 <= 0 && Ts < 26.2 ? 0.55 : 1.0);
  const achievableMs = mpiMs * shearDamping * clamp(0.7 + 0.3 * (rh / 75), 0.55, 1.08);
  const mpiKnots = round(achievableMs * 1.94384, 1);
  const mpiKmh = round(achievableMs * 3.6, 1);

  // Atkinson & Holliday (1977) / Holland pressure-wind relation (hPa)
  const centralPressureHpa = round(pEnv - Math.pow(mpiKnots / 6.3, 1 / 0.644), 1);

  // Absolute vorticity (10^5 * eta in s^-1)
  const coriolis = Math.abs(2 * OMEGA * Math.sin((latDeg * Math.PI) / 180));
  const absVort1e5 = coriolis * 1e5 + Math.abs(Number(relVorticity1e5) || 1.5);

  // Emanuel & Nolan (2004) Genesis Potential Index (GPI)
  const gpi = round(
    Math.pow(absVort1e5, 1.5) *
      Math.pow(rh / 50, 3) *
      Math.pow(mpiMs / 70, 3) *
      Math.pow(1 + 0.1 * shear, -2),
    2
  );

  // Halocline Barrier Layer Effect (strong Bay of Bengal salinity stratification prevents cold-water mixing)
  const haloclineDeltaS = Math.max(0, (Number(salinity50) || 34.5) - (Number(salinitySfc) || 33.8));
  const barrierLayerBonus = clamp(haloclineDeltaS * 8, 0, 14);

  // Rapid Intensification (+30 kt / 24h) Probability (%)
  const riScoreRaw =
    clamp((estTchp - 35) * 0.55, -15, 32) +
    clamp((rh - 55) * 0.75, -18, 24) +
    clamp((15 - shear) * 2.1, -28, 24) +
    clamp((Ts - 26.5) * 6.5, -15, 18) +
    barrierLayerBonus;
  const riProbabilityPct = round(clamp(riScoreRaw * latFactor, 2, 94), 0);

  // Cyclogenesis probability (7-day window) from GPI & latitude
  const genesisProbPct = round(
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

  // Subsurface upwelling risk when storm translates slowly
  const coldWakeCoolingRisk =
    depth26 < 35 ? 'High (Shallow Thermocline Upwelling)' : depth26 < 70 ? 'Moderate' : 'Low (Deep Warm Core Fuel)';

  return {
    inputs: {
      sst: round(Ts, 2),
      d26: round(depth26, 1),
      d20: round(depth20, 1),
      tchp: estTchp,
      salinitySfc: round(salinitySfc, 2),
      salinity50: round(salinity50, 2),
      lat: round(latDeg, 3),
      lon: round(lon, 3),
      rh600: rh,
      windShear: shear,
      outflowTempC: T0,
      envPressureHpa: pEnv,
    },
    outputs: {
      tchpKjCm2: estTchp,
      d26Meters: round(depth26, 1),
      d20Meters: round(depth20, 1),
      mpiKnots,
      mpiKmh,
      centralPressureHpa,
      gpi,
      genesisProbabilityPct: genesisProbPct,
      riProbabilityPct,
      carnotEfficiencyPct: round(efficiency * 100, 1),
      haloclineDeltaS: round(haloclineDeltaS, 2),
      coldWakeCoolingRisk,
      category,
      alertColor,
    },
  };
}

/**
 * Derive Cyclone inputs directly from a real Argo depth profile (physics levels).
 */
export function buildCycloneInputsFromArgoProfile(profileData) {
  if (!profileData) return null;
  const levels = profileData.levels || profileData.profile || [];
  const sorted = [...levels]
    .filter((l) => Number.isFinite(l.depth) && Number.isFinite(l.temp ?? l.temperature))
    .sort((a, b) => a.depth - b.depth);

  if (sorted.length === 0) return null;

  const sfc = sorted[0];
  const sst = sfc.temp ?? sfc.temperature;
  const salinitySfc = sfc.salinity ?? 34.2;

  const lvl50 = sorted.reduce((best, cur) =>
    Math.abs(cur.depth - 50) < Math.abs(best.depth - 50) ? cur : best
  );
  const salinity50 = lvl50.salinity ?? salinitySfc;

  const d26 = findIsothermDepth(sorted, 26.0);
  const d20 = findIsothermDepth(sorted, 20.0);
  const tchp = computeTchpFromProfile(sorted);

  return {
    sst: round(sst, 2),
    d26: round(d26, 1),
    d20: round(d20, 1),
    tchp,
    salinitySfc: round(salinitySfc, 2),
    salinity50: round(salinity50, 2),
    lat: profileData.lat,
    lon: profileData.lon,
  };
}

// ============================================================================
// VOLCANO & SUBMARINE ERUPTION / TSUNAMI PREDICTOR
// ============================================================================

export const VOLCANO_CATALOG = [
  {
    id: 'barren-island',
    name: 'Barren Island',
    region: 'Andaman Volcanic Arc (India)',
    type: 'Stratovolcano (Active)',
    lat: 12.278,
    lon: 93.858,
    summitElevationM: 354,
    ventDepthM: 0, // Subaerial summit with submarine flanks down to -2000m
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

  return {
    ...best,
    distanceKm: Math.round(bestDist),
    bearingDeg: bearingDeg(la, lo, best.lat, best.lon),
  };
}

/**
 * Fetch real live seismicity within radiusKm of a volcano via USGS FDSN GeoJSON API.
 */
export async function fetchNearbySeismicity(lat, lon, radiusKm = 400, days = 30) {
  const key = `usgs:${round(lat, 2)}:${round(lon, 2)}:${radiusKm}:${days}`;
  return seismicCache.wrap(key, async () => {
    const startTime = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const url =
      `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson` +
      `&latitude=${lat}&longitude=${lon}&maxradiuskm=${radiusKm}&starttime=${startTime}&minmagnitude=2.0`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`USGS HTTP ${res.status}`);
      const geo = await res.json();
      const features = Array.isArray(geo?.features) ? geo.features : [];
      const mags = features.map((f) => Number(f.properties?.mag)).filter(Number.isFinite);
      const maxMag = mags.length ? Math.max(...mags) : null;
      const totalEnergyJ = mags.reduce((sum, m) => sum + Math.pow(10, 4.8 + 1.5 * m), 0);

      return {
        live: true,
        source: 'USGS Earthquake Hazards Program (FDSN)',
        eventCount30d: features.length,
        quakesPerDay: round(features.length / days, 2),
        maxMagnitude: maxMag != null ? round(maxMag, 1) : null,
        totalEnergyJoules: totalEnergyJ,
        recentEvents: features.slice(0, 5).map((f) => ({
          id: f.id,
          mag: round(f.properties?.mag, 1),
          place: f.properties?.place,
          time: f.properties?.time ? new Date(f.properties.time).toISOString() : null,
          depthKm: round(f.geometry?.coordinates?.[2], 1),
        })),
        queryUrl: url,
      };
    } catch (err) {
      return {
        live: false,
        source: 'USGS Offline / Timeout',
        error: err.message,
        eventCount30d: null,
        quakesPerDay: null,
        maxMagnitude: null,
        recentEvents: [],
        queryUrl: url,
      };
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * Fetch real-time upper-air atmospheric cyclone parameters from Open-Meteo (GFS/ECMWF):
 *   - Mean sea-level pressure (hPa)
 *   - 600 hPa mid-tropospheric relative humidity (%)
 *   - 850 hPa & 200 hPa winds -> exact 2D vector vertical wind shear (m/s)
 *   - 100 hPa outflow exhaust temperature (degC)
 */
export async function fetchLiveAtmosphere({ lat = 12, lon = 85 } = {}) {
  const la = clamp(round(Number(lat) || 12, 2), -60, 60);
  const lo = clamp(round(Number(lon) || 85, 2), -180, 180);
  const key = `atmo:${la}:${lo}`;

  return atmoCache.wrap(key, async () => {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}` +
      `&current=pressure_msl,wind_speed_10m,relative_humidity_2m` +
      `&hourly=relative_humidity_600hPa,wind_speed_850hPa,wind_direction_850hPa,wind_speed_200hPa,wind_direction_200hPa,temperature_100hPa` +
      `&wind_speed_unit=ms&timezone=UTC&forecast_days=1`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
      const json = await res.json();

      const times = Array.isArray(json?.hourly?.time) ? json.hourly.time : [];
      const nowMs = Date.now();
      let idx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < times.length; i++) {
        const ms = new Date(`${times[i]}Z`).getTime();
        const diff = Math.abs(ms - nowMs);
        if (Number.isFinite(diff) && diff < bestDiff) {
          bestDiff = diff;
          idx = i;
        }
      }

      const ws850 = Number(json?.hourly?.wind_speed_850hPa?.[idx]);
      const wd850 = Number(json?.hourly?.wind_direction_850hPa?.[idx]);
      const ws200 = Number(json?.hourly?.wind_speed_200hPa?.[idx]);
      const wd200 = Number(json?.hourly?.wind_direction_200hPa?.[idx]);
      const rh600 = Number(json?.hourly?.relative_humidity_600hPa?.[idx]);
      const t100 = Number(json?.hourly?.temperature_100hPa?.[idx]);
      const pMsl = Number(json?.current?.pressure_msl);

      let shearMs = null;
      if ([ws850, wd850, ws200, wd200].every(Number.isFinite)) {
        const rad = (deg) => (deg * Math.PI) / 180;
        const u850 = -ws850 * Math.sin(rad(wd850));
        const v850 = -ws850 * Math.cos(rad(wd850));
        const u200 = -ws200 * Math.sin(rad(wd200));
        const v200 = -ws200 * Math.cos(rad(wd200));
        shearMs = round(Math.sqrt((u200 - u850) ** 2 + (v200 - v850) ** 2), 1);
      }

      return {
        live: true,
        source: 'Open-Meteo Live Atmospheric Grid',
        time: times[idx] ? `${times[idx]}Z` : json?.current?.time || new Date().toISOString(),
        pressureMslHpa: Number.isFinite(pMsl) ? round(pMsl, 1) : 1008,
        rh600Pct: Number.isFinite(rh600) ? round(rh600, 0) : 70,
        windShearMs: shearMs ?? 9.0,
        outflowTemp100hPaC: Number.isFinite(t100) ? round(t100, 1) : -73,
        wind850Ms: Number.isFinite(ws850) ? round(ws850, 1) : null,
        wind200Ms: Number.isFinite(ws200) ? round(ws200, 1) : null,
        surfaceWindMs: Number.isFinite(Number(json?.current?.wind_speed_10m))
          ? round(Number(json.current.wind_speed_10m), 1)
          : null,
        apiUrl: url,
      };
    } catch (err) {
      return {
        live: false,
        source: 'Atmospheric Defaults (Open-Meteo Unreachable)',
        error: err.message,
        pressureMslHpa: null,
        rh600Pct: null,
        windShearMs: null,
        outflowTemp100hPaC: null,
        apiUrl: url,
      };
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * Inspect deep abyssal levels (>=1000m) of a live Argo float profile for
 * abnormal geothermal / hydrothermal plume warming above Indian Ocean baseline.
 */
export function extractAbyssalPlumeFromProfile(profileData) {
  const levels = profileData?.levels || profileData?.profile || [];
  const deep = levels
    .filter((l) => Number.isFinite(l.depth) && l.depth >= 1000 && Number.isFinite(l.temp ?? l.temperature))
    .sort((a, b) => a.depth - b.depth);

  if (deep.length === 0) {
    return {
      available: false,
      deepestDepthM: null,
      deepestTempC: null,
      expectedBaselineTempC: null,
      abyssalTempAnomalyC: 0,
      thermalPlumeStatus: 'No deep levels (>=1000m) measured in cycle',
    };
  }

  const deepest = deep[deep.length - 1];
  const z = deepest.depth;
  const tMeas = deepest.temp ?? deepest.temperature;

  // Empirical Indian Ocean deep climatology curve calibrated against live IFREMER profiles
  const knots = [
    [1000, 6.2],
    [1400, 4.6],
    [1700, 3.5],
    [2000, 2.7],
    [3000, 1.7],
  ];
  let expectedT = 1.7;
  if (z <= knots[0][0]) {
    expectedT = knots[0][1];
  } else {
    for (let i = 0; i < knots.length - 1; i++) {
      if (z >= knots[i][0] && z <= knots[i + 1][0]) {
        const f = (z - knots[i][0]) / (knots[i + 1][0] - knots[i][0]);
        expectedT = knots[i][1] + f * (knots[i + 1][1] - knots[i][1]);
        break;
      }
    }
  }

  const deltaT = round(tMeas - expectedT, 2);
  let status = 'Normal Deep Baseline';
  if (deltaT >= 1.2) {
    status = 'Active Hydrothermal Plume (+ΔT ≥ 1.2°C)';
  } else if (deltaT >= 0.45) {
    status = 'Mild Geothermal Warming';
  }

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

/**
 * Full Geophysical Volcano, Mogi Deformation & Tsunami Predictor Calculator.
 */
export function calculateVolcanoPrediction({
  volcanoId = null,
  lat = 12.278,
  lon = 93.858,
  observerLat = null,
  observerLon = null,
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
  const selected =
    (volcanoId && VOLCANO_CATALOG.find((v) => v.id === volcanoId)) ||
    findNearestVolcano(lat, lon);

  const zVent = clamp(Number(ventDepthM ?? selected.ventDepthM ?? 0), 0, 6000);
  const hOcean = clamp(Number(oceanDepthM ?? selected.oceanDepthM ?? 1500), 10, 6000);
  const obsLat = observerLat ?? lat;
  const obsLon = observerLon ?? lon;
  const distKm = Math.round(haversineKm(obsLat, obsLon, selected.lat, selected.lon));

  const vt = clamp(Number(vtQuakesPerDay) || 0, 0, 500);
  const mag = clamp(Number(maxMagnitude) || 0, 0, 8.5);
  const upliftM = clamp(Number(upliftCm) || 0, 0, 250) / 100; // meters
  const tilt = clamp(Number(tiltUrad) || 0, 0, 500);
  const dChamberM = clamp(Number(chamberDepthKm) || 4.0, 0.5, 30) * 1000;
  const so2 = clamp(Number(so2FluxTonnesDay) || 0, 0, 25000);
  const dT = clamp(Number(abyssalTempAnomalyC) || 0, -0.5, 10);

  // 1. Mogi (1958) Point-Source Inflation Volume Delta-V & Wall Overpressure (Poisson nu=0.25, rigidity mu=15 GPa)
  const poisson = 0.25;
  const rigidityPa = 1.5e10;
  const deltaVm3 = (Math.PI * upliftM * dChamberM * dChamberM) / (1 - poisson);
  const deltaVMillionM3 = round(deltaVm3 / 1e6, 2);
  // Assuming effective reservoir radius a ~ 0.2 * d, overpressure DeltaP = mu * dV / (pi * a^3)
  const effRadiusM = Math.max(250, 0.22 * dChamberM);
  const chamberOverpressureMpa = round(((rigidityPa * deltaVm3) / (Math.PI * effRadiusM ** 3)) * 1e-6, 2);

  // 2. Gutenberg-Richter Daily Seismic Energy & Strain (Benioff)
  const dailyEnergyJ = vt * Math.pow(10, 4.8 + 1.5 * mag);
  const logEnergy = round(dailyEnergyJ > 0 ? Math.log10(dailyEnergyJ) : 0, 2);

  // 3. Submarine Hydrostatic Boiling & Phreatomagmatic Explosivity
  const rhoSea = 1028;
  const hydrostaticMPa = round(0.1013 + (rhoSea * GRAVITY * zVent) / 1e6, 2);
  // Pure seawater critical point ~ 29.8 MPa (~2900m) suppresses explosive steam vesiculation
  const pressureSuppression = clamp(1 - hydrostaticMPa / 30.0, 0.12, 1.0);
  const phreatomagmaticZone =
    zVent === 0
      ? 'Subaerial / Flank Contact (Surtseyan Risk)'
      : hydrostaticMPa < 10
        ? 'Shallow Phreatomagmatic Explosive (<1000m)'
        : hydrostaticMPa < 29.8
          ? 'Transitional Deep Submarine'
          : 'Supercritical Hydrothermal Suppression (>29.8 MPa)';

  // 4. Composite 30-day Eruption Probability Index (0-100%)
  const seismicTerm = clamp((vt / 45) * 28 + Math.max(0, mag - 2.0) * 6.5, 0, 38);
  const deformTerm = clamp((upliftM * 100 / 20) * 22 + (tilt / 45) * 14, 0, 32);
  const degasTerm = clamp((so2 / 2500) * 22 + dT * 4.5, 0, 24);
  const eruptionProbPct = round(clamp(seismicTerm + deformTerm + degasTerm, 1, 96), 0);

  // Expected VEI (0-6) when active
  const veiRaw =
    pressureSuppression *
    clamp(1.2 + Math.log10(Math.max(1, deltaVMillionM3 + 1)) * 1.1 + so2 / 4000, 0, 5.5);
  const expectedVei = round(clamp(veiRaw, 0, 6), 1);

  // 5. Tsunami Wave Speed c = sqrt(g * H) & Propagation ETA to Observer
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
    volcano: {
      ...selected,
      distanceKm: distKm,
      bearingDeg: bearingDeg(obsLat, obsLon, selected.lat, selected.lon),
    },
    inputs: {
      vtQuakesPerDay: vt,
      maxMagnitude: mag,
      upliftCm: round(upliftM * 100, 1),
      tiltUrad: tilt,
      chamberDepthKm: round(dChamberM / 1000, 1),
      so2FluxTonnesDay: so2,
      abyssalTempAnomalyC: dT,
      ventDepthM: zVent,
      oceanDepthM: hOcean,
    },
    outputs: {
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
    },
  };
}
