/**
 * Quality control for Argo values.
 *
 * Argo publishes raw sensor output including failures. The BGC dataset metadata
 * shows chla reaching 33553 mg/m3 and doxy reaching 3.8e7 umol/kg from broken
 * sensors, and _FillValue is 99999.0. If any of those reach the Three.js colour
 * scale, normalisation against the max flattens every real value to one colour
 * and the ocean renders as a blank sheet.
 *
 * Two independent defences:
 *   1. QC flags  — Argo's own assessment of each measurement
 *   2. Physical ranges — a value can pass QC and still be nonsense
 */

/**
 * Argo QC flags (reference table 2):
 *   1 good | 2 probably good | 3 probably bad | 4 bad
 *   5 value changed | 8 estimated/interpolated | 9 missing
 *
 * Scientific standard (Module 3):
 * Only QC flags 1 (Good) and 2 (Probably Good) are accepted for scientific
 * calculations. QC 5 (Value Changed) and QC 8 (Estimated) are NEVER silently
 * lumped into a blanket GOOD badge.
 */
const SCIENTIFIC_QC = new Set(['1', '2']);
const NON_SCIENTIFIC_NOTABLE_QC = {
  '5': 'VALUE_CHANGED',
  '8': 'ESTIMATED',
  '3': 'PROBABLY_BAD',
  '4': 'BAD',
  '9': 'MISSING',
};

/** Realistic ranges for the Indian Ocean / Arabian Sea / Bay of Bengal. */
export const RANGES = {
  pres: [0, 2100],      // decibar, ~= metres
  depth: [0, 2100],
  temp: [-2, 35],       // degC
  psal: [30, 40],       // PSU
  doxy: [0, 350],       // umol/kg — the Arabian Sea OMZ genuinely reaches ~0
  chla: [0, 5],         // mg/m3
  bbp700: [0, 0.01],    // m-1
  cdom: [0, 10],        // ppb
  nitrate: [0, 45],     // umol/kg
};

const FILL_VALUE = 99999;

/**
 * Returns a finite number, or null. Never a substitute, default or guess —
 * a rejected reading is absent, not replaced.
 */
export function sanitize(variable, value) {
  if (value === null || value === undefined) return null;

  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (Math.abs(n) >= FILL_VALUE) return null;

  const range = RANGES[variable];
  if (range && (n < range[0] || n > range[1])) return null;

  return n;
}

/** True ONLY when the Argo QC flag marks this reading as scientifically valid (QC 1 or 2). */
export function qcOk(flag) {
  if (flag === null || flag === undefined || String(flag).trim() === '') return true; // absent flag: defer to range check
  return SCIENTIFIC_QC.has(String(flag).trim());
}

/** Classify a raw Argo QC flag into an explicit audit status. */
export function classifyQc(flag) {
  if (flag === null || flag === undefined) return 'UNSPECIFIED';
  const f = String(flag).trim();
  if (!f) return 'UNSPECIFIED';
  if (f === '1') return 'GOOD';
  if (f === '2') return 'PROBABLY_GOOD';
  return NON_SCIENTIFIC_NOTABLE_QC[f] || `QC_${f}`;
}

/**
 * Pick adjusted vs raw Argo measurement per Argo DATA_MODE specification:
 * Whenever DATA_MODE is 'A' (Adjusted) or 'D' (Delayed-Mode), prefer `<var>_adjusted`
 * gated by `<var>_adjusted_qc` (QC 1 or 2 only). Fall back to raw `<var>` + `<var>_qc`
 * only if adjusted is null/missing.
 */
export function pickAdjustedOrRaw(variable, row, dataMode) {
  const mode = String(dataMode || row?.data_mode || 'R').trim().toUpperCase();
  const adjKey = `${variable}_adjusted`;
  const adjQcKey = `${variable}_adjusted_qc`;
  const rawQcKey = `${variable}_qc`;

  if (mode === 'A' || mode === 'D') {
    const adjRaw = row?.[adjKey];
    const adjQc = row?.[adjQcKey];
    if (adjRaw !== null && adjRaw !== undefined && Number.isFinite(Number(adjRaw)) && Math.abs(Number(adjRaw)) < FILL_VALUE) {
      if (qcOk(adjQc)) {
        const val = sanitize(variable, adjRaw);
        if (val !== null) {
          return {
            value: val,
            usedAdjusted: true,
            qcFlag: adjQc ? String(adjQc).trim() : null,
            qcStatus: classifyQc(adjQc),
          };
        }
      }
      return {
        value: null,
        usedAdjusted: true,
        rejected: true,
        qcFlag: adjQc ? String(adjQc).trim() : null,
        qcStatus: classifyQc(adjQc),
      };
    }
  }

  const rawQc = row?.[rawQcKey];
  if (!qcOk(rawQc)) {
    return {
      value: null,
      usedAdjusted: false,
      rejected: true,
      qcFlag: rawQc ? String(rawQc).trim() : null,
      qcStatus: classifyQc(rawQc),
    };
  }
  const val = sanitize(variable, row?.[variable]);
  return {
    value: val,
    usedAdjusted: false,
    qcFlag: rawQc ? String(rawQc).trim() : null,
    qcStatus: classifyQc(rawQc),
  };
}

/**
 * Apply QC flag and range check together (strict QC 1 or 2).
 *
 * Important: do NOT push QC filtering into the ERDDAP query when you are
 * requesting several variables at once. A server-side constraint like
 * &doxy_qc=~"[12]" drops the whole ROW, which throws away perfectly good temp
 * and psal from any float that carries no oxygen sensor. Filter per value here
 * instead.
 */
export function sanitizeWithQc(variable, row) {
  if (!qcOk(row[`${variable}_qc`])) return null;
  return sanitize(variable, row[variable]);
}

/** Round to a sane number of decimals for transport. */
export function round(value, decimals = 2) {
  if (value === null || value === undefined) return null;
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/**
 * Build the `available` map for a set of levels: true when at least one level
 * holds a real value for that variable. false means the float carries no such
 * sensor, which is normal — most Argo floats measure only pressure,
 * temperature and salinity.
 */
export function availability(levels, variables) {
  const out = {};
  for (const v of variables) {
    out[v] = levels.some((l) => l[v] !== null && l[v] !== undefined);
  }
  return out;
}
