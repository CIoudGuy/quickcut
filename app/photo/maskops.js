// QuickCut Photo mask maths (alpha masks as one byte per pixel). Plain ES module used by the page
// and by the background-remover worker: box blur, grey-level dilate/erode and the edge controls.

/** Separable box filter of a Float32 map in place (edge-normalised mean over a (2r+1)² window). */
export function boxF(a, w, h, r, tmp = new Float32Array(w * h)) {
  if (r < 1) return a;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let s = 0;
    const r1 = Math.min(r, w - 1);
    for (let x = 0; x <= r1; x++) s += a[o + x];
    for (let x = 0; x < w; x++) {
      const lo = Math.max(0, x - r), hi = Math.min(w - 1, x + r);
      tmp[o + x] = s / (hi - lo + 1);
      if (x + r + 1 < w) s += a[o + x + r + 1];
      if (x - r >= 0) s -= a[o + x - r];
    }
  }
  const col = new Float32Array(h);
  for (let x = 0; x < w; x++) {
    let s = 0;
    const r1 = Math.min(r, h - 1);
    for (let y = 0; y <= r1; y++) s += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      const lo = Math.max(0, y - r), hi = Math.min(h - 1, y + r);
      col[y] = s / (hi - lo + 1);
      if (y + r + 1 < h) s += tmp[(y + r + 1) * w + x];
      if (y - r >= 0) s -= tmp[(y - r) * w + x];
    }
    for (let y = 0; y < h; y++) a[y * w + x] = col[y];
  }
  return a;
}

/** Grey-level dilation (max) or erosion (min) of a byte map with a square of radius r (van Herk/Gil-Werman). */
export function morph(src, w, h, r, max) {
  if (r < 1) return src;
  const out = new Uint8Array(w * h), n = Math.max(w, h), k = 2 * r + 1;
  const f = new Uint8Array(n + k), g = new Uint8Array(n + k), line = new Uint8Array(n + 2 * r);
  const pick = max ? (a, b) => (a > b ? a : b) : (a, b) => (a < b ? a : b);
  const pad = max ? 0 : 255;
  const pass = (get, set, len) => {
    for (let i = 0; i < r; i++) { line[i] = pad; line[len + r + i] = pad; }
    for (let i = 0; i < len; i++) line[r + i] = get(i);
    const L = len + 2 * r;
    for (let b = 0; b < L; b += k) {
      const e = Math.min(L, b + k);
      f[b] = line[b];
      for (let i = b + 1; i < e; i++) f[i] = pick(f[i - 1], line[i]);
      g[e - 1] = line[e - 1];
      for (let i = e - 2; i >= b; i--) g[i] = pick(g[i + 1], line[i]);
    }
    for (let i = 0; i < len; i++) set(i, pick(g[i], f[Math.min(L - 1, i + 2 * r)]));
  };
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { const o = y * w; pass((i) => src[o + i], (i, v) => { tmp[o + i] = v; }, w); }
  for (let x = 0; x < w; x++) pass((i) => tmp[i * w + x], (i, v) => { out[i * w + x] = v; }, h);
  return out;
}

/**
 * Edge controls: shift (px; > 0 grows the kept area, < 0 shrinks it) then softness (px blur).
 * `base` is w×h bytes; returns a new byte map (or `base` itself when nothing changes).
 */
export function deriveMask(base, w, h, shift = 0, soft = 0) {
  let m = base;
  const s = Math.round(Math.abs(shift));
  if (s >= 1) m = morph(m, w, h, s, shift > 0);
  const r = soft / 1.6; // three box passes ≈ a Gaussian with σ ≈ soft / 2
  if (r >= 0.5) {
    const f = new Float32Array(w * h), t = new Float32Array(w * h);
    for (let i = 0; i < f.length; i++) f[i] = m[i];
    const rr = Math.max(1, Math.round(r));
    boxF(f, w, h, rr, t); boxF(f, w, h, rr, t); boxF(f, w, h, rr, t);
    const out = new Uint8Array(w * h);
    for (let i = 0; i < f.length; i++) out[i] = f[i] + 0.5;
    m = out;
  }
  return m;
}

/** White pixels carrying `alpha` as their alpha (how masks are stored on canvases). */
export function alphaToImageData(alpha, w, h, x0 = 0, y0 = 0, rw = w, rh = h) {
  const d = new ImageData(rw, rh), p = d.data;
  for (let y = 0; y < rh; y++) {
    let i = (y0 + y) * w + x0, o = y * rw * 4;
    for (let x = 0; x < rw; x++, i++, o += 4) { p[o] = 255; p[o + 1] = 255; p[o + 2] = 255; p[o + 3] = alpha[i]; }
  }
  return d;
}

/**
 * Outline of {L > 0} as closed polygons (marching squares on a grid of <= 1024 cells on the long
 * side, in document pixels): [n, x0, y0, x1, y1, ..., n, ...] in one Float32Array.
 */
export function outline(L, w, h, ox = 0, oy = 0) {
  const s = Math.min(1, 1024 / Math.max(w, h)), gw = Math.max(2, Math.round(w * s)), gh = Math.max(2, Math.round(h * s));
  const fx = w / gw, fy = h / gh;
  const v = new Float32Array((gw + 2) * (gh + 2)).fill(-1);
  const W2 = gw + 2;
  for (let y = 0; y < gh; y++) {
    const sy = Math.min(h - 1, Math.floor((y + 0.5) * fy));
    for (let x = 0; x < gw; x++) v[(y + 1) * W2 + x + 1] = L[sy * w + Math.min(w - 1, Math.floor((x + 0.5) * fx))];
  }
  const next = new Map();
  const ek = (x, y, dir) => (y * W2 + x) * 2 + dir;
  const pt = new Map();
  const cross = (x, y, dir) => {
    const k = ek(x, y, dir);
    if (!pt.has(k)) {
      const a = v[y * W2 + x], b = dir ? v[(y + 1) * W2 + x] : v[y * W2 + x + 1], t = a / (a - b);
      pt.set(k, dir ? [x, y + t] : [x + t, y]);
    }
    return k;
  };
  for (let y = 0; y < gh + 1; y++) for (let x = 0; x < W2 - 1; x++) {
    const a = v[y * W2 + x] > 0, b = v[y * W2 + x + 1] > 0, c = v[(y + 1) * W2 + x + 1] > 0, d = v[(y + 1) * W2 + x] > 0;
    const code = (a ? 8 : 0) | (b ? 4 : 0) | (c ? 2 : 0) | (d ? 1 : 0);
    if (code === 0 || code === 15) continue;
    const T = () => cross(x, y, 0), R = () => cross(x + 1, y, 1), B = () => cross(x, y + 1, 0), Lf = () => cross(x, y, 1);
    const segs = {
      1: [[Lf, B]], 2: [[B, R]], 3: [[Lf, R]], 4: [[R, T]], 5: [[Lf, T], [R, B]], 6: [[B, T]], 7: [[Lf, T]],
      8: [[T, Lf]], 9: [[T, B]], 10: [[T, R], [B, Lf]], 11: [[T, R]], 12: [[R, Lf]], 13: [[R, B]], 14: [[B, Lf]],
    }[code];
    for (const [p, q] of segs) next.set(p(), q());
  }
  const out = [];
  const seen = new Set();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [];
    let k = start;
    while (k !== undefined && !seen.has(k)) { seen.add(k); loop.push(pt.get(k)); k = next.get(k); }
    if (loop.length < 3) continue;
    const keep = [];
    for (let i = 0; i < loop.length; i++) {
      const p = loop[(i + loop.length - 1) % loop.length], q = loop[i], r = loop[(i + 1) % loop.length];
      const cr = (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
      if (Math.abs(cr) > 1e-3) keep.push(q);
    }
    if (keep.length < 3) continue;
    out.push(keep.length);
    for (const [x, y] of keep) out.push(ox + (x - 0.5) * fx, oy + (y - 0.5) * fy);
  }
  return Float32Array.from(out);
}

/** Box (alpha >= 50%, +1 px) and outline of a full-size alpha map. */
export function alphaOutline(a, w, h, ox = 0, oy = 0, minAlpha = 127) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) if (a[o + x] > minAlpha) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return { box: null };
  x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(w - 1, x1 + 1); y1 = Math.min(h - 1, y1 + 1);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, L = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) L[y * bw + x] = a[(y0 + y) * w + x0 + x] - 127.5;
  return { box: { x: ox + x0, y: oy + y0, w: bw, h: bh, lx: x0, ly: y0 }, polys: outline(L, bw, bh, ox + x0, oy + y0) };
}
