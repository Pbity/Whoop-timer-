let audioCtx = null;

function ensureAudio() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) audioCtx = new AudioContextClass();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
}

export function playTone(freq = 880, durationMs = 120, type = 'sine', volume = 0.25) {
  ensureAudio();
  if (!audioCtx) return;
  try {
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(volume, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + durationMs / 1000);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + durationMs / 1000);
  } catch (e) {}
}

export function playLapBeep(isBest = false) {
  if (isBest) {
    playTone(1046, 90, 'triangle', 0.3);
    setTimeout(() => playTone(1568, 160, 'triangle', 0.3), 100);
  } else {
    playTone(1174, 140, 'sine', 0.28);
  }
}

export function playRaceFinishTone() {
  playTone(880, 100, 'square', 0.2);
  setTimeout(() => playTone(1174, 100, 'square', 0.2), 110);
  setTimeout(() => playTone(1760, 280, 'square', 0.25), 220);
}

export function speakText(text, enabled = true) {
  if (!enabled || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'pl-PL';
    utter.rate = 1.15;
    utter.pitch = 1.0;
    window.speechSynthesis.speak(utter);
  } catch (e) {}
}
