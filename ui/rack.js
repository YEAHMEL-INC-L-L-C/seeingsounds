/* Channel rack: one row per instrument, with steps for the pattern in hand.
   A step is just a note at C5 on the sixteenth (or, for a Chopper, the selected pad), so
   rack and piano roll always agree. */
(function () {
  'use strict';
  const { $, C, el, fit, box, menu, ask, knob, dbText } = kit, S = Song, pane = $('rack'), STEP = .25, hitOf = t => window.Chopper ? Chopper.noteFor(t) : 60;
  const top = el('div', { className: 'ptop' }), list = el('div', { className: 'chans' }); pane.append(top, list);
  let rows = [], key = '', lastStep = -1;

  const notesOf = t => S.pattern() ? S.pattern().notes.filter(n => n.tr === t.id) : [];
  const onGrid = n => n.p === hitOf(S.track(n.tr)) && Math.abs(n.t / STEP - Math.round(n.t / STEP)) < 1e-4 && n.d <= STEP + 1e-4;

  function build() {
    const p = S.pattern(); top.textContent = ''; list.textContent = ''; rows = []; if (!p) return;
    const name = el('button', { className: 'opt', textContent: p.name, title: 'Rename this pattern' }); name.onclick = () => ask('Rename pattern', p.name, v => S.edit('rename', () => { p.name = v; }));
    const bars = el('select'); [1, 2, 4, 8, 16].concat([1, 2, 4, 8, 16].includes(p.bars) ? [] : [p.bars]).forEach(b => bars.append(el('option', { value: b, textContent: b + (b === 1 ? ' bar' : ' bars'), selected: b === p.bars }))); bars.setAttribute('aria-label', 'Pattern length');
    bars.onchange = () => S.edit('pattern length', d => { const was = S.patternBeats(p); p.bars = +bars.value; d.blocks.forEach(b => { if (b.pat === p.id && b.len === was && !b.off) b.len = S.patternBeats(p); }); });
    const add = el('button', { className: 'opt', textContent: '+ Instrument' }), smp = el('button', { className: 'opt', textContent: '+ Sound', title: 'Add a sound file. Or drag one in from the sound browser.' });
    add.onclick = () => kit.pickPlugin('inst', null); smp.onclick = () => kit.chooseAudio('channel');
    top.append(name, bars, add, smp, el('span', { className: 'dim', textContent: 'Click a step to switch it on. Right-click a name for more.' }));

    for (const t of S.channels()) {
      const row = el('div', { className: 'chan' }); row.style.setProperty('--c', S.color(t.id)); row.dataset.id = t.id;
      const led = el('button', { className: 'led', title: 'Mute' }); led.setAttribute('aria-label', 'Mute ' + t.name); led.setAttribute('aria-pressed', t.mute); led.onclick = () => S.edit('mute', () => { t.mute = !t.mute; });
      const pan = knob('Pan', -1, 1, 0, () => t.pan, v => engine.setTrack(t.id, { pan: v }), v => S.edit('pan', () => { t.pan = v; }));
      const vol = knob('Volume', -48, 6, 0, () => t.db, v => { engine.setTrack(t.id, { db: v }); App.say(t.name + ' ' + dbText(v) + ' dB'); }, v => S.edit('volume', () => { t.db = v; }));
      const r = engine.racks[t.id], plug = r && r.instrument, nm = el('button', { className: 'nm', textContent: t.name, title: plug ? plug.name + '. Click to open its window.' : 'Click to pick this channel' });
      nm.onclick = () => { const was = S.doc.sel; S.set({ sel: t.id }); if (plug) engine.openPlugin(t.id, plug.id); else if (was === t.id) { const p = hitOf(t); engine.note(t.id, p, .8); setTimeout(() => engine.note(t.id, p, 0), 200); } };
      const c = el('canvas'); c.setAttribute('aria-label', t.name + ' steps'); row.append(led, pan, vol, nm, c); list.append(row); rows.push({ t, c, row });
      const rowMenu = e => { e.preventDefault(); chanMenu(t, plug, e); }; nm.oncontextmenu = rowMenu; nm.ondblclick = () => App.show(t.chop ? 'chop' : 'roll', true); hook(t, c);
    }
    paint();
  }
  function chanMenu(t, plug, e) {
    S.set({ sel: t.id });
    const fill = (every, from) => S.edit('fill steps', d => { const p = S.pattern(), n = S.patternBeats(p) / STEP; p.notes = p.notes.filter(x => x.tr !== t.id || !onGrid(x)); for (let i = from; i < n; i += every) p.notes.push({ id: S.newId(), tr: t.id, p: hitOf(t), t: i * STEP, d: STEP, v: .8 }); });
    menu([t.chop && { label: 'Chopper', key: 'F3', run: () => App.show('chop', true) }, { label: 'Piano roll', key: 'F7', run: () => App.show('roll') }, plug && { label: 'Open ' + plug.name, run: () => engine.openPlugin(t.id, plug.id) }, { label: 'Change instrument...', run: () => kit.pickPlugin('inst', t.id) }, { label: 'Load a sound...', run: () => kit.chooseAudio('sound:' + t.id) }, { label: 'Add effect...', run: () => kit.pickPlugin('fx', t.id) }, '-',
      { label: 'Fill every 2 steps', run: () => fill(2, 0) }, { label: 'Fill every 4 steps', run: () => fill(4, 0) }, { label: 'Fill beats 2 and 4', run: () => fill(8, 4) }, { label: 'Clear notes', run: () => S.edit('clear', () => { S.pattern().notes = S.pattern().notes.filter(n => n.tr !== t.id); }) }, '-',
      { label: 'Rename...', run: () => ask('Rename channel', t.name, v => S.edit('rename', () => { t.name = v; })) }, { label: 'Move up', run: () => S.moveTrack(t.id, -1) }, { label: 'Move down', run: () => S.moveTrack(t.id, 1) }, { label: 'Delete channel', run: () => S.removeTrack(t.id) }], e.clientX, e.clientY);
  }

  function hook(t, c) {
    let on = null, last = -1;
    const step = e => Math.floor((e.clientX - c.getBoundingClientRect().left) / c.clientWidth * S.patternBeats(S.pattern()) / STEP);
    const put = i => { if (i === last || i < 0 || i >= S.patternBeats(S.pattern()) / STEP) return; last = i; S.edit('steps', () => { const p = S.pattern(), have = p.notes.find(n => n.tr === t.id && Math.abs(n.t - i * STEP) < 1e-3); if (on && !have) p.notes.push({ id: S.newId(), tr: t.id, p: hitOf(t), t: i * STEP, d: STEP, v: .8 }); if (!on && have) p.notes = p.notes.filter(n => n !== have); }); };
    c.onpointerdown = e => {
      if (e.button === 2) return; S.set({ sel: t.id }); if (!notesOf(t).every(onGrid)) return App.show('roll');     // a melody: edit it in the piano roll
      c.setPointerCapture(e.pointerId); last = -1; const i = step(e); on = !notesOf(t).some(n => Math.abs(n.t - i * STEP) < 1e-3); S.hold('steps'); put(i); c.onpointermove = m => put(step(m));
    };
    c.onpointerup = c.onpointercancel = () => { if (c.onpointermove) { c.onpointermove = null; S.drop(); } };
    c.oncontextmenu = e => e.preventDefault();
  }

  function paint() {
    const p = S.pattern(); if (!p || pane.hidden) return;
    const beats = S.patternBeats(p), n = beats / STEP, now = S.doc.mode === 'pattern' && engine.playing ? Math.floor(S.position() / STEP) : -1;
    for (const { t, c, row } of rows) {
      row.classList.toggle('sel', S.doc.sel === t.id);     // not a rebuild: that would pull the row out from under a click
      const [g, w, h] = fit(c), mine = notesOf(t), sw = w / n, col = S.color(t.id);
      if (mine.every(onGrid)) for (let i = 0; i < n; i++) {
        const hit = mine.find(x => Math.round(x.t / STEP) === i), beat = Math.floor(i / 4) % 2, gap = sw > 7 ? 2 : sw > 4 ? 1 : .4;
        g.fillStyle = hit ? col : beat ? 'rgba(155,92,255,.2)' : 'rgba(255,255,255,.11)'; g.globalAlpha = hit ? .45 + .55 * Math.min(1, hit.v / .8) : 1; box(g, i * sw + gap / 2, 2, sw - gap, h - 4, 3); g.fill(); g.globalAlpha = 1;
        if (i === now) { g.fillStyle = 'rgba(255,255,255,.4)'; g.fill(); }
      } else {
        g.fillStyle = 'rgba(255,255,255,.06)'; box(g, 0, 1, w, h - 2, 5); g.fill(); let lo = 127, hi = 0; mine.forEach(x => { lo = Math.min(lo, x.p); hi = Math.max(hi, x.p); }); const span = Math.max(6, hi - lo + 1); g.fillStyle = col;
        mine.forEach(x => g.fillRect(x.t / beats * w, 3 + (hi - x.p) / span * (h - 6), Math.max(2, x.d / beats * w - 1), Math.max(2, (h - 6) / span)));
        if (now >= 0) { g.fillStyle = C.cyan; g.fillRect(S.position() / beats * w, 0, 1.5, h); }
      }
    }
  }

  function refresh() {
    if (pane.hidden || !S.doc) return; const p = S.pattern();
    const k = JSON.stringify([p && [p.id, p.name, p.bars], S.channels().map(t => [t.id, t.name, t.mute, t.db, t.pan, (engine.racks[t.id] || {}).instrument])]);
    if (k !== key) { key = k; build(); } else paint();
  }
  S.on('change', refresh); engine.on('racks', refresh); engine.on('transport', refresh); new ResizeObserver(paint).observe(list);
  (function frame() { if (engine.playing && !pane.hidden && S.doc && S.doc.mode === 'pattern') { const i = Math.floor(S.position() / STEP); if (i !== lastStep) { lastStep = i; paint(); } } requestAnimationFrame(frame); })();
  window.Rack = { refresh };
})();
