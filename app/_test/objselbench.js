// Object selection worker, measured on its own (no page UI): model start, encoder time per picture,
// decoder latency per click (hover tint and full-resolution mask), and, given reference masks, how
// closely the browser's masks match them (IoU).
// refine: also send the full picture (edge refinement on; masks then differ from the raw model's on purpose)
// (await import("/_test/objselbench.js")).run({ tier: "fast", ep: "auto", items: [{ img: "/x.jpg", refClick: "/x_click.png", refBox: "/x_box.png", box: [..], pt: [x, y] }] })
export async function run({ tier = "fast", ep = "auto", items = [], reps = 15, hoverPx = 768, refine = false } = {}) {
  const wk = new Worker("/photo/objsel-worker.js", { type: "module" });
  let seq = 0;
  const call = (msg, transfer = []) => new Promise((res, rej) => {
    const id = ++seq;
    const on = (e) => { if (e.data.id !== id || e.data.progress) return; wk.removeEventListener("message", on); e.data.error ? rej(new Error(e.data.error)) : res(e.data); };
    wk.addEventListener("message", on);
    wk.postMessage({ ...msg, id }, transfer);
  });
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[s.length >> 1] * 10) / 10; };
  const out = { tier, ep, items: [] };
  try {
    const st = await call({ op: "status" });
    out.status = st.models[tier];
    out.gpu = st.gpu;
    let t = performance.now();
    const ini = await call({ op: "init", tier, ep });
    out.init = { ms: Math.round(performance.now() - t), ep: ini.ep, gpuError: ini.gpuError };
    for (const it of items) {
      const bm = await createImageBitmap(await (await fetch(it.img)).blob());
      const W = bm.width, H = bm.height, s = Math.min(1, 1024 / Math.max(W, H));
      const c = new OffscreenCanvas(Math.round(W * s), Math.round(H * s)), g = c.getContext("2d");
      g.imageSmoothingQuality = "high"; g.drawImage(bm, 0, 0, c.width, c.height);
      const r = { img: it.img, W, H };
      const embedMs = [];
      for (let k = 0; k < (it.encReps || 1); k++) {
        const b2 = await createImageBitmap(c), full = refine ? await createImageBitmap(bm) : null;
        t = performance.now();
        await call({ op: "embed", bitmap: b2, full, key: `${it.img}#${k}`, W, H }, full ? [b2, full] : [b2]);
        embedMs.push(performance.now() - t);
      }
      r.embedMs = embedMs.map(Math.round);
      const pts = it.pt ? [[it.pt[0], it.pt[1], 1]] : [];
      const hs = Math.min(1, hoverPx / Math.max(W, H)), hover = { pw: Math.round(W * hs), ph: Math.round(H * hs) };
      const hov = [], full = [], dec = [];
      for (let k = 0; k < reps; k++) {
        t = performance.now();
        const a = await call({ op: "decode", points: pts, multi: true, hover });
        hov.push(performance.now() - t); dec.push(a.ms.dec);
        a.mask?.close?.();
      }
      for (let k = 0; k < Math.max(3, reps >> 2); k++) {
        t = performance.now();
        const a = await call({ op: "decode", points: pts, multi: true });
        full.push(performance.now() - t);
        a.mask?.close?.();
      }
      r.hoverMs = med(hov); r.decodeMs = med(dec); r.fullMs = med(full);
      // agreement with reference masks (PyTorch): click and box prompts → the mask over the whole picture
      const iou = async (res, refUrl) => {
        if (!res.mask || !refUrl) return null;
        const ref = await createImageBitmap(await (await fetch(refUrl)).blob());
        const a = new OffscreenCanvas(W, H).getContext("2d"), b = new OffscreenCanvas(W, H).getContext("2d");
        a.drawImage(res.mask, res.x, res.y); b.drawImage(ref, 0, 0, W, H);
        const da = a.getImageData(0, 0, W, H).data, db = b.getImageData(0, 0, W, H).data;
        let i = 0, u = 0;
        for (let p = 0; p < W * H; p++) { const x = da[p * 4 + 3] > 127, y = db[p * 4] > 127; if (x && y) i++; if (x || y) u++; }
        return u ? Math.round((i / u) * 1e5) / 1e5 : 1;
      };
      if (it.refClick) r.iouClick = await iou(await call({ op: "decode", points: pts, multi: true }), it.refClick);
      if (it.refBox) r.iouBox = await iou(await call({ op: "decode", box: it.box, multi: false }), it.refBox);
      out.items.push(r);
    }
  } catch (e) { out.error = String(e.message || e); }
  try { out.mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null; } catch {}
  wk.terminate();
  return out;
}
