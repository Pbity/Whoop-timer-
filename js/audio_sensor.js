export class AcousticWhoopSensor {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.analyser = null;
    this.freqData = null;
    this.running = false;
    this.intervalId = null;

    this.minFreqHz = 1800;
    this.maxFreqHz = 6500;
    this.binStart = 0;
    this.binEnd = 0;
    this.totalBinEnd = 0;

    this.motorProfile = null;
    this.transientRejectEnabled = true;

    this.threshold = 35;
    this.noiseFloor = 8;
    this.currentLevel = 0;
    this.currentTonality = 1.0;
    this.windowDurationMs = 450;
    this.lastAboveThreshMs = 0;

    this.history = [];
    this.maxHistoryMs = 300;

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
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.2;

      source.connect(this.analyser);

      this._recomputeBins();
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

      this.running = true;
      this.history = [];
      this.inPeak = false;
      this.intervalId = setInterval(() => this._sample(), 10);
      return { ok: true, sampleRate: this.ctx.sampleRate || 48000 };
    } catch (err) {
      return { ok: false, error: err.message || 'Brak dostępu do mikrofonu' };
    }
  }

  setFrequencyBand(minHz, maxHz) {
    const lo = Math.max(200, Math.min(12000, Number(minHz) || 1800));
    const hi = Math.max(lo + 400, Math.min(18000, Number(maxHz) || 6500));
    this.minFreqHz = lo;
    this.maxFreqHz = hi;
    this._recomputeBins();
  }

  _recomputeBins() {
    if (!this.analyser) return;
    const sampleRate = this.ctx ? (this.ctx.sampleRate || 48000) : 48000;
    const binHz = sampleRate / this.analyser.fftSize;
    this.binStart = Math.max(1, Math.floor(this.minFreqHz / binHz));
    this.binEnd = Math.min(this.analyser.frequencyBinCount - 1, Math.ceil(this.maxFreqHz / binHz));
    this.totalBinEnd = Math.min(this.analyser.frequencyBinCount - 1, Math.ceil(14000 / binHz));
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
    this.noiseFloor = Math.max(1, avg + 2);
    return true;
  }

  async calibrateMotorProfile(durationMs = 1500, onProgress = null) {
    if (!this.running) {
      const res = await this.start();
      if (!res.ok) return { ok: false, error: res.error };
    }
    const sampleRate = this.ctx ? (this.ctx.sampleRate || 48000) : 48000;
    const binHz = sampleRate / this.analyser.fftSize;
    const scanStart = Math.max(1, Math.floor(800 / binHz));
    const scanEnd = Math.min(this.analyser.frequencyBinCount - 1, Math.ceil(12000 / binHz));

    const binAccum = new Float32Array(this.analyser.frequencyBinCount);
    let samplesTaken = 0;
    const startTs = performance.now();

    return new Promise((resolve) => {
      const step = () => {
        if (!this.running || !this.analyser) {
          resolve({ ok: false, error: 'Sensor zatrzymany' });
          return;
        }
        this.analyser.getByteFrequencyData(this.freqData);
        for (let i = scanStart; i <= scanEnd; i++) {
          binAccum[i] += this.freqData[i];
        }
        samplesTaken++;

        const elapsed = performance.now() - startTs;
        if (onProgress) {
          onProgress(Math.min(1, elapsed / durationMs));
        }

        if (elapsed < durationMs) {
          setTimeout(step, 25);
        } else {
          if (samplesTaken === 0) {
            resolve({ ok: false, error: 'Brak próbek dźwięku' });
            return;
          }
          let bestBin = scanStart;
          let bestAvg = 0;
          let totalScanSum = 0;
          let scanCount = 0;
          for (let i = scanStart; i <= scanEnd; i++) {
            const avgBin = binAccum[i] / samplesTaken;
            totalScanSum += avgBin;
            scanCount++;
            if (avgBin > bestAvg) {
              bestAvg = avgBin;
              bestBin = i;
            }
          }
          const meanScan = scanCount > 0 ? totalScanSum / scanCount : 1;
          const peakHz = Math.round(bestBin * binHz);

          const suggestedMin = Math.max(1000, Math.round((peakHz - 1600) / 100) * 100);
          const suggestedMax = Math.min(11500, Math.round((peakHz + 1800) / 100) * 100);
          this.setFrequencyBand(suggestedMin, suggestedMax);

          const tonality = meanScan > 0.5 ? Number((bestAvg / meanScan).toFixed(2)) : 1.5;
          this.motorProfile = {
            peakHz,
            minHz: suggestedMin,
            maxHz: suggestedMax,
            referenceRaw: Number(((bestAvg / 255) * 100).toFixed(1)),
            tonality: Math.max(1.1, tonality)
          };

          resolve({ ok: true, profile: this.motorProfile });
        }
      };
      step();
    });
  }

  _sample() {
    if (!this.running || !this.analyser) return;
    const nowPerf = performance.now();
    this.analyser.getByteFrequencyData(this.freqData);

    let bandSum = 0;
    let bandCount = 0;
    let maxBandVal = 0;
    for (let i = this.binStart; i <= this.binEnd; i++) {
      const v = this.freqData[i];
      bandSum += v;
      bandCount++;
      if (v > maxBandVal) maxBandVal = v;
    }

    let wideSum = 0;
    let wideCount = 0;
    for (let i = 1; i <= this.totalBinEnd; i++) {
      wideSum += this.freqData[i];
      wideCount++;
    }

    const avgBand = bandCount > 0 ? bandSum / bandCount : 0;
    const avgWide = wideCount > 0 ? wideSum / wideCount : 1;
    const rawPercent = (avgBand / 255) * 100;

    const peakToWideRatio = avgWide > 1 ? maxBandVal / avgWide : 1.0;
    this.currentTonality = peakToWideRatio;

    let impulsePenalty = 1.0;
    if (this.transientRejectEnabled && this.history.length >= 2) {
      const prev = this.history[this.history.length - 1];
      const deltaJump = rawPercent - prev.raw;
      if (deltaJump > 10 && peakToWideRatio < 1.45) {
        impulsePenalty = 0.2;
      }
      if (this.history.length >= 3) {
        const prev2 = this.history[this.history.length - 2];
        const wasBriefTap = (prev.raw - prev2.raw) > 9 && (rawPercent < prev.raw * 0.75);
        if (wasBriefTap && peakToWideRatio < 1.6) {
          impulsePenalty = 0.25;
        }
      }
    }

    if (rawPercent < this.noiseFloor + this.threshold * 0.35) {
      this.noiseFloor = this.noiseFloor * 0.992 + rawPercent * 0.008;
    }

    const baseLevel = Math.max(0, Math.min(100, (rawPercent - this.noiseFloor) * 1.6 * impulsePenalty));
    this.currentLevel = baseLevel;

    this.history.push({ perfMs: nowPerf, level: baseLevel, raw: rawPercent, tonality: peakToWideRatio });
    while (this.history.length > 0 && nowPerf - this.history[0].perfMs > this.maxHistoryMs) {
      this.history.shift();
    }

    const isAbove = baseLevel >= this.threshold;
    if (isAbove) {
      this.lastAboveThreshMs = nowPerf;
      if (!this.inPeak) {
        this.inPeak = true;
        this.peakLevel = baseLevel;
        this.peakPerfMs = nowPerf;
      } else if (baseLevel > this.peakLevel) {
        this.peakLevel = baseLevel;
        this.peakPerfMs = nowPerf;
      }
    } else if (this.inPeak) {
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
        level: baseLevel,
        tonality: peakToWideRatio,
        windowOpen: this.isFusionWindowOpen(nowPerf)
      });
    }
  }

  isFusionWindowOpen(nowPerf = performance.now()) {
    return this.running && (nowPerf - this.lastAboveThreshMs <= this.windowDurationMs);
  }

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
