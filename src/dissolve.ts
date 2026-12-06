/**
 * Square-pixel radial dithered dissolve renderer.
 * Uses a Park-Miller LCG seeded with 7 for deterministic cell thresholds.
 */
export class PixelDissolve {
  private cs = 12;
  private cols = 0;
  private rows = 0;
  private thresholds: Float32Array = new Float32Array(0);
  private lastKey = '';

  private ensureGrid(vw: number, vh: number): void {
    const cs = Math.max(9, Math.round(0.012 * vw));
    const cols = Math.ceil(vw / cs);
    const rows = Math.ceil(vh / cs);
    if (cs === this.cs && cols === this.cols && rows === this.rows && this.thresholds.length === cols * rows) {
      return;
    }
    this.cs = cs;
    this.cols = cols;
    this.rows = rows;
    const arr = new Float32Array(cols * rows);
    let seed = 7;
    for (let i = 0; i < arr.length; i++) {
      seed = (seed * 16807) % 2147483647;
      arr[i] = (seed - 1) / 2147483646;
    }
    this.thresholds = arr;
    this.lastKey = '';
  }

  render(
    canvas: HTMLCanvasElement,
    p: number,
    color: string,
    cx: number,
    cy: number,
    vw: number,
    vh: number,
    reducedMotion: boolean,
  ): void {
    const effectiveP = reducedMotion ? (p >= 0.5 ? 1 : 0) : p;

    if (effectiveP <= 0) {
      if (canvas.style.visibility !== 'hidden') {
        canvas.style.visibility = 'hidden';
      }
      this.lastKey = '';
      return;
    }

    if (canvas.style.visibility !== 'visible') {
      canvas.style.visibility = 'visible';
    }

    const key = `${effectiveP.toFixed(4)}|${color}|${Math.round(cx)}|${Math.round(cy)}|${vw}x${vh}`;
    if (key === this.lastKey) return;
    this.lastKey = key;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(vw * dpr);
    const ph = Math.round(vh * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pw, ph);
    ctx.scale(dpr, dpr);
    ctx.fillStyle = color;

    if (effectiveP >= 1) {
      ctx.fillRect(0, 0, vw, vh);
      ctx.restore();
      return;
    }

    this.ensureGrid(vw, vh);

    const cs = this.cs;
    const cols = this.cols;
    const rows = this.rows;
    const thresholds = this.thresholds;
    const maxDist = Math.max(
      Math.hypot(cx, cy),
      Math.hypot(vw - cx, cy),
      Math.hypot(cx, vh - cy),
      Math.hypot(vw - cx, vh - cy),
      1,
    );

    const drawSize = cs + 1;
    let idx = 0;
    for (let r = 0; r < rows; r++) {
      const cellY = r * cs;
      const midY = cellY + cs * 0.5;
      const dy = midY - cy;
      for (let c = 0; c < cols; c++) {
        const cellX = c * cs;
        const midX = cellX + cs * 0.5;
        const distNorm = Math.hypot(midX - cx, dy) / maxDist;
        if (0.6 * distNorm + 0.4 * thresholds[idx] < effectiveP) {
          ctx.fillRect(cellX, cellY, drawSize, drawSize);
        }
        idx++;
      }
    }

    ctx.restore();
  }
}
