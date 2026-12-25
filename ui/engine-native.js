/* Seeing Sounds native engine adapter.
   Inside the desktop app, `engine` is the C++ engine: the same methods and events as
   engine.js, so app.js doesn't change. Sound, mixing, file decoding, the demo
   session and the loudness / true-peak / spectrogram measurements all run natively.
   In a plain browser (scripts/ss ui) this file does nothing and engine.js runs on
   Web Audio instead.                                                              */
(function () {
  'use strict';
  const J = window.__JUCE__;
  const natives = J && J.initialisationData && J.initialisationData.__juce__functions;
  if (!natives || natives.indexOf('enginePlay') < 0) return;

  /* ---------- calling C++ ---------- */
  const backend = J.backend, waiting = new Map();
  let nextCall = 1e6;   // well clear of JUCE's own promise ids
  backend.addEventListener('__juce__complete', p => { const done = waiting.get(p.promiseId); if (done) { waiting.delete(p.promiseId); done(p.result); } });
  const call = (name, ...params) => new Promise(resolve => {
    const id = nextCall++; waiting.set(id, resolve);
    backend.emitEvent('__juce__invoke', { name, params, resultId: id });
  });

  const bytes = s => { const b = atob(s || ''), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  const floats = s => new Float32Array(bytes(s).buffer);
  const base64Of = blob => new Promise((resolve, reject) => {
    const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = () => reject(r.error); r.readAsDataURL(blob);
  });

  /* ---------- state mirrored from the engine ---------- */
  const handlers = {}, emit = (n, d) => (handlers[n] || []).forEach(f => f(d));
  const log = (level, msg) => emit('log', { level, msg, at: new Date() });
  const sources = new Map();          // id -> { id, name, duration, channels, mip }
  let racks = {}, plugins = { list: [], scanned: false, scanning: false }, device = {};
  let rate = 48000, duration = 0, playing = false, recording = false, pos = 0, posAt = 0, lastSound = 0, loading = 0, rendering = false;

  function applyTransport(t) {
    if (!t) return;
    playing = !!t.playing; recording = !!t.recording; pos = +t.position || 0; posAt = performance.now();
    duration = +t.duration || 0; rate = +t.sampleRate || rate; loading = +t.loading || 0; rendering = !!t.rendering;
    if (playing) lastSound = posAt;
  }

  // Waveform overview: per channel, min/max every 128 samples (source.mip).
  function applySources(list, replace) {
    if (replace) sources.clear();
    for (const s of list || []) {
      sources.set(s.id, Object.assign({ mip: null }, s));
      call('enginePeaks', s.id, 128).then(p => {
        const have = sources.get(s.id); if (!p || !have) return;
        const all = floats(p.data), per = all.length / p.channels;
        have.mipRate = p.sampleRate / 128;
        have.mip = Array.from({ length: p.channels }, (_, c) => all.subarray(c * per, (c + 1) * per));
        emit('sources', sources);
      });
    }
    emit('sources', sources);
  }

  function decodeAnalysis(a) {
    if (!a) return null;
    return { M: floats(a.M), S: floats(a.S), I: a.I == null ? -Infinity : a.I, LRA: a.LRA, tp: a.tp == null ? -Infinity : a.tp,
      sg: { W: a.sg.W, H: a.sg.H, data: bytes(a.sg.data) }, ms: a.ms };
  }

  backend.addEventListener('engine', e => {
    const p = e.payload;
    switch (e.type) {
      case 'transport': applyTransport(p); emit('transport'); break;
      case 'log': emit('log', { level: p.level, msg: p.msg, at: new Date(p.at) }); break;
      case 'analysis': engine.lastAnalysis = decodeAnalysis(p); emit('analysis', engine.lastAnalysis); break;
      case 'device': device = p || {}; if (device.sampleRate) rate = device.sampleRate; emit('device', device); break;
      case 'sources': applySources(p, true); break;
      case 'racks': racks = p || {}; emit('racks', racks); break;
      case 'plugins': plugins = p; emit('plugins', plugins); break;
      case 'imported': applySources(p.sources); emit('imported', p); break;
      case 'take': applySources([p.source]); emit('take', p); break;
      case 'project': applySources(p.sources, true); emit('project', p); break;
      case 'recpeaks': emit('recpeaks', { track: p.track, start: p.start, seconds: p.seconds, data: floats(p.data) }); break;
      default: emit(e.type, p);       // stems, measuring, stale, scan, render, notes, saved
    }
  });

  /* ---------- live output for the meters, scope and spectrum ---------- */
  const SIZE = 8192, BINS = SIZE / 2, ring = [new Float32Array(SIZE), new Float32Array(SIZE)];
  const smooth = [new Float32Array(BINS), new Float32Array(BINS)], spectrum = [new Float32Array(BINS).fill(-Infinity), new Float32Array(BINS).fill(-Infinity)];
  const blackman = Float32Array.from({ length: SIZE }, (_, i) => .42 - .5 * Math.cos(2 * Math.PI * i / SIZE) + .08 * Math.cos(4 * Math.PI * i / SIZE));
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
  let since = 0, polling = false;

  function fft() {
    const n = SIZE;
    for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let len = 2; len <= n; len <<= 1) { const a = -2 * Math.PI / len, half = len >> 1;
      for (let k = 0; k < half; k++) { const c = Math.cos(a * k), s = Math.sin(a * k);
        for (let i = k; i < n; i += len) { const j = i + half, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c; re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y; } } }
  }

  // Same as a Web Audio AnalyserNode (fftSize 8192, Blackman window, smoothing 0.72),
  // so app.js's band levels read the same.
  function analyse(ch) {
    const x = ring[ch];
    for (let i = 0; i < SIZE; i++) { re[i] = x[i] * blackman[i]; im[i] = 0; }
    fft();
    const s = smooth[ch], out = spectrum[ch];
    for (let k = 0; k < BINS; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / SIZE;
      s[k] = .72 * s[k] + .28 * mag;
      out[k] = 20 * Math.log10(s[k]);
    }
  }

  function poll() {
    const now = performance.now();
    if (polling || (!playing && now - lastSound > 6000)) return;   // keep going while notes ring out
    polling = true;
    call('engineScope', since, SIZE).then(r => {
      polling = false;
      if (!r) return;
      since = r.total;
      const n = r.count; if (!n) return;
      const data = floats(r.data);
      for (let c = 0; c < 2; c++) {
        const fresh = data.subarray(c * n, (c + 1) * n), keep = SIZE - Math.min(n, SIZE);
        ring[c].copyWithin(0, SIZE - keep);
        ring[c].set(n > SIZE ? fresh.subarray(n - SIZE) : fresh, keep);
        analyse(c);
      }
    });
  }
  setInterval(poll, 30);

  /* ---------- the engine, as the page knows it ---------- */
  const engine = window.engine = {
    native: true, bins: BINS, call, lastAnalysis: null, log,
    on(n, f) { (handlers[n] = handlers[n] || []).push(f); },
    get playing() { return playing; },
    get recording() { return recording; },
    get sampleRate() { return rate; },
    get duration() { return duration; },
    get position() { return playing ? pos + (performance.now() - posAt) / 1000 : pos; },
    get loading() { return loading; },
    get rendering() { return rendering; },
    get sources() { return sources; },
    get racks() { return racks; },
    get plugins() { return plugins; },
    get device() { return device; },

    async play() {
      if (playing) return;
      playing = true; posAt = lastSound = performance.now(); emit('transport');
      applyTransport(await call('enginePlay')); emit('transport');
    },
    async pause() {
      if (!playing) return;
      pos = engine.position; playing = false; emit('transport');
      applyTransport(await call('enginePause')); emit('transport');
    },
    async stop() { playing = false; pos = 0; emit('transport'); applyTransport(await call('engineStop')); emit('transport'); },
    async seek(t) {
      pos = Math.max(0, t); posAt = performance.now(); emit('transport');
      applyTransport(await call('engineSeek', pos)); emit('transport');
    },
    tick() { /* the engine stops itself at the end of the song and says so */ },

    /* the song, and quick moves while a fader is held */
    setSong(song, heard) { return call('engineSetSong', song, !!heard); },
    setTrack(id, p) { call('engineSetTrack', id, p); },
    setMaster(d) { call('engineSetMaster', d); },
    measure() { call('engineMeasure'); },

    /* recording and live notes */
    record(beat, bars) { lastSound = performance.now(); return call('engineRecord', beat, bars); },
    openInputs() { return call('engineOpenInputs'); },
    setRecordOffset(ms) { call('engineRecordOffset', ms); },
    note(track, pitch, velocity) { lastSound = performance.now(); call('engineNote', track, pitch, velocity); },
    meters() { return call('engineMeters'); },

    /* sounds */
    import(purpose) { call('engineImport', purpose || 'tracks'); },
    async addFiles(files, purpose) {
      // Dropped files reach the page as bytes, so they're copied to the app's
      // "Imported" folder and loaded from there. The menus skip the copy.
      for (const f of files) {
        const id = await call('engineUploadBegin', f.name);
        if (!id) continue;
        let ok = true;
        for (let at = 0; at < f.size && ok; at += 3 << 20) ok = await call('engineUploadAppend', id, await base64Of(f.slice(at, at + (3 << 20))));
        if (ok) await call('engineUploadFinish', id, purpose || 'tracks');
      }
    },
    async builtIn(name) { const s = await call('engineBuiltIn', name); if (s && s.id && !sources.has(s.id)) applySources([s]); return s; },
    loadDemo() { call('engineLoadDemo'); },

    /* the sound browser: kit ids and full paths */
    library() { return call('soundLibrary'); },
    addSoundFolder() { call('soundFolderAdd'); },
    removeSoundFolder(path) { call('soundFolderRemove', path); },
    listSounds(path) { return call('soundList', path); },
    async previewSound(id) { if (id) lastSound = performance.now(); const r = await call('soundPreview', id); if (r && r.peaks) r.peaks = floats(r.peaks); return r; },
    addSound(path, purpose) { return call('engineAddFiles', [path], purpose); },

    /* plug-ins: track 0 is the master */
    async loadPlugins() { plugins = await call('listPlugins') || plugins; emit('plugins', plugins); },
    scanPlugins(all) { plugins.scanning = true; emit('plugins', plugins); call('pluginScan', !!all); },
    addPlugin(track, id) { call('pluginAdd', track, id); },
    removePlugin(track, slot) { call('pluginRemove', track, slot); },
    movePlugin(track, slot, index) { call('pluginMove', track, slot, index); },
    bypassPlugin(track, slot, on) { call('pluginBypass', track, slot, on); },
    openPlugin(track, slot) { call('pluginOpen', track, slot); },

    /* files */
    project(what, path) { return call('engineProject', what, path); },
    exportMix(path) { return call('engineExport', path); },
    audioSettings() { call('engineAudioSettings'); },

    readSpectrum(ch, out) { out.set(spectrum[ch].subarray(0, out.length)); },
    readSamples(ch, out) { const n = Math.min(out.length, SIZE); out.set(ring[ch].subarray(SIZE - n), out.length - n); },
    // The whole mix as an AudioBuffer, for Infinity's timeline (play along, export video).
    async renderMix(ctx) {
      const info = await call('engineMixBegin');
      if (!info || !info.frames) return null;
      const n = info.frames, out = ctx ? ctx.createBuffer(2, n, info.sampleRate) : new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: info.sampleRate });
      const L = out.getChannelData(0), R = out.getChannelData(1), CHUNK = 1 << 19;
      for (let at = 0; at < n; at += CHUNK) {
        const b = bytes(await call('engineMixChunk', at, CHUNK)), pcm = new Int16Array(b.buffer, 0, b.length >> 1);
        for (let i = 0, f = at; i + 1 < pcm.length; i += 2, f++) { L[f] = pcm[i] / 32768; R[f] = pcm[i + 1] / 32768; }
      }
      return out;
    },

    // What the engine already has. It outlives the page, so a live reload keeps the session.
    async begin() {
      const s = await call('engineState') || {};
      applyTransport(s.transport); racks = s.racks || {}; device = s.device || {};
      applySources(s.sources, true); emit('racks', racks); emit('device', device); emit('transport');
      engine.loadPlugins();
      return { song: s.song && s.song.tracks ? s.song : null, name: s.project || '' };
    },
  };
})();
