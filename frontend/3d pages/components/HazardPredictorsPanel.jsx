import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useOceanStore } from '../useOceanStore.js';
import { apiUrl } from '../../services/api.js';
import {
  INDIAN_OCEAN_VOLCANOES,
  computeCycloneModel,
  computeVolcanoModel,
  extractArgoAbyssalPlume,
  extractArgoCycloneSeed,
  haversineKm,
} from '../utils/hazardCalculators.js';

function CalcInputRow({ label, unit, value, min, max, step = 1, onChange, hint }) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: '6px 8px',
        background: 'rgba(255, 255, 255, 0.025)',
        borderRadius: 6,
        border: '1px solid rgba(0, 229, 255, 0.12)',
      }}
      title={hint}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: '0.64rem', color: '#cbd5e1', fontWeight: 600 }}>{label}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input
            type="number"
            value={value}
            min={min}
            max={max}
            step={step}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (Number.isFinite(v)) onChange(v);
            }}
            style={{
              width: 64,
              background: 'rgba(2, 10, 24, 0.8)',
              border: '1px solid rgba(0, 229, 255, 0.35)',
              color: '#00f0ff',
              borderRadius: 4,
              padding: '2px 5px',
              fontSize: '0.68rem',
              fontFamily: 'Space Mono, monospace',
              textAlign: 'right',
              outline: 'none',
            }}
          />
          <span style={{ fontSize: '0.58rem', color: '#64748b', minWidth: 34 }}>{unit}</span>
        </div>
      </div>
      <input
        type="range"
        value={Math.min(max, Math.max(min, Number(value) || min))}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        style={{ width: '100%', accentColor: '#00e5ff', cursor: 'pointer', height: 4 }}
      />
    </div>
  );
}

function MetricBox({ label, value, sub, color = '#38bdf8' }) {
  return (
    <div
      style={{
        background: 'rgba(3, 14, 34, 0.85)',
        border: '1px solid rgba(0, 229, 255, 0.18)',
        borderRadius: 8,
        padding: '7px 9px',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      }}
    >
      <span style={{ fontSize: '0.57rem', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.4px', fontWeight: 700 }}>
        {label}
      </span>
      <span style={{ fontSize: '0.92rem', color, fontFamily: 'Space Mono, monospace', fontWeight: 700 }}>
        {value}
      </span>
      {sub && <span style={{ fontSize: '0.55rem', color: '#64748b' }}>{sub}</span>}
    </div>
  );
}

export function HazardPredictorsPanel({ initialTab = 'cyclone' }) {
  const [subTab, setSubTab] = useState(initialTab);
  const [autoLive, setAutoLive] = useState(true);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const activeInstrument = useOceanStore((state) => state.activeInstrument);
  const activeProfile = useOceanStore((state) => state._activeArgoProfile);

  const floatId = activeInstrument?.floatId || null;
  const floatLat = activeInstrument?.lat ?? 12.2;
  const floatLon = activeInstrument?.lon ?? 85.0;

  // ── CYCLONE CALCULATOR STATE ─────────────────────────────────────────────
  const [cycloneInputs, setCycloneInputs] = useState({
    sst: 29.2,
    d26: 78,
    d20: 140,
    tchp: 82,
    salinitySfc: 33.4,
    salinity50: 34.4,
    lat: 12.2,
    rh600: 74,
    windShear: 8.5,
    outflowTempC: -73,
    envPressureHpa: 1007,
  });
  const [cycloneHydratedLabel, setCycloneHydratedLabel] = useState('Awaiting Live Profile');
  const [atmoFeed, setAtmoFeed] = useState(null);
  const [cycloneManualOverride, setCycloneManualOverride] = useState(false);

  const syncCycloneFromArgo = useCallback(async () => {
    setCycloneManualOverride(false);
    const localSeed = extractArgoCycloneSeed(activeProfile, floatLat, floatLon);
    if (localSeed) {
      setCycloneInputs((prev) => ({
        ...prev,
        ...localSeed,
      }));
      setCycloneHydratedLabel(`Live Argo #${floatId || 'Active'} (${localSeed.lat?.toFixed(2)}°N, ${localSeed.lon?.toFixed(2)}°E)`);
    }
    try {
      const qs = new URLSearchParams({
        lat: String(localSeed?.lat ?? floatLat),
        lon: String(localSeed?.lon ?? floatLon),
        ...(floatId ? { platform_number: floatId } : {}),
      });
      const res = await fetch(apiUrl(`/api/hazards/cyclone?${qs.toString()}`));
      if (res.ok) {
        const json = await res.json();
        setAtmoFeed(json.atmosphere || null);
        setLastSyncTime(new Date().toLocaleTimeString());
        if (json.inputs) {
          setCycloneInputs((prev) => ({ ...prev, ...json.inputs }));
          setCycloneHydratedLabel(
            json.hydrated_from_argo
              ? `IFREMER Argo #${floatId} + ${json.hydrated_from_atmosphere ? 'Open-Meteo GFS Live' : 'Atmo Fallback'}`
              : json.hydrated_from_atmosphere
                ? 'Open-Meteo GFS Live Atmosphere'
                : 'Manual / Basin Default'
          );
        }
      }
    } catch (_) {
      // Client calculator already synced from _activeArgoProfile
    }
  }, [activeProfile, floatId, floatLat, floatLon]);

  useEffect(() => {
    if (!cycloneManualOverride) {
      syncCycloneFromArgo();
    }
  }, [floatId, activeProfile, cycloneManualOverride, syncCycloneFromArgo]);

  const updateCycloneField = (key) => (val) => {
    setCycloneManualOverride(true);
    setCycloneInputs((prev) => {
      const next = { ...prev, [key]: val };
      // Re-estimate TCHP automatically when user adjusts SST or D26 unless directly editing TCHP
      if (key === 'sst' || key === 'd26') {
        next.tchp = null;
      }
      return next;
    });
  };

  const cycloneResult = useMemo(() => computeCycloneModel(cycloneInputs), [cycloneInputs]);

  // ── VOLCANO & TSUNAMI CALCULATOR STATE ───────────────────────────────────
  const nearestVolcDefault = useMemo(() => {
    let best = INDIAN_OCEAN_VOLCANOES[0];
    let bestDist = Infinity;
    for (const v of INDIAN_OCEAN_VOLCANOES) {
      const d = haversineKm(floatLat, floatLon, v.lat, v.lon);
      if (d < bestDist) {
        bestDist = d;
        best = v;
      }
    }
    return best.id;
  }, [floatLat, floatLon]);

  const [volcanoInputs, setVolcanoInputs] = useState({
    volcanoId: nearestVolcDefault,
    vtQuakesPerDay: 0,
    maxMagnitude: 2.5,
    upliftCm: 4.5,
    tiltUrad: 12.0,
    chamberDepthKm: 4.5,
    so2FluxTonnesDay: 350,
    abyssalTempAnomalyC: 0.0,
    ventDepthM: 0,
    oceanDepthM: 1800,
  });
  const [seismicFeed, setSeismicFeed] = useState(null);
  const [argoPlume, setArgoPlume] = useState(null);
  const [volcanoManualOverride, setVolcanoManualOverride] = useState(false);
  const [seismicLoading, setSeismicLoading] = useState(false);

  const syncVolcanoAndUsgs = useCallback(async (targetVolcId) => {
    setVolcanoManualOverride(false);
    setSeismicLoading(true);
    const localPlume = extractArgoAbyssalPlume(activeProfile);
    if (localPlume.available) {
      setArgoPlume(localPlume);
    }
    const meta = INDIAN_OCEAN_VOLCANOES.find((v) => v.id === (targetVolcId || nearestVolcDefault)) || INDIAN_OCEAN_VOLCANOES[0];
    try {
      const qs = new URLSearchParams({
        volcano_id: meta.id,
        lat: String(floatLat),
        lon: String(floatLon),
        ...(floatId ? { platform_number: floatId } : {}),
      });
      const res = await fetch(apiUrl(`/api/hazards/volcano?${qs.toString()}`));
      if (res.ok) {
        const json = await res.json();
        setSeismicFeed(json.seismicity || null);
        if (json.argo_plume) setArgoPlume(json.argo_plume);
        setLastSyncTime(new Date().toLocaleTimeString());
        if (json.inputs) {
          setVolcanoInputs((prev) => ({
            ...prev,
            volcanoId: meta.id,
            vtQuakesPerDay: json.inputs.vtQuakesPerDay,
            maxMagnitude: json.inputs.maxMagnitude,
            so2FluxTonnesDay: json.inputs.so2FluxTonnesDay,
            abyssalTempAnomalyC: json.inputs.abyssalTempAnomalyC,
            ventDepthM: json.inputs.ventDepthM,
            oceanDepthM: json.inputs.oceanDepthM,
          }));
        }
      }
    } catch (_) {
      setVolcanoInputs((prev) => ({
        ...prev,
        volcanoId: meta.id,
        abyssalTempAnomalyC: localPlume.abyssalTempAnomalyC ?? prev.abyssalTempAnomalyC,
        ventDepthM: meta.ventDepthM,
        oceanDepthM: meta.oceanDepthM,
      }));
    } finally {
      setSeismicLoading(false);
    }
  }, [activeProfile, floatId, floatLat, floatLon, nearestVolcDefault]);

  useEffect(() => {
    setVolcanoInputs((prev) => ({ ...prev, volcanoId: nearestVolcDefault }));
    syncVolcanoAndUsgs(nearestVolcDefault);
  }, [nearestVolcDefault, syncVolcanoAndUsgs]);

  // Real-time 60s auto-refresh loop when Auto-Live is enabled
  useEffect(() => {
    if (!autoLive) return undefined;
    const timer = setInterval(() => {
      if (subTab === 'cyclone' && !cycloneManualOverride) {
        syncCycloneFromArgo();
      } else if (subTab === 'volcano' && !volcanoManualOverride) {
        syncVolcanoAndUsgs(volcanoInputs.volcanoId);
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [
    autoLive,
    subTab,
    cycloneManualOverride,
    volcanoManualOverride,
    volcanoInputs.volcanoId,
    syncCycloneFromArgo,
    syncVolcanoAndUsgs,
  ]);

  const updateVolcanoField = (key) => (val) => {
    setVolcanoManualOverride(true);
    setVolcanoInputs((prev) => ({ ...prev, [key]: val }));
  };

  const volcanoResult = useMemo(
    () =>
      computeVolcanoModel({
        ...volcanoInputs,
        observerLat: floatLat,
        observerLon: floatLon,
      }),
    [volcanoInputs, floatLat, floatLon]
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '10px 12px',
        color: '#e2e8f0',
        overflowY: 'auto',
        height: '100%',
      }}
    >
      {/* Mode Switcher + Real-Time Auto-Poll Pill */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, flex: 1 }}>
          <button
            type="button"
            onClick={() => setSubTab('cyclone')}
            style={{
              padding: '7px 10px',
              borderRadius: 8,
              border: subTab === 'cyclone' ? '1.5px solid #00f0ff' : '1px solid rgba(255,255,255,0.12)',
              background: subTab === 'cyclone' ? 'linear-gradient(135deg, rgba(0,229,255,0.22), rgba(14,165,233,0.16))' : 'rgba(255,255,255,0.04)',
              color: subTab === 'cyclone' ? '#00f0ff' : '#94a3b8',
              fontWeight: 700,
              fontSize: '0.72rem',
              cursor: 'pointer',
            }}
          >
            🌀 Cyclone Predictor
          </button>
          <button
            type="button"
            onClick={() => setSubTab('volcano')}
            style={{
              padding: '7px 10px',
              borderRadius: 8,
              border: subTab === 'volcano' ? '1.5px solid #fb923c' : '1px solid rgba(255,255,255,0.12)',
              background: subTab === 'volcano' ? 'linear-gradient(135deg, rgba(251,146,60,0.24), rgba(239,68,68,0.14))' : 'rgba(255,255,255,0.04)',
              color: subTab === 'volcano' ? '#fdba74' : '#94a3b8',
              fontWeight: 700,
              fontSize: '0.72rem',
              cursor: 'pointer',
            }}
          >
            🌋 Volcano &amp; Tsunami
          </button>
        </div>
        <button
          type="button"
          onClick={() => setAutoLive((v) => !v)}
          title={lastSyncTime ? `Auto-polls live APIs every 60s (Last sync: ${lastSyncTime})` : 'Toggle 60s real-time polling'}
          style={{
            padding: '7px 8px',
            borderRadius: 8,
            border: autoLive ? '1px solid rgba(74, 222, 128, 0.55)' : '1px solid rgba(148, 163, 184, 0.3)',
            background: autoLive ? 'rgba(74, 222, 128, 0.14)' : 'rgba(255, 255, 255, 0.04)',
            color: autoLive ? '#4ade80' : '#94a3b8',
            fontSize: '0.6rem',
            fontWeight: 700,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          {autoLive ? '● LIVE 60s' : '○ PAUSED'}
        </button>
      </div>

      {/* ================================================================= */}
      {/* TAB 1: CYCLONE PREDICTOR (TCHP + EMANUEL MPI + GPI + RI)         */}
      {/* ================================================================= */}
      {subTab === 'cyclone' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Hydration Status (Ocean IFREMER Argo + Atmospheric Open-Meteo GFS Live) */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '6px 9px',
              borderRadius: 7,
              background: 'rgba(0, 229, 255, 0.08)',
              border: '1px solid rgba(0, 229, 255, 0.25)',
              fontSize: '0.60rem',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, color: '#bae6fd' }}>
              <span>
                📡 <strong>Live Coupled:</strong> {cycloneHydratedLabel}
                {cycloneManualOverride && <span style={{ color: '#fbbf24', marginLeft: 5 }}>(What-If Mode)</span>}
              </span>
              {atmoFeed?.live && (
                <span style={{ color: '#94a3b8' }}>
                  ☁️ Upper-Air: Shear {atmoFeed.windShearMs} m/s · RH₆₀₀ {atmoFeed.rh600Pct}% · P_msl {atmoFeed.pressureMslHpa} hPa{' '}
                  {atmoFeed.apiUrl && (
                    <a href={atmoFeed.apiUrl} target="_blank" rel="noopener noreferrer" style={{ color: '#38bdf8', textDecoration: 'underline', marginLeft: 4 }}>
                      Verify GFS ↗
                    </a>
                  )}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={syncCycloneFromArgo}
              style={{
                background: 'rgba(0, 229, 255, 0.18)',
                border: '1px solid rgba(0, 229, 255, 0.45)',
                color: '#00f0ff',
                borderRadius: 5,
                padding: '3px 8px',
                fontSize: '0.6rem',
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              ↻ Sync Live
            </button>
          </div>

          {/* Primary Storm Threat Banner */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 9,
              background: 'linear-gradient(135deg, rgba(3, 18, 46, 0.96), rgba(15, 23, 42, 0.92))',
              border: `1.5px solid ${cycloneResult.alertColor}`,
              boxShadow: `0 0 14px ${cycloneResult.alertColor}26`,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div>
                <div style={{ fontSize: '0.58rem', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase' }}>
                  Emanuel Potential Intensity Classification
                </div>
                <div style={{ fontSize: '0.86rem', fontWeight: 800, color: cycloneResult.alertColor, marginTop: 2 }}>
                  {cycloneResult.category}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: '1.15rem', fontWeight: 800, fontFamily: 'Space Mono, monospace', color: '#f8fafc' }}>
                  {cycloneResult.mpiKnots} kt
                </div>
                <div style={{ fontSize: '0.6rem', color: '#94a3b8' }}>
                  {cycloneResult.mpiKmh} km/h · {cycloneResult.centralPressureHpa} hPa
                </div>
              </div>
            </div>
          </div>

          {/* Computed Metrics Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
            <MetricBox
              label="TCHP Fuel"
              value={`${cycloneResult.tchpKjCm2} kJ/cm²`}
              sub={cycloneResult.tchpKjCm2 >= 80 ? 'High RI Fuel' : cycloneResult.tchpKjCm2 >= 40 ? 'Moderate Fuel' : 'Limited Fuel'}
              color={cycloneResult.tchpKjCm2 >= 80 ? '#f97316' : '#38bdf8'}
            />
            <MetricBox
              label="D₂₆ Isotherm"
              value={`${cycloneResult.d26Meters} m`}
              sub={`D₂₀: ${cycloneResult.d20Meters} m`}
              color="#00f0ff"
            />
            <MetricBox
              label="Genesis (GPI)"
              value={`${cycloneResult.gpi}`}
              sub={`7d Prob: ${cycloneResult.genesisProbabilityPct}%`}
              color={cycloneResult.genesisProbabilityPct >= 50 ? '#fbbf24' : '#4ade80'}
            />
            <MetricBox
              label="Rapid Intensif."
              value={`${cycloneResult.riProbabilityPct}%`}
              sub="+30 kt / 24h risk"
              color={cycloneResult.riProbabilityPct >= 45 ? '#ef4444' : '#38bdf8'}
            />
            <MetricBox
              label="Carnot Eff."
              value={`${cycloneResult.carnotEfficiencyPct}%`}
              sub={`ΔS₅₀: +${cycloneResult.haloclineDeltaS} PSU`}
              color="#a78bfa"
            />
            <MetricBox
              label="Cold Wake Risk"
              value={cycloneResult.coldWakeCoolingRisk.split(' ')[0]}
              sub={cycloneResult.coldWakeCoolingRisk}
              color="#22d3ee"
            />
          </div>

          {/* Precision Calculator Inputs */}
          <div style={{ fontSize: '0.64rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: 2 }}>
            🧮 Interactive Ocean & Atmospheric Calculator
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <CalcInputRow label="Sea Surface Temp (SST)" unit="°C" value={cycloneInputs.sst} min={22} max={33.5} step={0.1} onChange={updateCycloneField('sst')} hint="Float surface layer temperature" />
            <CalcInputRow label="26°C Isotherm (D26)" unit="m" value={cycloneInputs.d26} min={0} max={200} step={1} onChange={updateCycloneField('d26')} hint="Depth where water drops below 26°C" />
            <CalcInputRow label="Integrated TCHP" unit="kJ/cm²" value={cycloneResult.tchpKjCm2} min={0} max={180} step={1} onChange={updateCycloneField('tchp')} hint="Tropical Cyclone Heat Potential above 26°C" />
            <CalcInputRow label="Latitude" unit="°" value={cycloneInputs.lat} min={-35} max={35} step={0.1} onChange={updateCycloneField('lat')} hint="Coriolis vorticity parameter" />
            <CalcInputRow label="600 hPa Rel. Humidity" unit="%" value={cycloneInputs.rh600} min={20} max={98} step={1} onChange={updateCycloneField('rh600')} hint="Mid-level atmospheric moisture" />
            <CalcInputRow label="Wind Shear (200-850)" unit="m/s" value={cycloneInputs.windShear} min={1} max={35} step={0.5} onChange={updateCycloneField('windShear')} hint="Vertical wind shear (>12 m/s disrupts vortex)" />
            <CalcInputRow label="Outflow Temp (T₀)" unit="°C" value={cycloneInputs.outflowTempC} min={-85} max={-55} step={1} onChange={updateCycloneField('outflowTempC')} hint="Tropopause outflow exhaust temperature" />
            <CalcInputRow label="Ambient Pressure" unit="hPa" value={cycloneInputs.envPressureHpa} min={990} max={1020} step={0.5} onChange={updateCycloneField('envPressureHpa')} hint="Background sea-level pressure" />
          </div>

          <div
            style={{
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(15, 23, 42, 0.7)',
              border: '1px solid rgba(148, 163, 184, 0.2)',
              fontSize: '0.57rem',
              color: '#94a3b8',
              lineHeight: 1.4,
            }}
          >
            <strong>Formulas:</strong> TCHP = cₚ∫ρ(T−26)dz (Leipper &amp; Volgenau 1972) · V_MPI via Carnot Air-Sea Enthalpy (Emanuel 1995) · GPI = |10⁵η|^(3/2)(RH/50)³(V_pot/70)³(1+0.1V_shear)⁻² (Emanuel &amp; Nolan 2004).
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: VOLCANO, MOGI DEFORMATION & TSUNAMI PREDICTOR              */}
      {/* ================================================================= */}
      {subTab === 'volcano' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Volcano Catalog Selector */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '6px 9px',
              borderRadius: 7,
              background: 'rgba(251, 146, 60, 0.08)',
              border: '1px solid rgba(251, 146, 60, 0.3)',
            }}
          >
            <select
              value={volcanoInputs.volcanoId}
              onChange={(e) => {
                const nextId = e.target.value;
                setVolcanoInputs((prev) => ({ ...prev, volcanoId: nextId }));
                syncVolcanoAndUsgs(nextId);
              }}
              style={{
                flex: 1,
                background: 'rgba(2, 10, 24, 0.9)',
                border: '1px solid rgba(251, 146, 60, 0.45)',
                color: '#fed7aa',
                borderRadius: 5,
                padding: '4px 6px',
                fontSize: '0.68rem',
                fontWeight: 600,
                outline: 'none',
              }}
            >
              {INDIAN_OCEAN_VOLCANOES.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} — {v.region}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => syncVolcanoAndUsgs(volcanoInputs.volcanoId)}
              style={{
                background: 'rgba(251, 146, 60, 0.18)',
                border: '1px solid rgba(251, 146, 60, 0.45)',
                color: '#fdba74',
                borderRadius: 5,
                padding: '4px 8px',
                fontSize: '0.6rem',
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {seismicLoading ? 'USGS…' : '↻ Sync USGS'}
            </button>
          </div>

          {/* Volcano Location & Alert Banner */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 9,
              background: 'linear-gradient(135deg, rgba(3, 18, 46, 0.96), rgba(30, 15, 22, 0.92))',
              border: `1.5px solid ${volcanoResult.alertColor}`,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div>
                <div style={{ fontSize: '0.58rem', color: '#94a3b8', fontWeight: 700, textTransform: 'uppercase' }}>
                  {volcanoResult.volcano.name} ({volcanoResult.volcano.distanceKm} km @ {volcanoResult.volcano.bearingDeg}° from Float)
                </div>
                <div style={{ fontSize: '0.86rem', fontWeight: 800, color: volcanoResult.alertColor, marginTop: 2 }}>
                  {volcanoResult.alertLevel}
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: '1.15rem', fontWeight: 800, fontFamily: 'Space Mono, monospace', color: '#f8fafc' }}>
                  {volcanoResult.eruptionProbPct}% Risk
                </div>
                <div style={{ fontSize: '0.6rem', color: '#94a3b8' }}>
                  Est. VEI {volcanoResult.expectedVei} · 30d window
                </div>
              </div>
            </div>
          </div>

          {/* Geophysical & Tsunami Output Metrics */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
            <MetricBox
              label="Mogi ΔV Inflation"
              value={`${volcanoResult.mogiVolumeMillionM3}M m³`}
              sub={`Overpressure: ${volcanoResult.chamberOverpressureMpa} MPa`}
              color="#fb923c"
            />
            <MetricBox
              label="Hydrostatic Boil"
              value={`${volcanoResult.hydrostaticMPa} MPa`}
              sub={volcanoResult.hydrostaticMPa > 29.8 ? 'Supercritical Suppressed' : 'Explosive Boiling Zone'}
              color="#38bdf8"
            />
            <MetricBox
              label="Seismic Energy"
              value={`10^${volcanoResult.dailySeismicLogEnergy} J`}
              sub={`Daily Swarm Yield`}
              color="#facc15"
            />
            <MetricBox
              label="Tsunami Celerity"
              value={`${volcanoResult.tsunamiSpeedKmh} km/h`}
              sub={`${volcanoResult.tsunamiSpeedMs} m/s (√gH)`}
              color="#ef4444"
            />
            <MetricBox
              label="Wave Arrival ETA"
              value={volcanoResult.tsunamiEtaMinutes != null ? `${volcanoResult.tsunamiEtaMinutes} min` : '—'}
              sub={`To Float (${volcanoResult.volcano.distanceKm} km)`}
              color="#f87171"
            />
            <MetricBox
              label="USGS 30d Quakes"
              value={seismicFeed?.live ? `${seismicFeed.eventCount30d}` : 'Manual'}
              sub={seismicFeed?.live ? `Max M${seismicFeed.maxMagnitude ?? '—'} (<400 km)` : 'Offline / Timeout'}
              color="#4ade80"
            />
            <MetricBox
              label="Argo Deep Plume ΔT"
              value={`${volcanoInputs.abyssalTempAnomalyC >= 0 ? '+' : ''}${Number(volcanoInputs.abyssalTempAnomalyC).toFixed(2)} °C`}
              sub={
                argoPlume?.available
                  ? `${argoPlume.deepestTempC}°C @ ${argoPlume.deepestDepthM}m (${argoPlume.thermalPlumeStatus.split(' ')[0]})`
                  : 'Deep >1000m Sensor'
              }
              color={volcanoInputs.abyssalTempAnomalyC >= 0.45 ? '#ef4444' : '#38bdf8'}
            />
          </div>

          {/* Real-Time USGS & Argo Deep-Plume Provenance Strip */}
          {seismicFeed?.live && (
            <div
              style={{
                padding: '6px 8px',
                borderRadius: 7,
                background: 'rgba(16, 185, 129, 0.08)',
                border: '1px solid rgba(52, 211, 153, 0.28)',
                fontSize: '0.58rem',
                color: '#d1fae5',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>
                  🛰️ <strong>Live USGS (&lt;400 km, 30d):</strong> {seismicFeed.eventCount30d} events
                  {volcanoManualOverride && <span style={{ color: '#fbbf24', marginLeft: 5 }}>(What-If Mode)</span>}
                </span>
                {seismicFeed.queryUrl && (
                  <a href={seismicFeed.queryUrl} target="_blank" rel="noopener noreferrer" style={{ color: '#6ee7b7', textDecoration: 'underline', fontWeight: 700 }}>
                    Verify USGS ↗
                  </a>
                )}
              </div>
              {seismicFeed.recentEvents?.length > 0 && (
                <div style={{ color: '#a7f3d0', fontSize: '0.55rem' }}>
                  Latest: {seismicFeed.recentEvents.slice(0, 2).map((q) => `M${q.mag} (${q.place})`).join(' · ')}
                </div>
              )}
            </div>
          )}

          {/* Geophysical Precision Calculator Inputs */}
          <div style={{ fontSize: '0.64rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.5px', marginTop: 2 }}>
            🌋 Mogi Crustal Deformation &amp; Argo Thermal Calculator
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <CalcInputRow label="VT Quakes / Day" unit="/day" value={volcanoInputs.vtQuakesPerDay} min={0} max={120} step={0.1} onChange={updateVolcanoField('vtQuakesPerDay')} hint="Volcano-Tectonic earthquakes per 24h (auto-synced from USGS when live)" />
            <CalcInputRow label="Max Magnitude (M)" unit="Mw" value={volcanoInputs.maxMagnitude} min={1.0} max={7.5} step={0.1} onChange={updateVolcanoField('maxMagnitude')} hint="Largest recent earthquake magnitude in swarm" />
            <CalcInputRow label="Argo Deep Plume ΔT" unit="°C" value={volcanoInputs.abyssalTempAnomalyC} min={0} max={5.0} step={0.05} onChange={updateVolcanoField('abyssalTempAnomalyC')} hint="Abnormal warming in Argo deep levels (>=1000m) indicating submarine hydrothermal/lava heating" />
            <CalcInputRow label="Ground Uplift (Δh)" unit="cm" value={volcanoInputs.upliftCm} min={0} max={80} step={0.5} onChange={updateVolcanoField('upliftCm')} hint="InSAR / GPS vertical dome inflation" />
            <CalcInputRow label="Tiltmeter Deflection" unit="μrad" value={volcanoInputs.tiltUrad} min={0} max={150} step={1} onChange={updateVolcanoField('tiltUrad')} hint="Radial ground tilt micro-radians" />
            <CalcInputRow label="Magma Chamber Depth" unit="km" value={volcanoInputs.chamberDepthKm} min={1.0} max={18.0} step={0.5} onChange={updateVolcanoField('chamberDepthKm')} hint="Mogi point-source depth d" />
            <CalcInputRow label="SO₂ Gas Flux" unit="t/day" value={volcanoInputs.so2FluxTonnesDay} min={0} max={8000} step={25} onChange={updateVolcanoField('so2FluxTonnesDay')} hint="Sulfur dioxide magma degassing rate" />
            <CalcInputRow label="Vent Depth" unit="m" value={volcanoInputs.ventDepthM} min={0} max={4500} step={25} onChange={updateVolcanoField('ventDepthM')} hint="0m = subaerial; >2980m = supercritical suppression" />
            <CalcInputRow label="Basin Ocean Depth" unit="m" value={volcanoInputs.oceanDepthM} min={50} max={5500} step={50} onChange={updateVolcanoField('oceanDepthM')} hint="Controls shallow-water tsunami c = sqrt(gH)" />
          </div>

          <div
            style={{
              padding: '6px 8px',
              borderRadius: 6,
              background: 'rgba(15, 23, 42, 0.7)',
              border: '1px solid rgba(148, 163, 184, 0.2)',
              fontSize: '0.57rem',
              color: '#94a3b8',
              lineHeight: 1.4,
            }}
          >
            <strong>Formulas:</strong> Mogi Inflation ΔV = πΔhd²/(1−ν) (Mogi 1958) · Seismic Energy log₁₀E = 4.8 + 1.5M · Hydrostatic P = P₀ + ρgz · Tsunami Speed c = √(gH).
          </div>
        </div>
      )}
    </div>
  );
}

export default HazardPredictorsPanel;
