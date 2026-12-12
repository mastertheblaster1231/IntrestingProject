import {
  C,
  buildTableUrl,
  buildTimeConstraints,
  createCache,
  fetchErddapJson,
  parseTable,
  pickCycle,
  relativeDays,
} from './erddap.js';
import {
  availability,
  classifyQc,
  pickAdjustedOrRaw,
  round,
  sanitize,
  sanitizeWithQc,
} from './sanitize.js';

/** WMO Code Table 1770 instrument type descriptions (subset of active Argo fleet). */
const WMO_INST_DESCRIPTIONS = {
  '831': 'PALACE',
  '840': 'PROVOR',
  '841': 'PROVOR (Argo/MT)',
  '843': 'POPS',
  '844': 'ARVOR Profiling Float',
  '846': 'APEX Profiling Float',
  '847': 'APEX-D / Deep APEX',
  '848': 'APEX-S / SBE',
  '850': 'SOLO',
  '851': 'SOLO-II',
  '853': 'SOLO-D',
  '858': 'NINJA',
  '863': 'NAVIS Profiling Float',
  '869': 'ARVOR-D / Deep ARVOR',
  '871': 'NOVA',
  '874': 'ARVOR-C / Coastal',
  '876': 'PROVOR-III',
  '877': 'PROVOR-IV',
};

function formatHardwareMetadata(sampleRow, levels = []) {
  const rawType = String(sampleRow?.platform_type || '').trim() || null;
  const wmoType = String(sampleRow?.wmo_inst_type || '').trim() || null;
  const dataCenter = String(sampleRow?.data_center || '').trim() || null;
  const projectName = String(sampleRow?.project_name || '').trim() || null;
  const serialNo = String(sampleRow?.float_serial_no || '').trim() || null;
  const direction = String(sampleRow?.direction || '').trim() || null;
  const dataMode = String(sampleRow?.data_mode || 'R').trim().toUpperCase();

  const wmoLabel = wmoType ? WMO_INST_DESCRIPTIONS[wmoType] : null;
  let platformLabel = wmoLabel || (rawType ? `${rawType} Profiling Float` : 'Argo Profiling Float');
  if (rawType && wmoLabel && !wmoLabel.toUpperCase().includes(rawType.toUpperCase())) {
    platformLabel = `${rawType} (${wmoLabel})`;
  } else if (rawType && !wmoLabel) {
    platformLabel = `${rawType} Profiling Float`;
  }

  const sensors = [];
  if (levels.some((l) => l.pres != null)) sensors.push('CTD_PRES');
  if (levels.some((l) => l.temp != null)) sensors.push('CTD_TEMP');
  if (levels.some((l) => l.psal != null)) sensors.push('CTD_CNDC');

  const modeLabel =
    dataMode === 'D'
      ? 'Delayed-Mode Adjusted (D)'
      : dataMode === 'A'
        ? 'Real-Time Adjusted (A)'
        : 'Real-Time Unadjusted (R)';

  return {
    platform_type: rawType,
    wmo_inst_type: wmoType,
    data_centre: dataCenter,
    project_name: projectName,
    float_serial_no: serialNo,
    direction,
    data_mode: dataMode,
    data_mode_label: modeLabel,
    platform_label: platformLabel,
    sensors,
  };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lon2 - lon1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function computeDriftVelocityFromRows(rows, targetCycle) {
  const byCycle = new Map();
  for (const r of rows) {
    const cyc = Number(r.cycle_number);
    const lat = Number(r.latitude);
    const lon = Number(r.longitude);
    const ms = r.time ? new Date(r.time).getTime() : NaN;
    if (!Number.isFinite(cyc) || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(ms)) {
      continue;
    }
    if (!byCycle.has(cyc)) {
      byCycle.set(cyc, { cycle: cyc, lat, lon, time: r.time, ms });
    }
  }

  const ordered = Array.from(byCycle.values()).sort((a, b) => a.cycle - b.cycle);
  const idx = ordered.findIndex((c) => c.cycle === targetCycle);
  if (idx <= 0) return null;

  const prev = ordered[idx - 1];
  const curr = ordered[idx];
  const dtSec = (curr.ms - prev.ms) / 1000;
  if (!(dtSec > 3600) || dtSec > 45 * 86400) return null;

  const distM = haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
  const speedMs = distM / dtSec;
  if (!Number.isFinite(speedMs) || speedMs > 3.5) return null;

  return {
    speed_ms: round(speedMs, 4),
    direction_deg: round(bearingDeg(prev.lat, prev.lon, curr.lat, curr.lon), 1),
    distance_km: round(distM / 1000, 2),
    dt_days: round(dtSec / 86400, 2),
    from_cycle: prev.cycle,
    to_cycle: curr.cycle,
    nominal_parking_depth_m: 1000,
    formula: 'v_drift = (pos(t_k) - pos(t_{k-1})) / (t_k - t_{k-1})',
    source: 'IFREMER Argo Trajectory (1000 m Parking Drift)',
  };
}

/**
 * Core Argo physics — the ArgoFloats dataset on Ifremer ERDDAP.
 *
 * This dataset contains ONLY pres, temp, psal and position.
 * It has NO dissolved oxygen and NO chlorophyll. Those live in
 * ArgoFloats-synthetic-BGC — see argoBgc.js.
 */

const CORE_BASE =
  process.env.ERDDAP_IFREMER_BASE ||
  'https://erddap.ifremer.fr/erddap/tabledap/ArgoFloats.json';

const fleetCache = new Map();
const profileCache = createCache(5 * 60 * 1000);

/**
 * All floats reporting in a bounding box, one row per float (most recent
 * shallow measurement).
 *
 * orderByMax("platform_number,time") groups by platform_number and returns the
 * row with the largest time in each group. That is the correct way to get a
 * current fleet snapshot — the previous code fetched every row and deduped in
 * JavaScript, which pulled far more data than needed.
 */
export async function fetchFleet({
  latMin = 0,
  latMax = 25,
  lonMin = 55,
  lonMax = 98,
  days = 45,
} = {}) {
  const key = `${latMin},${latMax},${lonMin},${lonMax},${days}`;
  const cached = fleetCache.get(key);
  if (cached && Date.now() < cached.expiry) return cached.value;

  const url = buildTableUrl(
    CORE_BASE,
    ['platform_number', 'time', 'latitude', 'longitude', 'temp', 'psal', 'temp_qc', 'psal_qc'],
    [
      C.ge('time', relativeDays(days)),
      C.ge('latitude', latMin),
      C.le('latitude', latMax),
      C.ge('longitude', lonMin),
      C.le('longitude', lonMax),
      C.le('pres', 10),
      C.fn('orderByMax', 'platform_number,time'),
    ]
  );

  const rows = parseTable(await fetchErddapJson(url));

  const floats = rows
    .map((r) => {
      const lat = sanitize('latitude', r.latitude);
      const lon = sanitize('longitude', r.longitude);
      if (lat === null || lon === null) return null;

      const surfaceTemp = sanitizeWithQc('temp', r);
      const surfaceSalinity = sanitizeWithQc('psal', r);

      return {
        id: String(r.platform_number),
        platform_number: String(r.platform_number),
        name: `Argo Float #${r.platform_number}`,
        lat: round(lat, 4),
        lon: round(lon, 4),
        time: r.time,
        // null means the surface reading failed QC. The UI must show that as
        // "no reading", not substitute a plausible number.
        surfaceTemp: round(surfaceTemp, 2),
        surfaceSalinity: round(surfaceSalinity, 2),
        source: 'ifremer-erddap',
      };
    })
    .filter(Boolean);

  const value = { floats, source: 'ifremer-erddap', fetchedAt: new Date().toISOString() };
  fleetCache.set(key, { value, expiry: Date.now() + 5 * 60 * 1000 });
  return value;
}

/**
 * Vertical physics profile for one float.
 *
 * Two modes:
 *   atTime omitted -> most recent cycle within `days` (live view)
 *   atTime given    -> the cycle whose own time is closest to atTime, searched
 *                       within +/- windowDays. Position and time in the
 *                       response reflect that CYCLE's actual timestamp and
 *                       location (floats drift), not the requested one.
 *
 * Throws with .code === 'EMPTY_RESULT' when the float genuinely has nothing
 * in the searched window — that is a normal, expected outcome for historical
 * queries (Argo floats aren't always active, and windows can miss every
 * cycle), not a failure. Callers that want silent "--" cells rather than an
 * error page should catch that code specifically and render nulls.
 *
 * The previous implementation used orderByMax("time") while also requesting
 * pres, which groups by pressure level and returns the newest reading at each
 * depth — a profile stitched from different dives. Here we request
 * cycle_number and keep only one dive's rows together.
 */
export async function fetchCoreProfile(
  platformNumber,
  { days = 120, maxPres = 2100, atTime = null, windowDays = 45 } = {}
) {
  const pid = String(platformNumber).replace(/^argo-/i, '').trim();
  const cacheKey = `core:${pid}:${days}:${maxPres}:${atTime || 'latest'}:${windowDays}`;

  return profileCache.wrap(cacheKey, async () => {
    const url = buildTableUrl(
      CORE_BASE,
      [
        'platform_number',
        'project_name',
        'data_center',
        'data_mode',
        'platform_type',
        'wmo_inst_type',
        'float_serial_no',
        'direction',
        'cycle_number',
        'time',
        'latitude',
        'longitude',
        'pres',
        'pres_qc',
        'pres_adjusted',
        'pres_adjusted_qc',
        'temp',
        'temp_qc',
        'temp_adjusted',
        'temp_adjusted_qc',
        'psal',
        'psal_qc',
        'psal_adjusted',
        'psal_adjusted_qc',
      ],
      [
        C.eqStr('platform_number', pid),
        ...buildTimeConstraints(atTime, days, windowDays),
        C.le('pres', maxPres),
      ]
    );

    const rows = parseTable(await fetchErddapJson(url));
    if (rows.length === 0) {
      const err = new Error(
        atTime
          ? `Float ${pid} has no cycle within ${windowDays} days of ${atTime}`
          : `No core Argo data for float ${pid} in the last ${days} days`
      );
      err.code = 'EMPTY_RESULT';
      throw err;
    }

    const targetCycle = pickCycle(rows, atTime);
    const cycleRows = rows.filter((r) => Number(r.cycle_number) === targetCycle);
    const sampleMetaRow = cycleRows[0] || rows[0] || {};
    const cycleDataMode = String(sampleMetaRow.data_mode || 'R').trim().toUpperCase();

    const qcAudit = {
      accepted_flags: ['1', '2'],
      excluded_qc5_count: 0,
      excluded_qc8_count: 0,
      excluded_other_count: 0,
      adjusted_levels_used: 0,
      data_mode: cycleDataMode,
    };

    const trackRejection = (pick) => {
      if (!pick?.rejected) return;
      if (pick.qcFlag === '5') qcAudit.excluded_qc5_count += 1;
      else if (pick.qcFlag === '8') qcAudit.excluded_qc8_count += 1;
      else if (pick.qcFlag) qcAudit.excluded_other_count += 1;
    };

    const levels = cycleRows
      .map((r) => {
        const mode = r.data_mode || cycleDataMode;
        const presPick = pickAdjustedOrRaw('pres', r, mode);
        trackRejection(presPick);
        if (presPick.value === null) return null;

        const tempPick = pickAdjustedOrRaw('temp', r, mode);
        const psalPick = pickAdjustedOrRaw('psal', r, mode);
        trackRejection(tempPick);
        trackRejection(psalPick);

        if (presPick.usedAdjusted || tempPick.usedAdjusted || psalPick.usedAdjusted) {
          qcAudit.adjusted_levels_used += 1;
        }

        return {
          depth: round(presPick.value, 1),
          pres: round(presPick.value, 1),
          temp: round(tempPick.value, 3),
          salinity: round(psalPick.value, 3),
          psal: round(psalPick.value, 3),
          temp_qc: tempPick.qcFlag,
          psal_qc: psalPick.qcFlag,
          pres_qc: presPick.qcFlag,
          qc_status: classifyQc(tempPick.qcFlag || psalPick.qcFlag),
          used_adjusted: Boolean(tempPick.usedAdjusted || psalPick.usedAdjusted),
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.depth - b.depth);

    if (levels.length === 0) {
      const err = new Error(`Float ${pid} cycle ${targetCycle} has no levels that pass QC (1 or 2)`);
      err.code = 'EMPTY_RESULT';
      throw err;
    }

    const withPosition = cycleRows.find(
      (r) => r.latitude !== null && r.longitude !== null
    );

    const profileTime = sampleMetaRow.time ?? null;
    const dataAgeDays = profileTime
      ? round((Date.now() - new Date(profileTime).getTime()) / 86400000, 1)
      : null;
    const dataAgeLabel =
      dataAgeDays === null
        ? null
        : dataAgeDays < 1
          ? `Cycle #${targetCycle} • ${Math.max(1, Math.round(dataAgeDays * 24))}h ago`
          : `Cycle #${targetCycle} • ${Math.round(dataAgeDays)} day${Math.round(dataAgeDays) === 1 ? '' : 's'} ago`;

    const profileMaxDepth = levels.length > 0 ? round(levels[levels.length - 1].depth, 1) : null;
    const hardware = formatHardwareMetadata(sampleMetaRow, levels);
    const driftVelocity = computeDriftVelocityFromRows(rows, targetCycle);

    const qcBadge =
      qcAudit.excluded_qc5_count > 0 || qcAudit.excluded_qc8_count > 0
        ? `QC 1–2 Strict (${qcAudit.excluded_qc5_count} QC5 / ${qcAudit.excluded_qc8_count} QC8 flagged)`
        : 'QC 1–2 Passed';

    return {
      platform_number: pid,
      cycle_number: targetCycle,
      time: profileTime,
      data_age_days: dataAgeDays,
      data_age_label: dataAgeLabel,
      requested_time: atTime,
      lat: withPosition ? round(Number(withPosition.latitude), 4) : null,
      lon: withPosition ? round(Number(withPosition.longitude), 4) : null,
      profile_max_depth: profileMaxDepth,
      hardware,
      platform_type: hardware.platform_type,
      wmo_inst_type: hardware.wmo_inst_type,
      data_centre: hardware.data_centre,
      project_name: hardware.project_name,
      sensors: hardware.sensors,
      data_mode: hardware.data_mode,
      drift_velocity: driftVelocity,
      qc_audit: qcAudit,
      qc_badge: qcBadge,
      levels,
      available: availability(levels, ['temp', 'psal']),
      source: 'ifremer-erddap',
    };
  });
}

/**
 * Linear interpolation between the two bracketing levels.
 * Returns null outside the profile's range rather than clamping to the nearest
 * value — a 15 m request should not be answered with a 980 m parking reading.
 */
export function interpolateAt(levels, targetDepth, variable) {
  const pts = levels
    .filter((l) => l[variable] !== null && l[variable] !== undefined)
    .sort((a, b) => a.depth - b.depth);

  if (pts.length === 0) return null;
  if (pts.length === 1) {
    return Math.abs(targetDepth - pts[0].depth) <= 25 ? pts[0][variable] : null;
  }
  // Surface mixed-layer rule: Argo CTD pumps switch off ~0.4-5m below the surface,
  // so allow surface requests (0m) to read the shallowest surface-layer level (<= 25m).
  if (targetDepth >= 0 && targetDepth < pts[0].depth && pts[0].depth <= 25) {
    return pts[0][variable];
  }
  if (targetDepth < pts[0].depth || targetDepth > pts[pts.length - 1].depth) return null;

  for (let i = 0; i < pts.length - 1; i++) {
    const lo = pts[i];
    const hi = pts[i + 1];
    if (lo.depth <= targetDepth && targetDepth <= hi.depth) {
      if (hi.depth === lo.depth) return lo[variable];
      const t = (targetDepth - lo.depth) / (hi.depth - lo.depth);
      return lo[variable] + t * (hi[variable] - lo[variable]);
    }
  }
  return null;
}
