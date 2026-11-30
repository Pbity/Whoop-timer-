export class GateVisionEngine {
  constructor(videoEl, overlayCanvas) {
    this.video = videoEl;
    this.overlay = overlayCanvas;
    this.overlayCtx = overlayCanvas.getContext('2d');

    // Offscreen processing canvas (low-res for ultra-fast high-FPS analysis)
    this.procW = 240;
    this.procH = 135;
    this.procCanvas = document.createElement('canvas');
    this.procCanvas.width = this.procW;
    this.procCanvas.height = this.procH;
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true });

    this.bgLuma = null; // Float32Array storing background luminance inside full proc frame
    this.facingMode = 'environment';
    this.targetFps = 60;
    this.targetRes = '640x480';

    // ROI in percentages (0..100)
    this.roi = { x: 15, y: 15, w: 70, h: 70 };
    this.pixelDiffThreshold = 28; // Luma delta per pixel (0..255)
    this.triggerAreaPercent = 4.5; // % of pixels in ROI that must change
    this.autoAdaptBg = true;
    this.bufferEnabled = true;

    // Fast raw ImageData ring buffer (zero JPEG encoding overhead during flight!)
    this.ringBuffer = [];
    this.maxBufferFrames = 24;

    // Diagnostics
    this.streamSettings = { width: 0, height: 0, frameRate: 0 };
    this.maxCapFps = null;
    this.measuredFps = 0;
    this.frameTimestamps = [];
    this.lastMotionPercent = 0;
    this.lastFramePerfMs = 0;

    this.onFrameProcessed = null;
    this.running = false;
    this.useRVFC = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  }

  parseRes(resStr) {
    const [w, h] = resStr.split('x').map(Number);
    return { width: w || 640, height: h || 480 };
  }

  async startCamera() {
    if (this.video.srcObject) {
      this.video.srcObject.getTracks().forEach((t) => t.stop());
    }
    const { width, height } = this.parseRes(this.targetRes);

    const constraints = {
      video: {
        facingMode: this.facingMode,
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: this.targetFps, min: 15 }
      },
      audio: false
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.video.srcObject = stream;
      this.video.loop = false;
      await this.video.play();

      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      this.streamSettings = {
        width: settings.width || this.video.videoWidth,
        height: settings.height || this.video.videoHeight,
        frameRate: settings.frameRate ? Number(settings.frameRate.toFixed(1)) : 0
      };

      if (track.getCapabilities) {
        const caps = track.getCapabilities();
        this.maxCapFps = caps && caps.frameRate ? caps.frameRate.max : null;
      } else {
        this.maxCapFps = null;
      }

      this.bgLuma = null;
      this.ringBuffer = [];
      this.frameTimestamps = [];
      return { ok: true, settings: this.streamSettings, maxCapFps: this.maxCapFps };
    } catch (err) {
      return { ok: false, error: err.message || 'Brak dostępu do kamery' };
    }
  }

  loadTestVideo(file) {
    if (this.video.srcObject) {
      this.video.srcObject.getTracks().forEach((t) => t.stop());
      this.video.srcObject = null;
    }
    this.video.src = URL.createObjectURL(file);
    this.video.loop = true;
    this.video.muted = true;
    this.video.play();
    this.bgLuma = null;
    this.ringBuffer = [];
  }

  calibrateBackground() {
    if (this.video.readyState < 2) return false;
    this.procCtx.drawImage(this.video, 0, 0, this.procW, this.procH);
    const img = this.procCtx.getImageData(0, 0, this.procW, this.procH).data;
    const size = this.procW * this.procH;
    this.bgLuma = new Float32Array(size);
    for (let i = 0, p = 0; i < img.length; i += 4, p++) {
      this.bgLuma[p] = 0.299 * img[i] + 0.587 * img[i + 1] + 0.114 * img[i + 2];
    }
    return true;
  }

  startLoop(callback) {
    this.onFrameProcessed = callback;
    if (this.running) return;
    this.running = true;
    this._scheduleNext();
  }

  _scheduleNext() {
    if (!this.running) return;
    if (this.useRVFC && !this.video.paused && this.video.readyState >= 2) {
      this.video.requestVideoFrameCallback((now) => this._tick(now));
    } else {
      requestAnimationFrame((now) => this._tick(now));
    }
  }

  _tick(nowPerf) {
    if (!this.running) return;

    if (this.video.readyState >= 2 && this.video.videoWidth > 0) {
      // Measure real FPS over 1-second sliding window
      this.frameTimestamps.push(nowPerf);
      while (this.frameTimestamps.length > 0 && nowPerf - this.frameTimestamps[0] > 1000) {
        this.frameTimestamps.shift();
      }
      this.measuredFps = this.frameTimestamps.length;
      this.lastFramePerfMs = nowPerf;

      this.procCtx.drawImage(this.video, 0, 0, this.procW, this.procH);
      const fullImgData = this.procCtx.getImageData(0, 0, this.procW, this.procH);
      const data = fullImgData.data;

      if (!this.bgLuma) {
        this.calibrateBackground();
      }

      const rx = Math.floor((this.roi.x / 100) * this.procW);
      const ry = Math.floor((this.roi.y / 100) * this.procH);
      const rw = Math.max(4, Math.floor((this.roi.w / 100) * this.procW));
      const rh = Math.max(4, Math.floor((this.roi.h / 100) * this.procH));

      const xEnd = Math.min(this.procW, rx + rw);
      const yEnd = Math.min(this.procH, ry + rh);

      let changed = 0;
      let sampled = 0;
      const thresh = this.pixelDiffThreshold;

      // Sample every 2nd pixel in X and Y for ultra-low CPU usage at 60-240 FPS
      for (let y = ry; y < yEnd; y += 2) {
        const rowOffset = y * this.procW;
        for (let x = rx; x < xEnd; x += 2) {
          const p = rowOffset + x;
          const i = p * 4;
          const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          const diff = Math.abs(luma - this.bgLuma[p]);
          if (diff >= thresh) {
            changed++;
          }
          sampled++;
        }
      }

      const motionPercent = sampled > 0 ? (changed / sampled) * 100 : 0;
      this.lastMotionPercent = motionPercent;

      // Slow background adaptation when gate is quiet (compensates for drifting light)
      if (this.autoAdaptBg && motionPercent < this.triggerAreaPercent * 0.4) {
        const alpha = 0.015;
        for (let y = ry; y < yEnd; y += 2) {
          const rowOffset = y * this.procW;
          for (let x = rx; x < xEnd; x += 2) {
            const p = rowOffset + x;
            const i = p * 4;
            const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            this.bgLuma[p] = this.bgLuma[p] * (1 - alpha) + luma * alpha;
          }
        }
      }

      // Raw ImageData ring buffer (no JPEG encoding lag!)
      if (this.bufferEnabled) {
        this.ringBuffer.push({
          imageData: fullImgData,
          perfMs: nowPerf,
          motionPercent: Number(motionPercent.toFixed(1))
        });
        if (this.ringBuffer.length > this.maxBufferFrames) {
          this.ringBuffer.shift();
        }
      }

      if (this.onFrameProcessed) {
        this.onFrameProcessed({
          nowPerf,
          motionPercent,
          measuredFps: this.measuredFps,
          rx, ry, rw, rh
        });
      }
    }

    this._scheduleNext();
  }

  drawOverlay(isArmed, isTriggered, isCooldown) {
    if (this.overlay.width !== this.procW) {
      this.overlay.width = this.procW;
      this.overlay.height = this.procH;
    }
    this.overlayCtx.clearRect(0, 0, this.procW, this.procH);

    const rx = Math.floor((this.roi.x / 100) * this.procW);
    const ry = Math.floor((this.roi.y / 100) * this.procH);
    const rw = Math.floor((this.roi.w / 100) * this.procW);
    const rh = Math.floor((this.roi.h / 100) * this.procH);

    let color = '#64748b'; // Idle slate
    if (isTriggered) color = '#10b981'; // Emerald trigger
    else if (isCooldown) color = '#f59e0b'; // Amber dead-time
    else if (isArmed) color = '#f97316'; // Orange armed FPV gate

    this.overlayCtx.strokeStyle = color;
    this.overlayCtx.lineWidth = 2.5;
    this.overlayCtx.strokeRect(rx, ry, rw, rh);

    // Corner crosshairs
    this.overlayCtx.fillStyle = color;
    this.overlayCtx.fillRect(rx - 2, ry - 2, 6, 6);
    this.overlayCtx.fillRect(rx + rw - 4, ry - 2, 6, 6);
    this.overlayCtx.fillRect(rx - 2, ry + rh - 4, 6, 6);
    this.overlayCtx.fillRect(rx + rw - 4, ry + rh - 4, 6, 6);
  }

  captureSnapshotWithPostFrames(lapObj, startTimeMs, postCount = 6) {
    if (!this.bufferEnabled) return;
    lapObj.frames = this.ringBuffer.map((f) => ({
      imageData: f.imageData,
      elapsedMs: Math.max(0, f.perfMs - startTimeMs),
      motionPercent: f.motionPercent
    }));
    lapObj.aiFrameIdx = Math.max(0, lapObj.frames.length - 1);
    lapObj.selectedFrameIdx = lapObj.aiFrameIdx;

    let collected = 0;
    const captureNext = () => {
      if (collected >= postCount || this.video.readyState < 2) return;
      this.procCtx.drawImage(this.video, 0, 0, this.procW, this.procH);
      const img = this.procCtx.getImageData(0, 0, this.procW, this.procH);
      lapObj.frames.push({
        imageData: img,
        elapsedMs: Math.max(0, performance.now() - startTimeMs),
        motionPercent: Number(this.lastMotionPercent.toFixed(1))
      });
      collected++;
      setTimeout(captureNext, Math.max(16, Math.round(1000 / Math.max(30, this.measuredFps))));
    };
    setTimeout(captureNext, 20);
  }
}
