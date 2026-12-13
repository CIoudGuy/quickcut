// QuickCut Photo adjustments: Exposure, Contrast, Saturation, Temperature, Hue, Blur, Invert & Auto.
// Runs on GPU 2D filter when possible; temperature tint applies a clean per-channel warmth pass.
// Supports active selections so adjustments can target a single Smart-Selected object.

export const DEFAULT_ADJ = Object.freeze({ exposure: 0, contrast: 0, saturation: 0, temp: 0, hue: 0, blur: 0, invert: false });

export function isIdentity(a) {
  return !a || (!a.exposure && !a.contrast && !a.saturation && !a.temp && !a.hue && !a.blur && !a.invert);
}

/** Build a CSS/Canvas2D filter string for the GPU-accelerated adjustments. */
export function filterString(a) {
  const parts = [];
  if (a.exposure) {
    // Smooth perceptual brightness curve: -100 -> 0.25, 0 -> 1, +100 -> 2.0
    const b = a.exposure >= 0 ? 1 + a.exposure / 100 : Math.max(0.15, 1 + (a.exposure / 100) * 0.85);
    parts.push(`brightness(${b.toFixed(3)})`);
  }
  if (a.contrast) {
    const c = a.contrast >= 0 ? 1 + (a.contrast / 100) * 1.2 : Math.max(0.1, 1 + (a.contrast / 100) * 0.9);
    parts.push(`contrast(${c.toFixed(3)})`);
  }
  if (a.saturation) {
    const s = a.saturation >= 0 ? 1 + (a.saturation / 100) * 1.4 : Math.max(0, 1 + a.saturation / 100);
    parts.push(`saturate(${s.toFixed(3)})`);
  }
  if (a.hue) parts.push(`hue-rotate(${Math.round(a.hue)}deg)`);
  if (a.blur > 0) parts.push(`blur(${(+a.blur).toFixed(1)}px)`);
  if (a.invert) parts.push("invert(1)");
  return parts.length ? parts.join(" ") : "none";
}

/** Apply warmth/coolness temperature shift (-100..+100) in-place on a 2D canvas. */
function applyTemp(c, temp) {
  if (!temp) return;
  const w = c.width, h = c.height, g = c.getContext("2d", { willReadFrequently: true });
  const t = temp / 100; // >0 warm (+R, +G/4, -B), <0 cool (-R, +B)
  const rMul = 1 + t * 0.22, gMul = 1 + t * 0.04, bMul = 1 - t * 0.24;
  const strip = Math.max(1, Math.min(h, Math.floor(4e6 / w)));
  for (let y = 0; y < h; y += strip) {
    const sh = Math.min(strip, h - y);
    const id = g.getImageData(0, y, w, sh), d = id.data;
    for (let i = 0; i < d.length; i += 4) {
      if (!d[i + 3]) continue;
      let r = d[i] * rMul, gr = d[i + 1] * gMul, b = d[i + 2] * bMul;
      d[i] = r > 255 ? 255 : r < 0 ? 0 : r;
      d[i + 1] = gr > 255 ? 255 : gr < 0 ? 0 : gr;
      d[i + 2] = b > 255 ? 255 : b < 0 ? 0 : b;
    }
    g.putImageData(id, 0, y);
  }
}

/**
 * Render an adjusted copy of `src` (OffscreenCanvas). If `selMask` is passed (same size as `src`,
 * alpha = selection coverage), only pixels inside the selection are replaced.
 */
export function renderAdjusted(src, adj, selMask = null) {
  const w = src.width, h = src.height;
  const out = new OffscreenCanvas(w, h), g = out.getContext("2d");
  if (isIdentity(adj)) { g.drawImage(src, 0, 0); return out; }
  const flt = filterString(adj);
  if (!selMask) {
    g.filter = flt;
    g.drawImage(src, 0, 0);
    g.filter = "none";
    if (adj.temp) applyTemp(out, adj.temp);
    return out;
  }
  // Filtered layer inside selection composited over untouched pixels outside selection
  const fx = new OffscreenCanvas(w, h), fg = fx.getContext("2d");
  fg.filter = flt;
  fg.drawImage(src, 0, 0);
  fg.filter = "none";
  if (adj.temp) applyTemp(fx, adj.temp);
  fg.globalCompositeOperation = "destination-in";
  fg.drawImage(selMask, 0, 0);
  g.drawImage(src, 0, 0);
  g.globalCompositeOperation = "destination-out";
  g.drawImage(selMask, 0, 0);
  g.globalCompositeOperation = "source-over";
  g.drawImage(fx, 0, 0);
  fx.width = fx.height = 1;
  return out;
}

/**
 * Fast histogram-based auto-enhance estimate (samples at <= 384 px).
 * Returns conservative { exposure, contrast, saturation } that avoids clipping.
 */
export function autoAdjust(src) {
  const s = Math.min(1, 384 / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
  const c = new OffscreenCanvas(w, h), g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const hist = new Uint32Array(256);
  let total = 0, satSum = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 16) continue;
    const r = d[i], gr = d[i + 1], b = d[i + 2];
    const lum = Math.min(255, Math.round(0.299 * r + 0.587 * gr + 0.114 * b));
    hist[lum]++;
    const mx = Math.max(r, gr, b), mn = Math.min(r, gr, b);
    satSum += mx > 0 ? (mx - mn) / mx : 0;
    total++;
  }
  c.width = c.height = 1;
  if (!total) return { ...DEFAULT_ADJ };
  let acc = 0, p02 = 0, p50 = 128, p98 = 255;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.02 && !p02) p02 = i;
    if (acc >= total * 0.50 && p50 === 128) p50 = i;
    if (acc >= total * 0.98) { p98 = i; break; }
  }
  const span = Math.max(1, p98 - p02);
  const mid = (p02 + p98) / 2;
  const exposure = Math.max(-35, Math.min(40, Math.round(((132 - mid) / 128) * 45)));
  const contrast = Math.max(-15, Math.min(45, Math.round(((225 - span) / 225) * 55)));
  const avgSat = satSum / total;
  const saturation = avgSat < 0.28 ? Math.min(25, Math.round((0.32 - avgSat) * 70)) : 0;
  return { ...DEFAULT_ADJ, exposure, contrast, saturation };
}
