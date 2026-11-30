export class GateVisionEngine {
  constructor(videoEl, overlayCanvas) {
    this.video = videoEl;
    this.overlay = overlayCanvas;
    this.overlayCtx = overlayCanvas.getContext('2d');

    this.procW = 96;
    this.procH = 54;
    this.procCanvas = document.createElement('canvas');
    this.procCanvas.width = this.procW;
    this.procCanvas.height = this.procH;
    this.procCtx = this.procCanvas.getContext('2d', { willReadFrequently: true });

    // Dedicated tiny canvas for remote MQTT gate preview snapshots (160x90, ~3KB JPEG)
    this.snapW = 160;
    this.snapH = 90;
    this.snapCanvas = document.createElement('canvas');
    this.snapCanvas.width = this.snapW;
    this.snapCanvas.height = this.snapH;
    this.snapCtx = this.snapCanvas.getContext('2d');

    this.bgLuma = null;
    this.facingMode = 'environment';
    this.targetFps = 30;
    this.targetRes = '640x480';
    this.useWebCodecs = false;
    this.webCodecsSupported = typeof window !== 'undefined' && 'MediaStreamTrackProcessor' in window;
    this.webCodecsReader = null;
    this.webCodecsActive = false;
    this.ycBuf = null;

    this.roi = { x: 15, y: 15, w: 70, h: 70 };
    this.pixelDiffThreshold = 28;
    this.triggerAreaPercent = 2.0;
    this.autoAdaptBg = true;
    this.bufferEnabled = true;

    this.ringBuffer = [];
    this.maxBufferFrames = 30;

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

  stopCamera() {
    this.webCodecsActive = false;
    if (this.webCodecsReader) {
      this.webCodecsReader.cancel().catch(() => {});
      this.webCodecsReader = null;
    }
    if (this.video.srcObject) {
      this.video.srcObject.getTracks().forEach((t) => t.stop());
      this.video.srcObject = null;
    }
    this.video.pause();
    this.measuredFps = 0;
    this.frameTimestamps = [];
  }

  async startCamera() {
    this.stopCamera();
    const { width, height } = this.parseRes(this.targetRes);

    const constraints = {
      video: {
        facingMode: this.facingMode,
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: this.targetFps }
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

      if (this.useWebCodecs && this.webCodecsSupported) {
        this._startWebCodecsLoop(track);
      }

      return {
        ok: true,
        settings: this.streamSettings,
        maxCapFps: this.maxCapFps,
        webCodecsActive: this.webCodecsActive
      };
    } catch (err) {
      return { ok: false, error: err.message || 'Brak dostępu do kamery' };
    }
  }

  capturePreviewJpeg(isArmed = false, isTriggered = false, isCooldown = false, audioWindowOpen = false) {
    if (this.video.readyState < 2 || this.video.videoWidth === 0) return null;
    try {
      this.snapCtx.drawImage(this.video, 0, 0, this.snapW, this.snapH);
      const rx = Math.floor((this.roi.x / 100) * this.snapW);
      const ry = Math.floor((this.roi.y / 100) * this.snapH);
      const rw = Math.floor((this.roi.w / 100) * this.snapW);
      const rh = Math.floor((this.roi.h / 100) * this.snapH);

      let color = '#64748b';
      if (isTriggered) color = '#10b981';
      else if (isCooldown) color = '#f59e0b';
      else if (isArmed && audioWindowOpen) color = '#38bdf8';
      else if (isArmed) color = '#f97316';

      this.snapCtx.strokeStyle = color;
      this.snapCtx.lineWidth = 2;
      this.snapCtx.strokeRect(rx, ry, rw, rh);

      return this.snapCanvas.toDataURL('image/jpeg', 0.45);
    } catch (e) {
      return null;
    }
  }

  _startWebCodecsLoop(track) {
    try {
      const processor = new window.MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      this.webCodecsReader = reader;
      this.webCodecsActive = true;

      const pump = async () => {
        while (this.webCodecsActive) {
          let result;
          try {
            result = await reader.read();
          } catch (e) {
            break;
          }
          if (result.done || !result.value) break;
          const frame = result.value;
          const nowPerf = performance.now();
          try {
            await this._processWebCodecsFrame(frame, nowPerf);
          } catch (e) {
          } finally {
            frame.close();
          }
        }
        this.webCodecsActive = false;
      };
      pump();
    } catch (e) {
      this.webCodecsActive = false;
    }
  }

  async _processWebCodecsFrame(frame, nowPerf) {
    this.frameTimestamps.push(nowPerf);
    while (this.frameTimestamps.length > 0 && nowPerf - this.frameTimestamps[0] > 1000) {
      this.frameTimestamps.shift();
    }
    this.measuredFps = this.frameTimestamps.length;
    this.lastFramePerfMs = nowPerf;

    const fw = frame.codedWidth;
    const fh = frame.codedHeight;
    if (!fw || !fh) return;

    const allocSize = frame.allocationSize();
    if (!this.ycBuf || this.ycBuf.byteLength < allocSize) {
      this.ycBuf = new Uint8Array(allocSize);
    }
    const layout = await frame.copyTo(this.ycBuf);
    const yStride = (layout && layout[0] && layout[0].stride) ? layout[0].stride : fw;
    const yOffset = (layout && layout[0] && layout[0].offset) ? layout[0].offset : 0;

    const size = this.procW * this.procH;
    const isCalibrating = !this.bgLuma;
    if (isCalibrating) {
      this.bgLuma = new Float32Array(size);
    }

    const rx = Math.floor((this.roi.x / 100) * this.procW);
    const ry = Math.floor((this.roi.y / 100) * this.procH);
    const rw = Math.max(4, Math.min(this.procW - rx, Math.floor((this.roi.w / 100) * this.procW)));
    const rh = Math.max(4, Math.min(this.procH - ry, Math.floor((this.roi.h / 100) * this.procH)));

    const stepX = fw / this.procW;
    const stepY = fh / this.procH;

    if (isCalibrating) {
      for (let py = 0; py < this.procH; py++) {
        const sy = Math.min(fh - 1, Math.floor(py * stepY));
        const srcRow = yOffset + sy * yStride;
        const dstRow = py * this.procW;
        for (let px = 0; px < this.procW; px++) {
          const sx = Math.min(fw - 1, Math.floor(px * stepX));
          this.bgLuma[dstRow + px] = this.ycBuf[srcRow + sx];
        }
      }
      return;
    }

    let changed = 0;
    let sampled = 0;
    const thresh = this.pixelDiffThreshold;

    for (let y = 0; y < rh; y++) {
      const py = ry + y;
      const sy = Math.min(fh - 1, Math.floor(py * stepY));
      const srcRow = yOffset + sy * yStride;
      const bgRow = py * this.procW;
      for (let x = 0; x < rw; x++) {
        const px = rx + x;
        const sx = Math.min(fw - 1, Math.floor(px * stepX));
        const luma = this.ycBuf[srcRow + sx];
        if (Math.abs(luma - this.bgLuma[bgRow + px]) >= thresh) {
          changed++;
        }
        sampled++;
      }
    }

    const motionPercent = sampled > 0 ? (changed / sampled) * 100 : 0;
    this.lastMotionPercent = motionPercent;

    if (this.autoAdaptBg && motionPercent < this.triggerAreaPercent * 0.4) {
      const alpha = 0.015;
      for (let y = 0; y < rh; y++) {
        const py = ry + y;
        const sy = Math.min(fh - 1, Math.floor(py * stepY));
        const srcRow = yOffset + sy * yStride;
        const bgRow = py * this.procW;
        for (let x = 0; x < rw; x++) {
          const px = rx + x;
          const sx = Math.min(fw - 1, Math.floor(px * stepX));
          const luma = this.ycBuf[srcRow + sx];
          this.bgLuma[bgRow + px] = this.bgLuma[bgRow + px] * (1 - alpha) + luma * alpha;
        }
      }
    }

    if (this.onFrameProcessed) {
      this.onFrameProcessed({
        nowPerf,
        motionPercent,
        measuredFps: this.measuredFps,
        rx, ry, rw, rh,
        source: 'webcodecs'
      });
    }
  }

  loadTestVideo(file) {
    this.stopCamera();
    this.video.src = URL.createObjectURL(file);
    this.video.loop = true;
    this.video.muted = true;
    this.video.play();
    this.bgLuma = null;
    this.ringBuffer = [];
  }

  calibrateBackground() {
    if (this.webCodecsActive) {
      this.bgLuma = null;
      return true;
    }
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
    if (!this.webCodecsActive && this.useRVFC && !this.video.paused && this.video.readyState >= 2) {
      this.video.requestVideoFrameCallback((now) => this._tick(now));
    } else {
      requestAnimationFrame((now) => this._tick(now));
    }
  }

  _tick(nowPerf) {
    if (!this.running) return;

    if (this.webCodecsActive) {
      if (this.onFrameProcessed) {
        this.onFrameProcessed({
          nowPerf,
          motionPercent: this.lastMotionPercent,
          measuredFps: this.measuredFps,
          rx: 0, ry: 0, rw: 0, rh: 0,
          source: 'ui_tick'
        });
      }
      this._scheduleNext();
      return;
    }

    if (this.video.readyState >= 2 && this.video.videoWidth > 0 && !this.video.paused) {
      this.frameTimestamps.push(nowPerf);
      while (this.frameTimestamps.length > 0 && nowPerf - this.frameTimestamps[0] > 1000) {
        this.frameTimestamps.shift();
      }
      this.measuredFps = this.frameTimestamps.length;
      this.lastFramePerfMs = nowPerf;

      this.procCtx.drawImage(this.video, 0, 0, this.procW, this.procH);

      if (!this.bgLuma) {
        this.calibrateBackground();
      }

      const rx = Math.floor((this.roi.x / 100) * this.procW);
      const ry = Math.floor((this.roi.y / 100) * this.procH);
      const rw = Math.max(4, Math.min(this.procW - rx, Math.floor((this.roi.w / 100) * this.procW)));
      const rh = Math.max(4, Math.min(this.procH - ry, Math.floor((this.roi.h / 100) * this.procH)));

      let data, readW, offsetX, offsetY;
      let fullImgData = null;

      if (this.bufferEnabled) {
        fullImgData = this.procCtx.getImageData(0, 0, this.procW, this.procH);
        data = fullImgData.data;
        readW = this.procW;
        offsetX = rx;
        offsetY = ry;
      } else {
        const roiImgData = this.procCtx.getImageData(rx, ry, rw, rh);
        data = roiImgData.data;
        readW = rw;
        offsetX = 0;
        offsetY = 0;
      }

      let changed = 0;
      let sampled = 0;
      const thresh = this.pixelDiffThreshold;

      for (let y = 0; y < rh; y++) {
        const bgRow = (ry + y) * this.procW;
        const dataRow = (offsetY + y) * readW;
        for (let x = 0; x < rw; x++) {
          const pBg = bgRow + (rx + x);
          const i = (dataRow + (offsetX + x)) * 4;
          const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          if (Math.abs(luma - this.bgLuma[pBg]) >= thresh) {
            changed++;
          }
          sampled++;
        }
      }

      const motionPercent = sampled > 0 ? (changed / sampled) * 100 : 0;
      this.lastMotionPercent = motionPercent;

      if (this.autoAdaptBg && motionPercent < this.triggerAreaPercent * 0.4) {
        const alpha = 0.015;
        for (let y = 0; y < rh; y++) {
          const bgRow = (ry + y) * this.procW;
          const dataRow = (offsetY + y) * readW;
          for (let x = 0; x < rw; x++) {
            const pBg = bgRow + (rx + x);
            const i = (dataRow + (offsetX + x)) * 4;
            const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            this.bgLuma[pBg] = this.bgLuma[pBg] * (1 - alpha) + luma * alpha;
          }
        }
      }

      if (this.bufferEnabled && fullImgData) {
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
          rx, ry, rw, rh,
          source: 'canvas'
        });
      }
    } else if (this.onFrameProcessed) {
      this.onFrameProcessed({
        nowPerf,
        motionPercent: 0,
        measuredFps: 0,
        rx: 0, ry: 0, rw: 0, rh: 0,
        source: 'idle'
      });
    }

    this._scheduleNext();
  }

  drawOverlay(isArmed, isTriggered, isCooldown, audioWindowOpen = false) {
    if (this.overlay.width !== 240) {
      this.overlay.width = 240;
      this.overlay.height = 135;
    }
    this.overlayCtx.clearRect(0, 0, 240, 135);

    const rx = Math.floor((this.roi.x / 100) * 240);
    const ry = Math.floor((this.roi.y / 100) * 135);
    const rw = Math.floor((this.roi.w / 100) * 240);
    const rh = Math.floor((this.roi.h / 100) * 135);

    let color = '#64748b';
    if (isTriggered) color = '#10b981';
    else if (isCooldown) color = '#f59e0b';
    else if (isArmed && audioWindowOpen) color = '#38bdf8';
    else if (isArmed) color = '#f97316';

    this.overlayCtx.strokeStyle = color;
    this.overlayCtx.lineWidth = audioWindowOpen ? 3.5 : 2.5;
    this.overlayCtx.strokeRect(rx, ry, rw, rh);

    this.overlayCtx.fillStyle = color;
    this.overlayCtx.fillRect(rx - 2, ry - 2, 6, 6);
    this.overlayCtx.fillRect(rx + rw - 4, ry - 2, 6, 6);
    this.overlayCtx.fillRect(rx - 2, ry + rh - 4, 6, 6);
    this.overlayCtx.fillRect(rx + rw - 4, ry + rh - 4, 6, 6);
  }

  captureSnapshotWithPostFrames(lapObj, startTimeMs, postCount = 6) {
    if (!this.bufferEnabled || this.webCodecsActive) return;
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
    setTimeout(captureNext, 16);
  }
}
