/* The playlist: patterns on top, audio tracks below, everything placed in beats. */
(function () {
  'use strict';
  const { $, C, clamp, el, fit, box, menu, ask, dbText } = kit, S = Song, ui = S.ui;
  const cv = $('plist'), heads = $('pheads'), RULER = 26, LANE = 40, ROW = 62;
  const view = { zoom: 26, x: 0, y: 0 };                       // pixels per beat, scroll in pixels
  let dirty = true, drag = null, recording = new Map(), boxSel = null, follow = true;
  const xOf = b => b * view.zoom - view.x, bOf = x => (x + view.x) / view.zoom;

  /* ---------- rows ---------- */
  const rows = () => {
    const out = []; let y = RULER - view.y;
    for (let i = 0; i < S.lanes(); i++) { out.push({ lane: i, y, h: LANE }); y += LANE; }
    for (const t of S.audioTracks()) { out.push({ track: t, y, h: ROW }); y += ROW; }
    return out;
  };
  const rowOf = c => rows().find(r => S.isBlock(c) ? r.lane === c.lane : r.track && r.track.id === c.track);
  const rowAt = y => rows().find(r => y >= Math.max(RULER, r.y) && y < r.y + r.h);
  const contentHeight = () => S.lanes() * LANE + S.audioTracks().length * ROW;

  /* ---------- track heads ---------- */
  function paintHeads() {
    heads.textContent = ''; heads.append(el('div', { className: 'corner', textContent: 'Patterns and audio' }));
    for (const r of rows()) {
      const h = el('div', { className: 'phead' }); h.style.top = r.y + 'px'; h.style.height = r.h + 'px';
      if (r.lane !== undefined) { h.style.setProperty('--c', 'transparent'); h.append(el('small', { textContent: 'Patterns ' + (r.lane + 1) })); heads.append(h); continue; }
      const t = r.track; h.style.setProperty('--c', S.color(t.id)); h.dataset.id = t.id; h.classList.toggle('sel', S.doc.sel === t.id);
      const name = el('b', { textContent: t.name, title: 'Double-click to rename' });
      const tog = (k, text, label) => { const b = el('button', { className: 'tog', textContent: text, title: label }); b.dataset.k = k; b.setAttribute('aria-label', label + ' ' + t.name); b.setAttribute('aria-pressed', !!t[k]); b.onclick = e => { e.stopPropagation(); if (k === 'arm') App.arm(t.id, !t.arm); else S.edit(label.toLowerCase(), () => { t[k] = !t[k]; }); }; return b; };
      const inp = el('select', { title: 'Which input to record' }); ['In 1', 'In 2', 'In 1+2'].forEach((n, i) => inp.append(el('option', { value: i, textContent: n, selected: t.input === i }))); inp.style.cssText = 'padding:1px 18px 1px 6px;font-size:11px;height:20px;background-position:right 5px center';
      inp.setAttribute('aria-label', 'Input for ' + t.name); inp.onchange = () => S.edit('input', () => { t.input = +inp.value; });
      h.append(name, el('div', { className: 'ctl' }, tog('arm', 'R', 'Arm to record'), tog('mute', 'M', 'Mute'), tog('solo', 'S', 'Solo'), inp));
      h.onpointerdown = () => S.set({ sel: t.id }); h.ondblclick = e => { if (e.target === name) rename(t); };
      h.oncontextmenu = e => { e.preventDefault(); trackMenu(t, e); };
      heads.append(h);
    }
  }
  const rename = t => ask('Rename track', t.name, v => S.edit('rename', () => { t.name = v; }));
  function trackMenu(t, e) {
    menu([{ label: 'Rename...', run: () => rename(t) }, { label: 'Add audio here...', run: () => kit.chooseAudio('at:' + t.id + ':' + S.snap(S.position())) }, { label: 'Add plugin...', run: () => kit.pickPlugin('fx', t.id) },
      { label: 'Hear input through plugins', on: t.mon, run: () => { if (!t.mon) kit.toast('Use headphones: speakers would feed back into the mic.'); S.edit('monitor', () => { t.mon = !t.mon; }); if (t.mon) engine.openInputs().then(err => err && kit.toast(err)); } }, '-',
      { label: 'Move up', run: () => S.moveTrack(t.id, -1) }, { label: 'Move down', run: () => S.moveTrack(t.id, 1) }, '-', { label: 'Delete track', run: () => S.removeTrack(t.id) }], e.clientX, e.clientY);
  }

  /* ---------- drawing ---------- */
  function drawWave(g, c, x0, x1, y, h, w, col) {
    const s = engine.sources.get(c.src); if (!s || !s.mip) return;
    const perPx = S.toSeconds(1 / view.zoom) * s.mipRate, from = c.off * s.mipRate, gain = Math.pow(10, (c.gain || 0) / 20), n = s.mip.length;
    g.fillStyle = col; g.beginPath();
    for (let ch = 0; ch < n; ch++) {
      const d = s.mip[ch], mid = y + h * (ch + .5) / n, amp = h / n / 2 - 1;
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, x1); x++) {
        const p = Math.floor(from + (x - x0) * perPx), q = Math.max(p + 1, Math.ceil(from + (x - x0 + 1) * perPx)); let a = 1, b = -1;
        for (let j = Math.max(0, p); j < q && j * 2 < d.length; j++) { if (d[j * 2] < a) a = d[j * 2]; if (d[j * 2 + 1] > b) b = d[j * 2 + 1]; }
        if (b >= a) { a = Math.max(-1, a * gain); b = Math.min(1, b * gain); g.rect(x, mid - b * amp, 1, Math.max(1, (b - a) * amp)); }
      }
    }
    g.fill();
  }
  function drawNotes(g, b, p, x0, y, h, w) {
    const L = S.patternBeats(p); if (!p.notes.length) return;
    let lo = 127, hi = 0; p.notes.forEach(n => { lo = Math.min(lo, n.p); hi = Math.max(hi, n.p); });
    const many = new Set(p.notes.map(n => n.tr)).size > 1 && hi - lo < 3, order = S.channels().map(t => t.id), span = many ? Math.max(1, order.length) : Math.max(8, hi - lo + 1);
    g.fillStyle = 'rgba(255,255,255,.88)';
    for (let lap = Math.floor(b.off / L); lap * L < b.off + b.len; lap++) for (const n of p.notes) {
      const t = n.t + lap * L; if (n.t >= L || t < b.off - 1e-6 || t >= b.off + b.len) continue;
      const x = x0 + (t - b.off) * view.zoom, ww = Math.max(1.5, Math.min(n.d, b.off + b.len - t) * view.zoom - 1); if (x > w || x + ww < 0) continue;
      const row = many ? order.indexOf(n.tr) : hi - n.p + Math.max(0, (8 - (hi - lo + 1)) / 2);
      g.fillRect(x, y + row / span * h, ww, Math.max(1.5, h / span - 1));
    }
  }
  function draw() {
    const [g, w, h] = fit(cv), d = S.doc, R = rows(), bar = d.bar;
    for (const r of R) { g.fillStyle = r.lane !== undefined ? 'rgba(155,92,255,.055)' : 'rgba(255,255,255,.022)'; g.fillRect(0, r.y, w, r.h - 1); if (r.track && d.sel === r.track.id) { g.fillStyle = 'rgba(155,92,255,.09)'; g.fillRect(0, r.y, w, r.h - 1); } }
    // grid: bars always, beats and steps once there's room
    const b0 = Math.max(0, Math.floor(bOf(0))), b1 = bOf(w), every = view.zoom >= 70 ? .25 : view.zoom >= 13 ? 1 : bar * Math.max(1, Math.ceil(16 / (view.zoom * bar)));
    for (let b = Math.floor(b0 / every) * every; b <= b1; b += every) { const onBar = Math.abs(b / bar - Math.round(b / bar)) < 1e-6; g.fillStyle = onBar ? 'rgba(155,92,255,.34)' : b % 1 === 0 ? 'rgba(255,255,255,.065)' : 'rgba(255,255,255,.03)'; g.fillRect(Math.round(xOf(b)), RULER, 1, h); }

    const one = (c, r) => {
      const x0 = xOf(c.start), x1 = xOf(c.start + S.lengthOf(c)); if (x1 < 0 || x0 > w || r.y > h || r.y + r.h < RULER) return;
      const block = S.isBlock(c), p = block ? S.pattern(c.pat) : null, col = block ? S.patternColor(c.pat) : S.color(c.track), sel = ui.clips.has(c.id), y = r.y + 2, hh = r.h - 5, quiet = c.mute || (r.track && r.track.mute);
      g.save(); g.globalAlpha = quiet ? .35 : 1; box(g, x0 + .5, y, Math.max(3, x1 - x0 - 1), hh, 5); g.save(); g.clip();
      g.fillStyle = col; g.globalAlpha *= block ? .42 : .2; g.fillRect(x0, y, x1 - x0, hh); g.globalAlpha = quiet ? .35 : 1;
      g.fillStyle = col; g.globalAlpha *= .85; g.fillRect(x0, y, x1 - x0, 14); g.globalAlpha = quiet ? .35 : 1;
      if (block) drawNotes(g, c, p, x0, y + 16, hh - 18, w); else drawWave(g, c, x0, x1, y + 15, hh - 16, w, col);
      const fade = (from, to) => { g.fillStyle = 'rgba(10,4,24,.55)'; g.beginPath(); g.moveTo(from, y + 14); g.lineTo(to, y + 14); g.lineTo(from, y + hh); g.closePath(); g.fill(); };
      if (c.fi > 0) fade(x0, x0 + S.toBeats(c.fi) * view.zoom); if (c.fo > 0) fade(x1, x1 - S.toBeats(c.fo) * view.zoom);
      const s = block ? p.name : (engine.sources.get(c.src) || { name: 'missing sound' }).name;
      g.fillStyle = '#14062b'; g.font = '800 10px Archivo, sans-serif'; g.fillText((c.mute ? '(muted) ' : '') + s + (c.gain ? '  ' + dbText(c.gain) + ' dB' : ''), Math.max(x0, 0) + 6, y + 10.5);
      g.restore(); if (sel) { box(g, x0 + .5, y, Math.max(3, x1 - x0 - 1), hh, 5); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke(); } g.restore();
    };
    for (const c of d.clips) { const r = R.find(r => r.track && r.track.id === c.track); if (r) one(c, r); }
    for (const b of d.blocks) { const r = R.find(r => r.lane === b.lane); if (r) one(b, r); }

    // a take, as it's being sung
    recording.forEach((t, id) => { const r = R.find(r => r.track && r.track.id === id); if (!r) return; const x0 = xOf(t.start), ww = S.toBeats(t.peaks.length * t.seconds) * view.zoom;
      g.fillStyle = 'rgba(255,59,78,.25)'; g.fillRect(x0, r.y + 2, ww, r.h - 5); g.fillStyle = '#ff6b7a'; const mid = r.y + r.h / 2;
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, x0 + ww); x++) { const i = Math.floor((x - x0) / ww * t.peaks.length), j = Math.max(i + 1, Math.floor((x + 1 - x0) / ww * t.peaks.length)); let p = 0; for (let k = i; k < j && k < t.peaks.length; k++) p = Math.max(p, t.peaks[k]); g.fillRect(x, mid - p * (r.h / 2 - 5), 1, Math.max(1, p * (r.h - 10))); } });

    if (boxSel) { g.fillStyle = 'rgba(0,229,255,.12)'; g.strokeStyle = C.cyan; const [a, b, c2, d2] = boxSel; g.fillRect(a, b, c2 - a, d2 - b); g.strokeRect(a + .5, b + .5, c2 - a, d2 - b); }

    // ruler: each bar's number sits in the middle of its bar, so four bars read 1 2 3 4
    g.fillStyle = C.panel; g.fillRect(0, 0, w, RULER); g.fillStyle = 'rgba(255,255,255,.08)'; g.fillRect(0, RULER - 1, w, 1);
    if (d.loop.b > d.loop.a) { g.fillStyle = d.loop.on ? 'rgba(0,229,255,.34)' : 'rgba(255,255,255,.07)'; g.fillRect(xOf(d.loop.a), 0, (d.loop.b - d.loop.a) * view.zoom, RULER - 1); }
    const step = Math.max(1, Math.ceil(26 / (view.zoom * bar))), shown = [1, 2, 4, 8, 16, 32, 64].find(s => s >= step) || 128, last = S.end(); g.textAlign = 'center'; g.font = '800 11px Archivo, sans-serif';
    for (let n = Math.floor(bOf(0) / bar / shown) * shown; n * bar < b1; n += shown) { if (n < 0) continue; const x = xOf(n * bar); g.fillStyle = 'rgba(155,92,255,.6)'; g.fillRect(Math.round(x), 6, 1, RULER - 7); g.fillStyle = n * bar < last - 1e-6 ? '#ffc4e2' : C.faint; g.fillText(String(n + 1), x + bar * view.zoom / 2, 17); }
    g.textAlign = 'left';
    if (!d.clips.length && !d.blocks.length && !recording.size) { g.fillStyle = C.muted; g.font = 'italic 400 17px "DM Serif Display", Georgia, serif'; g.textAlign = 'center'; g.fillText('Pick Draw and click a pattern row to place your beat. Drop audio anywhere.', w / 2, RULER + LANE * S.lanes() + 36); g.textAlign = 'left'; }
    if (d.mode === 'song' || engine.recording) { const x = Math.round(xOf(S.position())); if (x >= 0 && x <= w) { g.fillStyle = engine.recording ? '#ff3b4e' : C.cyan; g.shadowColor = g.fillStyle; g.shadowBlur = 8; g.fillRect(x, 0, 2, h); g.shadowBlur = 0; } }
  }
  const redraw = () => { dirty = true; };
  function frame() {
    if (engine.playing && S.doc && S.doc.mode === 'song') {
      dirty = true;
      if (follow && !drag) { const x = xOf(S.position()), w = cv.clientWidth; if (x > w - 30 || x < 0) view.x = Math.max(0, S.position() * view.zoom - 60); }
    }
    if (dirty && S.doc && cv.clientWidth) { dirty = false; draw(); }
    requestAnimationFrame(frame);
  }

  /* ---------- mouse ---------- */
  const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  function hit(x, y) {
    const r = rowAt(y); if (!r) return null;
    const list = r.track ? S.doc.clips.filter(c => c.track === r.track.id) : S.doc.blocks.filter(b => b.lane === r.lane);
    for (let i = list.length - 1; i >= 0; i--) { const c = list[i], a = xOf(c.start), b = xOf(c.start + S.lengthOf(c)); if (x >= a - 1 && x <= b + 1) { const grip = Math.min(8, (b - a) / 4); return { c, edge: x < a + grip ? 'l' : x > b - grip ? 'r' : null }; } }
    return null;
  }
  const pick = (c, more) => { if (more) { ui.clips.has(c.id) ? ui.clips.delete(c.id) : ui.clips.add(c.id); } else if (!ui.clips.has(c.id)) { ui.clips.clear(); ui.clips.add(c.id); } if (S.isBlock(c)) S.set({ pattern: c.pat }); else S.set({ sel: c.track }); redraw(); };

  cv.onpointerdown = e => {
    if (e.button !== 0) return; cv.focus({ preventScroll: true }); cv.setPointerCapture(e.pointerId);
    const [x, y] = at(e), beat = Math.max(0, bOf(x)), tool = ui.tool;
    if (y < RULER) {
      if (e.shiftKey) { drag = { kind: 'loop', from: S.snap(beat, e.altKey) }; return; }
      App.songMode(); drag = { kind: 'seek' }; engine.seek(S.toSeconds(beat)); redraw(); return;
    }
    const h = hit(x, y), r = rowAt(y), wild = e.metaKey || e.ctrlKey;
    if (h && !wild) {
      const c = h.c;
      if (tool === 'delete') { S.removeItems([c.id]); return; }
      if (tool === 'mute') { S.edit('mute clip', () => { c.mute = !c.mute; }); return; }
      if (tool === 'slice') { const n = S.slice(c.id, S.snap(beat, e.altKey)); if (n) { ui.clips.clear(); ui.clips.add(n.id); } return; }
      pick(c, e.shiftKey); if (e.shiftKey) return;
      if (tool === 'slip' && !h.edge) { S.hold('slip'); drag = { kind: 'slip', c, x, off: c.off }; return; }
      S.hold(h.edge ? 'trim' : 'move');
      drag = h.edge ? { kind: h.edge, c, was: Object.assign({}, c), len: S.lengthOf(c) } : { kind: 'move', c, beat, row: r, start: c.start, all: S.selected().map(k => [k, k.start, k.lane, k.track]) };
      return;
    }
    if (!h && tool === 'draw' && r && r.lane !== undefined && !wild) {
      S.hold('add pattern'); const b = S.addBlock(S.doc.pattern, S.snap(Math.floor(beat / (S.grid() || 1e-6)) * (S.grid() || 1e-6)), r.lane);
      ui.clips.clear(); ui.clips.add(b.id); drag = { kind: 'move', c: b, beat, row: r, start: b.start, all: [[b, b.start, b.lane]] }; return;
    }
    if (r && r.track) S.set({ sel: r.track.id });
    if (!e.shiftKey) ui.clips.clear(); drag = { kind: 'box', x, y, had: new Set(ui.clips), moved: false, beat }; redraw();
  };
  cv.onpointermove = e => {
    const [x, y] = at(e), beat = Math.max(0, bOf(x));
    if (!drag) { const h = y > RULER && hit(x, y); cv.style.cursor = y < RULER ? 'pointer' : h ? ({ slice: 'col-resize', delete: 'not-allowed', mute: 'pointer' }[ui.tool] || (h.edge ? 'ew-resize' : ui.tool === 'slip' ? 'ew-resize' : 'grab')) : ui.tool === 'draw' ? 'copy' : 'default'; return; }
    const d = drag, free = e.altKey;
    if (d.kind === 'seek') { engine.seek(S.toSeconds(beat)); redraw(); }
    else if (d.kind === 'loop') { const to = S.snap(beat, free), a = Math.min(d.from, to), b = Math.max(d.from, to); if (b > a) S.set({ loop: { on: true, a, b } }); }
    else if (d.kind === 'box') { d.moved = d.moved || Math.abs(x - d.x) + Math.abs(y - d.y) > 4; if (!d.moved) return; boxSel = [Math.min(x, d.x), Math.min(y, d.y), Math.max(x, d.x), Math.max(y, d.y)]; ui.clips = new Set(d.had); const R = rows();
      for (const c of [...S.doc.clips, ...S.doc.blocks]) { const r = R.find(r => S.isBlock(c) ? r.lane === c.lane : r.track && r.track.id === c.track); if (r && xOf(c.start) < boxSel[2] && xOf(c.start + S.lengthOf(c)) > boxSel[0] && r.y < boxSel[3] && r.y + r.h > boxSel[1]) ui.clips.add(c.id); } redraw(); }
    else if (d.kind === 'move') {
      let by = S.snap(d.start + beat - d.beat, free) - d.start; by = Math.max(by, -Math.min(...d.all.map(a => a[1]))); const r = rowAt(y);
      S.edit('move', () => d.all.forEach(([c, s, lane, tr]) => { c.start = s + by; if (!r) return;
        if (S.isBlock(c) && r.lane !== undefined && d.row.lane !== undefined) c.lane = Math.max(0, lane + r.lane - d.row.lane);
        if (!S.isBlock(c) && r.track && d.row.track) { const T = S.audioTracks(), i = T.findIndex(t => t.id === tr) + T.indexOf(r.track) - T.indexOf(d.row.track); if (T[i]) c.track = T[i].id; } }));
    } else if (d.kind === 'r') {
      const c = d.c, to = Math.max(c.start + .0625, S.snap(beat, free)), len = to - c.start;
      S.edit('trim', () => { if (S.isBlock(c)) c.len = len; else { const s = engine.sources.get(c.src); c.len = clamp(S.toSeconds(len), .01, s ? s.duration - c.off : 1e9); } });
    } else if (d.kind === 'l') {
      const c = d.c, end = d.was.start + d.len, off = S.isBlock(c) ? d.was.off : S.toBeats(d.was.off); let to = clamp(S.snap(beat, free), Math.max(0, d.was.start - off), end - .0625);
      S.edit('trim', () => { c.start = to; if (S.isBlock(c)) { c.off = d.was.off + to - d.was.start; c.len = end - to; } else { c.off = d.was.off + S.toSeconds(to - d.was.start); c.len = S.toSeconds(end - to); } });
    } else if (d.kind === 'slip') {
      const c = d.c, by = (d.x - x) / view.zoom;                // the clip stays put; what's inside it slides
      S.edit('slip', () => { if (S.isBlock(c)) { const L = S.patternBeats(S.pattern(c.pat)); c.off = ((S.snap(Math.max(0, d.off + by + L), free) % L) + L) % L; } else { const s = engine.sources.get(c.src); c.off = clamp(d.off + S.toSeconds(by), 0, s ? Math.max(0, s.duration - c.len) : 0); } });
    }
  };
  cv.onpointerup = cv.onpointercancel = () => {
    const d = drag; drag = null; boxSel = null; if (!d) return;
    if (d.kind === 'box' && !d.moved) { App.songMode(); engine.seek(S.toSeconds(S.snap(d.beat))); }
    if (['move', 'l', 'r', 'slip'].includes(d.kind)) S.drop();
    redraw();
  };
  cv.ondblclick = e => { const [x, y] = at(e), h = y > RULER && hit(x, y); if (h && S.isBlock(h.c) && ui.tool !== 'delete') { S.set({ pattern: h.c.pat }); App.show('roll'); } };
  cv.oncontextmenu = e => {
    e.preventDefault(); const [x, y] = at(e), beat = bOf(x);
    if (y < RULER) return menu([{ label: 'Loop this bar', run: () => { const a = Math.floor(beat / S.doc.bar) * S.doc.bar; S.set({ loop: { on: true, a, b: a + S.doc.bar } }); } }, { label: 'Loop the whole song', run: () => S.set({ loop: { on: true, a: 0, b: Math.max(S.doc.bar, Math.ceil(S.end() / S.doc.bar) * S.doc.bar) } }) }, { label: 'Loop off', run: () => S.set({ loop: Object.assign({}, S.doc.loop, { on: false }) }) }], e.clientX, e.clientY);
    const h = hit(x, y);
    if (!h) return menu([{ label: 'Paste here', key: '⌘V', off: !ui.copied, run: () => S.pasteItems(S.snap(beat)) }, { label: 'New audio track', run: () => S.addTrack('audio', 'Audio') }, { label: 'Add audio file...', run: () => { const r = rowAt(y); kit.chooseAudio('at:' + (r && r.track ? r.track.id : 0) + ':' + S.snap(beat)); } }], e.clientX, e.clientY);
    pick(h.c); const c = h.c, block = S.isBlock(c), all = () => S.selected();
    menu([block && { label: 'Open in piano roll', run: () => { S.set({ pattern: c.pat }); App.show('roll'); } }, { label: 'Slice here', run: () => S.slice(c.id, S.snap(beat, true)) },
      { label: 'Duplicate', key: '⌘D', run: S.duplicateItems }, { label: 'Copy', key: '⌘C', run: S.copyItems }, { label: c.mute ? 'Unmute' : 'Mute', run: () => S.edit('mute clip', () => { const m = !c.mute; all().forEach(k => { k.mute = m; }); }) }, '-',
      !block && { label: 'Volume...', run: () => ask('Clip volume in dB', String(c.gain || 0), v => { const n = parseFloat(v); if (isFinite(n)) S.edit('clip volume', () => all().forEach(k => { if (!S.isBlock(k)) k.gain = clamp(n, -60, 24); })); }, '0 leaves it as recorded.') },
      !block && { label: 'Fade in...', run: () => ask('Fade in, in seconds', String(+(c.fi || 0).toFixed(3)), v => S.edit('fade in', () => { c.fi = clamp(parseFloat(v) || 0, 0, c.len); })) },
      !block && { label: 'Fade out...', run: () => ask('Fade out, in seconds', String(+(c.fo || 0).toFixed(3)), v => S.edit('fade out', () => { c.fo = clamp(parseFloat(v) || 0, 0, c.len); })) },
      !block && engine.native && { label: 'Chop this up', run: () => { S.addTrack('inst', engine.sources.get(c.src).name + ' chops', { sound: c.src, chop: Chopper.fresh() }); App.show('chop', true); } },
      !block && { label: 'Use as a drum or instrument', run: () => { const s = engine.sources.get(c.src); S.addTrack('inst', s ? s.name : 'Sample', { sound: c.src }); App.show('rack'); } }, '-', { label: 'Delete', key: 'Del', run: () => S.removeItems([...ui.clips]) }], e.clientX, e.clientY);
  };
  function zoom(f, x) { const b = bOf(x); view.zoom = clamp(view.zoom * f, 1.2, 400); view.x = Math.max(0, b * view.zoom - x); redraw(); }
  function scroll(dy) { if (!S.doc) return; view.y = clamp(view.y + dy, 0, Math.max(0, contentHeight() + RULER - cv.clientHeight + 30)); paintHeads(); redraw(); }
  const wheel = e => { e.preventDefault(); if (e.ctrlKey || e.metaKey) return zoom(Math.exp(clamp(-e.deltaY, -60, 60) * .012), at(e)[0]); const dx = e.shiftKey ? e.deltaY : e.deltaX, dy = e.shiftKey ? 0 : e.deltaY; view.x = Math.max(0, view.x + dx); if (dx) { follow = false; setTimeout(() => { follow = true; }, 2500); } if (dy) scroll(dy); redraw(); };
  cv.addEventListener('wheel', wheel, { passive: false }); heads.addEventListener('wheel', wheel, { passive: false });
  const fitAll = () => { view.x = 0; view.zoom = clamp(cv.clientWidth / Math.max(S.doc.bar * 8, S.end() * 1.04), 1.2, 400); redraw(); };
  $('zoomIn').onclick = () => zoom(1.5, cv.clientWidth / 2); $('zoomOut').onclick = () => zoom(1 / 1.5, cv.clientWidth / 2); $('zoomFit').onclick = fitAll;

  /* ---------- tools, snap, pattern ---------- */
  const TOOLS = [['select', 'Select', 'V'], ['draw', 'Draw', 'P'], ['slice', 'Slice', 'C'], ['slip', 'Slip', 'S'], ['mute', 'Mute', 'T'], ['delete', 'Delete', 'D']];
  TOOLS.forEach(([k, text, key]) => { const b = el('button', { textContent: text, title: text + ' (' + key + ')' }); b.dataset.t = k; b.onclick = () => setTool(k); $('tools').append(b); });
  function setTool(k) { ui.tool = k; $('tools').querySelectorAll('button').forEach(b => { b.classList.toggle('on', b.dataset.t === k); b.setAttribute('aria-pressed', b.dataset.t === k); }); }
  $('snap').onchange = e => { ui.snap = e.target.value; e.target.blur(); };
  $('patSel').onchange = e => { S.set({ pattern: +e.target.value }); e.target.blur(); }; $('patAdd').onclick = () => S.addPattern();
  setTool('select');

  let headKey = '';
  S.on('change', d => {
    const key = JSON.stringify([S.lanes(), S.audioTracks().map(t => [t.id, t.name, t.arm, t.mute, t.solo, t.input])]); if (key !== headKey) { headKey = key; paintHeads(); } else heads.querySelectorAll('[data-id]').forEach(h => h.classList.toggle('sel', +h.dataset.id === d.sel));
    const sel = $('patSel'), list = JSON.stringify(d.patterns.map(p => [p.id, p.name])); if (sel.dataset.key !== list) { sel.dataset.key = list; sel.textContent = ''; d.patterns.forEach(p => sel.append(el('option', { value: p.id, textContent: p.name }))); } sel.value = d.pattern;
    redraw();
  });
  S.on('load', () => { view.y = 0; requestAnimationFrame(fitAll); });
  engine.on('recpeaks', p => { let t = recording.get(p.track); if (!t) recording.set(p.track, t = { start: p.start, seconds: p.seconds, peaks: [] }); for (const v of p.data) t.peaks.push(v); redraw(); });
  engine.on('transport', () => { if (!engine.recording) recording.clear(); redraw(); }); engine.on('sources', redraw);
  new ResizeObserver(() => { scroll(0); redraw(); }).observe(cv.parentElement);
  requestAnimationFrame(frame);
  window.Playlist = { setTool, fitAll, rowAt: y => rowAt(y), beatAt: x => Math.max(0, bOf(x)), canvas: cv };
})();
