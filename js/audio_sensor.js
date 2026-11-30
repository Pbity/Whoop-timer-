export class AcousticWhoopSensor {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.analyser = null;
    this.freqData = null;
    this.running = false;
    this.intervalId = null;

    // Whoop 65mm motor band (Hz)
    this.minFreqHz = 1800;
    this.maxFreqHz = 6200;
    this.binStart = 0;
    this.binEnd = 0;

    // Detection parameters
    this.threshold = 35; // 0..100 normalized band energy above noise floor
    this.noiseFloor = 8;
    this.currentLevel = 0; // 0..100
    this.windowDurationMs = 450; // How long audio keeps the fusion gate window open
    this.lastAboveThreshMs = 0;

    // Rolling high-res energy buffer (10ms steps, ~300ms history) for peak timestamping
    this.history = [];
    this.maxHistoryMs = 300;

    // Pure-audio peak tracker
    this.inPeak = false;
    this.peakLevel = 0;
    this.peakPerfMs = 0;
    this.onAudioLevel = null;
    this.onAudioPeak = null;
  }

  async start() {
    if (this.running) return { ok: true };
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        },
        video: false
      });
      this.stream = stream;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }

      const source = this.ctx.createMediaStreamSource(stream);

      // Bandpass filter centered around 3.5 kHz to isolate brushless whoop whine & reject voice
      const bandpass = this.ctx.createBiquadFilter();
      bandpass.type = 'bandpass';
      bandpass.frequency.value = 3500;
      bandpass.Q.value = 0.7;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.25;

      source.connect(bandpass);
      bandpass.connect(this.analyser);

      const sampleRate = this.ctx.sampleRate || 48000;
      const binHz = sampleRate / this.analyser.fftSize;
      this.binStart = Math.max(1, Math.floor(this.minFreqHz / binHz));
      this.binEnd = Math.min(this.analyser.frequencyBinCount - 1, Math.ceil(this.maxFreqHz / binHz));
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

      this.running = true;
      this.history = [];
      this.inPeak = false;
      this.intervalId = setInterval(() => this._sample(), 10); // 100 Hz sampling (~10ms resolution)
      return { ok: true, sampleRate };
    } catch (err) {
      return { ok: false, error: err.message || 'Brak dostępu do mikrofonu' };
    }
  }

  stop() {
    this.running = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.currentLevel = 0;
    this.history = [];
    this.inPeak = false;
  }

  calibrateNoiseFloor() {
    if (!this.running || this.history.length === 0) return false;
    const recent = this.history.slice(-15);
    const avg = recent.reduce((sum, x) => sum + x.raw, 0) / recent.length;
    this.noiseFloor = Math.max(2, avg + 3);
    return true;
  }

  _sample() {
    if (!this.running || !this.analyser) return;
    const nowPerf = performance.now();
    this.analyser.getByteFrequencyData(this.freqData);

    let sum = 0;
    let count = 0;
    for (let i = this.binStart; i <= this.binEnd; i++) {
      sum += this.freqData[i];
      count++;
    }
    const avgByte = count > 0 ? sum / count : 0; // 0..255
    const rawPercent = (avgByte / 255) * 100;

    // Very slow ambient noise floor tracking when quiet
    if (rawPercent < this.noiseFloor + this.threshold * 0.35) {
      this.noiseFloor = this.noiseFloor * 0.992 + rawPercent * 0.008;
    }

    const level = Math.max(0, Math.min(100, (rawPercent - this.noiseFloor) * 1.6));
    this.currentLevel = level;

    this.history.push({ perfMs: nowPerf, level, raw: rawPercent });
    while (this.history.length > 0 && nowPerf - this.history[0].perfMs > this.maxHistoryMs) {
      this.history.shift();
    }

    const isAbove = level >= this.threshold;
    if (isAbove) {
      this.lastAboveThreshMs = nowPerf;
      if (!this.inPeak) {
        this.inPeak = true;
        this.peakLevel = level;
        this.peakPerfMs = nowPerf;
      } else if (level > this.peakLevel) {
        this.peakLevel = level;
        this.peakPerfMs = nowPerf;
      }
    } else if (this.inPeak) {
      // Wait 45ms after peak to confirm drone is moving away, then emit exact peak timestamp
      if (nowPerf - this.peakPerfMs >= 45) {
        const peakTs = this.peakPerfMs;
        const peakVal = this.peakLevel;
        this.inPeak = false;
        this.peakLevel = 0;
        if (this.onAudioPeak) {
          this.onAudioPeak({ peakPerfMs: peakTs, peakLevel: peakVal });
        }
      }
    }

    if (this.onAudioLevel) {
      this.onAudioLevel({
        nowPerf,
        level,
        windowOpen: this.isFusionWindowOpen(nowPerf)
      });
    }
  }

  isFusionWindowOpen(nowPerf = performance.now()) {
    return this.running && (nowPerf - this.lastAboveThreshMs <= this.windowDurationMs);
  }

  // Returns timestamp of highest whoop sound energy within last lookbackMs (for sub-frame fusion accuracy)
  getRecentPeakTimestamp(nowPerf, lookbackMs = 180) {
    let bestLevel = -1;
    let bestMs = nowPerf;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const item = this.history[i];
      if (nowPerf - item.perfMs > lookbackMs) break;
      if (item.level > bestLevel) {
        bestLevel = item.level;
        bestMs = item.perfMs;
      }
    }
    return bestLevel >= this.threshold * 0.5 ? bestMs : nowPerf;
  }
}
