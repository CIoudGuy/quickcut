// QuickCut Photo: AI object selection (the "Object" shape of the Select tool). The model runs in
// objsel-worker.js; this module turns pointer input into prompts and the result into an ordinary
// selection ({kind: "px"}: a mask cut to the object's box, with its outline for the ants), so every
// selection operation (Delete, Copy to layer, masks, crop…) and undo work as with the other shapes.
//   hover: the object under the cursor is tinted · click: select it · Shift click: add (inside the
//   current object: refine it) · Alt click: subtract (inside it: remove that part) · drag: the object
//   in the box · Subject: the main subject · Refine: the selected object's edges redone with the background
//   remover's model.
// Tiers (see OBJECT_SELECT.md): Fast = SAM 2.1 tiny, anywhere (GPU or CPU); Max = SAM 2.1 large + SAM-HQ2's box
// decoder, needs a 16-bit-float WebGPU GPU.
import { icon, h, esc, toast, openLayer } from "../shared/ui.js";

/** Select-tool shape icon (corners around an object) and the Subject button's icon (16×16 paths). */
export const OBJ_ICON = "M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11M8 5c1.7 0 3 1.3 3 3s-1.3 3-3 3-3-1.3-3-3 1.3-3 3-3z";
const SUBJ_ICON = "M8 2.8a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4zM3.8 13.5c.5-2.6 2.1-4 4.2-4s3.7 1.4 4.2 4";
const TIERS = [["fast", "Fast"], ["max", "Max"]];
const HOVER_PX = 768; // hover tint resolution (long side)
const ENC_PX = 1024; // composite sent to the encoder (long side)

export function createObjSel(api) {
  const S = { w: null, seq: 0, pending: new Map(), st: null, ready: null, tier: null, ep: null, emb: null, embKey: "", ver: "", cur: null, hov: null, hovBusy: false, hovNext: null, job: null, el: null, objSeq: 0, hoverOn: true, sampleMode: "all" };
  try {
    S.tierPref = localStorage.getItem("quickcut.photo.osq") || "fast";
    S.hoverOn = localStorage.getItem("quickcut.photo.oshov") !== "0";
    S.sampleMode = localStorage.getItem("quickcut.photo.ossmp") === "layer" ? "layer" : "all";
  } catch { S.tierPref = "fast"; }
  const epPref = () => { try { return localStorage.getItem("quickcut.photo.bgep") === "wasm" ? "wasm" : "auto"; } catch { return "auto"; } };
  const setEpPref = (v) => { try { if (v === "wasm") localStorage.setItem("quickcut.photo.bgep", "wasm"); else localStorage.removeItem("quickcut.photo.bgep"); } catch {} };

  // ── worker ──
  function worker() {
    if (S.w) return S.w;
    const wk = new Worker(new URL("./objsel-worker.js", import.meta.url), { type: "module" });
    wk.onmessage = (e) => {
      const d = e.data;
      if (d.idle) { if (!S.pending.size) end(); return; }
      const p = S.pending.get(d.id);
      if (!p) return;
      if (d.progress) { p.onProgress?.(d); return; }
      S.pending.delete(d.id);
      d.error ? p.reject(Object.assign(new Error(d.error), { cancelled: d.cancelled })) : p.resolve(d);
    };
    wk.onerror = (e) => { e.preventDefault?.(); for (const p of S.pending.values()) p.reject(new Error(e.message || "worker failed")); S.pending.clear(); end(); };
    return (S.w = wk);
  }
  function call(msg, transfer = [], onProgress = null) {
    const wk = worker();
    return new Promise((resolve, reject) => { const id = ++S.seq; S.pending.set(id, { resolve, reject, onProgress }); wk.postMessage({ ...msg, id }, transfer); });
  }
  /** End the worker (idle, failure or a different model): frees its memory; the next use starts it again. */
  function end() {
    S.w?.terminate();
    S.w = null;
    for (const p of S.pending.values()) p.reject(Object.assign(new Error("cancelled"), { cancelled: true }));
    S.pending.clear();
    S.ready = null; S.emb = null; S.embKey = ""; S.hov = null; S.cur = null;
  }

  const tierOk = (t) => !S.st?.models?.[t]?.unfit && !(t === "max" && epPref() === "wasm");
  const pickTier = () => (TIERS.some((x) => x[0] === S.tierPref) && tierOk(S.tierPref) ? S.tierPref : "fast");
  async function status() { S.st = await call({ op: "status" }); return S.st; }

  /** The model is on the device and started, and the picture is encoded. Asks before a download. */
  async function ready({ ask = true, quiet = false } = {}) {
    const tier = pickTier(), ep = epPref();
    if (S.ready && S.tier === tier && S.ep === ep) await S.ready;
    else {
      if (S.w && (S.tier !== tier || S.ep !== ep)) end();
      if (!S.st) await status();
      const m = S.st.models[tier];
      if (!m) throw new Error("Not available");
      if (m.bytes && !ask) return false;
      if (m.bytes && !(await askDownload(tier))) return false;
      S.tier = pickTier(); S.ep = ep;
      const job = quiet ? null : progressCard("Starting…");
      S.ready = call({ op: "init", tier: S.tier, ep }, [], (d) => {
        if (!job) return;
        if (d.stage === "download") job.set(`Downloading ${Math.round(d.loaded / 1e6)} / ${Math.round(d.total / 1e6)} MB`, d.loaded / d.total);
        else if (d.stage === "load") job.set("Starting…", null);
      }).then((r) => { S.info = r.info; S.st = null; return r; }).finally(() => job?.done());
      try { await S.ready; } catch (e) { S.ready = null; throw e; }
    }
    await embedded(quiet);
    return true;
  }
  /** The document's current look through the encoder (once per change of the picture). */
  async function embedded(quiet) {
    const d = api.doc(), ver = `${S.sampleMode}|${api.ver()}`;
    if (S.emb && S.ver === ver) return S.emb;
    const s = Math.min(1, ENC_PX / Math.max(d.w, d.h));
    const c = api.flat(s, S.sampleMode);
    const key = `${S.sampleMode}|${d.w}x${d.h}|${hash(c)}`;
    S.ver = ver;
    if (S.emb && S.embKey === key) return S.emb;
    const job = quiet ? null : progressCard("Analyzing…", null, 400);
    const bm = c.transferToImageBitmap ? c.transferToImageBitmap() : await createImageBitmap(c);
    // the picture at full size (<= 40 MP) for edges that follow it
    const fs = Math.min(1, Math.sqrt(40e6 / (d.w * d.h))), fc = s === 1 ? null : api.flat(fs, S.sampleMode);
    const full = fc ? fc.transferToImageBitmap() : await createImageBitmap(bm);
    S.embKey = key; S.cur = null; S.hov = null;
    S.emb = call({ op: "embed", bitmap: bm, full, key, W: d.w, H: d.h }, [bm, full]).finally(() => job?.done());
    try { await S.emb; } catch (e) { S.emb = null; S.embKey = ""; throw e; }
    return S.emb;
  }
  function hash(c) {
    const g = c.getContext("2d", { willReadFrequently: true }), dt = g.getImageData(0, 0, c.width, c.height).data;
    let h1 = 2166136261 >>> 0, h2 = 0;
    const u = new Uint32Array(dt.buffer, dt.byteOffset, dt.byteLength >> 2);
    for (let i = 0; i < u.length; i++) { h1 = Math.imul(h1 ^ u[i], 16777619) >>> 0; h2 = (h2 + u[i] * (i | 1)) >>> 0; }
    return `${h1.toString(36)}${h2.toString(36)}`;
  }

  // ── UI pieces ──
  function progressCard(text, f = null, delay = 0, manual = false) {
    let el = null, shown = false, gone = false;
    const show = () => {
      if (gone || shown) return;
      shown = true;
      el = h(`<div class="ph-bgjob float" role="status" aria-live="polite"><span class="t"><b>Object select</b><span class="s"></span></span><span class="progress"><span></span></span><button class="btn-g sm" type="button">Cancel</button></div>`);
      el.querySelector("button").onclick = () => { call({ op: "cancel" }).catch(() => {}); end(); done(); };
      api.stage.append(el);
      set(text, f);
    };
    const set = (t, ff) => {
      text = t; f = ff;
      if (!el) return;
      el.querySelector(".s").textContent = t;
      const pr = el.querySelector(".progress");
      pr.classList.toggle("indeterminate", ff == null);
      pr.firstElementChild.style.width = ff == null ? "" : `${Math.round(ff * 100)}%`;
    };
    const done = () => { gone = true; el?.remove(); };
    if (manual) {} else if (delay) setTimeout(show, delay); else show();
    return { set, done, show };
  }
  const fmtMB = (b) => `${Math.round(b / 1e6)} MB`;
  function tierList(cur) {
    return `<div class="ph-qlist" role="radiogroup" aria-label="Model">${TIERS.map(([id, n]) => {
      const m = S.st?.models?.[id], no = m?.unfit || (id === "max" && epPref() === "wasm" ? "Needs the GPU" : "");
      const sz = m ? (m.bytes ? `${icon("download", 12)}${fmtMB(m.bytes)}` : fmtMB(m.size)) : "";
      return `<button type="button" role="radio" data-ot="${id}" aria-checked="${cur === id}" ${no ? `aria-disabled="true" data-no="${esc(no)}" title="${n}: ${esc(no)}"` : `title="${n}"`}><span class="n">${n}</span><span class="sz">${sz}</span></button>`;
    }).join("")}</div>`;
  }
  function setTier(t) {
    if (!tierOk(t)) return false;
    const changed = S.tierPref !== t;
    S.tierPref = t;
    try { localStorage.setItem("quickcut.photo.osq", t); } catch {}
    if (changed) {
      S.hov = null;
      if (S.w && S.tier && S.tier !== t) end();
      api.invalidate();
      if (S.st?.models?.[t]?.cached) warm();
    }
    return true;
  }
  function askDownload() {
    return new Promise((resolve) => {
      const el = h(`<section class="ph-pop ph-bgask" role="dialog" aria-label="Object select">
        <div class="pop-head"><span class="pop-title">Object select</span><button class="ib" type="button" data-b="close" aria-label="Close">${icon("x")}</button></div>
        <div class="field-label ph-q">${tierList(pickTier())}</div>
        <button class="btn-p big" type="button" data-b="go"></button>
        <button class="btn-g big" type="button" data-b="close">Not now</button></section>`);
      const go = el.querySelector('[data-b="go"]');
      const label = () => { const m = S.st?.models?.[pickTier()]; go.innerHTML = m?.bytes ? `${icon("download")}Download ${fmtMB(m.bytes)}` : "Select"; };
      label();
      let answered = false;
      const L = openLayer(el, { center: true, width: 340, reopen: false, onClose: () => { if (!answered) resolve(false); } });
      el.addEventListener("click", (e) => {
        const t = e.target.closest("[data-ot]");
        if (t) {
          if (t.getAttribute("aria-disabled") === "true") { toast(t.dataset.no, { info: true, ms: 4000 }); return; }
          setTier(t.dataset.ot);
          for (const x of el.querySelectorAll("[data-ot]")) x.setAttribute("aria-checked", String(x.dataset.ot === pickTier()));
          label(); api.renderProps(); return;
        }
        const b = e.target.closest("[data-b]");
        if (!b) return;
        answered = true;
        L.close();
        if (b.dataset.b === "go") { try { navigator.storage?.persist?.().catch(() => {}); } catch {} resolve(true); } else resolve(false);
      });
      requestAnimationFrame(() => go.focus());
    });
  }

  // ── prompts → selection ──
  const inBox = (b, x, y, m = 0) => b && x >= b.x - m && y >= b.y - m && x <= b.x + b.w + m && y <= b.y + b.h + m;
  function shapeOf(r) {
    const path = new Path2D(), P = r.polys;
    for (let i = 0; i < P.length;) {
      const n = P[i++];
      for (let k = 0; k < n; k++, i += 2) k ? path.lineTo(P[i], P[i + 1]) : path.moveTo(P[i], P[i + 1]);
      path.closePath();
    }
    return { kind: "px", x: r.x, y: r.y, w: r.w, h: r.h, c: r.mask, path };
  }
  /** One prompt (a click or a box) with the selection mode the modifiers chose. */
  async function prompt({ pt = null, box = null, op }) {
    const sel = api.selection();
    let cur = S.cur && sel === S.cur.sel ? S.cur : null; // after an undo or another selection, a new object
    let label;
    // Shift / Alt click inside the current object's box: one more point for that object (the model
    // re-predicts the whole object); elsewhere: a new object added to / subtracted from the selection
    const near = (p) => Math.hypot(p[0] - pt[0], p[1] - pt[1]) < 0.04 * Math.max(cur.bb.w, cur.bb.h) + 4;
    if (pt && cur && op === "sub" && cur.points.some((p) => near(p))) {
      // Alt click on an existing pin removes that pin (the last positive pin removes the object)
      cur = { ...cur, id: ++S.objSeq, points: cur.points.filter((p) => !near(p)), cand: null };
      label = "Remove from object";
      if (!cur.points.some((p) => p[2] === 1) && !cur.box) {
        const next = cur.op === "new" ? null : cur.base;
        S.cur = null; S.hov = null;
        api.setSelection(next, label);
        return;
      }
    } else if (pt && cur && (op === "add" || op === "sub") && inBox(cur.bb, pt[0], pt[1], 0.03 * Math.max(cur.bb.w, cur.bb.h))) {
      cur = { ...cur, points: [...cur.points, [pt[0], pt[1], op === "add" ? 1 : 0]], cand: null };
      label = op === "add" ? "Add to object" : "Remove from object";
    } else {
      cur = { id: ++S.objSeq, points: pt ? [[pt[0], pt[1], 1]] : [], box, op, base: op === "new" ? null : sel, cand: null };
      label = { new: "Select object", add: "Add object", sub: "Subtract object", int: "Intersect object" }[op];
    }
    const multi = !cur.box && cur.points.length === 1;
    const r = await call({ op: "decode", points: cur.points, box: cur.box, obj: cur.id, multi });
    S.stats = r.ms;
    if (!r.mask && cur.points.length < 2) { toast("Nothing found there", { info: true, ms: 1500 }); return; }
    // (a refined object can end up empty: then only what was selected before it is left)
    const next = r.mask ? api.combine(cur.base, cur.op, shapeOf(r)) : cur.op === "sub" || cur.op === "int" ? cur.base : cur.op === "add" ? cur.base : null;
    if (r.mask) cur.bb = { x: r.x, y: r.y, w: r.w, h: r.h };
    cur.cand = r.cand || null;
    cur.sel = next;
    S.cur = cur;
    S.hov = null;
    api.setSelection(next, label);
    api.renderProps();
  }
  const hasCands = () => !!(S.cur && S.cur.sel === api.selection() && S.cur.cand && S.cur.cand.count > 1);
  async function pickCand(idx) {
    if (!hasCands() || busy) return;
    const cur = S.cur;
    busy = (async () => {
      try {
        const r = await call({ op: "pickCand", obj: cur.id, idx });
        if (!r.mask) return;
        const next = api.combine(cur.base, cur.op, shapeOf(r));
        const nextCur = { ...cur, bb: { x: r.x, y: r.y, w: r.w, h: r.h }, cand: r.cand, sel: next };
        S.cur = nextCur;
        S.hov = null;
        api.setSelection(next, "Object scope");
        api.renderProps();
      } catch (e) { if (!e.cancelled) toast(e.message || "Object select failed", { bad: true }); }
    })().finally(() => { busy = null; api.invalidate(); });
    return busy;
  }
  function cycleCand(dir = 1) {
    if (!hasCands()) return false;
    const c = S.cur.cand;
    pickCand((c.idx + dir + c.count) % c.count);
    return true;
  }

  let busy = null;
  async function run(fn) {
    if (busy) return;
    busy = (async () => {
      try { if (!(await ready())) return; await fn(); }
      catch (e) { if (!e.cancelled) { console.warn("objsel:", e); toast(e.message || "Object select failed", { bad: true }); } }
    })().finally(() => { busy = null; api.invalidate(); });
    return busy;
  }

  /** Select tool, Object shape: pointer down → a click or a box. */
  function gesture(p, e) {
    const sel = api.selection(), op = sel ? api.opOf(e) : "new";
    const [x0, y0] = api.toDoc(p);
    let moved = false;
    return {
      draft: null,
      move(q2) {
        if (!moved && Math.hypot(q2.x - p.x, q2.y - p.y) < 4) return;
        moved = true;
        const [x, y] = api.toDoc(q2), d = api.doc();
        const ax = Math.max(0, Math.min(x0, x)), ay = Math.max(0, Math.min(y0, y)), bx = Math.min(d.w, Math.max(x0, x)), by = Math.min(d.h, Math.max(y0, y));
        this.draft = { kind: "rect", x: ax, y: ay, w: bx - ax, h: by - ay };
        S.hov = null;
        api.invalidate();
      },
      end() {
        const b = this.draft;
        this.draft = null;
        const d = api.doc();
        if (moved && b && b.w >= 2 && b.h >= 2) run(() => prompt({ box: [b.x, b.y, b.x + b.w, b.y + b.h], op }));
        else if (!moved && x0 >= 0 && y0 >= 0 && x0 < d.w && y0 < d.h) run(() => prompt({ pt: [x0, y0], op }));
        api.invalidate();
      },
      cancel() { this.draft = null; api.invalidate(); },
    };
  }

  /** The pointer moved over the picture (no button): tint the object under it. */
  function hover(p) {
    if (!p || !S.hoverOn || !api.active()) { if (S.hov) { S.hov = null; api.invalidate(); } S.hovNext = null; return; }
    const [x, y] = api.toDoc(p), d = api.doc();
    if (x < 0 || y < 0 || x >= d.w || y >= d.h) { if (S.hov) { S.hov = null; api.invalidate(); } return; }
    S.hovNext = [x, y];
    pumpHover();
  }
  async function pumpHover() {
    if (S.hovBusy || busy || !S.hovNext) return;
    // only once the chosen tier/device is started and the picture encoded (hovering never downloads anything)
    if (!S.ready || S.tier !== pickTier() || S.ep !== epPref()) { warm(); return; }
    const pt = S.hovNext;
    S.hovNext = null;
    S.hovBusy = true;
    try {
      await S.ready;
      await embedded(true);
      const d = api.doc(), s = Math.min(1, HOVER_PX / Math.max(d.w, d.h)), pw = Math.max(1, Math.round(d.w * s)), ph = Math.max(1, Math.round(d.h * s));
      const r = await call({ op: "decode", points: [[pt[0], pt[1], 1]], multi: true, hover: { pw, ph } });
      S.hoverMs = r.ms;
      S.hov = r.mask ? { mask: r.mask, tint: null, at: pt } : null;
      api.invalidate();
    } catch { S.hov = null; }
    finally { S.hovBusy = false; }
    if (S.hovNext) requestAnimationFrame(pumpHover);
  }
  /** Start the model in the background when it is already on this device (no download). */
  let warming = false;
  async function warm() {
    if (warming || busy) return;
    if (S.ready && S.tier === pickTier() && S.ep === epPref()) return;
    warming = true;
    try { await ready({ ask: false, quiet: true }); } catch {} finally { warming = false; }
    if (S.hovNext && S.ready && S.tier === pickTier() && S.ep === epPref()) pumpHover();
  }

  /** Draw the hover tint and active prompt pins (called from the page's overlay pass with doc -> device-pixel matrix M). */
  function draw(ctx, M, accent) {
    if (!api.active()) return;
    const hv = S.hov;
    if (hv && S.hoverOn && !busy) {
      const d = api.doc();
      if (!hv.tint) {
        const c = new OffscreenCanvas(hv.mask.width, hv.mask.height), g = c.getContext("2d");
        g.drawImage(hv.mask, 0, 0);
        g.globalCompositeOperation = "source-in";
        g.fillStyle = accent || "#2F6FEB";
        g.fillRect(0, 0, c.width, c.height);
        hv.tint = c;
      }
      ctx.save();
      ctx.setTransform(M[0], M[1], M[2], M[3], M[4], M[5]);
      ctx.globalAlpha = 0.38;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(hv.tint, 0, 0, d.w, d.h);
      ctx.restore();
    }
    const cur = S.cur;
    if (cur && cur.sel === api.selection() && cur.points.length) {
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const r = 6.5 * dpr, arm = 2.8 * dpr;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.lineCap = "round";
      for (const [x, y, lab] of cur.points) {
        const sx = M[0] * x + M[2] * y + M[4], sy = M[1] * x + M[3] * y + M[5];
        ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = lab === 1 ? (accent || "#2F6FEB") : "#EF4444";
        ctx.fill();
        ctx.lineWidth = 1.75 * dpr;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(sx - arm, sy); ctx.lineTo(sx + arm, sy);
        if (lab === 1) { ctx.moveTo(sx, sy - arm); ctx.lineTo(sx, sy + arm); }
        ctx.lineWidth = 1.6 * dpr;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  /**
   * Subject: the main subject, from the background remover's model (BiRefNet, bg.js: the quality picked
   * there) on the whole picture; its soft, edge-refined alpha becomes the selection. (Measured against the
   * segmentation models' own guesses in OBJECT_SELECT.md.)
   */
  /** The background remover's model started (asks before a download; the title names what needs it). */
  async function bgReady(title, job) {
    const bg = api.bg;
    let model = bg.model();
    const st = await bg.call({ op: "status", model });
    // When Smart Selector is on Max and the user hasn't picked a custom high-res bg model, prefer BiRefNet 1024
    // whenever it fits the GPU and is either already cached or 512 isn't cached yet.
    const hi = st.models?.["birefnet-1024"];
    if (pickTier() === "max" && model === "birefnet-512" && hi && !hi.unfit && (hi.cached || !st.models?.["birefnet-512"]?.cached)) {
      model = "birefnet-1024";
    }
    const m = st.models?.[model];
    if (!m) throw new Error("Not available");
    if (m.bytes && !(await askSubject(m.bytes, title))) return false;
    job.show();
    await bg.call({ op: "init", model, ep: bg.ep() }, [], (d) => {
      if (d.stage === "download") job.set(`Downloading ${Math.round(d.loaded / 1e6)} / ${Math.round(d.total / 1e6)} MB`, d.loaded / d.total);
    });
    job.set("Analyzing…", null);
    return true;
  }
  function subject() {
    if (busy) return busy;
    busy = (async () => {
      const job = progressCard("Starting…", null, 0, true);
      try {
        if (!(await bgReady("Subject", job))) return;
        const c = api.flat(1, S.sampleMode);
        const bm = c.transferToImageBitmap ? c.transferToImageBitmap() : await createImageBitmap(c);
        const r = await api.bg.call({ op: "run", bitmap: bm, opts: {} }, [bm]);
        r.color?.close?.();
        // the subject's box and outline from its alpha (in the object-selection worker)
        const o = await call({ op: "outline", alpha: r.alpha, w: r.w, h: r.h }, [r.alpha.buffer]);
        if (!o.box) { r.mask.close?.(); toast("No subject found", { info: true, ms: 1500 }); return; }
        const b = o.box, cc = new OffscreenCanvas(b.w, b.h);
        cc.getContext("2d").drawImage(r.mask, -b.x, -b.y);
        r.mask.close?.();
        const shape = shapeOf({ x: b.x, y: b.y, w: b.w, h: b.h, mask: cc, polys: o.polys });
        S.cur = null;
        api.setSelection(shape, "Select subject");
      } catch (e) { if (!e.cancelled) { console.warn("objsel subject:", e); toast(e.message || "Subject failed", { bad: true }); } }
      finally { job.done(); }
    })().finally(() => { busy = null; api.invalidate(); });
    return busy;
  }
  /**
   * Refine: the selected object's edges from the background remover's model run on the object's box
   * (+ 15 %), blended in only within ~2 % of the box diagonal around the segmentation's edge, so it can't
   * add or drop whole parts. Measured on fine detail (DIS5K: box IoU 0.66 → 0.78): OBJECT_SELECT.md.
   */
  function refineSel() {
    const sel = api.selection();
    if (busy || !sel) return busy;
    const b = sel.kind === "px" ? sel : api.selBounds?.(sel);
    if (!b || b.w < 1 || b.h < 1) return busy;
    busy = (async () => {
      const job = progressCard("Starting…", null, 0, true);
      try {
        if (!(await bgReady("Refine", job))) return;
        const d = api.doc(), mx = Math.round(b.w * 0.15) + 4, my = Math.round(b.h * 0.15) + 4;
        const x0 = Math.max(0, Math.floor(b.x - mx)), y0 = Math.max(0, Math.floor(b.y - my));
        const x1 = Math.min(d.w, Math.ceil(b.x + b.w + mx)), y1 = Math.min(d.h, Math.ceil(b.y + b.h + my)), w = x1 - x0, hh = y1 - y0;
        const full = api.flat(1, S.sampleMode), crop = new OffscreenCanvas(w, hh);
        crop.getContext("2d").drawImage(full, x0, y0, w, hh, 0, 0, w, hh);
        const bm = crop.transferToImageBitmap();
        const r = await api.bg.call({ op: "run", bitmap: bm, opts: {} }, [bm]);
        r.color?.close?.(); r.mask?.close?.();
        // the current selection's alpha over the same crop (supports single px or combined selections)
        let sc;
        if (sel.kind === "px") {
          sc = new OffscreenCanvas(w, hh);
          sc.getContext("2d", { willReadFrequently: true }).drawImage(sel.c, sel.x - x0, sel.y - y0, sel.w, sel.h);
        } else {
          sc = api.selCanvas(w, hh, [1, 0, 0, 1, -x0, -y0], sel);
        }
        const sd = sc.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, hh).data, sa = new Uint8Array(w * hh);
        for (let i = 0; i < sa.length; i++) sa[i] = sd[i * 4 + 3];
        const o = await call({ op: "blend", sam: sa, bir: r.alpha, w, h: hh, x: x0, y: y0 }, [sa.buffer, r.alpha.buffer]);
        if (!o.mask) return;
        S.cur = null;
        api.setSelection(shapeOf(o), "Refine edges");
        api.renderProps();
      } catch (e) { if (!e.cancelled) { console.warn("objsel refine:", e); toast(e.message || "Refine failed", { bad: true }); } }
      finally { job.done(); }
    })().finally(() => { busy = null; api.invalidate(); });
    return busy;
  }
  function askSubject(bytes, title = "Subject") {
    return new Promise((resolve) => {
      const el = h(`<section class="ph-pop ph-bgask" role="dialog" aria-label="${title}">
        <div class="pop-head"><span class="pop-title">${title}</span><button class="ib" type="button" data-b="close" aria-label="Close">${icon("x")}</button></div>
        <button class="btn-p big" type="button" data-b="go">${icon("download")}Download ${fmtMB(bytes)}</button>
        <button class="btn-g big" type="button" data-b="close">Not now</button></section>`);
      let answered = false;
      const L = openLayer(el, { center: true, width: 340, reopen: false, onClose: () => { if (!answered) resolve(false); } });
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-b]");
        if (!b) return;
        answered = true; L.close(); resolve(b.dataset.b === "go");
      });
      requestAnimationFrame(() => el.querySelector('[data-b="go"]').focus());
    });
  }

  // ── Select bar ──
  function props() {
    const cur = pickTier();
    const sel = api.selection();
    const cand = hasCands() ? S.cur.cand : null;
    const scopeNames = ["Part", "Object", "Whole"];
    return `<span class="grp"><button class="btn-2" type="button" data-os="subject" title="Select subject (Shift S)">${icon(SUBJ_ICON, 16)}Subject</button><button class="btn-g" type="button" data-os="refine" title="Refine edges" ${sel ? "" : "disabled"}>Refine</button></span>
      ${cand ? `<span class="grp"><div class="seg" role="radiogroup" aria-label="Object scope" title="Cycle scope (Tab)">${[0, 1, 2].map((i) => `<button type="button" role="radio" data-os="cand" data-ci="${i}" aria-checked="${cand.idx === i}" title="${scopeNames[i]} (Tab)">${i + 1}</button>`).join("")}</div></span>` : ""}
      <span class="grp"><div class="seg" role="radiogroup" aria-label="Model">${TIERS.map(([id, n]) => `<button type="button" role="radio" data-os="tier" data-ot="${id}" aria-checked="${cur === id}" title="${n}">${n}</button>`).join("")}</div><button class="btn-2 ph-caret" type="button" data-os="menu" aria-haspopup="dialog" aria-label="AI model" title="AI model">${icon("chev")}</button></span>`;
  }
  /** The arrow next to Fast / Max: sizes, hover/sample/hardware options, and downloaded models with Remove. */
  async function openMenu(anchor) {
    const el = h(`<section class="ph-pop ph-bgmenu" role="dialog" aria-label="AI model">
      <div class="field-label ph-q">${tierList(pickTier())}</div>
      <label class="switch"><input type="checkbox" data-om="hover" ${S.hoverOn ? "checked" : ""}><span class="track"></span>Hover preview</label>
      <div class="row-between small"><span>Sample</span><div class="seg" role="radiogroup" aria-label="Sample">${[["all", "All layers"], ["layer", "Layer"]].map(([id, n]) => `<button type="button" role="radio" data-osmp="${id}" aria-checked="${S.sampleMode === id}">${n}</button>`).join("")}</div></div>
      <div class="row-between small"><span>Device</span><div class="seg" role="radiogroup" aria-label="Device">${[["auto", "Auto"], ["wasm", "CPU"]].map(([id, n]) => `<button type="button" role="radio" data-oep="${id}" aria-checked="${epPref() === id}">${n}</button>`).join("")}</div></div>
      <div class="ph-stored"></div>
    </section>`);
    if (openLayer(el, { anchor, width: 300, reopen: false }).toggledOff) return;
    const fill = async () => {
      try { await status(); } catch {}
      if (!el.isConnected) return;
      el.querySelector(".ph-q").innerHTML = tierList(pickTier());
      const box = el.querySelector(".ph-stored");
      box.replaceChildren(...TIERS.filter(([id]) => S.st?.models?.[id]?.cached).map(([id, n]) => {
        const r = h(`<div class="row-between small"><span class="t"></span><button class="btn-g sm" type="button">Remove</button></div>`);
        r.querySelector(".t").textContent = `${n} · ${fmtMB(S.st.models[id].size)}`;
        r.querySelector("button").onclick = async () => {
          for (const x of box.querySelectorAll("button")) x.disabled = true;
          try { await call({ op: "remove", tiers: [id] }); } catch (e) { toast(e.message, { bad: true }); }
          end(); S.st = null;
          toast("Model removed", { info: true, ms: 1500 });
          fill();
        };
        return r;
      }));
    };
    el.addEventListener("change", (e) => {
      if (e.target.dataset.om === "hover") {
        S.hoverOn = e.target.checked;
        try { localStorage.setItem("quickcut.photo.oshov", S.hoverOn ? "1" : "0"); } catch {}
        if (!S.hoverOn) { S.hov = null; S.hovNext = null; api.invalidate(); }
      }
    });
    el.addEventListener("click", (e) => {
      const t = e.target.closest("[data-ot]");
      if (t) {
        if (t.getAttribute("aria-disabled") === "true") { toast(t.dataset.no, { info: true, ms: 4000 }); return; }
        setTier(t.dataset.ot);
        for (const x of el.querySelectorAll("[data-ot]")) x.setAttribute("aria-checked", String(x.dataset.ot === pickTier()));
        api.renderProps();
        return;
      }
      const smp = e.target.closest("[data-osmp]");
      if (smp) {
        S.sampleMode = smp.dataset.osmp;
        try { localStorage.setItem("quickcut.photo.ossmp", S.sampleMode); } catch {}
        for (const x of el.querySelectorAll("[data-osmp]")) x.setAttribute("aria-checked", String(x.dataset.osmp === S.sampleMode));
        S.emb = null; S.embKey = ""; S.hov = null; S.cur = null;
        api.invalidate();
        return;
      }
      const oep = e.target.closest("[data-oep]");
      if (oep) {
        setEpPref(oep.dataset.oep);
        if (S.w && S.ep && S.ep !== epPref()) end();
        for (const x of el.querySelectorAll("[data-oep]")) x.setAttribute("aria-checked", String(x.dataset.oep === epPref()));
        el.querySelector(".ph-q").innerHTML = tierList(pickTier());
        api.renderProps();
      }
    });
    fill();
  }
  async function onClick(b) {
    if (b.dataset.os === "menu") return openMenu(b);
    if (b.dataset.os === "subject") return subject();
    if (b.dataset.os === "refine") return refineSel();
    if (b.dataset.os === "cand") return pickCand(+b.dataset.ci);
    if (b.dataset.os === "tier") {
      if (!S.st) { try { await status(); } catch {} }
      const t = b.dataset.ot;
      if (!tierOk(t)) { toast(S.st?.models?.[t]?.unfit || "Needs the GPU", { info: true, ms: 4000 }); return; }
      setTier(t);
      api.renderProps();
    }
  }

  return {
    gesture, hover, draw, props, onClick, subject, refine: refineSel, hasCands, cycleCand, pickCand,
    deactivate() { S.hov = null; S.hovNext = null; },
    get state() { return { tier: pickTier(), ready: !!S.ready, ep: S.ep, busy: !!busy, cur: S.cur, hover: S.hov, hoverMs: S.hoverMs, stats: S.stats, hoverOn: S.hoverOn, sampleMode: S.sampleMode }; },
    idle: () => busy || Promise.resolve(),
    end,
  };
}
