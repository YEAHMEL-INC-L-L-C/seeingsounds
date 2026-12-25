/* Small pieces every panel uses: canvases, menus, knobs, messages, the plugin picker. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id), root = getComputedStyle(document.documentElement);
  const C = {}; ['bg', 'bg2', 'panel', 'well', 'rule', 'ink', 'muted', 'faint', 'red', 'pink', 'hot', 'violet', 'sunset', 'cyan'].forEach(k => C[k] = root.getPropertyValue('--' + k).trim());
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

  // Sizes a canvas to its box and returns a context in CSS pixels.
  function fit(c) {
    const w = c.clientWidth, h = c.clientHeight, d = Math.min(2, window.devicePixelRatio || 1), W = Math.round(w * d), H = Math.round(h * d);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h);
    g.font = '600 11px Archivo, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'alphabetic'; return [g, w, h];
  }
  function box(g, x, y, w, h, r) { r = Math.min(r, w / 2, h / 2); g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }

  /* ---------- menus: [{ label, key, run, off, on }, '-', { cap }] ---------- */
  let open = null;
  function closeMenu() { if (open) { open.box.remove(); if (open.from) open.from.setAttribute('aria-expanded', 'false'); open = null; } }
  function menu(items, x, y, from) {
    closeMenu();
    const m = el('div', { className: 'menu' }); m.setAttribute('role', 'menu');
    for (const i of items.filter(Boolean)) {
      if (i === '-') { m.append(el('hr')); continue; }
      if (i.cap) { m.append(el('div', { className: 'cap2', textContent: i.cap })); continue; }
      const b = el('button', { textContent: i.label, disabled: !!i.off }); if (i.key) b.append(el('kbd', { textContent: i.key }));
      b.setAttribute('role', i.on === undefined ? 'menuitem' : 'menuitemcheckbox'); if (i.on !== undefined) b.setAttribute('aria-checked', !!i.on);
      b.onclick = () => { closeMenu(); i.run(); }; m.append(b);
    }
    document.body.append(m);
    m.style.left = clamp(x, 6, innerWidth - m.offsetWidth - 6) + 'px'; m.style.top = clamp(y, 6, Math.max(6, innerHeight - m.offsetHeight - 6)) + 'px';
    open = { box: m, from }; if (from) from.setAttribute('aria-expanded', 'true');
  }
  addEventListener('pointerdown', e => { if (open && !open.box.contains(e.target) && !(open.from && open.from.contains(e.target))) closeMenu(); }, true);
  addEventListener('keydown', e => {
    if (!open) return;
    if (e.key === 'Escape') { e.stopImmediatePropagation(); closeMenu(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault(); const all = [...open.box.querySelectorAll('button:not(:disabled)')], i = all.indexOf(document.activeElement);
    (all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length] || all[0]).focus();
  }, true);

  /* ---------- messages ---------- */
  let toastTimer = 0;
  function toast(text, ms = 4200) { const t = $('toast'); t.textContent = text; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms); }

  function dialog(fill) {
    const p = $('picker'); p.textContent = ''; p.hidden = false; p.append(fill);
    p.onpointerdown = e => { if (e.target === p) closeDialog(); };
    const first = fill.querySelector('input,button'); if (first) first.focus();
  }
  function closeDialog() { $('picker').hidden = true; $('picker').textContent = ''; }
  addEventListener('keydown', e => { if (e.key === 'Escape' && !$('picker').hidden) { e.stopImmediatePropagation(); closeDialog(); } }, true);

  // Asks for one line of text or a number.
  function ask(title, value, done, hint) {
    const input = el('input', { className: 'txt', value }), d = el('form', { className: 'dlg' }, el('h3', { textContent: title }));
    if (hint) d.append(el('p', { textContent: hint }));
    d.append(input, el('button', { className: 'pill', textContent: 'OK' }));
    d.onsubmit = e => { e.preventDefault(); const v = input.value.trim(); closeDialog(); if (v) done(v); };
    dialog(d); input.select();
  }

  /* ---------- knobs: drag up and down, double-click to reset ---------- */
  function knob(label, min, max, zero, get, live, done) {
    const k = el('div', { className: 'knob', tabIndex: 0, title: label }); k.setAttribute('role', 'slider'); k.setAttribute('aria-label', label);
    k.paint = () => { const v = get(); k.style.setProperty('--a', ((v - min) / (max - min) - .5) * 270 + 'deg'); k.setAttribute('aria-valuenow', v); };
    let y0 = 0, v0 = 0, v = 0;
    const move = e => { v = clamp(v0 + (y0 - e.clientY) / 120 * (max - min) * (e.shiftKey ? .2 : 1), min, max); if (Math.abs(v - zero) < (max - min) * .015) v = zero; live(v); k.style.setProperty('--a', ((v - min) / (max - min) - .5) * 270 + 'deg'); };
    k.onpointerdown = e => { e.preventDefault(); k.setPointerCapture(e.pointerId); y0 = e.clientY; v = v0 = get(); k.onpointermove = move; };
    k.onpointerup = k.onpointercancel = () => { if (!k.onpointermove) return; k.onpointermove = null; done(v); };
    k.ondblclick = () => done(zero);
    k.onkeydown = e => { const s = (max - min) / 50; if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); done(clamp(get() + s, min, max)); } if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); done(clamp(get() - s, min, max)); } };
    k.paint(); return k;
  }

  /* ---------- plugin picker ---------- */
  // kind: 'inst' or 'fx'. trackId: where it goes (0 = master, null = a new channel).
  function pickPlugin(kind, trackId) {
    const d = el('div', { className: 'pick' }), search = el('input', { className: 'txt', placeholder: 'Search your plugins', type: 'search' }), list = el('div', { className: 'list' }), note = el('p');
    const seg = el('span', { className: 'seg' }), scan = el('button', { className: 'opt', textContent: 'Scan plugins' }), shut = el('button', { className: 'opt', textContent: 'Close' });
    const t = trackId ? Song.track(trackId) : null, canInst = trackId === null || (t && t.kind === 'inst');
    [['inst', 'Instruments'], ['fx', 'Effects']].forEach(([k, text]) => { const b = el('button', { textContent: text, disabled: k === 'inst' ? !canInst : trackId === null }); b.onclick = () => { kind = k; paint(); }; b.dataset.k = k; seg.append(b); });
    const title = el('h3');
    d.append(el('header', {}, title, seg, scan, shut), search, list, note);
    shut.onclick = closeDialog; scan.onclick = e => engine.scanPlugins(e.shiftKey);
    scan.title = 'Opens each plugin once, in a separate helper, to see what it is. Shift-click to check them all again.';

    async function use(p) {
      closeDialog();
      if (p.builtIn === 'vice') { if (trackId) Song.edit('use Vice Keys', () => { t.sound = 0; delete t.chop; }); else Song.addTrack('inst', 'Vice Keys'); if (trackId) { const r = engine.racks[trackId]; if (r && r.instrument) engine.removePlugin(trackId, r.instrument.id); } return; }
      if (p.builtIn === 'chop') return chooseAudio('chop');
      if (p.builtIn === 'sample') return kit.chooseAudio(trackId ? 'sound:' + trackId : 'channel');
      const to = trackId === null ? Song.addTrack('inst', p.name).id : trackId;
      if (trackId && kind === 'inst') Song.edit('instrument', () => { if (/^(Vice Keys|Kick|Clap|Hat|Snare)( \d+)?$/.test(t.name)) t.name = p.name; });
      setTimeout(() => engine.addPlugin(to, p.id), 40);   // after the engine has heard about a new channel
    }
    function paint() {
      const P = engine.plugins, q = search.value.trim().toLowerCase();
      title.textContent = kind === 'inst' ? (trackId === null ? 'Add an instrument' : 'Change the instrument') : 'Add an effect to ' + (trackId === 0 ? 'Master' : t ? t.name : '');
      seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.k === kind));
      let items = P.list.filter(p => p.instrument === (kind === 'inst'));
      if (kind === 'inst') items = [{ builtIn: 'vice', name: 'Vice Keys', format: 'built in' }, { builtIn: 'sample', name: 'Sampler (choose a sound)', format: 'built in' }].concat(trackId === null ? [{ builtIn: 'chop', name: 'Chopper (32 pads from one sample)', format: 'built in' }] : []).concat(items);
      items = items.filter(p => !q || (p.name + ' ' + (p.maker || '')).toLowerCase().includes(q));
      list.textContent = '';
      items.forEach(p => { const b = el('button', { title: p.name + (p.maker ? ' by ' + p.maker : '') }, el('span', { textContent: p.name }), el('small', { textContent: p.format === 'AudioUnit' ? 'AU' : p.format })); b.onclick = () => use(p); list.append(b); });
      if (!items.length) list.append(el('p', { className: 'none', textContent: q ? 'Nothing called "' + search.value + '".' : engine.native ? 'No ' + (kind === 'inst' ? 'instruments' : 'effects') + ' listed yet. Press Scan plugins.' : 'Your plugins work in the desktop app, not in a browser.' }));
      scan.disabled = P.scanning || !engine.native; scan.textContent = P.scanning ? 'Scanning...' : 'Scan plugins';
    }
    search.oninput = paint;
    search.onkeydown = e => { if (e.key === 'Enter') { const b = list.querySelector('button'); if (b) b.click(); } };
    refresh = { paint, note }; paint(); dialog(d);
    // On Linux nothing is listed until it's been scanned, so the first look does that. Later ones only check what's new.
    if (engine.native && /Linux/.test(navigator.platform) && !engine.plugins.scanned && !engine.plugins.scanning) engine.scanPlugins();
  }
  let refresh = null;
  engine.on('plugins', () => { if (refresh && refresh.note.isConnected) { refresh.note.textContent = ''; refresh.paint(); } });
  engine.on('scan', s => { if (refresh && refresh.note.isConnected) refresh.note.textContent = 'Checking ' + s.name + ' (' + (s.done + 1) + ' of ' + s.total + ')'; });

  // Opens the system's file window in the app, or the browser's.
  let purpose = 'tracks';
  function chooseAudio(why) { if (engine.native) return engine.import(why); purpose = why; $('file').click(); }
  $('file').onchange = e => { engine.addFiles([...e.target.files], purpose); e.target.value = ''; };

  const dbText = v => v <= -48 ? '−∞' : (v < 0 ? '−' : v > 0 ? '+' : '') + Math.abs(v).toFixed(1);
  const typing = e => { const t = e.target, n = t && t.tagName; return n === 'TEXTAREA' || n === 'SELECT' || (n === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox' && t.type !== 'color' && t.type !== 'file'); };

  window.kit = { $, C, clamp, el, fit, box, menu, closeMenu, toast, dialog, closeDialog, ask, knob, pickPlugin, chooseAudio, dbText, typing };
})();
