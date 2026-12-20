// Infinity — the visual room of Seeing Sounds (sister to Transcend).
// Load it in <head> BEFORE studio.js, timeline.js, engine-native.js / engine.js and app.js.
//
// It listens to everything you hear: the native engine in the desktop app, and any
// Web Audio the page plays (Transcend in a browser, Studio's piano roll, the
// timeline's song). Measurements are plain and shown on screen:
//   level  = RMS of the waveform in dBFS
//   low    = energy below 250 Hz, mid = 250–4000 Hz, high = above 4000 Hz (0..1)
//   beat   = spectral flux above (mean + 1.5 x std) of the last ~0.7 s
//   bands  = 128 log-spaced bands from 30 Hz to 16 kHz (0..1), the input to every style
(function () {
  "use strict";

  // ---------- 1. Tap Web Audio: copy anything sent to the speakers ----------
  const taps = new Map(); // AudioContext -> AnalyserNode
  const rawConnect = AudioNode.prototype.connect;
  let lastCtx = null;

  function tapFor(ctx) {
    let a = taps.get(ctx);
    if (!a) {
      a = ctx.createAnalyser();
      a.fftSize = 2048;
      a.smoothingTimeConstant = 0.55;
      // WebKit only runs nodes that lead to the speakers, so route the
      // analyser into a silent gain (adds nothing to what you hear).
      const silent = ctx.createGain();
      silent.gain.value = 0;
      rawConnect.call(a, silent);
      rawConnect.call(silent, ctx.destination);
      taps.set(ctx, a);
    }
    return a;
  }

  AudioNode.prototype.connect = function (dest, ...rest) {
    const out = rawConnect.call(this, dest, ...rest);
    try {
      if (typeof AudioDestinationNode !== "undefined" && dest instanceof AudioDestinationNode &&
          !(typeof OfflineAudioContext !== "undefined" && this.context instanceof OfflineAudioContext)) {
        rawConnect.call(this, tapFor(this.context));
        lastCtx = this.context;
      }
    } catch (_) { /* never break Transcend's audio */ }
    return out;
  };

  // ---------- 2. Measure ----------
  const BANDS = 128, WAVE = 1024;
  const m = { level: -96, low: 0, mid: 0, high: 0, beat: 0, live: false, source: "none" };
  const bands = new Float32Array(BANDS), wave = new Float32Array(WAVE);
  let freq = null, time = null, prevMag = null, fluxHist = [], lowHist = [], lastBeatAt = 0;
  const native = { spec: [null, null], time: [null, null] };
  const dbTo01 = (db) => Math.min(1, Math.max(0, (db + 90) / 70)); // -90..-20 dB -> 0..1

  // Which sound to follow: Web Audio while it's making sound (Studio, the timeline,
  // or Transcend in a browser), otherwise the native engine.
  function pickSource() {
    const a = lastCtx && taps.get(lastCtx);
    const webOn = a && lastCtx.state === "running";
    const e = window.engine;
    const nativeOn = e && e.native;
    if (webOn) {
      if (!time || time.length !== a.fftSize) time = new Float32Array(a.fftSize);
      a.getFloatTimeDomainData(time);
      let p = 0; for (let i = 0; i < time.length; i += 4) p = Math.max(p, Math.abs(time[i]));
      if (p > 1e-4 || !nativeOn) return { kind: "web", a };
    }
    if (nativeOn) return { kind: "native", e };
    return null;
  }

  function measure(now) {
    const src = pickSource();
    if (!src) { m.live = false; m.source = "none"; decay(); return; }
    let hzPerBin;
    if (src.kind === "web") {
      const a = src.a, n = a.frequencyBinCount;
      if (!freq || freq.length !== n) freq = new Float32Array(n);
      a.getFloatFrequencyData(freq);
      a.getFloatTimeDomainData(time);
      hzPerBin = lastCtx.sampleRate / a.fftSize;
      m.source = "web";
    } else {
      const e = src.e, n = e.bins;
      if (!native.spec[0] || native.spec[0].length !== n) {
        native.spec = [new Float32Array(n), new Float32Array(n)];
        native.time = [new Float32Array(2048), new Float32Array(2048)];
      }
      if (!freq || freq.length !== n) freq = new Float32Array(n);
      if (!time || time.length !== 2048) time = new Float32Array(2048);
      e.readSpectrum(0, native.spec[0]); e.readSpectrum(1, native.spec[1]);
      e.readSamples(0, native.time[0]); e.readSamples(1, native.time[1]);
      for (let i = 0; i < n; i++) freq[i] = Math.max(native.spec[0][i], native.spec[1][i]);
      for (let i = 0; i < 2048; i++) time[i] = (native.time[0][i] + native.time[1][i]) * 0.5;
      hzPerBin = e.sampleRate / (n * 2);
      m.source = "engine";
    }
    if (!prevMag || prevMag.length !== freq.length) prevMag = new Float32Array(freq.length);

    let sq = 0;
    for (let i = 0; i < time.length; i++) sq += time[i] * time[i];
    const rms = Math.sqrt(sq / time.length);
    m.level = rms > 0 ? Math.max(-96, 20 * Math.log10(rms)) : -96;

    const n = freq.length;
    let lo = 0, loN = 0, mi = 0, miN = 0, hi = 0, hiN = 0, flux = 0, lowFlux = 0;
    for (let i = 1; i < n; i++) {
      const mag = isFinite(freq[i]) ? Math.pow(10, freq[i] / 20) : 0;
      const hz = i * hzPerBin;
      if (hz < 250) { lo += mag; loN++; } else if (hz < 4000) { mi += mag; miN++; } else { hi += mag; hiN++; }
      const d = mag - prevMag[i];
      if (d > 0) { flux += d; if (hz < 160) lowFlux += d; }
      prevMag[i] = mag;
    }
    const band = (s, c) => dbTo01(20 * Math.log10(s / Math.max(1, c) + 1e-9));
    m.low = band(lo, loN); m.mid = band(mi, miN); m.high = band(hi, hiN);

    // 128 log-spaced bands, fast up and slower down so motion reads as music.
    for (let b = 0; b < BANDS; b++) {
      const f0 = 30 * Math.pow(16000 / 30, b / BANDS), f1 = 30 * Math.pow(16000 / 30, (b + 1) / BANDS);
      const i0 = Math.max(1, Math.floor(f0 / hzPerBin)), i1 = Math.max(i0 + 1, Math.ceil(f1 / hzPerBin));
      let pk = -140;
      for (let i = i0; i < i1 && i < n; i++) if (freq[i] > pk) pk = freq[i];
      const v = dbTo01(pk + 6 * Math.log2(1 + b / 24));   // gentle tilt so highs aren't buried
      bands[b] = v > bands[b] ? v : bands[b] * 0.86 + v * 0.14;
    }
    const step = time.length / WAVE;
    for (let i = 0; i < WAVE; i++) wave[i] = time[Math.floor(i * step)] || 0;

    if (flux === 0 && m.source === "engine") { m.beat *= 0.88; m.live = m.level > -80; return; } // no new audio this frame
    // A beat is a jump in the whole spectrum, or in the bass alone (the kick), well
    // above the last ~0.7 s.
    const stats = (hist, v) => {
      hist.push(v); if (hist.length > 43) hist.shift();
      const mean = hist.reduce((s, x) => s + x, 0) / hist.length;
      return { mean, sd: Math.sqrt(hist.reduce((s, x) => s + (x - mean) ** 2, 0) / hist.length) };
    };
    const all = stats(fluxHist, flux), bass = stats(lowHist, lowFlux);
    const hit = (fluxHist.length > 10 && flux > all.mean + 1.5 * all.sd && flux > 1e-3)
             || (lowHist.length > 10 && lowFlux > bass.mean + 1.2 * bass.sd && lowFlux > 2e-4);
    if (hit && now - lastBeatAt > 120) {
      m.beat = 1; lastBeatAt = now;
    } else {
      m.beat *= 0.88;
    }
    m.live = m.level > -80;
  }
  function decay() {
    m.low *= 0.92; m.mid *= 0.92; m.high *= 0.92; m.beat *= 0.88; m.level = Math.max(-96, m.level - 1);
    for (let b = 0; b < BANDS; b++) bands[b] *= 0.9;
    for (let i = 0; i < WAVE; i++) wave[i] *= 0.8;
  }

  // ---------- 3. Styles ----------
  // Every style draws into a box (x, y, w, h) from the same measurements, so Live
  // mode and timeline clips share them. `state` keeps a style's memory (history,
  // particles, drops) per place it's drawn.
  const PALETTES = {
    "Vice City": ["#ff3ea5", "#ff8a3d", "#00e5ff"],
    Neon:     ["#ff2d55", "#ffd60a", "#3a86ff"],
    Sunset:   ["#ff6b35", "#ffc15e", "#7b2cbf"],
    Violet:   ["#8900f2", "#e500a4", "#2d00f7"],
    Ocean:    ["#00b4d8", "#90e0ef", "#023e8a"],
    Mono:     ["#ffffff", "#bbbbbb", "#555555"],
  };
  const STYLES = ["Neon Bars", "Landscape", "Circle", "Water Drops", "Particle Wave", "Rings", "Bars", "Pulse Line"];

  const hex = (c) => { const v = parseInt(String(c).slice(1), 16) || 0; return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
  const mix3 = (cols, t) => { // position 0..1 across the 3 palette colours
    const [a, b, c] = cols.map(hex), u = Math.max(0, Math.min(1, t)) * 2;
    const [p, q, k] = u < 1 ? [a, b, u] : [b, c, u - 1];
    return [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k, p[2] + (q[2] - p[2]) * k];
  };
  const rgba = (rgb, a) => `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${Math.max(0, Math.min(1, a))})`;
  const bandAt = (t) => { const f = Math.max(0, Math.min(BANDS - 1.001, t * (BANDS - 1))), i = Math.floor(f); return bands[i] + (bands[i + 1] - bands[i]) * (f - i); };

  function renderViz(g, x, y, w, h, style, cols, k, state, now) {
    if (w <= 0 || h <= 0) return;
    k = k || 1; state = state || {};
    g.save();
    g.beginPath(); g.rect(x, y, w, h); g.clip();
    const fn = DRAW[style] || (style === "Wave" ? DRAW["Pulse Line"] : DRAW["Neon Bars"]);
    fn(g, x, y, w, h, cols, k, state, now || performance.now());
    g.restore();
  }

  const DRAW = {
    "Rings"(g, x, y, w, h, [c0, c1, c2], k) {
      const cx = x + w / 2, cy = y + h / 2, R = Math.min(w, h) * 0.42;
      const ring = (frac, val, color, width) => {
        g.beginPath();
        g.arc(cx, cy, R * frac * (0.6 + 0.5 * val * k) + m.beat * R * 0.05 * k, 0, Math.PI * 2);
        g.strokeStyle = color; g.lineWidth = width * (0.5 + val * k) * R / 300;
        g.shadowColor = color; g.shadowBlur = 25 * val * k;
        g.stroke();
      };
      ring(0.95, m.high, c2, 3); ring(0.65, m.mid, c1, 5); ring(0.35, m.low, c0, 9);
      g.shadowBlur = 0;
      g.beginPath(); g.arc(cx, cy, R * 0.12 * (0.4 + m.low * k) + m.beat * R * 0.03, 0, Math.PI * 2);
      g.fillStyle = c0; g.fill();
    },

    "Bars"(g, x, y, w, h, [c0, c1, c2], k) {
      const n = 64, bw = w / n, base = y + h * 0.9;
      const grad = g.createLinearGradient(0, base, 0, y + h * 0.15);
      grad.addColorStop(0, c0); grad.addColorStop(0.5, c1); grad.addColorStop(1, c2);
      g.fillStyle = grad;
      for (let b = 0; b < n; b++) {
        const v = Math.min(1, bandAt(b / (n - 1)) * k), bh = v * h * 0.72;
        g.fillRect(x + b * bw + 1, base - bh, bw - 2, bh);
      }
    },

    // Tall neon bars with a reflection and sparks off the tops.
    "Neon Bars"(g, x, y, w, h, cols, k, st) {
      const n = Math.max(48, Math.min(140, Math.round(w / 9))), gap = w / n, base = y + h * 0.66;
      st.sparks = st.sparks || [];
      g.globalCompositeOperation = "lighter";
      const haze = g.createRadialGradient(x + w / 2, base, 0, x + w / 2, base, w * 0.6);
      haze.addColorStop(0, rgba(mix3(cols, 0.5), 0.10 + m.low * 0.12)); haze.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = haze; g.fillRect(x, y, w, h);
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1), v = Math.min(1, bandAt(t) * k), bh = Math.max(2, v * h * 0.58);
        const col = mix3(cols, t), bx = x + i * gap + gap * 0.2, bw = Math.max(1.5, gap * 0.45);
        const gr = g.createLinearGradient(0, base, 0, base - bh);
        gr.addColorStop(0, rgba(col, 0.95)); gr.addColorStop(0.7, rgba(col, 0.55)); gr.addColorStop(1, rgba(col, 0.05));
        g.fillStyle = gr; g.fillRect(bx, base - bh, bw, bh);
        g.fillStyle = rgba(col, 0.18); g.fillRect(bx - bw, base - bh * 0.9, bw * 3, bh * 0.9);          // glow
        const rf = g.createLinearGradient(0, base, 0, base + bh * 0.45);
        rf.addColorStop(0, rgba(col, 0.35)); rf.addColorStop(1, rgba(col, 0));
        g.fillStyle = rf; g.fillRect(bx, base + 2, bw, bh * 0.45);                                       // reflection
        g.fillStyle = "rgba(255,255,255,.85)"; g.fillRect(bx, base - bh - 2, bw, 2);                      // hot cap
        if (v > 0.55 && Math.random() < 0.04 + m.beat * 0.3) st.sparks.push({ x: bx + bw / 2, y: base - bh, vy: -(0.4 + Math.random() * 1.6), life: 1, col });
      }
      for (const s of st.sparks) { s.y += s.vy * h / 300; s.life -= 0.012; g.fillStyle = rgba(s.col, s.life); g.fillRect(s.x - 1, s.y - 1, 2.2, 2.2); }
      st.sparks = st.sparks.filter((s) => s.life > 0).slice(-400);
      g.fillStyle = rgba(mix3(cols, 0.5), 0.6); g.fillRect(x, base, w, 1);
      g.globalCompositeOperation = "source-over";
    },

    // A neon terrain: each row is the spectrum a moment ago, rolling towards the horizon.
    "Landscape"(g, x, y, w, h, cols, k, st, now) {
      const ROWS = 42, PTS = 72, horizon = y + h * 0.32;
      st.hist = st.hist || [];
      if (!st.last || now - st.last > 33) {
        st.last = now;
        const row = new Float32Array(PTS);
        for (let i = 0; i < PTS; i++) { const t = Math.abs(i / (PTS - 1) - 0.5) * 2; row[i] = Math.min(1, bandAt(1 - t) * k); } // bass in the middle
        st.hist.unshift(row); if (st.hist.length > ROWS) st.hist.pop();
      }
      const sky = g.createLinearGradient(0, y, 0, horizon);
      sky.addColorStop(0, "rgba(1,4,9,0)"); sky.addColorStop(1, rgba(mix3(cols, 0.2), 0.08 + m.low * 0.08));
      g.fillStyle = sky; g.fillRect(x, y, w, horizon - y);
      const sr = Math.min(w, h) * (0.07 + m.low * 0.04), sx = x + w / 2;
      const sun = g.createRadialGradient(sx, horizon, 0, sx, horizon, sr * 3.2);
      sun.addColorStop(0, rgba(mix3(cols, 0.5), 0.9)); sun.addColorStop(0.3, rgba(mix3(cols, 0.3), 0.45 + m.beat * 0.25)); sun.addColorStop(1, "rgba(0,0,0,0)");
      g.globalCompositeOperation = "lighter"; g.fillStyle = sun;
      g.beginPath(); g.arc(sx, horizon, sr * 3.2, Math.PI, 0); g.fill();
      g.globalCompositeOperation = "source-over";
      g.fillStyle = rgba(mix3(cols, 0.5), 0.7); g.fillRect(x, horizon, w, 1);
      for (let r = st.hist.length - 1; r >= 0; r--) {
        const z = r / ROWS, p = 1 / (1 + z * 6);                          // perspective: 1 front .. small far
        const rowY = horizon + (y + h - horizon) * p, spread = w * (0.55 + 0.75 * p), amp = h * 0.42 * p;
        const row = st.hist[r], x0 = x + w / 2 - spread / 2;
        g.beginPath(); g.moveTo(x0, rowY);
        for (let i = 0; i < PTS; i++) g.lineTo(x0 + (i / (PTS - 1)) * spread, rowY - row[i] * amp);
        g.lineTo(x0 + spread, rowY);
        g.closePath();
        g.fillStyle = "rgba(1,4,9,.92)"; g.fill();                       // hides the rows behind
        const alpha = 0.25 + 0.75 * p;
        const line = g.createLinearGradient(x0, 0, x0 + spread, 0);
        line.addColorStop(0, rgba(mix3(cols, 0), alpha)); line.addColorStop(0.5, rgba(mix3(cols, 0.5), alpha)); line.addColorStop(1, rgba(mix3(cols, 1), alpha));
        g.strokeStyle = line; g.lineWidth = 0.6 + 1.6 * p; g.stroke();
        if (r < 10) {
          g.fillStyle = rgba(mix3(cols, 1 - r / 10), 0.8 * p);
          for (let i = 0; i < PTS; i += 2) g.fillRect(x0 + (i / (PTS - 1)) * spread - 1, rowY - row[i] * amp - 1, 2, 2);
        }
      }
    },

    // A ring of spectrum spokes, mirrored left and right, slowly turning.
    "Circle"(g, x, y, w, h, cols, k, st, now) {
      const cx = x + w / 2, cy = y + h / 2, S = Math.min(w, h), R0 = S * (0.2 + m.low * 0.03 * k), L = S * 0.24;
      const N = 120, spin = (now / 1000) * 0.08;
      g.globalCompositeOperation = "lighter";
      const core = g.createRadialGradient(cx, cy, 0, cx, cy, R0 * 1.4);
      core.addColorStop(0, rgba(mix3(cols, 0.5), 0.12 + m.beat * 0.25)); core.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = core; g.beginPath(); g.arc(cx, cy, R0 * 1.4, 0, Math.PI * 2); g.fill();
      for (let i = 0; i < N; i++) {
        const t = i < N / 2 ? i / (N / 2) : (N - i) / (N / 2), v = Math.min(1, bandAt(t * 0.9) * k);
        const a = spin + (i / N) * Math.PI * 2 - Math.PI / 2, col = mix3(cols, t);
        const r1 = R0 + 2, r2 = R0 + 4 + v * L, ca = Math.cos(a), sa = Math.sin(a);
        g.strokeStyle = rgba(col, 0.25); g.lineWidth = S * 0.012;
        g.beginPath(); g.moveTo(cx + ca * r1, cy + sa * r1); g.lineTo(cx + ca * r2, cy + sa * r2); g.stroke();
        g.strokeStyle = rgba(col, 0.95); g.lineWidth = S * 0.004;
        g.beginPath(); g.moveTo(cx + ca * r1, cy + sa * r1); g.lineTo(cx + ca * r2, cy + sa * r2); g.stroke();
        if (v > 0.6) { g.fillStyle = "rgba(255,255,255,.8)"; g.fillRect(cx + ca * (r2 + 4) - 1, cy + sa * (r2 + 4) - 1, 2, 2); }
      }
      g.strokeStyle = rgba(mix3(cols, 0), 0.9); g.lineWidth = 2;
      g.beginPath(); g.arc(cx, cy, R0, 0, Math.PI * 2); g.stroke();
      g.strokeStyle = rgba(mix3(cols, 1), 0.35); g.lineWidth = 1;
      g.beginPath(); g.arc(cx, cy, R0 + L * 1.15, 0, Math.PI * 2); g.stroke();
      g.globalCompositeOperation = "source-over";
    },

    // Drops fall on the beat and spread rings across a dark water surface.
    "Water Drops"(g, x, y, w, h, cols, k, st, now) {
      st.drops = st.drops || [];
      const surface = y + h * 0.36, mx = x + w / 2;
      const moon = g.createRadialGradient(mx, surface - h * 0.12, 0, mx, surface - h * 0.12, h * 0.16);
      moon.addColorStop(0, rgba(mix3(cols, 0.5), 0.55)); moon.addColorStop(0.25, rgba(mix3(cols, 0.5), 0.18)); moon.addColorStop(1, "rgba(0,0,0,0)");
      g.globalCompositeOperation = "lighter"; g.fillStyle = moon; g.fillRect(x, y, w, surface - y);
      for (let i = 0; i < 26; i++) {                                   // moonlight trail on the water
        const yy = surface + (y + h - surface) * (i / 26), ww = w * (0.02 + 0.12 * (i / 26)) * (0.6 + m.mid * 0.8);
        const wob = Math.sin(now / 300 + i * 1.7) * ww * 0.25;
        g.fillStyle = rgba(mix3(cols, 0.5), 0.35 * (1 - i / 30)); g.fillRect(mx - ww / 2 + wob, yy, ww, 2);
      }
      g.globalCompositeOperation = "source-over";
      const water = g.createLinearGradient(0, surface, 0, y + h);
      water.addColorStop(0, rgba(mix3(cols, 1), 0.10)); water.addColorStop(1, "rgba(1,4,9,0)");
      g.fillStyle = water; g.fillRect(x, surface, w, y + h - surface);
      for (let i = 0; i < 9; i++) {                                    // shimmer lines on the water
        const yy = surface + (y + h - surface) * Math.pow(i / 9, 1.6), jitter = Math.sin(now / 600 + i) * w * 0.02 * (0.3 + m.mid);
        g.fillStyle = rgba(mix3(cols, i / 9), 0.10 + m.mid * 0.2);
        g.fillRect(x + w * 0.2 + jitter, yy, w * 0.6, 1);
      }
      const spawn = (big) => st.drops.push({
        x: x + w * (0.12 + Math.random() * 0.76), y: surface + (y + h - surface) * (0.1 + Math.random() * 0.8),
        born: now, size: (big ? 1 : 0.45) * (0.6 + m.low * k), col: mix3(cols, Math.random()), fall: big,
      });
      if (m.beat > 0.95 && (!st.lastBeat || now - st.lastBeat > 150)) { st.lastBeat = now; spawn(true); }
      if (m.low - (st.prevLow || 0) > 0.05 && (!st.lastLow || now - st.lastLow > 180)) { st.lastLow = now; spawn(true); }
      st.prevLow = m.low;
      if (Math.random() < m.high * 0.18 * k) spawn(false);
      g.globalCompositeOperation = "lighter";
      for (const d of st.drops) {
        const age = (now - d.born) / 1000;
        if (d.fall && age < 0.25) {                                     // the drop falling in
          const fy = d.y - (1 - age / 0.25) * h * 0.3;
          g.fillStyle = rgba(d.col, 0.9); g.beginPath(); g.ellipse(d.x, fy, 2.5, 6, 0, 0, Math.PI * 2); g.fill();
          continue;
        }
        const t = age - (d.fall ? 0.25 : 0), depth = 0.4 + 0.6 * (d.y - surface) / (y + h - surface);
        for (let r = 0; r < 3; r++) {
          const rad = (t * 120 - r * 26) * d.size * depth * (w / 900);
          if (rad <= 0) continue;
          const a = Math.max(0, 0.85 - t * 0.55) * (1 - r * 0.25);
          g.strokeStyle = rgba(d.col, a); g.lineWidth = 1.6 * depth;
          g.beginPath(); g.ellipse(d.x, d.y, rad, rad * 0.32, 0, 0, Math.PI * 2); g.stroke();
        }
        if (t < 0.15) { g.fillStyle = rgba([255, 255, 255], 0.8 * (1 - t / 0.15)); g.beginPath(); g.arc(d.x, d.y, 3, 0, Math.PI * 2); g.fill(); }
      }
      st.drops = st.drops.filter((d) => now - d.born < 2200).slice(-60);
      g.globalCompositeOperation = "source-over";
    },

    // Flowing ribbons shaped by the music, with particles drifting off them.
    "Particle Wave"(g, x, y, w, h, cols, k, st, now) {
      st.parts = st.parts || [];
      const cy = y + h * 0.55, P = 160, tt = now / 1000;
      g.globalCompositeOperation = "lighter";
      for (let line = 0; line < 5; line++) {
        const off = line * 0.7, amp = h * (0.06 + 0.1 * (line === 2 ? 1 : 0.5));
        g.beginPath();
        for (let i = 0; i <= P; i++) {
          const u = i / P, v = bandAt(u) * k;
          const yy = cy + Math.sin(u * 9 + tt * (1.2 + line * 0.3) + off) * amp * (0.3 + v) + (line - 2) * h * 0.02;
          i ? g.lineTo(x + u * w, yy) : g.moveTo(x, yy);
          if (line === 2 && v > 0.45 && Math.random() < 0.02 * k) st.parts.push({ x: x + u * w, y: yy, vx: (Math.random() - 0.5) * 0.6, vy: -0.3 - Math.random() * 1.2, life: 1, col: mix3(cols, u) });
        }
        const gr = g.createLinearGradient(x, 0, x + w, 0);
        gr.addColorStop(0, rgba(mix3(cols, 1), 0.7)); gr.addColorStop(0.5, rgba(mix3(cols, 0.5), 0.7)); gr.addColorStop(1, rgba(mix3(cols, 0), 0.7));
        g.strokeStyle = gr; g.lineWidth = line === 2 ? 3 : 1.2; g.stroke();
        if (line === 2) { g.lineWidth = 9; g.globalAlpha = 0.15; g.stroke(); g.globalAlpha = 1; }
      }
      for (const p of st.parts) {
        p.x += p.vx; p.y += p.vy * (h / 500); p.life -= 0.008;
        g.fillStyle = rgba(p.col, p.life); g.beginPath(); g.arc(p.x, p.y, 1.6, 0, Math.PI * 2); g.fill();
      }
      st.parts = st.parts.filter((p) => p.life > 0).slice(-500);
      g.globalCompositeOperation = "source-over";
    },

    // An oscilloscope line with neon glow.
    "Pulse Line"(g, x, y, w, h, cols, k) {
      const cy = y + h / 2, amp = h * 0.35 * k;
      const gr = g.createLinearGradient(x, 0, x + w, 0);
      gr.addColorStop(0, cols[0]); gr.addColorStop(0.5, cols[1]); gr.addColorStop(1, cols[2]);
      g.globalCompositeOperation = "lighter";
      for (const [lw, a] of [[10, 0.12], [4, 0.3], [1.6, 1]]) {
        g.beginPath();
        for (let i = 0; i < WAVE; i += 2) { const xx = x + (i / WAVE) * w, yy = cy + wave[i] * amp; i ? g.lineTo(xx, yy) : g.moveTo(xx, yy); }
        g.strokeStyle = gr; g.globalAlpha = a; g.lineWidth = lw; g.stroke();
      }
      g.globalAlpha = 1; g.globalCompositeOperation = "source-over";
    },
  };

  // ---------- 4. Your controls ----------
  const ui = { mode: "Neon Bars", colors: PALETTES["Vice City"].slice(), intensity: 1, view: "transcend" };

  // Shared with studio.js and timeline.js
  const API = (window.SSInfinity = {
    m, ui, PALETTES, STYLES, bands, wave, renderViz, timelineActive: false,
    getFreq: () => freq, getTime: () => time,
    listen(ctx) { tapFor(ctx); lastCtx = ctx; },
    setView: null,
  });

  // ---------- 5. Build the room ----------
  const css = `
  @font-face{font-family:Monoton;src:url(fonts/monoton.woff2) format("woff2")}
  #ss-switch{position:fixed;bottom:9px;left:50%;transform:translateX(-50%);z-index:10001;display:flex;gap:2px;
    background:rgba(12,4,24,.72);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
    border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:3px;font:600 13px Archivo,system-ui,sans-serif;
    box-shadow:0 0 0 1px rgba(255,62,165,.2),0 0 24px rgba(157,77,255,.25)}
  #ss-switch button{all:unset;cursor:pointer;padding:6px 15px;border-radius:999px;color:#cbbbe0;transition:color .15s}
  #ss-switch button:hover{color:#fff}
  #ss-switch button.on{background:linear-gradient(90deg,#ff6b35,#ff3ea5 45%,#8900f2);color:#fff;box-shadow:0 0 18px rgba(255,62,165,.55)}
  /* Transcend: Moody Midnight Purple, Vice City glow at the edges */
  html body.ss-theme{background:
    radial-gradient(1100px 520px at 85% -8%, rgba(255,62,165,.16), transparent 60%),
    radial-gradient(900px 480px at -8% 108%, rgba(0,229,255,.10), transparent 60%),
    linear-gradient(165deg,#1b0836 0%,#0d031c 55%,#050009 100%) !important;
    background-attachment:fixed !important}
  /* Infinity: Deep Gloss Black stage inside Vice City night */
  #ss-infinity{position:fixed;inset:0;z-index:10000;display:none;
    background:
      radial-gradient(800px 380px at 15% 0%, rgba(157,77,255,.55), transparent 65%),
      radial-gradient(900px 420px at 90% 100%, rgba(255,62,165,.5), transparent 65%),
      radial-gradient(700px 360px at 100% 10%, rgba(0,229,255,.35), transparent 60%),
      linear-gradient(180deg,#14062b,#2a0a3f 60%,#3d0b3a)}
  #ss-infinity.on{display:block}
  #ss-infinity.tl #ss-stage>canvas,#ss-infinity.tl #ss-read,#ss-infinity.tl #ss-wait,#ss-infinity.tl .live-only,#ss-infinity.tl #ss-song{display:none!important}
  #ss-stage{position:absolute;inset:16px 16px 56px 16px;border-radius:14px;overflow:hidden;background:#010409;
    border:1px solid rgba(255,255,255,.09);
    box-shadow:0 0 0 1px rgba(255,62,165,.25),0 0 40px rgba(255,62,165,.30),0 0 90px rgba(0,229,255,.14)}
  #ss-stage::after{content:"";position:absolute;inset:0;pointer-events:none;border-radius:14px;
    background:linear-gradient(180deg,rgba(255,255,255,.07),rgba(255,255,255,.015) 28%,transparent 45%)}
  #ss-infinity canvas{width:100%;height:100%;display:block}
  #ss-bar{position:absolute;top:12px;left:12px;right:12px;z-index:2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;
    font:12px Archivo,system-ui,sans-serif;color:#e8defa}
  #ss-bar .tag{opacity:.75;font:italic 400 14px "DM Serif Display",Georgia,serif;margin-right:10px}
  #ss-bar .t{font:400 22px Monoton,Archivo,system-ui;letter-spacing:.06em;margin-right:8px;
    background:linear-gradient(90deg,#ff3ea5,#ff8a3d 45%,#00e5ff);-webkit-background-clip:text;background-clip:text;color:transparent;
    filter:drop-shadow(0 0 8px rgba(255,62,165,.6))}
  #ss-bar select,#ss-bar button,#ss-bar input[type=range]{background:rgba(255,255,255,.07);color:#fff;border:1px solid rgba(255,255,255,.2);
    border-radius:8px;padding:4px 8px;font:inherit;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}
  #ss-bar input[type=color]{width:28px;height:24px;border:none;background:none;padding:0}
  #ss-infinity select,#ss-studio select{-webkit-appearance:none;appearance:none;background-color:#1d0b33!important;color:#fff!important;
    padding-right:24px!important;background-repeat:no-repeat!important;background-position:right 7px center!important;background-size:10px 6px!important;
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M0 0h10L5 6z' fill='%23ff8ac8'/%3E%3C/svg%3E")!important}
  #ss-infinity option,#ss-studio option{background:#14062b;color:#fff}
  #ss-read{position:absolute;z-index:1;right:12px;top:52px;text-align:left;background:rgba(1,4,9,.65);padding:6px 8px;border-radius:8px;font:12px ui-monospace,Menlo,monospace;color:#b9a8d6;white-space:pre;border:1px solid rgba(0,229,255,.15)}
  #ss-wait{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#8a7aa6;font:italic 400 18px "DM Serif Display",Georgia,serif;pointer-events:none}
  /* Live mode's song timeline: play, time, and the song's loudness to scrub through */
  #ss-song{position:absolute;left:12px;right:12px;bottom:12px;z-index:2;display:flex;gap:10px;align-items:center;
    background:rgba(1,4,9,.55);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.1);
    border-radius:12px;padding:6px 10px;font:12px ui-monospace,Menlo,monospace;color:#00e5ff}
  #ss-song button{all:unset;cursor:pointer;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;
    background:linear-gradient(135deg,#ff3ea5,#8900f2);box-shadow:0 0 14px rgba(255,62,165,.6)}
  #ss-song button svg{width:14px;height:14px;fill:#fff}
  #ss-song canvas{flex:1;height:34px;cursor:pointer;border-radius:6px}`;

  function build() {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);

    // One view at a time: Transcend, Infinity, or Studio (Transcend with the piano roll open).
    // app.js adds that button and listens for "ss-view".
    const sw = document.createElement("div");
    sw.id = "ss-switch";
    sw.innerHTML = `<button data-v="transcend" class="on">Transcend</button><button data-v="infinity">Infinity</button>`;
    document.body.appendChild(sw);

    const room = document.createElement("div");
    room.id = "ss-infinity";
    document.body.classList.add("ss-theme");

    let current = "transcend";
    function setView(v) {
      if (v === "studio" && current === "studio") v = "transcend";   // Studio toggles
      if (v !== "infinity" && current === "infinity") document.getElementById("ss-sp").blur();
      current = v;
      ui.view = v === "infinity" ? "infinity" : "transcend";
      sw.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
      room.classList.toggle("on", v === "infinity");
      window.dispatchEvent(new CustomEvent("ss-view", { detail: v }));
    }
    API.setView = setView;
    sw.addEventListener("click", (e) => {
      const b = e.target.closest && e.target.closest("button");
      if (b && b.dataset.v) setView(b.dataset.v);
    });

    room.innerHTML = `<div id="ss-stage">
      <canvas></canvas>
      <div id="ss-bar">
        <span class="t">INFINITY</span><span class="tag">Hear it in Transcend. See it in Infinity.</span>
        <select id="ss-mode" class="live-only">${STYLES.map((s) => `<option>${s}</option>`).join("")}</select>
        <select id="ss-pal" class="live-only">${Object.keys(PALETTES).map((p) => `<option>${p}</option>`).join("")}</select>
        <span class="live-only"><input type="color" id="ss-c0"><input type="color" id="ss-c1"><input type="color" id="ss-c2"></span>
        <label class="live-only">intensity <input type="range" id="ss-int" min="0.2" max="2" step="0.05" value="1"></label>
        <button id="ss-png" class="live-only">Save PNG</button>
      </div>
      <div id="ss-read"></div>
      <div id="ss-wait">Press play, or add a song in Transcend.</div>
      <div id="ss-song"><button id="ss-sp" aria-label="Play"><svg viewBox="0 0 16 16"><path id="ss-spi" d="M4 2.5v11l9-5.5z"/></svg></button>
        <span id="ss-st">0:00.0 / 0:00.0</span><canvas id="ss-sc"></canvas></div></div>`;
    document.body.appendChild(room);

    const $ = (id) => room.querySelector("#" + id);
    const syncColors = () => ui.colors.forEach((c, i) => ($("ss-c" + i).value = c));
    syncColors();
    $("ss-mode").value = ui.mode;

    let liveState = {};
    $("ss-mode").onchange = (e) => { ui.mode = e.target.value; liveState = {}; };
    $("ss-pal").onchange = (e) => { ui.colors = PALETTES[e.target.value].slice(); syncColors(); };
    [0, 1, 2].forEach((i) => ($("ss-c" + i).oninput = (e) => (ui.colors[i] = e.target.value)));
    $("ss-int").oninput = (e) => (ui.intensity = parseFloat(e.target.value));
    $("ss-png").onclick = () => {
      const a = document.createElement("a");
      a.download = `infinity-${Date.now()}.png`;
      a.href = canvas.toDataURL("image/png");
      a.click();
    };

    const canvas = room.querySelector("#ss-stage > canvas");
    const g = canvas.getContext("2d");
    const read = $("ss-read"), wait = $("ss-wait");

    // ----- the song timeline under Live mode, driving Transcend's transport -----
    const sc = $("ss-sc"), scg = sc.getContext("2d");
    let loud = null, hooked = false;   // short-term loudness from Transcend's analysis
    const hookEngine = () => {
      const e = window.engine;
      if (!e || hooked) return;
      hooked = true;
      if (e.lastAnalysis) loud = e.lastAnalysis.S;
      e.on("analysis", (a) => { loud = a && a.S; });
    };
    $("ss-sp").onclick = () => { const e = window.engine; if (!e) return; e.playing ? e.pause() : e.play(); };
    const scrub = (ev) => {
      const e = window.engine; if (!e || !e.duration) return;
      const r = sc.getBoundingClientRect();
      e.seek(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * e.duration);
    };
    sc.onpointerdown = (ev) => { sc.setPointerCapture(ev.pointerId); scrub(ev); sc.onpointermove = scrub; };
    sc.onpointerup = sc.onpointercancel = () => { sc.onpointermove = null; };
    const clock = (t) => Math.floor(t / 60) + ":" + ("0" + (t % 60).toFixed(1)).slice(-4);

    function drawSong() {
      const e = window.engine; hookEngine();
      const dpr = window.devicePixelRatio || 1, w = sc.clientWidth, h = sc.clientHeight;
      if (!w || !h) return;
      if (sc.width !== Math.round(w * dpr)) { sc.width = Math.round(w * dpr); sc.height = Math.round(h * dpr); }
      scg.setTransform(dpr, 0, 0, dpr, 0, 0); scg.clearRect(0, 0, w, h);
      const dur = e ? e.duration : 0, pos = e ? e.position : 0, at = dur ? pos / dur : 0;
      $("ss-st").textContent = clock(pos) + " / " + clock(dur);
      $("ss-spi").setAttribute("d", e && e.playing ? "M4 3h3v10H4zM9 3h3v10H9z" : "M4 2.5v11l9-5.5z");
      scg.fillStyle = "rgba(255,255,255,.05)"; scg.fillRect(0, 0, w, h);
      if (loud && loud.length) {                                       // the song's shape: short-term loudness
        for (let x = 0; x < w; x++) {
          const v = loud[Math.min(loud.length - 1, Math.floor((x / w) * loud.length))];
          const u = isFinite(v) ? Math.max(0, Math.min(1, (v + 40) / 34)) : 0, bh = Math.max(1, u * (h - 6));
          scg.fillStyle = x / w <= at ? rgba(mix3(ui.colors, x / w), 0.95) : "rgba(203,187,224,.28)";
          scg.fillRect(x, (h - bh) / 2, 1, bh);
        }
      } else {
        scg.fillStyle = rgba(mix3(ui.colors, 0.5), 0.9); scg.fillRect(0, h / 2 - 1, w * at, 2);
      }
      scg.fillStyle = "#fff"; scg.fillRect(Math.round(w * at) - 1, 0, 2, h);
    }

    function resize() {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = canvas.clientWidth * dpr;
      canvas.height = canvas.clientHeight * dpr;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    window.addEventListener("resize", resize);

    function frame(now) {
      measure(now);
      if (ui.view === "infinity" && API.timelineActive) {
        wait.style.display = "none";
      } else if (ui.view === "infinity") {
        if (canvas.width !== canvas.clientWidth * (window.devicePixelRatio || 1)) resize();
        const w = canvas.clientWidth, h = canvas.clientHeight;
        g.fillStyle = "rgba(1,4,9,0.3)";                                  // trails on gloss black
        g.fillRect(0, 0, w, h);
        renderViz(g, 0, 0, w, h - 58, ui.mode, ui.colors, ui.intensity, liveState, now);
        const e = window.engine;
        wait.style.display = m.live || (e && e.playing) ? "none" : "flex";
        read.textContent =
          `level ${m.level.toFixed(1)} dBFS\nlow   ${m.low.toFixed(2)}\nmid   ${m.mid.toFixed(2)}\nhigh  ${m.high.toFixed(2)}\nbeat  ${m.beat > 0.8 ? "●" : "○"}\nfrom  ${m.source}`;
        drawSong();
      }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
