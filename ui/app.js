/* Seeing Sounds: the transport, menus, keys, meters and panels around the song. */
(function () {
  'use strict';
  const { $, C, clamp, el, fit, menu, ask, toast } = kit, S = Song;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fmt = v => v == null || !isFinite(v) ? '–' : (v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
  const clock = t => { t = Math.max(0, t); return Math.floor(t / 60) + ':' + ('0' + (Math.floor(t * 10) / 10 % 60).toFixed(1)).slice(-4); };
  const prefs = { panel: 'rack', height: 290, horizon: true, browser: true, countIn: true, offset: 0 };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem('ss-prefs') || 'null')); } catch (e) { /* no storage here */ }
  const keep = () => { try { localStorage.setItem('ss-prefs', JSON.stringify(prefs)); } catch (e) { /* no storage here */ } };
  let an = null, view = { a: 0, b: 1 }, sgCanvas = null, lastUi = 0, keysOn = false;

  /* ---------- spectrum horizon ---------- */
  const BANDS = 60, FLOOR = -78, TOP = -6, spec = [0, 1].map(() => new Float32Array(engine.bins)), bars = [0, 1].map(() => new Float32Array(BANDS).fill(FLOOR)), holds = [0, 1].map(() => new Float32Array(BANDS).fill(FLOOR));
  function bandLevels(ch) { // 1/6-octave power, corrected for the Blackman window
    const a = spec[ch], hzBin = engine.sampleRate / 2 / engine.bins; engine.readSpectrum(ch, a);
    for (let b = 0; b < BANDS; b++) {
      const lo = 20 * Math.pow(1000, b / BANDS) / hzBin, hi = 20 * Math.pow(1000, (b + 1) / BANDS) / hzBin; let p = 0;
      for (let k = Math.floor(lo + .5); k <= Math.floor(hi + .5) && k < a.length; k++) { const w = Math.min(hi, k + .5) - Math.max(lo, k - .5); if (w > 0 && isFinite(a[k])) p += w * Math.pow(10, a[k] / 10); }
      const v = p > 0 ? 10 * Math.log10(p) + 8.17 : FLOOR;
      bars[ch][b] = Math.max(FLOOR, v); holds[ch][b] = Math.max(bars[ch][b], holds[ch][b] - .5);
    }
  }
  let sunY = 0;
  function drawSpectrum(mom) {
    const [g, w, h] = fit($('spectrum')), hz = Math.round(h * .7), x0 = 14, bw = (w - 28) / BANDS;
    let s = g.createLinearGradient(0, 0, 0, hz); s.addColorStop(0, C.bg); s.addColorStop(.7, '#1d0c45'); s.addColorStop(1, '#4a0a3c'); g.fillStyle = s; g.fillRect(0, 0, w, hz);
    // the sun: its height above the horizon is momentary loudness, -40 to -6 LUFS
    const R = Math.min(hz * .84, w * .2), up = isFinite(mom) ? clamp((mom + 40) / 34, 0, 1) : 0; sunY += (up - sunY) * (calm ? 1 : .18);
    const cy = hz + R * (.72 - .72 * sunY), cx = w / 2;
    g.save(); g.beginPath(); g.rect(0, 0, w, hz); g.clip();
    s = g.createLinearGradient(0, cy - R, 0, hz); s.addColorStop(0, '#ffdcae'); s.addColorStop(.35, C.sunset); s.addColorStop(.75, '#ff4f8b'); s.addColorStop(1, '#c93fe0');
    g.beginPath(); g.arc(cx, cy, R, 0, 7); g.clip(); g.fillStyle = s; g.fillRect(cx - R, cy - R, R * 2, R * 2);
    g.fillStyle = '#2b0a44'; for (let i = 0; i < 5; i++) g.fillRect(cx - R, hz - 6 - i * 8, R * 2, 3.2 - i * .5); g.restore();
    s = g.createLinearGradient(x0, 0, w - x0, 0); s.addColorStop(0, C.red); s.addColorStop(.3, C.hot); s.addColorStop(.7, C.violet); s.addColorStop(1, '#b78bff');
    for (const ch of [0, 1]) { const H = ch ? h - hz - 13 : hz - 6, dir = ch ? 1 : -1;
      g.fillStyle = s; g.globalAlpha = ch ? .5 : .9;
      for (let b = 0; b < BANDS; b++) { const y = clamp((bars[ch][b] - FLOOR) / (TOP - FLOOR), 0, 1) * H; g.fillRect(x0 + b * bw, dir < 0 ? hz - y : hz + 1, bw - 2, y); }
      g.globalAlpha = ch ? .5 : 1; g.fillStyle = C.ink;
      for (let b = 0; b < BANDS; b++) { const y = clamp((holds[ch][b] - FLOOR) / (TOP - FLOOR), 0, 1) * H; if (y > 1) g.fillRect(x0 + b * bw, hz + dir * y, bw - 2, 1); } }
    g.globalAlpha = 1; g.fillStyle = C.hot; g.fillRect(0, hz, w, 1);
    g.fillStyle = C.muted; g.textAlign = 'center'; g.font = '600 10px Archivo, sans-serif';
    [[30, '30'], [60, '60'], [125, '125'], [250, '250'], [500, '500'], [1e3, '1k'], [2e3, '2k'], [4e3, '4k'], [8e3, '8k'], [16e3, '16k']].forEach(([f, t]) => g.fillText(t, x0 + Math.log10(f / 20) / 3 * (w - 28), h - 3));
  }

  /* ---------- stereo field and meters ---------- */
  const N = 8192, buf = [new Float32Array(N), new Float32Array(N)], M = [0, 1].map(() => ({ pk: -90, rms: -90, hold: -90, at: 0 }));
  function readLevels(now) {
    let xy = 0, xx = 0, yy = 0; const n = Math.min(N, Math.round(engine.sampleRate / 20));
    [0, 1].forEach(c => { engine.readSamples(c, buf[c]); let p = 0, s = 0; for (let i = N - n; i < N; i++) { const v = buf[c][i]; p = Math.max(p, Math.abs(v)); s += v * v; }
      const m = M[c], pk = 20 * Math.log10(p || 1e-5), rm = 10 * Math.log10(s / n || 1e-10);
      m.pk = Math.max(pk, m.pk - 1.2); m.rms += (rm - m.rms) * .35; if (pk >= m.hold || now - m.at > 1800) { m.hold = pk; m.at = now; } });
    for (let i = N - n; i < N; i++) { const l = buf[0][i], r = buf[1][i]; xy += l * r; xx += l * l; yy += r * r; }
    return xx * yy > 1e-12 ? xy / Math.sqrt(xx * yy) : null;
  }
  function drawScope() {
    const [g, w, h] = fit($('scope')), cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 2;
    g.strokeStyle = C.rule; g.beginPath(); g.moveTo(cx, cy - R); g.lineTo(cx + R, cy); g.lineTo(cx, cy + R); g.lineTo(cx - R, cy); g.closePath();
    g.moveTo(cx - R / 2, cy - R / 2); g.lineTo(cx + R / 2, cy + R / 2); g.moveTo(cx + R / 2, cy - R / 2); g.lineTo(cx - R / 2, cy + R / 2); g.stroke();
    g.fillStyle = C.faint; g.fillText('L', cx - R / 2 - 12, cy - R / 2 - 2); g.fillText('R', cx + R / 2 + 6, cy - R / 2 - 2);
    g.fillStyle = C.hot; g.globalAlpha = .65;
    for (let i = N - 1600; i < N; i++) { const l = buf[0][i], r = buf[1][i]; g.fillRect(cx + (r - l) * R / 2, cy - (l + r) * R / 2, 1.3, 1.3); } g.globalAlpha = 1;
  }
  function drawMeter() {
    const [g, w, h] = fit($('meter')), y = d => 8 + (h - 14) * (1 - (clamp(d, -60, 0) + 60) / 60), bw = (w - 26) / 2 - 2;
    const s = g.createLinearGradient(0, y(0), 0, y(-60)); s.addColorStop(0, C.red); s.addColorStop(.1, C.sunset); s.addColorStop(.35, C.hot); s.addColorStop(1, C.violet);
    g.font = '600 10px Archivo, sans-serif'; M.forEach((m, i) => { const x = i * (bw + 3); g.fillStyle = C.well; g.fillRect(x, y(0), bw, y(-60) - y(0)); g.fillStyle = s; g.globalAlpha = .45; g.fillRect(x, y(m.pk), bw, y(-60) - y(m.pk)); g.globalAlpha = 1; g.fillRect(x, y(m.rms), bw, y(-60) - y(m.rms)); if (m.hold > -60) { g.fillStyle = m.hold >= -.1 ? C.red : C.ink; g.fillRect(x, y(m.hold), bw, 2); } });
    g.fillStyle = C.faint; [0, -6, -12, -24, -36, -48, -60].forEach(d => g.fillText(String(-d), w - 18, y(d) + 3));
  }

  /* ---------- loudness and spectrogram panel ---------- */
  const span = () => Math.max(.001, engine.duration), tAt = (x, w) => (view.a + x / w * (view.b - view.a)) * span(), xAt = (t, w) => (t / span() - view.a) / (view.b - view.a) * w;
  const grad = [[7, 2, 15], [58, 20, 120], [200, 30, 140], [255, 80, 110], [255, 170, 80], [255, 240, 215]];
  function buildSpectro() {
    const { W, H, data } = an.sg; sgCanvas = document.createElement('canvas'); sgCanvas.width = W; sgCanvas.height = H; const g = sgCanvas.getContext('2d'), im = g.createImageData(W, H);
    for (let i = 0; i < data.length; i++) { const v = data[i] / 255 * 4.999, k = Math.floor(v), f = v - k; for (let c = 0; c < 3; c++) im.data[i * 4 + c] = grad[k][c] + (grad[k + 1][c] - grad[k][c]) * f; im.data[i * 4 + 3] = 255; } g.putImageData(im, 0, 0);
  }
  function drawMix() {
    let [g, w, h] = fit($('spectro')); g.fillStyle = C.well; g.fillRect(0, 0, w, h);
    if (sgCanvas) { g.drawImage(sgCanvas, view.a * sgCanvas.width, 0, (view.b - view.a) * sgCanvas.width, sgCanvas.height, 0, 0, w, h); g.fillStyle = C.ink; [100, 1e3, 1e4].forEach(f => { const y = h * (1 - Math.log10(f / 20) / 3); g.fillText(f < 1e3 ? '100 Hz' : f / 1e3 + ' kHz', 5, y); }); }
    [g, w, h] = fit($('loud')); g.fillStyle = C.well; g.fillRect(0, 0, w, h); const y = l => h * (1 - (clamp(l, -36, -3) + 36) / 33);
    [-9, -14, -23].forEach(l => { g.fillStyle = C.rule; g.fillRect(0, y(l), w, 1); g.fillStyle = C.faint; g.fillText('−' + -l, 5, y(l) - 2); });
    if (an) { g.beginPath(); let pen = false; for (let i = 0; i < an.S.length; i++) if (isFinite(an.S[i])) { const x = xAt((i + 1) / 10, w); if (x < -20 || x > w + 20) continue; pen ? g.lineTo(x, y(an.S[i])) : g.moveTo(x, y(an.S[i])); pen = true; } g.strokeStyle = C.sunset; g.lineWidth = 2; g.stroke(); g.lineWidth = 1; }
    [g, w, h] = fit($('ruler')); g.fillStyle = C.panel; g.fillRect(0, 0, w, h); const sec = (view.b - view.a) * span(), step = [.1, .25, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find(s => s / sec * w > 62) || 600;
    for (let t = Math.ceil(view.a * span() / step) * step; t <= view.b * span(); t += step) { const x = xAt(t, w); g.fillStyle = C.rule; g.fillRect(x, 14, 1, 10); g.fillStyle = C.muted; g.fillText(clock(t).replace(/\.0$/, ''), x + 4, 14); }
  }
  const metersOpen = () => prefs.panel === 'meters';
  function movePlayhead() {
    if (!metersOpen()) return; const c = $('ruler'), x = S.doc && S.doc.mode === 'song' ? xAt(engine.position, c.clientWidth) : -1, p = $('playhead');
    p.style.transform = 'translateX(' + x + 'px)'; p.style.visibility = x >= 0 && x <= c.clientWidth ? 'visible' : 'hidden';
  }

  /* ---------- readouts ---------- */
  const say = m => { $('status').textContent = m; };
  function numbers() {
    const pos = engine.position, i = Math.round(pos * 10) - 1, song = S.doc && S.doc.mode === 'song', at = a => an && song && i >= 0 ? a[Math.min(i, a.length - 1)] : NaN;
    $('lufsM').textContent = fmt(at(an && an.M)); $('lufsS').textContent = fmt(at(an && an.S)); $('clock').textContent = clock(pos);
    if (S.doc) { const b = S.toBeats(pos) + 1e-6, bar = S.doc.bar; $('barsBeats').textContent = b < 0 ? '−' + Math.ceil(-b) : (Math.floor(b / bar) + 1) + '.' + (Math.floor(b % bar) + 1); }
    return at(an && an.M);
  }
  // Loudness right now, from what's playing: the sun needs it when the song hasn't been measured.
  const liveLevel = () => { const r = Math.max(M[0].rms, M[1].rms); return r > -70 ? r : NaN; };

  function paint() {
    const d = S.doc; if (!d) return;
    $('modePat').classList.toggle('on', d.mode === 'pattern'); $('modeSong').classList.toggle('on', d.mode === 'song');
    if (document.activeElement !== $('bpm')) $('bpm').value = +(+d.bpm).toFixed(2);
    $('metro').setAttribute('aria-pressed', d.metro); $('loop').setAttribute('aria-pressed', d.loop.on); $('count').setAttribute('aria-pressed', prefs.countIn);
    $('undo').disabled = !S.canUndo; $('redo').disabled = !S.canRedo; $('undo').title = S.canUndo ? 'Undo ' + S.canUndo + ' (⌘Z)' : 'Nothing to undo'; $('redo').title = S.canRedo ? 'Redo ' + S.canRedo + ' (⇧⌘Z)' : 'Nothing to redo';
    $('songName').textContent = S.name || 'New song'; if (document.activeElement !== $('master') || !$('master').matches(':active')) { $('master').value = d.master; $('masterVal').textContent = fmt(d.master) + ' dB'; }
  }
  function paintTransport() {
    $('play').setAttribute('aria-label', engine.playing ? 'Stop' : 'Play'); $('playIcon').setAttribute('d', engine.playing ? 'M3.500 3.500h9v9h-9z' : 'M4 2.500v11l9-5.500z');
    $('rec').classList.toggle('on', engine.recording); $('rec').setAttribute('aria-label', engine.recording ? 'Stop recording' : 'Record');
    const b = $('busy'); if (!engine.rendering) { b.hidden = !engine.loading; b.textContent = 'Loading...'; }
  }

  /* ---------- transport ---------- */
  const toggle = () => engine.playing ? engine.pause() : engine.play();
  const songMode = () => { if (S.doc.mode !== 'song') S.set({ mode: 'song' }); };
  const flip = () => S.set({ mode: S.doc.mode === 'song' ? 'pattern' : 'song' });
  async function arm(id, on) {
    S.edit(on ? 'arm' : 'disarm', d => d.tracks.forEach(t => { if (t.id === id) t.arm = on; else if (on && t.arm && t.input === S.track(id).input) t.arm = false; }));   // one track per input
    S.set({ sel: id }); if (on) { const err = await engine.openInputs(); if (err) toast(err, 9000); }
  }
  // Records whatever is armed. With nothing armed: notes if an instrument is selected, otherwise your voice.
  async function record() {
    if (engine.recording) return engine.pause();
    const armed = S.audioTracks().some(t => t.arm), sel = S.track(S.doc.sel);
    if (!armed && !(sel && sel.kind === 'inst')) { const t = sel && sel.kind === 'audio' ? sel : S.audioTracks()[0] || S.addTrack('audio', 'Vocals'); await arm(t.id, true); }
    const voice = S.audioTracks().some(t => t.arm); if (voice) songMode();
    if (!voice) toast('Recording notes for ' + sel.name + '. Play your keyboard, or turn on Options > Typing keyboard.');
    await new Promise(r => setTimeout(r, 60));                      // let the engine hear about the armed track
    const from = S.doc.mode === 'pattern' ? 0 : Math.max(0, S.snap(S.position()));
    const err = await engine.record(from, prefs.countIn ? 1 : 0); if (err) toast(err, 9000); else say('Recording. Press Space to stop.');
  }
  $('play').onclick = toggle; $('rec').onclick = record; $('toStart').onclick = () => engine.seek(0);
  $('modePat').onclick = () => S.set({ mode: 'pattern' }); $('modeSong').onclick = songMode;
  $('metro').onclick = () => S.set({ metro: !S.doc.metro }); $('count').onclick = () => { prefs.countIn = !prefs.countIn; keep(); paint(); };
  $('loop').onclick = () => { const l = S.doc.loop, sel = S.selected(); if (!l.on && sel.length) S.set({ loop: { on: true, a: Math.min(...sel.map(c => c.start)), b: Math.max(...sel.map(c => c.start + S.lengthOf(c))) } }); else S.set({ loop: Object.assign({}, l, { on: !l.on }) }); };
  $('undo').onclick = () => undo(); $('redo').onclick = () => redo();
  const undo = () => { if (engine.recording) return; const l = S.undo(); if (l) say('Undid ' + l); }, redo = () => { if (engine.recording) return; const l = S.redo(); if (l) say('Redid ' + l); };
  $('bpm').onchange = () => { const v = clamp(parseFloat($('bpm').value) || 120, 20, 400); S.edit('tempo', d => { d.bpm = v; }); }; $('bpm').onkeydown = e => { if (e.key === 'Enter') $('bpm').blur(); };
  $('bpm').onpointerdown = e => { const y = e.clientY, v = S.doc.bpm; let moved = false; const move = m => { if (!moved && Math.abs(m.clientY - y) < 4) return; if (!moved) { moved = true; S.hold('tempo'); } S.edit('tempo', d => { d.bpm = clamp(Math.round(v + (y - m.clientY) / 3), 20, 400); }); $('bpm').value = S.doc.bpm; }, up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); if (moved) { S.drop(); $('bpm').blur(); } }; addEventListener('pointermove', move); addEventListener('pointerup', up); };
  $('master').oninput = e => { engine.setMaster(+e.target.value); $('masterVal').textContent = fmt(+e.target.value) + ' dB'; }; $('master').onchange = e => S.edit('master volume', d => { d.master = +e.target.value; }); $('master').ondblclick = () => S.edit('master volume', d => { d.master = 0; });
  $('measure').onclick = () => engine.measure();
  $('addTrack').onclick = () => { S.addTrack('audio', 'Audio'); say('New track. Press R on it to arm it, then Record.'); }; $('addInst').onclick = () => kit.pickPlugin('inst', null); $('addAudio').onclick = () => kit.chooseAudio('tracks');
  $('addFx').onclick = () => kit.pickPlugin('fx', S.track(S.doc.sel) ? S.doc.sel : 0);

  /* ---------- panels ---------- */
  function show(p, force) {
    prefs.panel = p === prefs.panel && !force ? '' : p; keep(); document.querySelectorAll('.pane').forEach(x => { x.hidden = x.dataset.p !== prefs.panel; });
    document.querySelector('main').classList.toggle('nopanel', !prefs.panel); $('tabs').querySelectorAll('button').forEach(b => { b.classList.toggle('on', b.dataset.p === prefs.panel); b.setAttribute('aria-pressed', b.dataset.p === prefs.panel); });
    layout(); Rack.refresh(); Chopper.refresh(); Mixer.refresh(); PianoRoll.refresh(); drawMixSoon();
    const studio = document.querySelector('#ss-switch [data-v=studio]'); if (studio && SSInfinity.ui.view !== 'infinity') { studio.classList.toggle('on', prefs.panel === 'roll'); document.querySelector('#ss-switch [data-v=transcend]').classList.toggle('on', prefs.panel !== 'roll'); }
  }
  const drawMixSoon = () => requestAnimationFrame(() => { if (metersOpen()) { drawMix(); movePlayhead(); } });
  $('tabs').onclick = e => { if (e.target.dataset.p) show(e.target.dataset.p); };
  const layout = () => { const m = document.querySelector('main'); m.style.setProperty('--ph', clamp(Math.max(prefs.height, prefs.panel === 'chop' ? 390 : 0), 150, Math.max(150, m.clientHeight - 170)) + 'px'); m.classList.toggle('nohz', !prefs.horizon); m.classList.toggle('browse', prefs.browser); $('browse').setAttribute('aria-pressed', prefs.browser); drawMixSoon(); wake(); };
  const browse = () => { prefs.browser = !prefs.browser; keep(); layout(); if (!prefs.browser) engine.previewSound(''); }; $('browse').onclick = browse;
  $('grab').onpointerdown = e => { const y = e.clientY, h = $('panel').clientHeight; $('grab').setPointerCapture(e.pointerId); $('grab').onpointermove = m => { prefs.height = h + y - m.clientY; layout(); }; }; $('grab').onpointerup = () => { $('grab').onpointermove = null; keep(); };

  // Studio sits beside Transcend and Infinity in the view switch, and opens the piano roll.
  addEventListener('DOMContentLoaded', () => { const sw = document.getElementById('ss-switch'), b = el('button', { textContent: 'Studio' }); if (!sw) return; b.dataset.v = 'studio'; sw.append(b); show(prefs.panel, true); });
  addEventListener('ss-view', e => { if (!S.doc) return; if (e.detail === 'studio') show('roll', true); else if (e.detail === 'transcend' && prefs.panel === 'roll') show('rack', true); });

  /* ---------- menus ---------- */
  const native = () => engine.native, desk = run => () => native() ? run() : toast('That part needs the desktop app.');
  const MENUS = {
    File: () => [{ label: 'New song', key: '⌘N', run: newSong }, { label: 'Open...', key: '⌘O', run: desk(() => engine.project('open')) }, { label: 'Save', key: '⌘S', run: desk(() => engine.project('save')) }, { label: 'Save as...', key: '⇧⌘S', run: desk(() => engine.project('saveAs')) }, { label: 'Recover last session', run: desk(() => engine.project('recover')) }, '-',
      { label: 'Add audio files...', key: '⌘I', run: () => kit.chooseAudio('tracks') }, { label: 'Export WAV...', key: '⌘E', run: () => engine.exportMix() }, '-', { label: 'Open the demo song', run: () => engine.loadDemo() }],
    Edit: () => [{ label: 'Undo' + (S.canUndo ? ' ' + S.canUndo : ''), key: '⌘Z', off: !S.canUndo, run: undo }, { label: 'Redo' + (S.canRedo ? ' ' + S.canRedo : ''), key: '⇧⌘Z', off: !S.canRedo, run: redo }, '-', { label: 'Cut', key: '⌘X', run: () => doEdit('x') }, { label: 'Copy', key: '⌘C', run: () => doEdit('c') }, { label: 'Paste', key: '⌘V', run: () => doEdit('v') }, { label: 'Duplicate', key: '⌘D', run: () => doEdit('d') }, { label: 'Slice at playhead', key: '⌘K', run: sliceHere }, { label: 'Delete', key: 'Del', run: () => S.removeItems([...S.ui.clips]) }, { label: 'Select all', key: '⌘A', run: () => doEdit('a') }],
    Add: () => [{ label: 'Audio track', key: '⌘T', run: $('addTrack').onclick }, { label: 'Instrument...', run: () => kit.pickPlugin('inst', null) }, { label: 'Drum or sound...', run: () => kit.chooseAudio('channel') }, { label: 'Sample to chop...', run: desk(() => kit.chooseAudio('chop')) }, { label: 'Effect on ' + ((S.track(S.doc.sel) || {}).name || 'Master') + '...', run: $('addFx').onclick }, { label: 'Effect on Master...', run: () => kit.pickPlugin('fx', 0) }, '-', { label: 'Audio files...', key: '⌘I', run: () => kit.chooseAudio('tracks') }, { label: 'Pattern', key: 'F4', run: () => S.addPattern() }],
    Patterns: () => S.doc.patterns.map(p => ({ label: p.name, on: p.id === S.doc.pattern, run: () => S.set({ pattern: p.id }) })).concat(['-', { label: 'New pattern', key: 'F4', run: () => S.addPattern() }, { label: 'Copy this pattern', run: () => S.addPattern(S.pattern()) }, { label: 'Rename...', run: () => ask('Rename pattern', S.pattern().name, v => S.edit('rename', () => { S.pattern().name = v; })) }, { label: 'Place at playhead', run: () => S.addBlock(S.doc.pattern, S.snap(S.position()), 0) }, { label: 'Delete', run: () => S.removePattern(S.doc.pattern) }]),
    View: () => [{ label: 'Playlist only', key: 'F5', on: !prefs.panel, run: () => show('', true) }, { label: 'Channel rack', key: 'F6', on: prefs.panel === 'rack', run: () => show('rack', true) }, { label: 'Chopper', key: 'F3', on: prefs.panel === 'chop', run: () => show('chop', true) }, { label: 'Piano roll', key: 'F7', on: prefs.panel === 'roll', run: () => show('roll', true) }, { label: 'Plugin picker', key: 'F8', run: $('addFx').onclick }, { label: 'Mixer', key: 'F9', on: prefs.panel === 'mixer', run: () => show('mixer', true) }, { label: 'Sound browser', key: 'Alt F8', on: prefs.browser, run: browse }, { label: 'Spectrogram and loudness', on: prefs.panel === 'meters', run: () => show('meters', true) }, '-', { label: 'Sunset spectrum', on: prefs.horizon, run: () => { prefs.horizon = !prefs.horizon; keep(); layout(); } }, { label: 'Fit song to window', run: () => Playlist.fitAll() }],
    Options: () => [{ label: 'Audio settings...', run: desk(() => engine.audioSettings()) }, { label: 'Scan for new plugins', run: desk(() => { engine.scanPlugins(); toast('Checking your plugins. You can keep working.'); }) }, { label: 'Recording offset...', run: () => ask('Recording offset in milliseconds', String(prefs.offset), v => { prefs.offset = clamp(parseFloat(v) || 0, -200, 200); keep(); engine.setRecordOffset(prefs.offset); }, 'If takes land late, raise this. If they land early, lower it.') }, '-',
      { label: 'Metronome', key: '⌘M', on: S.doc.metro, run: $('metro').onclick }, { label: 'Count-in before recording', on: prefs.countIn, run: $('count').onclick }, { label: 'Typing keyboard plays notes', key: '⌘P', on: keysOn, run: typingKeys }],
    Help: () => [{ label: 'Shortcuts', key: '?', run: shortcuts }, { label: 'Show the log', run: () => $('logBtn').onclick() }],
  };
  for (const name in MENUS) { const b = el('button', { textContent: name }); b.setAttribute('aria-haspopup', 'menu'); const openIt = () => { const r = b.getBoundingClientRect(); menu(MENUS[name](), r.left, r.bottom + 4, b); }; b.onclick = () => b.getAttribute('aria-expanded') === 'true' ? kit.closeMenu() : openIt(); b.onpointerenter = () => { if ($('menus').querySelector('[aria-expanded=true]') && b.getAttribute('aria-expanded') !== 'true') openIt(); }; $('menus').append(b); }

  async function newSong() { if (native()) return engine.project('new'); S.fresh(); }
  function sliceHere() { const at = S.position(), list = S.selected().length ? S.selected() : [...S.doc.clips, ...S.doc.blocks]; S.hold('slice'); list.slice().forEach(c => S.slice(c.id, at)); S.drop(); }
  function doEdit(k) {
    if (k === 'c') { if (S.copyItems()) say('Copied'); } if (k === 'x') { if (S.copyItems()) S.removeItems([...S.ui.clips]); } if (k === 'v') S.pasteItems(S.snap(S.position())); if (k === 'd') S.duplicateItems();
    if (k === 'a') { [...S.doc.clips, ...S.doc.blocks].forEach(c => S.ui.clips.add(c.id)); S.set({}); }
  }
  function shortcuts() {
    const t = el('table'); [['Space', 'Play or stop'], ['R', 'Record'], ['L', 'Pattern or Song'], ['V P C S T D', 'Select, Draw, Slice, Slip, Mute, Delete'], ['⌘Z / ⇧⌘Z', 'Undo / Redo'], ['⌘C ⌘V ⌘D', 'Copy, paste, duplicate'], ['⌘K', 'Slice at the playhead'], ['F3 F5 F6 F7 F9', 'Chopper, Playlist, Rack, Piano roll, Mixer'], ['1-8 Q-I A-K Z-,', 'The 32 pads, while the Chopper is open'], ['Alt F8', 'Sound browser: click to hear, Enter or drag to add'], ['⌘ + scroll', 'Zoom'], ['Option while dragging', 'Ignore the grid'], ['Shift-drag the ruler', 'Choose a loop']].forEach(([a, b]) => t.append(el('tr', {}, el('td', { textContent: a }), el('td', { textContent: b }))));
    const ok = el('button', { className: 'pill', textContent: 'Got it' }); ok.onclick = kit.closeDialog; kit.dialog(el('div', { className: 'dlg' }, el('h3', { textContent: 'Shortcuts' }), t, ok));
  }

  /* ---------- keys: this is the only place Space is handled for the song ---------- */
  const PIANO = { KeyZ: 48, KeyS: 49, KeyX: 50, KeyD: 51, KeyC: 52, KeyV: 53, KeyG: 54, KeyB: 55, KeyH: 56, KeyN: 57, KeyJ: 58, KeyM: 59, Comma: 60, KeyQ: 60, Digit2: 61, KeyW: 62, Digit3: 63, KeyE: 64, KeyR: 65, Digit5: 66, KeyT: 67, Digit6: 68, KeyY: 69, Digit7: 70, KeyU: 71, KeyI: 72, Digit9: 73, KeyO: 74, Digit0: 75, KeyP: 76 }, down = new Map();
  function typingKeys() { keysOn = !keysOn; toast(keysOn ? 'Your keyboard plays notes now: Z to M, and Q to P an octave up. ⌘P turns it off.' : 'Typing keyboard off.'); }
  addEventListener('keydown', e => {
    if (!S.doc || e.defaultPrevented) return;
    const inInfinity = SSInfinity.ui.view === 'infinity', cmd = e.metaKey || e.ctrlKey, k = e.key.toLowerCase(), field = kit.typing(e);
    if (e.code === 'Space' && !field) {
      if (inInfinity && SSInfinity.timelineActive) return;              // Infinity's timeline plays its own copy
      e.preventDefault(); if (!e.repeat) toggle(); return;
    }
    if (inInfinity || !$('picker').hidden) return;
    if (cmd && !field) {
      const run = { z: () => e.shiftKey ? redo() : undo(), s: () => MENUS.File()[e.shiftKey ? 3 : 2].run(), o: () => MENUS.File()[1].run(), n: newSong, i: () => kit.chooseAudio('tracks'), e: () => engine.exportMix(), t: $('addTrack').onclick, m: $('metro').onclick, p: typingKeys, k: sliceHere }[k];
      if (run) { e.preventDefault(); run(); return; }
      if (prefs.panel === 'roll' && document.activeElement !== Playlist.canvas && PianoRoll.key(e)) { e.preventDefault(); return; }
      if ('cxvda'.includes(k)) { e.preventDefault(); doEdit(k); } if (k === 'b') { e.preventDefault(); doEdit('d'); }
      return;
    }
    if (e.key === 'F8' && e.altKey) { e.preventDefault(); browse(); return; }
    const f = { F3: () => show('chop', true), F4: () => S.addPattern(), F5: () => show('', true), F6: () => show('rack', true), F7: () => show('roll', true), F8: $('addFx').onclick, F9: () => show('mixer', true) }[e.key]; if (f) { e.preventDefault(); f(); return; }
    if (field) return;
    if (Chopper.key(e, true)) { e.preventDefault(); return; }
    if (keysOn && PIANO[e.code] && !e.altKey) { e.preventDefault(); if (!e.repeat && !down.has(e.code)) { const t = S.track(S.doc.sel), id = t && t.kind === 'inst' ? t.id : (S.channels()[0] || {}).id; if (id) { down.set(e.code, [id, PIANO[e.code]]); engine.note(id, PIANO[e.code], .8); } } return; }
    if (prefs.panel === 'roll' && document.activeElement !== Playlist.canvas && PianoRoll.key(e)) { e.preventDefault(); return; }
    if (e.code === 'Home') return engine.seek(0);
    if (k === 'delete' || k === 'backspace') { e.preventDefault(); return S.removeItems([...S.ui.clips]); }
    const tool = { v: 'select', p: 'draw', c: 'slice', s: 'slip', t: 'mute', d: 'delete' }[k]; if (tool) return Playlist.setTool(tool);
    if (k === 'r' && !e.repeat) return record(); if (k === 'l') return flip(); if (k === '?') return shortcuts();
  });
  addEventListener('keyup', e => { const n = down.get(e.code); if (n) { down.delete(e.code); engine.note(n[0], n[1], 0); } });
  addEventListener('blur', () => { down.forEach(n => engine.note(n[0], n[1], 0)); down.clear(); });
  // Buttons and sliders shouldn't keep the keyboard after a click, or Space would press them again.
  addEventListener('pointerup', () => setTimeout(() => { const a = document.activeElement; if (a && (a.tagName === 'BUTTON' || a.type === 'range') && !a.closest('.menu,#picker')) a.blur(); }, 0));

  /* ---------- dropping files ---------- */
  let depth = 0; const overFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', e => { if (!overFiles(e)) return; e.preventDefault(); depth++; $('drop').hidden = false; }); addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('drop').hidden = true; } }); addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', e => {
    e.preventDefault(); depth = 0; $('drop').hidden = true; if (!e.dataTransfer.files.length) return;
    const r = Playlist.canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, rack = $('rack').getBoundingClientRect(); let why = 'tracks';
    if (x > 0 && y > 0 && x < r.width && y < r.height) { const row = Playlist.rowAt(y); why = 'at:' + (row && row.track ? row.track.id : 0) + ':' + S.snap(Playlist.beatAt(x)); }
    else if (!$('chop').hidden && e.clientY > $('chop').getBoundingClientRect().top && e.clientX < $('chop').getBoundingClientRect().right) why = 'chop';
    else if (!$('rack').hidden && e.clientY > rack.top && e.clientX < rack.right) why = 'channel';
    engine.addFiles([...e.dataTransfer.files], why);
  });

  /* ---------- what the engine says ---------- */
  engine.on('log', e => { const line = e.at.toLocaleTimeString() + '  ' + (e.level === 'error' ? 'Error  ' : '') + e.msg; $('log').textContent += line + '\n'; $('log').scrollTop = 1e9; say(e.msg); if (e.level === 'error') toast(e.msg, 8000); (e.level === 'error' ? console.error : console.log)(line); });
  addEventListener('error', e => engine.log('error', e.message + ' (' + String(e.filename).split('/').pop() + ':' + e.lineno + ')'));
  addEventListener('unhandledrejection', e => engine.log('error', String(e.reason)));
  $('logBtn').onclick = () => { const l = $('log'); l.hidden = !l.hidden; $('logBtn').setAttribute('aria-expanded', !l.hidden); };
  engine.on('transport', () => { paintTransport(); numbers(); movePlayhead(); wake(); });
  engine.on('render', r => { const b = $('busy'); b.hidden = r.progress >= 1; b.textContent = (r.why || 'Rendering') + ' ' + Math.round(r.progress * 100) + '%'; });
  const fresh = old => { $('lufsI').style.opacity = old ? .4 : 1; $('measure').hidden = !old; $('lufsCap').textContent = old ? 'LUFS, before your last edit' : 'LUFS integrated'; };
  engine.on('measuring', () => { $('lufsI').style.opacity = .4; }); engine.on('stale', () => fresh(true));
  engine.on('analysis', a => { an = a; sgCanvas = null; if (a) buildSpectro(); fresh(false); $('lufsI').textContent = fmt(a && a.I); $('lra').textContent = a && a.LRA != null ? fmt(a.LRA) + ' LU' : '–'; $('tp').textContent = a ? fmt(a.tp) + ' dBTP' : '–'; $('tp').className = a && a.tp > -1 ? 'over' : ''; drawMixSoon(); numbers(); wake(); });
  S.on('change', paint); S.on('load', () => { an = null; drawMixSoon(); });

  const scrub = c => { const go = e => { const r = c.getBoundingClientRect(); songMode(); engine.seek(tAt(e.clientX - r.left, r.width)); }; c.onpointerdown = e => { c.setPointerCapture(e.pointerId); go(e); c.onpointermove = go; }; c.onpointerup = c.onpointercancel = () => { c.onpointermove = null; }; }; ['ruler', 'spectro', 'loud'].forEach(i => scrub($(i)));

  /* ---------- frame loop: 30 fps while there's sound, asleep when settled ---------- */
  let until = 0, running = false;
  function wake() { until = performance.now() + 2500; if (!running) { running = true; requestAnimationFrame(frame); } }
  function frame(now) {
    if (now - lastUi >= 31 && SSInfinity.ui.view !== 'infinity') {
      lastUi = now; engine.tick(); bandLevels(0); bandLevels(1); const c = readLevels(now); if (Math.max(M[0].pk, M[1].pk) > -70) until = now + 2500;
      const mom = numbers(); if (prefs.horizon) { drawSpectrum(engine.playing ? (isFinite(mom) ? mom : liveLevel()) : NaN); drawScope(); $('corrDot').style.left = ((c == null ? 0 : c) + 1) * 50 + '%'; } drawMeter(); movePlayhead();
    } else if (SSInfinity.ui.view === 'infinity') engine.tick();
    if (engine.playing || now < until) requestAnimationFrame(frame); else running = false;
  }
  const note = engine.note; engine.note = (...a) => { wake(); note.apply(engine, a); };
  const hear = engine.previewSound; engine.previewSound = id => { if (id) wake(); return hear.call(engine, id); };
  addEventListener('resize', layout);

  window.App = { show, get panel() { return prefs.panel; }, arm, record, songMode, say, load(v) { const p = Math.round((v || 0) * 100); $('load').textContent = native() ? 'CPU ' + p + '%' : ''; $('load').style.color = p > 85 ? C.red : ''; } };
  show(prefs.panel, true); layout();
  const errors = []; addEventListener('error', e => errors.push(e.message));
  Promise.resolve(document.fonts && document.fonts.ready).then(async () => { await S.begin(); engine.setRecordOffset(prefs.offset); paintTransport(); layout(); wake(); if (native()) selfTest(); });

  // Run by "Seeing Sounds --self-test report.json": builds a beat, measures it, exports it.
  async function selfTest() {
    const path = await engine.call('selfTest'); if (!path) return;
    const wait = ms => new Promise(r => setTimeout(r, ms)), until = async (f, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(100); } return false; };
    const r = { screen: !!document.querySelector('#plist') && innerWidth > 0, menus: $('menus').children.length, errors };
    try {
      await until(() => S.doc && S.channels().length, 20000); r.tracks = S.doc.tracks.map(t => t.name);
      const kick = S.channels()[0], keys = S.channels().find(t => t.name === 'Vice Keys');
      S.edit('test', () => { for (let i = 0; i < 16; i++) S.pattern().notes.push({ id: S.newId(), tr: kick.id, p: 60, t: i, d: .25, v: .8 }); S.pattern().notes.push({ id: S.newId(), tr: keys.id, p: 60, t: 0, d: 4, v: .8 }); });
      S.addBlock(S.doc.pattern, 0, 0);
      r.measured = await until(() => engine.lastAnalysis && isFinite(engine.lastAnalysis.I), 30000); r.lufs = engine.lastAnalysis && engine.lastAnalysis.I;
      // The sound browser: hear an 808, then put one in the piano roll and take it out again.
      const heard = await engine.previewSound('808-deep'); r.preview = !!(heard && heard.seconds > 1 && heard.peaks.length); await engine.previewSound('');
      const count = S.channels().length; await SoundBrowser.add('808-deep'); r.browser = S.channels().length === count + 1 && S.track(S.doc.sel).name === '808 Deep'; S.undo();
      // The Chopper, on the demo song: tempo, picks, a stem split, and pads you can hear.
      S.edit('test', () => {}); engine.loadDemo(); await until(() => S.audioTracks().length > 2 && !S.channels().length, 20000);
      const drums = engine.sources.get(S.doc.clips[0].src); S.place('chop', [drums]); show('chop', true); const chop = S.track(S.doc.sel);
      await until(() => Chopper.info(chop.sound), 20000); await Chopper.find(); await wait(300); r.chopBpm = chop.chop.bpm; r.chops = S.track(chop.id).chop.pads.filter(Boolean).length;
      Chopper.stem(3); r.stems = await until(() => (Chopper.stems(chop.sound + 'quick') || {}).state === 'ready', 60000);
      engine.note(chop.id, 36, .8); for (let i = 0; i < 20 && !r.chopHeard; i++) { r.chopHeard = (await engine.call('chopNow', chop.id)).pad === 0; await wait(20); }
      r.exportError = await engine.exportMix(path.replace(/[^\\/]+$/, '') + 'self-test.wav');
      r.plugins = engine.plugins.list.length; r.device = engine.device;
    } catch (e) { r.crash = String(e); }
    r.ok = r.screen && r.menus === 7 && r.measured && r.exportError === '' && r.preview && r.browser && Math.abs(r.chopBpm - 90) < .1 && r.chops > 8 && r.stems && !r.crash && !errors.length && (r.tracks || []).length === 6;
    engine.call('selfTestDone', r);
  }
})();
