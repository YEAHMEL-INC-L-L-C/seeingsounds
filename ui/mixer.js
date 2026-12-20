/* Mixer: a strip per track, and the selected strip's plugins beside it. */
(function () {
  'use strict';
  const { $, C, clamp, el, fit, menu, knob, dbText } = kit, S = Song, pane = $('mixer');
  const wrap = el('div', { className: 'mix' }), strips = el('div', { className: 'strips' }), fxs = el('div', { className: 'fxs' }); wrap.append(strips, fxs); pane.append(wrap);
  let key = '', fxKey = '', chosen = null, meters = new Map(), boxes = new Map(), levels = new Map(), busy = false;
  const current = () => chosen === 0 ? 0 : (S.track(S.doc.sel) ? S.doc.sel : 0);

  function strip(t) {
    const master = !t, id = master ? 0 : t.id, s = el('div', { className: 'mstrip' }); s.style.setProperty('--c', master ? C.sunset : S.color(id)); boxes.set(id, s);
    const get = () => master ? S.doc.master : t.db, read = el('small', { textContent: dbText(get()) });
    const f = el('input', { className: 'fader', type: 'range', min: -48, max: 6, step: .1 }); f.setAttribute('orient', 'vertical'); f.value = get(); f.setAttribute('aria-label', (master ? 'Master' : t.name) + ' volume in decibels');
    f.oninput = () => { read.textContent = dbText(+f.value); master ? engine.setMaster(+f.value) : engine.setTrack(id, { db: +f.value }); };
    f.onchange = () => S.edit('volume', d => { if (master) d.master = +f.value; else t.db = +f.value; }); f.ondblclick = () => { f.value = 0; f.oninput(); f.onchange(); };
    const m = el('canvas'); meters.set(id, m);
    s.append(el('b', { textContent: master ? 'Master' : t.name, title: master ? 'Master' : t.name }));
    if (!master) s.append(knob('Pan ' + t.name, -1, 1, 0, () => t.pan, v => engine.setTrack(id, { pan: v }), v => S.edit('pan', () => { t.pan = v; })));
    s.append(el('div', { className: 'fm' }, f, m), read);
    if (!master) { const c = el('div', { className: 'ctl' }); for (const [k, text, label] of [['mute', 'M', 'Mute'], ['solo', 'S', 'Solo']].concat(t.kind === 'audio' ? [['arm', 'R', 'Arm to record']] : [])) { const b = el('button', { className: 'tog', textContent: text, title: label }); b.dataset.k = k; b.setAttribute('aria-pressed', !!t[k]); b.setAttribute('aria-label', label + ' ' + t.name); b.onclick = e => { e.stopPropagation(); if (k === 'arm') App.arm(id, !t.arm); else S.edit(label.toLowerCase(), () => { t[k] = !t[k]; }); }; c.append(b); } s.append(c); }
    const r = engine.racks[id], n = r ? r.inserts.length + (r.instrument ? 1 : 0) : 0; s.append(el('small', { className: n ? 'fxn' : '', textContent: n ? n + (n === 1 ? ' plugin' : ' plugins') : '–' }));
    s.onpointerdown = () => { chosen = id; if (!master) S.set({ sel: id }); refresh(); };
    return s;
  }

  function drawFx() {
    const id = current(), t = id ? S.track(id) : null, r = engine.racks[id] || { inserts: [] }; fxs.textContent = '';
    fxs.append(el('h3', { textContent: t ? t.name : 'Master' }));
    const slot = (p, i, inst) => {
      const d = el('div', { className: 'slot' + (p.bypass ? ' off' : '') }), nm = el('button', { className: 'nm', textContent: p.name, title: 'Open ' + p.name + (p.latency ? '. Adds ' + p.latency + ' samples of delay, which the mixer lines up.' : '') }); nm.onclick = () => engine.openPlugin(id, p.id);
      const pow = el('button', { className: 'tog', textContent: p.bypass ? 'Off' : 'On', title: 'Switch ' + p.name + ' on or off' }); pow.style.width = '30px'; pow.setAttribute('aria-pressed', !p.bypass); pow.onclick = () => engine.bypassPlugin(id, p.id, !p.bypass);
      const more = el('button', { className: 'tog', textContent: '⋯', title: 'More' }); more.setAttribute('aria-label', 'More for ' + p.name);
      more.onclick = e => menu([{ label: 'Open window', run: () => engine.openPlugin(id, p.id) }, !inst && { label: 'Move up', off: i === 0, run: () => engine.movePlugin(id, p.id, i - 1) }, !inst && { label: 'Move down', off: i === r.inserts.length - 1, run: () => engine.movePlugin(id, p.id, i + 1) }, inst && { label: 'Change...', run: () => kit.pickPlugin('inst', id) }, '-', { label: 'Remove', run: () => engine.removePlugin(id, p.id) }], e.clientX, e.clientY);
      d.append(nm, pow, more); return d;
    };
    if (t && t.kind === 'inst') { fxs.append(el('small', { className: 'dim', textContent: 'Instrument' })); if (r.instrument) fxs.append(slot(r.instrument, 0, true)); else { const src = t.sound && engine.sources.get(t.sound), b = el('button', { className: 'slot add', textContent: (src ? 'Sampler: ' + src.name : 'Vice Keys') + ' · change...' }); b.onclick = () => kit.pickPlugin('inst', id); fxs.append(b); } }
    fxs.append(el('small', { className: 'dim', textContent: 'Effects, top to bottom' })); r.inserts.forEach((p, i) => fxs.append(slot(p, i)));
    const add = el('button', { className: 'slot add', textContent: '+ Add effect' }); add.onclick = () => kit.pickPlugin('fx', id); fxs.append(add);
    (r.missing || []).forEach(p => fxs.append(el('div', { className: 'slot gone', textContent: p.name + ' isn\'t on this computer' })));
    if (t && t.kind === 'audio') {
      const inp = el('select'); ['Input 1', 'Input 2', 'Inputs 1+2'].forEach((n, i) => inp.append(el('option', { value: i, textContent: n, selected: t.input === i }))); inp.onchange = () => S.edit('input', () => { t.input = +inp.value; }); inp.setAttribute('aria-label', 'Input');
      const mon = el('button', { className: 'opt', textContent: 'Monitor', title: 'Hear yourself through these plugins. Use headphones.' }); mon.setAttribute('aria-pressed', !!t.mon); mon.onclick = () => { S.edit('monitor', () => { t.mon = !t.mon; }); if (t.mon) engine.openInputs().then(e => e && kit.toast(e)); };
      fxs.append(el('small', { className: 'dim', textContent: 'Recording' }), el('div', { className: 'row2' }, inp, mon));
    }
  }

  function drawMeters(list) {
    for (const m of list) { const was = levels.get(m.id) || { l: -60, r: -60, i: -60 }, f = (v, w) => Math.max(v > 0 ? 20 * Math.log10(v) : -60, w - 2.2); levels.set(m.id, { l: f(m.left, was.l), r: f(m.right, was.r), i: f(m.input, was.i) }); }
    meters.forEach((c, id) => {
      const v = levels.get(id), t = id && S.track(id); if (!v || !c.isConnected) return; const [g, w, h] = fit(c), y = d => h * (1 - (clamp(d, -60, 6) + 60) / 66), hear = t && t.arm && v.i > Math.max(v.l, v.r);
      const s = g.createLinearGradient(0, 0, 0, h); s.addColorStop(0, C.red); s.addColorStop(.1, C.sunset); s.addColorStop(.35, C.hot); s.addColorStop(1, C.violet);
      [hear ? v.i : v.l, hear ? v.i : v.r].forEach((d, i) => { const x = i * (w / 2 + .5), bw = w / 2 - .5; g.fillStyle = C.well; g.fillRect(x, 0, bw, h); g.fillStyle = hear ? (d > -1 ? C.red : '#5ce1a5') : s; g.fillRect(x, y(d), bw, h - y(d)); });
    });
  }

  function refresh() {
    if (pane.hidden || !S.doc) return; const d = S.doc;
    const k = JSON.stringify([d.master, d.tracks, Object.entries(engine.racks).map(([i, r]) => [i, r.inserts.length, !!r.instrument])]);
    if (k !== key) { key = k; const at = strips.scrollLeft; meters.clear(); boxes.clear(); strips.textContent = ''; strips.append(strip(null)); [...S.audioTracks(), ...S.channels()].forEach(t => strips.append(strip(t))); strips.scrollLeft = at; drawMeters([]); }
    boxes.forEach((s, id) => s.classList.toggle('sel', current() === id));   // not a rebuild: a fader may be in hand
    const t = S.track(current()), f = JSON.stringify([current(), t && [t.name, t.sound, t.input, t.mon], engine.racks[current()], t && t.sound && (engine.sources.get(t.sound) || {}).name]); if (f !== fxKey) { fxKey = f; drawFx(); }
  }
  // One poll feeds every meter, the input lights, and the engine's load reading.
  setInterval(async () => { if (busy || document.hidden || !S.doc) return; busy = true; try { const m = await engine.meters(); if (m) { if (!pane.hidden) drawMeters(m.tracks); App.load(m.load); } } finally { busy = false; } }, 50);
  S.on('change', () => { refresh(); }); engine.on('racks', refresh); engine.on('sources', refresh);
  window.Mixer = { refresh, choose(id) { chosen = id; if (id) S.set({ sel: id }); refresh(); }, get chosen() { return current(); } };
})();
