// QuickCut Photo object selection (Worker): a promptable segmentation model (SAM family) on the device.
// 1. The model (an image encoder and a small prompt decoder) and the ONNX Runtime WebAssembly binary
//    come from our own site in parts, are checked against their SHA-256 and kept in Cache Storage
//    (same cache and rules as the background remover, bg.js).
// 2. `embed` runs the encoder once per picture (on the GPU with WebGPU, else on the CPU); its
//    outputs stay where they were made (GPU buffers on WebGPU).
// 3. `decode` runs the decoder for clicks / a box (a few ms) and turns its 256×256 logits into a
//    hover tint (preview size) or a full-resolution selection mask cut to the object's box, with an
//    outline for the marching ants.
// Memory: after IDLE_MS without work the sessions are released and {idle: true} is posted (the page
// then ends the worker, which frees the WebAssembly heap).
import { boxF, outline, alphaOutline } from "./maskops.js";

const MODELS = new URL("../models/", import.meta.url).href;
const VENDOR = new URL("../vendor/ort/", import.meta.url).href;
const CACHE = "quickcut-models-v1";
const IDLE_MS = 120000;
let ort = null, man = null;
let enc = null, dec = null, decBox = null, sesKey = "", usedEp = "", md = null; // md: the model's manifest entry; decBox: a second decoder for box prompts (Max: SAM-HQ2's)
let img = null; // {key, W, H, feeds: {name: Tensor}, fw, fh}
const objs = new Map(); // object id → previous low-res logits (the decoder's mask input on the next click)
const cands = new Map(); // object id → { side, masks: [lrSmall, lrMed, lrLarge], scores, idx }
let aborter = new AbortController();
let idleTimer = 0, busy = 0;
const mem = new Map();
let unsaved = false;

let queue = Promise.resolve();
onmessage = (e) => {
  const m = e.data;
  clearTimeout(idleTimer);
  if (m.op === "cancel") { aborter.abort(); aborter = new AbortController(); return reply(m.id, { cancelled: true }); }
  if (m.op === "init" || m.op === "embed") progress(m.id, { stage: "start" });
  busy++;
  queue = queue.then(() => handle(m)).finally(() => { if (--busy === 0) idleTimer = setTimeout(goIdle, IDLE_MS); });
};
async function release() {
  dropImage();
  for (const s of [enc, dec, decBox]) { try { await s?.release(); } catch {} }
  enc = dec = decBox = null; sesKey = ""; md = null;
}
async function goIdle() {
  if (busy) return;
  await release();
  postMessage({ idle: true });
}
async function handle(m) {
  try {
    if (m.op === "status") return reply(m.id, await status());
    if (m.op === "init") return reply(m.id, await init(m));
    if (m.op === "embed") return reply(m.id, await embed(m));
    if (m.op === "decode") { const r = await decode(m); return reply(m.id, r, [r.mask, r.polys?.buffer].filter(Boolean)); }
    if (m.op === "pickCand") { const r = await pickCand(m); return reply(m.id, r, [r.mask, r.polys?.buffer].filter(Boolean)); }
    if (m.op === "remove") return reply(m.id, await remove(m));
    if (m.op === "blend") { const r = blend(m); return reply(m.id, r, [r.mask, r.polys?.buffer].filter(Boolean)); }
    if (m.op === "outline") { const r = alphaOutline(m.alpha, m.w, m.h); return reply(m.id, r, r.polys ? [r.polys.buffer] : []); }
    if (m.op === "forget") { if (m.obj == null) { objs.clear(); cands.clear(); } else { objs.delete(m.obj); cands.delete(m.obj); } return reply(m.id, {}); }
  } catch (err) {
    postMessage({ id: m.id, error: String(err?.message || err), cancelled: !!err?.cancelled });
  }
}
const reply = (id, out, transfer = []) => postMessage({ id, ...out }, transfer);
const progress = (id, o) => postMessage({ id, progress: true, ...o });

// ── files (as bg.js) ───────────────────────────────────────────────────────
async function manifest() {
  if (man) return man;
  const url = MODELS + "manifest.json";
  let cache = null;
  try { cache = await caches.open(CACHE); } catch {}
  try {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    man = await r.clone().json();
    try { await cache?.put(url, r); } catch {}
  } catch {
    const hit = await cache?.match(url);
    if (!hit) throw new Error("Object selection isn't installed on this site yet (model files missing).");
    man = await hit.json();
  }
  if (!man.objsel) throw new Error("Object selection isn't installed on this site yet (model files missing).");
  return man;
}
const keyOf = (f) => `${MODELS}${f.file}?sha256=${f.sha256}`;
async function isCached(f) { try { return !!(await (await caches.open(CACHE)).match(keyOf(f))); } catch { return false; } }
const have = async (f) => mem.has(keyOf(f)) || (await isCached(f));
let gpuInfo = null;
async function gpuCaps() {
  if (gpuInfo) return gpuInfo;
  gpuInfo = { webgpu: false, api: !!self.navigator?.gpu };
  try {
    const ad = self.navigator?.gpu && (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }));
    if (ad) { const L = ad.limits; gpuInfo = { webgpu: true, f16: ad.features.has("shader-f16"), maxBuffer: L.maxBufferSize, maxBinding: L.maxStorageBufferBindingSize, fallback: !!ad.info?.isFallbackAdapter }; }
  } catch {}
  return gpuInfo;
}
/** Why a model can't run here ("" when it can). `gpu` models need WebGPU with 16-bit floats. */
function unfit(m, gpu) {
  if (!m.gpu) return "";
  if (gpu.api && (!gpu.webgpu || gpu.fallback)) return "GPU unavailable right now. Restart the browser";
  if (!gpu.webgpu || gpu.fallback) return "Needs GPU access (WebGPU), which this browser doesn't give";
  if (!gpu.f16) return "Needs a GPU with 16-bit float support";
  if (gpu.maxBuffer < 1 << 30 || gpu.maxBinding < 1 << 30) return "This GPU's memory limits are too small for it";
  if (self.navigator?.deviceMemory && navigator.deviceMemory < 8) return "Needs at least 8 GB of memory";
  return "";
}
const filesOf = (mf, m) => [mf.files[mf.runtime], ...m.files.map((k) => mf.files[k])];
async function status() {
  const mf = await manifest(), gpu = await gpuCaps();
  const models = {};
  for (const [id, m] of Object.entries(mf.objsel)) {
    const fs = filesOf(mf, m);
    let size = 0, bytes = 0;
    for (const [i, f] of fs.entries()) { const c = await have(f); if (i) size += f.size; if (!c) bytes += f.size; }
    models[id] = { name: m.name, size, bytes, cached: bytes === 0, unfit: unfit(m, gpu) };
  }
  return { models, gpu, threads: self.crossOriginIsolated };
}
/** Delete these tiers' files from Cache Storage (the runtime too when no other model needs it) → {freed}. */
async function remove({ tiers }) {
  const mf = await manifest();
  await release();
  mem.clear();
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { return { freed: 0 }; }
  let freed = 0;
  const gone = new Set();
  for (const t of tiers || Object.keys(mf.objsel)) for (const k of mf.objsel[t]?.files || []) { const f = mf.files[k]; if (f && (await cache.delete(keyOf(f)))) freed += f.size; gone.add(k); }
  let others = false;
  for (const [k, f] of Object.entries(mf.files)) if (k !== mf.runtime && !gone.has(k) && (await isCached(f))) { others = true; break; }
  if (!others) { const f = mf.files[mf.runtime]; if (await cache.delete(keyOf(f))) freed += f.size; }
  return { freed };
}
async function hex(buf) { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", buf)); return [...d].map((b) => b.toString(16).padStart(2, "0")).join(""); }
const cancelled = () => Object.assign(new Error("cancelled"), { cancelled: true });
async function getFile(f, onBytes, signal) {
  let cache = null;
  try { cache = await caches.open(CACHE); } catch {}
  const key = keyOf(f);
  if (mem.has(key)) return mem.get(key);
  const hit = await cache?.match(key);
  if (hit) {
    const b = new Uint8Array(await hit.arrayBuffer());
    if (b.length === f.size) return b;
    try { await cache.delete(key); } catch {}
  }
  const buf = new Uint8Array(f.size);
  let off = 0;
  for (const part of f.parts || [f.file]) {
    if (signal.aborted) throw cancelled();
    let r;
    try { r = await fetch(MODELS + part, { cache: "no-store", signal }); }
    catch { if (signal.aborted) throw cancelled(); throw new Error("Couldn't download the model. Check the connection and try again."); }
    if (!r.ok) throw new Error(`Couldn't download the model (HTTP ${r.status}).`);
    const rd = r.body.getReader();
    try {
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        if (off + value.length > buf.length) throw new Error("The model download was damaged. Try again.");
        buf.set(value, off); off += value.length; onBytes(value.length);
      }
    } catch (err) { if (signal.aborted) throw cancelled(); throw err; }
  }
  if (off !== f.size) throw new Error("The model download was damaged. Try again.");
  if ((await hex(buf)) !== f.sha256) throw new Error("The model download was damaged (checksum mismatch). Try again.");
  if (signal.aborted) throw cancelled();
  let saved = false;
  if (cache) {
    try {
      for (const req of await cache.keys()) if (req.url.startsWith(MODELS + f.file + "?") && req.url !== key) await cache.delete(req);
      await cache.put(key, new Response(buf, { headers: { "content-type": "application/octet-stream", "content-length": String(f.size) } }));
      saved = true;
    } catch {}
  }
  if (!saved) { mem.set(key, buf); unsaved = true; }
  return buf;
}

// ── sessions ──────────────────────────────────────────────────────────────
async function init({ id, tier, ep = "auto" }) {
  const mf = await manifest();
  const name = mf.objsel[tier] ? tier : Object.keys(mf.objsel)[0];
  const key = `${name}|${ep}`;
  if (enc && sesKey === key) return { ep: usedEp, tier: name, ms: 0, cached: true, info: info() };
  const t0 = performance.now();
  const m = mf.objsel[name], fs = filesOf(mf, m);
  let total = 0;
  for (const f of fs) if (!(await have(f))) total += f.size;
  let got = 0, last = 0;
  const onBytes = (n) => { got += n; const now = performance.now(); if (now - last > 100 || got === total) { last = now; progress(id, { stage: "download", loaded: got, total }); } };
  const signal = aborter.signal;
  const bufs = [];
  for (const f of fs) bufs.push(await getFile(f, onBytes, signal));
  if (signal.aborted) throw cancelled();
  const tDl = performance.now();
  progress(id, { stage: "load" });
  ort ??= await import("../vendor/ort/ort.webgpu.min.mjs");
  ort.env.wasm.wasmBinary = bufs[0];
  ort.env.wasm.wasmPaths = VENDOR;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = "error";
  await release();
  let gpu = false, gpuError = null;
  if (ep !== "wasm" && self.navigator?.gpu) {
    try {
      const ad = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (ad) { gpu = true; ort.env.webgpu.adapter = ad; ort.env.webgpu.powerPreference = "high-performance"; }
    } catch {}
  }
  const opts = { graphOptimizationLevel: "all" };
  if (gpu) {
    try {
      // the encoder's outputs stay on the GPU and go straight into the decoder
      enc = await ort.InferenceSession.create(bufs[1], { ...opts, executionProviders: ["webgpu"], preferredOutputLocation: "gpu-buffer" });
      dec = await ort.InferenceSession.create(bufs[2], { ...opts, executionProviders: ["webgpu"] });
      if (bufs[3]) decBox = await ort.InferenceSession.create(bufs[3], { ...opts, executionProviders: ["webgpu"] });
      usedEp = "webgpu";
    } catch (err) {
      console.warn("objsel: WebGPU failed, using the CPU", err);
      gpuError = String(err?.message || err).slice(0, 300);
      for (const s of [enc, dec, decBox]) { try { await s?.release(); } catch {} }
      enc = dec = decBox = null;
    }
  }
  if (!enc) {
    enc = await ort.InferenceSession.create(bufs[1], { ...opts, executionProviders: ["wasm"] });
    dec = await ort.InferenceSession.create(bufs[2], { ...opts, executionProviders: ["wasm"] });
    if (bufs[3]) decBox = await ort.InferenceSession.create(bufs[3], { ...opts, executionProviders: ["wasm"] });
    usedEp = "wasm";
  }
  if (signal.aborted) { await release(); throw cancelled(); }
  sesKey = key; md = m;
  return { ep: usedEp, tier: name, ms: performance.now() - t0, downloadMs: tDl - t0, loadMs: performance.now() - tDl, gpuError, unsaved, info: info() };
}
const info = () => ({ size: md.size, frame: md.frame || md.size, resize: md.resize });

// ── encoder ───────────────────────────────────────────────────────────────
const f16 = (() => {
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  return {
    from(x) { f[0] = x; const b = u[0], s = (b >>> 16) & 0x8000, e = ((b >>> 23) & 0xff) - 112, m = b & 0x7fffff; if (e <= 0) return s; if (e >= 31) return s | 0x7c00; return s | (e << 10) | (m >>> 13); },
    to(h) { const s = (h & 0x8000) << 16, e = (h >>> 10) & 0x1f, m = h & 0x3ff; if (!e) { f[0] = (m / 1024) * 2 ** -14; return s ? -f[0] : f[0]; } u[0] = s | ((e === 31 ? 255 : e + 112) << 23) | (m << 13); return f[0]; },
  };
})();
const isHalf = (s, i) => /float16/.test((s.inputMetadata?.[i] || {}).type || "");
function dropImage() {
  if (img) { for (const t of Object.values(img.feeds)) { try { t.dispose?.(); } catch {} } img.full?.close?.(); }
  img = null;
  objs.clear();
  cands.clear();
}
/**
 * The picture (`bitmap`: the document composite, long side ≤ 1024, W×H: the document size) through
 * the encoder. The same key twice keeps the embedding (the picture hasn't changed).
 */
async function embed({ id, bitmap, full = null, key, W, H }) {
  if (!enc) throw new Error("not ready");
  if (img && img.key === key) { bitmap?.close?.(); full?.close?.(); return { ms: 0, same: true }; }
  dropImage();
  const t0 = performance.now();
  progress(id, { stage: "embed" });
  const S = md.size, c = new OffscreenCanvas(S, S), g = c.getContext("2d", { willReadFrequently: true });
  let fw = S, fh = S;
  g.imageSmoothingQuality = "high";
  g.fillStyle = "#FFFFFF";
  if (md.resize === "square") { g.fillRect(0, 0, S, S); g.drawImage(bitmap, 0, 0, S, S); }
  else {
    // long side to S, the rest padded (zero after normalisation = the mean colour, as the model was trained)
    const s = S / Math.max(W, H);
    fw = Math.max(1, Math.round(W * s)); fh = Math.max(1, Math.round(H * s));
    g.fillRect(0, 0, fw, fh); g.drawImage(bitmap, 0, 0, fw, fh);
  }
  bitmap.close?.();
  const px = g.getImageData(0, 0, S, S).data, N = S * S;
  const half = isHalf(enc, 0), data = half ? new Uint16Array(3 * N) : new Float32Array(3 * N);
  for (let ch = 0; ch < 3; ch++) {
    const mu = md.mean[ch], sd = md.std[ch], o = ch * N;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const i = y * S + x, inside = x < fw && y < fh;
      const v = inside ? (px[i * 4 + ch] / 255 - mu) / sd : 0;
      data[o + i] = half ? f16.from(v) : v;
    }
  }
  const out = await enc.run({ [enc.inputNames[0]]: new ort.Tensor(half ? "float16" : "float32", data, [1, 3, S, S]) });
  // CPU decoder with GPU encoder outputs: read them back once (only when the sessions differ)
  const feeds = {};
  for (const n of enc.outputNames) feeds[n] = out[n];
  img = { key, W, H, feeds, fw, fh, full }; // full: the picture at full size (≤ 40 MP), for the edges
  return { ms: performance.now() - t0 };
}

// ── decoder ───────────────────────────────────────────────────────────────
/** prompt coordinates: SAM 2 = the 1024² square the picture was stretched to; SAM = 1024 on the long side */
function frameScale() {
  const { W, H } = img;
  if (md.resize === "square") return [1024 / W, 1024 / H];
  const F = md.frame || md.size, s = F / Math.max(W, H);
  return [Math.round(W * s) / W, Math.round(H * s) / H];
}
const MAX_OBJ_STATES = 32;
function rememberState(map, key, val) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > MAX_OBJ_STATES) map.delete(map.keys().next().value);
}
async function runDecoder(points, box, obj, multi, hover = false, prevObj = undefined) {
  const [fx, fy] = frameScale();
  const P = [], L = [];
  if (box) { P.push(box[0] * fx, box[1] * fy, box[2] * fx, box[3] * fy); L.push(2, 3); }
  for (const [x, y, l] of points) { P.push(x * fx, y * fy); L.push(l); }
  if (!box || md.family === "sam2") { P.push(0, 0); L.push(-1); } // SAM 2 merges a box into the points and always pads
  const prevKey = prevObj === undefined ? obj : prevObj;
  const n = L.length, prev = prevKey != null ? objs.get(prevKey) : null;
  // a box alone goes to the box decoder when the model has one (Max: SAM-HQ2's, whose extra HQ mask is
  // added: much better edges for a box, worse for clicks; measured in OBJECT_SELECT.md)
  const D = box && !points.length && decBox ? decBox : dec, hq = D === decBox;
  const feeds = { ...img.feeds };
  const want = (name, f32, dims) => {
    const i = D.inputNames.indexOf(name);
    if (i < 0) return;
    feeds[name] = isHalf(D, i) ? new ort.Tensor("float16", Uint16Array.from(f32, (v) => f16.from(v)), dims) : new ort.Tensor("float32", f32, dims);
  };
  want("coords", Float32Array.from(P), [1, n, 2]);
  want("labels", Float32Array.from(L), [1, n]);
  want("mask_input", prev || new Float32Array(65536), [1, 1, 256, 256]);
  want("has_mask", Float32Array.of(prev ? 1 : 0), [1]);
  const out = await D.run(feeds);
  const mt = out[D.outputNames[0]], it = out[D.outputNames[1]];
  const md_ = mt.dims, T = md_[1], side = md_[2];
  let m = await mt.getData(), io = await it.getData();
  if (m instanceof Uint16Array) m = Float32Array.from(m, f16.to);
  if (io instanceof Uint16Array) io = Float32Array.from(io, f16.to);
  for (const t of Object.values(out)) t.dispose?.();
  const plane = side * side, at = (k) => m.subarray(k * plane, (k + 1) * plane);
  const clampLr = (src, addHq = hq) => {
    const outLr = Float32Array.from(src);
    if (addHq) { const h = at(T - 1); for (let i = 0; i < plane; i++) outLr[i] += h[i]; }
    for (let i = 0; i < plane; i++) outLr[i] = outLr[i] < -32 ? -32 : outLr[i] > 32 ? 32 : outLr[i];
    return outLr;
  };
  const [gsx, gsy] = gridMap(side);
  const clickPt = points.length === 1 && points[0][2] === 1
    ? [Math.min(side - 1, Math.max(0, Math.round((points[0][0] + 0.5) * gsx - 0.5))), Math.min(side - 1, Math.max(0, Math.round((points[0][1] + 0.5) * gsy - 0.5)))]
    : null;
  const buildMulti = () => [1, 2, 3].map((k) => {
    const arr = clampLr(at(k), false);
    const st = analyzeMask(arr, side, clickPt);
    return { k, arr, area: st.area, frac: st.area / plane, coversClick: st.coversClick, connRatio: st.connRatio, fillRatio: st.fillRatio, score: io[k] };
  }).sort((a, b) => a.area - b.area);
  const pickSmart = (list) => {
    let best = list[0];
    for (const c of list) if (c.score > best.score) best = c;
    if (!clickPt) return best;
    // Prefer a cohesive single connected whole object over a tiny clicked sub-part (e.g. a dot on a mushroom
    // or one pane of a car window) without ever jumping across separate disconnected objects or sprawling text.
    for (let i = list.length - 1; i >= 0; i--) {
      const c = list[i];
      if (c === best || c.area <= best.area * 1.35) continue;
      if (c.frac <= 0.002 || c.frac >= 0.74) continue;
      if (!c.coversClick || c.connRatio < 0.82 || c.fillRatio < 0.22 || c.score < 0.03) continue;
      if (best.frac >= 0.18 && c.score < best.score - 0.25) continue;
      return c;
    }
    return best;
  };
  const bestMultiRaw = () => { let j = 1; for (let k = 2; k < 4; k++) if (io[k] > io[j]) j = k; return j; };
  let cand = null, lr = null, score = io[0];
  if (multi && !hq && T >= 4) {
    const list = buildMulti();
    const chosen = pickSmart(list);
    const idx = Math.max(0, list.indexOf(chosen));
    lr = chosen.arr;
    score = chosen.score;
    if (!hover && decBox && points.length && points.every((p) => p[2] === 1)) {
      const ref = await refineWithHqBox(lr, side, points);
      if (ref) { lr = ref; list[idx].arr = ref; }
    }
    if (obj != null) {
      rememberState(objs, obj, lr);
      rememberState(cands, obj, { side, masks: list.map((x) => x.arr), scores: list.map((x) => x.score), idx, points: points.map((p) => [...p]), hqDone: list.map((_, i) => i === idx) });
      cand = { idx, count: list.length };
    }
  } else {
    let j = multi ? bestMultiRaw() : 0;
    if (!multi && md.stability) {
      const [d, th] = md.stability, a = at(0);
      let ai = 0, au = 0;
      for (let i = 0; i < plane; i++) { if (a[i] > d) ai++; if (a[i] > -d) au++; }
      if (au > 0 && ai / au < th) j = bestMultiRaw();
    }
    lr = clampLr(at(j));
    score = io[j];
    if (!hover && !hq && decBox && !box && points.length && points.every((p) => p[2] === 1)) {
      const ref = await refineWithHqBox(lr, side, points);
      if (ref) lr = ref;
    }
    if (obj != null) {
      rememberState(objs, obj, lr);
      cands.delete(obj);
    }
  }
  return { lr, side, score, cand };
}
/** Connected-component check around clickPt on the low-res mask grid (256×256 -> <0.4 ms). */
function analyzeMask(arr, side, clickPt) {
  let area = 0, x0 = side, y0 = side, x1 = -1, y1 = -1;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    if (arr[y * side + x] > 0) { area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const fillRatio = x1 >= 0 ? area / ((x1 - x0 + 1) * (y1 - y0 + 1)) : 0;
  if (!area || !clickPt) return { area, coversClick: false, connRatio: 0, fillRatio };
  const [cx, cy] = clickPt;
  let sx = -1, sy = -1;
  if (arr[cy * side + cx] > 0) { sx = cx; sy = cy; }
  else {
    for (let dy = -1; dy <= 1 && sx < 0; dy++) for (let dx = -1; dx <= 1 && sx < 0; dx++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx >= 0 && ny >= 0 && nx < side && ny < side && arr[ny * side + nx] > 0) { sx = nx; sy = ny; }
    }
  }
  if (sx < 0) return { area, coversClick: false, connRatio: 0, fillRatio };
  const vis = new Uint8Array(side * side);
  const q = new Int32Array(area);
  let head = 0, tail = 0;
  const start = sy * side + sx;
  vis[start] = 1; q[tail++] = start;
  while (head < tail) {
    const p = q[head++], x = p % side, y = (p - x) / side;
    if (x > 0) { const n = p - 1; if (!vis[n] && arr[n] > 0) { vis[n] = 1; q[tail++] = n; } }
    if (x + 1 < side) { const n = p + 1; if (!vis[n] && arr[n] > 0) { vis[n] = 1; q[tail++] = n; } }
    if (y > 0) { const n = p - side; if (!vis[n] && arr[n] > 0) { vis[n] = 1; q[tail++] = n; } }
    if (y + 1 < side) { const n = p + side; if (!vis[n] && arr[n] > 0) { vis[n] = 1; q[tail++] = n; } }
  }
  return { area, coversClick: true, connRatio: tail / area, fillRatio };
}
/**
 * Max 2-pass cascade: feed the chosen click mask's tight bounding box into the SAM-HQ2 high-res
 * decoder (`decBox`), keeping the HQ mask only when it strongly agrees (IoU >= 0.75) and preserves
 * every positive click point. Gives SAM-HQ2 fine-detail boundaries (+0.04 to +0.10 BIoU) on clicks.
 */
async function refineWithHqBox(lr, side, points) {
  if (!decBox || !img) return null;
  let x0 = side, y0 = side, x1 = -1, y1 = -1, area = 0;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    if (lr[y * side + x] > 0) { area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const plane = side * side, frac = area / plane;
  if (x1 < 0 || frac < 0.0025 || frac > 0.78) return null;
  const [fx, fy] = frameScale(), [gsx, gsy] = gridMap(side);
  // Convert low-res box cells back to prompt-frame coordinates with 1-cell margin
  const sx = fx / gsx, sy = fy / gsy, maxF = md.frame || md.size;
  const bx0 = Math.max(0, (x0 - 0.5) * sx), by0 = Math.max(0, (y0 - 0.5) * sy);
  const bx1 = Math.min(maxF, (x1 + 1.5) * sx), by1 = Math.min(maxF, (y1 + 1.5) * sy);
  const feeds = { ...img.feeds };
  const want = (name, f32, dims) => {
    const i = decBox.inputNames.indexOf(name);
    if (i < 0) return;
    feeds[name] = isHalf(decBox, i) ? new ort.Tensor("float16", Uint16Array.from(f32, (v) => f16.from(v)), dims) : new ort.Tensor("float32", f32, dims);
  };
  want("coords", Float32Array.from([bx0, by0, bx1, by1, 0, 0]), [1, 3, 2]);
  want("labels", Float32Array.from([2, 3, -1]), [1, 3]);
  want("mask_input", new Float32Array(65536), [1, 1, 256, 256]);
  want("has_mask", Float32Array.of(0), [1]);
  const out = await decBox.run(feeds);
  const mt = out[decBox.outputNames[0]], T = mt.dims[1];
  let m = await mt.getData();
  if (m instanceof Uint16Array) m = Float32Array.from(m, f16.to);
  for (const t of Object.values(out)) t.dispose?.();
  const hqLr = Float32Array.from(m.subarray(0, plane));
  const h = m.subarray((T - 1) * plane, T * plane);
  for (let i = 0; i < plane; i++) {
    const v = hqLr[i] + h[i];
    hqLr[i] = v < -32 ? -32 : v > 32 ? 32 : v;
  }
  let inter = 0, uni = 0;
  for (let i = 0; i < plane; i++) {
    const a = lr[i] > 0, b = hqLr[i] > 0;
    if (a && b) inter++;
    if (a || b) uni++;
  }
  if (!uni || inter / uni < 0.75) return null;
  for (const [px, py, lab] of points) {
    if (lab !== 1) continue;
    const gx = Math.min(side - 1, Math.max(0, Math.round((px + 0.5) * gsx - 0.5)));
    const gy = Math.min(side - 1, Math.max(0, Math.round((py + 0.5) * gsy - 0.5)));
    if (hqLr[gy * side + gx] <= 0) return null;
  }
  return hqLr;
}
/** Where document pixel (x + 0.5, y + 0.5) falls on the low-res grid. */
function gridMap(side) {
  const { W, H, fw, fh } = img;
  if (md.resize === "square") return [side / W, side / H];
  const S = md.size; // the grid covers the padded S×S input; the picture is its top-left fw×fh
  return [((fw / S) * side) / W, ((fh / S) * side) / H];
}
function sampler(lr, side) {
  const [sx, sy] = gridMap(side);
  return (x, y) => {
    const gx = Math.min(side - 1, Math.max(0, (x + 0.5) * sx - 0.5)), gy = Math.min(side - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const x0 = Math.floor(gx), y0 = Math.floor(gy), x1 = Math.min(side - 1, x0 + 1), y1 = Math.min(side - 1, y0 + 1), tx = gx - x0, ty = gy - y0;
    const a = lr[y0 * side + x0], b = lr[y0 * side + x1], c = lr[y1 * side + x0], d = lr[y1 * side + x1];
    return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  };
}
/** The object's box in document pixels (from the low-res cells above 0, ± one cell), or null. */
function boxOf(lr, side) {
  const [sx, sy] = gridMap(side);
  let x0 = side, y0 = side, x1 = -1, y1 = -1;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) if (lr[y * side + x] > 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const { W, H } = img;
  const bx0 = Math.max(0, Math.floor((x0 - 1) / sx)), by0 = Math.max(0, Math.floor((y0 - 1) / sy));
  const bx1 = Math.min(W, Math.ceil((x1 + 2) / sx)), by1 = Math.min(H, Math.ceil((y1 + 2) / sy));
  return bx1 > bx0 && by1 > by0 ? { x: bx0, y: by0, w: bx1 - bx0, h: by1 - by0 } : null;
}

/**
 * Clicks [[x, y, label]…] (document pixels; 1 = object, 0 = not) and/or a box → the object.
 * `hover`: a tint the size of `pw×ph` (the document scaled down). Else the full-resolution mask of
 * the object's box (white with alpha) and its outline (polygons, document pixels).
 */
function materializeMask(lr, side, score, t0, tDec, cand = null) {
  const at = sampler(lr, side);
  const b = boxOf(lr, side);
  if (!b) return { mask: null, score, cand, ms: { dec: tDec - t0 } };
  const { x: bx, y: by, w, h } = b;
  const L = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) L[y * w + x] = at(bx + x, by + y);
  const A = img.full ? refineEdge(L, bx, by, w, h) : null;
  const c = new OffscreenCanvas(w, h), g = c.getContext("2d");
  const strip = Math.max(1, Math.min(h, Math.floor(4e6 / w)));
  for (let y0 = 0; y0 < h; y0 += strip) {
    const sh = Math.min(strip, h - y0), id = g.createImageData(w, sh), d = id.data;
    for (let yy = 0; yy < sh; yy++) {
      const y = y0 + yy;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let a;
        if (A) a = A[i];
        else {
          const v = L[i], gx = (L[x + 1 < w ? i + 1 : i] - L[x > 0 ? i - 1 : i]) * 0.5, gy = (L[y + 1 < h ? i + w : i] - L[y > 0 ? i - w : i]) * 0.5;
          a = 0.5 + v / (Math.hypot(gx, gy) || 1e-6);
          a = a < 0 ? 0 : a > 1 ? 1 : a;
        }
        const o = (yy * w + x) * 4;
        d[o] = d[o + 1] = d[o + 2] = 255; d[o + 3] = Math.round(a * 255);
      }
    }
    g.putImageData(id, 0, y0);
  }
  if (A) for (let i = 0; i < A.length; i++) L[i] = A[i] - 0.5;
  const polys = outline(L, w, h, bx, by);
  return { mask: c.transferToImageBitmap(), x: bx, y: by, w, h, polys, score, cand, ms: { dec: tDec - t0, total: performance.now() - t0 } };
}
async function pickCand({ obj, nextObj = null, idx }) {
  if (!img) throw new Error("not ready");
  const c = cands.get(obj);
  if (!c) return { mask: null };
  const i = ((idx % c.masks.length) + c.masks.length) % c.masks.length;
  const t0 = performance.now();
  const masks = c.masks.slice(), hqDone = c.hqDone ? c.hqDone.slice() : null;
  if (decBox && hqDone && !hqDone[i] && c.points?.length) {
    hqDone[i] = true;
    const ref = await refineWithHqBox(masks[i], c.side, c.points);
    if (ref) masks[i] = ref;
  }
  const lr = masks[i];
  const target = nextObj != null ? nextObj : obj;
  rememberState(objs, target, lr);
  rememberState(cands, target, { ...c, masks, hqDone, idx: i });
  const tDec = performance.now();
  return materializeMask(lr, c.side, c.scores[i], t0, tDec, { idx: i, count: masks.length });
}
async function decode({ points = [], box = null, obj = null, prevObj = undefined, multi = false, hover = null }) {
  if (!dec || !img) throw new Error("not ready");
  const t0 = performance.now();
  const { lr, side, score, cand } = await runDecoder(points, box, obj, multi, !!hover, prevObj);
  const tDec = performance.now();
  if (hover) {
    const at = sampler(lr, side);
    const { pw, ph } = hover, sx = img.W / pw, sy = img.H / ph;
    const c = new OffscreenCanvas(pw, ph), g = c.getContext("2d"), id = g.createImageData(pw, ph), d = id.data;
    let any = false;
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const v = at((x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5);
      if (v > 0) { const o = (y * pw + x) * 4; d[o + 3] = 255; d[o] = d[o + 1] = d[o + 2] = 255; any = true; }
    }
    g.putImageData(id, 0, 0);
    return { mask: any ? c.transferToImageBitmap() : null, score, ms: { dec: tDec - t0, total: performance.now() - t0 } };
  }
  return materializeMask(lr, side, score, t0, tDec, cand);
}

/**
 * Colour guided filter (He et al.; the same maths and settings as bg.js) of the object's probability,
 * guided by the picture: computed on a grid at the picture's ≤ 1024 px scale, applied at full resolution
 * in the band where the model is unsure. Returns alpha (0…1) for the w×h box at (bx, by).
 */
function refineEdge(L, bx, by, w, h) {
  const { W, H, full } = img, fs = full.width / W;
  const s = Math.min(1, 1024 / Math.max(W, H));
  const gw = Math.max(2, Math.round(w * s)), gh = Math.max(2, Math.round(h * s)), N = gw * gh;
  const gc = new OffscreenCanvas(gw, gh), gg = gc.getContext("2d", { willReadFrequently: true });
  gg.imageSmoothingQuality = "high";
  gg.drawImage(full, bx * fs, by * fs, w * fs, h * fs, 0, 0, gw, gh);
  const gp = gg.getImageData(0, 0, gw, gh).data;
  const R = new Float32Array(N), G = new Float32Array(N), B = new Float32Array(N), p = new Float32Array(N), cnt = new Float32Array(N);
  for (let i = 0; i < N; i++) { R[i] = gp[i * 4] / 255; G[i] = gp[i * 4 + 1] / 255; B[i] = gp[i * 4 + 2] / 255; }
  // the logits averaged over each grid cell (area resize), then the probability
  const cx = gw / w, cy = gh / h;
  for (let y = 0; y < h; y++) { const gy = Math.min(gh - 1, Math.floor(y * cy)) * gw; for (let x = 0; x < w; x++) { const j = gy + Math.min(gw - 1, Math.floor(x * cx)); p[j] += L[y * w + x]; cnt[j]++; } }
  for (let i = 0; i < N; i++) p[i] = 1 / (1 + Math.exp(-(p[i] / (cnt[i] || 1))));
  const r = 3, eps = 1e-3, t = new Float32Array(N);
  const box = (a, rr = r) => boxF(a, gw, gh, rr, t);
  const mul = (a, b) => { const o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = a[i] * b[i]; return o; };
  const mR = box(Float32Array.from(R)), mG = box(Float32Array.from(G)), mB = box(Float32Array.from(B)), mp = box(Float32Array.from(p));
  const cR = box(mul(R, p)), cG = box(mul(G, p)), cB = box(mul(B, p));
  const vRR = box(mul(R, R)), vRG = box(mul(R, G)), vRB = box(mul(R, B)), vGG = box(mul(G, G)), vGB = box(mul(G, B)), vBB = box(mul(B, B));
  for (let i = 0; i < N; i++) {
    const r0 = mR[i], g0 = mG[i], b0 = mB[i], m = mp[i];
    const ir = cR[i] - r0 * m, ig = cG[i] - g0 * m, ib = cB[i] - b0 * m;
    const a11 = vRR[i] - r0 * r0 + eps, a12 = vRG[i] - r0 * g0, a13 = vRB[i] - r0 * b0;
    const a22 = vGG[i] - g0 * g0 + eps, a23 = vGB[i] - g0 * b0, a33 = vBB[i] - b0 * b0 + eps;
    const i11 = a22 * a33 - a23 * a23, i12 = a13 * a23 - a12 * a33, i13 = a12 * a23 - a13 * a22;
    const i22 = a11 * a33 - a13 * a13, i23 = a12 * a13 - a11 * a23, i33 = a11 * a22 - a12 * a12;
    const det = a11 * i11 + a12 * i12 + a13 * i13 || 1e-12;
    const aR = (ir * i11 + ig * i12 + ib * i13) / det, aG = (ir * i12 + ig * i22 + ib * i23) / det, aB = (ir * i13 + ig * i23 + ib * i33) / det;
    cR[i] = aR; cG[i] = aG; cB[i] = aB; mp[i] = m - aR * r0 - aG * g0 - aB * b0;
  }
  const maps = [box(cR), box(cG), box(cB), box(mp)];
  // the band: within 2r grid cells of the model's 50 % edge (measured a little better than the
  // model-uncertainty band that bg.js uses: OBJECT_SELECT.md)
  const dist = edgeDistance(p, gw, gh), wgt = new Float32Array(N);
  for (let i = 0; i < N; i++) wgt[i] = Math.max(0, 1 - dist[i] / (r * 2));
  box(wgt, r * 2);
  for (let i = 0; i < N; i++) wgt[i] = Math.min(1, wgt[i] * 4);
  maps.push(wgt);
  // full resolution, in strips
  const A = new Float32Array(w * h);
  const fc = new OffscreenCanvas(w, Math.min(h, Math.max(1, Math.floor(4e6 / w)))), fg = fc.getContext("2d", { willReadFrequently: true });
  const x0 = new Int32Array(w), x1 = new Int32Array(w), tx = new Float32Array(w);
  for (let x = 0; x < w; x++) { const v = Math.min(gw - 1, Math.max(0, (x + 0.5) * cx - 0.5)); x0[x] = Math.floor(v); x1[x] = Math.min(gw - 1, x0[x] + 1); tx[x] = v - x0[x]; }
  const v = new Float32Array(5);
  for (let ys = 0; ys < h; ys += fc.height) {
    const sh = Math.min(fc.height, h - ys);
    fg.clearRect(0, 0, w, sh);
    fg.drawImage(full, bx * fs, (by + ys) * fs, w * fs, sh * fs, 0, 0, w, sh);
    const d = fg.getImageData(0, 0, w, sh).data;
    for (let yy = 0; yy < sh; yy++) {
      const y = ys + yy, gyv = Math.min(gh - 1, Math.max(0, (y + 0.5) * cy - 0.5)), r0 = Math.floor(gyv), r1 = Math.min(gh - 1, r0 + 1), ty = gyv - r0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x, l = L[i];
        // outside the band: the model's 0 contour, anti-aliased (solid inside: a probability like 0.97
        // would leave 3 % behind on Delete); inside it: the guided filter's alpha
        const gx = (L[x + 1 < w ? i + 1 : i] - L[x > 0 ? i - 1 : i]) * 0.5, gy = (L[y + 1 < h ? i + w : i] - L[y > 0 ? i - w : i]) * 0.5;
        let pp = 0.5 + l / (Math.hypot(gx, gy) || 1e-6);
        pp = pp < 0 ? 0 : pp > 1 ? 1 : pp;
        const a00 = r0 * gw + x0[x], a01 = r0 * gw + x1[x], a10 = r1 * gw + x0[x], a11 = r1 * gw + x1[x], u = tx[x];
        const w00 = (1 - u) * (1 - ty), w01 = u * (1 - ty), w10 = (1 - u) * ty, w11 = u * ty;
        for (let k = 0; k < 5; k++) { const M = maps[k]; v[k] = M[a00] * w00 + M[a01] * w01 + M[a10] * w10 + M[a11] * w11; }
        if (v[4] > 1e-3) {
          const o = (yy * w + x) * 4, q = v[0] * (d[o] / 255) + v[1] * (d[o + 1] / 255) + v[2] * (d[o + 2] / 255) + v[3];
          pp += (q - pp) * v[4];
        }
        A[i] = pp < 0 ? 0 : pp > 1 ? 1 : pp;
      }
    }
  }
  return A;
}

/** Distance (grid cells, 3-4 chamfer) from each cell to the nearest cell on the other side of p = 0.5. */
function edgeDistance(p, w, h) {
  const N = w * h, INF = 1e9, inside = new Uint8Array(N);
  for (let i = 0; i < N; i++) inside[i] = p[i] > 0.5 ? 1 : 0;
  const pass = (src) => { // distance from every cell to the nearest cell where src is 0
    const d = new Float32Array(N);
    for (let i = 0; i < N; i++) d[i] = src[i] ? INF : 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) { v = Math.min(v, d[i - w] + 3); if (x > 0) v = Math.min(v, d[i - w - 1] + 4); if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4); }
      d[i] = v;
    }
    for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < h - 1) { v = Math.min(v, d[i + w] + 3); if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4); if (x > 0) v = Math.min(v, d[i + w - 1] + 4); }
      d[i] = v;
    }
    return d;
  };
  const a = pass(inside), b = pass(inside.map((v) => 1 - v)), out = new Float32Array(N);
  for (let i = 0; i < N; i++) out[i] = Math.min(a[i] + b[i], 3e8) / 3; // one of them is 0 (as cv2: the distance from each side, added)
  return out;
}

/**
 * Refine: the selection's alpha `sam` and the background remover's alpha `bir` over the same w×h crop at
 * (x, y). `bir` is used only within r ≈ 2 % of the crop diagonal of the selection's 50 % edge (fading
 * out over r / 2), so whole parts can't appear or vanish. → the new mask (cut to its box) and outline.
 */
function blend({ sam, bir, w, h, x, y }) {
  const N = w * h, p = new Float32Array(N);
  for (let i = 0; i < N; i++) p[i] = sam[i] / 255;
  const r = Math.max(3, Math.round(0.02 * Math.hypot(w, h)));
  const d = edgeDistance(p, w, h), a = new Float32Array(N);
  for (let i = 0; i < N; i++) { const k = Math.min(1, Math.max(0, 1.5 - d[i] / r)); a[i] = p[i] + (bir[i] / 255 - p[i]) * k; }
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) if (a[yy * w + xx] > 0.002) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
  if (x1 < 0) return { mask: null };
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1, c = new OffscreenCanvas(bw, bh), g = c.getContext("2d"), id = g.createImageData(bw, bh), L = new Float32Array(bw * bh);
  for (let yy = 0; yy < bh; yy++) for (let xx = 0; xx < bw; xx++) {
    const v = a[(y0 + yy) * w + x0 + xx], o = (yy * bw + xx) * 4;
    id.data[o] = id.data[o + 1] = id.data[o + 2] = 255; id.data[o + 3] = Math.round(v * 255);
    L[yy * bw + xx] = v - 0.5;
  }
  g.putImageData(id, 0, 0);
  return { mask: c.transferToImageBitmap(), x: x + x0, y: y + y0, w: bw, h: bh, polys: outline(L, bw, bh, x + x0, y + y0) };
}
