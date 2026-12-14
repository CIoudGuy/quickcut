// Object select: multi-place + and − pins across separate objects, right-click −, pin removal,
// X mode toggle, and Ctrl+Z / Ctrl+Y preserving pins and selection.
// Run on a fresh page with a mocked objsel worker (or real cached model): (await import("/_test/objseltest.js")).run()
export async function run() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const v = document.getElementById("view-photo");
  const q = v._qc;
  const cv = v.querySelector(".ph-canvas");
  const c = document.createElement("canvas");
  c.width = 400;
  c.height = 300;
  c.getContext("2d").fillStyle = "#335577";
  c.getContext("2d").fillRect(0, 0, 400, 300);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  await q.openNew([new File([blob], "objsel-test.png", { type: "image/png" })]);
  await wait(300);

  const key = (o) => document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...o }));
  const at = (x, y) => {
    const r = cv.getBoundingClientRect();
    return { clientX: r.left + q.view.ox + x * q.view.z, clientY: r.top + q.view.oy + y * q.view.z };
  };
  const clickAt = async (x, y, button = 0, extra = {}) => {
    const pt = at(x, y);
    cv.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", button, buttons: button === 2 ? 2 : 1, bubbles: true, ...pt, ...extra }));
    cv.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, pointerType: "mouse", button, buttons: 0, bubbles: true, ...pt, ...extra }));
    await wait(40);
    await q.objsel.idle();
    await wait(20);
  };

  key({ key: "w", code: "KeyW" });
  await wait(100);
  const modeBtns = [...v.querySelectorAll('[data-os="mode"]')].map((b) => [b.dataset.om, b.getAttribute("aria-checked")]);

  // 1. Click Object A at (80, 100)
  await clickAt(80, 100, 0);
  const s1Groups = q.objsel.state.session?.groups?.length;

  // 2. Click Object B far away at (300, 200) without Shift (default + mode)
  await clickAt(300, 200, 0);
  const s2Groups = q.objsel.state.session?.groups?.length;

  // 3. Right-click inside Object A (16px off pin) -> adds - pin to Object A while keeping Object B
  await clickAt(96, 106, 2);
  const s3A = q.objsel.state.session?.groups?.[0]?.points;
  const s3B = q.objsel.state.session?.groups?.[1]?.points;

  // 4. Press X -> flips to Remove (-) mode; left-click inside Object B -> adds - pin to Object B
  key({ key: "x", code: "KeyX" });
  const modeAfterX = q.objsel.state.promptMode;
  await clickAt(316, 206, 0);
  const s4B = q.objsel.state.session?.groups?.[1]?.points;

  // 5. Ctrl+Z -> undoes Object B minus pin and keeps all prior pins
  key({ key: "z", code: "KeyZ", ctrlKey: true });
  await wait(30);
  const u1A = q.objsel.state.session?.groups?.[0]?.points?.length;
  const u1B = q.objsel.state.session?.groups?.[1]?.points?.length;

  // 6. Ctrl+Z -> undoes Object A minus pin
  key({ key: "z", code: "KeyZ", ctrlKey: true });
  await wait(30);
  const u2A = q.objsel.state.session?.groups?.[0]?.points?.length;
  const u2B = q.objsel.state.session?.groups?.[1]?.points?.length;

  // 7. Ctrl+Y -> redoes Object A minus pin
  key({ key: "y", code: "KeyY", ctrlKey: true });
  await wait(30);
  const r1A = q.objsel.state.session?.groups?.[0]?.points?.length;
  const r1B = q.objsel.state.session?.groups?.[1]?.points?.length;

  // 8. Right-click directly on Object A minus pin -> removes that pin cleanly
  await clickAt(96, 106, 2);
  const afterRemovePinA = q.objsel.state.session?.groups?.[0]?.points?.length;

  // 9. Ctrl+Z -> restores the removed pin
  key({ key: "z", code: "KeyZ", ctrlKey: true });
  await wait(30);
  const afterUndoRemoveA = q.objsel.state.session?.groups?.[0]?.points?.length;

  const pass = modeBtns.length === 3 && modeBtns[0][1] === "true"
    && s1Groups === 1 && s2Groups === 2
    && s3A?.length === 2 && s3A[1][2] === 0 && s3B?.length === 1
    && modeAfterX === "sub" && s4B?.length === 2 && s4B[1][2] === 0
    && u1A === 2 && u1B === 1 && u2A === 1 && u2B === 1
    && r1A === 2 && r1B === 1 && afterRemovePinA === 1 && afterUndoRemoveA === 2;

  return { pass, modeBtns, s1Groups, s2Groups, s3A, s3B, modeAfterX, s4B, u1A, u1B, u2A, u2B, r1A, r1B, afterRemovePinA, afterUndoRemoveA };
}
