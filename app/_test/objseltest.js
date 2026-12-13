// AI object selection (Select tool, Object shape, key W) with the real model: click selects the
// object, Shift click adds another, Alt click subtracts it, a box drag selects the object in the box,
// hover tints the object under the cursor, Refine redoes the edges, Subject selects the main subject, the
// model menu removes the download, every step undoes, and
// the result is a normal selection (checked through Delete on the base layer). Downloads the chosen
// model once if this browser doesn't have it.
// Run on a fresh page: (await import("/_test/objseltest.js")).run({ tier: "fast", ep: "auto" })
export async function run({ tier = "fast", ep = "auto" } = {}) {
  const v = document.getElementById("view-photo"), q = v._qc, cv = v.querySelector(".ph-canvas");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms) => { const t = performance.now(); while (performance.now() - t < ms) { const r = fn(); if (r) return r; await wait(50); } return null; };
  const fails = [], out = {};
  const ok = (name, cond, info) => { out[name] = cond ? true : info ?? false; if (!cond) fails.push(name); console.log("objseltest", name, cond ? "ok" : JSON.stringify(info ?? false)); };
  const key = (o) => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...o }));
  try { localStorage.setItem("quickcut.photo.osq", tier); if (ep === "wasm") localStorage.setItem("quickcut.photo.bgep", "wasm"); else localStorage.removeItem("quickcut.photo.bgep"); } catch {}

  // a grey wall with a red ball (left) and a blue box (right), a little texture so it looks like a photo
  const W = 900, H = 600, c = new OffscreenCanvas(W, H), g = c.getContext("2d");
  const grd = g.createLinearGradient(0, 0, 0, H); grd.addColorStop(0, "#c9ccd2"); grd.addColorStop(1, "#9a9ea6"); g.fillStyle = grd; g.fillRect(0, 0, W, H);
  g.fillStyle = "#6f7279"; g.fillRect(0, 470, W, 130);
  g.fillStyle = "#c0392b"; g.beginPath(); g.arc(250, 330, 120, 0, 7); g.fill();
  g.fillStyle = "rgba(255,255,255,0.35)"; g.beginPath(); g.arc(215, 290, 35, 0, 7); g.fill();
  g.fillStyle = "#2c5fa8"; g.fillRect(560, 230, 210, 240);
  g.fillStyle = "#24508f"; g.fillRect(560, 230, 210, 40);
  await q.openNew([new File([await c.convertToBlob({ type: "image/png" })], "objsel.png", { type: "image/png" })]);
  await wait(300);
  const A = [250, 330], B = [665, 360], OUT = [450, 120];
  const at = (x, y) => { const r = cv.getBoundingClientRect(); return { clientX: r.left + q.view.ox + x * q.view.z, clientY: r.top + q.view.oy + y * q.view.z }; };
  const pe = (type, x, y, extra = {}) => cv.dispatchEvent(new PointerEvent(type, { pointerId: 1, pointerType: "mouse", button: 0, buttons: type === "pointerup" || type === "pointermove" && !extra.buttons ? 0 : 1, bubbles: true, ...at(x, y), ...extra }));
  const base = () => q.doc.layers[0];
  const alpha = ([x, y]) => { const l = base(), cc = new OffscreenCanvas(1, 1).getContext("2d"); cc.drawImage(l.canvas, -(x - l.x), -(y - l.y)); return cc.getImageData(0, 0, 1, 1).data[3]; };
  const os = q.objsel;
  const renderBar = () => key({ key: "w", code: "KeyW" }); // (re-renders the Select bar)
  /** a click (pointer down + up without moving), then wait for the selection to change */
  async function click([x, y], mods = {}, ms = 240000) {
    const before = q.selection;
    pe("pointerdown", x, y, mods); pe("pointerup", x, y, mods);
    // first use: the download prompt
    const ask = await until(() => document.querySelector('.ph-bgask [data-b="go"]') || (q.selection !== before && q.selection), 8000);
    console.log("objseltest click", x, y, JSON.stringify(mods), ask instanceof HTMLElement ? "download prompt" : "");
    if (ask instanceof HTMLElement) ask.click();
    const changed = await until(() => q.selection !== before, ms);
    await os.idle();
    if (!changed) console.log("objseltest: selection unchanged", JSON.stringify({ cur: os.state.cur && { points: os.state.cur.points, bb: os.state.cur.bb, op: os.state.cur.op }, busy: os.state.busy }));
    return q.selection;
  }
  /** Delete on the base layer → alpha at the probe points → undo the clear */
  async function cleared() {
    key({ key: "Delete", code: "Delete" });
    const r = { A: alpha(A), B: alpha(B), out: alpha(OUT) };
    key({ key: "z", code: "KeyZ", ctrlKey: true });
    return r;
  }
  key({ key: "w", code: "KeyW" });
  ok("W picks Object", q.prefs.selShape === "object" && !!v.querySelector('[data-os="subject"]'), q.prefs.selShape);
  // select the bottom layer so Delete clears it
  const row = v.querySelector(`.ly-row[data-id="${base().id}"]`);
  row?.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, button: 0, bubbles: true, clientX: 1, clientY: 1 }));
  dispatchEvent(new PointerEvent("pointerup", { pointerId: 2, bubbles: true }));
  key({ key: "w", code: "KeyW" });

  const t0 = performance.now();
  const s1 = await click(A);
  out.firstClickMs = Math.round(performance.now() - t0);
  ok("click selects the ball", s1?.kind === "px", s1?.kind);
  let r = await cleared();
  ok("ball cleared, box and wall kept", r.A === 0 && r.B === 255 && r.out === 255, r);
  const b1 = s1 && { x: s1.x, y: s1.y, w: s1.w, h: s1.h };
  ok("ball box ≈ its size", b1 && Math.abs(b1.w - 240) < 24 && Math.abs(b1.h - 240) < 24 && Math.abs(b1.x - 130) < 14, b1);

  const s2 = await click(B, { shiftKey: true });
  ok("Shift click adds the box", s2?.kind === "set" && s2.parts.length === 2, s2?.kind);
  r = await cleared();
  ok("both cleared", r.A === 0 && r.B === 0 && r.out === 255, r);

  const s3 = await click(B, { altKey: true }, 20000);
  r = await cleared();
  ok("Alt click on the box (inside the current object) takes it out", r.A === 0 && r.B === 255 && r.out === 255, r);
  ok("undo steps back", (key({ key: "z", code: "KeyZ", ctrlKey: true }), q.selection === s2));
  key({ key: "z", code: "KeyZ", ctrlKey: true });
  ok("undo again", q.selection === s1);
  key({ key: "d", code: "KeyD", ctrlKey: true });

  // box drag around the blue box
  pe("pointerdown", 540, 210);
  for (let t = 1; t <= 6; t++) pe("pointermove", 540 + (250 * t) / 6, 210 + (280 * t) / 6, { buttons: 1 });
  const before = q.selection;
  pe("pointerup", 790, 490);
  await until(() => q.selection !== before, 60000); await os.idle();
  const s4 = q.selection;
  ok("box drag selects the box", s4?.kind === "px" && Math.abs(s4.w - 210) < 20 && Math.abs(s4.h - 240) < 20, s4 && { x: s4.x, y: s4.y, w: s4.w, h: s4.h });
  r = await cleared();
  ok("box cleared only", r.A === 255 && r.B === 0 && r.out === 255, r);

  // Refine: the background remover's model on the object's box, blended in at the edges
  renderBar();
  const rb = v.querySelector('[data-os="refine"]');
  ok("Refine is enabled for an object selection", rb && !rb.disabled);
  if (rb) {
    const before = q.selection;
    rb.click();
    const ra = await until(() => document.querySelector('.ph-bgask[aria-label="Refine"] [data-b="go"]') || q.selection !== before, 10000);
    if (ra instanceof HTMLElement) ra.click();
    await until(() => q.selection !== before, 240000); await os.idle();
    const s5 = q.selection;
    ok("Refine gives a new object selection", s5 !== before && s5?.kind === "px", s5?.kind);
    r = await cleared();
    ok("refined: box cleared only", r.A === 255 && r.B === 0 && r.out === 255, r);
    key({ key: "z", code: "KeyZ", ctrlKey: true });
    ok("Refine undoes", q.selection === before);
  }

  // hover: the ball gets tinted
  key({ key: "d", code: "KeyD", ctrlKey: true });
  const th = performance.now();
  pe("pointermove", A[0] + 5, A[1] + 5);
  const hv = await until(() => os.state.hover, 5000);
  out.hoverMs = Math.round(performance.now() - th);
  out.hoverDecode = os.state.hoverMs;
  ok("hover tints the object", !!hv);
  pe("pointermove", OUT[0], OUT[1]);

  // Subject
  const bs = q.selection;
  v.querySelector('[data-os="subject"]').click();
  // first use of the background remover's model: its download prompt
  const sa = await until(() => document.querySelector('.ph-bgask[aria-label="Subject"] [data-b="go"]') || q.selection !== bs, 10000);
  if (sa instanceof HTMLElement) sa.click();
  await until(() => q.selection !== bs, 240000); await os.idle();
  ok("Subject selects something", !!q.selection, q.selection?.kind);
  key({ key: "z", code: "KeyZ", ctrlKey: true });
  ok("Subject undoes", q.selection === bs);
  out.state = { tier: os.state.tier, ep: os.state.ep, stats: os.state.stats };

  // the model menu: Fast and Max with sizes; the downloaded model can be removed (the next use downloads again)
  v.querySelector('[data-os="menu"]').click();
  const rows = await until(() => { const m = document.querySelector('.ph-bgmenu[aria-label="AI model"] .ph-stored .row-between'); return m && document.querySelectorAll(".ph-bgmenu .ph-qlist [data-ot]").length === 2 && m; }, 15000);
  ok("menu lists Fast and Max and the downloaded model", !!rows, document.querySelector(".ph-bgmenu")?.textContent);
  if (rows) {
    rows.querySelector("button").click();
    const gone = await until(() => !document.querySelector(".ph-bgmenu .ph-stored .row-between"), 15000);
    ok("Remove deletes it", !!gone);
  }
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  key({ key: "d", code: "KeyD", ctrlKey: true });
  return { pass: !fails.length, fails, out };
}
