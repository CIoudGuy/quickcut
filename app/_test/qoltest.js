// Regression test suite for QuickCut Smart Selector upgrades + Photo, Video, Color, and Shell QOL.
// Run on a local or live QuickCut page: (await import("/_test/qoltest.js")).run()
export async function run() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const t = performance.now(); while (performance.now() - t < ms) { const r = fn(); if (r) return r; await wait(40); } return null; };
  const fails = [], out = {};
  const ok = (name, cond, info) => { out[name] = cond ? true : info ?? false; if (!cond) fails.push(name); console.log("qoltest", name, cond ? "ok" : JSON.stringify(info ?? false)); };
  const key = (o) => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...o }));

  // 1. Shell: Theme toggle + Command Palette
  const themeBefore = document.documentElement.dataset.theme;
  key({ key: "t", code: "KeyT", altKey: true });
  const themeAfter = document.documentElement.dataset.theme;
  ok("theme toggle Alt+T", themeAfter !== themeBefore, { themeBefore, themeAfter });
  key({ key: "t", code: "KeyT", altKey: true }); // restore
  key({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
  const cmdEl = await until(() => document.querySelector(".qc-cmd"), 2000);
  ok("command palette opens Ctrl+Shift+P", !!cmdEl);
  if (cmdEl) {
    const inp = cmdEl.querySelector("input");
    inp.value = "theme";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = cmdEl.querySelectorAll(".qc-cmd-row");
    ok("command palette filters actions", rows.length >= 1, rows.length);
    key({ key: "Escape", code: "Escape" });
    await wait(200);
  }

  // 2. Photo QOL + Selection Power Actions
  document.getElementById("tab-photo").click();
  await until(() => document.getElementById("view-photo")._qc, 5000);
  const vp = document.getElementById("view-photo"), q = vp._qc;

  // Build a 400x300 test image with transparent margins around a 200x120 colored box
  const W = 400, H = 300, c = new OffscreenCanvas(W, H), g = c.getContext("2d");
  g.fillStyle = "#3366CC";
  g.fillRect(100, 90, 200, 120);
  await q.openNew([new File([await c.convertToBlob({ type: "image/png" })], "qol.png", { type: "image/png" })]);
  await wait(250);
  const pxAt = (x, y) => {
    const l = q.doc.layers[0], t = new OffscreenCanvas(1, 1).getContext("2d");
    t.drawImage(l.canvas, -(x - l.x), -(y - l.y));
    return [...t.getImageData(0, 0, 1, 1).data];
  };

  // Auto-trim transparent pixels + undo
  q.trimTransparent();
  ok("trimTransparent crops to content", q.doc.w === 200 && q.doc.h === 120, { w: q.doc.w, h: q.doc.h });
  q.undo();
  ok("trimTransparent undoes", q.doc.w === 400 && q.doc.h === 300, { w: q.doc.w, h: q.doc.h });

  // Backdrop cycle
  q.cycleBackdrop();
  const zb = vp.querySelector(".zb");
  ok("backdrop toggle updates pressed state", zb?.getAttribute("aria-pressed") === "true");
  q.cycleBackdrop(); q.cycleBackdrop(); // back to checker

  // Selection -> Fill foreground + undo
  key({ key: "a", code: "KeyA", ctrlKey: true });
  q.fillSelection("#FF0000");
  const red = pxAt(150, 150);
  ok("fillSelection fills active layer", red[0] === 255 && red[1] === 0 && red[2] === 0, red);
  q.undo();
  const origBlue = pxAt(150, 150);
  ok("fillSelection undoes", origBlue[0] === 0x33 && origBlue[2] === 0xCC, origBlue);

  // Selection -> Adjust popover (Exposure slider + Invert + live Ctrl+Z / Ctrl+Shift+Z inside popover!) + Apply + Undo
  q.openAdjust();
  const adjEl = await until(() => document.querySelector(".ph-adj"), 2000);
  ok("Adjust dialog opens", !!adjEl);
  if (adjEl) {
    const expSl = adjEl.querySelector('input[data-aj="exposure"]');
    expSl.focus();
    expSl.value = "100";
    expSl.dispatchEvent(new Event("input", { bubbles: true }));
    expSl.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(50);
    // Ctrl+Z while focused on the range slider inside Adjust must step Exposure back to 0!
    expSl.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
    await wait(50);
    ok("Ctrl+Z inside Adjust undoes slider drag", expSl.value === "0", expSl.value);
    expSl.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await wait(50);
    ok("Ctrl+Shift+Z inside Adjust redoes slider drag", expSl.value === "100", expSl.value);
    expSl.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
    await wait(50);
    adjEl.querySelector('[data-aj="inv"]').click();
    await wait(60);
    adjEl.querySelector('[data-aj="apply"]').click();
    await wait(100);
    const invPx = pxAt(150, 150);
    ok("Adjust Invert applies cleanly", invPx[0] > 180 && invPx[2] < 80, invPx);
    q.undo();
    const backPx = pxAt(150, 150);
    ok("Adjust undoes cleanly", backPx[0] === 0x33 && backPx[2] === 0xCC, backPx);
  }

  // Selection -> Cut to layer + undo
  const layersBefore = q.doc.layers.length;
  key({ key: "d", code: "KeyD", ctrlKey: true });
  // Create a 100x100 selection over half the box via Select All + Cut
  key({ key: "a", code: "KeyA", ctrlKey: true });
  q.cutToLayer();
  ok("cutToLayer creates new layer and clears selection", q.doc.layers.length === layersBefore + 1 && !q.selection, { layers: q.doc.layers.length, sel: !!q.selection });
  q.undo();
  ok("cutToLayer undoes", q.doc.layers.length === layersBefore);

  // Selection -> Mask from selection + undo
  key({ key: "a", code: "KeyA", ctrlKey: true });
  q.selectionToMask();
  ok("selectionToMask adds non-destructive mask", !!q.doc.layers[0].mask && !q.selection);
  q.undo();
  ok("selectionToMask undoes", !q.doc.layers[0].mask);

  // Selection Edge (Expand/Feather in worker)
  key({ key: "w", code: "KeyW" });
  key({ key: "a", code: "KeyA", ctrlKey: true });
  const edgeBtn = vp.querySelector('[data-p="seledge"]');
  ok("Selection Edge button visible and enabled", !!edgeBtn && !edgeBtn.disabled);
  if (edgeBtn) {
    edgeBtn.click();
    const seEl = await until(() => document.querySelector('.ph-pop[aria-label="Selection edge"]'), 2000);
    ok("Selection Edge popover opens", !!seEl);
    if (seEl) {
      const fSl = seEl.querySelector('[data-se="soft"]');
      fSl.value = "4";
      fSl.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(250);
      seEl.querySelector('[data-se="apply"]').click();
      await wait(120);
      ok("Selection Edge creates px mask selection", q.selection?.kind === "px", q.selection?.kind);
      q.undo();
    }
  }
  key({ key: "d", code: "KeyD", ctrlKey: true });

  // Align layer
  key({ key: "v", code: "KeyV" });
  const c2 = new OffscreenCanvas(60, 40);
  c2.getContext("2d").fillStyle = "#00CC66"; c2.getContext("2d").fillRect(0, 0, 60, 40);
  await q.open([new File([await c2.convertToBlob({ type: "image/png" })], "small.png", { type: "image/png" })]);
  await wait(150);
  q.alignLayers("r");
  const topL = q.doc.layers[q.doc.layers.length - 1];
  ok("alignLayers right aligns to canvas edge", Math.round(topL.x + topL.canvas.width) === q.doc.w, { x: topL.x, w: topL.canvas.width, docW: q.doc.w });
  q.undo();

  // 3. Color Picker QOL (OKLCH, WCAG contrast, shades, Palette Copy, Photo brush sync)
  document.getElementById("tab-color").click();
  await until(() => document.getElementById("view-color")._qc, 5000);
  const vc = document.getElementById("view-color"), cq = vc._qc;
  const colC = new OffscreenCanvas(120, 120), cg = colC.getContext("2d");
  cg.fillStyle = "#2F6FEB"; cg.fillRect(0, 0, 120, 120);
  await cq.addFiles([new File([await colC.convertToBlob({ type: "image/png" })], "swatch.png", { type: "image/png" })]);
  await wait(250);
  // Click canvas center to pick a color
  const cCv = vc.querySelector(".cl-canvas");
  const cr = cCv.getBoundingClientRect();
  cCv.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: cr.left + cr.width / 2, clientY: cr.top + cr.height / 2, pointerType: "mouse" }));
  cCv.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: cr.left + cr.width / 2, clientY: cr.top + cr.height / 2, pointerType: "mouse" }));
  cCv.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, clientX: cr.left + cr.width / 2, clientY: cr.top + cr.height / 2, pointerType: "mouse" }));
  await wait(150);
  const rows = [...vc.querySelectorAll(".cl-row .k")].map((x) => x.textContent);
  ok("Color Picker shows HEX, RGB, HSL, OKLCH", rows.join(",") === "HEX,RGB,HSL,OKLCH", rows);
  const contrastChips = vc.querySelectorAll(".cl-cchip");
  ok("Color Picker shows WCAG contrast badges", contrastChips.length >= 2, contrastChips.length);
  const shadeBtns = vc.querySelectorAll(".cl-sh");
  ok("Color Picker shows 7-step shade ramp", shadeBtns.length === 7, shadeBtns.length);
  const palCopyBtn = vc.querySelector(".cl-palcopy");
  ok("Color Picker has Palette Copy menu button", !!palCopyBtn);

  // Switch back to Photo tab
  document.getElementById("tab-photo").click();
  await wait(100);
  return { pass: !fails.length, fails, out };
}
