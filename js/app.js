import { GateVisionEngine } from './vision.js';
import { AcousticWhoopSensor } from './audio_sensor.js';
import { TelemetryChart } from './chart.js';
import { playTone, playLapBeep, playRaceFinishTone, speakText } from './audio.js';
import { RemoteLink } from './remote.js';

window.__WHOOPTIMER_READY = true;
const diagBanner = document.getElementById('diagErrorBanner');
if (diagBanner) diagBanner.classList.add('hidden');

const video = document.getElementById('cameraVideo');
const overlay = document.getElementById('overlayCanvas');
const engine = new GateVisionEngine(video, overlay);
const mic = new AcousticWhoopSensor();
const chart = new TelemetryChart(document.getElementById('telemetryChart'), 90);
const remote = new RemoteLink();

const state = {
  role: 'gate', // 'gate' | 'console'
  sensorMode: 'fusion', // 'fusion' | 'vision' | 'audio'
  mode: 'flyby', // 'flyby' | 'countdown'
  targetLaps: 0,
  minLapSec: 3.0,
  voiceEnabled: true,

  status: 'idle',
  raceStartPerfMs: 0,
  lastPassPerfMs: 0,
  laps: [],
  bestLapMs: Infinity,
  editingLap: null,

  // Telemetry & Remote Preview
  lastTelemetryRxMs: 0,
  pendingTriggerFlag: false,
  autoSnapEnabled: false,
  lastGateArmed: false,
  lastGateCooldown: false,
  lastAudioWin: false,
  suppressConfigBroadcast: false
};

// PWA Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then((r) => r.update()).catch(() => {});
  });
}

// Clear cache button
document.getElementById('hardReloadBtn').addEventListener('click', async () => {
  if ('serviceWorker' in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    for (const r of regs) await r.unregister();
  }
  if ('caches' in window) {
    const keys = await caches.keys();
    for (const k of keys) await caches.delete(k);
  }
  window.location.reload(true);
});

// Wake Lock
let wakeLock = null;
async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      const b = document.getElementById('wakeLockBadge');
      if (b) {
        b.textContent = 'EKRAN: AKTYWNY';
        b.className = 'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-bold text-[10px]';
      }
    } catch (e) {}
  }
}
document.addEventListener('click', () => { if (!wakeLock) requestWakeLock(); }, { once: true });

function formatMs(ms) {
  const c = Math.max(0, ms);
  const totalSec = c / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  const hundredths = Math.floor((c % 1000) / 10);
  return mins > 0
    ? `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`
    : `${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')} s`;
}

function updateStatusHeader(label, colorClass, dotClass) {
  const el = document.getElementById('statusText');
  const dot = document.getElementById('statusDot');
  el.textContent = label;
  el.className = `text-[11px] font-bold block mt-0.5 ${colorClass}`;
  dot.className = `w-3 h-3 rounded-full ${dotClass}`;
}

function updateTelemetryHUD(fps, motion, motionThresh, audio, audioThresh, sensorMode) {
  document.getElementById('chartFpsPill').textContent =
    sensorMode === 'audio' ? '100 Hz AUDIO' : `${fps} FPS`;
  document.getElementById('chartMotionPill').textContent =
    `Ruch: ${motion.toFixed(1)}% / ${motionThresh.toFixed(1)}%`;
  document.getElementById('chartAudioPill').textContent =
    `Audio: ${audio.toFixed(0)} / ${audioThresh}`;
}

function getCurrentGateConfig() {
  return {
    sensorMode: state.sensorMode,
    targetFps: engine.targetFps,
    targetRes: engine.targetRes,
    useWebCodecs: engine.useWebCodecs,
    triggerAreaPercent: engine.triggerAreaPercent,
    audioThresh: mic.threshold,
    minFreqHz: mic.minFreqHz,
    maxFreqHz: mic.maxFreqHz,
    windowDurationMs: mic.windowDurationMs,
    transientRejectEnabled: mic.transientRejectEnabled,
    motorProfile: mic.motorProfile,
    pixelDiffThreshold: engine.pixelDiffThreshold,
    minLapSec: state.minLapSec,
    roi: { ...engine.roi },
    voiceEnabled: state.voiceEnabled,
    autoAdaptBg: engine.autoAdaptBg,
    bufferEnabled: engine.bufferEnabled
  };
}

function broadcastConfigToConsole() {
  if (state.role !== 'gate' || !remote.connected) return;
  remote.send({
    type: 'GATE_CONFIG_SYNC',
    config: getCurrentGateConfig()
  });
}

function sendConfigPatchToGate(patch) {
  if (state.role !== 'console' || !remote.connected) return;
  remote.send({
    type: 'CMD_UPDATE_CONFIG',
    patch
  });
}

function syncSettingsControlsFromConfig(cfg) {
  if (!cfg) return;
  state.suppressConfigBroadcast = true;

  if (cfg.sensorMode) {
    state.sensorMode = cfg.sensorMode;
    document.querySelectorAll('.sensor-btn').forEach((b) => {
      b.className = b.getAttribute('data-sensor') === cfg.sensorMode
        ? 'sensor-btn py-2 rounded-xl text-[11px] font-black uppercase bg-sky-500 text-slate-950 transition'
        : 'sensor-btn py-2 rounded-xl text-[11px] font-bold uppercase text-slate-400 hover:text-white transition';
    });
  }

  if (typeof cfg.targetFps === 'number') {
    engine.targetFps = cfg.targetFps;
    document.querySelectorAll('.fps-btn').forEach((b) => {
      b.className = Number(b.getAttribute('data-fps')) === cfg.targetFps
        ? 'fps-btn py-2.5 rounded-xl text-xs font-black bg-orange-500 text-slate-950'
        : 'fps-btn py-2.5 rounded-xl text-xs font-bold text-slate-400 hover:text-white';
    });
  }

  if (cfg.targetRes) {
    engine.targetRes = cfg.targetRes;
    document.getElementById('resSelect').value = cfg.targetRes;
  }

  if (typeof cfg.useWebCodecs === 'boolean') {
    engine.useWebCodecs = cfg.useWebCodecs;
    document.getElementById('webCodecsToggle').checked = cfg.useWebCodecs;
  }

  if (typeof cfg.triggerAreaPercent === 'number') {
    engine.triggerAreaPercent = cfg.triggerAreaPercent;
    document.getElementById('threshAreaSlider').value = cfg.triggerAreaPercent;
    document.getElementById('threshAreaVal').textContent = `${cfg.triggerAreaPercent.toFixed(1)}%`;
    document.getElementById('threshHudLabel').textContent = `${cfg.triggerAreaPercent.toFixed(1)}%`;
  }

  if (typeof cfg.audioThresh === 'number') {
    mic.threshold = cfg.audioThresh;
    document.getElementById('audioThreshSlider').value = cfg.audioThresh;
    document.getElementById('audioThreshVal').textContent = `${cfg.audioThresh}`;
  }

  if (typeof cfg.pixelDiffThreshold === 'number') {
    engine.pixelDiffThreshold = cfg.pixelDiffThreshold;
    document.getElementById('pixelDiffSlider').value = cfg.pixelDiffThreshold;
    document.getElementById('pixelDiffVal').textContent = `${cfg.pixelDiffThreshold}`;
  }

  if (typeof cfg.minLapSec === 'number') {
    state.minLapSec = cfg.minLapSec;
    document.getElementById('minLapSlider').value = cfg.minLapSec;
    document.getElementById('minLapVal').textContent = `${cfg.minLapSec.toFixed(1)} s`;
  }

  if (cfg.roi) {
    engine.roi = { ...engine.roi, ...cfg.roi };
    document.getElementById('roiXSlider').value = engine.roi.x;
    document.getElementById('roiXVal').textContent = `${engine.roi.x}%`;
    document.getElementById('roiYSlider').value = engine.roi.y;
    document.getElementById('roiYVal').textContent = `${engine.roi.y}%`;
    document.getElementById('roiWSlider').value = engine.roi.w;
    document.getElementById('roiWVal').textContent = `${engine.roi.w}%`;
    document.getElementById('roiHSlider').value = engine.roi.h;
    document.getElementById('roiHVal').textContent = `${engine.roi.h}%`;
  }

  if (typeof cfg.voiceEnabled === 'boolean') {
    state.voiceEnabled = cfg.voiceEnabled;
    document.getElementById('voiceToggle').checked = cfg.voiceEnabled;
  }

  if (typeof cfg.autoAdaptBg === 'boolean') {
    engine.autoAdaptBg = cfg.autoAdaptBg;
    document.getElementById('autoAdaptToggle').checked = cfg.autoAdaptBg;
  }

  if (typeof cfg.bufferEnabled === 'boolean') {
    engine.bufferEnabled = cfg.bufferEnabled;
    document.getElementById('bufferToggle').checked = cfg.bufferEnabled;
  }

  if (typeof cfg.minFreqHz === 'number' && typeof cfg.maxFreqHz === 'number') {
    mic.setFrequencyBand(cfg.minFreqHz, cfg.maxFreqHz);
    const fMinEl = document.getElementById('audioMinFreqSlider');
    const fMaxEl = document.getElementById('audioMaxFreqSlider');
    const fLbl = document.getElementById('audioBandLabel');
    if (fMinEl) fMinEl.value = cfg.minFreqHz;
    if (fMaxEl) fMaxEl.value = cfg.maxFreqHz;
    if (fLbl) fLbl.textContent = `${(cfg.minFreqHz / 1000).toFixed(1)}–${(cfg.maxFreqHz / 1000).toFixed(1)} kHz`;
    const bandTag = document.getElementById('audioBandTag');
    if (bandTag) bandTag.textContent = `CISZA (${(cfg.minFreqHz / 1000).toFixed(1)}-${(cfg.maxFreqHz / 1000).toFixed(1)} kHz)`;
  }

  if (typeof cfg.windowDurationMs === 'number') {
    mic.windowDurationMs = cfg.windowDurationMs;
    const wEl = document.getElementById('audioWindowSlider');
    const wVal = document.getElementById('audioWindowVal');
    if (wEl) wEl.value = cfg.windowDurationMs;
    if (wVal) wVal.textContent = `${cfg.windowDurationMs} ms`;
  }

  if (typeof cfg.transientRejectEnabled === 'boolean') {
    mic.transientRejectEnabled = cfg.transientRejectEnabled;
    const tEl = document.getElementById('transientRejectToggle');
    if (tEl) tEl.checked = cfg.transientRejectEnabled;
  }

  if (cfg.motorProfile) {
    mic.motorProfile = cfg.motorProfile;
    const pBadge = document.getElementById('motorProfileInfo');
    if (pBadge) {
      pBadge.textContent = `Profil drona: szczyt ${cfg.motorProfile.peakHz} Hz (${(cfg.motorProfile.minHz / 1000).toFixed(1)}–${(cfg.motorProfile.maxHz / 1000).toFixed(1)} kHz)`;
    }
  }

  state.suppressConfigBroadcast = false;
}

async function applyConfigPatchLocal(patch) {
  if (!patch) return;
  let cameraRestartNeeded = false;
  let sensorModeChanged = false;

  if (patch.sensorMode && patch.sensorMode !== state.sensorMode) {
    state.sensorMode = patch.sensorMode;
    sensorModeChanged = true;
  }
  if (typeof patch.targetFps === 'number' && patch.targetFps !== engine.targetFps) {
    engine.targetFps = patch.targetFps;
    cameraRestartNeeded = true;
  }
  if (patch.targetRes && patch.targetRes !== engine.targetRes) {
    engine.targetRes = patch.targetRes;
    cameraRestartNeeded = true;
  }
  if (typeof patch.useWebCodecs === 'boolean' && patch.useWebCodecs !== engine.useWebCodecs) {
    engine.useWebCodecs = patch.useWebCodecs;
    cameraRestartNeeded = true;
  }
  if (typeof patch.triggerAreaPercent === 'number') {
    engine.triggerAreaPercent = patch.triggerAreaPercent;
  }
  if (typeof patch.audioThresh === 'number') {
    mic.threshold = patch.audioThresh;
  }
  if (typeof patch.pixelDiffThreshold === 'number') {
    engine.pixelDiffThreshold = patch.pixelDiffThreshold;
  }
  if (typeof patch.minLapSec === 'number') {
    state.minLapSec = patch.minLapSec;
  }
  if (patch.roi) {
    engine.roi = { ...engine.roi, ...patch.roi };
  }
  if (typeof patch.voiceEnabled === 'boolean') {
    state.voiceEnabled = patch.voiceEnabled;
  }
  if (typeof patch.autoAdaptBg === 'boolean') {
    engine.autoAdaptBg = patch.autoAdaptBg;
  }
  if (typeof patch.bufferEnabled === 'boolean') {
    engine.bufferEnabled = patch.bufferEnabled;
    if (!engine.bufferEnabled) engine.ringBuffer = [];
  }
  if (typeof patch.minFreqHz === 'number' || typeof patch.maxFreqHz === 'number') {
    const nextMin = typeof patch.minFreqHz === 'number' ? patch.minFreqHz : mic.minFreqHz;
    const nextMax = typeof patch.maxFreqHz === 'number' ? patch.maxFreqHz : mic.maxFreqHz;
    mic.setFrequencyBand(nextMin, nextMax);
  }
  if (typeof patch.windowDurationMs === 'number') {
    mic.windowDurationMs = patch.windowDurationMs;
  }
  if (typeof patch.transientRejectEnabled === 'boolean') {
    mic.transientRejectEnabled = patch.transientRejectEnabled;
  }

  syncSettingsControlsFromConfig(getCurrentGateConfig());

  if (state.role === 'gate') {
    if (sensorModeChanged) {
      await applySensorsForCurrentMode();
    } else if (cameraRestartNeeded && state.sensorMode !== 'audio') {
      await applyCameraConfig();
    }
    broadcastConfigToConsole();
    if (cameraRestartNeeded || patch.roi) {
      sendGateSnapshot('cfg_update');
    }
  }
}

async function applySensorsForCurrentMode() {
  if (state.role === 'console') {
    engine.stopCamera();
    mic.stop();
    return;
  }

  const camWrap = document.getElementById('cameraPreviewWrap');
  const audioPanel = document.getElementById('audioMeterPanel');
  const calBtn = document.getElementById('calibrateBgBtn');

  if (state.sensorMode === 'audio') {
    engine.stopCamera();
    camWrap.classList.add('hidden');
    audioPanel.classList.remove('hidden');
    calBtn.textContent = 'Skalibruj szum tła (Opóźnienie 5 s)';
    const mRes = await mic.start();
    if (mRes.ok) {
      updateStatusHeader('Tryb Mikrofonu (100 Hz) — gotowy', 'text-sky-400', 'bg-sky-400');
    } else {
      updateStatusHeader(`Błąd mikrofonu: ${mRes.error}`, 'text-rose-400', 'bg-rose-500');
    }
    return;
  }

  camWrap.classList.remove('hidden');
  calBtn.textContent = state.sensorMode === 'fusion'
    ? 'Skalibruj bramkę i szum (Opóźnienie 5 s)'
    : 'Skalibruj pustą bramkę (Opóźnienie 5 s)';

  await applyCameraConfig();

  if (state.sensorMode === 'fusion') {
    audioPanel.classList.remove('hidden');
    const mRes = await mic.start();
    if (!mRes.ok) {
      updateStatusHeader(`Kamera OK, brak mikrofonu: ${mRes.error}`, 'text-amber-400', 'bg-amber-400');
    }
  } else {
    audioPanel.classList.add('hidden');
    mic.stop();
  }
}

async function applyCameraConfig() {
  if (state.role === 'console' || state.sensorMode === 'audio') return;
  updateStatusHeader('Uruchamianie kamery...', 'text-amber-400', 'bg-amber-400');
  const res = await engine.startCamera();
  if (res.ok) {
    const capText = res.maxCapFps ? ` (Max API: ${res.maxCapFps} FPS)` : '';
    const wcText = res.webCodecsActive ? ' [WebCodecs Y-Plane]' : ' [Canvas 96x54]';
    document.getElementById('camCapsInfo').textContent =
      `Strumień: ${res.settings.width}x${res.settings.height} @ ${res.settings.frameRate || '?'} FPS${capText}${wcText}`;
    updateStatusHeader('Gotowy — skalibruj pustą bramkę', 'text-slate-300', 'bg-sky-400');
  } else {
    document.getElementById('camCapsInfo').textContent = `Błąd: ${res.error}`;
    updateStatusHeader('Brak kamery — przełącz na Mikrofon lub Konsolę', 'text-rose-400', 'bg-rose-500');
  }
}

function broadcastStateToConsole(eventType = 'STATE_SYNC', extra = {}) {
  if (state.role !== 'gate' || !remote.connected) return;
  remote.send({
    type: eventType,
    status: state.status,
    mode: state.mode,
    sensorMode: state.sensorMode,
    targetLaps: state.targetLaps,
    laps: state.laps.map((l) => ({
      lapNum: l.lapNum,
      lapMs: l.lapMs,
      totalMs: l.totalMs,
      isBest: l.isBest,
      triggerSrc: l.triggerSrc || ''
    })),
    bestLapMs: state.bestLapMs < Infinity ? state.bestLapMs : null,
    fps: state.sensorMode === 'audio' ? 100 : engine.measuredFps,
    elapsedCurrentMs: state.status === 'running' ? Math.max(0, performance.now() - state.lastPassPerfMs) : 0,
    elapsedTotalMs: state.status === 'running' ? Math.max(0, performance.now() - state.raceStartPerfMs) : 0,
    ...extra
  });
}

function sendGateSnapshot(reason = 'auto') {
  if (state.role !== 'gate' || !remote.connected || state.sensorMode === 'audio') return;
  const jpeg = engine.capturePreviewJpeg(
    state.lastGateArmed,
    state.pendingTriggerFlag,
    state.lastGateCooldown,
    state.lastAudioWin
  );
  if (jpeg) {
    remote.send({
      type: 'GATE_SNAPSHOT',
      img: jpeg,
      reason,
      fps: engine.measuredFps,
      motion: Number(engine.lastMotionPercent.toFixed(1)),
      timeStr: new Date().toLocaleTimeString('pl-PL')
    });
  }
}

// 5 Hz Telemetry publisher & Local chart updater (every 200ms)
setInterval(() => {
  if (state.role === 'gate') {
    const fps = state.sensorMode === 'audio' ? 100 : engine.measuredFps;
    const motion = state.sensorMode === 'audio' ? 0 : engine.lastMotionPercent;
    const audio = state.sensorMode === 'vision' ? 0 : mic.currentLevel;
    const triggered = state.pendingTriggerFlag;
    state.pendingTriggerFlag = false;

    chart.push({
      motion,
      motionThresh: engine.triggerAreaPercent,
      audio,
      audioThresh: mic.threshold,
      triggered
    });
    updateTelemetryHUD(fps, motion, engine.triggerAreaPercent, audio, mic.threshold, state.sensorMode);

    if (remote.connected) {
      remote.send({
        type: 'TELEMETRY',
        fps,
        motion: Number(motion.toFixed(1)),
        motionThresh: engine.triggerAreaPercent,
        audio: Number(audio.toFixed(1)),
        audioThresh: mic.threshold,
        audioWindow: mic.isFusionWindowOpen(),
        sensorMode: state.sensorMode,
        status: state.status,
        triggered
      });
    }
  } else if (state.role === 'console' && remote.connected) {
    const hbEl = document.getElementById('consoleHeartbeat');
    if (state.lastTelemetryRxMs === 0) {
      hbEl.textContent = 'CZEKAM NA BRAMKĘ...';
      hbEl.className = 'px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-black text-[10px] uppercase';
    } else {
      const ageSec = (performance.now() - state.lastTelemetryRxMs) / 1000;
      if (ageSec < 2.5) {
        hbEl.textContent = `BRAMKA ONLINE (${ageSec.toFixed(1)}s)`;
        hbEl.className = 'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-black text-[10px] uppercase';
      } else {
        hbEl.textContent = `BRAK SYGNAŁU (${ageSec.toFixed(0)}s)`;
        hbEl.className = 'px-2 py-0.5 rounded bg-rose-500/25 border border-rose-500/50 text-rose-300 font-black text-[10px] uppercase';
      }
    }
  }
}, 200);

// Auto-snapshot timer on Gate (every 2 seconds when connected and enabled)
setInterval(() => {
  if (state.role === 'gate' && remote.connected && state.autoSnapEnabled) {
    sendGateSnapshot('auto');
  }
}, 2000);

// Audio sensor callbacks
mic.onAudioLevel = ({ level, windowOpen }) => {
  if (state.role !== 'gate') return;
  state.lastAudioWin = windowOpen;
  document.getElementById('audioLevelVal').textContent = `${level.toFixed(0)} / ${mic.threshold}`;
  document.getElementById('audioLevelBar').style.width = `${Math.min(100, (level / Math.max(10, mic.threshold)) * 100)}%`;
  const winBadge = document.getElementById('audioWindowBadge');
  if (windowOpen) {
    winBadge.textContent = 'SILNIKI: OKNO OTWARTE';
    winBadge.className = 'px-2 py-0.5 rounded bg-sky-500/25 border border-sky-400/50 text-sky-300 font-black text-[10px] uppercase';
  } else {
    winBadge.textContent = 'CISZA (1.8-6 kHz)';
    winBadge.className = 'px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-400 font-bold text-[10px] uppercase';
  }
};

mic.onAudioPeak = ({ peakPerfMs }) => {
  if (state.role !== 'gate' || state.sensorMode !== 'audio') return;
  const inCooldown =
    state.status === 'running' && (peakPerfMs - state.lastPassPerfMs) < state.minLapSec * 1000;
  const isArmed =
    state.status === 'armed_wait_start' || (state.status === 'running' && !inCooldown);
  if (isArmed) {
    handleGatePass(peakPerfMs, 'AUDIO');
  }
};

// Vision & Main UI loop
engine.startLoop(({ nowPerf, motionPercent, measuredFps, source }) => {
  if (state.status === 'running') {
    const currentLapMs = nowPerf - state.lastPassPerfMs;
    const totalMs = nowPerf - state.raceStartPerfMs;
    document.getElementById('currentLapDisplay').textContent = formatMs(currentLapMs);
    document.getElementById('totalTimeDisplay').textContent = formatMs(totalMs);
  }

  if (state.role !== 'gate') return;

  const inCooldown =
    state.status === 'running' && (nowPerf - state.lastPassPerfMs) < state.minLapSec * 1000;
  state.lastGateCooldown = inCooldown;

  const cdBadge = document.getElementById('cooldownBadge');
  if (inCooldown) {
    const left = (state.minLapSec * 1000 - (nowPerf - state.lastPassPerfMs)) / 1000;
    cdBadge.textContent = `Blokada bramki: ${left.toFixed(1)} s`;
    cdBadge.classList.remove('hidden');
  } else {
    cdBadge.classList.add('hidden');
  }

  if (state.sensorMode === 'audio') return;

  if (source !== 'ui_tick') {
    document.getElementById('liveFpsBadge').textContent =
      `${measuredFps} FPS${engine.webCodecsActive ? ' WC' : ''}`;
    document.getElementById('liveFpsBadge').className =
      measuredFps >= 28
        ? 'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono font-black text-[11px]'
        : 'px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-mono font-black text-[11px]';

    document.getElementById('motionPercentLabel').textContent = `${motionPercent.toFixed(1)}%`;
    document.getElementById('motionBar').style.width =
      `${Math.min(100, (motionPercent / engine.triggerAreaPercent) * 100)}%`;

    const isArmed =
      state.status === 'armed_wait_start' || (state.status === 'running' && !inCooldown);
    state.lastGateArmed = isArmed;

    const audioWindowOpen = state.sensorMode === 'fusion' ? mic.isFusionWindowOpen(nowPerf) : true;
    const motionHit = motionPercent >= engine.triggerAreaPercent;
    const triggered = isArmed && motionHit && audioWindowOpen;

    engine.drawOverlay(isArmed, triggered, inCooldown, state.sensorMode === 'fusion' && audioWindowOpen);

    if (triggered) {
      let precisePerfMs = nowPerf;
      let srcTag = 'CAM';
      if (state.sensorMode === 'fusion') {
        const audioPeakMs = mic.getRecentPeakTimestamp(nowPerf, 180);
        const minAllowed = state.status === 'running' ? state.lastPassPerfMs + state.minLapSec * 1000 : 0;
        if (audioPeakMs >= minAllowed && audioPeakMs <= nowPerf) {
          precisePerfMs = audioPeakMs;
        }
        srcTag = 'FUZJA';
      }
      handleGatePass(precisePerfMs, srcTag);
    }
  }
});

function handleGatePass(triggerPerfMs, triggerSrc = 'CAM') {
  state.pendingTriggerFlag = true;
  const passFrameImg = (state.autoSnapEnabled && state.sensorMode !== 'audio')
    ? engine.capturePreviewJpeg(true, true, false, state.lastAudioWin)
    : null;
  if (state.autoSnapEnabled && state.sensorMode !== 'audio') {
    sendGateSnapshot('pass');
  }

  if (state.status === 'armed_wait_start') {
    state.status = 'running';
    state.raceStartPerfMs = triggerPerfMs;
    state.lastPassPerfMs = triggerPerfMs;
    playTone(1320, 180, 'triangle', 0.3);
    speakText('Start!', state.voiceEnabled);
    updateStatusHeader('LOT W TOKU — BRAMKA AKTYWNA', 'text-emerald-400', 'bg-emerald-400 animate-ping');
    broadcastStateToConsole('RACE_STARTED');
    return;
  }

  if (state.status === 'running') {
    const lapMs = Math.max(10, triggerPerfMs - state.lastPassPerfMs);
    const totalMs = Math.max(10, triggerPerfMs - state.raceStartPerfMs);
    state.lastPassPerfMs = triggerPerfMs;

    const lapNum = state.laps.length + 1;
    const isBest = lapMs < state.bestLapMs;
    if (isBest) state.bestLapMs = lapMs;

    const lapObj = {
      lapNum,
      lapMs,
      totalMs,
      isBest,
      triggerSrc,
      frames: [],
      aiFrameIdx: 0,
      selectedFrameIdx: 0
    };

    if (state.sensorMode !== 'audio') {
      engine.captureSnapshotWithPostFrames(lapObj, state.raceStartPerfMs, 6);
    }
    state.laps.unshift(lapObj);

    const secSpoken = (lapMs / 1000).toFixed(1).replace('.', ' koma ');
    const isRaceDone = state.targetLaps > 0 && lapNum >= state.targetLaps;

    if (isRaceDone) {
      state.status = 'finished';
      playRaceFinishTone();
      const totalSpoken = (totalMs / 1000).toFixed(1).replace('.', ' koma ');
      speakText(`Meta! Czas końcowy ${totalSpoken} sekundy.`, state.voiceEnabled);
      updateStatusHeader(`ZAKOŃCZONO (${lapNum} okr.)`, 'text-sky-400', 'bg-sky-400');
      document.getElementById('armGateBtn').textContent = 'NOWA SESJA / UZBRÓJ BRAMKĘ';
    } else {
      playLapBeep(isBest);
      speakText(
        isBest ? `Okrążenie ${lapNum}. ${secSpoken}. Rekord!` : `Okrążenie ${lapNum}. ${secSpoken}.`,
        state.voiceEnabled
      );
    }

    updateStatsUI();
    renderLapsList();
    broadcastStateToConsole(isRaceDone ? 'RACE_FINISHED' : 'LAP_RECORDED', {
      lastLapMs: lapMs,
      lastLapNum: lapNum,
      lastIsBest: isBest,
      passFrameImg: passFrameImg || null
    });
  }
}

function updateStatsUI() {
  document.getElementById('lapCountBadge').textContent =
    state.targetLaps > 0 ? `${state.laps.length} / ${state.targetLaps}` : `${state.laps.length}`;
  document.getElementById('bestLapDisplay').textContent =
    state.bestLapMs < Infinity ? formatMs(state.bestLapMs) : '--.-- s';
  if (state.laps.length > 0) {
    const sum = state.laps.reduce((a, b) => a + b.lapMs, 0);
    document.getElementById('avgLapDisplay').textContent = formatMs(sum / state.laps.length);
  } else {
    document.getElementById('avgLapDisplay').textContent = '--.-- s';
  }
}

function renderLapsList() {
  const empty = document.getElementById('lapsEmptyState');
  const container = document.getElementById('lapsList');

  if (state.laps.length === 0) {
    empty.classList.remove('hidden');
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }

  empty.classList.add('hidden');
  container.classList.remove('hidden');
  container.innerHTML = '';

  state.laps.forEach((lap, idx) => {
    const hasFrames = lap.frames && lap.frames.length > 0;
    const hasRemoteImg = Boolean(lap.remoteFrameImg);
    const row = document.createElement('div');
    row.className = 'bg-slate-950 border border-slate-800 rounded-2xl p-3 flex items-center justify-between gap-3';
    row.innerHTML = `
      <div class="flex items-center gap-3 min-w-0">
        ${hasRemoteImg ? `<img src="${lap.remoteFrameImg}" alt="Klatka okr. ${lap.lapNum}" class="w-16 h-10 object-cover rounded-lg border border-slate-700 shrink-0" />` : ''}
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-[11px] font-black px-2 py-0.5 rounded bg-orange-500/20 text-orange-300 uppercase">
              OKR. ${lap.lapNum}
            </span>
            ${lap.isBest ? '<span class="text-[10px] font-black px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 uppercase">BEST</span>' : ''}
            ${lap.triggerSrc ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 uppercase">${lap.triggerSrc}</span>` : ''}
            <span class="text-[11px] text-slate-400 tabular-nums">Suma: ${formatMs(lap.totalMs)}</span>
          </div>
          <div class="text-2xl font-black text-white tabular-nums mt-0.5">
            ${formatMs(lap.lapMs)}
          </div>
        </div>
      </div>
      ${hasFrames ? `
        <button data-lap-idx="${idx}" class="view-frame-btn px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-xs font-extrabold uppercase shrink-0">
          Klatki
        </button>
      ` : (hasRemoteImg ? `<button data-remote-img-idx="${idx}" class="view-remote-img-btn px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-xs font-extrabold uppercase shrink-0">Klatka</button>` : '<span class="text-[10px] text-slate-500 uppercase font-bold shrink-0">—</span>')}
    `;
    container.appendChild(row);
  });

  container.querySelectorAll('.view-frame-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-lap-idx'));
      openFrameModal(state.laps[idx]);
    });
  });

  container.querySelectorAll('.view-remote-img-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-remote-img-idx'));
      const lap = state.laps[idx];
      if (!lap || !lap.remoteFrameImg) return;
      const imgEl = document.getElementById('consoleSnapshotImg');
      const phEl = document.getElementById('consoleSnapshotPlaceholder');
      imgEl.src = lap.remoteFrameImg;
      imgEl.classList.remove('hidden');
      phEl.classList.add('hidden');
      document.getElementById('consoleSnapshotMeta').textContent =
        `Klatka przelotu — Okrążenie ${lap.lapNum} (${formatMs(lap.lapMs)})`;
    });
  });
}

// Photo-Finish Modal
const frameModal = document.getElementById('frameModal');
const frameCanvas = document.getElementById('modalFrameCanvas');
const frameCtx = frameCanvas.getContext('2d');
const frameSlider = document.getElementById('modalFrameSlider');

function openFrameModal(lapObj) {
  if (!lapObj || !lapObj.frames || lapObj.frames.length === 0) return;
  state.editingLap = lapObj;
  document.getElementById('modalLapTitle').textContent = `Przelot — Okrążenie ${lapObj.lapNum}`;
  frameSlider.min = 0;
  frameSlider.max = lapObj.frames.length - 1;
  frameSlider.value = lapObj.selectedFrameIdx;
  renderModalFrame(lapObj.selectedFrameIdx);
  frameModal.classList.remove('hidden');
}

function renderModalFrame(idx) {
  if (!state.editingLap) return;
  const frames = state.editingLap.frames;
  const clamped = Math.max(0, Math.min(frames.length - 1, Number(idx)));
  frameSlider.value = clamped;
  const fr = frames[clamped];
  frameCanvas.width = fr.imageData.width;
  frameCanvas.height = fr.imageData.height;
  frameCtx.putImageData(fr.imageData, 0, 0);

  document.getElementById('modalFrameTime').textContent = formatMs(fr.elapsedMs);
  document.getElementById('modalFrameInfo').textContent =
    `Klatka ${clamped + 1} / ${frames.length} • Ruch w ROI: ${fr.motionPercent}%`;
}

frameSlider.addEventListener('input', (e) => renderModalFrame(e.target.value));
document.getElementById('framePrevBtn').addEventListener('click', () => renderModalFrame(Number(frameSlider.value) - 1));
document.getElementById('frameNextBtn').addEventListener('click', () => renderModalFrame(Number(frameSlider.value) + 1));
document.getElementById('closeFrameModalBtn').addEventListener('click', () => frameModal.classList.add('hidden'));

// Calibration & Controls
let countdownTimer = null;
let calTimer = null;
const calibrateBgBtn = document.getElementById('calibrateBgBtn');

function cancelCalibrationCountdown() {
  if (calTimer) {
    clearInterval(calTimer);
    calTimer = null;
  }
  calibrateBgBtn.textContent = state.sensorMode === 'audio'
    ? 'Skalibruj szum tła (Opóźnienie 5 s)'
    : 'Skalibruj bramkę i szum (Opóźnienie 5 s)';
}

function triggerCalibrationLocal() {
  if (calTimer) {
    cancelCalibrationCountdown();
    updateStatusHeader('Anulowano kalibrację', 'text-slate-400', 'bg-slate-500');
    return;
  }
  let sec = 5;
  calibrateBgBtn.textContent = `ODEJDŹ OD BRAMKI... (${sec} s) — Anuluj`;
  updateStatusHeader(`Kalibracja za ${sec} s...`, 'text-amber-400', 'bg-amber-400');
  playTone(520, 70, 'sine', 0.2);
  broadcastStateToConsole('BG_CALIBRATING', { sec });

  calTimer = setInterval(() => {
    sec--;
    if (sec > 0) {
      calibrateBgBtn.textContent = `ODEJDŹ OD BRAMKI... (${sec} s) — Anuluj`;
      updateStatusHeader(`Kalibracja za ${sec} s...`, 'text-amber-400', 'bg-amber-400');
      playTone(520, 70, 'sine', 0.2);
      broadcastStateToConsole('BG_CALIBRATING', { sec });
    } else {
      cancelCalibrationCountdown();
      if (state.sensorMode !== 'audio') engine.calibrateBackground();
      if (state.sensorMode !== 'vision') mic.calibrateNoiseFloor();
      playTone(880, 90, 'triangle', 0.25);
      setTimeout(() => playTone(1174, 140, 'triangle', 0.25), 100);
      speakText('Skalibrowano', state.voiceEnabled);
      updateStatusHeader('Zapisano tło bramki i szum otoczenia', 'text-sky-400', 'bg-sky-400');
      broadcastStateToConsole('BG_CALIBRATED');
      sendGateSnapshot('calibrated');
    }
  }, 1000);
}

function resetSessionLocal() {
  if (countdownTimer) clearInterval(countdownTimer);
  state.status = 'idle';
  state.laps = [];
  state.bestLapMs = Infinity;
  document.getElementById('currentLapDisplay').textContent = '00.00 s';
  document.getElementById('totalTimeDisplay').textContent = '00.00 s';
  document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
  updateStatsUI();
  renderLapsList();
  updateStatusHeader(
    state.role === 'console' ? 'Konsola gotowa (Zdalne sterowanie)' : 'Gotowy — skalibruj bramkę',
    'text-slate-400',
    'bg-slate-500'
  );
  broadcastStateToConsole('STATE_SYNC');
}

function armOrStopGateLocal() {
  if (state.status === 'running' || state.status === 'armed_wait_start' || state.status === 'countdown') {
    if (countdownTimer) clearInterval(countdownTimer);
    state.status = 'finished';
    document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
    updateStatusHeader('Sesja zatrzymana', 'text-amber-400', 'bg-amber-400');
    broadcastStateToConsole('STATE_SYNC');
    return;
  }

  resetSessionLocal();
  cancelCalibrationCountdown();
  if (!engine.bgLuma && state.role === 'gate' && state.sensorMode !== 'audio') {
    engine.calibrateBackground();
  }

  if (state.mode === 'flyby') {
    state.status = 'armed_wait_start';
    document.getElementById('armGateBtn').textContent = 'ZATRZYMAJ SESJĘ';
    playTone(880, 120, 'sine', 0.25);
    speakText('Bramka uzbrojona. Leć!', state.voiceEnabled);
    updateStatusHeader('UZBROJONA — CZEKAM NA 1. PRZELOT', 'text-orange-400', 'bg-orange-400 animate-ping');
    broadcastStateToConsole('GATE_ARMED');
  } else {
    state.status = 'countdown';
    document.getElementById('armGateBtn').textContent = 'ANULUJ';
    let sec = 3;
    updateStatusHeader(`ODLICZANIE: ${sec}...`, 'text-amber-400', 'bg-amber-400');
    playTone(600, 120, 'sine', 0.25);
    speakText('Trzy', state.voiceEnabled);
    broadcastStateToConsole('COUNTDOWN_TICK', { sec });

    countdownTimer = setInterval(() => {
      sec--;
      if (sec > 0) {
        updateStatusHeader(`ODLICZANIE: ${sec}...`, 'text-amber-400', 'bg-amber-400');
        playTone(600, 120, 'sine', 0.25);
        speakText(sec === 2 ? 'Dwa' : 'Jeden', state.voiceEnabled);
        broadcastStateToConsole('COUNTDOWN_TICK', { sec });
      } else {
        clearInterval(countdownTimer);
        state.status = 'running';
        const now = performance.now();
        state.raceStartPerfMs = now;
        state.lastPassPerfMs = now;
        playTone(1320, 260, 'triangle', 0.35);
        speakText('Start!', state.voiceEnabled);
        document.getElementById('armGateBtn').textContent = 'ZATRZYMAJ SESJĘ';
        updateStatusHeader('LOT W TOKU — BRAMKA AKTYWNA', 'text-emerald-400', 'bg-emerald-400 animate-ping');
        broadcastStateToConsole('RACE_STARTED');
      }
    }, 1000);
  }
}

// Button handlers
calibrateBgBtn.addEventListener('click', () => triggerCalibrationLocal());

async function runMotorProfileCalibrationLocal() {
  const btn = document.getElementById('calibrateMotorBtn');
  const infoEl = document.getElementById('motorProfileInfo');
  if (btn) btn.disabled = true;
  updateStatusHeader('Kalibracja dźwięku silników (1.5 s) — daj max gaz obok!', 'text-sky-400', 'bg-sky-400 animate-ping');
  playTone(700, 120, 'triangle', 0.25);
  broadcastStateToConsole('MOTOR_CAL_PROGRESS', { pct: 0 });

  const res = await mic.calibrateMotorProfile(1500, (p) => {
    if (infoEl) infoEl.textContent = `Próbkowanie dźwięku silników... ${Math.round(p * 100)}%`;
  });

  if (btn) btn.disabled = false;
  if (res.ok && res.profile) {
    playTone(1046, 90, 'triangle', 0.3);
    setTimeout(() => playTone(1568, 150, 'triangle', 0.3), 100);
    speakText(`Zapisano profil silników. Szczyt ${res.profile.peakHz} herców.`, state.voiceEnabled);
    updateStatusHeader(`Profil silników zapisany (${res.profile.peakHz} Hz)`, 'text-emerald-400', 'bg-emerald-400');
    syncSettingsControlsFromConfig(getCurrentGateConfig());
    broadcastConfigToConsole();
    broadcastStateToConsole('MOTOR_CAL_DONE', { profile: res.profile });
  } else {
    updateStatusHeader(`Błąd kalibracji silników: ${res.error || 'brak'}`, 'text-rose-400', 'bg-rose-500');
  }
}

const calMotorBtn = document.getElementById('calibrateMotorBtn');
if (calMotorBtn) {
  calMotorBtn.addEventListener('click', () => {
    if (state.role === 'console') {
      if (!remote.connected) {
        updateStatusHeader('Najpierw połącz się z pokojem bramki!', 'text-rose-400', 'bg-rose-500');
        return;
      }
      remote.send({ type: 'CMD_CALIBRATE_MOTOR' });
      updateStatusHeader('Wysłano kalibrację dźwięku silników do bramki...', 'text-sky-400', 'bg-sky-400');
    } else {
      runMotorProfileCalibrationLocal();
    }
  });
}

const applyBandSliders = (isFinal) => {
  const minEl = document.getElementById('audioMinFreqSlider');
  const maxEl = document.getElementById('audioMaxFreqSlider');
  if (!minEl || !maxEl) return;
  let fMin = Number(minEl.value);
  let fMax = Number(maxEl.value);
  if (fMax <= fMin + 400) {
    fMax = Math.min(12000, fMin + 400);
    maxEl.value = fMax;
  }
  const fLbl = document.getElementById('audioBandLabel');
  if (fLbl) fLbl.textContent = `${(fMin / 1000).toFixed(1)}–${(fMax / 1000).toFixed(1)} kHz`;
  const bandTag = document.getElementById('audioBandTag');
  if (bandTag) bandTag.textContent = `CISZA (${(fMin / 1000).toFixed(1)}-${(fMax / 1000).toFixed(1)} kHz)`;

  mic.setFrequencyBand(fMin, fMax);
  if (state.suppressConfigBroadcast) return;
  if (state.role === 'console' && isFinal) {
    sendConfigPatchToGate({ minFreqHz: fMin, maxFreqHz: fMax });
  } else if (state.role === 'gate' && isFinal) {
    broadcastConfigToConsole();
  }
};

['audioMinFreqSlider', 'audioMaxFreqSlider'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('input', () => applyBandSliders(false));
  el.addEventListener('change', () => applyBandSliders(true));
});

const winSliderEl = document.getElementById('audioWindowSlider');
if (winSliderEl) {
  winSliderEl.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    mic.windowDurationMs = v;
    const lbl = document.getElementById('audioWindowVal');
    if (lbl) lbl.textContent = `${v} ms`;
  });
  winSliderEl.addEventListener('change', (e) => {
    const v = Number(e.target.value);
    mic.windowDurationMs = v;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console') sendConfigPatchToGate({ windowDurationMs: v });
    else broadcastConfigToConsole();
  });
}

const transToggleEl = document.getElementById('transientRejectToggle');
if (transToggleEl) {
  transToggleEl.addEventListener('change', (e) => {
    const v = e.target.checked;
    mic.transientRejectEnabled = v;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console') sendConfigPatchToGate({ transientRejectEnabled: v });
    else broadcastConfigToConsole();
  });
}

document.getElementById('consoleCalibrateBtn').addEventListener('click', () => {
  if (!remote.connected) {
    updateStatusHeader('Najpierw połącz się z pokojem bramki!', 'text-rose-400', 'bg-rose-500');
    return;
  }
  remote.send({ type: 'CMD_CALIBRATE_BG' });
  updateStatusHeader('Wysłano polecenie kalibracji tła do bramki...', 'text-amber-400', 'bg-amber-400');
});

document.getElementById('consoleRefreshSnapBtn').addEventListener('click', () => {
  if (!remote.connected) return;
  remote.send({ type: 'CMD_REQUEST_SNAPSHOT' });
});

document.getElementById('consoleAutoSnapToggle').addEventListener('change', (e) => {
  state.autoSnapEnabled = e.target.checked;
  if (remote.connected) {
    remote.send({ type: 'CMD_SET_AUTOSNAP', enabled: state.autoSnapEnabled });
  }
});

document.getElementById('armGateBtn').addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({ type: 'CMD_ARM_OR_STOP', mode: state.mode, targetLaps: state.targetLaps });
  } else {
    armOrStopGateLocal();
  }
});

document.getElementById('resetBtn').addEventListener('click', () => {
  if (state.role === 'console') remote.send({ type: 'CMD_RESET' });
  resetSessionLocal();
});

document.getElementById('manualPassBtn').addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({ type: 'CMD_MANUAL_PASS' });
  } else if (state.status === 'armed_wait_start' || state.status === 'running') {
    handleGatePass(performance.now(), 'RĘCZNY');
  }
});

// Sensor Mode switching (on Gate: local; on Console: sends patch to Gate)
function setSensorModeUI(mode) {
  state.sensorMode = mode;
  document.querySelectorAll('.sensor-btn').forEach((b) => {
    b.className = b.getAttribute('data-sensor') === mode
      ? 'sensor-btn py-2 rounded-xl text-[11px] font-black uppercase bg-sky-500 text-slate-950 transition'
      : 'sensor-btn py-2 rounded-xl text-[11px] font-bold uppercase text-slate-400 hover:text-white transition';
  });
  if (state.role === 'console') {
    if (!state.suppressConfigBroadcast) sendConfigPatchToGate({ sensorMode: mode });
  } else {
    applySensorsForCurrentMode();
    if (!state.suppressConfigBroadcast) broadcastConfigToConsole();
  }
}

document.querySelectorAll('.sensor-btn').forEach((btn) => {
  btn.addEventListener('click', () => setSensorModeUI(btn.getAttribute('data-sensor')));
});

// Role Switching
function applyRoleUI(role) {
  state.role = role;
  chart.clear();
  state.lastTelemetryRxMs = 0;

  const mainContainer = document.getElementById('mainContainer');
  const gateSection = document.getElementById('gateSensorSection');
  const ustawSection = document.getElementById('consoleUstawSection');
  const previewSection = document.getElementById('consoleOptionalPreviewSection');
  const hbEl = document.getElementById('consoleHeartbeat');
  const fpsEl = document.getElementById('consoleGateFps');
  const gateBtn = document.getElementById('roleGateBtn');
  const consoleBtn = document.getElementById('roleConsoleBtn');

  if (role === 'console') {
    engine.stopCamera();
    mic.stop();
    mainContainer.className = 'max-w-6xl w-full mx-auto px-4 sm:px-6 pt-3 flex-1 flex flex-col gap-3.5';
    gateSection.classList.add('hidden');
    ustawSection.classList.remove('hidden');
    previewSection.classList.remove('hidden');
    hbEl.classList.remove('hidden');
    fpsEl.classList.remove('hidden');
    consoleBtn.className = 'py-2 rounded-xl text-xs font-black uppercase bg-indigo-500 text-white transition';
    gateBtn.className = 'py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white transition';
    updateStatusHeader('Tryb Konsoli (Laptop) — połącz z pokojem bramki', 'text-indigo-300', 'bg-indigo-400');
  } else {
    mainContainer.className = 'max-w-xl w-full mx-auto px-4 pt-3 flex-1 flex flex-col gap-3';
    gateSection.classList.remove('hidden');
    ustawSection.classList.add('hidden');
    previewSection.classList.add('hidden');
    hbEl.classList.add('hidden');
    fpsEl.classList.add('hidden');
    gateBtn.className = 'py-2 rounded-xl text-xs font-black uppercase bg-orange-500 text-slate-950 transition';
    consoleBtn.className = 'py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white transition';
    applySensorsForCurrentMode();
  }
}

document.getElementById('roleGateBtn').addEventListener('click', () => applyRoleUI('gate'));
document.getElementById('roleConsoleBtn').addEventListener('click', () => applyRoleUI('console'));

// Remote MQTT Connection
document.getElementById('connectRemoteBtn').addEventListener('click', () => {
  const code = document.getElementById('remoteRoomInput').value;
  const statusEl = document.getElementById('remoteStatusLabel');

  remote.connect(
    code,
    (status, info) => {
      if (status === 'connecting') {
        statusEl.textContent = `Łączenie z #${info}...`;
        statusEl.className = 'text-amber-400 font-bold text-xs';
      } else if (status === 'connected') {
        statusEl.textContent = `Połączono: #${info}`;
        statusEl.className = 'text-emerald-400 font-bold text-xs';
        if (state.role === 'console') {
          remote.send({ type: 'CMD_REQUEST_STATE' });
          remote.send({ type: 'CMD_REQUEST_CONFIG' });
          remote.send({ type: 'CMD_REQUEST_SNAPSHOT' });
        } else {
          broadcastStateToConsole('STATE_SYNC');
          broadcastConfigToConsole();
          sendGateSnapshot('connect');
        }
      } else {
        statusEl.textContent = info || 'Rozłączono';
        statusEl.className = 'text-rose-400 font-bold text-xs';
      }
    },
    (msg) => handleRemoteMessage(msg)
  );
});

function handleRemoteMessage(msg) {
  if (state.role === 'gate') {
    if (msg.type === 'CMD_REQUEST_STATE') {
      broadcastStateToConsole('STATE_SYNC');
    } else if (msg.type === 'CMD_REQUEST_CONFIG') {
      broadcastConfigToConsole();
    } else if (msg.type === 'CMD_REQUEST_SNAPSHOT') {
      sendGateSnapshot('manual');
    } else if (msg.type === 'CMD_SET_AUTOSNAP') {
      state.autoSnapEnabled = Boolean(msg.enabled);
    } else if (msg.type === 'CMD_UPDATE_CONFIG' && msg.patch) {
      applyConfigPatchLocal(msg.patch);
    } else if (msg.type === 'CMD_CALIBRATE_BG') {
      triggerCalibrationLocal();
    } else if (msg.type === 'CMD_CALIBRATE_MOTOR') {
      runMotorProfileCalibrationLocal();
    } else if (msg.type === 'CMD_ARM_OR_STOP') {
      if (msg.mode) setModeUI(msg.mode);
      if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);
      armOrStopGateLocal();
    } else if (msg.type === 'CMD_RESET') {
      resetSessionLocal();
    } else if (msg.type === 'CMD_MANUAL_PASS') {
      if (state.status === 'armed_wait_start' || state.status === 'running') {
        handleGatePass(performance.now(), 'ZDALNY');
      }
    } else if (msg.type === 'CMD_SET_CONFIG') {
      if (msg.mode) setModeUI(msg.mode);
      if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);
    }
    return;
  }

  // CONSOLE (LAPTOP) RECEIVING FROM PHONE GATE
  if (state.role === 'console') {
    if (msg.type === 'GATE_CONFIG_SYNC' && msg.config) {
      state.lastTelemetryRxMs = performance.now();
      syncSettingsControlsFromConfig(msg.config);
      document.getElementById('consoleSyncHint').textContent = 'Zsynchronizowano z ustawieniami bramki';
      return;
    }

    if (msg.type === 'TELEMETRY') {
      state.lastTelemetryRxMs = performance.now();
      chart.push({
        motion: msg.motion || 0,
        motionThresh: msg.motionThresh || 2.0,
        audio: msg.audio || 0,
        audioThresh: msg.audioThresh || 35,
        triggered: Boolean(msg.triggered)
      });
      updateTelemetryHUD(
        msg.fps || 0,
        msg.motion || 0,
        msg.motionThresh || 2.0,
        msg.audio || 0,
        msg.audioThresh || 35,
        msg.sensorMode || 'fusion'
      );
      document.getElementById('consoleGateFps').textContent =
        msg.sensorMode === 'audio' ? '100 Hz AUDIO' : `${msg.fps || 0} FPS`;
      return;
    }

    if (msg.type === 'GATE_SNAPSHOT' && msg.img) {
      state.lastTelemetryRxMs = performance.now();
      const imgEl = document.getElementById('consoleSnapshotImg');
      const phEl = document.getElementById('consoleSnapshotPlaceholder');
      imgEl.src = msg.img;
      imgEl.classList.remove('hidden');
      phEl.classList.add('hidden');
      document.getElementById('consoleSnapshotMeta').textContent =
        `Podgląd bramki • ${msg.timeStr || ''} (${msg.fps || 0} FPS, ruch ${msg.motion || 0}%)`;
      return;
    }

    if (msg.type === 'BG_CALIBRATING') {
      updateStatusHeader(`Bramka kalibruje tło za ${msg.sec} s...`, 'text-amber-400', 'bg-amber-400');
      playTone(520, 60, 'sine', 0.15);
      return;
    }

    if (msg.type === 'MOTOR_CAL_DONE' && msg.profile) {
      playTone(1046, 90, 'triangle', 0.25);
      const pBadge = document.getElementById('motorProfileInfo');
      if (pBadge) {
        pBadge.textContent = `Profil drona: szczyt ${msg.profile.peakHz} Hz (${(msg.profile.minHz / 1000).toFixed(1)}–${(msg.profile.maxHz / 1000).toFixed(1)} kHz)`;
      }
      updateStatusHeader(`Profil silników zapisany (${msg.profile.peakHz} Hz)`, 'text-emerald-400', 'bg-emerald-400');
      return;
    }

    if (msg.type === 'BG_CALIBRATED') {
      playTone(880, 90, 'triangle', 0.2);
      updateStatusHeader('Bramka (Telefon): Tło i szum skalibrowane!', 'text-sky-400', 'bg-sky-400');
      return;
    }

    if (msg.type === 'COUNTDOWN_TICK') {
      state.status = 'countdown';
      document.getElementById('armGateBtn').textContent = 'ANULUJ';
      updateStatusHeader(`ODLICZANIE NA BRAMCE: ${msg.sec}...`, 'text-amber-400', 'bg-amber-400');
      playTone(600, 120, 'sine', 0.25);
      speakText(msg.sec === 3 ? 'Trzy' : (msg.sec === 2 ? 'Dwa' : 'Jeden'), state.voiceEnabled);
      return;
    }

    state.lastTelemetryRxMs = performance.now();
    if (msg.mode) setModeUI(msg.mode);
    if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);
    if (typeof msg.fps === 'number') {
      document.getElementById('consoleGateFps').textContent =
        msg.sensorMode === 'audio' ? '100 Hz AUDIO' : `${msg.fps} FPS`;
    }

    const prevByNum = new Map((state.laps || []).map((l) => [l.lapNum, l]));
    state.status = msg.status || 'idle';
    state.laps = (msg.laps || []).map((incoming) => {
      const existing = prevByNum.get(incoming.lapNum);
      const merged = { ...existing, ...incoming };
      if (msg.passFrameImg && incoming.lapNum === msg.lastLapNum) {
        merged.remoteFrameImg = msg.passFrameImg;
      }
      return merged;
    });
    state.bestLapMs = msg.bestLapMs || Infinity;

    const now = performance.now();
    if (state.status === 'running') {
      state.lastPassPerfMs = now - (msg.elapsedCurrentMs || 0);
      state.raceStartPerfMs = now - (msg.elapsedTotalMs || 0);
      document.getElementById('armGateBtn').textContent = 'ZATRZYMAJ SESJĘ';
      updateStatusHeader('LOT W TOKU — ODBIERAM CZASY Z BRAMKI', 'text-emerald-400', 'bg-emerald-400 animate-ping');
    } else if (state.status === 'armed_wait_start') {
      document.getElementById('armGateBtn').textContent = 'ZATRZYMAJ SESJĘ';
      updateStatusHeader('BRAMKA UZBROJONA — CZEKAM NA 1. PRZELOT', 'text-orange-400', 'bg-orange-400 animate-ping');
    } else if (state.status === 'finished') {
      document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
      updateStatusHeader(`ZAKOŃCZONO (${state.laps.length} okr.)`, 'text-sky-400', 'bg-sky-400');
    } else {
      document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
      document.getElementById('currentLapDisplay').textContent = '00.00 s';
      document.getElementById('totalTimeDisplay').textContent = '00.00 s';
      updateStatusHeader('Bramka gotowa — połączono', 'text-emerald-400', 'bg-emerald-400');
    }

    if (msg.type === 'RACE_STARTED') {
      playTone(1320, 220, 'triangle', 0.3);
      speakText('Start!', state.voiceEnabled);
    } else if (msg.type === 'LAP_RECORDED' && msg.lastLapMs) {
      playLapBeep(msg.lastIsBest);
      const secSpoken = (msg.lastLapMs / 1000).toFixed(1).replace('.', ' koma ');
      speakText(
        msg.lastIsBest ? `Okrążenie ${msg.lastLapNum}. ${secSpoken}. Rekord!` : `Okrążenie ${msg.lastLapNum}. ${secSpoken}.`,
        state.voiceEnabled
      );
    } else if (msg.type === 'RACE_FINISHED') {
      playRaceFinishTone();
      speakText('Meta!', state.voiceEnabled);
    }

    updateStatsUI();
    renderLapsList();
  }
}

// Export CSV
document.getElementById('exportCsvBtn').addEventListener('click', () => {
  if (state.laps.length === 0) return;
  const rows = [['Okrążenie', 'Czas okrążenia (s)', 'Czas łączny (s)', 'Źródło', 'Rekord']];
  [...state.laps].reverse().forEach((l) => {
    rows.push([
      l.lapNum,
      (l.lapMs / 1000).toFixed(2),
      (l.totalMs / 1000).toFixed(2),
      l.triggerSrc || '',
      l.isBest ? 'TAK' : ''
    ]);
  });
  const csvContent = rows.map((r) => r.join(',')).join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `whooptimer_laps_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// Mode & Laps UI
function setModeUI(mode) {
  state.mode = mode;
  document.querySelectorAll('.mode-btn').forEach((b) => {
    b.className = b.getAttribute('data-mode') === mode
      ? 'mode-btn py-2 rounded-xl text-xs font-black uppercase bg-orange-500 text-slate-950'
      : 'mode-btn py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white';
  });
}

function setLapsUI(laps) {
  state.targetLaps = Number(laps);
  document.querySelectorAll('.laps-btn').forEach((b) => {
    b.className = Number(b.getAttribute('data-laps')) === state.targetLaps
      ? 'laps-btn py-2 rounded-xl text-xs font-black uppercase bg-sky-500 text-slate-950'
      : 'laps-btn py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white';
  });
  updateStatsUI();
}

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    setModeUI(btn.getAttribute('data-mode'));
    if (state.role === 'console') remote.send({ type: 'CMD_SET_CONFIG', mode: state.mode, targetLaps: state.targetLaps });
  });
});

document.querySelectorAll('.laps-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    setLapsUI(Number(btn.getAttribute('data-laps')));
    if (state.role === 'console') remote.send({ type: 'CMD_SET_CONFIG', mode: state.mode, targetLaps: state.targetLaps });
  });
});

// Settings Modal
const settingsModal = document.getElementById('settingsModal');
document.getElementById('openSettingsBtn').addEventListener('click', () => {
  if (state.role === 'console' && remote.connected) {
    remote.send({ type: 'CMD_REQUEST_CONFIG' });
  }
  settingsModal.classList.remove('hidden');
});
document.getElementById('closeSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
document.getElementById('doneSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));

document.querySelectorAll('.fps-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const fps = Number(btn.getAttribute('data-fps'));
    document.querySelectorAll('.fps-btn').forEach((b) => {
      b.className = 'fps-btn py-2.5 rounded-xl text-xs font-bold text-slate-400 hover:text-white';
    });
    btn.className = 'fps-btn py-2.5 rounded-xl text-xs font-black bg-orange-500 text-slate-950';

    if (state.role === 'console') {
      engine.targetFps = fps;
      if (!state.suppressConfigBroadcast) sendConfigPatchToGate({ targetFps: fps });
    } else {
      engine.targetFps = fps;
      await applyCameraConfig();
      if (!state.suppressConfigBroadcast) broadcastConfigToConsole();
    }
  });
});

document.getElementById('resSelect').addEventListener('change', async (e) => {
  const res = e.target.value;
  engine.targetRes = res;
  if (state.role === 'console') {
    if (!state.suppressConfigBroadcast) sendConfigPatchToGate({ targetRes: res });
  } else {
    await applyCameraConfig();
    if (!state.suppressConfigBroadcast) broadcastConfigToConsole();
  }
});

document.getElementById('switchCamBtn').addEventListener('click', async () => {
  engine.facingMode = engine.facingMode === 'environment' ? 'user' : 'environment';
  if (state.role === 'console') {
    if (!state.suppressConfigBroadcast) sendConfigPatchToGate({ switchCam: true });
  } else {
    await applyCameraConfig();
    if (!state.suppressConfigBroadcast) broadcastConfigToConsole();
  }
});

document.getElementById('videoUploadInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  engine.loadTestVideo(file);
  settingsModal.classList.add('hidden');
});

const webCodecsToggle = document.getElementById('webCodecsToggle');
if (!engine.webCodecsSupported && state.role !== 'console') {
  webCodecsToggle.disabled = true;
  document.getElementById('webCodecsLabel').textContent = 'WebCodecs (nieobsługiwane w tej przeglądarce)';
}
webCodecsToggle.addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  engine.useWebCodecs = enabled;
  if (state.role === 'console') {
    if (!state.suppressConfigBroadcast) sendConfigPatchToGate({ useWebCodecs: enabled });
  } else {
    await applyCameraConfig();
    if (!state.suppressConfigBroadcast) broadcastConfigToConsole();
  }
});

const bindSlider = (id, valId, formatter, onCommit) => {
  const el = document.getElementById(id);
  const out = document.getElementById(valId);
  el.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    out.textContent = formatter(v);
    onCommit(v, false);
  });
  el.addEventListener('change', (e) => {
    const v = Number(e.target.value);
    out.textContent = formatter(v);
    onCommit(v, true);
  });
};

bindSlider(
  'threshAreaSlider',
  'threshAreaVal',
  (v) => `${v.toFixed(1)}%`,
  (v, isFinal) => {
    engine.triggerAreaPercent = v;
    document.getElementById('threshHudLabel').textContent = `${v.toFixed(1)}%`;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console' && isFinal) sendConfigPatchToGate({ triggerAreaPercent: v });
    else if (state.role === 'gate' && isFinal) broadcastConfigToConsole();
  }
);

bindSlider(
  'audioThreshSlider',
  'audioThreshVal',
  (v) => `${v}`,
  (v, isFinal) => {
    mic.threshold = v;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console' && isFinal) sendConfigPatchToGate({ audioThresh: v });
    else if (state.role === 'gate' && isFinal) broadcastConfigToConsole();
  }
);

bindSlider(
  'pixelDiffSlider',
  'pixelDiffVal',
  (v) => `${v}`,
  (v, isFinal) => {
    engine.pixelDiffThreshold = v;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console' && isFinal) sendConfigPatchToGate({ pixelDiffThreshold: v });
    else if (state.role === 'gate' && isFinal) broadcastConfigToConsole();
  }
);

bindSlider(
  'minLapSlider',
  'minLapVal',
  (v) => `${v.toFixed(1)} s`,
  (v, isFinal) => {
    state.minLapSec = v;
    if (state.suppressConfigBroadcast) return;
    if (state.role === 'console' && isFinal) sendConfigPatchToGate({ minLapSec: v });
    else if (state.role === 'gate' && isFinal) broadcastConfigToConsole();
  }
);

const onRoiChange = (axis, v, isFinal) => {
  engine.roi[axis] = v;
  if (state.suppressConfigBroadcast) return;
  if (state.role === 'console' && isFinal) {
    sendConfigPatchToGate({ roi: { [axis]: v } });
  } else if (state.role === 'gate') {
    if (isFinal) {
      broadcastConfigToConsole();
      sendGateSnapshot('roi_change');
    }
  }
};

bindSlider('roiXSlider', 'roiXVal', (v) => `${v}%`, (v, isFinal) => onRoiChange('x', v, isFinal));
bindSlider('roiYSlider', 'roiYVal', (v) => `${v}%`, (v, isFinal) => onRoiChange('y', v, isFinal));
bindSlider('roiWSlider', 'roiWVal', (v) => `${v}%`, (v, isFinal) => onRoiChange('w', v, isFinal));
bindSlider('roiHSlider', 'roiHVal', (v) => `${v}%`, (v, isFinal) => onRoiChange('h', v, isFinal));

document.getElementById('voiceToggle').addEventListener('change', (e) => {
  const v = e.target.checked;
  state.voiceEnabled = v;
  if (state.suppressConfigBroadcast) return;
  if (state.role === 'console') sendConfigPatchToGate({ voiceEnabled: v });
  else broadcastConfigToConsole();
});

document.getElementById('autoAdaptToggle').addEventListener('change', (e) => {
  const v = e.target.checked;
  engine.autoAdaptBg = v;
  if (state.suppressConfigBroadcast) return;
  if (state.role === 'console') sendConfigPatchToGate({ autoAdaptBg: v });
  else broadcastConfigToConsole();
});

document.getElementById('bufferToggle').addEventListener('change', (e) => {
  const v = e.target.checked;
  engine.bufferEnabled = v;
  if (!v) engine.ringBuffer = [];
  if (state.suppressConfigBroadcast) return;
  if (state.role === 'console') sendConfigPatchToGate({ bufferEnabled: v });
  else broadcastConfigToConsole();
});

const autoSnapEl = document.getElementById('consoleAutoSnapToggle');
if (autoSnapEl) autoSnapEl.checked = state.autoSnapEnabled;

const params = new URLSearchParams(window.location.search);
if (params.get('console') === '1') {
  applyRoleUI('console');
} else {
  setSensorModeUI('fusion');
}
