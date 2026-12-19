// Canvas timeline: frame ruler, playhead and draggable layer ranges.

const LABEL_W = 150;
const RULER_H = 24;
const ROW_H = 24;

export class Timeline {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} host callbacks: getState(), setFrame(f), selectLayer(id), beginLayerEdit(), layerEdited()
   */
  constructor(canvas, host) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.host = host;
    this.drag = null;
    this.viewFrames = 100;
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    window.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', () => this.onUp());
    canvas.addEventListener('mousemove', (e) => this.onHover(e));
    new ResizeObserver(() => this.draw()).observe(canvas.parentElement);
  }

  get trackW() { return Math.max(10, this.canvas.clientWidth - LABEL_W - 12); }
  f2x(f) { return LABEL_W + (f / Math.max(1, this.viewFrames - 1)) * this.trackW; }
  x2f(x) { return ((x - LABEL_W) / this.trackW) * Math.max(1, this.viewFrames - 1); }

  rows() {
    const { project } = this.host.getState();
    return project.layers;
  }

  hit(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const layers = this.rows();
    const row = Math.floor((y - RULER_H - ROW_H) / ROW_H);
    const res = { x, y, frame: this.x2f(x), layer: null, part: null };
    if (y < RULER_H + ROW_H || row < 0 || row >= layers.length) return res;
    const L = layers[row];
    res.layer = L;
    if (x < LABEL_W) { res.part = 'label'; return res; }
    const x0 = this.f2x(L.start), x1 = this.f2x(L.end);
    if (Math.abs(x - x0) <= 6) res.part = 'start';
    else if (Math.abs(x - x1) <= 6) res.part = 'end';
    else if (x > x0 && x < x1) res.part = 'body';
    return res;
  }

  onHover(e) {
    if (this.drag) return;
    const h = this.hit(e);
    this.canvas.style.cursor = h.part === 'start' || h.part === 'end' ? 'ew-resize' : h.part === 'body' ? 'grab' : 'default';
  }

  onDown(e) {
    if (e.button !== 0) return;
    const h = this.hit(e);
    if (h.layer) {
      this.host.selectLayer(h.layer.id);
      if (h.part && h.part !== 'label') {
        this.host.beginLayerEdit();
        this.drag = { kind: h.part, layer: h.layer, startFrame: h.frame, orig: { start: h.layer.start, end: h.layer.end } };
        this.canvas.setPointerCapture?.(e.pointerId);
        return;
      }
      if (h.part === 'label') return;
    }
    this.drag = { kind: 'scrub' };
    this.host.setFrame(Math.round(Math.max(0, h.frame)));
  }

  onMove(e) {
    if (!this.drag) return;
    const h = this.hit(e);
    const f = Math.round(h.frame);
    if (this.drag.kind === 'scrub') { this.host.setFrame(Math.max(0, f)); return; }
    const L = this.drag.layer;
    const { orig } = this.drag;
    const delta = Math.round(h.frame - this.drag.startFrame);
    if (this.drag.kind === 'body') {
      const d = Math.max(-orig.start, delta);
      L.start = orig.start + d; L.end = orig.end + d;
    } else if (this.drag.kind === 'start') {
      L.start = Math.max(0, Math.min(orig.end - 1, orig.start + delta));
    } else if (this.drag.kind === 'end') {
      L.end = Math.max(orig.start + 1, orig.end + delta);
    }
    this.host.layerEdited(L);
  }

  onUp() {
    if (this.drag && this.drag.kind !== 'scrub') this.host.layerEditDone?.();
    this.drag = null;
  }

  draw() {
    const { project, frame, selectedLayerId } = this.host.getState();
    const layers = project.layers;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.parentElement.clientWidth;
    const h = Math.max(this.canvas.parentElement.clientHeight, RULER_H + ROW_H * (layers.length + 1) + 6);
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = `${w}px`; this.canvas.style.height = `${h}px`;
    }
    if (!this.drag || this.drag.kind === 'scrub') {
      const total = project.frameCount();
      this.viewFrames = Math.max(total, ...layers.map((L) => L.end + 1), 2);
    }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#20232a'; ctx.fillRect(0, 0, w, h);
    ctx.font = '11px Segoe UI, sans-serif';
    ctx.textBaseline = 'middle';

    // Ruler
    ctx.fillStyle = '#2b2f38'; ctx.fillRect(0, 0, w, RULER_H);
    const pxPerFrame = this.trackW / Math.max(1, this.viewFrames - 1);
    const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
    const step = steps.find((s) => s * pxPerFrame >= 48) || 10000;
    ctx.strokeStyle = '#4a4f5c'; ctx.fillStyle = '#aab0bd';
    for (let f = 0; f < this.viewFrames; f += step) {
      const x = Math.round(this.f2x(f)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, RULER_H - 8); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(String(f), x + 3, 9);
    }

    // Base row
    const baseFrames = project.baseFrames();
    const A = project.sources.A;
    ctx.fillStyle = '#262a33'; ctx.fillRect(0, RULER_H, w, ROW_H);
    ctx.fillStyle = '#c8ccd6';
    ctx.fillText(A ? `Base: ${A.clip ? A.clip.name : 'rest pose'} (A)` : 'Base: (import A)', 8, RULER_H + ROW_H / 2, LABEL_W - 12);
    if (A) {
      ctx.fillStyle = '#3d5a80';
      ctx.fillRect(this.f2x(0), RULER_H + 5, this.f2x(baseFrames - 1) - this.f2x(0), ROW_H - 10);
    }

    // Layer rows
    layers.forEach((L, i) => {
      const y = RULER_H + ROW_H * (i + 1);
      const sel = L.id === selectedLayerId;
      ctx.fillStyle = sel ? '#323846' : (i % 2 ? '#22262e' : '#252930');
      ctx.fillRect(0, y, w, ROW_H);
      ctx.fillStyle = L.enabled ? '#e3e6ee' : '#6c7280';
      ctx.fillText(`${L.type === 'splice' ? '⇆' : '✎'} ${L.name}`, 8, y + ROW_H / 2, LABEL_W - 12);
      const x0 = this.f2x(L.start), x1 = this.f2x(L.end);
      const color = L.type === 'splice' ? [255, 167, 38] : [102, 187, 106];
      const alpha = L.enabled ? 1 : 0.35;
      const top = y + 4, bh = ROW_H - 8;
      const xi = this.f2x(Math.min(L.end, L.start + (L.blendIn || 0)));
      const xo = this.f2x(Math.max(L.start, L.end - (L.blendOut || 0)));
      ctx.fillStyle = `rgba(${color.join(',')},${0.85 * alpha})`;
      ctx.beginPath();
      ctx.moveTo(x0, top + bh); ctx.lineTo(xi, top); ctx.lineTo(xo, top); ctx.lineTo(x1, top + bh); ctx.closePath();
      ctx.fill();
      ctx.fillStyle = `rgba(${color.join(',')},${0.25 * alpha})`;
      ctx.fillRect(x0, top, x1 - x0, bh);
      if (sel) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5; ctx.strokeRect(x0 + 0.5, top + 0.5, x1 - x0, bh); ctx.lineWidth = 1; }
      ctx.fillStyle = 'rgba(0,0,0,0.75)';
      if (x1 - x0 > 60) ctx.fillText(`${L.start}–${L.end}`, x0 + 4, y + ROW_H / 2);
    });

    // Label separator
    ctx.strokeStyle = '#3a3f4b';
    ctx.beginPath(); ctx.moveTo(LABEL_W - 4.5, RULER_H); ctx.lineTo(LABEL_W - 4.5, h); ctx.stroke();

    // Playhead
    const px = Math.round(this.f2x(frame)) + 0.5;
    ctx.strokeStyle = '#ff5252'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke(); ctx.lineWidth = 1;
    ctx.fillStyle = '#ff5252';
    ctx.fillRect(px - 16, 2, 32, 14);
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.fillText(String(frame), px, 9); ctx.textAlign = 'left';
  }
}
