import { GateVisionEngine } from './vision.js';
import { playTone, playLapBeep, playRaceFinishTone, speakText } from './audio.js';
import { RemoteLink } from './remote.js';

const video = document.getElementById('cameraVideo');
const overlay = document.getElementById('overlayCanvas');
const engine = new GateVisionEngine(video, overlay);
const remote = new RemoteLink();

const state = {
  role: 'gate', // 'gate' (Telefon przy bramce) | 'console' (Laptop / Pilot)
  mode: 'flyby', // 'flyby' | 'countdown'
  targetLaps: 0,
  minLapSec: 3.0,
  voiceEnabled: true,

  status: 'idle', // 'idle' | 'countdown' | 'armed_wait_start' | 'running' | 'finished'
  raceStartPerfMs: 0,
  lastPassPerfMs: 0,
  laps: [],
  bestLapMs: Infinity,
  editingLap: null,

  // Remote gate telemetry shown on Console (Laptop)
  remoteGateFps: 0,
  remoteGateStatusText: 'Oczekiwanie na bramkę...'
};

// PWA Service Worker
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
  if (state.role === 'console') return;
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

function broadcastStateToConsole(eventType = 'STATE_SYNC', extra = {}) {
  if (state.role !== 'gate' || !remote.connected) return;
  remote.send({
    type: eventType,
    status: state.status,
    mode: state.mode,
    targetLaps: state.targetLaps,
    laps: state.laps.map((l) => ({
      lapNum: l.lapNum,
      lapMs: l.lapMs,
      totalMs: l.totalMs,
      isBest: l.isBest
    })),
    bestLapMs: state.bestLapMs < Infinity ? state.bestLapMs : null,
    fps: engine.measuredFps,
    elapsedCurrentMs: state.status === 'running' ? Math.max(0, performance.now() - state.lastPassPerfMs) : 0,
    elapsedTotalMs: state.status === 'running' ? Math.max(0, performance.now() - state.raceStartPerfMs) : 0,
    ...extra
  });
}

// Vision & Timer loop
engine.startLoop(({ nowPerf, motionPercent, measuredFps }) => {
  if (state.role === 'gate') {
    document.getElementById('liveFpsBadge').textContent = `${measuredFps} FPS (cel: ${engine.targetFps})`;
    document.getElementById('liveFpsBadge').className =
      measuredFps >= 28
        ? 'px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono font-black text-[11px]'
        : 'px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 font-mono font-black text-[11px]';

    document.getElementById('motionPercentLabel').textContent = `${motionPercent.toFixed(1)}%`;
    document.getElementById('motionBar').style.width =
      `${Math.min(100, (motionPercent / engine.triggerAreaPercent) * 100)}%`;
  }

  if (state.status === 'running') {
    const currentLapMs = nowPerf - state.lastPassPerfMs;
    const totalMs = nowPerf - state.raceStartPerfMs;
    document.getElementById('currentLapDisplay').textContent = formatMs(currentLapMs);
    document.getElementById('totalTimeDisplay').textContent = formatMs(totalMs);
  }

  if (state.role !== 'gate') return;

  const inCooldown =
    state.status === 'running' && (nowPerf - state.lastPassPerfMs) < state.minLapSec * 1000;
  const isArmed =
    state.status === 'armed_wait_start' || (state.status === 'running' && !inCooldown);
  const triggered = isArmed && motionPercent >= engine.triggerAreaPercent;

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
    state.status = 'running';
    state.raceStartPerfMs = nowPerf;
    state.lastPassPerfMs = nowPerf;
    playTone(1320, 180, 'triangle', 0.3);
    speakText('Start!', state.voiceEnabled);
    updateStatusHeader('LOT W TOKU — BRAMKA AKTYWNA', 'text-emerald-400', 'bg-emerald-400 animate-ping');
    broadcastStateToConsole('RACE_STARTED');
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
    broadcastStateToConsole(isRaceDone ? 'RACE_FINISHED' : 'LAP_RECORDED', { lastLapMs: lapMs, lastLapNum: lapNum, lastIsBest: isBest });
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
      ${hasFrames ? `
        <button data-lap-idx="${idx}" class="view-frame-btn px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-xs font-extrabold uppercase">
          Klatki
        </button>
      ` : '<span class="text-[10px] text-slate-500 uppercase font-bold">Zdalnie</span>'}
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

// Calibration & Race Controls
let countdownTimer = null;
let calTimer = null;
const calibrateBgBtn = document.getElementById('calibrateBgBtn');

function cancelCalibrationCountdown() {
  if (calTimer) {
    clearInterval(calTimer);
    calTimer = null;
  }
  calibrateBgBtn.textContent = 'Skalibruj pustą bramkę (Opóźnienie 5 s)';
}

function triggerCalibrationLocal() {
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
        broadcastStateToConsole('BG_CALIBRATED');
      }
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
    state.role === 'console' ? 'Konsola gotowa (Zdalne sterowanie)' : 'Gotowy — skalibruj pustą bramkę',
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
  if (!engine.bgLuma && state.role === 'gate') {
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

// UI Button Actions (Smart routing: Gate executes locally, Console sends MQTT command!)
calibrateBgBtn.addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({ type: 'CMD_CALIBRATE_BG' });
    updateStatusHeader('Wysłano polecenie kalibracji tła do bramki...', 'text-amber-400', 'bg-amber-400');
  } else {
    triggerCalibrationLocal();
  }
});

document.getElementById('armGateBtn').addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({
      type: 'CMD_ARM_OR_STOP',
      mode: state.mode,
      targetLaps: state.targetLaps
    });
  } else {
    armOrStopGateLocal();
  }
});

document.getElementById('resetBtn').addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({ type: 'CMD_RESET' });
  }
  resetSessionLocal();
});

document.getElementById('manualPassBtn').addEventListener('click', () => {
  if (state.role === 'console') {
    remote.send({ type: 'CMD_MANUAL_PASS' });
  } else if (state.status === 'armed_wait_start' || state.status === 'running') {
    handleGatePass(performance.now());
  }
});

// Role Switching (Telefon Bramka vs Laptop Konsola)
function applyRoleUI(role) {
  state.role = role;
  const camSection = document.getElementById('cameraSection');
  const consoleBanner = document.getElementById('consoleModeBanner');
  const gateBtn = document.getElementById('roleGateBtn');
  const consoleBtn = document.getElementById('roleConsoleBtn');

  if (role === 'console') {
    engine.stopCamera();
    camSection.classList.add('hidden');
    consoleBanner.classList.remove('hidden');
    consoleBtn.className = 'py-2.5 rounded-xl text-xs font-black uppercase bg-indigo-500 text-white transition';
    gateBtn.className = 'py-2.5 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white transition';
    updateStatusHeader('Tryb Konsoli (Laptop) — połącz z pokojem bramki', 'text-indigo-300', 'bg-indigo-400');
  } else {
    camSection.classList.remove('hidden');
    consoleBanner.classList.add('hidden');
    gateBtn.className = 'py-2.5 rounded-xl text-xs font-black uppercase bg-orange-500 text-slate-950 transition';
    consoleBtn.className = 'py-2.5 rounded-xl text-xs font-bold uppercase text-slate-400 hover:text-white transition';
    applyCameraConfig();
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
    (status, room) => {
      if (status === 'connecting') {
        statusEl.textContent = `Łączenie z #${room}...`;
        statusEl.className = 'text-amber-400 font-bold text-xs';
      } else if (status === 'connected') {
        statusEl.textContent = `Połączono: Pokój #${room}`;
        statusEl.className = 'text-emerald-400 font-bold text-xs';
        if (state.role === 'console') {
          remote.send({ type: 'CMD_REQUEST_STATE' });
        } else {
          broadcastStateToConsole('STATE_SYNC');
        }
      } else {
        statusEl.textContent = 'Rozłączono';
        statusEl.className = 'text-rose-400 font-bold text-xs';
      }
    },
    (msg) => handleRemoteMessage(msg)
  );
});

function handleRemoteMessage(msg) {
  // 1. Messages received by PHONE GATE from LAPTOP CONSOLE
  if (state.role === 'gate') {
    if (msg.type === 'CMD_REQUEST_STATE') {
      broadcastStateToConsole('STATE_SYNC');
    } else if (msg.type === 'CMD_CALIBRATE_BG') {
      triggerCalibrationLocal();
    } else if (msg.type === 'CMD_ARM_OR_STOP') {
      if (msg.mode) setModeUI(msg.mode);
      if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);
      armOrStopGateLocal();
    } else if (msg.type === 'CMD_RESET') {
      resetSessionLocal();
    } else if (msg.type === 'CMD_MANUAL_PASS') {
      if (state.status === 'armed_wait_start' || state.status === 'running') {
        handleGatePass(performance.now());
      }
    } else if (msg.type === 'CMD_SET_CONFIG') {
      if (msg.mode) setModeUI(msg.mode);
      if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);
    }
    return;
  }

  // 2. Messages received by LAPTOP CONSOLE from PHONE GATE
  if (state.role === 'console') {
    if (msg.mode) setModeUI(msg.mode);
    if (typeof msg.targetLaps === 'number') setLapsUI(msg.targetLaps);

    if (typeof msg.fps === 'number') {
      document.getElementById('consoleGateFps').textContent = `${msg.fps} FPS`;
    }

    if (msg.type === 'BG_CALIBRATED') {
      playTone(880, 90, 'triangle', 0.2);
      updateStatusHeader('Bramka (Telefon): Tło skalibrowane!', 'text-sky-400', 'bg-sky-400');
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

    // Sync state & laps
    state.status = msg.status || 'idle';
    state.laps = msg.laps || [];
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
  const rows = [['Okrążenie', 'Czas okrążenia (s)', 'Czas łączny (s)', 'Rekord']];
  [...state.laps].reverse().forEach((l) => {
    rows.push([
      l.lapNum,
      (l.lapMs / 1000).toFixed(2),
      (l.totalMs / 1000).toFixed(2),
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

// Mode & Laps UI helpers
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

// Start in Gate mode by default
applyCameraConfig();
