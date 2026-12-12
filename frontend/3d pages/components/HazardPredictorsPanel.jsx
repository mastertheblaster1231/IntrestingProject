import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useOceanStore } from '../useOceanStore.js';
import { apiUrl } from '../../services/api.js';
import {
  INDIAN_OCEAN_VOLCANOES,
  extractArgoCycloneSeed,
  extractArgoAbyssalPlume,
  computeCycloneModel,
  computeVolcanoModel,
} from '../utils/hazardCalculators.js';

function CalcInputRow({ label, unit, value, min, max, step = 1, onChange, hint, disabled = false }) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: '6px 8px',
        background: disabled ? 'rgba(15, 23, 42, 0.35)' : 'rgba(15, 23, 42, 0.55)',
        borderRadius: 6,
        border: '1px solid rgba(56, 189, 248, 0.14)',
        opacity: disabled ? 0.55 : 1,
      }}
      title={hint}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.67rem' }}>
        <span style={{ color: '#cbd5e1', fontWeight: 600 }}>{label}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input
            type="number"
            value={value ?? ''}
            min={min}
            max={max}
            step={step}
            disabled={disabled}
            onChange={(e) => {
              const v = parseFloat(e.target.value);
              if (!Number.isNaN(v)) onChange(v);
            }}
            style={{
              width: 64,
              background: 'rgba(2, 6, 23, 0.85)',
              color: disabled ? '#64748b' : '#38bdf8',
              border: '1px solid rgba(56, 189, 248, 0.35)',
              borderRadius: 4,
              padding: '2px 5px',
              fontFamily: 'Space Mono, monospace',
              fontSize: '0.68rem',
              textAlign: 'right',
            }}
          />
          <span style={{ color: '#64748b', fontSize: '0.6rem', minWidth: 30 }}>{unit}</span>
        </div>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={value ?? min}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        style={{ width: '100%', accentColor: '#00e5ff', cursor: disabled ? 'not-allowed' : 'pointer', height: 4 }}
      />
    </div>
  );
}

function MetricBox({ label, value, sub, color = '#e2e8f0', badge = null }) {
  return (
    <div
      style={{
        padding: '8px 10px',
        background: 'rgba(2, 8, 22, 0.72)',
        border: '1px solid rgba(0, 229, 255, 0.16)',
        borderRadius: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
        <span style={{ fontSize: '0.58rem', color: '#94a3b8', letterSpacing: '0.04em', textTransform: 'uppercase' }}>
          {label}
        </span>
        {badge && (
          <span
            style={{
              fontSize: '0.5rem',
              padding: '1px 5px',
              borderRadius: 4,
              background: 'rgba(56, 189, 248, 0.14)',
              border: '1px solid rgba(56, 189, 248, 0.3)',
              color: '#7dd3fc',
              whiteSpace: 'nowrap',
            }}
          >
            {badge}
          </span>
        )}
      </div>
      <span style={{ fontSize: '0.96rem', fontWeight: 700, fontFamily: 'Space Mono, monospace', color }}>
        {value}
      </span>
      {sub && <span style={{ fontSize: '0.59rem', color: '#94a3b8' }}>{sub}</span>}
    </div>
  );
}

export function HazardPredictorsPanel({ initialTab = 'cyclone' }) {
  const [activeTab, setActiveTab] = useState(initialTab);
  const instruments = useOceanStore((s) => s.instruments);
  const activeInstrument = useOceanStore((s) => s.activeInstrument);
  const activeArgoProfile = useOceanStore((s) => s._activeArgoProfile);

  const primaryArgo = useMemo(() => {
    if (activeInstrument && (activeInstrument.type === 'argo' || activeInstrument.floatId)) {
      return activeInstrument;
    }
    const list = Array.isArray(instruments)
      ? instruments
      : instruments && typeof instruments === 'object'
        ? Object.values(instruments)
        : [];
    const argo = list.find((i) => i && (i.type === 'argo' || i.floatId)) || activeInstrument || list[0];
    return argo || null;
  }, [instruments, activeInstrument]);

  const argoSeed = useMemo(() => {
    const profileSource = activeArgoProfile || primaryArgo?.rawProfile || primaryArgo;
    return extractArgoCycloneSeed(
      profileSource,
      primaryArgo?.lat ?? activeArgoProfile?.lat ?? 12.0,
      primaryArgo?.lon ?? activeArgoProfile?.lon ?? 85.0
    );
  }, [primaryArgo, activeArgoProfile]);

  // ---- CYCLONE STATE (Active System vs Thermodynamic Ceiling) ----
  const [cycloneInputs, setCycloneInputs] = useState({
    sst: 28.5,
    d26: 75,
    d20: 135,
    tchp: 72,
    salinitySfc: 33.8,
    salinity50: 34.5,
    ild: null,
    mld: null,
    blt: 8,
    deltaS50: 0.7,
    lat: 12.0,
    lon: 85.0,
    airTemp2mC: 27.5,
    rh2mPct: 80,
    rh600: 70,
    windShear: 9.0,
    outflowTempC: -73,
    envPressureHpa: 1010,
    zeta850: 0,
  });
  const [cycloneServerData, setCycloneServerData] = useState(null);
  const [cycloneUserEdited, setCycloneUserEdited] = useState(false);
  const [cycloneLoading, setCycloneLoading] = useState(false);

  // ---- VOLCANO STATE (Strict Live Monitoring vs What-If Simulation Mode) ----
  const [selectedVolcanoId, setSelectedVolcanoId] = useState(INDIAN_OCEAN_VOLCANOES[0].id);
  const [simulationMode, setSimulationMode] = useState(false);
  const [simInputs, setSimInputs] = useState({
    simQuakes30d: 18,
    simMaxMagnitude: 3.4,
    upliftCm: 4.5,
    tiltUrad: 12.0,
    chamberDepthKm: 4.5,
    so2FluxTonnesDay: 350,
    simPlumeDeltaTheta: 0.12,
    ventDepthM: INDIAN_OCEAN_VOLCANOES[0].ventDepthM,
    oceanDepthM: INDIAN_OCEAN_VOLCANOES[0].oceanDepthM,
  });
  const [volcanoServerData, setVolcanoServerData] = useState(null);
  const [volcanoLoading, setVolcanoLoading] = useState(false);

  useEffect(() => {
    setCycloneInputs((prev) => ({
      ...prev,
      sst: argoSeed.sst ?? prev.sst,
      d26: argoSeed.d26 ?? prev.d26,
      d20: argoSeed.d20 ?? prev.d20,
      tchp: argoSeed.tchp ?? prev.tchp,
      salinitySfc: argoSeed.salinitySfc ?? prev.salinitySfc,
      salinity50: argoSeed.salinity50 ?? prev.salinity50,
      ild: argoSeed.ild ?? prev.ild,
      mld: argoSeed.mld ?? prev.mld,
      blt: argoSeed.blt ?? prev.blt,
      deltaS50: argoSeed.deltaS50 ?? prev.deltaS50,
      lat: argoSeed.lat ?? prev.lat,
      lon: argoSeed.lon ?? prev.lon,
    }));
    setCycloneUserEdited(false);
  }, [argoSeed]);

  const syncLiveCycloneFromBackend = useCallback(async () => {
    setCycloneLoading(true);
    try {
      const pid = primaryArgo?.floatId || String(primaryArgo?.id || '').replace(/^argo-/i, '');
      const url = apiUrl(
        `/api/hazards/cyclone?${pid ? `platform_number=${encodeURIComponent(pid)}&` : ''}lat=${argoSeed.lat}&lon=${argoSeed.lon}`
      );
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setCycloneServerData(data);
        if (data.inputs) {
          setCycloneInputs((prev) => ({
            ...prev,
            ...data.inputs,
            zeta850: data.zeta850 ?? 0,
          }));
        }
        setCycloneUserEdited(false);
      }
    } catch (_) {
      // Fall back smoothly to Argo seed calculations
    } finally {
      setCycloneLoading(false);
    }
  }, [primaryArgo, argoSeed.lat, argoSeed.lon]);

  const syncLiveVolcanoFromBackend = useCallback(async () => {
    setVolcanoLoading(true);
    try {
      const pid = primaryArgo?.floatId || String(primaryArgo?.id || '').replace(/^argo-/i, '');
      const obsLat = primaryArgo?.lat ?? argoSeed.lat;
      const obsLon = primaryArgo?.lon ?? argoSeed.lon;
      const url = apiUrl(
        `/api/hazards/volcano?volcano_id=${encodeURIComponent(selectedVolcanoId)}${pid ? `&platform_number=${encodeURIComponent(pid)}` : ''}&lat=${obsLat}&lon=${obsLon}`
      );
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setVolcanoServerData(data);
        if (data.volcano) {
          setSimInputs((prev) => ({
            ...prev,
            ventDepthM: data.volcano.ventDepthM,
            oceanDepthM: data.volcano.oceanDepthM,
          }));
        }
      }
    } catch (_) {
      // Offline resilient
    } finally {
      setVolcanoLoading(false);
    }
  }, [selectedVolcanoId, primaryArgo, argoSeed.lat, argoSeed.lon]);

  useEffect(() => {
    syncLiveCycloneFromBackend();
  }, [syncLiveCycloneFromBackend]);

  useEffect(() => {
    syncLiveVolcanoFromBackend();
  }, [syncLiveVolcanoFromBackend]);

  const activeCycloneState = cycloneServerData?.activeSystemStatus || {
    hasActiveCyclone: false,
    bannerLevel: 'NEUTRAL',
    bannerText: 'NO ACTIVE CYCLONE — Environmental Potential Only',
    activeCyclone: null,
    nearestBasinCyclone: null,
    localVortexCheck: { pMslHpa: cycloneInputs.envPressureHpa, wind10mKt: null, triggered: false },
  };

  const cycloneResult = useMemo(() => {
    return computeCycloneModel({
      ...cycloneInputs,
      hasActiveCyclone: Boolean(activeCycloneState.hasActiveCyclone),
      activeCyclone: activeCycloneState.activeCyclone,
    });
  }, [cycloneInputs, activeCycloneState]);

  const targetVolcanoMeta = useMemo(
    () => INDIAN_OCEAN_VOLCANOES.find((v) => v.id === selectedVolcanoId) || INDIAN_OCEAN_VOLCANOES[0],
    [selectedVolcanoId]
  );

  const clientPlumeFallback = useMemo(
    () => extractArgoAbyssalPlume(activeArgoProfile || primaryArgo?.rawProfile || primaryArgo, targetVolcanoMeta),
    [activeArgoProfile, primaryArgo, targetVolcanoMeta]
  );

  const volcanoResult = useMemo(() => {
    if (!simulationMode && volcanoServerData && volcanoServerData.volcano?.id === selectedVolcanoId) {
      return volcanoServerData;
    }
    const seismicObj = volcanoServerData?.seismicity
      ? {
          live: volcanoServerData.seismicity.live,
          status: volcanoServerData.seismicity.status,
          n30d: volcanoServerData.seismicity.count150KmShallow,
          n7d: volcanoServerData.seismicity.count7dShallow,
          maxMagnitude: volcanoServerData.seismicity.maxMagnitude150,
        }
      : null;

    const computed = computeVolcanoModel({
      volcanoId: selectedVolcanoId,
      observerLat: primaryArgo?.lat ?? argoSeed.lat,
      observerLon: primaryArgo?.lon ?? argoSeed.lon,
      simulationMode,
      liveSeismic: seismicObj,
      livePlume: volcanoServerData?.argo_plume || clientPlumeFallback,
      liveAlert: volcanoServerData?.externalAlert,
      ...simInputs,
    });

    return {
      ...computed,
      argo_plume: volcanoServerData?.argo_plume || clientPlumeFallback,
      externalAlert: volcanoServerData?.externalAlert || { status: 'Quiet / Baseline', weight: 0 },
      abyssalPlume: {
        deltaThetaC: simulationMode ? simInputs.simPlumeDeltaTheta : (volcanoServerData?.argo_plume?.deltaThetaC ?? clientPlumeFallback.deltaThetaC),
        status: simulationMode
          ? `Simulated Δθ +${simInputs.simPlumeDeltaTheta.toFixed(2)}°C`
          : (volcanoServerData?.argo_plume?.thermalPlumeStatus || clientPlumeFallback.status),
        inRange: volcanoServerData?.argo_plume?.inRange ?? clientPlumeFallback.inRange,
        distanceKm: volcanoServerData?.argo_plume?.distanceKm ?? clientPlumeFallback.distanceKm,
      },
      seismicity: volcanoServerData?.seismicity,
    };
  }, [
    simulationMode,
    volcanoServerData,
    selectedVolcanoId,
    primaryArgo,
    argoSeed,
    simInputs,
    clientPlumeFallback,
  ]);

  const handleVolcanoSelect = (newId) => {
    setSelectedVolcanoId(newId);
    const cat = INDIAN_OCEAN_VOLCANOES.find((v) => v.id === newId);
    if (cat) {
      setSimInputs((prev) => ({
        ...prev,
        ventDepthM: cat.ventDepthM,
        oceanDepthM: cat.oceanDepthM,
      }));
    }
  };

  const updateCycloneField = (field) => (val) => {
    setCycloneUserEdited(true);
    setCycloneInputs((prev) => {
      const next = { ...prev, [field]: val };
      if (field === 'sst' || field === 'd26') {
        const s = field === 'sst' ? val : prev.sst;
        const d = field === 'd26' ? val : prev.d26;
        next.tchp = s < 26 ? 0 : Number(((1022 * 3990 * 0.52 * (s - 26) * d) / 1e7).toFixed(2));
      }
      return next;
    });
  };

  const isCycloneAlert = Boolean(activeCycloneState.hasActiveCyclone);
  const prov = cycloneServerData?.provenance || {};

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '8px 10px', color: '#e2e8f0', fontSize: '0.74rem' }}>
      {/* Sub-navigation switcher */}
      <div style={{ display: 'flex', gap: 6 }}>
        <button
          type="button"
          onClick={() => setActiveTab('cyclone')}
          style={{
            flex: 1,
            padding: '7px 10px',
            borderRadius: 7,
            cursor: 'pointer',
            fontWeight: 700,
            fontSize: '0.74rem',
            background: activeTab === 'cyclone' ? 'linear-gradient(135deg, rgba(0, 229, 255, 0.25), rgba(59, 130, 246, 0.2))' : 'rgba(15, 23, 42, 0.65)',
            border: activeTab === 'cyclone' ? '1px solid #00e5ff' : '1px solid rgba(148, 163, 184, 0.2)',
            color: activeTab === 'cyclone' ? '#00e5ff' : '#94a3b8',
          }}
        >
          🌀 Cyclone Predictor
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('volcano')}
          style={{
            flex: 1,
            padding: '7px 10px',
            borderRadius: 7,
            cursor: 'pointer',
            fontWeight: 700,
            fontSize: '0.74rem',
            background: activeTab === 'volcano' ? 'linear-gradient(135deg, rgba(249, 115, 22, 0.25), rgba(239, 68, 68, 0.2))' : 'rgba(15, 23, 42, 0.65)',
            border: activeTab === 'volcano' ? '1px solid #f97316' : '1px solid rgba(148, 163, 184, 0.2)',
            color: activeTab === 'volcano' ? '#fb923c' : '#94a3b8',
          }}
        >
          🌋 Volcano &amp; Tsunami
        </button>
      </div>

      {/* ======================== CYCLONE PREDICTOR (MODULE 1) ======================== */}
      {activeTab === 'cyclone' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Source bar */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '5px 8px', background: 'rgba(15, 23, 42, 0.65)', borderRadius: 6, border: '1px solid rgba(56, 189, 248, 0.2)' }}>
            <span style={{ fontSize: '0.64rem', color: '#94a3b8' }}>
              📡 <strong style={{ color: '#e2e8f0' }}>
                {primaryArgo ? `Argo #${primaryArgo.floatId || primaryArgo.id}` : 'Indian Ocean Basin'}
              </strong>{' '}
              ({Number(cycloneInputs.lat).toFixed(2)}°N, {Number(cycloneInputs.lon).toFixed(2)}°E)
              {cycloneUserEdited && <span style={{ color: '#fbbf24', marginLeft: 5 }}>[Manual What-If]</span>}
            </span>
            <button
              type="button"
              onClick={syncLiveCycloneFromBackend}
              disabled={cycloneLoading}
              style={{
                background: 'rgba(0, 229, 255, 0.14)',
                border: '1px solid rgba(0, 229, 255, 0.4)',
                color: '#38bdf8',
                borderRadius: 5,
                padding: '2px 8px',
                fontSize: '0.62rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {cycloneLoading ? 'Syncing…' : '↻ Sync Live Feeds'}
            </button>
          </div>

          {/* 1. ACTIVE SYSTEM STATUS BANNER (Separate from Thermodynamic Potential!) */}
          <div
            style={{
              padding: '9px 11px',
              borderRadius: 9,
              background: isCycloneAlert
                ? 'linear-gradient(135deg, rgba(239, 68, 68, 0.22), rgba(249, 115, 22, 0.14))'
                : 'rgba(15, 23, 42, 0.78)',
              border: `1px solid ${isCycloneAlert ? '#ef4444' : 'rgba(100, 116, 139, 0.45)'}`,
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '0.58rem', fontWeight: 700, letterSpacing: '0.06em', color: isCycloneAlert ? '#fca5a5' : '#94a3b8' }}>
                ACTIVE SYSTEM STATUS (GDACS ≤ 500 KM &amp; SURFACE VORTEX CHECK)
              </span>
              <span
                style={{
                  fontSize: '0.56rem',
                  fontWeight: 700,
                  padding: '1px 6px',
                  borderRadius: 4,
                  background: isCycloneAlert ? 'rgba(239, 68, 68, 0.3)' : 'rgba(56, 189, 248, 0.14)',
                  color: isCycloneAlert ? '#fecaca' : '#7dd3fc',
                }}
              >
                {isCycloneAlert ? 'ACTIVE WARNING' : 'INFORMATIONAL'}
              </span>
            </div>
            <div style={{ fontSize: '0.82rem', fontWeight: 700, color: isCycloneAlert ? '#fca5a5' : '#cbd5e1' }}>
              {activeCycloneState.bannerText}
            </div>
            <div style={{ fontSize: '0.6rem', color: '#94a3b8' }}>
              Live Surface Check: P_msl = {activeCycloneState.localVortexCheck?.pMslHpa ?? cycloneInputs.envPressureHpa} hPa · Wind₁₀ₘ ={' '}
              {activeCycloneState.localVortexCheck?.wind10mKt != null ? `${activeCycloneState.localVortexCheck.wind10mKt} kt` : '—'}
              {activeCycloneState.nearestBasinCyclone && !isCycloneAlert && (
                <> · Nearest basin system: {activeCycloneState.nearestBasinCyclone.name} ({activeCycloneState.nearestBasinCyclone.distanceKm} km away — outside 500 km watch)</>
              )}
            </div>
          </div>

          {/* 2. ENVIRONMENTAL POTENTIAL (Thermodynamic Ceiling Card) */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 9,
              background: 'rgba(2, 12, 28, 0.85)',
              border: '1px solid rgba(0, 229, 255, 0.35)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <div>
              <div style={{ fontSize: '0.58rem', color: '#7dd3fc', letterSpacing: '0.05em', fontWeight: 700 }}>
                {cycloneResult.mpiLabel.toUpperCase()}
              </div>
              <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#e2e8f0', marginTop: 2 }}>
                Ceiling: {cycloneResult.category}
              </div>
              <div style={{ fontSize: '0.59rem', color: '#94a3b8', marginTop: 2 }}>
                Gradient V_grad: {cycloneResult.mpiGradMs} m/s · 10 m Reduced: {cycloneResult.mpiMs} m/s (factor 0.8)
              </div>
            </div>
            <div style={{ textAlign: 'right', flexShrink: 0 }}>
              <div style={{ fontSize: '1.15rem', fontWeight: 800, fontFamily: 'Space Mono, monospace', color: '#38bdf8' }}>
                {cycloneResult.mpiKt} kt
              </div>
              <div style={{ fontSize: '0.62rem', color: '#94a3b8' }}>
                {cycloneResult.mpiKmh} km/h · Pₘᵢₙ {cycloneResult.minCentralPressureHpa} hPa
              </div>
            </div>
          </div>

          {/* Metrics Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
            <MetricBox
              label="TCHP FUEL"
              value={`${cycloneResult.tchp} kJ/cm²`}
              sub={cycloneResult.fuelLabel}
              color={cycloneResult.tchp >= 80 ? '#f97316' : cycloneResult.tchp >= 50 ? '#facc15' : '#38bdf8'}
            />
            <MetricBox
              label="D₂₆ ISOTHERM"
              value={`${cycloneResult.d26} m`}
              sub={`D₂₀: ${cycloneResult.d20} m`}
              color="#00e5ff"
            />
            <MetricBox
              label="GENESIS (GPI)"
              value={`${cycloneResult.gpi} (${cycloneResult.gpiTier})`}
              badge={prov.vorticity850?.includes('Planetary-Only') ? 'Planetary-Only' : null}
              sub={cycloneResult.gpiReason}
              color={cycloneResult.equatorialCapped ? '#94a3b8' : cycloneResult.gpi >= 10 ? '#f97316' : '#4ade80'}
            />
            <MetricBox
              label="RAPID INTENSIF."
              value={cycloneResult.riDisplay}
              sub={
                isCycloneAlert
                  ? cycloneResult.riShearCapped
                    ? 'Hard-capped ≤15% (Shear > 12.5 m/s)'
                    : 'SHIPS-RII shear-penalized P(RI)'
                  : `RI Environment Score: ${cycloneResult.riEnvironmentScorePct}%`
              }
              color={isCycloneAlert ? '#f97316' : '#94a3b8'}
            />
            <MetricBox
              label="TRUE CARNOT EFF."
              value={`${cycloneResult.carnotEfficiencyPct}%`}
              sub="(T_s − T₀) / T_s (True Carnot)"
              color="#c084fc"
            />
            <MetricBox
              label="COLD WAKE / BLT"
              value={cycloneResult.coldWakeRisk}
              sub={`BLT: ${cycloneResult.blt} m · ΔS₅₀: ${cycloneResult.deltaS50 >= 0 ? '+' : ''}${cycloneResult.deltaS50} PSU`}
              color={cycloneResult.coldWakeRisk === 'Low' ? '#4ade80' : cycloneResult.coldWakeRisk === 'High' ? '#ef4444' : '#facc15'}
            />
          </div>

          {/* Provenance Strip */}
          {cycloneServerData?.provenance && (
            <div style={{ padding: '6px 8px', borderRadius: 6, background: 'rgba(15, 23, 42, 0.55)', border: '1px solid rgba(56, 189, 248, 0.14)', fontSize: '0.58rem', color: '#94a3b8', lineHeight: 1.45 }}>
              <strong>Input Sources:</strong> SST: <span style={{ color: '#cbd5e1' }}>{prov.sst}</span> · T₂ₘ/RH₂ₘ:{' '}
              <span style={{ color: '#cbd5e1' }}>{prov.airTemp2m}</span> · RH₆₀₀:{' '}
              <span style={{ color: '#cbd5e1' }}>{prov.rh600}</span> · T₀:{' '}
              <span style={{ color: '#cbd5e1' }}>{prov.outflowTemp}</span> · η:{' '}
              <span style={{ color: '#cbd5e1' }}>{prov.vorticity850}</span>
            </div>
          )}

          {/* Interactive Thermodynamic Sliders */}
          <div style={{ fontSize: '0.64rem', fontWeight: 700, color: '#7dd3fc', letterSpacing: '0.05em' }}>
            🧮 ENVIRONMENTAL POTENTIAL CALCULATOR (WHAT-IF CEILING)
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <CalcInputRow label="Sea Surface Temp (SST)" unit="°C" value={cycloneInputs.sst} min={22} max={33} step={0.1} onChange={updateCycloneField('sst')} />
            <CalcInputRow label="26°C Isotherm (D₂₆)" unit="m" value={cycloneInputs.d26} min={0} max={200} step={1} onChange={updateCycloneField('d26')} />
            <CalcInputRow label="2m Air Temp (T₂ₘ)" unit="°C" value={cycloneInputs.airTemp2mC} min={18} max={32} step={0.1} onChange={updateCycloneField('airTemp2mC')} />
            <CalcInputRow label="2m Rel. Humidity (RH₂ₘ)" unit="%" value={cycloneInputs.rh2mPct} min={45} max={100} step={1} onChange={updateCycloneField('rh2mPct')} />
            <CalcInputRow label="600 hPa Humidity" unit="%" value={cycloneInputs.rh600} min={20} max={95} step={1} onChange={updateCycloneField('rh600')} />
            <CalcInputRow label="Vector Shear (200–850)" unit="m/s" value={cycloneInputs.windShear} min={0} max={30} step={0.5} onChange={updateCycloneField('windShear')} />
            <CalcInputRow label="Outflow Temp (T₀)" unit="°C" value={cycloneInputs.outflowTempC} min={-90} max={-45} step={0.5} onChange={updateCycloneField('outflowTempC')} />
            <CalcInputRow label="Sea Level Pressure" unit="hPa" value={cycloneInputs.envPressureHpa} min={985} max={1025} step={1} onChange={updateCycloneField('envPressureHpa')} />
            <CalcInputRow label="Barrier Layer (BLT)" unit="m" value={cycloneInputs.blt} min={0} max={50} step={1} onChange={updateCycloneField('blt')} />
            <CalcInputRow label="Latitude (φ)" unit="°" value={cycloneInputs.lat} min={-30} max={30} step={0.1} onChange={updateCycloneField('lat')} />
          </div>

          <div style={{ fontSize: '0.57rem', color: '#64748b', lineHeight: 1.4, padding: '6px 8px', background: 'rgba(2, 6, 23, 0.6)', borderRadius: 6 }}>
            <strong>Equations:</strong> c_p = 3990 J/(kg·K) (Leipper &amp; Volgenau 1972) · Bolton (1980) q(e,P), c_pd = 1005.7, L_v = 2.501e6, V₁₀ₘ = 0.8·V_grad (Emanuel 1995) · GPI = |10⁵η|^(3/2)·(RH₆₀₀/50)³·(V₁₀ₘ/70)³·(1+0.1V_s)⁻² (Emanuel &amp; Nolan 2004).
          </div>
        </div>
      )}

      {/* ======================== VOLCANO & TSUNAMI (MODULE 2) ======================== */}
      {activeTab === 'volcano' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Mode Bar & Volcano Selector */}
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <select
              value={selectedVolcanoId}
              onChange={(e) => handleVolcanoSelect(e.target.value)}
              style={{
                flex: 1,
                background: 'rgba(15, 23, 42, 0.9)',
                color: '#f8fafc',
                border: '1px solid rgba(249, 115, 22, 0.4)',
                borderRadius: 6,
                padding: '6px 8px',
                fontSize: '0.72rem',
                fontWeight: 600,
              }}
            >
              {INDIAN_OCEAN_VOLCANOES.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} — {v.ventType} ({v.ventDepthM === 0 ? 'Subaerial · 0 m depth' : `${v.ventDepthM} m`})
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={syncLiveVolcanoFromBackend}
              disabled={volcanoLoading}
              style={{
                background: 'rgba(249, 115, 22, 0.16)',
                border: '1px solid rgba(249, 115, 22, 0.45)',
                color: '#fdba74',
                borderRadius: 6,
                padding: '6px 9px',
                fontSize: '0.64rem',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {volcanoLoading ? 'Syncing…' : '↻ Sync USGS'}
            </button>
          </div>

          {/* LIVE MONITORING vs SIMULATION MODE TOGGLE */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '7px 10px',
              borderRadius: 8,
              background: simulationMode ? 'rgba(245, 158, 11, 0.14)' : 'rgba(16, 185, 129, 0.12)',
              border: `1px solid ${simulationMode ? '#f59e0b' : 'rgba(52, 211, 153, 0.4)'}`,
            }}
          >
            <div>
              <div style={{ fontSize: '0.68rem', fontWeight: 800, color: simulationMode ? '#fbbf24' : '#4ade80' }}>
                {simulationMode ? '🧪 WHAT-IF SIMULATION MODE' : '● LIVE MONITORING MODE'}
              </div>
              <div style={{ fontSize: '0.57rem', color: '#cbd5e1' }}>
                {simulationMode
                  ? 'Manual sliders active — Mogi deformation & simulated scenarios enabled.'
                  : 'Verified live sensors only (unmonitored GNSS/InSAR/SO₂ = null, weight 0).'}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSimulationMode((m) => !m)}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                border: `1px solid ${simulationMode ? '#38bdf8' : '#f59e0b'}`,
                background: simulationMode ? 'rgba(56, 189, 248, 0.2)' : 'rgba(245, 158, 11, 0.22)',
                color: simulationMode ? '#7dd3fc' : '#fde68a',
                fontWeight: 700,
                fontSize: '0.63rem',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {simulationMode ? 'Exit Simulation → Live' : 'Enter Simulation Mode'}
            </button>
          </div>

          {/* Primary Risk Header Card */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 9,
              background:
                volcanoResult.status?.includes('WARNING')
                  ? 'rgba(239, 68, 68, 0.2)'
                  : volcanoResult.status?.includes('WATCH')
                    ? 'rgba(245, 158, 11, 0.16)'
                    : 'rgba(16, 185, 129, 0.12)',
              border: `1px solid ${
                volcanoResult.status?.includes('WARNING')
                  ? '#ef4444'
                  : volcanoResult.status?.includes('WATCH')
                    ? '#f59e0b'
                    : '#22c55e'
              }`,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <div>
              <div style={{ fontSize: '0.59rem', color: '#cbd5e1', letterSpacing: '0.04em' }}>
                {volcanoResult.volcano?.name} ({volcanoResult.volcano?.ventType})
              </div>
              <div style={{ fontSize: '0.92rem', fontWeight: 800, color: '#fff', marginTop: 1 }}>
                {volcanoResult.status}
              </div>
              <div style={{ fontSize: '0.58rem', color: '#94a3b8' }}>
                Active Live Sensors: {volcanoResult.activeSensorCount ?? '—'} · Distance: {volcanoResult.observerDistanceKm ?? volcanoResult.volcano?.distanceKm ?? '—'} km
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.95rem', fontWeight: 800, fontFamily: 'Space Mono, monospace', color: '#fff' }}>
                {volcanoResult.riskDisplay}
              </div>
              <div style={{ fontSize: '0.62rem', color: '#cbd5e1' }}>{volcanoResult.estVei}</div>
            </div>
          </div>

          {/* Physics Metrics Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
            <MetricBox
              label="SEISMIC ENERGY"
              value={volcanoResult.seismic?.energyDisplay || '—'}
              sub={
                volcanoResult.seismic?.status === 'Seismic Feed Offline'
                  ? 'USGS ComCat Offline (Not 0)'
                  : `N₃₀d: ${volcanoResult.seismic?.n30d ?? '—'} · M_eq: ${volcanoResult.seismic?.equivMag ?? '—'} · R_swarm: ${volcanoResult.seismic?.swarmAcceleration ?? '—'}`
              }
              color={volcanoResult.seismic?.n30d > 0 ? '#facc15' : '#4ade80'}
            />
            <MetricBox
              label="HYDROSTATIC BOIL"
              value={`${volcanoResult.hydrostatic?.pressureMpa ?? '—'} MPa`}
              sub={volcanoResult.hydrostatic?.zone || '—'}
              color={volcanoResult.hydrostatic?.explosivitySuppressed ? '#38bdf8' : '#fb7185'}
            />
            <MetricBox
              label="ARGO DEEP PLUME"
              value={
                volcanoResult.abyssalPlume?.deltaThetaC != null
                  ? `${volcanoResult.abyssalPlume.deltaThetaC >= 0 ? '+' : ''}${volcanoResult.abyssalPlume.deltaThetaC}°C`
                  : 'Excluded (W=0)'
              }
              badge={volcanoResult.abyssalPlume?.inRange ? 'In ≤100km' : 'Out of Range'}
              sub={volcanoResult.abyssalPlume?.status}
              color={volcanoResult.abyssalPlume?.hydrothermalAnomalyFlag ? '#f97316' : '#94a3b8'}
            />
            <MetricBox
              label="MOGI DEFORMATION"
              value={
                volcanoResult.mogi?.active
                  ? `${(volcanoResult.mogi.deltaVolumeM3 / 1e6).toFixed(2)}M m³`
                  : 'Unmonitored'
              }
              sub={
                volcanoResult.mogi?.active
                  ? `ΔP: ${volcanoResult.mogi.overpressureMPa} MPa · Tilt: ${volcanoResult.mogi.predictedMaxTiltUrad} µrad (μ=10GPa, a=1km)`
                  : 'Null in Live Mode (Weight = 0)'
              }
              color={volcanoResult.mogi?.active ? '#fb923c' : '#64748b'}
            />
            <MetricBox
              label="TSUNAMI POTENTIAL"
              value={volcanoResult.tsunami?.potential || 'Negligible'}
              sub={`c = ${volcanoResult.tsunami?.celerityKmh ?? '—'} km/h (${volcanoResult.tsunami?.etaLabel})`}
              color={volcanoResult.tsunami?.triggerMet ? '#ef4444' : '#4ade80'}
            />
            <MetricBox
              label="WAVE ARRIVAL ETA"
              badge={!volcanoResult.tsunami?.triggerMet ? 'Hypothetical Travel Time' : 'Active Warning'}
              value={`${volcanoResult.tsunami?.etaMinutes ?? '—'} min`}
              sub={`Avg Depth H=${simInputs.oceanDepthM} m · ${volcanoResult.tsunami?.etaLabel || 'First-Order Constant-Depth Estimate'}`}
              color="#7dd3fc"
            />
          </div>

          {volcanoResult.tsunami?.midOceanRidgeNote && (
            <div style={{ padding: '6px 8px', borderRadius: 6, background: 'rgba(15, 23, 42, 0.55)', border: '1px solid rgba(56, 189, 248, 0.16)', fontSize: '0.6rem', color: '#94a3b8' }}>
              ℹ️ {volcanoResult.tsunami.midOceanRidgeNote}
            </div>
          )}

          {/* External & USGS provenance */}
          <div style={{ padding: '6px 8px', borderRadius: 6, background: 'rgba(15, 23, 42, 0.6)', fontSize: '0.6rem', color: '#cbd5e1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
            <span>
              USGS 30d Shallow (&lt;150 km):{' '}
              <strong>{volcanoResult.seismicity?.live ? `${volcanoResult.seismicity.count150KmShallow} events (400km: ${volcanoResult.seismicity.count400KmRegional})` : (volcanoResult.seismicity?.status || 'Offline')}</strong>{' '}
              · GVP: <strong>{volcanoResult.externalAlert?.status || 'Quiet / Baseline'}</strong>
            </span>
          </div>

          {/* Sliders (Strictly Gated behind Simulation Mode) */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '0.64rem', fontWeight: 700, color: '#fdba74', letterSpacing: '0.05em' }}>
              🌋 WHAT-IF MOGI &amp; SWARM SIMULATOR {!simulationMode && '(Read-Only in Live Mode)'}
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <CalcInputRow disabled={!simulationMode} label="Shallow Quakes (30d)" unit="eq" value={simInputs.simQuakes30d} min={0} max={500} step={1} onChange={(v) => setSimInputs((p) => ({ ...p, simQuakes30d: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Max Magnitude (Mw)" unit="Mw" value={simInputs.simMaxMagnitude} min={1.0} max={8.5} step={0.1} onChange={(v) => setSimInputs((p) => ({ ...p, simMaxMagnitude: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Ground Uplift (Δh)" unit="cm" value={simInputs.upliftCm} min={0} max={80} step={0.5} onChange={(v) => setSimInputs((p) => ({ ...p, upliftCm: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Chamber Depth (d)" unit="km" value={simInputs.chamberDepthKm} min={1} max={15} step={0.5} onChange={(v) => setSimInputs((p) => ({ ...p, chamberDepthKm: v }))} />
            <CalcInputRow disabled={!simulationMode} label="SO₂ Gas Flux" unit="t/d" value={simInputs.so2FluxTonnesDay} min={0} max={10000} step={50} onChange={(v) => setSimInputs((p) => ({ ...p, so2FluxTonnesDay: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Sim Plume Δθ" unit="°C" value={simInputs.simPlumeDeltaTheta} min={0} max={2.0} step={0.02} onChange={(v) => setSimInputs((p) => ({ ...p, simPlumeDeltaTheta: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Vent Depth (z)" unit="m" value={simInputs.ventDepthM} min={0} max={4500} step={25} onChange={(v) => setSimInputs((p) => ({ ...p, ventDepthM: v }))} />
            <CalcInputRow disabled={!simulationMode} label="Basin Ocean Depth (H)" unit="m" value={simInputs.oceanDepthM} min={50} max={5500} step={50} onChange={(v) => setSimInputs((p) => ({ ...p, oceanDepthM: v }))} />
          </div>

          <div style={{ fontSize: '0.57rem', color: '#64748b', lineHeight: 1.4, padding: '6px 8px', background: 'rgba(2, 6, 23, 0.6)', borderRadius: 6 }}>
            <strong>Physics:</strong> P_hydro = 0.1013 + ρgz/10⁶ (Critical 29.8 MPa @ ~2,950 m) · Mogi ΔV = πΔhd²/(1−ν), ΔP = μΔV/(πa³) (assumed a=1000 m, μ=10 GPa) · E = Σ 10^(4.8+1.5M) (0 J when N=0).
          </div>
        </div>
      )}
    </div>
  );
}

export default HazardPredictorsPanel;
