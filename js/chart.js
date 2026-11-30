export class TelemetryChart {
  constructor(canvasEl, maxPoints = 80) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.maxPoints = maxPoints;
    this.points = [];
  }

  clear() {
    this.points = [];
    this.render();
  }

  push({ motion = 0, motionThresh = 2.0, audio = 0, audioThresh = 35, triggered = false }) {
    this.points.push({
      motion: Math.max(0, Math.min(100, motion)),
      motionThresh: Math.max(0.5, motionThresh),
      audio: Math.max(0, Math.min(100, audio)),
      audioThresh: Math.max(5, audioThresh),
      triggered: Boolean(triggered)
    });
    if (this.points.length > this.maxPoints) {
      this.points.shift();
    }
    this.render();
  }

  render() {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const ctx = this.ctx;

    ctx.clearRect(0, 0, w, h);

    // Background grid
    ctx.strokeStyle = 'rgba(51, 65, 85, 0.45)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (h / 4) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    if (this.points.length < 2) return;

    const latest = this.points[this.points.length - 1];
    // Scale motion dynamically so small thresholds (e.g. 2%) are clearly visible
    const motionMaxScale = Math.max(15, latest.motionThresh * 4);
    const stepX = w / (this.maxPoints - 1);
    const startIdx = this.maxPoints - this.points.length;

    // 1. Trigger vertical markers (green)
    for (let i = 0; i < this.points.length; i++) {
      if (this.points[i].triggered) {
        const x = (startIdx + i) * stepX;
        ctx.fillStyle = 'rgba(16, 185, 129, 0.28)';
        ctx.fillRect(x - 3, 0, 6, h);
        ctx.strokeStyle = '#10b981';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
    }

    // 2. Dashed threshold lines
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.2;

    // Audio threshold (cyan)
    const audioThreshY = h - (latest.audioThresh / 100) * (h - 8) - 4;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.beginPath();
    ctx.moveTo(0, audioThreshY);
    ctx.lineTo(w, audioThreshY);
    ctx.stroke();

    // Motion threshold (orange)
    const motionThreshY = h - (Math.min(motionMaxScale, latest.motionThresh) / motionMaxScale) * (h - 8) - 4;
    ctx.strokeStyle = 'rgba(249, 115, 22, 0.65)';
    ctx.beginPath();
    ctx.moveTo(0, motionThreshY);
    ctx.lineTo(w, motionThreshY);
    ctx.stroke();
    ctx.restore();

    // 3. Audio waveform (cyan, 0..100)
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < this.points.length; i++) {
      const x = (startIdx + i) * stepX;
      const y = h - (this.points[i].audio / 100) * (h - 8) - 4;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 4. Motion waveform (orange, 0..motionMaxScale)
    ctx.strokeStyle = '#f97316';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < this.points.length; i++) {
      const x = (startIdx + i) * stepX;
      const clampedM = Math.min(motionMaxScale, this.points[i].motion);
      const y = h - (clampedM / motionMaxScale) * (h - 8) - 4;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}
