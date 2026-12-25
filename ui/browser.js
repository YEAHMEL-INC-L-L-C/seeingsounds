/* The sound browser, down the left side: the app's own kit and your sample folders.
     Click a sound (or arrow to it) to hear it. It plays over the beat and changes nothing.
     Enter, double-click or + puts it on a new channel, ready in the piano roll.
     Drag it onto a channel to swap that channel's sound, or onto the playlist as audio.
   What a sound is (808, snare, hat...) comes from its file name, then its folder.     */
(function () {
  'use strict';
  const { $, C, el, fit, menu, toast } = kit, S = Song, pane = $('browser'), KINDS = ['808s', 'Kicks', 'Snares', 'Claps', 'Hats', 'Perc'], MOST = 400;

  // Checked in this order, so "808 Snare" is a snare and "808 Kick" is an 808.
  const word = w => new RegExp('(^|[^a-z])(' + w + ')([^a-z]|$)');
  const RULES = [
    ['Claps', word('claps?|snaps?|clp')], ['Snares', word('snares?|snr|sd|rims?|rimshots?')],
    ['Hats', word('(open|closed|hi)?[ _-]?hats?|hi[ _-]?hats?|hh|oh|ch|ohh|chh|cymbals?|crash(es)?|rides?')],
    ['Perc', word('percs?|percussions?|toms?|congas?|bongos?|cowbells?|shakers?|tambs?|tambourines?|triangles?|blocks?|woodblocks?')],
    ['808s', word('808s?|subs?|sub[ _-]?bass')], ['Kicks', word('kicks?|kik|kck|bd|bass[ _-]?drums?')],
  ];
  const plain = s => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(\d)([a-zA-Z])|([a-zA-Z])(\d)/g, '$1$3 $2$4').toLowerCase();
  function kindOf(path) {
    for (const part of path.replace(/\.[^.]+$/, '').split('/').reverse()) { const p = plain(part), r = RULES.find(([, re]) => re.test(p)); if (r) return r[0]; }
    return '';
  }

  /* ---------- what there is ---------- */
  // A sound: { id: kit id or full path, name, kind, where, find }. A folder: { path, name, sounds, tree, more, missing }.
  let kitSounds = [], folders = [], query = '', kind = '', picked = '', rows = [], heard = null, turn = 0;
  const openDirs = new Set(['kit']), lists = new Map();
  try { (JSON.parse(localStorage.getItem('ss-browser') || '[]')).forEach(d => openDirs.add(d)); } catch (e) { /* no storage here */ }
  const keep = () => { try { localStorage.setItem('ss-browser', JSON.stringify([...openDirs])); } catch (e) { /* no storage here */ } };

  function makeTree(root, files) {
    const top = { dirs: new Map(), sounds: [] }, all = [], base = root.split(/[\\/]/).pop();
    for (const f of files) {
      const parts = f.split('/'), file = parts.pop(); let at = top;
      for (const p of parts) { if (!at.dirs.has(p)) at.dirs.set(p, { dirs: new Map(), sounds: [] }); at = at.dirs.get(p); }
      const s = { id: root + '/' + f, name: file.replace(/\.[^.]+$/, ''), kind: kindOf(base + '/' + f), where: parts.join(' / ') || base, find: f.toLowerCase() };
      at.sounds.push(s); all.push(s);
    }
    return { tree: top, sounds: all };
  }
  async function load(lib) {
    if (!lib) return;
    kitSounds = lib.kit.map(k => ({ id: k.id, name: k.name, kind: k.group, where: 'Seeing Sounds kit', find: (k.name + ' ' + k.group).toLowerCase() }));
    folders = lib.folders.map(f => Object.assign({ path: f.path, name: f.name, missing: f.missing, sounds: [], tree: null }, lists.get(f.path)));
    paint();
    for (const f of folders) if (!f.tree && !f.missing) {
      const got = await engine.listSounds(f.path); if (!got || !got.files) continue;
      const made = Object.assign(makeTree(f.path, got.files), { more: got.more }); lists.set(f.path, made); Object.assign(f, made); paint();
    }
  }
  const everything = () => kitSounds.concat(...folders.map(f => f.sounds));
  const byId = id => everything().find(s => s.id === id);

  /* ---------- the panel ---------- */
  const find = el('input', { className: 'txt find', type: 'search', placeholder: 'Search sounds' }), kinds = el('div', { className: 'kinds' }), list = el('div', { className: 'sounds', tabIndex: 0 });
  const foot = el('div', { className: 'heard' }), title = el('b', { textContent: 'Click a sound to hear it' }), wave = el('canvas'), hint = el('span', { textContent: 'Enter, + or drag to use it' });
  const add = el('button', { className: 'opt', textContent: '+ Folder', title: 'Add a folder of your own sounds' }); add.onclick = () => engine.addSoundFolder();
  list.setAttribute('role', 'tree'); list.setAttribute('aria-label', 'Sounds'); find.setAttribute('aria-label', 'Search sounds'); wave.setAttribute('aria-hidden', 'true');
  foot.append(title, wave, hint); pane.append(el('header', {}, el('h2', { textContent: 'Sounds' }), add), find, kinds, list, foot);
  for (const k of ['', ...KINDS]) { const b = el('button', { textContent: k || 'All' }); b.dataset.k = k; b.onclick = () => { kind = k; list.scrollTop = 0; paint(); }; kinds.append(b); }
  find.oninput = () => { query = find.value.trim().toLowerCase(); list.scrollTop = 0; paint(); };
  find.onkeydown = e => { if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); list.focus(); move(1); } if (e.key === 'Escape') { find.value = ''; find.oninput(); find.blur(); } };

  function paint() {
    kinds.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === kind));
    const at = list.scrollTop; list.textContent = ''; rows = [];
    const row = (cls, depth, name, more) => { const r = el('div', { className: cls }, el('span', { textContent: name })); r.id = 'snd-' + rows.length; r.setAttribute('role', 'treeitem'); r.setAttribute('aria-level', depth + 1); r.style.setProperty('--d', depth); Object.assign(r, more); list.append(r); rows.push(r); return r; };
    const sound = (s, depth, where) => {
      const r = row('snd', depth, s.name, { sound: s, title: where ? s.name + ' (' + where + ')' : s.name }), plus = el('button', { className: 'put', textContent: '+', title: 'Add to a new channel', tabIndex: -1 });
      plus.setAttribute('aria-label', 'Add ' + s.name + ' to a new channel'); r.append(plus); if (s.id === picked) mark(r);
    };
    const dir = (id, depth, name, count, more) => { const open = openDirs.has(id), r = row('dir' + (depth ? '' : ' root'), depth, name, Object.assign({ dir: id }, more)); r.setAttribute('aria-expanded', open); r.append(el('small', { textContent: count })); if ('dir:' + id === picked) mark(r); return open; };

    if (kind || query) {                                             // a flat list of everything that fits
      const words = query.split(/\s+/).filter(Boolean), fits = everything().filter(s => (!kind || s.kind === kind) && words.every(w => s.find.includes(w)));
      fits.slice(0, MOST).forEach(s => sound(s, 0, s.where));
      if (fits.length > MOST) list.append(el('p', { className: 'empty', textContent: (fits.length - MOST) + ' more. Search to narrow it down.' }));
      if (!fits.length) list.append(el('p', { className: 'empty', textContent: query ? 'Nothing called "' + find.value.trim() + '"' + (kind ? ' in ' + kind : '') + '.' : 'No ' + kind + ' yet.' }));
    } else {
      if (dir('kit', 0, 'Seeing Sounds kit', kitSounds.length)) for (const k of KINDS) { const mine = kitSounds.filter(s => s.kind === k); if (mine.length && dir('kit/' + k, 1, k, mine.length)) mine.forEach(s => sound(s, 2)); }
      const walk = (t, id, depth) => {
        for (const [name, sub] of t.dirs) if (dir(id + '/' + name, depth, name, '')) walk(sub, id + '/' + name, depth + 1);
        t.sounds.slice(0, MOST).forEach(s => sound(s, depth)); if (t.sounds.length > MOST) list.append(el('p', { className: 'empty', textContent: (t.sounds.length - MOST) + ' more in this folder. Search to find them.' }));
      };
      for (const f of folders) if (dir(f.path, 0, f.name, f.missing ? 'missing' : f.tree ? f.sounds.length + (f.more ? '+' : '') : '...', { folder: f, title: f.path }) && f.tree) walk(f.tree, f.path, 1);
      if (!folders.length) list.append(el('p', { className: 'empty', textContent: 'Got your own kits? Press + Folder and pick the folder they\'re in.' }));
    }
    list.scrollTop = at;
  }
  function mark(r) { rows.forEach(x => { x.classList.toggle('on', x === r); x.setAttribute('aria-selected', x === r); }); list.setAttribute('aria-activedescendant', r.id); }

  /* ---------- hearing and using ---------- */
  function choose(r) { picked = r.sound ? r.sound.id : 'dir:' + r.dir; mark(r); }
  async function hear(s) {
    const mine = ++turn, r = await engine.previewSound(s.id); if (mine !== turn || !r) return;
    if (r.error) { title.textContent = s.name; hint.textContent = r.error; heard = null; } else { title.textContent = s.name; heard = r.peaks; hint.textContent = r.seconds.toFixed(2) + ' s' + (s.kind ? ', ' + s.kind : ''); }
    drawWave();
  }
  function drawWave() {
    const [g, w, h] = fit(wave); if (!heard) return; const n = heard.length / 2, grad = g.createLinearGradient(0, 0, w, 0); grad.addColorStop(0, C.hot); grad.addColorStop(1, C.sunset); g.fillStyle = grad;
    for (let i = 0; i < n; i++) { const a = heard[i * 2], b = heard[i * 2 + 1]; g.fillRect(i / n * w, h / 2 - b * h / 2, Math.max(1, w / n - .5), Math.max(1, (b - a) * h / 2)); }
  }
  // where: 'channel', 'sound:<channel id>' or 'at:<track id>:<beat>', as in Song.
  async function use(id, where = 'channel') {
    const s = byId(id); if (!s) return;
    const [what, to] = where.split(':');
    if (what === 'sound') { const r = engine.racks[to]; if (r && r.instrument) engine.removePlugin(+to, r.instrument.id); }   // the sound takes over from the plugin
    if (id[0] === '/' || /^[A-Za-z]:/.test(id)) await engine.addSound(id, where); else { const made = await engine.builtIn(id); if (!made) return; S.place(where, [made]); }
    if (what === 'at' || what === 'chop') return;
    if (App.panel !== 'roll' && App.panel !== 'rack') App.show('rack', true);
    App.say(what === 'sound' ? s.name + ' is on that channel now' : s.name + ' added. Draw its notes in the piano roll.');
  }
  function toggle(r, open) { if (open === undefined) open = !openDirs.has(r.dir); openDirs[open ? 'add' : 'delete'](r.dir); keep(); paint(); }
  function step(r) { choose(r); r.scrollIntoView({ block: 'nearest' }); if (r.sound) hear(r.sound); }
  function move(by) { const i = rows.findIndex(r => r.classList.contains('on')), r = rows[i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + by))]; if (r) step(r); }

  list.onkeydown = e => {
    const r = rows.find(x => x.classList.contains('on')); if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') move(e.key === 'ArrowDown' ? 1 : -1);
    else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && r) { const open = e.key === 'ArrowRight'; if (r.dir) toggle(r, open); else if (r.sound && open) hear(r.sound); }
    else if (e.key === 'Enter' && r) { if (r.dir) toggle(r); else use(r.sound.id); }
    else return;
    e.preventDefault(); e.stopPropagation();
  };

  /* ---------- the mouse: click to hear, drag to place ---------- */
  function target(x, y) {
    const t = document.elementFromPoint(x, y); if (!t || pane.contains(t)) return null;
    const chan = t.closest('.chan'); if (chan) { const c = S.track(+chan.dataset.id); return c && { box: chan, where: 'sound:' + c.id, text: 'use on ' + c.name }; }
    if (t === Playlist.canvas) { const b = t.getBoundingClientRect(), row = Playlist.rowAt(y - b.top), at = S.snap(Playlist.beatAt(x - b.left)); return { box: $('playlist'), where: 'at:' + (row && row.track && row.track.kind === 'audio' ? row.track.id : 0) + ':' + at, text: 'place as audio' }; }
    if (t.closest('#chop')) return { box: $('panel'), where: 'chop', text: 'chop it up' };
    if (t.closest('#roll,#rack')) return { box: $('panel'), where: 'channel', text: 'new channel' };
    return null;
  }
  list.onpointerdown = e => {
    const r = e.target.closest('[role=treeitem]'); if (!r || e.button) return;
    if (e.target.closest('.put')) { e.preventDefault(); use(r.sound.id); return; }
    choose(r); if (r.dir) return; hear(r.sound);
    const s = r.sound, x0 = e.clientX, y0 = e.clientY; let ghost = null, over = null;
    const light = t => { if (over && (!t || over.box !== t.box)) over.box.classList.remove('dropzone'); if (t) t.box.classList.add('dropzone'); over = t; };
    const moved = m => {
      if (!ghost) { if (Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return; ghost = el('div', { id: 'carry' }, s.name, el('small')); document.body.append(ghost); }
      ghost.style.left = m.clientX + 'px'; ghost.style.top = m.clientY + 'px'; light(target(m.clientX, m.clientY)); ghost.lastChild.textContent = over ? over.text : '';
    };
    const end = u => {
      removeEventListener('pointermove', moved); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); removeEventListener('keydown', esc, true);
      const to = over; light(null); if (ghost) ghost.remove(); if (ghost && to && u && u.type === 'pointerup') use(s.id, to.where);
    };
    const esc = k => { if (k.key === 'Escape') { k.stopPropagation(); end(null); } };
    addEventListener('pointermove', moved); addEventListener('pointerup', end); addEventListener('pointercancel', end); addEventListener('keydown', esc, true);
  };
  list.onclick = e => { const r = e.target.closest('.dir'); if (r) toggle(r); };
  list.ondblclick = e => { const r = e.target.closest('.snd'); if (r && !e.target.closest('.put')) use(r.sound.id); };
  list.oncontextmenu = e => {
    e.preventDefault(); const r = e.target.closest('[role=treeitem]'); if (!r) return; choose(r);
    if (r.folder) return menu([{ label: 'Look for new sounds', run: () => { lists.delete(r.folder.path); refresh(); } }, { label: 'Remove from the browser', run: () => engine.removeSoundFolder(r.folder.path) }], e.clientX, e.clientY);
    if (!r.sound) return; const t = S.track(S.doc.sel), inst = t && t.kind === 'inst';
    menu([{ label: 'Hear it', run: () => hear(r.sound) }, { label: 'Add to a new channel', key: 'Enter', run: () => use(r.sound.id) }, inst && { label: 'Use on ' + t.name, run: () => use(r.sound.id, 'sound:' + t.id) }, { label: 'Place in the playlist', run: () => use(r.sound.id, 'at:0:' + S.snap(S.position())) }], e.clientX, e.clientY);
  };

  async function refresh() { load(await engine.library()); }
  engine.on('library', lib => { const had = new Set(folders.map(f => f.path)); lib.folders.forEach(f => { if (!had.has(f.path)) openDirs.add(f.path); }); keep(); load(lib); });
  new ResizeObserver(drawWave).observe(wave.parentElement);
  refresh();
  window.SoundBrowser = { add: use, refresh, kindOf };
})();
