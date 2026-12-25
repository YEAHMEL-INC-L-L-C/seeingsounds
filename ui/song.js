/* The song: one plain object, plus everything that can be done to it.
   Every edit goes through Song.edit(), which makes it undoable and sends the result to
   the engine. Nothing here draws anything. The fields are listed in docs/SONG.md.    */
(function () {
  'use strict';
  const handlers = {}, emit = (n, d) => (handlers[n] || []).forEach(f => f(d));
  const COLORS = ['#ff2d95', '#ff9f43', '#9b5cff', '#00e5ff', '#ff6f91', '#c65cff', '#ffc27a', '#5ce1a5'];
  const clone = v => JSON.parse(JSON.stringify(v));
  const byId = (list, id) => list.find(x => x.id === id);
  const EPS = 1e-6;

  let doc = null, name = '', undos = [], redos = [], held = null, sendTimer = 0, sendHeard = false;
  // What's selected and which tool is in hand: never undone, never saved.
  const ui = { clips: new Set(), tool: 'select', snap: 'bar', copied: null };
  // These travel with the song but aren't edits, so undo leaves them alone.
  const VIEW = ['sel', 'mode', 'pattern', 'metro', 'loop'];

  const blank = () => ({ v: 1, next: 1, bpm: 120, bar: 4, master: 0, mode: 'song', pattern: 0, sel: 0, metro: false,
    loop: { on: false, a: 0, b: 16 }, tracks: [], clips: [], patterns: [], blocks: [] });
  const newId = () => doc.next++;

  /* ---------- edits, undo, and telling the engine ---------- */
  function send(heard) {
    sendHeard = sendHeard || heard;
    if (sendTimer) return;
    sendTimer = setTimeout(() => { sendTimer = 0; const h = sendHeard; sendHeard = false; engine.setSong(doc, h); }, 16);
  }
  const changed = heard => { send(heard); emit('change', doc); };

  function edit(label, fn, heard = true) {
    const was = JSON.stringify(doc);
    const result = fn(doc);
    if (JSON.stringify(doc) === was) return result;
    if (!held) { undos.push({ label, was }); if (undos.length > 200) undos.shift(); redos = []; }
    changed(heard);
    return result;
  }
  // A drag is one edit: hold() first, any number of edit()s, then drop().
  function hold(label) { held = { label, was: JSON.stringify(doc) }; }
  function drop() { if (!held) return; const h = held; held = null; if (JSON.stringify(doc) !== h.was) { undos.push(h); redos = []; emit('change', doc); } }
  // Things that aren't undoable: what's selected, Pattern/Song, the metronome, the loop.
  function set(fields) { Object.assign(doc, fields); changed(false); }

  function step(from, to) {
    if (held || !from.length) return null;
    const { label, was } = from.pop();
    to.push({ label, was: JSON.stringify(doc) });
    const keep = {}; VIEW.forEach(k => keep[k] = doc[k]);
    doc = Object.assign(JSON.parse(was), keep);
    tidy(); changed(true);
    return label;
  }
  // After anything that can remove a track or pattern, point at ones that exist.
  function tidy() {
    if (!byId(doc.tracks, doc.sel)) doc.sel = doc.tracks.length ? doc.tracks[0].id : 0;
    if (!byId(doc.patterns, doc.pattern)) doc.pattern = doc.patterns.length ? doc.patterns[0].id : 0;
    for (const id of [...ui.clips]) if (!item(id)) ui.clips.delete(id);
  }

  /* ---------- looking things up ---------- */
  const track = id => byId(doc.tracks, id);
  const pattern = id => doc && byId(doc.patterns, id === undefined ? doc.pattern : id);
  const item = id => byId(doc.clips, id) || byId(doc.blocks, id);
  const isBlock = c => c.pat !== undefined;
  const color = id => { const i = doc.tracks.findIndex(t => t.id === id); return COLORS[Math.max(0, i) % COLORS.length]; };
  const patternColor = id => COLORS[(Math.max(0, doc.patterns.findIndex(p => p.id === id)) + 2) % COLORS.length];
  const toBeats = s => s * doc.bpm / 60, toSeconds = b => b * 60 / doc.bpm;
  const lengthOf = c => isBlock(c) ? c.len : toBeats(c.len);          // in beats
  const patternBeats = p => p.bars * doc.bar;
  const end = () => Math.max(0, ...doc.clips.map(c => c.start + lengthOf(c)), ...doc.blocks.map(b => b.start + b.len));
  const position = () => toBeats(engine.position);
  const audioTracks = () => doc.tracks.filter(t => t.kind === 'audio');
  const channels = () => doc.tracks.filter(t => t.kind === 'inst');
  const lanes = () => Math.max(1, ...doc.blocks.map(b => b.lane + 2));   // always one spare

  const SNAPS = { bar: () => doc.bar, beat: () => 1, half: () => .5, step: () => .25, off: () => 0 };
  function snap(beats, free) { const g = free ? 0 : SNAPS[ui.snap](); return Math.max(0, g ? Math.round(beats / g) * g : beats); }
  const grid = () => SNAPS[ui.snap]();

  /* ---------- tracks and patterns ---------- */
  const unused = base => { let n = 1, name = base; while (doc.tracks.some(t => t.name === name)) name = base + ' ' + ++n; return name; };
  const makeTrack = (kind, name, more) => Object.assign({ id: newId(), kind, name: unused(name), sound: 0, db: 0, pan: 0, mute: false, solo: false, arm: false, mon: false, input: 0 }, more);

  function addTrack(kind, name, more) {
    return edit('add ' + name, d => { const t = makeTrack(kind, name, more); d.tracks.push(t); d.sel = t.id; return t; });
  }
  function removeTrack(id) {
    edit('delete track', d => {
      d.tracks = d.tracks.filter(t => t.id !== id); d.clips = d.clips.filter(c => c.track !== id);
      d.patterns.forEach(p => p.notes = p.notes.filter(n => n.tr !== id)); tidy();
    });
  }
  function moveTrack(id, by) {
    edit('move track', d => {
      const kind = track(id).kind, same = d.tracks.filter(t => t.kind === kind), i = same.findIndex(t => t.id === id), other = same[i + by];
      if (!other) return;
      const a = d.tracks.indexOf(track(id)), b = d.tracks.indexOf(other);
      [d.tracks[a], d.tracks[b]] = [d.tracks[b], d.tracks[a]];
    });
  }
  function addPattern(from) {
    return edit(from ? 'copy pattern' : 'new pattern', d => {
      const p = { id: newId(), name: from ? from.name + ' copy' : 'Pattern ' + (d.patterns.length + 1), bars: from ? from.bars : 4,
        notes: from ? from.notes.map(n => Object.assign({}, n, { id: newId() })) : [] };
      d.patterns.push(p); d.pattern = p.id; return p;
    });
  }
  function removePattern(id) {
    edit('delete pattern', d => {
      d.patterns = d.patterns.filter(p => p.id !== id); d.blocks = d.blocks.filter(b => b.pat !== id);
      if (!d.patterns.length) d.patterns.push({ id: newId(), name: 'Pattern 1', bars: 4, notes: [] });
      tidy();
    });
  }

  /* ---------- clips ---------- */
  const selected = () => [...ui.clips].map(item).filter(Boolean);
  function removeItems(ids) {
    const gone = new Set(ids); if (!gone.size) return;
    edit('delete', d => { d.clips = d.clips.filter(c => !gone.has(c.id)); d.blocks = d.blocks.filter(b => !gone.has(b.id)); gone.forEach(i => ui.clips.delete(i)); });
  }
  function addBlock(pat, start, lane) {
    return edit('add pattern', d => { const b = { id: newId(), pat, lane, start, len: patternBeats(pattern(pat)), off: 0 }; d.blocks.push(b); return b; });
  }
  // Cuts a clip in two at a point in the song. The halves play exactly like the whole.
  function slice(id, at) {
    const c = item(id); if (!c || at <= c.start + EPS || at >= c.start + lengthOf(c) - EPS) return null;
    return edit('slice', d => {
      const right = Object.assign(clone(c), { id: newId(), start: at }), left = at - c.start;
      if (isBlock(c)) { right.off = c.off + left; right.len = c.len - left; c.len = left; d.blocks.push(right); }
      else { const s = toSeconds(left); right.off = c.off + s; right.len = c.len - s; right.fi = 0; c.len = s; c.fo = 0; d.clips.push(right); }
      return right;
    });
  }
  function copyItems() {
    const list = selected(); if (!list.length) return false;
    const from = Math.min(...list.map(c => c.start));
    ui.copied = { list: list.map(clone), from, len: Math.max(...list.map(c => c.start + lengthOf(c))) - from };
    return true;
  }
  function pasteItems(at, label = 'paste') {
    if (!ui.copied) return;
    edit(label, d => {
      ui.clips.clear();
      for (const c of ui.copied.list) {
        if (isBlock(c) ? !pattern(c.pat) : !track(c.track)) continue;
        const n = Object.assign(clone(c), { id: newId(), start: at + c.start - ui.copied.from });
        (isBlock(n) ? d.blocks : d.clips).push(n); ui.clips.add(n.id);
      }
    });
  }
  function duplicateItems() {
    const keep = ui.copied; if (!copyItems()) return false;
    const g = grid() || EPS, len = Math.max(g, Math.ceil(ui.copied.len / g - 1e-3) * g);   // the copy lands on the grid
    pasteItems(ui.copied.from + len, 'duplicate'); ui.copied = keep || ui.copied; return true;
  }
  // A new take replaces what it covers, like tape. The old audio file stays, and undo brings it back.
  function punch(d, trackId, from, to) {
    for (const c of d.clips.filter(c => c.track === trackId)) {
      const a = c.start, b = c.start + lengthOf(c);
      if (b <= from + EPS || a >= to - EPS) continue;
      if (a < from - EPS && b > to + EPS) { const r = Object.assign(clone(c), { id: newId(), start: to, off: c.off + toSeconds(to - a), len: toSeconds(b - to), fi: 0 }); d.clips.push(r); c.len = toSeconds(from - a); c.fo = 0; }
      else if (a < from - EPS) { c.len = toSeconds(from - a); c.fo = 0; }
      else if (b > to + EPS) { c.off += toSeconds(to - a); c.len = toSeconds(b - to); c.start = to; c.fi = 0; }
      else d.clips = d.clips.filter(x => x !== c);
    }
  }

  const makeClip = (trackId, src, start, off, len) => ({ id: newId(), track: trackId, src: src.id, start, off, len, gain: 0, fi: 0, fo: 0 });

  /* ---------- new, opened and demo songs ---------- */
  function load(next, title) {
    clearTimeout(sendTimer); sendTimer = 0;
    doc = Object.assign(blank(), next); doc.loop = Object.assign({ on: false, a: 0, b: 16 }, doc.loop);
    undos = []; redos = []; held = null; ui.clips.clear(); name = title || ''; tidy();
    engine.setSong(doc, true); emit('load', doc); emit('change', doc);
  }
  // A new song: four drums ready to step in, a synth, and a vocal track.
  async function fresh(notes) {
    const d = doc = blank(), drums = [];
    for (const k of ['kick', 'clap', 'hat', 'snare']) drums.push(await engine.builtIn(k));
    ['Kick', 'Clap', 'Hat', 'Snare'].forEach((n, i) => d.tracks.push(makeTrack('inst', n, { sound: drums[i].id })));
    const keys = makeTrack('inst', 'Vice Keys'); d.tracks.push(keys, makeTrack('audio', 'Vocals'));
    const p = { id: newId(), name: 'Pattern 1', bars: 4, notes: [] };
    if (notes) { p.notes = notes.map(n => ({ id: newId(), tr: keys.id, p: n.p, t: n.t, d: n.d, v: n.v || .8 })); p.bars = Math.max(1, Math.ceil(Math.max(...notes.map(n => n.t + n.d)) / 4 - EPS)); }
    d.patterns.push(p); d.pattern = p.id; d.sel = d.tracks[0].id;
    load(d, '');
  }

  function imported({ purpose, sources }) {
    const [what, arg] = String(purpose).split(':');
    if (what === 'demo') {
      const d = doc = blank(); d.bpm = 90;
      sources.forEach(s => { const t = makeTrack('audio', s.name); d.tracks.push(t); d.clips.push(makeClip(t.id, s, 0, 0, s.duration)); });
      d.patterns.push({ id: newId(), name: 'Pattern 1', bars: 4, notes: [] });
      return load(d, '');
    }
    if (what === 'sound') return edit('load sample', () => { const t = track(+arg); if (t) { t.sound = sources[0].id; t.name = sources[0].name; if (t.chop) t.chop = Chopper.fresh(); } });
    if (what === 'chop') return edit('chop sample', d => sources.forEach(s => { const t = makeTrack('inst', s.name, { sound: s.id, chop: Chopper.fresh() }); d.tracks.push(t); d.sel = t.id; }));
    if (what === 'channel') return edit('add sample', d => sources.forEach(s => { const t = makeTrack('inst', s.name, { sound: s.id }); d.tracks.push(t); d.sel = t.id; }));
    if (what === 'at') {                                      // dropped on the playlist: at:track:beat
      const [, tr, beat] = purpose.split(':');
      return edit('add audio', d => sources.forEach((s, i) => { const t = (i === 0 && track(+tr)) || makeTrack('audio', s.name); if (!track(t.id)) d.tracks.push(t); d.clips.push(makeClip(t.id, s, +beat, 0, s.duration)); d.sel = t.id; }));
    }
    edit('add audio', d => sources.forEach(s => { const t = makeTrack('audio', s.name); d.tracks.push(t); d.clips.push(makeClip(t.id, s, 0, 0, s.duration)); d.sel = t.id; }));
  }

  // A finished recording.
  function take(t) {
    if (!track(t.track) || t.len <= 0) return;
    edit('record', d => { punch(d, t.track, t.start, t.start + toBeats(t.len)); const c = makeClip(t.track, t.source, t.start, t.off, t.len); d.clips.push(c); ui.clips.clear(); ui.clips.add(c.id); });
  }
  // Notes played on a keyboard: into the current pattern, or into a new one where you recorded.
  function played({ pattern: looped, start, notes }) {
    const tr = doc.sel; if (!track(tr) || track(tr).kind !== 'inst') return;
    edit('record notes', d => {
      if (looped) { notes.forEach(n => pattern().notes.push({ id: newId(), tr, p: n.p, t: n.t, d: n.d, v: n.v })); return; }
      const from = Math.floor(start / d.bar) * d.bar, last = Math.max(...notes.map(n => n.t + n.d));
      const p = { id: newId(), name: track(tr).name, bars: Math.max(1, Math.ceil((last - from) / d.bar)), notes: notes.map(n => ({ id: newId(), tr, p: n.p, t: n.t - from, d: n.d, v: n.v })) };
      d.patterns.push(p); d.pattern = p.id; d.blocks.push({ id: newId(), pat: p.id, lane: lanes() - 1, start: from, len: patternBeats(p), off: 0 });
    });
  }

  window.Song = {
    on(n, f) { (handlers[n] = handlers[n] || []).push(f); }, ui, COLORS,
    get doc() { return doc; }, get name() { return name; },
    edit, hold, drop, set, newId, undo: () => step(undos, redos), redo: () => step(redos, undos),
    get canUndo() { return undos.length ? undos[undos.length - 1].label : null; }, get canRedo() { return redos.length ? redos[redos.length - 1].label : null; },
    track, pattern, item, isBlock, color, patternColor, toBeats, toSeconds, lengthOf, patternBeats, end, position, audioTracks, channels, lanes, snap, grid,
    addTrack, removeTrack, moveTrack, addPattern, removePattern, selected, removeItems, addBlock, slice, copyItems, pasteItems, duplicateItems,
    fresh, load, place: (purpose, sources) => imported({ purpose, sources }),
    async begin() {
      engine.on('imported', imported); engine.on('take', take); engine.on('notes', played);
      engine.on('project', p => p.song ? load(p.song, p.name) : fresh());
      engine.on('saved', n => { name = n; emit('change', doc); });
      const had = await engine.begin();
      if (had.song) return load(had.song, had.name);
      doc = blank();                                          // "project" can arrive before this call answers
      if (await engine.project('restore')) return;
      // Notes from the first version of the piano roll become Pattern 1.
      let old = null; try { old = JSON.parse(localStorage.getItem('ss-studio-v1') || 'null'); } catch (e) { /* no storage here */ }
      await fresh(old && old.notes && old.notes.length ? old.notes : null);
      if (old && old.notes && old.notes.length && old.bpm) edit('tempo', d => { d.bpm = old.bpm; });
    },
  };
})();
