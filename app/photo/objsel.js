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
const PLUS_ICON = "M8 3.2v9.6M3.2 8h9.6";
const MINUS_ICON = "M3.2 8h9.6";
const NEW_ICON = "M3.5 3.5h9v9h-9z";
const PROMPT_MODES = [["add", "+", PLUS_ICON, "Add (Shift · X)"], ["sub", "−", MINUS_ICON, "Remove (Alt · Right-click · X)"], ["new", "New", NEW_ICON, "New selection"]];
const TIERS = [["fast", "Fast"], ["max", "Max"]];
const HOVER_PX = 768; // hover tint resolution (long side)
const ENC_PX = 1024; // composite sent to the encoder (long side)

export function createObjSel(api) {
  const S = {
    w: null, seq: 0, pending: new Map(), st: null, ready: null, tier: null, ep: null,
    emb: null, embKey: "", ver: "",
    session: null, // { baseSel, groups: Array<{id, stateId, op, points, box, shape, bb, cand}>, activeId, sel }
    promptMode: "add",
    hov: null, hovBusy: false, hovNext: null, job: null, el: null,
    objSeq: 0, groupSeq: 0, epoch: 0, hoverOn: true, sampleMode: "all",
  };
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
    S.ready = null; S.emb = null; S.embKey = ""; S.hov = null; S.session = null;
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
    S.embKey = key; S.session = null; S.hov = null;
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
  let probeCtx = null;
  function maskAlphaAt(shape, x, y) {
    if (!shape || shape.kind !== "px" || !shape.c) return 0;
    const lx = Math.floor(x - shape.x), ly = Math.floor(y - shape.y);
    if (lx < 0 || ly < 0 || lx >= shape.w || ly >= shape.h) return 0;
    if (!probeCtx) probeCtx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.drawImage(shape.c, -lx, -ly);
    return probeCtx.getImageData(0, 0, 1, 1).data[3];
  }
  function cloneSession(s) {
    if (!s) return null;
    return {
      baseSel: s.baseSel,
      activeId: s.activeId,
      sel: s.sel,
      groups: s.groups.map((g) => ({
        ...g,
        points: g.points.map((p) => [p[0], p[1], p[2]]),
        box: g.box ? [...g.box] : null,
        bb: g.bb ? { ...g.bb } : null,
        cand: g.cand ? { ...g.cand } : null,
      })),
    };
  }
  function snap() {
    const sel = api.selection();
    return S.session && S.session.sel === sel ? cloneSession(S.session) : null;
  }
  function restore(saved) {
    S.epoch++;
    S.session = cloneSession(saved);
    S.hov = null;
    api.invalidate();
  }
  function composeSession(baseSel, groups) {
    let sel = baseSel || null;
    for (const g of groups) {
      if (g.shape) sel = api.combine(sel, g.op, g.shape);
    }
    return sel;
  }
  function activeSession() {
    const sel = api.selection();
    return S.session && S.session.sel === sel ? S.session : null;
  }
  function activeGroup() {
    const ses = activeSession();
    if (!ses || !ses.groups.length) return null;
    return ses.groups.find((g) => g.id === ses.activeId) || ses.groups[ses.groups.length - 1];
  }
  function shapeOf(r) {
    const path = new Path2D(), P = r.polys;
    for (let i = 0; i < P.length;) {
      const n = P[i++];
      for (let k = 0; k < n; k++, i += 2) k ? path.lineTo(P[i], P[i + 1]) : path.moveTo(P[i], P[i + 1]);
      path.closePath();
    }
    return { kind: "px", x: r.x, y: r.y, w: r.w, h: r.h, c: r.mask, path };
  }
  function hitPin(groups, pt) {
    const z = Math.max(0.05, api.zoom?.() || 1);
    const tol = 7.5 / z;
    let best = null;
    for (let gi = groups.length - 1; gi >= 0; gi--) {
      const g = groups[gi];
      for (let pi = g.points.length - 1; pi >= 0; pi--) {
        const p = g.points[pi];
        const d = Math.hypot(p[0] - pt[0], p[1] - pt[1]);
        if (d <= tol && (!best || d < best.d)) best = { gi, pi, d, p, g };
      }
    }
    return best;
  }
  function setPromptMode(m) {
    if (!PROMPT_MODES.some((x) => x[0] === m)) return;
    S.promptMode = m;
    S.hov = null;
    api.setCursor?.();
    api.renderProps();
    api.invalidate();
  }
  function togglePromptMode() {
    setPromptMode(S.promptMode === "sub" ? "add" : "sub");
  }
  function effectiveOp(e) {
    if (e.button === 2) return "sub";
    if (e.shiftKey && e.altKey) return "int";
    if (e.shiftKey) return "add";
    if (e.altKey) return "sub";
    return S.promptMode;
  }
  function commitSession(prevSes, nextSes, label) {
    const nextSel = nextSes ? nextSes.sel : null;
    S.session = nextSes;
    S.hov = null;
    api.setSelection(nextSel, label, { before: cloneSession(prevSes), after: cloneSession(nextSes) });
    api.renderProps();
  }
  /** One prompt (a click or a box) with the prompt mode chosen by toolbar, modifiers, or right-click. */
  async function prompt({ pt = null, box = null, op, explicitSub = false }) {
    const epoch0 = S.epoch;
    const sel = api.selection();
    const prevSes = activeSession();
    const fresh = !sel || op === "new";
    const baseSel = fresh ? null : (prevSes ? prevSes.baseSel : sel);
    const groups = fresh ? [] : (prevSes ? prevSes.groups.map((g) => ({
      ...g,
      points: g.points.map((p) => [p[0], p[1], p[2]]),
      box: g.box ? [...g.box] : null,
      bb: g.bb ? { ...g.bb } : null,
      cand: g.cand ? { ...g.cand } : null,
    })) : []);

    // 1. Removing an existing pin: right-click / Alt-click on any pin, or opposite-mode click directly on a pin
    if (pt && !fresh && groups.length) {
      const hit = hitPin(groups, pt);
      if (hit) {
        const pinIsPositive = hit.g.op === "sub" ? hit.p[2] === 0 : hit.p[2] === 1;
        const removeThisPin = explicitSub || (op === "sub" && pinIsPositive) || (op === "add" && !pinIsPositive);
        if (removeThisPin) {
          const g = groups[hit.gi];
          g.points.splice(hit.pi, 1);
          g.cand = null;
          if (!g.points.some((p) => p[2] === 1) && !g.box) {
            groups.splice(hit.gi, 1);
            const nextSel = composeSession(baseSel, groups);
            const nextSes = groups.length ? { baseSel, groups, activeId: groups[groups.length - 1].id, sel: nextSel } : null;
            if (S.epoch !== epoch0) return;
            commitSession(prevSes, nextSes, "Remove pin");
            return;
          }
          const nextStateId = ++S.objSeq;
          const multi = !g.box && g.points.length === 1;
          const r = await call({ op: "decode", points: g.points, box: g.box, obj: nextStateId, prevObj: null, multi });
          if (S.epoch !== epoch0) return;
          S.stats = r.ms;
          g.stateId = nextStateId;
          g.shape = r.mask ? shapeOf(r) : null;
          g.bb = r.mask ? { x: r.x, y: r.y, w: r.w, h: r.h } : null;
          g.cand = r.cand || null;
          if (!g.shape) groups.splice(hit.gi, 1);
          const nextSel = composeSession(baseSel, groups);
          const nextSes = groups.length ? { baseSel, groups, activeId: g.shape ? g.id : groups[groups.length - 1].id, sel: nextSel } : null;
          commitSession(prevSes, nextSes, "Remove pin");
          return;
        }
      }
    }

    // 2. Choose whether this prompt refines an existing object group or creates a new group in another place
    let targetIdx = -1;
    let prevObj = null;
    let label = "Select object";

    if (pt && !fresh && op === "add") {
      // Clicking + inside a subtracted region shrinks that subtracted region
      for (let i = groups.length - 1; i >= 0; i--) {
        if (groups[i].op === "sub" && maskAlphaAt(groups[i].shape, pt[0], pt[1]) > 20) {
          targetIdx = i;
          prevObj = groups[i].stateId;
          groups[i].points.push([pt[0], pt[1], 0]);
          label = "Add to selection";
          break;
        }
      }
      // Clicking + inside an existing object's mask or tight neighborhood refines it; elsewhere adds a new object cleanly
      if (targetIdx < 0) {
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i];
          if (g.op !== "add" || !g.bb) continue;
          const pad = g.points.some((p) => p[2] === 0)
            ? Math.min(36, Math.max(14, 0.12 * Math.max(g.bb.w, g.bb.h)))
            : Math.min(18, Math.max(6, 0.05 * Math.max(g.bb.w, g.bb.h)));
          if (maskAlphaAt(g.shape, pt[0], pt[1]) > 20 || inBox(g.bb, pt[0], pt[1], pad)) {
            targetIdx = i;
            prevObj = g.stateId;
            g.points.push([pt[0], pt[1], 1]);
            label = "Add to object";
            break;
          }
        }
      }
      if (targetIdx < 0) {
        groups.push({ id: ++S.groupSeq, stateId: 0, op: "add", points: [[pt[0], pt[1], 1]], box: null, shape: null, bb: null, cand: null });
        targetIdx = groups.length - 1;
        prevObj = null;
        label = "Add object";
      }
    } else if (pt && !fresh && op === "sub") {
      // Priority 1: clicked inside the actual mask of any existing added object
      for (let i = groups.length - 1; i >= 0; i--) {
        if (groups[i].op === "add" && maskAlphaAt(groups[i].shape, pt[0], pt[1]) > 20) {
          targetIdx = i;
          prevObj = groups[i].stateId;
          groups[i].points.push([pt[0], pt[1], 0]);
          label = "Remove from object";
          break;
        }
      }
      // Priority 2: clicked near the edge of an existing added object (pulls bleeding mask back in)
      if (targetIdx < 0) {
        let bestD = Infinity;
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i];
          if (g.op !== "add" || !g.bb) continue;
          const pad = Math.max(32, 0.18 * Math.max(g.bb.w, g.bb.h));
          if (!inBox(g.bb, pt[0], pt[1], pad)) continue;
          const cx = Math.max(g.bb.x, Math.min(pt[0], g.bb.x + g.bb.w));
          const cy = Math.max(g.bb.y, Math.min(pt[1], g.bb.y + g.bb.h));
          const d = Math.hypot(pt[0] - cx, pt[1] - cy);
          if (d < bestD) { bestD = d; targetIdx = i; }
        }
        if (targetIdx >= 0) {
          prevObj = groups[targetIdx].stateId;
          groups[targetIdx].points.push([pt[0], pt[1], 0]);
          label = "Remove from object";
        }
      }
      // Priority 3: expand an existing subtracted group nearby
      if (targetIdx < 0) {
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i];
          if (g.op !== "sub" || !g.bb) continue;
          if (inBox(g.bb, pt[0], pt[1], Math.min(24, Math.max(8, 0.08 * Math.max(g.bb.w, g.bb.h))))) {
            targetIdx = i;
            prevObj = g.stateId;
            g.points.push([pt[0], pt[1], 1]);
            label = "Subtract object";
            break;
          }
        }
      }
      // Priority 4: subtract a brand-new object/region (works even on Subject / Refine / Marquee / Lasso selections)
      if (targetIdx < 0) {
        groups.push({ id: ++S.groupSeq, stateId: 0, op: "sub", points: [[pt[0], pt[1], 1]], box: null, shape: null, bb: null, cand: null });
        targetIdx = groups.length - 1;
        prevObj = null;
        label = "Subtract object";
      }
    } else {
      // Fresh selection, box drag, or intersect
      const gOp = fresh ? "add" : op;
      groups.push({ id: ++S.groupSeq, stateId: 0, op: gOp, points: pt ? [[pt[0], pt[1], 1]] : [], box, shape: null, bb: null, cand: null });
      targetIdx = groups.length - 1;
      prevObj = null;
      label = { new: "Select object", add: "Add object", sub: "Subtract object", int: "Intersect object" }[fresh ? "new" : op];
    }

    const g = groups[targetIdx];
    const nextStateId = ++S.objSeq;
    const multi = !g.box && g.points.length === 1;
    const r = await call({ op: "decode", points: g.points, box: g.box, obj: nextStateId, prevObj, multi });
    if (S.epoch !== epoch0) return;
    S.stats = r.ms;
    if (!r.mask && g.points.length < 2) { toast("Nothing found there", { info: true, ms: 1500 }); return; }
    g.stateId = nextStateId;
    g.shape = r.mask ? shapeOf(r) : null;
    g.bb = r.mask ? { x: r.x, y: r.y, w: r.w, h: r.h } : null;
    g.cand = r.cand || null;
    if (!g.shape) groups.splice(targetIdx, 1);
    const nextSel = composeSession(baseSel, groups);
    const nextSes = groups.length ? { baseSel, groups, activeId: g.shape ? g.id : groups[groups.length - 1].id, sel: nextSel } : null;
    commitSession(prevSes, nextSes, label);
  }
  const hasCands = () => { const g = activeGroup(); return !!(g && g.cand && g.cand.count > 1); };
  async function pickCand(idx) {
    if (!hasCands() || busy) return;
    const epoch0 = S.epoch;
    const prevSes = activeSession();
    const g0 = activeGroup();
    if (!prevSes || !g0) return;
    busy = (async () => {
      try {
        const nextStateId = ++S.objSeq;
        const r = await call({ op: "pickCand", obj: g0.stateId, nextObj: nextStateId, idx });
        if (S.epoch !== epoch0 || !r.mask) return;
        const nextSes = cloneSession(prevSes);
        const gi = nextSes.groups.findIndex((x) => x.id === g0.id);
        if (gi < 0) return;
        nextSes.groups[gi] = { ...nextSes.groups[gi], stateId: nextStateId, shape: shapeOf(r), bb: { x: r.x, y: r.y, w: r.w, h: r.h }, cand: r.cand };
        nextSes.sel = composeSession(nextSes.baseSel, nextSes.groups);
        nextSes.activeId = g0.id;
        commitSession(prevSes, nextSes, "Object scope");
      } catch (e) { if (!e.cancelled) toast(e.message || "Object select failed", { bad: true }); }
    })().finally(() => { busy = null; api.invalidate(); });
    return busy;
  }
  function cycleCand(dir = 1) {
    if (!hasCands()) return false;
    const c = activeGroup().cand;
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

  /** Select tool, Object shape: pointer down → a click or a box. Right-click = quick − pin. */
  function gesture(p, e) {
    const sel = api.selection();
    const rawOp = effectiveOp(e);
    const op = sel ? rawOp : (rawOp === "sub" ? "sub" : "new");
    const explicitSub = e.button === 2 || e.altKey;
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
        if (moved && b && b.w >= 2 && b.h >= 2) run(() => prompt({ box: [b.x, b.y, b.x + b.w, b.y + b.h], op, explicitSub }));
        else if (!moved && x0 >= 0 && y0 >= 0 && x0 < d.w && y0 < d.h) run(() => prompt({ pt: [x0, y0], op, explicitSub }));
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

  /** Draw the hover tint and all active prompt pins (called from the page's overlay pass with doc -> device-pixel matrix M). */
  function draw(ctx, M, accent) {
    if (!api.active()) return;
    const hv = S.hov;
    const tintColor = S.promptMode === "sub" ? "#EF4444" : (accent || "#2F6FEB");
    if (hv && S.hoverOn && !busy) {
      const d = api.doc();
      if (!hv.tint || hv.tintColor !== tintColor) {
        const c = new OffscreenCanvas(hv.mask.width, hv.mask.height), g = c.getContext("2d");
        g.drawImage(hv.mask, 0, 0);
        g.globalCompositeOperation = "source-in";
        g.fillStyle = tintColor;
        g.fillRect(0, 0, c.width, c.height);
        hv.tint = c;
        hv.tintColor = tintColor;
      }
      ctx.save();
      ctx.setTransform(M[0], M[1], M[2], M[3], M[4], M[5]);
      ctx.globalAlpha = 0.36;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(hv.tint, 0, 0, d.w, d.h);
      ctx.restore();
    }
    const ses = activeSession();
    if (ses && ses.groups.length) {
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      const r = 6.5 * dpr, arm = 2.8 * dpr;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.lineCap = "round";
      for (const g of ses.groups) {
        if (!g.points.length) continue;
        const isActive = g.id === ses.activeId;
        ctx.globalAlpha = isActive ? 1 : 0.78;
        for (const [x, y, lab] of g.points) {
          const isPlus = g.op === "sub" ? lab === 0 : lab === 1;
          const sx = M[0] * x + M[2] * y + M[4], sy = M[1] * x + M[3] * y + M[5];
          ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2);
          ctx.fillStyle = isPlus ? (accent || "#2F6FEB") : "#EF4444";
          ctx.fill();
          ctx.lineWidth = 1.75 * dpr;
          ctx.strokeStyle = "#FFFFFF";
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(sx - arm, sy); ctx.lineTo(sx + arm, sy);
          if (isPlus) { ctx.moveTo(sx, sy - arm); ctx.lineTo(sx, sy + arm); }
          ctx.lineWidth = 1.6 * dpr;
          ctx.strokeStyle = "#FFFFFF";
          ctx.stroke();
        }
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
        const prevSes = activeSession();
        S.session = null;
        api.setSelection(shape, "Select subject", { before: cloneSession(prevSes), after: null });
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
        const prevSes = activeSession();
        S.session = null;
        api.setSelection(shapeOf(o), "Refine edges", { before: cloneSession(prevSes), after: null });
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
    const g = activeGroup();
    const cand = g && g.cand && g.cand.count > 1 ? g.cand : null;
    const scopeNames = ["Part", "Object", "Whole"];
    return `<span class="grp"><div class="seg ph-osmode" role="radiogroup" aria-label="Prompt mode">${PROMPT_MODES.map(([id, , d, tip]) => `<button type="button" role="radio" data-os="mode" data-om="${id}" aria-checked="${S.promptMode === id}" aria-label="${tip}" title="${tip}">${icon(d, 14)}</button>`).join("")}</div></span>
      <span class="grp"><button class="btn-2" type="button" data-os="subject" title="Select subject (Shift S)">${icon(SUBJ_ICON, 16)}Subject</button><button class="btn-g" type="button" data-os="refine" title="Refine edges" ${sel ? "" : "disabled"}>Refine</button></span>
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
        S.emb = null; S.embKey = ""; S.hov = null; S.session = null;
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
    if (b.dataset.os === "mode") return setPromptMode(b.dataset.om);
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
    snap, restore, setPromptMode, togglePromptMode, promptMode: () => S.promptMode,
    deactivate() { S.hov = null; S.hovNext = null; },
    get state() {
      const g = activeGroup();
      return {
        tier: pickTier(), ready: !!S.ready, ep: S.ep, busy: !!busy,
        cur: g, session: S.session, promptMode: S.promptMode,
        hover: S.hov, hoverMs: S.hoverMs, stats: S.stats, hoverOn: S.hoverOn, sampleMode: S.sampleMode,
      };
    },
    idle: () => busy || Promise.resolve(),
    end,
  };
}
