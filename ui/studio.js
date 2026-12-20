// Transcend piano roll: the notes of one instrument in the pattern in hand.
//
//  - Time is stored in beats. Bars are only a view, so you can switch them off.
//  - Bar numbers sit in the MIDDLE of each bar, and the length readout says
//    "4 bars". A 4-bar loop never looks like 5.
//  - Edit modes, Pro Tools style:
//      Grid = notes snap to the grid you choose
//      Slip = notes move freely, no snapping
//    In Grid mode, hold Option/Alt while dragging for a one-off free move.
//  - Mouse: click empty space to add a note (drag to place it); drag a note to
//    move it; drag its right edge to change length; right-click or
//    double-click to delete. The strip at the bottom is how hard each note hits.
(function () {
  "use strict";
  const S = Song, pane = document.getElementById("roll");
  const LOW = 12, HIGH = 108;              // C1..C9, numbered like FL Studio: C5 is middle C
  const KEYW = 56, RULER = 24, VEL = 54;
  const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const isBlack = (p) => [1, 3, 6, 8, 10].includes(p % 12);
  const LS = "ss-roll-v2";

  const st = { showBars: true, mode: "grid", snap: 0.25, lastLen: 1, tool: "draw", scrollX: 0, scrollY: (HIGH - 67) * 16, pxPerBeat: 64, rowH: 16 };
  try { Object.assign(st, JSON.parse(localStorage.getItem(LS) || "null")); } catch (_) {}
  const keep = () => { try { const { showBars, mode, snap } = st; localStorage.setItem(LS, JSON.stringify({ showBars, mode, snap })); } catch (_) {} };

  const pat = () => S.doc && S.pattern();
  const chan = () => { const t = S.track(S.doc.sel); return t && t.kind === "inst" ? t.id : S.channels().length ? S.channels()[0].id : 0; };
  const notes = () => pat().notes.filter((n) => n.tr === chan());
  const edit = (label, fn) => { S.edit(label, fn); redraw(); };
  const loopBeats = () => S.patternBeats(pat());
  // A note past the end makes the pattern longer, a whole bar at a time.
  const grow = (n) => { const need = Math.ceil((n.t + 1e-6) / S.doc.bar + 1e-9); if (need > pat().bars) pat().bars = Math.min(64, need); };
  const playheadBeat = () => (S.doc.mode === "pattern" && (engine.playing || S.position() > 0) ? S.position() : null);

  let holding = null, dirty = true;
  const redraw = () => { dirty = true; };
  const letGo = () => { if (holding) { engine.note(holding[0], holding[1], 0); holding = null; } };
  const preview = (p) => { if (engine.recording) return; letGo(); if (!chan()) return; holding = [chan(), p]; engine.note(chan(), p, 0.8); const mine = holding; setTimeout(() => { if (holding === mine) letGo(); }, 900); };
  function setVel(x, y) {
    const v = Math.min(1, Math.max(0.05, (canvas.clientHeight - y) / (VEL - 10))), near = notes().filter((n) => Math.abs(xOf(n.t) - x) < 7);
    const some = near.filter((n) => selected.has(n.id)); if (near.length) edit("velocity", () => (some.length ? notes().filter((n) => selected.has(n.id)) : near).forEach((n) => { n.v = v; }));
  }
  function save(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }

  // ---------------- MIDI export (Standard MIDI File, type 0) ----------------
  function exportMidi() {
    const PPQ = 480, ev = [];
    for (const n of notes()) {
      ev.push({ t: Math.round(n.t * PPQ), b: [0x90, n.p, Math.round((n.v || 0.8) * 127)] });
      ev.push({ t: Math.round((n.t + n.d) * PPQ), b: [0x80, n.p, 0] });
    }
    ev.sort((a, b) => a.t - b.t || a.b[0] - b.b[0]); // note-offs before note-ons at the same tick
    const vlq = (x) => { const o = [x & 0x7f]; while ((x >>= 7)) o.unshift((x & 0x7f) | 0x80); return o; };
    const us = Math.round(60000000 / S.doc.bpm);
    let trk = [0, 0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255];
    let last = 0;
    for (const e of ev) { trk.push(...vlq(e.t - last), ...e.b); last = e.t; }
    trk.push(0, 0xff, 0x2f, 0);
    const u32 = (x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
    const bytes = [
      0x4d, 0x54, 0x68, 0x64, ...u32(6), 0, 0, 0, 1, (PPQ >> 8) & 255, PPQ & 255,
      0x4d, 0x54, 0x72, 0x6b, ...u32(trk.length), ...trk,
    ];
    save(new Blob([new Uint8Array(bytes)], { type: "audio/midi" }), `transcend-${S.doc.bpm}bpm.mid`);
  }

  // ---------------- the panel ----------------
  let canvas, g, el = {};
  function build() {
    pane.innerHTML = `<div class="ptop">
        <select id="r-chan" aria-label="Instrument"></select>
        <span class="seg"><button data-a="draw">Draw</button><button data-a="select">Highlight</button></span>
        <span class="seg"><button data-a="grid">Grid</button><button data-a="slip">Slip</button></span>
        <select id="r-snap" aria-label="Grid"><option value="1">1/4</option><option value="0.5">1/8</option><option value="0.25">1/16</option><option value="0.125">1/32</option><option value="0.3333333333333333">1/8 triplet</option><option value="0.16666666666666666">1/16 triplet</option></select>
        <button class="opt" data-a="bars">Bars</button>
        <button class="opt" data-a="quant" title="Move notes onto the grid (Q)">Quantize</button>
        <button class="opt" data-a="dupe" title="⌘D">Duplicate</button>
        <button class="opt" data-a="del">Delete</button>
        <button class="opt" data-a="midi">Export MIDI</button>
        <span class="grow"></span><span id="r-len" style="color:var(--cyan);font-weight:700"></span></div>
      <div style="flex:1;min-height:0;position:relative"><canvas style="position:absolute;inset:0;cursor:crosshair"></canvas></div>`;
    canvas = pane.querySelector("canvas"); canvas.setAttribute("aria-label", "Piano roll"); g = canvas.getContext("2d");
    el.len = pane.querySelector("#r-len"); el.chan = pane.querySelector("#r-chan"); el.snap = pane.querySelector("#r-snap"); el.snap.value = String(st.snap);
    if (el.snap.selectedIndex < 0) { st.snap = 0.25; el.snap.value = "0.25"; }
    el.chan.onchange = () => { S.set({ sel: +el.chan.value }); el.chan.blur(); };
    el.snap.onchange = () => { st.snap = parseFloat(el.snap.value); el.snap.blur(); keep(); redraw(); };
    const act = {
      draw: () => { st.tool = "draw"; }, select: () => { st.tool = "select"; }, grid: () => { st.mode = "grid"; }, slip: () => { st.mode = "slip"; }, bars: () => { st.showBars = !st.showBars; },
      quant: quantize, dupe: duplicateSel, del: deleteSel, midi: exportMidi,
    };
    pane.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (b) { act[b.dataset.a](); keep(); paint(); redraw(); } });
    new ResizeObserver(() => { const d = window.devicePixelRatio || 1; canvas.width = Math.max(1, canvas.clientWidth * d); canvas.height = Math.max(1, canvas.clientHeight * d); canvas.style.width = canvas.style.height = "100%"; g.setTransform(d, 0, 0, d, 0, 0); redraw(); }).observe(canvas.parentElement);
    hookPointer(); paint(); requestAnimationFrame(frame);
  }
  function paint() {
    const on = { draw: st.tool !== "select", select: st.tool === "select", grid: st.mode === "grid", slip: st.mode === "slip" };
    for (const k in on) pane.querySelector(`[data-a=${k}]`).classList.toggle("on", on[k]);
    pane.querySelector("[data-a=bars]").setAttribute("aria-pressed", st.showBars);
    if (!S.doc) return;
    const list = S.channels(), key = JSON.stringify(list.map((t) => [t.id, t.name]));
    if (el.chan.dataset.key !== key) { el.chan.dataset.key = key; el.chan.textContent = ""; list.forEach((t) => el.chan.append(new Option(t.name, t.id))); }
    el.chan.value = chan();
  }
  // Notes onto the nearest grid line: the highlighted ones, or all of them.
  function quantize() { const some = selArr(), list = some.length ? some : notes(); edit("quantize", () => list.forEach((n) => { n.t = Math.max(0, Math.round(n.t / st.snap) * st.snap); })); flash("On the grid"); }

  // ---- coordinates ----
  const xOf = (t) => KEYW + t * st.pxPerBeat - st.scrollX;
  const yOf = (p) => RULER + (HIGH - p) * st.rowH - st.scrollY;
  const tOf = (x) => (x - KEYW + st.scrollX) / st.pxPerBeat;
  const pOf = (y) => HIGH - Math.floor((y - RULER + st.scrollY) / st.rowH);
  const snapping = (e) => st.mode === "grid" && !(e && e.altKey);
  const snapT = (t, e) => Math.max(0, snapping(e) ? Math.round(t / st.snap) * st.snap : t);
  const fmtTime = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

  function hit(x, y) {
    for (let i = notes().length - 1; i >= 0; i--) {
      const n = notes()[i], nx = xOf(n.t), ny = yOf(n.p), nw = n.d * st.pxPerBeat;
      if (x >= nx && x <= nx + nw && y >= ny && y < ny + st.rowH) return { n, edge: x > nx + nw - 7 };
    }
    return null;
  }

  // ---- pointer ----
  // ---- selection: highlight, copy, paste, duplicate, delete ----
  const selected = new Set();
  let clipboard = null, cursorT = null, boxRect = null;
  const selArr = () => notes().filter((n) => selected.has(n.id));
  const blockLen = (len) => (st.mode === "grid" ? Math.max(st.snap, Math.ceil(len / st.snap - 1e-9) * st.snap) : len);
  function copySel() {
    const a = selArr();
    if (!a.length) return false;
    const t0 = Math.min(...a.map((n) => n.t));
    clipboard = {
      notes: a.map((n) => ({ p: n.p, t: n.t - t0, d: n.d, v: n.v })),
      len: Math.max(...a.map((n) => n.t + n.d)) - t0, from: t0,
    };
    flash(`Copied ${a.length} note${a.length > 1 ? "s" : ""}`);
    return true;
  }
  function pasteAt(t) {
    if (!clipboard) return;
    selected.clear();
    edit("paste notes", () => { for (const c of clipboard.notes) {
      const n = { id: S.newId(), tr: chan(), p: c.p, t: Math.max(0, t + c.t), d: c.d, v: c.v };
      pat().notes.push(n); selected.add(n.id); grow(n);
    } });
  }
  function paste() {
    if (!clipboard) return flash("Nothing copied yet");
    const t = cursorT != null ? cursorT : clipboard.from + blockLen(clipboard.len);
    pasteAt(t);
    cursorT = t + blockLen(clipboard.len); // paste again = next spot
  }
  function duplicateSel() {
    const keep = clipboard;
    if (!copySel()) return flash("Highlight some notes first");
    pasteAt(clipboard.from + blockLen(clipboard.len));
    clipboard = keep || clipboard;
  }
  function deleteSel() {
    if (!selected.size) return;
    edit("delete notes", () => { pat().notes = pat().notes.filter((n) => !selected.has(n.id)); });
    selected.clear();
  }
  function selectAll() { notes().forEach((n) => selected.add(n.id)); }
  let flashMsg = "", flashUntil = 0;
  function flash(m) { flashMsg = m; flashUntil = performance.now() + 1200; redraw(); setTimeout(redraw, 1250); }

  function hookPointer() {
    let drag = null;
    const pos = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const kill = (n) => { edit("delete note", () => { pat().notes = pat().notes.filter((m) => m !== n); }); selected.delete(n.id); };

    canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const [x, y] = pos(e), h = hit(x, y);
      if (h) kill(h.n);
    });
    canvas.addEventListener("dblclick", (e) => {
      if (st.tool === "select") return;
      const [x, y] = pos(e), h = hit(x, y);
      if (h) kill(h.n);
    });

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const [x, y] = pos(e);
      if (y < RULER) { if (x > KEYW) { S.set({ mode: "pattern" }); engine.seek(S.toSeconds(Math.max(0, tOf(x)))); } return; }
      const velTop = canvas.clientHeight - VEL;
      if (y > velTop) { canvas.setPointerCapture(e.pointerId); S.hold("velocity"); drag = { kind: "vel" }; setVel(x, y); return; }
      if (x < KEYW) { canvas.setPointerCapture(e.pointerId); const p = pOf(y); if (p >= LOW && p <= HIGH) preview(p); return; }
      canvas.setPointerCapture(e.pointerId);
      const h = hit(x, y);
      if (h) {
        if (e.shiftKey || e.metaKey) { selected.has(h.n.id) ? selected.delete(h.n.id) : selected.add(h.n.id); return; }
        if (!selected.has(h.n.id)) { selected.clear(); selected.add(h.n.id); }
        S.hold(h.edge ? "note length" : "move notes");
        drag = h.edge
          ? { kind: "len", n: h.n, x0: x, d0: h.n.d }
          : { kind: "move", n: h.n, t0: h.n.t, p0: h.n.p, grab: tOf(x) - h.n.t,
              group: selArr().map((n) => [n, n.t, n.p]) };
        return;
      }
      cursorT = snapT(tOf(x), e);
      if (st.tool === "select" || e.shiftKey || e.metaKey) {   // ⌘-drag = highlight from any tool
        if (!e.shiftKey) selected.clear();
        drag = { kind: "box", x0: x, y0: y, base: new Set(selected) };
        boxRect = [x, y, x, y]; redraw();
        return;
      }
      const p = pOf(y);
      if (p < LOW || p > HIGH) return;
      const t = snapping(e) ? Math.floor(tOf(x) / st.snap) * st.snap : Math.max(0, tOf(x));
      if (!chan()) { kit.toast("Pick an instrument first."); return; }
      S.hold("add note");
      const n = { id: S.newId(), tr: chan(), p, t, d: st.lastLen, v: 0.8 };
      edit("add note", () => { pat().notes.push(n); grow(n); });
      selected.clear(); selected.add(n.id);
      preview(p);
      drag = { kind: "move", n, t0: t, p0: p, grab: tOf(x) - t, group: [[n, t, p]] };
    });

    canvas.addEventListener("pointermove", (e) => {
      const [x, y] = pos(e);
      if (!drag) {
        const h = x > KEYW && y > RULER && hit(x, y);
        canvas.style.cursor = h ? (h.edge ? "ew-resize" : "grab") : st.tool === "select" ? "cell" : "crosshair";
        return;
      }
      redraw();
      if (drag.kind === "vel") { setVel(x, y); return; }
      if (drag.kind === "box") {
        boxRect = [drag.x0, drag.y0, x, y];
        const tA = tOf(Math.min(drag.x0, x)), tB = tOf(Math.max(drag.x0, x));
        const pTop = pOf(Math.min(drag.y0, y)), pBot = pOf(Math.max(drag.y0, y));
        selected.clear();
        drag.base.forEach((id) => selected.add(id));
        for (const n of notes())
          if (n.t < tB && n.t + n.d > tA && n.p <= pTop && n.p >= pBot) selected.add(n.id);
        return;
      }
      const n = drag.n;
      if (drag.kind === "len") {
        const minD = snapping(e) ? st.snap : 1 / 64;
        let end = n.t + drag.d0 + (x - drag.x0) / st.pxPerBeat;
        if (snapping(e)) end = Math.round(end / st.snap) * st.snap;
        edit("note length", () => { n.d = Math.max(minD, end - n.t); grow(n); });
        st.lastLen = n.d;
      } else {
        // move the whole highlighted group by the grabbed note's offset
        let dt = snapT(tOf(x) - drag.grab, e) - drag.t0;
        dt = Math.max(dt, -Math.min(...drag.group.map((g) => g[1])));
        let dp = Math.min(HIGH, Math.max(LOW, pOf(y))) - drag.p0;
        dp = Math.min(dp, HIGH - Math.max(...drag.group.map((g) => g[2])));
        dp = Math.max(dp, LOW - Math.min(...drag.group.map((g) => g[2])));
        const before = n.p;
        edit("move notes", () => { for (const [m, t0, p0] of drag.group) { m.t = t0 + dt; m.p = p0 + dp; grow(m); } });
        if (n.p !== before) preview(n.p);
      }
    });

    const end = () => { if (drag) { if (drag.kind !== "box") S.drop(); drag = null; boxRect = null; redraw(); } letGo(); };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const [x] = pos(e), t = tOf(x);
        st.pxPerBeat = Math.min(400, Math.max(12, st.pxPerBeat * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
        st.scrollX = Math.max(0, KEYW + t * st.pxPerBeat - x);
        redraw();
        return;
      }
      const dx = e.shiftKey ? e.deltaY : e.deltaX, dy = e.shiftKey ? 0 : e.deltaY;
      st.scrollX = Math.max(0, st.scrollX + dx);
      const maxY = Math.max(0, RULER + (HIGH - LOW + 1) * st.rowH - canvas.clientHeight + VEL);
      st.scrollY = Math.min(maxY, Math.max(0, st.scrollY + dy)); redraw();
    }, { passive: false });
  }

  // Keys while the piano roll is in front. Returns true if it used the key.
  function key(e) {
    const cmd = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    if (cmd && k === "c") return copySel() || true;
    if (cmd && k === "x") { if (copySel()) deleteSel(); return true; }
    if (cmd && k === "v") { paste(); return true; }
    if (cmd && (k === "d" || k === "b")) { duplicateSel(); return true; }
    if (cmd && k === "a") { selectAll(); return true; }
    if (cmd) return false;
    if (k === "h") { st.tool = st.tool === "select" ? "draw" : "select"; paint(); return true; }
    if (k === "q") { quantize(); return true; }
    if (e.key === "Escape") { selected.clear(); redraw(); return true; }
    if (e.key === "Delete" || e.key === "Backspace") { deleteSel(); return true; }
    const move = { ArrowUp: 1, ArrowDown: -1 }[e.key], slide = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if ((move || slide) && selected.size) {
      const by = move ? move * (e.shiftKey ? 12 : 1) : slide * st.snap, a = selArr();
      edit("move notes", () => a.forEach((n) => { if (move) n.p = Math.min(HIGH, Math.max(LOW, n.p + by)); else n.t = Math.max(0, n.t + by); })); return true;
    }
    return false;
  }

  function frame() {
    if (engine.playing && S.doc && S.doc.mode === "pattern") dirty = true;
    if (dirty && !pane.hidden && S.doc && pat() && canvas.clientWidth) { dirty = false; draw(); }
    requestAnimationFrame(frame);
  }

  function draw() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    g.clearRect(0, 0, w, h);

    // rows
    for (let p = HIGH; p >= LOW; p--) {
      const y = yOf(p);
      if (y > h || y + st.rowH < RULER) continue;
      g.fillStyle = isBlack(p) ? "rgba(8,2,18,.9)" : "rgba(26,9,48,.9)";
      g.fillRect(KEYW, y, w - KEYW, st.rowH);
      if (p % 12 === 0) { g.fillStyle = "rgba(255,255,255,.10)"; g.fillRect(KEYW, y + st.rowH - 1, w - KEYW, 1); }
    }

    // grid
    const b0 = Math.max(0, tOf(KEYW)), b1 = tOf(w);
    if (st.mode === "grid") {
      g.fillStyle = "rgba(255,255,255,.05)";
      for (let t = Math.floor(b0 / st.snap) * st.snap; t <= b1; t += st.snap) g.fillRect(Math.round(xOf(t)), RULER, 1, h);
    }
    g.fillStyle = "rgba(255,255,255,.10)";
    for (let t = Math.floor(b0); t <= b1; t++) g.fillRect(Math.round(xOf(t)), RULER, 1, h);
    if (st.showBars) {
      g.fillStyle = "rgba(157,77,255,.55)";
      const bpb = S.doc.bar;
      for (let t = Math.floor(b0 / bpb) * bpb; t <= b1; t += bpb) g.fillRect(Math.round(xOf(t)), RULER, 1.5, h);
    }

    // loop end
    const L = loopBeats();
    g.fillStyle = "rgba(255,62,165,.9)";
    g.fillRect(xOf(L), RULER, 2, h);
    g.fillStyle = "rgba(0,0,0,.35)";
    g.fillRect(xOf(L) + 2, RULER, w, h);

    // the other instruments in this pattern, faintly, so you can play along with them
    g.fillStyle = "rgba(203,187,224,.2)";
    for (const n of pat().notes) if (n.tr !== chan()) { const x = xOf(n.t), y = yOf(n.p), nw = Math.max(2, n.d * st.pxPerBeat); if (x < w && x + nw > KEYW) { roundRect(x + 0.5, y + 3, nw - 1, st.rowH - 6, 3); g.fill(); } }

    // notes
    for (const n of notes()) {
      const x = xOf(n.t), y = yOf(n.p), nw = Math.max(3, n.d * st.pxPerBeat);
      if (x > w || x + nw < KEYW || y > h || y + st.rowH < RULER) continue;
      const grad = g.createLinearGradient(x, 0, x + nw, 0);
      grad.addColorStop(0, "#ff3ea5"); grad.addColorStop(1, "#ff8a3d");
      g.fillStyle = grad; g.globalAlpha = 0.45 + 0.55 * Math.min(1, (n.v || 0.8) / 0.8);
      roundRect(x + 0.5, y + 1, nw - 1, st.rowH - 2, 4); g.fill(); g.globalAlpha = 1;
      if (selected.has(n.id)) { g.strokeStyle = "#00e5ff"; g.lineWidth = 2; roundRect(x + 0.5, y + 1, nw - 1, st.rowH - 2, 4); g.stroke(); }
      if (nw > 26 && st.rowH >= 12) { g.fillStyle = "rgba(0,0,0,.6)"; g.font = "10px Archivo, system-ui"; g.fillText(NAMES[n.p % 12] + Math.floor(n.p / 12), x + 4, y + st.rowH - 4); }
    }

    // highlight box
    if (boxRect) {
      const [x0, y0, x1, y1] = boxRect;
      g.fillStyle = "rgba(0,229,255,.12)"; g.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      g.strokeStyle = "#00e5ff"; g.lineWidth = 1; g.setLineDash([5, 4]);
      g.strokeRect(Math.min(x0, x1) + 0.5, Math.min(y0, y1) + 0.5, Math.abs(x1 - x0), Math.abs(y1 - y0));
      g.setLineDash([]);
    }
    // paste cursor
    if (cursorT != null) { g.fillStyle = "rgba(255,138,61,.8)"; g.fillRect(xOf(cursorT), RULER, 1, h); }
    if (performance.now() < flashUntil) {
      g.font = "600 12px Archivo, system-ui"; const tw = g.measureText(flashMsg).width;
      g.fillStyle = "rgba(0,229,255,.9)"; g.fillRect(w - tw - 28, RULER + 8, tw + 18, 22);
      g.fillStyle = "#05010b"; g.fillText(flashMsg, w - tw - 19, RULER + 23);
    }

    // playhead
    const ph = playheadBeat();
    if (ph !== null) { g.fillStyle = "#00e5ff"; g.fillRect(xOf(ph), RULER, 2, h); }

    // keys column
    for (let p = HIGH; p >= LOW; p--) {
      const y = yOf(p);
      if (y > h || y + st.rowH < RULER) continue;
      g.fillStyle = isBlack(p) ? "#120720" : "#efe6ff";
      g.fillRect(0, y, KEYW - 2, st.rowH - 1);
      if (p % 12 === 0) { g.fillStyle = "#4a2a77"; g.font = "10px Archivo, system-ui"; g.fillText("C" + p / 12, KEYW - 26, y + st.rowH - 4); }
    }

    // how hard each note is hit: drag these up and down
    g.fillStyle = "#0e041c"; g.fillRect(0, h - VEL, w, VEL); g.fillStyle = "rgba(155,92,255,.4)"; g.fillRect(0, h - VEL, w, 1);
    for (const n of notes()) { const x = xOf(n.t), vh = (n.v || 0.8) * (VEL - 10); if (x < KEYW - 4 || x > w) continue; g.fillStyle = selected.has(n.id) ? "#00e5ff" : "#ff3ea5"; g.fillRect(x, h - vh, 3, vh); g.fillRect(x, h - vh, 8, 3); }
    g.fillStyle = "#1a0b30"; g.fillRect(0, h - VEL, KEYW, VEL); g.fillStyle = "#cdbde8"; g.font = "600 10px Archivo, system-ui"; g.fillText("Velocity", 8, h - VEL + 16);

    // ruler
    g.fillStyle = "rgba(14,4,28,1)";
    g.fillRect(0, 0, w, RULER);
    g.font = "11px Archivo, system-ui";
    g.textAlign = "center";
    if (st.showBars) {
      // bar number centered INSIDE its bar: 4 bars read as 1 2 3 4
      const bpb = S.doc.bar;
      for (let bar = Math.floor(b0 / bpb); bar * bpb <= b1; bar++) {
        const xa = xOf(bar * bpb), xb = xOf((bar + 1) * bpb);
        g.fillStyle = bar * bpb < L ? "#ffb3dc" : "#6d5a8a";
        g.fillText(String(bar + 1), (xa + xb) / 2, 16);
        g.fillStyle = "rgba(157,77,255,.6)"; g.fillRect(Math.round(xa), 4, 1, RULER - 4);
      }
    } else {
      // free time: seconds
      const s0 = Math.floor(b0 * S.toSeconds(1)), s1 = b1 * S.toSeconds(1);
      g.fillStyle = "#b9a8d6";
      for (let s = s0; s <= s1; s++) g.fillText(s + "s", xOf(s / S.toSeconds(1)), 16);
    }
    g.textAlign = "left";
    g.fillStyle = "#1a0b30"; g.fillRect(0, 0, KEYW, RULER);

    // length readout
    const bars = L / S.doc.bar;
    el.len.textContent =
      `${st.showBars ? (Number.isInteger(bars) ? bars : bars.toFixed(2)) + (bars === 1 ? " bar · " : " bars · ") : ""}` +
      `${+L.toFixed(3)} beats · ${fmtTime(L * S.toSeconds(1))} · ${st.mode === "grid" ? "Grid" : "Slip"}`;
  }

  function roundRect(x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  build();
  S.on("change", () => { for (const id of [...selected]) if (!pat() || !pat().notes.some((n) => n.id === id)) selected.delete(id); paint(); redraw(); });
  S.on("load", () => { selected.clear(); st.scrollX = 0; });
  engine.on("transport", redraw);
  window.PianoRoll = { key, refresh() { if (S.doc) { paint(); redraw(); } } };
})();
