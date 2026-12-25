/* The Chopper: cut a sample into 32 pads and play them. The sound is made by
   engine/Chopper.cpp; this draws it and edits track.chop (docs/SONG.md lists the fields). */
(function () {
  'use strict';
  const { $, C, clamp, el, fit, box, menu, ask, knob, dbText, toast } = kit, S = Song, pane = $('chop');
  const PADS = 32, FIRST = 36, NOTES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'], STEMS = ['Vocals', 'Melody', 'Bass', 'Drums'];
  // The four rows of the computer keyboard are the four rows of pads.
  const KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma'];
  const CAPS = '12345678QWERTYUIASDFGHJKZXCVBNM,';
  const info = new Map(), stems = new Map(), view = { src: 0, a: 0, b: 1 };
  let now = { pad: -1, seconds: 0, ai: false }, round = 0, built = 0, ui = {}, dirty = false, hover = -1, lesson = -1, order = 0, polling = false;

  const fresh = () => ({ bpm: null, beat: 0, key: -1, sync: false, speed: 1, shift: 0, vinyl: false, poly: false, keys: false, sel: 0, stems: [1, 1, 1, 1], ai: false, pads: Array(PADS).fill(null) });
  const track = () => { const t = S.doc && S.track(S.doc.sel); return t && t.chop ? t : S.doc && S.channels().find(x => x.chop) || null; };
  const source = t => t && engine.sources.get(t.sound);
  const beatLength = c => c.bpm > 0 ? 60 / c.bpm : 0;
  const speedOf = c => c.sync && c.bpm > 0 ? S.doc.bpm / c.bpm : c.speed;
  const keyName = (k, shift = 0) => k < 0 ? 'No key' : NOTES[((k % 12 + Math.round(shift)) % 12 + 12) % 12] + (k < 12 ? ' major' : ' minor');
  const time = s => Math.floor(s / 60) + ':' + ('0' + (s % 60).toFixed(2)).slice(-5);
  const edit = (label, fn) => { const t = track(); if (t) S.edit(label, () => fn(t.chop, t)); };
  const choose = n => { const t = track(); if (!t || t.chop.sel === n) return; t.chop.sel = n; S.set({ sel: t.id }); };   // like picking a clip: not an edit
  const noteFor = t => t && t.chop ? FIRST + t.chop.sel : 60;

  /* ---------- finding out what's in the sample ---------- */
  async function look(t) {
    const id = t.sound; if (info.has(id) || !engine.native) return;
    info.set(id, null); const got = await engine.call('chopInfo', id);
    if (!got) { info.delete(id); return; }
    info.set(id, got);
    for (const x of S.channels()) if (x.chop && x.sound === id && x.chop.bpm === null) {
      x.chop.bpm = +got.bpm.toFixed(2); x.chop.beat = got.beat; x.chop.key = got.key; x.chop.sync = got.bpm > 0 && got.bpmConfidence > .2;
    }
    S.set({}); refresh();
  }
  const hits = t => (info.get(t.sound) || {}).hits || [];
  // The nearest hit, if there's one close by: a cut a hair off the hit always sounds late.
  function toHit(t, at, within) { let best = at, gap = within; for (const [h] of hits(t)) if (Math.abs(h - at) < gap) { gap = Math.abs(h - at); best = h; } return best; }

  /* ---------- filling pads ---------- */
  const lasts = c => beatLength(c) ? beatLength(c) * 4 : 2;            // a bar, or 2 seconds
  const pad = (c, a, b, dur) => ({ a, b: Math.min(dur, b), st: 0, sp: 1, db: 0, pan: 0, rev: false, gate: false, lock: false });
  function fill(label, list) {                                         // list: [a, b]. Locked pads stay where they are.
    edit(label, (c, t) => { const dur = source(t).duration, todo = list.slice(); for (let i = 0; i < PADS; i++) { if (c.pads[i] && c.pads[i].lock) continue; const x = todo.shift(); c.pads[i] = x ? pad(c, x[0], x[1], dur) : null; } c.sel = 0; });
  }
  async function find() {
    const t = track(); if (!t) return; if (!info.get(t.sound)) return toast('Still listening to the sample. Try again in a second.');
    const c = t.chop, locked = c.pads.filter(p => p && p.lock), got = await engine.call('chopPicks', t.sound, { count: PADS - locked.length, round: round++, keep: locked.map(p => p.a) });
    if (!got || !got.length) return toast('No clear hits in this one. Click the waveform to cut it yourself.');
    fill('find chops', got.map(a => [a, a + lasts(c)])); App.say(got.length + ' chops on the pads. Play them with your keyboard. Press again for a different set.');
  }
  function slice(beats) {
    const t = track(), c = t.chop, dur = source(t).duration, len = beatLength(c) * beats; if (!len) return toast('No tempo found, so type the sample\'s BPM first.');
    let at = c.beat; while (at + len * .5 < view.a * dur) at += len;
    const list = []; for (; list.length < PADS && at < dur - .02; at += len) list.push([toHit(t, at, Math.min(.03, len / 4)), at + len]);
    fill('slice', list);
  }
  function byHit() {
    const t = track(), dur = source(t).duration, from = hits(t).map(h => h[0]).filter(h => h >= view.a * dur - .01); if (!from.length) return toast('No hits from here on. Scroll the waveform back a little.');
    fill('slice by hit', from.slice(0, PADS).map((a, i) => [a, from[i + 1] || dur]));
  }
  function scatter() {
    const t = track(), c = t.chop, dur = source(t).duration, from = hits(t).map(h => h[0]).slice(), n = PADS - c.pads.filter(p => p && p.lock).length;
    for (let i = from.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [from[i], from[j]] = [from[j], from[i]]; }
    fill('random chops', from.slice(0, n).map(a => [a, Math.min(dur, a + lasts(c))]));
  }
  function cutAt(at) {
    const t = track(), c = t.chop, dur = source(t).duration; let n = c.pads[c.sel] ? c.pads.findIndex(p => !p) : c.sel; if (n < 0) return toast('All 32 pads are full. Right-click one to clear it.');
    at = clamp(toHit(t, at, .04), 0, dur - .02); edit('chop', c => { c.pads[n] = pad(c, at, at + lasts(c), dur); c.sel = n; }); hit(n, true); setTimeout(() => hit(n, false), 600);
  }

  /* ---------- playing ---------- */
  function hit(n, on) { const t = track(); if (!t) return; if (on) choose(n); engine.note(t.id, t.chop.keys ? 60 : FIRST + n, on ? .8 : 0); if (ui.pads && ui.pads[n]) ui.pads[n].classList.toggle('down', on); }
  const down = new Set();
  // Returns true if the key was a pad. app.js asks before its own shortcuts.
  function key(e, on) {
    const n = KEYS.indexOf(e.code), t = track(); if (n < 0 || !t || t.chop.keys || (on && (App.panel !== 'chop' || document.activeElement === Playlist.canvas))) return false;
    if (on) { if (!e.repeat && !down.has(n)) { down.add(n); hit(n, true); } return true; }
    if (down.delete(n)) hit(n, false); return false;
  }

  /* ---------- a lesson, one step at a time ---------- */
  const ORDERS = [[0, 1, 2, 3], [0, 0, 2, 1], [3, 0, 3, 1], [0, 2, 0, 3], [2, 2, 0, 1]];
  function tryOrder() {
    const t = track(), have = t.chop.pads.map((p, i) => p ? i : -1).filter(i => i >= 0); if (have.length < 4) return toast('Fill at least four pads first.');
    const o = ORDERS[order++ % ORDERS.length], p = S.pattern(), beats = S.patternBeats(p), step = S.doc.bar / 4 * 1;
    S.edit('try an order', () => { p.notes = p.notes.filter(n => n.tr !== t.id); for (let at = 0, i = 0; at < beats - 1e-6; at += step, i++) p.notes.push({ id: S.newId(), tr: t.id, p: FIRST + have[o[i % 4]], t: at, d: step, v: .8 }); });
    S.set({ mode: 'pattern' }); if (!engine.playing) engine.play(); App.say('Playing chops ' + o.map(i => i + 1).join(', ') + '. It\'s in ' + p.name + ', so you can change it in the piano roll.');
  }
  const LESSON = [
    ['Pick a moment', 'Chopping is cutting a record into words and saying them in a new order. Play it through once and wait for the bit that makes your face scrunch up.', 'Hear the sample', () => { const t = track(); engine.previewSound(source(t).file || source(t).builtIn || ''); }],
    ['Cut on the hit', 'A good chop starts exactly where a sound starts. Find chops looks for those spots. You can also click the waveform and it jumps to the nearest hit.', 'Find chops', find],
    ['Play them', 'Your keyboard is the pads: 1 to 8 is the top row, Q to I the next. Tap around until two or three chops sound good together. Lock those, so the next search keeps them.', '', null],
    ['Change the order', 'The record goes 1, 2, 3, 4. Yours doesn\'t have to. Hear what 1, 1, 3, 2 does, then press again for another order.', 'Try an order', tryOrder],
    ['Make it yours', 'Shift the key up 3 for bright and soulful, or down 3 for dark. The speed stays put. Then mute a stem: no drums means room for yours.', 'Up 3', () => edit('key shift', c => { c.shift = 3; })],
    ['Leave holes, add drums', 'Take a chop out and let it breathe. The gaps are what make heads nod. Then put a kick and snare under it in the Rack.', 'Open the Rack', () => App.show('rack', true)],
  ];

  /* ---------- the screen ---------- */
  const btn = (text, title, run, cls = 'opt') => { const b = el('button', { className: cls, textContent: text, title }); b.onclick = run; return b; };
  const press = (b, on) => b.setAttribute('aria-pressed', !!on);
  const labelled = (name, k) => { const v = el('small'); const w = el('div', { className: 'kn' }, k, el('span', { textContent: name }), v); w.k = k; w.v = v; return w; };
  function padKnob(name, field, min, max, zero, show, round) {
    const get = () => { const t = track(), p = t && t.chop.pads[t.chop.sel]; return p ? (field === 'sp' ? Math.log2(p.sp) : p[field]) : zero; }, put = v => round ? Math.round(v) : v;
    const set = v => edit(name.toLowerCase(), c => { const p = c.pads[c.sel]; if (p) p[field] = field === 'sp' ? Math.pow(2, v) : put(v); });
    let live = false; const w = labelled(name, knob(name + ' of this pad', min, max, zero, get, v => { if (!live) { live = true; S.hold(name.toLowerCase()); } set(v); }, v => { set(v); if (live) { live = false; S.drop(); } }));
    w.paint = () => { w.k.paint(); w.v.textContent = show(put(get())); }; return w;
  }

  function build() {
    pane.textContent = ''; ui = {}; const t = track(); built = t ? t.id : -1;
    if (!t) {
      pane.append(el('div', { className: 'chopempty' }, el('h3', { textContent: 'Chop up a sample' }), el('p', { textContent: engine.native ? 'Pick any song or loop. You get 32 pads, its tempo and key, and its stems.' : 'The Chopper works in the desktop app, not in a browser.' }), engine.native ? btn('Choose a sample', 'WAV, AIFF, FLAC, Ogg or MP3. You can also drop one here.', () => kit.chooseAudio('chop'), 'pill') : ''));
      return;
    }
    // top: the sample, its tempo and its key
    ui.name = btn('', 'Load a different sample', () => kit.chooseAudio('sound:' + t.id));
    ui.bpm = el('input', { className: 'txt num', type: 'number', min: 20, max: 400, step: .01, title: 'The sample\'s own tempo. Correct it here if it\'s wrong.' }); ui.bpm.setAttribute('aria-label', 'Sample tempo');
    ui.bpm.onchange = () => { const v = parseFloat(ui.bpm.value); edit('sample tempo', c => { c.bpm = isFinite(v) && v > 0 ? clamp(v, 20, 400) : 0; if (!c.bpm) c.sync = false; }); }; ui.bpm.onkeydown = e => { if (e.key === 'Enter') ui.bpm.blur(); };
    const scale = f => () => edit('sample tempo', c => { if (c.bpm) c.bpm = clamp(c.bpm * f, 20, 400); });
    ui.sync = btn('Match song', 'Stretch the chops to the song\'s tempo. The pitch doesn\'t change.', () => edit('match song', c => { if (!c.bpm) return toast('Type the sample\'s BPM first.'); if (c.sync) c.speed = +speedOf(c).toFixed(3); c.sync = !c.sync; }));
    ui.speed = el('input', { className: 'txt num', type: 'number', min: 25, max: 400, step: 1, title: 'Speed in percent. The pitch doesn\'t change.' }); ui.speed.setAttribute('aria-label', 'Speed in percent');
    ui.speed.onchange = () => { const v = parseFloat(ui.speed.value); if (isFinite(v)) edit('speed', c => { c.speed = clamp(v / 100, .25, 4); c.sync = false; }); }; ui.speed.onkeydown = ui.bpm.onkeydown = e => { if (e.key === 'Enter') e.target.blur(); };
    ui.key = el('b', { className: 'key' }); ui.shift = el('span', { className: 'shift' }); const move = n => () => edit('key shift', c => { c.shift = clamp(c.shift + n, -24, 24); }); ui.shift.title = 'Double-click to go back to 0'; ui.shift.ondblclick = () => edit('key shift', c => { c.shift = 0; });
    ui.vinyl = btn('Vinyl', 'Speed and pitch move together, like a record or an old sampler', () => edit('vinyl', c => { c.vinyl = !c.vinyl; }));
    ui.poly = btn('Overlap', 'Off: each chop cuts off the last one, the classic way. On: they ring together.', () => edit('overlap', c => { c.poly = !c.poly; }));
    ui.keys = btn('Keyboard', 'Play the selected chop as notes. C5 is its own pitch. Turn on Options > Typing keyboard to use your keys.', () => edit('keyboard', c => { c.keys = !c.keys; }));
    ui.learn = btn('Learn', 'How to chop, step by step', () => { lesson = lesson < 0 ? 0 : -1; paint(); });
    pane.append(el('div', { className: 'ptop' }, ui.name, el('label', { className: 'snap' }, 'BPM ', ui.bpm), btn('½', 'Half the tempo, if it counted double', scale(.5), 'opt sm'), btn('×2', 'Double the tempo, if it counted half', scale(2), 'opt sm'),
      ui.sync, el('label', { className: 'snap' }, 'Speed ', ui.speed), btn('Set song', 'Give the whole song this sample\'s tempo', () => { const c = track().chop; if (c.bpm) S.edit('tempo', d => { d.bpm = +c.bpm.toFixed(2); }); }), el('i', { className: 'gapline' }),
      ui.key, btn('−', 'Key down one step', move(-1), 'opt sm'), ui.shift, btn('+', 'Key up one step', move(1), 'opt sm'), ui.vinyl, el('span', { className: 'grow' }), ui.learn));

    // the waveform, and under it: ways to cut, and the stems
    ui.wave = el('canvas'); ui.wave.setAttribute('aria-label', 'The sample. Click to cut a chop there.'); hookWave(ui.wave);
    ui.find = btn('Find chops', 'Puts the best parts on the pads. Press again for a different set. Locked pads stay.', find, 'pill');
    const by = btn('Slice', 'Even pieces, starting from the left edge of the waveform', e => { const r = by.getBoundingClientRect(); menu([['1/4 beat', .25], ['1/2 beat', .5], ['1 beat', 1], ['2 beats', 2], ['1 bar', 4], ['2 bars', 8]].map(([label, b]) => ({ label: 'Every ' + label, run: () => slice(b) })).concat(['-', { label: 'At every hit', run: byHit }, { label: 'Random hits', run: scatter }]), r.left, r.top - 8, by); });
    ui.order = btn('Try an order', 'Writes the first four chops into this pattern in a new order', tryOrder);
    const clear = btn('Clear', 'Empties the pads that aren\'t locked', () => fill('clear pads', []));
    ui.stems = STEMS.map((name, i) => { const b = btn(name, name + '. Click to mute or bring back. Shift-click to hear it alone.', e => stem(i, e.shiftKey)); b.classList.add('stem'); b.style.setProperty('--c', ['#ff2d95', '#ff9f43', '#00e5ff', '#9b5cff'][i]); return b; });
    ui.ai = btn('AI stems', 'Splits it properly with a model that runs on this computer. Nothing is uploaded.', aiStems); ui.split = el('span', { className: 'dim' });
    ui.out = btn('Stems to tracks', 'Adds the four stems to the playlist as new tracks', () => { const x = track(); engine.call('chopStemsToTracks', x.sound, x.chop.ai); App.say('Saving the stems...'); });
    const left = el('div', { className: 'chopleft' }, el('div', { className: 'wave' }, ui.wave), el('div', { className: 'row' }, ui.find, by, ui.order, clear, ui.poly, ui.keys), el('div', { className: 'row' }, ...ui.stems, ui.ai, ui.out, ui.split));

    // the pads, and the selected one's settings
    ui.pads = []; const grid = el('div', { className: 'pads' });
    for (let n = 0; n < PADS; n++) {
      const b = el('button', { className: 'padb' }, el('b', { textContent: n + 1 }), el('kbd', { textContent: CAPS[n] }), el('small')); b.style.setProperty('--c', S.COLORS[n % S.COLORS.length]);
      b.onpointerdown = e => { if (e.button) return; b.setPointerCapture(e.pointerId); hit(n, true); }; b.onpointerup = b.onpointercancel = e => { if (!e.button) hit(n, false); };
      b.onkeydown = e => { if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); hit(n, true); } }; b.onkeyup = e => { if (e.key === 'Enter') hit(n, false); };
      b.oncontextmenu = e => { e.preventDefault(); choose(n); padMenu(n, e); }; grid.append(b); ui.pads.push(b);
    }
    const st = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v);
    ui.knobs = [padKnob('Pitch', 'st', -12, 12, 0, st, true), padKnob('Speed', 'sp', -1, 1, 0, v => Math.round(Math.pow(2, v) * 100) + '%'), padKnob('Volume', 'db', -48, 12, 0, dbText), padKnob('Pan', 'pan', -1, 1, 0, v => Math.abs(v) < .01 ? 'C' : (v < 0 ? 'L' : 'R') + Math.round(Math.abs(v) * 100))];
    const flip = (name, field, title) => { const b = btn(name, title, () => edit(name.toLowerCase(), c => { const p = c.pads[c.sel]; if (p) p[field] = !p[field]; })); b.field = field; return b; };
    ui.flags = [flip('Reverse', 'rev', 'Plays this chop backwards'), flip('Hold', 'gate', 'Plays only while you hold the pad down'), flip('Lock', 'lock', 'Keeps this pad when you find or slice again')];
    ui.which = el('b', { className: 'which' }); ui.card = el('div', { className: 'lesson' });
    ui.right = el('div', { className: 'chopright' }, grid, el('div', { className: 'row padrow' }, ui.which, ...ui.knobs, ...ui.flags));
    pane.append(ui.card, el('div', { className: 'chopbody' }, left, ui.right)); paint();
  }

  function padMenu(n, e) {
    const t = track(), p = t.chop.pads[n];
    menu(p ? [{ label: 'Lock', on: p.lock, run: () => edit('lock', c => { c.pads[n].lock = !c.pads[n].lock; }) }, { label: 'Reverse', on: p.rev, run: () => edit('reverse', c => { c.pads[n].rev = !c.pads[n].rev; }) }, { label: 'Hold to play', on: p.gate, run: () => edit('hold', c => { c.pads[n].gate = !c.pads[n].gate; }) }, '-',
      { label: 'Show in the waveform', run: () => { const d = source(t).duration, w = Math.max(p.b - p.a, .2) / d * 1.6; view.a = clamp(p.a / d - w * .2, 0, 1 - Math.min(1, w)); view.b = Math.min(1, view.a + w); redraw(); } }, { label: 'End where the next chop starts', run: () => edit('trim chop', c => { const next = Math.min(...c.pads.filter(x => x && x.a > p.a + .01).map(x => x.a)); if (isFinite(next)) c.pads[n].b = next; }) },
      { label: 'Copy to the next empty pad', run: () => edit('copy pad', c => { const i = c.pads.findIndex(x => !x); if (i >= 0) { c.pads[i] = Object.assign({}, p, { lock: false }); c.sel = i; } }) }, '-', { label: 'Clear', run: () => edit('clear pad', c => { c.pads[n] = null; }) }] : [{ label: 'Empty. Click the waveform to put a chop here.', off: true, run() {} }], e.clientX, e.clientY);
  }

  /* ---------- stems ---------- */
  function stem(i, alone) {
    edit('stems', c => { const solo = c.stems.every((v, k) => (v > 0) === (k === i)); if (alone) c.stems = c.stems.map((_, k) => solo || k === i ? 1 : 0); else c.stems[i] = c.stems[i] > 0 ? 0 : 1; });
  }
  function aiStems() {
    const t = track(); if (stems.get(t.sound + 'ai') && stems.get(t.sound + 'ai').state === 'working') return engine.call('chopStems', t.sound, 'cancel');
    if (t.chop.ai) return edit('quick stems', c => { c.ai = false; });
    if (!now.ai) {
      const code = el('input', { className: 'txt', value: 'scripts/ss stems-install', readOnly: true }); code.onfocus = () => code.select(); const ok = btn('Got it', '', kit.closeDialog, 'pill');
      return kit.dialog(el('div', { className: 'dlg' }, el('h3', { textContent: 'Install the AI splitter' }), el('p', { textContent: 'It\'s a one-time download of about 150 MB. After that it works offline, and your audio never leaves this computer. In a terminal, go to your Seeing Sounds folder and run:' }), code, el('p', { className: 'dim', textContent: 'Until then the stem buttons use the quick split. It\'s instant, but rough.' }), ok));
    }
    engine.call('chopStems', t.sound, 'ai');
  }
  engine.on('stems', e => {
    stems.set(e.src + e.how, e);
    if (e.state === 'ready' && e.how === 'ai') { S.channels().forEach(t => { if (t.chop && t.sound === e.src) t.chop.ai = true; }); S.set({}); toast('AI stems are ready.'); }
    if (e.state === 'failed' && e.error) toast(e.error, 9000);
    paint();
  });

  engine.on('imported', p => { if (p.purpose === 'chop') App.show('chop', true); });

  /* ---------- the waveform ---------- */
  function hookWave(cv) {
    let drag = null; const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top, r.width]; };
    const dur = () => source(track()).duration, xOf = (s, w) => (s / dur() - view.a) / (view.b - view.a) * w, sOf = (x, w) => (view.a + x / w * (view.b - view.a)) * dur();
    const grab = (x, w) => { const c = track().chop, sel = c.pads[c.sel]; if (sel) { if (Math.abs(xOf(sel.a, w) - x) < 6) return { n: c.sel, edge: 'a' }; if (Math.abs(xOf(sel.b, w) - x) < 6) return { n: c.sel, edge: 'b' }; } const n = c.pads.findIndex(p => p && Math.abs(xOf(p.a, w) - x) < 6); return n < 0 ? null : { n, edge: 'a' }; };
    cv.onpointerdown = e => {
      if (e.button || !source(track())) return; const [x, , w] = at(e), g = grab(x, w); cv.setPointerCapture(e.pointerId);
      if (g) { choose(g.n); S.hold('move chop'); drag = Object.assign(g, { was: Object.assign({}, track().chop.pads[g.n]), x, moved: false }); } else drag = { cut: true, x, a: view.a, b: view.b, moved: false };
    };
    cv.onpointermove = e => {
      if (!source(track())) return; const [x, , w] = at(e); hover = x;
      if (!drag) { cv.style.cursor = grab(x, w) ? 'ew-resize' : 'crosshair'; return redraw(); }
      drag.moved = drag.moved || Math.abs(x - drag.x) > 3; if (!drag.moved) return;
      if (drag.cut) { const span = drag.b - drag.a, a = clamp(drag.a - (x - drag.x) / w * span, 0, 1 - span); view.a = a; view.b = a + span; return redraw(); }
      const t = track(), s = e.altKey ? sOf(x, w) : toHit(t, sOf(x, w), 5 / w * (view.b - view.a) * dur());
      edit('move chop', c => { const p = c.pads[drag.n]; if (drag.edge === 'b') p.b = clamp(s, p.a + .02, dur()); else { p.a = clamp(s, 0, dur() - .02); p.b = Math.min(dur(), Math.max(drag.was.b, p.a + .02)); } });
    };
    cv.onpointerup = cv.onpointercancel = e => {
      const d = drag; drag = null; if (!d) return; const [x, , w] = at(e);
      if (!d.cut) { S.drop(); if (e.type === 'pointerup') { hit(d.n, true); setTimeout(() => hit(d.n, false), 500); } } else if (!d.moved && e.type === 'pointerup') cutAt(sOf(x, w));
    };
    cv.onpointerleave = () => { hover = -1; redraw(); };
    cv.addEventListener('wheel', e => {
      e.preventDefault(); const [x, , w] = at(e), span = view.b - view.a;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) { const d = (e.deltaX || e.deltaY) / w * span; view.a = clamp(view.a + d, 0, 1 - span); view.b = view.a + span; }
      else { const f = x / w, mid = view.a + f * span, s = clamp(span * Math.exp(clamp(e.deltaY, -60, 60) * .012), Math.min(1, .25 / dur()), 1); view.a = clamp(mid - f * s, 0, 1 - s); view.b = view.a + s; }
      redraw();
    }, { passive: false });
    cv.ondblclick = null;
  }
  function draw() {
    const t = track(), s = source(t); if (!ui.wave || !s) return; const [g, w, h] = fit(ui.wave), c = t.chop, dur = s.duration, span = view.b - view.a, xOf = v => (v / dur - view.a) / span * w;
    g.fillStyle = C.well; g.fillRect(0, 0, w, h);
    const sel = c.pads[c.sel]; if (sel) { g.fillStyle = 'rgba(255,45,149,.2)'; g.fillRect(xOf(sel.a), 0, xOf(sel.b) - xOf(sel.a), h); }
    const beat = beatLength(c); if (beat && beat / dur / span * w > 5) for (let i = Math.max(0, Math.floor((view.a * dur - c.beat) / beat)); c.beat + i * beat < view.b * dur; i++) { g.fillStyle = i % 4 ? 'rgba(155,92,255,.22)' : 'rgba(155,92,255,.6)'; g.fillRect(Math.round(xOf(c.beat + i * beat)), 0, 1, h); }
    if (s.mip) {
      const top = 16, mid = (h + top) / 2, half = (h - top) / 2 - 3, m = s.mip, n = m[0].length / 2, grad = g.createLinearGradient(0, 0, w, 0); grad.addColorStop(0, C.hot); grad.addColorStop(1, C.sunset); g.fillStyle = grad;
      for (let x = 0; x < w; x++) { const i0 = Math.floor((view.a + x / w * span) * dur * s.mipRate), i1 = Math.max(i0 + 1, Math.floor((view.a + (x + 1) / w * span) * dur * s.mipRate)); let lo = 0, hi = 0; const by = Math.max(1, Math.floor((i1 - i0) / 24)); for (let i = i0; i < i1 && i < n; i += by) for (const ch of m) { lo = Math.min(lo, ch[i * 2]); hi = Math.max(hi, ch[i * 2 + 1]); } g.fillRect(x, mid - hi * half, 1, Math.max(1, (hi - lo) * half)); }
    } else { g.fillStyle = C.muted; g.fillText('Drawing the sample...', 12, h / 2); }
    g.font = '800 10px Archivo, sans-serif'; g.textAlign = 'center'; let edge = -99;
    const flags = c.pads.map((p, i) => p && [xOf(p.a), i]).filter(Boolean).sort((a, b) => a[0] - b[0]);
    for (const [x, i] of flags) { if (x < -12 || x > w + 12) continue; g.fillStyle = S.COLORS[i % S.COLORS.length]; g.globalAlpha = i === c.sel ? 1 : .75; g.fillRect(Math.round(x), 0, i === c.sel ? 2 : 1, h); if (x - edge > 17 || i === c.sel) { box(g, x, 0, 17, 14, 3); g.fill(); g.fillStyle = '#14051f'; g.fillText(i + 1, x + 8.5, 10.5); edge = x; } g.globalAlpha = 1; }
    if (sel) { g.fillStyle = C.hot; g.fillRect(xOf(sel.b) - 1, 0, 2, h); }
    g.textAlign = 'left'; if (hover >= 0) { g.fillStyle = 'rgba(255,255,255,.5)'; g.fillRect(hover, 14, 1, h); g.fillStyle = C.ink; g.fillText(time((view.a + hover / w * span) * dur), Math.min(hover + 5, w - 46), h - 6); }
    if (now.pad >= 0) { const x = xOf(now.seconds); g.fillStyle = C.cyan; g.shadowColor = C.cyan; g.shadowBlur = 8; g.fillRect(x, 0, 2, h); g.shadowBlur = 0; }
  }
  const redraw = () => { if (!dirty) { dirty = true; requestAnimationFrame(() => { dirty = false; if (!pane.hidden) draw(); }); } };

  /* ---------- keeping it current ---------- */
  function paint() {
    const t = track(); if (!t || !ui.pads || pane.hidden) return; const c = t.chop, s = source(t), i = info.get(t.sound);
    if (view.src !== t.sound) { view.src = t.sound; view.a = 0; view.b = 1; round = 0; }
    ui.name.textContent = s ? s.name : 'Missing sample'; const busy = c.bpm === null; if (document.activeElement !== ui.bpm) ui.bpm.value = c.bpm ? +c.bpm.toFixed(2) : ''; ui.bpm.placeholder = busy ? '...' : 'none';
    press(ui.sync, c.sync); if (document.activeElement !== ui.speed) ui.speed.value = Math.round(speedOf(c) * 100); ui.key.textContent = busy ? 'Listening...' : keyName(c.key, c.vinyl ? c.shift + 12 * Math.log2(speedOf(c)) : c.shift); ui.key.title = i && i.keyConfidence < .5 ? 'Best guess. This one is hard to tell.' : 'Key'; if (i && i.key >= 0 && i.keyConfidence < .5) ui.key.textContent += '?';
    ui.shift.textContent = (c.shift > 0 ? '+' : c.shift < 0 ? '−' : '') + Math.abs(c.shift); press(ui.vinyl, c.vinyl); press(ui.poly, c.poly); press(ui.keys, c.keys); press(ui.learn, lesson >= 0);
    ui.pads.forEach((b, n) => { const p = c.pads[n]; b.classList.toggle('full', !!p); b.classList.toggle('sel', n === c.sel); b.classList.toggle('lit', n === now.pad); b.lastChild.textContent = p ? (p.lock ? '● ' : '') + time(p.a) : ''; b.setAttribute('aria-label', 'Pad ' + (n + 1) + (p ? ', ' + time(p.a) : ', empty')); });
    const p = c.pads[c.sel]; ui.which.textContent = 'Pad ' + (c.sel + 1); ui.knobs.forEach(k => { k.paint(); k.classList.toggle('off', !p); }); ui.flags.forEach(b => { press(b, p && p[b.field]); b.disabled = !p; });
    ui.stems.forEach((b, n) => press(b, c.stems[n] > 0)); press(ui.ai, c.ai);
    const ai = stems.get(t.sound + 'ai'), quick = stems.get(t.sound + 'quick'), work = [ai, quick].find(x => x && x.state === 'working'), have = c.ai ? ai : quick;
    ui.ai.textContent = ai && ai.state === 'working' ? 'Stop' : 'AI stems'; ui.split.textContent = work ? (work.how === 'ai' ? 'AI split ' : 'Quick split ') + Math.round(work.progress * 100) + '%' : have && have.state === 'ready' ? (c.ai ? 'AI split' : 'Quick split') : ''; ui.out.disabled = !(have && have.state === 'ready');
    ui.card.hidden = lesson < 0; if (lesson >= 0 && ui.card.dataset.n !== String(lesson)) {
      const [title, text, label, run] = LESSON[lesson]; ui.card.dataset.n = lesson; ui.card.textContent = ''; ui.card.append(el('div', { className: 'say' }, el('h3', { textContent: title }), el('small', { textContent: (lesson + 1) + ' of ' + LESSON.length }), el('p', { textContent: text })));
      if (label) ui.card.append(btn(label, '', run, 'pill')); const last = lesson === LESSON.length - 1;
      ui.card.append(el('div', { className: 'row' }, lesson ? btn('Back', '', () => { lesson--; paint(); }) : '', btn(last ? 'Done' : 'Next', '', () => { lesson = last ? -1 : lesson + 1; paint(); })));
    }
    redraw();
  }
  function refresh() { if (pane.hidden || !S.doc) return; const t = track(); if ((t ? t.id : -1) !== built) build(); else paint(); if (t) look(t); }
  setInterval(async () => {
    const t = track(); if (pane.hidden || !t || !engine.native || polling) return; polling = true;
    const n = await engine.call('chopNow', t.id); polling = false; if (!n) return; const moved = n.pad !== now.pad || n.pad >= 0; if (n.pad !== now.pad && ui.pads) ui.pads.forEach((b, i) => b.classList.toggle('lit', i === n.pad)); now = n; if (moved) redraw();
  }, 40);
  S.on('change', refresh); S.on('load', () => { info.clear(); stems.clear(); view.src = 0; built = 0; refresh(); }); engine.on('sources', refresh); new ResizeObserver(redraw).observe(pane);
  addEventListener('keyup', e => key(e, false)); addEventListener('blur', () => { down.forEach(n => hit(n, false)); down.clear(); });
  window.Chopper = { fresh, refresh, key, noteFor, find, stem, info: id => info.get(id), stems: k => stems.get(k), learn(n) { lesson = n; refresh(); paint(); } };
})();
