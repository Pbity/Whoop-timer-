import { GateVisionEngine } from './vision.js';
import { playTone, playLapBeep, playRaceFinishTone, speakText } from './audio.js';

const video = document.getElementById('cameraVideo');
const overlay = document.getElementById('overlayCanvas');
const engine = new GateVisionEngine(video, overlay);

const state = {
  mode: 'flyby', // 'flyby' | 'countdown'
  targetLaps: 0, // 0 = unlimited practice, 3, 5, 10
  minLapSec: 3.0,
  voiceEnabled: true,

  status: 'idle', // 'idle' | 'countdown' | 'armed_wait_start' | 'running' | 'finished'
  raceStartPerfMs: 0,
  lastPassPerfMs: 0,
  laps: [],
  bestLapMs: Infinity,
  editingLap: null
};

// Register PWA Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then((r) => r.update()).catch(() => {});
  });
}

// Wake Lock
let wakeLock = null;
async function requestWakeLock() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      document.getElementById('wakeLockBadge').textContent = 'EKRAN: AKTYWNY';
      document.getElementById('wakeLockBadge').className =
        'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 font-bold text-[10px]';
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

async function applyCameraConfig() {
  updateStatusHeader('Uruchamianie kamery...', 'text-amber-400', 'bg-amber-400');
  const res = await engine.startCamera();
  if (res.ok) {
    const capText = res.maxCapFps ? ` (Max API: ${res.maxCapFps} FPS)` : '';
    document.getElementById('camCapsInfo').textContent =
      `Strumień: ${res.settings.width}x${res.settings.height} @ ${res.settings.frameRate || '?'} FPS${capText}`;
    updateStatusHeader('Kamera gotowa — skalibruj pustą bramkę', 'text-slate-300', 'bg-sky-400');
  } else {
    document.getElementById('camCapsInfo').textContent = `Błąd: ${res.error}`;
    updateStatusHeader('Brak kamery — wgraj wideo w Ustawieniach', 'text-rose-400', 'bg-rose-500');
  }
}

// Frame callback from Vision Engine
engine.startLoop(({ nowPerf, motionPercent, measuredFps }) => {
  // Update live HUD diagnostics
  document.getElementById('liveFpsBadge').textContent =
    `${measuredFps} FPS (cel: ${engine.targetFps})`;
  document.getElementById('liveFpsBadge').className =
    measuredFps >= 50
      ? 'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono font-black text-[11px]'
      : 'px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-mono font-black text-[11px]';

  document.getElementById('motionPercentLabel').textContent = `${motionPercent.toFixed(1)}%`;
  document.getElementById('motionBar').style.width =
    `${Math.min(100, (motionPercent / engine.triggerAreaPercent) * 100)}%`;

  // Update main clock
  if (state.status === 'running') {
    const currentLapMs = nowPerf - state.lastPassPerfMs;
    const totalMs = nowPerf - state.raceStartPerfMs;
    document.getElementById('currentLapDisplay').textContent = formatMs(currentLapMs);
    document.getElementById('totalTimeDisplay').textContent = formatMs(totalMs);
  }

  const inCooldown =
    state.status === 'running' && (nowPerf - state.lastPassPerfMs) < state.minLapSec * 1000;
  const isArmed =
    state.status === 'armed_wait_start' || (state.status === 'running' && !inCooldown);
  const triggered = isArmed && motionPercent >= engine.triggerAreaPercent;

  // Cooldown bar
  const cdBadge = document.getElementById('cooldownBadge');
  if (inCooldown) {
    const left = (state.minLapSec * 1000 - (nowPerf - state.lastPassPerfMs)) / 1000;
    cdBadge.textContent = `Blokada bramki: ${left.toFixed(1)} s`;
    cdBadge.classList.remove('hidden');
  } else {
    cdBadge.classList.add('hidden');
  }

  engine.drawOverlay(isArmed, triggered, inCooldown);

  if (triggered) {
    handleGatePass(nowPerf);
  }
});

function handleGatePass(nowPerf) {
  if (state.status === 'armed_wait_start') {
    // Fly-by start!
    state.status = 'running';
    state.raceStartPerfMs = nowPerf;
    state.lastPassPerfMs = nowPerf;
    playTone(1320, 180, 'triangle', 0.3);
    speakText('Start!', state.voiceEnabled);
    updateStatusHeader('LOT W TOKU — BRAMKA AKTYWNA', 'text-emerald-400', 'bg-emerald-400 animate-ping');
    return;
  }

  if (state.status === 'running') {
    const lapMs = nowPerf - state.lastPassPerfMs;
    const totalMs = nowPerf - state.raceStartPerfMs;
    state.lastPassPerfMs = nowPerf;

    const lapNum = state.laps.length + 1;
    const isBest = lapMs < state.bestLapMs;
    if (isBest) state.bestLapMs = lapMs;

    const lapObj = {
      lapNum,
      lapMs,
      totalMs,
      isBest,
      frames: [],
      aiFrameIdx: 0,
      selectedFrameIdx: 0
    };

    engine.captureSnapshotWithPostFrames(lapObj, state.raceStartPerfMs, 6);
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
    const row = document.createElement('div');
    row.className = 'bg-slate-950 border border-slate-800 rounded-2xl p-3 flex items-center justify-between gap-3';
    row.innerHTML = `
      <div>
        <div class="flex items-center gap-2">
          <span class="text-[11px] font-black px-2 py-0.5 rounded bg-orange-500/20 text-orange-300 uppercase">
            OKR. ${lap.lapNum}
          </span>
          ${lap.isBest ? '<span class="text-[10px] font-black px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 uppercase">BEST</span>' : ''}
          <span class="text-[11px] text-slate-400 tabular-nums">Suma: ${formatMs(lap.totalMs)}</span>
        </div>
        <div class="text-2xl font-black text-white tabular-nums mt-0.5">
          ${formatMs(lap.lapMs)}
        </div>
      </div>
      <button data-lap-idx="${idx}" class="view-frame-btn px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-xs font-extrabold uppercase ${!engine.bufferEnabled ? 'opacity-40' : ''}">
        Klatki
      </button>
    `;
    container.appendChild(row);
  });

  container.querySelectorAll('.view-frame-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-lap-idx'));
      openFrameModal(state.laps[idx]);
    });
  });
}

// Photo-Finish Modal (renders raw ImageData directly to canvas)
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

// Controls
let countdownTimer = null;
function resetSession() {
  if (countdownTimer) clearInterval(countdownTimer);
  state.status = 'idle';
  state.laps = [];
  state.bestLapMs = Infinity;
  document.getElementById('currentLapDisplay').textContent = '00.00 s';
  document.getElementById('totalTimeDisplay').textContent = '00.00 s';
  document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
  updateStatsUI();
  renderLapsList();
  updateStatusHeader('Gotowy — skalibruj pustą bramkę', 'text-slate-400', 'bg-slate-500');
}

let calTimer = null;
const calibrateBgBtn = document.getElementById('calibrateBgBtn');

function cancelCalibrationCountdown() {
  if (calTimer) {
    clearInterval(calTimer);
    calTimer = null;
  }
  calibrateBgBtn.textContent = 'Skalibruj pustą bramkę (Opóźnienie 5 s)';
}

calibrateBgBtn.addEventListener('click', () => {
  if (calTimer) {
    cancelCalibrationCountdown();
    updateStatusHeader('Anulowano kalibrację tła', 'text-slate-400', 'bg-slate-500');
    return;
  }

  let sec = 5;
  calibrateBgBtn.textContent = `ODEJDŹ OD BRAMKI... (${sec} s) — Kliknij, by anulować`;
  updateStatusHeader(`Kalibracja tła za ${sec} s...`, 'text-amber-400', 'bg-amber-400');
  playTone(520, 70, 'sine', 0.2);

  calTimer = setInterval(() => {
    sec--;
    if (sec > 0) {
      calibrateBgBtn.textContent = `ODEJDŹ OD BRAMKI... (${sec} s) — Kliknij, by anulować`;
      updateStatusHeader(`Kalibracja tła za ${sec} s...`, 'text-amber-400', 'bg-amber-400');
      playTone(520, 70, 'sine', 0.2);
    } else {
      cancelCalibrationCountdown();
      if (engine.calibrateBackground()) {
        playTone(880, 90, 'triangle', 0.25);
        setTimeout(() => playTone(1174, 140, 'triangle', 0.25), 100);
        speakText('Tło zapisane', state.voiceEnabled);
        updateStatusHeader('Zapisano tło pustej bramki', 'text-sky-400', 'bg-sky-400');
      }
    }
  }, 1000);
});

document.getElementById('armGateBtn').addEventListener('click', () => {
  if (state.status === 'running' || state.status === 'armed_wait_start') {
    // Stop current session
    state.status = 'finished';
    document.getElementById('armGateBtn').textContent = 'UZBRÓJ BRAMKĘ (START)';
    updateStatusHeader('Sesja zatrzymana', 'text-amber-400', 'bg-amber-400');
    return;
  }

  resetSession();
  cancelCalibrationCountdown();
  if (!engine.bgLuma) {
    engine.calibrateBackground();
  }

  if (state.mode === 'flyby') {
    state.status = 'armed_wait_start';
    document.getElementById('armGateBtn').textContent = 'ZATRZYMAJ SESJĘ';
    playTone(880, 120, 'sine', 0.25);
    speakText('Bramka uzbrojona. Leć!', state.voiceEnabled);
    updateStatusHeader('UZBROJONA — CZEKAM NA 1. PRZELOT', 'text-orange-400', 'bg-orange-400 animate-ping');
  } else {
    // Countdown start (3..2..1..GO)
    state.status = 'countdown';
    document.getElementById('armGateBtn').textContent = 'ANULUJ';
    let sec = 3;
    updateStatusHeader(`ODLICZANIE: ${sec}...`, 'text-amber-400', 'bg-amber-400');
    playTone(600, 120, 'sine', 0.25);
    speakText('Trzy', state.voiceEnabled);

    countdownTimer = setInterval(() => {
      sec--;
      if (sec > 0) {
        updateStatusHeader(`ODLICZANIE: ${sec}...`, 'text-amber-400', 'bg-amber-400');
        playTone(600, 120, 'sine', 0.25);
        speakText(sec === 2 ? 'Dwa' : 'Jeden', state.voiceEnabled);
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
      }
    }, 1000);
  }
});

document.getElementById('resetBtn').addEventListener('click', resetSession);

document.getElementById('manualPassBtn').addEventListener('click', () => {
  if (state.status === 'armed_wait_start' || state.status === 'running') {
    handleGatePass(performance.now());
  }
});

// Start mode & Target laps buttons
document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.mode = btn.getAttribute('data-mode');
    document.querySelectorAll('.mode-btn').forEach((b) => {
      b.className = 'mode-btn py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white';
    });
    btn.className = 'mode-btn py-2 rounded-xl text-xs font-black uppercase bg-orange-500 text-slate-950';
  });
});

document.querySelectorAll('.laps-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.targetLaps = Number(btn.getAttribute('data-laps'));
    document.querySelectorAll('.laps-btn').forEach((b) => {
      b.className = 'laps-btn py-2 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white';
    });
    btn.className = 'laps-btn py-2 rounded-xl text-xs font-black uppercase bg-sky-500 text-slate-950';
    updateStatsUI();
  });
});

// Settings Modal & Live FPS Tester
const settingsModal = document.getElementById('settingsModal');
document.getElementById('openSettingsBtn').addEventListener('click', () => settingsModal.classList.remove('hidden'));
document.getElementById('closeSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));
document.getElementById('doneSettingsBtn').addEventListener('click', () => settingsModal.classList.add('hidden'));

document.querySelectorAll('.fps-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    engine.targetFps = Number(btn.getAttribute('data-fps'));
    document.querySelectorAll('.fps-btn').forEach((b) => {
      b.className = 'fps-btn py-2.5 rounded-xl text-xs font-bold text-slate-400 hover:text-white';
    });
    btn.className = 'fps-btn py-2.5 rounded-xl text-xs font-black bg-orange-500 text-slate-950';
    await applyCameraConfig();
  });
});

document.getElementById('resSelect').addEventListener('change', async (e) => {
  engine.targetRes = e.target.value;
  await applyCameraConfig();
});

document.getElementById('switchCamBtn').addEventListener('click', async () => {
  engine.facingMode = engine.facingMode === 'environment' ? 'user' : 'environment';
  await applyCameraConfig();
});

document.getElementById('videoUploadInput').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  engine.loadTestVideo(file);
  settingsModal.classList.add('hidden');
});

// Sliders
const bindSlider = (id, valId, suffix, onChange) => {
  const el = document.getElementById(id);
  const out = document.getElementById(valId);
  el.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    out.textContent = `${v}${suffix}`;
    onChange(v);
  });
};

bindSlider('threshAreaSlider', 'threshAreaVal', '%', (v) => {
  engine.triggerAreaPercent = v;
  document.getElementById('threshHudLabel').textContent = `${v.toFixed(1)}%`;
});
bindSlider('pixelDiffSlider', 'pixelDiffVal', '', (v) => { engine.pixelDiffThreshold = v; });
bindSlider('minLapSlider', 'minLapVal', ' s', (v) => { state.minLapSec = v; });
bindSlider('roiXSlider', 'roiXVal', '%', (v) => { engine.roi.x = v; });
bindSlider('roiYSlider', 'roiYVal', '%', (v) => { engine.roi.y = v; });
bindSlider('roiWSlider', 'roiWVal', '%', (v) => { engine.roi.w = v; });
bindSlider('roiHSlider', 'roiHVal', '%', (v) => { engine.roi.h = v; });

document.getElementById('voiceToggle').addEventListener('change', (e) => { state.voiceEnabled = e.target.checked; });
document.getElementById('autoAdaptToggle').addEventListener('change', (e) => { engine.autoAdaptBg = e.target.checked; });
document.getElementById('bufferToggle').addEventListener('change', (e) => {
  engine.bufferEnabled = e.target.checked;
  if (!engine.bufferEnabled) engine.ringBuffer = [];
});

// Start camera on load
applyCameraConfig();
