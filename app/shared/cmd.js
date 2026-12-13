// QuickCut Command Palette (Ctrl+Shift+P): fuzzy-searches every action in the active tool + global
// shortcuts directly from shared/keys.js so nothing is duplicated and custom keybinds stay in sync.
import { h, esc, icon, openLayer } from "./ui.js";
import { globalKeys, getScope } from "./keys.js";

const SEARCH_ICON = "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5l3 3";
const NOISY = /^(opacity\d+|nudge(Left|Right|Up|Down)(10)?|deselectEsc|cancelBg|cancelUp|cancelCrop|applyCrop|objselCand)$/;
const EMPTY_OK = new Set(["open", "sheet", "keys"]);

let openLay = null;

function collectBase(tool, hasDoc) {
  const scopes = [getScope(tool), globalKeys].filter(Boolean);
  const out = [];
  const fakeEv = { target: document.body, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
  for (const K of scopes) {
    const isGlobal = K === globalKeys;
    for (const a of K.acts.values()) {
      if (a.hold || a.id === "cmd.open") continue;
      if (!isGlobal && !hasDoc && !EMPTY_OK.has(a.id)) continue;
      if (!isGlobal && a.when) {
        try { if (!a.when(fakeEv)) continue; } catch { continue; }
      }
      out.push({ a, K, key: K.label(a.id), local: !isGlobal, noisy: NOISY.test(a.id), hay: `${a.label} ${a.group || ""}`.toLowerCase() });
    }
  }
  return out;
}

function filterItems(base, query) {
  const q = query.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  const out = [];
  for (const it of base) {
    if (!q && it.noisy) continue;
    if (terms.length && !terms.every((t) => it.hay.includes(t))) continue;
    const score = !q ? 0 : it.a.label.toLowerCase().startsWith(q) ? 2 : it.a.label.toLowerCase().includes(q) ? 1 : 0;
    out.push({ ...it, score });
  }
  out.sort((x, y) => y.score - x.score || Number(y.local) - Number(x.local));
  return out;
}

export function openCommandPalette(activeTool, hasDocFn = () => false) {
  if (openLay) { openLay.close(); return; }
  // Capture eligible actions before opening the dialog layer so topLayer() checks match live editor state
  const base = collectBase(activeTool(), !!hasDocFn());
  const el = h(`<section class="qc-cmd" role="dialog" aria-label="Quick actions">
    <div class="qc-cmd-in">${icon(SEARCH_ICON, 15)}<input type="text" placeholder="Search actions..." autocomplete="off" spellcheck="false" autofocus aria-label="Search actions"><span class="kbd">Esc</span></div>
    <div class="qc-cmd-list" role="listbox"></div>
  </section>`);
  const input = el.querySelector("input");
  const listEl = el.querySelector(".qc-cmd-list");
  let items = [];
  let sel = 0;

  const render = () => {
    items = filterItems(base, input.value);
    sel = Math.min(sel, Math.max(0, items.length - 1));
    if (!items.length) {
      listEl.innerHTML = `<div class="qc-cmd-empty small">No matching actions</div>`;
      return;
    }
    listEl.innerHTML = items.map((it, i) =>
      `<button type="button" role="option" class="qc-cmd-row" data-i="${i}" aria-selected="${i === sel}"><span class="g">${esc(it.a.group || "")}</span><span class="l">${esc(it.a.label)}</span>${it.key ? `<span class="kbd">${esc(it.key)}</span>` : ""}</button>`
    ).join("");
  };
  const syncSel = () => {
    for (const r of listEl.querySelectorAll(".qc-cmd-row")) {
      const on = +r.dataset.i === sel;
      r.setAttribute("aria-selected", String(on));
      if (on) r.scrollIntoView({ block: "nearest" });
    }
  };
  const runSel = (idx = sel) => {
    const it = items[idx];
    if (!it) return;
    openLay?.close();
    requestAnimationFrame(() => { try { it.a.run(new KeyboardEvent("keydown"), it.key); } catch (e) { console.error(e); } });
  };

  input.addEventListener("input", () => { sel = 0; render(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (items.length) { sel = (sel + 1) % items.length; syncSel(); } }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (items.length) { sel = (sel - 1 + items.length) % items.length; syncSel(); } }
    else if (e.key === "Enter") { e.preventDefault(); runSel(); }
  });
  listEl.addEventListener("click", (e) => {
    const r = e.target.closest(".qc-cmd-row");
    if (r) runSel(+r.dataset.i);
  });
  listEl.addEventListener("pointermove", (e) => {
    const r = e.target.closest(".qc-cmd-row");
    if (r && +r.dataset.i !== sel) { sel = +r.dataset.i; syncSel(); }
  });

  render();
  openLay = openLayer(el, { center: true, width: 420, reopen: false, onClose: () => { openLay = null; } });
}
