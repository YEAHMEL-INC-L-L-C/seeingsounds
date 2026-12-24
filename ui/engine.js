/* Seeing Sounds engine adapter, Web Audio version.
   The interface only ever talks to `engine`. In the desktop app, engine-native.js
   provides it from the C++ engine, with the same methods and events, and this file
   steps aside. In a plain browser (scripts/ss ui) this Web Audio version runs, so
   the design can still be used and edited live.                                 */
(function () {
  'use strict';
  if (window.engine) return;   // inside the desktop app, engine-native.js already set up the C++ engine

  /* Runs in a worker: loudness (ITU-R BS.1770-4 / EBU R128), true peak, spectrogram. */
  function analysisWorker() {
    const db = p => p > 0 ? -0.691 + 10 * Math.log10(p) : -Infinity;

    function kWeight(x, fs) {
      let K = Math.tan(Math.PI * 1681.974450955533 / fs), Q = 0.7071752369554196;
      const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
      let a0 = 1 + K / Q + K * K;
      const b0 = (Vh + Vb * K / Q + K * K) / a0, b1 = 2 * (K * K - Vh) / a0, b2 = (Vh - Vb * K / Q + K * K) / a0;
      const a1 = 2 * (K * K - 1) / a0, a2 = (1 - K / Q + K * K) / a0;
      K = Math.tan(Math.PI * 38.13547087602444 / fs); Q = 0.5003270373238773; a0 = 1 + K / Q + K * K;
      const c1 = 2 * (K * K - 1) / a0, c2 = (1 - K / Q + K * K) / a0;
      const y = new Float64Array(x.length);
      let s1 = 0, s2 = 0, t1 = 0, t2 = 0;
      for (let i = 0; i < x.length; i++) {
        const v = x[i], u = b0 * v + s1;
        s1 = b1 * v - a1 * u + s2; s2 = b2 * v - a2 * u;
        const w = u + t1;
        t1 = -2 * u - c1 * w + t2; t2 = u - c2 * w;
        y[i] = w;
      }
      return y;
    }

    function loudness(ch, fs) {
      const hop = Math.round(fs / 10), n = Math.floor(ch[0].length / hop), e = new Float64Array(n);
      for (const c of ch) {
        const k = kWeight(c, fs);
        for (let h = 0; h < n; h++) { let s = 0; for (let i = h * hop, z = i + hop; i < z; i++) s += k[i] * k[i]; e[h] += s / hop; }
      }
      const slide = w => { const o = new Float32Array(n).fill(-Infinity); let s = 0;
        for (let i = 0; i < n; i++) { s += e[i]; if (i >= w) s -= e[i - w]; if (i >= w - 1) o[i] = db(Math.max(0, s / w)); } return o; };
      const M = slide(4), S = slide(30);
      const pow = l => Math.pow(10, (l + 0.691) / 10), mean = a => a.reduce((s, v) => s + pow(v), 0) / a.length;
      let g = Array.from(M).filter(v => v > -70), I = -Infinity;
      if (g.length) { const r = db(mean(g)) - 10; g = g.filter(v => v > r); I = db(mean(g)); }
      let LRA = null, t = Array.from(S).filter(v => v > -70);
      if (t.length > 1) { const r = db(mean(t)) - 20; t = t.filter(v => v > r).sort((a, b) => a - b);
        LRA = t[Math.round((t.length - 1) * .95)] - t[Math.round((t.length - 1) * .1)]; }
      return { M, S, I, LRA };
    }

    function truePeak(ch) { // 4x oversampling, 24-tap windowed sinc per phase
      const T = 24, ph = [1, 2, 3].map(p => { const h = new Float64Array(T); let sum = 0;
        for (let k = 0; k < T; k++) { const d = k - (T / 2 - 1) - p / 4, w = 0.5 + 0.5 * Math.cos(Math.PI * d / (T / 2 + .5)); h[k] = Math.sin(Math.PI * d) / (Math.PI * d) * w; sum += h[k]; }
        return h.map(v => v / sum); });
      let m = 0;
      for (const x of ch) {
        for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > m) m = a; }
        const z = new Float32Array(x.length + T * 2); z.set(x, T);
        for (const h of ph) for (let i = 0; i < x.length + T; i++) { let s = 0; for (let k = 0; k < T; k++) s += h[k] * z[i + k]; if (s < 0) s = -s; if (s > m) m = s; }
      }
      return 20 * Math.log10(m || 1e-12);
    }

    function fft(re, im) {
      const n = re.length;
      for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
      for (let len = 2; len <= n; len <<= 1) { const a = -2 * Math.PI / len, half = len >> 1;
        for (let k = 0; k < half; k++) { const c = Math.cos(a * k), s = Math.sin(a * k);
          for (let i = k; i < n; i += len) { const j = i + half, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c; re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y; } } }
    }

    function spectrogram(ch, fs) {
      const N = 4096, W = 1200, H = 160, out = new Uint8Array(W * H), len = ch[0].length;
      const win = Float64Array.from({ length: N }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / N));
      const edge = r => 20 * Math.pow(1000, r / H) * N / fs;
      for (let c = 0; c < W; c++) {
        const re = new Float64Array(N), im = new Float64Array(N), st = Math.round((c + .5) / W * len - N / 2);
        for (let i = 0; i < N; i++) { const p = st + i; if (p >= 0 && p < len) re[i] = (ch[0][p] + ch[1][p]) * .5 * win[i]; }
        fft(re, im);
        for (let r = 0; r < H; r++) {
          const a = edge(r), b = edge(r + 1); let m = 0;
          for (let k = Math.max(1, Math.floor(a)); k <= Math.max(Math.floor(b), Math.floor(a)) && k < N / 2; k++) m = Math.max(m, re[k] * re[k] + im[k] * im[k]);
          const d = 10 * Math.log10(m * 16 / (N * N) + 1e-20); // full-scale sine = 0 dB
          out[(H - 1 - r) * W + c] = Math.max(0, Math.min(255, (d + 96) / 90 * 255));
        }
      }
      return { W, H, data: out };
    }

    self.onmessage = ev => {
      const { id, ch, fs } = ev.data, t0 = performance.now();
      try {
        const l = loudness(ch, fs), tp = truePeak(ch), sg = spectrogram(ch, fs);
        self.postMessage({ id, ...l, tp, sg, ms: performance.now() - t0 });
      } catch (err) { self.postMessage({ id, error: String(err) }); }
    };
  }

  const handlers = {}, emit = (n, d) => (handlers[n] || []).forEach(f => f(d));
  const log = (level, msg) => emit('log', { level, msg, at: new Date() });
  const gainOf = d => d <= -48 ? 0 : Math.pow(10, d / 20);
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;

  const ctx = new Ctx({ latencyHint: 'interactive' }), master = ctx.createGain(), split = ctx.createChannelSplitter(2);
  const an = [0, 1].map(i => { const a = ctx.createAnalyser(); a.fftSize = 8192; a.smoothingTimeConstant = .72; split.connect(a, i); return a; });
  master.channelCount = 2; master.channelCountMode = 'explicit';
  master.connect(split); master.connect(ctx.destination);

  /* ---------- sounds ---------- */
  const sources = new Map(), buffers = new Map(); let nextSource = 1;
  function addSource(name, buffer, builtIn) {
    const mip = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, c) => { const x = buffer.getChannelData(c), n = Math.ceil(x.length / 128), o = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) { let a = 1, b = -1; for (let k = i * 128, z = Math.min(x.length, k + 128); k < z; k++) { if (x[k] < a) a = x[k]; if (x[k] > b) b = x[k]; } o[i * 2] = a; o[i * 2 + 1] = b; } return o; });
    const s = { id: nextSource++, name, file: '', builtIn: builtIn || '', channels: buffer.numberOfChannels, duration: buffer.duration, mip, mipRate: buffer.sampleRate / 128 };
    sources.set(s.id, s); buffers.set(s.id, buffer); emit('sources', sources); return s;
  }
  // The same four drums as engine/Instruments.cpp.
  function drum(name) {
    const fs = ctx.sampleRate, n = Math.floor((name === 'kick' ? .45 : name === 'hat' ? .09 : .28) * fs), b = ctx.createBuffer(1, n, fs), o = b.getChannelData(0), TAU = Math.PI * 2; let last = 0, smooth = 0, seed = name.length * 7919 + name.charCodeAt(0);
    for (let i = 0; i < n; i++) { const t = i / fs; seed = seed * 16807 % 2147483647; const white = seed / 1073741823.5 - 1, bright = white - last; last = white; let v;
      if (name === 'kick') v = .9 * Math.sin(TAU * (48 * t + 9 * (1 - Math.exp(-t * 28)))) * Math.exp(-t * 9) * Math.min(1, t * 2000);
      else if (name === 'hat') v = .28 * bright * Math.exp(-t * 70);
      else if (name === 'clap') { let burst = 0; for (let k = 0; k < 4; k++) if (t >= k * .011) burst = Math.exp(-(t - k * .011) * (k < 3 ? 220 : 24)); smooth += .35 * (bright - smooth); v = .7 * smooth * burst; }
      else v = (.42 * white + .4 * Math.sin(TAU * 190 * t)) * Math.exp(-t * 19);
      o[i] = v * Math.min(1, (n - i) / (.005 * fs)); }
    return b;
  }
  // "Vice Keys": two oscillators through a resonant low-pass.
  function vice(c, out, p, when, dur, vel) {
    const f = 440 * Math.pow(2, (p - 69) / 12), o1 = c.createOscillator(), o2 = c.createOscillator(), lp = c.createBiquadFilter(), g = c.createGain();
    o1.type = 'sawtooth'; o1.frequency.value = f; o2.type = 'square'; o2.frequency.value = f / 2; o2.detune.value = 7;
    lp.type = 'lowpass'; lp.Q.value = 3; lp.frequency.setValueAtTime(Math.min(12000, 900 + f * 4), when); lp.frequency.setTargetAtTime(Math.min(12000, 600 + f * 1.5), when, .25);
    g.gain.setValueAtTime(0, when); g.gain.linearRampToValueAtTime(.16 * vel, when + .008); g.gain.setTargetAtTime(.1 * vel, when + .01, .2);
    o1.connect(lp); o2.connect(lp); lp.connect(g); g.connect(out); o1.start(when); o2.start(when);
    const stop = at => { g.gain.setTargetAtTime(0, at, .07); o1.stop(at + .6); o2.stop(at + .6); }; if (dur != null) stop(when + dur); return { stop, kill() { g.disconnect(); } };
  }
  function playNote(c, out, t, p, when, dur, vel) {
    const b = t.sound && buffers.get(t.sound); if (!b) return vice(c, out, p, when, dur, vel);
    const s = c.createBufferSource(), g = c.createGain(); s.buffer = b; s.playbackRate.value = Math.pow(2, (p - 60) / 12); g.gain.value = vel / .8; s.connect(g); g.connect(out); s.start(when); return { stop() {}, kill() { g.disconnect(); } };
  }

  /* ---------- the song ---------- */
  let song = null, nodes = new Map(), playing = false, recording = null, offset = 0, voices = [], notes = { song: [], pattern: [] }, spans = [], timer = 0, jobId = 0, countFrom = 0;
  const perBeat = () => 60 / (song ? song.bpm : 120), patternOf = id => song.patterns.find(p => p.id === id), patLen = () => patternOf(song.pattern).bars * song.bar * perBeat();
  const inPattern = () => !!song && song.mode === 'pattern' && !!patternOf(song.pattern);
  function compile() {
    const b = perBeat(), gather = (p, at, from, len) => { const out = [], L = p.bars * song.bar; for (let lap = Math.floor(from / L); lap * L < from + len; lap++) for (const n of p.notes) { const on = n.t + lap * L; if (n.t >= L || on < from - 1e-9 || on >= from + len - 1e-9) continue; out.push({ tr: n.tr, p: n.p, v: n.v, at: (at + on - from) * b, d: (Math.min(on + n.d, from + len) - on) * b }); } return out; };
    notes.song = song.blocks.filter(k => !k.mute && patternOf(k.pat)).flatMap(k => gather(patternOf(k.pat), k.start, k.off, k.len)).sort((x, y) => x.at - y.at);
    notes.pattern = inPattern() ? gather(patternOf(song.pattern), 0, 0, patternOf(song.pattern).bars * song.bar).sort((x, y) => x.at - y.at) : [];
    spans = song.clips.filter(c => !c.mute && buffers.has(c.src)).map(c => ({ tr: c.track, src: c.src, at: c.start * b, off: c.off, len: Math.min(c.len, buffers.get(c.src).duration - c.off), gain: c.gain || 0, fi: c.fi || 0, fo: c.fo || 0 }));
  }
  const duration = () => song ? Math.max(0, ...spans.map(c => c.at + c.len), ...(notes.song.length ? song.blocks.map(k => (k.start + k.len) * perBeat()) : [])) : 0;
  const audible = t => !t.mute && (!song.tracks.some(x => x.solo) || t.solo);
  function strip(c, out, t) { const g = c.createGain(), p = c.createStereoPanner ? c.createStereoPanner() : c.createGain(); g.connect(p); p.connect(out); g.gain.value = audible(t) ? gainOf(t.db) : 0; if (p.pan) p.pan.value = t.pan; return { in: g, pan: p.pan, node: p }; }
  function playClip(c, out, k, when, into, len) {
    const s = c.createBufferSource(), g = c.createGain(), v = Math.pow(10, k.gain / 20); s.buffer = buffers.get(k.src); s.connect(g); g.connect(out); g.gain.setValueAtTime(v * (k.fi ? Math.min(1, into / k.fi) : 1), when);
    if (k.fi > into) g.gain.linearRampToValueAtTime(v, when + k.fi - into); if (k.fo && into + len > k.len - k.fo) { g.gain.setValueAtTime(v, when + Math.max(0, k.len - k.fo - into)); g.gain.linearRampToValueAtTime(0, when + k.len - into); }
    s.start(when, k.off + into, len); return { stop() {}, kill() { g.disconnect(); try { s.stop(); } catch (e) { /* already done */ } } };
  }

  /* ---------- playing: each lap of a loop is scheduled a moment before it's due ---------- */
  let lap = null, ticker = 0, clicked = 0;            // lap: { t0: audio time, from, to: song time }
  const loopOf = () => inPattern() ? [0, patLen()] : song.loop.on && !recording && song.loop.b > song.loop.a ? [song.loop.a * perBeat(), song.loop.b * perBeat()] : null;
  function position() { if (!playing || !lap) return offset; let t = ctx.currentTime; const l = laps.find(x => t < x.t0 + x.to - x.from) || lap; return Math.max(l.count ? -1e9 : 0, l.from + t - l.t0); }
  let laps = [];
  function startLap(t0, from) {
    const loop = loopOf(), to = loop && from < loop[1] ? loop[1] : recording ? 1e9 : duration(); lap = { t0, from, to, note: 0 }; laps = laps.filter(l => ctx.currentTime < l.t0 + l.to - l.from); laps.push(lap);
    if (!inPattern()) for (const k of spans) { const a = Math.max(from, k.at), z = Math.min(to, k.at + k.len), n = nodes.get(k.tr); if (z > a && n) voices.push(playClip(ctx, n.in, k, t0 + a - from, a - k.at, z - a)); }
    const list = inPattern() ? notes.pattern : notes.song; while (lap.note < list.length && list[lap.note].at < from - 1e-6) lap.note++;
  }
  function tick() {
    if (!playing) return; const ahead = ctx.currentTime + .14, list = inPattern() ? notes.pattern : notes.song;
    for (;;) {
      for (; lap.note < list.length && list[lap.note].at < lap.to && lap.t0 + list[lap.note].at - lap.from < ahead; lap.note++) { const n = list[lap.note], t = song.tracks.find(x => x.id === n.tr), out = nodes.get(n.tr); if (t && out && n.at >= countFrom - 1e-6) voices.push(playNote(ctx, out.in, t, n.p, Math.max(ctx.currentTime, lap.t0 + n.at - lap.from), n.d, n.v)); }
      const ends = lap.t0 + lap.to - lap.from, loop = loopOf(); if (!loop || ends > ahead) break; startLap(ends, loop[0]);
    }
    if (song.metro || position() < countFrom) { const b = perBeat(); for (let i = Math.ceil((position() - .01) / b); (i * b - position()) < .14; i++) { const when = ctx.currentTime + i * b - position(); if (when <= clicked + .05) continue; clicked = when; const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = ((i % song.bar) + song.bar) % song.bar ? 1175 : 1760; g.gain.setValueAtTime(.3, when); g.gain.exponentialRampToValueAtTime(.001, when + .04); o.connect(g); g.connect(ctx.destination); o.start(when); o.stop(when + .05); } }
    if (voices.length > 600) voices = voices.slice(-400);
  }
  function halt() { clearInterval(ticker); voices.forEach(v => v.kill()); voices = []; laps = []; lap = null; }
  function run(from) { halt(); playing = true; clicked = 0; startLap(ctx.currentTime + .04, from); tick(); ticker = setInterval(tick, 40); }

  const worker = new Worker(URL.createObjectURL(new Blob(['(' + analysisWorker + ')()'], { type: 'text/javascript' })));
  worker.onmessage = e => {
    if (e.data.id !== jobId) return;
    if (e.data.error) return log('error', 'Measurement failed: ' + e.data.error);
    log('info', 'Measured the mix in ' + Math.round(e.data.ms) + ' ms'); engine.lastAnalysis = e.data; emit('analysis', e.data);
  };
  worker.onerror = e => log('error', 'Measurement worker: ' + e.message);
  async function renderMix() {
    const len = duration(); if (!len) return null;
    const off = new Offline(2, Math.ceil((len + (notes.song.length ? .8 : 0)) * ctx.sampleRate), ctx.sampleRate), g = off.createGain(); g.gain.value = gainOf(song.master); g.channelCount = 2; g.channelCountMode = 'explicit'; g.connect(off.destination);
    const outs = new Map(song.tracks.map(t => [t.id, strip(off, g, t)])); spans.forEach(k => { const o = outs.get(k.tr); if (o) playClip(off, o.in, k, k.at, 0, k.len); });
    notes.song.forEach(n => { const t = song.tracks.find(x => x.id === n.tr); if (t) playNote(off, outs.get(n.tr).in, t, n.p, n.at, n.d, n.v); }); return off.startRendering();
  }
  async function measure() {
    const id = ++jobId; if (!duration()) { engine.lastAnalysis = null; return emit('analysis', null); }
    emit('measuring'); const b = await renderMix(); if (id !== jobId) return; const ch = [0, 1].map(i => new Float32Array(b.getChannelData(i))); worker.postMessage({ id, ch, fs: b.sampleRate }, ch.map(c => c.buffer));
  }
  const measureSoon = () => { clearTimeout(timer); timer = setTimeout(() => measure().catch(e => log('error', 'Could not render the mix: ' + e)), 600); };

  /* ---------- the microphone ---------- */
  let mic = null, micNode = null, held = new Map(), inPeak = 0;
  async function openMic() {
    if (mic) return ''; if (!navigator.mediaDevices) return 'This page can\'t reach the microphone here. Open it at localhost or in the desktop app.';
    try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); } catch (e) { return 'The browser blocked the microphone. Allow it for this page and try again.'; }
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob(['registerProcessor("ss-mic",class extends AudioWorkletProcessor{process(i){if(i[0][0])this.port.postMessage({t:currentTime,d:i[0][0].slice()});return true}})'], { type: 'text/javascript' })));
    micNode = new AudioWorkletNode(ctx, 'ss-mic', { numberOfOutputs: 1 }); ctx.createMediaStreamSource(mic).connect(micNode); const quiet = ctx.createGain(); quiet.gain.value = 0; micNode.connect(quiet); quiet.connect(ctx.destination);
    micNode.port.onmessage = ({ data }) => {
      let p = 0; for (const v of data.d) p = Math.max(p, Math.abs(v)); inPeak = Math.max(inPeak, p); if (!recording || !recording.voice || data.t < recording.t0) return; recording.parts.push(data.d); recording.n += data.d.length; recording.peaks.push(p);
      if (recording.peaks.length >= 16) { recording.voice.forEach(t => emit('recpeaks', { track: t.id, start: recording.beat, seconds: 128 / ctx.sampleRate, data: Float32Array.from(recording.peaks) })); recording.peaks = []; }
    };
    return '';
  }
  function finishTake() {
    const r = recording; recording = null; if (!r) return;
    if (r.voice.length && r.n > ctx.sampleRate * .05) {
      const b = ctx.createBuffer(1, r.n, ctx.sampleRate), o = b.getChannelData(0); let at = 0; r.parts.forEach(p => { o.set(p, at); at += p.length; });
      const late = Math.min(b.duration / 2, (ctx.baseLatency || 0) + (ctx.outputLatency || 0) + .01 + recordOffset / 1000); r.voice.forEach(t => { const s = addSource(t.name + ' take', b); emit('take', { track: t.id, source: s, start: r.beat, off: Math.max(0, late), len: b.duration - Math.max(0, late) }); });
    }
    if (r.notes.length) emit('notes', { pattern: inPattern(), start: r.beat, notes: r.notes });
  }
  let recordOffset = 0;

  let previewing = null, previewId = 0;
  const picked = new Map();                 // folders chosen for the sound browser: "/name" -> Map(path inside -> File)
  const fileAt = path => { for (const [root, files] of picked) if (path.startsWith(root + '/') && files.has(path.slice(root.length + 1))) return files.get(path.slice(root.length + 1)); throw new Error('That sound is gone.'); };

  const engine = window.engine = {
    native: false, bins: an[0].frequencyBinCount, lastAnalysis: null, log, loading: 0, rendering: false, racks: {}, plugins: { list: [], scanned: true, scanning: false }, device: {},
    on(n, f) { (handlers[n] = handlers[n] || []).push(f); },
    get playing() { return playing; }, get recording() { return !!recording; }, get sampleRate() { return ctx.sampleRate; }, get duration() { return duration(); }, get position() { return position(); }, get sources() { return sources; },
    async play() { if (playing || !song) return; await ctx.resume(); countFrom = 0; const end = inPattern() ? patLen() : duration(); if (offset >= end - .01) offset = 0; if (!inPattern() && !end) return; run(offset); emit('transport'); },
    async pause() { if (!playing) return; offset = Math.max(0, countFrom, position()); if (!recording) offset = Math.max(0, position()); playing = false; halt(); finishTake(); countFrom = 0; emit('transport'); },
    async stop() { await engine.pause(); offset = 0; emit('transport'); },
    async seek(t) { if (recording) return; offset = Math.max(0, Math.min(inPattern() ? patLen() - .001 : Math.max(duration(), 0), t)); if (playing) run(offset); emit('transport'); },
    tick() { if (playing && !recording && !loopOf() && position() >= duration()) { playing = false; halt(); offset = 0; emit('transport'); } },
    setSong(s, heard) {
      const was = song && [song.mode, song.pattern, song.bpm].join(), flipped = song && song.mode !== s.mode; song = s; compile();
      const keep = new Set(s.tracks.map(t => t.id)); nodes.forEach((n, id) => { if (!keep.has(id)) { n.node.disconnect(); nodes.delete(id); } });
      s.tracks.forEach(t => { if (!nodes.has(t.id)) nodes.set(t.id, strip(ctx, master, t)); engine.setTrack(t.id, t); }); engine.setMaster(s.master); if (flipped) offset = 0;
      if (playing && !recording && (heard || was !== [s.mode, s.pattern, s.bpm].join())) { const loop = loopOf(); run(flipped ? 0 : Math.min(position(), loop ? loop[1] - .001 : Infinity)); }
      if (heard) measureSoon(); emit('transport'); return Promise.resolve(true);
    },
    setTrack(id, p) { const n = nodes.get(id), t = song && song.tracks.find(x => x.id === id); if (!n || !t) return; const q = Object.assign({}, t, p); n.in.gain.setTargetAtTime(audible(q) ? gainOf(q.db) : 0, ctx.currentTime, .01); if (n.pan) n.pan.setTargetAtTime(q.pan, ctx.currentTime, .01); },
    setMaster(d) { master.gain.setTargetAtTime(gainOf(d), ctx.currentTime, .01); },
    measure() { measure(); },
    async record(beat, bars) {
      await ctx.resume(); const voice = song.tracks.filter(t => t.kind === 'audio' && t.arm); if (voice.length) { const e = await openMic(); if (e) return e; }
      const at = beat * perBeat(), count = bars * song.bar * perBeat(); recording = { beat, voice, parts: [], peaks: [], n: 0, notes: [], t0: Infinity }; countFrom = at; halt(); playing = true; clicked = 0;
      const t0 = ctx.currentTime + .05; startLap(t0 + count, at); lap.from = at - count; lap.t0 = t0; recording.t0 = t0 + count; tick(); ticker = setInterval(tick, 40); emit('transport'); return '';
    },
    openInputs: openMic, setRecordOffset(ms) { recordOffset = ms; },
    note(track, p, v) {
      ctx.resume(); const key = track + ':' + p, t = song && song.tracks.find(x => x.id === track), n = nodes.get(track), old = held.get(key); if (old) { old.stop(ctx.currentTime); held.delete(key); if (recording && old.on) recording.notes.push({ p, v: old.v, t: old.on, d: Math.max(.05, position() / perBeat() - old.on) }); }
      if (v > 0 && t && n) { const s = playNote(ctx, n.in, t, p, ctx.currentTime, null, v); s.on = recording && position() >= countFrom ? position() / perBeat() : 0; s.v = v; held.set(key, s); }
    },
    async meters() {
      const read = i => { const x = new Float32Array(2048); an[i].getFloatTimeDomainData(x); let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return p; }, now = playing || held.size, out = [{ id: 0, left: read(0), right: read(1), input: 0 }];
      for (const t of song ? song.tracks : []) { const n = nodes.get(t.id); if (!n) continue; if (!n.meter) { n.meter = ctx.createAnalyser(); n.meter.fftSize = 1024; n.node.connect(n.meter); } const x = new Float32Array(1024); n.meter.getFloatTimeDomainData(x); let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); out.push({ id: t.id, left: p, right: p, input: t.arm ? inPeak : 0 }); }
      inPeak = 0; return { tracks: out, load: 0, now };
    },
    import() { document.getElementById('file').click(); },
    async addFiles(files, purpose) {
      const added = []; for (const f of files) { try { added.push(addSource(f.name.replace(/\.[^.]+$/, ''), await ctx.decodeAudioData(await f.arrayBuffer()))); log('info', 'Added ' + f.name); } catch (e) { log('error', 'Could not read ' + f.name + '. Try WAV, FLAC, MP3 or M4A.'); } }
      if (added.length) emit('imported', { purpose: purpose || 'tracks', sources: added });
    },
    async builtIn(name) { for (const s of sources.values()) if (s.builtIn === name) return s; return addSource(name[0].toUpperCase() + name.slice(1), drum(name), name); },
    /* the sound browser. A page can't read your folders, so you pick one each time. */
    async library() { return { kit: [['kick', 'Kick', 'Kicks'], ['snare', 'Snare', 'Snares'], ['clap', 'Clap', 'Claps'], ['hat', 'Hat', 'Hats']].map(([id, name, group]) => ({ id, name, group })), folders: [...picked.keys()].map(path => ({ path, name: path.slice(1) })) }; },
    addSoundFolder() {
      const i = Object.assign(document.createElement('input'), { type: 'file', webkitdirectory: true, multiple: true });
      i.onchange = async () => { const files = [...i.files].filter(f => /\.(wav|wave|aiff?|flac|ogg|mp3|m4a)$/i.test(f.name)); if (!files.length) return log('error', 'No sounds in that folder.'); picked.set('/' + files[0].webkitRelativePath.split('/')[0], new Map(files.map(f => [f.webkitRelativePath.split('/').slice(1).join('/'), f]))); emit('library', await engine.library()); };
      i.click();
    },
    async removeSoundFolder(path) { picked.delete(path); emit('library', await engine.library()); },
    async listSounds(path) { return { path, files: [...(picked.get(path) || new Map()).keys()].sort(), more: false }; },
    async previewSound(id) {
      const mine = ++previewId; if (previewing) { previewing.stop(); previewing = null; } if (!id) return { seconds: 0 };
      let b; try { b = id[0] === '/' ? await ctx.decodeAudioData(await fileAt(id).arrayBuffer()) : drum(id); } catch (e) { return { error: 'Could not read that sound.' }; }
      if (mine !== previewId) return null; await ctx.resume();
      previewing = ctx.createBufferSource(); previewing.buffer = b; previewing.connect(master); previewing.start();
      const d = b.getChannelData(0), n = 160, step = d.length / n, peaks = new Float32Array(n * 2); for (let c = 0; c < n; c++) for (let i = Math.floor(c * step); i < (c + 1) * step && i < d.length; i++) { peaks[c * 2] = Math.min(peaks[c * 2], d[i]); peaks[c * 2 + 1] = Math.max(peaks[c * 2 + 1], d[i]); }
      return { seconds: b.duration, peaks };
    },
    addSound(path, purpose) { return engine.addFiles([fileAt(path)], purpose); },
    loadDemo() { // original four-track loop, made in code
      const added = [], addTrack = (name, b) => added.push(addSource(name, b));
      const fs = ctx.sampleRate, beat = 60 / 90, len = Math.round(fs * beat * 32);
      const make = fn => { const b = ctx.createBuffer(2, len, fs), L = b.getChannelData(0), R = b.getChannelData(1); fn(L, R); for (let i = 0; i < len; i++) { L[i] *= .7; R[i] *= .7; } return b; };
      let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 1073741823.5 - 1;
      const note = (o, at, dur, f) => { const s = Math.round(at * beat * fs), n = Math.round(dur * fs); for (let i = 0; i < n && s + i < len; i++) f(o, s + i, i / fs); };
      const hz = m => 440 * Math.pow(2, (m - 69) / 12), TAU = Math.PI * 2, roots = [37, 33, 40, 35], chords = [[61, 64, 68, 71], [57, 61, 64, 68], [64, 68, 71, 75], [59, 63, 66, 69]];
      addTrack('Drums', make((L, R) => { for (let b = 0; b < 32; b++) {
        if (b % 4 === 0 || b % 8 === 2.5 || b % 8 === 6) note(0, b, .35, (o, i, t) => { const v = .62 * Math.sin(TAU * (48 * t + 9 * (1 - Math.exp(-t * 28)))) * Math.exp(-t * 11); L[i] += v; R[i] += v; });
        if (b % 4 === 2) note(0, b, .24, (o, i, t) => { const e = Math.exp(-t * 19); L[i] += (.26 * rnd() + .2 * Math.sin(TAU * 190 * t)) * e; R[i] += (.26 * rnd() + .2 * Math.sin(TAU * 190 * t)) * e; });
        for (let h = 0; h < (b % 8 === 7 ? 6 : 2); h++) { let p = 0; note(0, b + h / (b % 8 === 7 ? 6 : 2), .06, (o, i, t) => { const n = rnd(), v = (n - p) * .085 * Math.exp(-t * 75); p = n; L[i] += v * .7; R[i] += v; }); } } }));
      addTrack('808', make((L, R) => { for (let k = 0; k < 8; k++) [[0, 1.5], [2.5, .9]].forEach(([o, d]) => note(0, k * 4 + o, d, (x, i, t) => { const v = .4 * Math.tanh(1.7 * Math.sin(TAU * hz(roots[k % 4]) * t)) * Math.exp(-t * 1.5) * Math.min(1, t * 200) * Math.min(1, (d - t) * 60); L[i] += v; R[i] += v; })); }));
      addTrack('Keys', make((L, R) => { for (let k = 0; k < 8; k++) chords[k % 4].forEach((m, j) => note(0, k * 4, beat * 4, (x, i, t) => { const e = .055 * Math.min(1, t * 6) * Math.min(1, (beat * 4 - t) * 8), f = hz(m); for (let h = 1; h < 6; h++) { L[i] += e / h * Math.sin(TAU * f * h * .9985 * t + j); R[i] += e / h * Math.sin(TAU * f * h * 1.0015 * t + j * 2); } })); }));
      addTrack('Lead', make((L, R) => { [73, 76, 80, 78, 76, 73, 71, 73].forEach((m, q) => [0, 1].forEach(r => [0, .75, 1.5].forEach((d, j) => note(0, 16 * r + q * 2 + d, .9, (x, i, t) => { if (!r && q < 4) return; const v = .12 * Math.pow(.45, j) * (Math.sin(TAU * hz(m) * t) + .35 * Math.sin(TAU * 2 * hz(m) * t)) * Math.exp(-t * 4.5) * Math.min(1, t * 150); L[i] += v * (j % 2 ? .3 : 1); R[i] += v * (j % 2 ? 1 : .5); })))); }));
      emit('imported', { purpose: 'demo', sources: added }); log('info', 'Opened the demo song');
    },
    loadPlugins() {}, scanPlugins() {}, addPlugin() {}, removePlugin() {}, movePlugin() {}, bypassPlugin() {}, openPlugin() {}, audioSettings() {}, project() { return Promise.resolve(false); },
    async exportMix() {
      const b = await renderMix(); if (!b) return log('error', 'Nothing to export yet.'); const n = b.length, v = new DataView(new ArrayBuffer(44 + n * 6)), str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      str(0, 'RIFF'); v.setUint32(4, 36 + n * 6, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, b.sampleRate, true); v.setUint32(28, b.sampleRate * 6, true); v.setUint16(32, 6, true); v.setUint16(34, 24, true); str(36, 'data'); v.setUint32(40, n * 6, true);
      for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < n; i++) { const x = Math.round(Math.max(-1, Math.min(1, d[i])) * 8388607), o = 44 + i * 6 + c * 3; v.setUint8(o, x & 255); v.setUint8(o + 1, x >> 8 & 255); v.setUint8(o + 2, x >> 16 & 255); } }
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([v], { type: 'audio/wav' })); a.download = 'Seeing Sounds mix.wav'; a.click();
    },
    // The whole mix as an AudioBuffer, for Infinity's timeline (play along, export video).
    renderMix,
    /* live data for the analysers, filled into caller-owned arrays */
    readSpectrum(ch, out) { an[ch].getFloatFrequencyData(out); },
    readSamples(ch, out) { an[ch].getFloatTimeDomainData(out); },
    begin() { return Promise.resolve({ song: null, name: '' }); },
  };
})();
