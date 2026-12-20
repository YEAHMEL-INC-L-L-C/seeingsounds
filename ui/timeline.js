// Infinity Timeline — build a visual for your song. Load AFTER infinity.js.
//
// The song is the Transcend mix by default: it loads by itself when you open the
// timeline and reloads after you change the mix. "Load song" swaps in
// something else; "Transcend mix" switches back.
//
// Layers 1–4 (4 is on top). Clip types: Text, Visualizer, Media (image/video).
// Every clip has: fade in/out, motion (zoom + drift), shake (optionally on the beat),
// pulse on the beat, glow. Text has pop / rise / typewriter animations.
//
// Editing: drag a clip to move it (left/right in time, up/down between layers),
// drag either edge to trim. Magnet snaps edges to 0, the playhead, other clips
// and the end of the video. "Snap to end" makes a clip run to the end and stay
// there, even if the song changes length.
(function () {
  "use strict";
  const API = window.SSInfinity;
  if (!API) { console.warn("timeline.js: load infinity.js first"); return; }

  const FORMATS = { "9:16": [720, 1280], "16:9": [1280, 720], "1:1": [1080, 1080], "9:16 HD": [1080, 1920], "16:9 HD": [1920, 1080] };
  const LAYERS = 4, GUT = 74, RUL = 20, ROW = 34, SONG_ROW = 28;
  const COLORS = { text: "#00e5ff", viz: "#ff3ea5", media: "#ff8a3d" };
  const LS = "ss-timeline-v1";

  const P = { format: "9:16", bg: "#010409", clips: [], magnet: true, pxPerSec: 40, scrollX: 0, songSource: "transcend" };
  try {
    const s = JSON.parse(localStorage.getItem(LS) || "null");
    if (s) Object.assign(P, s);
    if (P.songSource === "take") P.songSource = "transcend";   // takes are part of the mix now
  } catch (_) {}
  let nextId = P.clips.reduce((m, c) => Math.max(m, c.id), 0) + 1;
  const save = () => { try { localStorage.setItem(LS, JSON.stringify(P)); } catch (_) {} };

  let sel = null, playhead = 0, playing = false, exporting = null;
  let actx, master, streamDest, song = null, src = null, startedAt = 0, startOffset = 0, perfStart = 0;
  const mediaEls = new Map(); // mediaKey -> HTMLImageElement | HTMLVideoElement

  // ---------------- time ----------------
  const clipEndRaw = (c) => (c.toEnd ? 0 : c.start + c.dur);
  function videoEnd() {
    if (song) return song.buffer.duration;
    return Math.max(10, ...P.clips.map(clipEndRaw));
  }
  const durOf = (c) => (c.toEnd ? Math.max(0.1, videoEnd() - c.start) : c.dur);
  const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;

  function ensureAudio() {
    if (!actx) {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      master = actx.createGain();
      master.connect(actx.destination);            // Infinity listens here
      streamDest = actx.createMediaStreamDestination();
      master.connect(streamDest);                  // export records here
    }
    if (actx.state !== "running") actx.resume();
    API.listen(actx);
  }
  function now() {
    if (!playing) return playhead;
    const t = song ? startOffset + (actx.currentTime - startedAt) : startOffset + (performance.now() - perfStart) / 1000;
    return Math.max(startOffset, t);
  }
  function play() {
    ensureAudio();
    if (window.engine && window.engine.playing) window.engine.pause();   // this is a copy of the same song: never both
    if (playhead >= videoEnd() - 0.05) playhead = 0;
    startOffset = playhead;
    if (song) {
      src = actx.createBufferSource();
      src.buffer = song.buffer;
      src.connect(master);
      startedAt = actx.currentTime + 0.03;
      src.start(startedAt, playhead);
    }
    perfStart = performance.now();
    playing = true;
    paintTools();
  }
  function pause() {
    playhead = Math.min(now(), videoEnd());
    playing = false;
    if (src) { try { src.stop(); } catch (_) {} src = null; }
    mediaEls.forEach((el) => el.pause && el.pause());
    paintTools();
  }
  function seek(t) {
    const was = playing;
    if (was) pause();
    playhead = Math.max(0, Math.min(videoEnd(), t));
    if (was) play();
  }

  // ---------------- clips ----------------
  const baseFx = () => ({ fadeIn: 0, fadeOut: 0, zoom: 0, driftX: 0, driftY: 0, shake: 0, shakeOnBeat: false, pulse: 0, glow: 0 });
  function addClip(type, extra = {}) {
    const top = P.clips.filter((c) => c.start <= playhead && playhead < c.start + durOf(c)).reduce((m, c) => Math.max(m, c.layer), 0);
    const c = Object.assign({
      id: nextId++, type, layer: Math.min(LAYERS, type === "media" ? 1 : top + 1 || 1),
      start: playhead, dur: 4, toEnd: false, x: 0.5, y: 0.5, scale: 1, opacity: 1, fx: baseFx(),
    }, extra);
    P.clips.push(c);
    sel = c; save(); renderInspector();
    return c;
  }
  const addText = (text = "Your lyric here", start, dur, layer) =>
    addClip("text", { text, size: 72, color: "#ffffff", weight: "800", font: "system-ui", anim: "pop", outline: true,
      ...(start !== undefined ? { start, dur, layer } : {}) });
  const addViz = () => addClip("viz", { mode: "Neon Bars", colors: ["#ff3ea5", "#ff8a3d", "#00e5ff"], layer: 2 });

  function addMediaFile(file) {
    const key = "m" + Date.now() + Math.random().toString(36).slice(2, 6);
    const url = URL.createObjectURL(file);
    const isVideo = file.type.startsWith("video");
    let el;
    if (isVideo) {
      el = document.createElement("video");
      el.muted = true; el.playsInline = true; el.preload = "auto"; el.src = url;
    } else { el = new Image(); el.src = url; }
    mediaEls.set(key, el);
    const c = addClip("media", { mediaKey: key, name: file.name, kind: isVideo ? "video" : "image", fit: "cover", trimIn: 0, layer: 1 });
    if (isVideo) el.addEventListener("loadedmetadata", () => { c.dur = Math.max(0.5, el.duration || 4); save(); renderInspector(); }, { once: true });
  }

  function splitAtPlayhead() {
    const c = sel;
    if (!c || playhead <= c.start + 0.05 || playhead >= c.start + durOf(c) - 0.05) return;
    const left = playhead - c.start;
    const copy = JSON.parse(JSON.stringify(c));
    copy.id = nextId++;
    copy.start = playhead;
    copy.dur = durOf(c) - left;
    copy.toEnd = c.toEnd;
    if (copy.type === "media") copy.trimIn = (c.trimIn || 0) + left;
    c.dur = left; c.toEnd = false;
    P.clips.push(copy); sel = copy; save(); renderInspector();
  }
  function duplicate() {
    if (!sel) return;
    const c = JSON.parse(JSON.stringify(sel));
    c.id = nextId++; c.start = sel.start + durOf(sel); c.toEnd = false; c.dur = durOf(sel);
    P.clips.push(c); sel = c; save(); renderInspector();
  }
  function del() {
    if (!sel) return;
    P.clips = P.clips.filter((c) => c !== sel); sel = null; save(); renderInspector();
  }
  function snapToEnd() {
    if (!sel) return;
    sel.toEnd = true; save(); renderInspector();
  }

  function importSRT(text) {
    const blocks = text.replace(/\r/g, "").split(/\n\s*\n/);
    const tc = (s) => { const [h, m, r] = s.trim().split(":"); return +h * 3600 + +m * 60 + parseFloat(r.replace(",", ".")); };
    let n = 0;
    for (const b of blocks) {
      const lines = b.split("\n").filter(Boolean);
      const i = lines.findIndex((l) => l.includes("-->"));
      if (i < 0) continue;
      const [a, z] = lines[i].split("-->");
      const t0 = tc(a), t1 = tc(z);
      const words = lines.slice(i + 1).join("\n");
      if (words && t1 > t0) { addText(words, t0, t1 - t0, 3); n++; }
    }
    sel = null; renderInspector();
    alert(`Imported ${n} lyric lines onto Layer 3.`);
  }

  // ---------------- render ----------------
  let comp, cg;
  const noise = (x) => Math.sin(x * 1.7) * 0.5 + Math.sin(x * 3.3 + 1.1) * 0.3 + Math.sin(x * 7.1 + 2.3) * 0.2;

  function render(t) {
    const [W, H] = FORMATS[P.format];
    if (comp.width !== W || comp.height !== H) { comp.width = W; comp.height = H; }
    const box = comp.parentElement, bw = box.clientWidth - 12, bh = box.clientHeight - 12;
    if (bw > 0 && bh > 0) {
      const k = Math.min(bw / W, bh / H);
      const cw = Math.floor(W * k) + "px", ch = Math.floor(H * k) + "px";
      if (comp.style.width !== cw) comp.style.width = cw;
      if (comp.style.height !== ch) comp.style.height = ch;
    }
    cg.setTransform(1, 0, 0, 1, 0, 0);
    cg.globalAlpha = 1; cg.shadowBlur = 0;
    cg.fillStyle = P.bg; cg.fillRect(0, 0, W, H);
    const live = P.clips
      .filter((c) => t >= c.start && t < c.start + durOf(c))
      .sort((a, b) => a.layer - b.layer || a.id - b.id);
    for (const c of live) drawClip(c, t, W, H);
  }

  function drawClip(c, t, W, H) {
    const m = API.m, fx = c.fx || baseFx(), S = Math.min(W, H);
    const d = durOf(c), u = t - c.start, pr = Math.min(1, u / d);
    let a = c.opacity ?? 1;
    if (fx.fadeIn > 0) a *= Math.min(1, u / fx.fadeIn);
    if (fx.fadeOut > 0) a *= Math.min(1, (d - u) / fx.fadeOut);
    let x = W * c.x + fx.driftX * W * pr, y = H * c.y + fx.driftY * H * pr;
    let sc = (c.scale || 1) * (1 + fx.zoom * pr) * (1 + fx.pulse * 0.25 * (m.beat * 0.6 + m.low * 0.4));
    let rot = 0;
    if (fx.shake > 0) {
      const k = fx.shake * (fx.shakeOnBeat ? m.beat : 1);
      x += k * S * 0.03 * noise(t * 31 + c.id);
      y += k * S * 0.03 * noise(t * 37 + c.id * 3);
      rot = k * 0.04 * noise(t * 23 + c.id * 7);
    }
    cg.save();
    cg.globalAlpha = Math.max(0, Math.min(1, a));
    cg.translate(x, y); cg.rotate(rot); cg.scale(sc, sc);
    if (fx.glow > 0) {
      cg.shadowColor = c.type === "text" ? c.color : (c.colors ? c.colors[0] : "#ff3ea5");
      cg.shadowBlur = fx.glow * S * 0.05;
    }
    if (c.type === "text") drawText(c, u, d, W, S);
    else if (c.type === "viz") drawViz(c, W, H);
    else if (c.type === "media") drawMedia(c, u, W, H, S);
    cg.restore();
  }

  function drawText(c, u, d, W, S) {
    const px = (c.size || 72) * S / 1080;
    cg.font = `${c.weight || "800"} ${px}px ${c.font || "system-ui"}`;
    cg.textAlign = "center"; cg.textBaseline = "middle";
    let txt = c.text || "";
    if (c.anim === "pop" && u < 0.3) { const k = u / 0.3; const s = 0.6 + 0.4 * k + Math.sin(k * Math.PI) * 0.12; cg.scale(s, s); }
    if (c.anim === "rise" && u < 0.4) { const k = u / 0.4; cg.translate(0, (1 - k) * px * 0.8); cg.globalAlpha *= k; }
    if (c.anim === "type") { const T = Math.max(0.3, Math.min(d * 0.6, txt.length * 0.045)); txt = txt.slice(0, Math.ceil(txt.length * Math.min(1, u / T))); }
    const lines = [];
    for (const para of txt.split("\n")) {
      let line = "";
      for (const w of para.split(" ")) {
        const test = line ? line + " " + w : w;
        if (cg.measureText(test).width > W * 0.86 && line) { lines.push(line); line = w; } else line = test;
      }
      lines.push(line);
    }
    const lh = px * 1.15, y0 = -((lines.length - 1) * lh) / 2;
    lines.forEach((l, i) => {
      if (c.outline) { cg.lineWidth = px * 0.12; cg.strokeStyle = "rgba(0,0,0,.85)"; cg.lineJoin = "round"; cg.strokeText(l, 0, y0 + i * lh); }
      cg.fillStyle = c.color || "#fff"; cg.fillText(l, 0, y0 + i * lh);
    });
  }

  // Visualizer clips use Infinity's styles, each clip with its own memory (trails, drops).
  const vizStates = new Map();
  function drawViz(c, W, H) {
    let st = vizStates.get(c.id);
    if (!st || st.mode !== c.mode) { st = { mode: c.mode }; vizStates.set(c.id, st); }
    API.renderViz(cg, -W / 2, -H / 2, W, H, c.mode, c.colors || ["#ff3ea5", "#ff8a3d", "#00e5ff"], 1, st, performance.now());
  }

  function drawMedia(c, u, W, H, S) {
    const el = mediaEls.get(c.mediaKey);
    const ready = el && (c.kind === "video" ? el.readyState >= 2 : el.complete && el.naturalWidth);
    if (!ready) {
      cg.fillStyle = "rgba(255,138,61,.15)"; cg.fillRect(-W / 2, -H / 2, W, H);
      cg.fillStyle = "#ff8a3d"; cg.font = `${S * 0.03}px system-ui`; cg.textAlign = "center";
      cg.fillText(el ? "loading…" : `re-add media: ${c.name || ""}`, 0, 0);
      return;
    }
    const iw = el.videoWidth || el.naturalWidth, ih = el.videoHeight || el.naturalHeight;
    const k = c.fit === "contain" ? Math.min(W / iw, H / ih) : Math.max(W / iw, H / ih);
    cg.drawImage(el, (-iw * k) / 2, (-ih * k) / 2, iw * k, ih * k);
  }

  function syncVideos(t) {
    for (const c of P.clips) {
      if (c.type !== "media" || c.kind !== "video") continue;
      const el = mediaEls.get(c.mediaKey);
      if (!el) continue;
      const active = t >= c.start && t < c.start + durOf(c);
      const want = (c.trimIn || 0) + (t - c.start);
      if (active && playing) {
        if (Math.abs(el.currentTime - want) > 0.3) el.currentTime = want;
        if (el.paused) el.play().catch(() => {});
      } else if (active) {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - want) > 0.05) el.currentTime = want;
      }
    }
  }

  // ---------------- export ----------------
  function exportVideo() {
    if (exporting) return;
    if (!window.MediaRecorder || !comp.captureStream) { alert("This window can't record video. Open the page in Chrome or Safari."); return; }
    ensureAudio(); pause(); playhead = 0;
    const stream = comp.captureStream(30);
    streamDest.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
    const types = ["video/mp4;codecs=avc1,mp4a", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
    const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || "";
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: rec.mimeType });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `infinity-${P.format.replace(/[: ]/g, "x")}.${rec.mimeType.includes("mp4") ? "mp4" : "webm"}`;
      a.click();
      exporting = null; paintTools();
    };
    rec.start(250);
    exporting = rec;
    play();
  }

  // ---------------- UI ----------------
  const css = `
  #tl{position:absolute;inset:52px 0 0 0;display:none;flex-direction:column}
  #ss-infinity.tl #tl{display:flex}
  #tl-prev{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:6px}
  #tl-prev canvas{flex:none;border-radius:8px;box-shadow:0 0 0 1px rgba(255,255,255,.08),0 0 30px rgba(255,62,165,.25);background:#010409}
  #tl-panel{height:300px;display:flex;flex-direction:column;border-top:1px solid rgba(255,62,165,.35);background:rgba(1,4,9,.92)}
  #tl-tools{display:flex;flex-wrap:wrap;gap:5px;align-items:center;padding:6px 8px;font:12px system-ui,sans-serif;color:#e8defa}
  #tl-tools button,#tl-tools select,#tl-tools label.b{background:rgba(255,255,255,.07);color:#fff;border:1px solid rgba(255,255,255,.18);border-radius:8px;padding:3px 8px;font:inherit;cursor:pointer}
  #tl-tools button.on{background:linear-gradient(90deg,#ff3ea5,#9d4dff);border-color:transparent}
  #tl-tools .hot{background:linear-gradient(90deg,#ff3ea5,#ff8a3d);border-color:transparent}
  #tl-tools input[type=file]{display:none}
  #tl-time{font:12px ui-monospace,Menlo,monospace;color:#00e5ff;min-width:120px}
  #tl-body{flex:1;min-height:0;display:flex}
  #tl-track{flex:1;min-width:0;position:relative}
  #tl-track canvas{position:absolute;inset:0;width:100%;height:100%}
  #tl-insp{width:270px;overflow-y:auto;border-left:1px solid rgba(255,255,255,.08);padding:8px;font:11px system-ui,sans-serif;color:#d9ccef}
  #tl-insp .r{display:grid;grid-template-columns:78px 1fr 34px;gap:4px;align-items:center;margin:3px 0}
  #tl-insp input[type=range]{width:100%}
  #tl-insp textarea,#tl-insp select,#tl-insp input[type=number]{width:100%;box-sizing:border-box;background:rgba(255,255,255,.07);color:#fff;border:1px solid rgba(255,255,255,.18);border-radius:6px;font:inherit;padding:3px}
  #tl-insp h4{margin:8px 0 2px;color:#ff8ac8;font-size:11px;letter-spacing:.08em}
  #tl-busy{position:absolute;top:60px;left:50%;transform:translateX(-50%);background:#ff2a4a;color:#fff;padding:6px 14px;border-radius:999px;font:700 12px system-ui;display:none;z-index:3}
  #ss-bar .seg{display:inline-flex}#ss-bar .seg button{border-radius:0}#ss-bar .seg button:first-child{border-radius:8px 0 0 8px}#ss-bar .seg button:last-child{border-radius:0 8px 8px 0}
  #ss-bar button.on{background:linear-gradient(90deg,#ff3ea5,#9d4dff)!important;border-color:transparent!important}`;

  let el = {}, tcv, tg;

  function build() {
    const room = document.getElementById("ss-infinity"), stage = document.getElementById("ss-stage"), bar = document.getElementById("ss-bar");
    if (!room || !stage || !bar) return;
    const style = document.createElement("style"); style.textContent = css; document.head.appendChild(style);

    const seg = document.createElement("span");
    seg.className = "seg";
    seg.innerHTML = `<button id="tl-live" class="on">Live</button><button id="tl-tl">Timeline</button>`;
    bar.insertBefore(seg, bar.children[2] || null);
    const setMode = (tl) => {
      API.timelineActive = tl;
      room.classList.toggle("tl", tl);
      seg.children[0].classList.toggle("on", !tl);
      seg.children[1].classList.toggle("on", tl);
      if (!tl && playing) pause();
      if (tl) { resizeTrack(); if (P.songSource === "transcend" && mixDirty) loadTranscendMix(); }
    };
    seg.children[0].onclick = () => setMode(false);
    seg.children[1].onclick = () => setMode(true);

    const box = document.createElement("div");
    box.id = "tl";
    box.innerHTML = `
      <div id="tl-busy"></div>
      <div id="tl-prev"><canvas></canvas></div>
      <div id="tl-panel">
        <div id="tl-tools">
          <button id="tl-play">Play</button><span id="tl-time"></span>
          <button id="tl-mix">Transcend mix</button>
          <label class="b">Load song<input type="file" id="tl-song" accept="audio/*"></label>
          <button id="tl-text">+ Text</button><button id="tl-viz">+ Visualizer</button>
          <label class="b">+ Media<input type="file" id="tl-media" accept="image/*,video/*" multiple></label>
          <label class="b">Import SRT<input type="file" id="tl-srt" accept=".srt,text/plain"></label>
          <button id="tl-split">Split</button><button id="tl-dup">Duplicate</button><button id="tl-del">Delete</button>
          <button id="tl-end" class="hot">Snap to end ⇥</button>
          <button id="tl-mag">Magnet</button>
          <select id="tl-fmt">${Object.keys(FORMATS).map((f) => `<option>${f}</option>`).join("")}</select>
          <label class="b">BG <input type="color" id="tl-bg" style="width:22px;height:16px;border:none;padding:0;background:none"></label>
          <button id="tl-exp" class="hot">Export video</button>
        </div>
        <div id="tl-body"><div id="tl-track"><canvas></canvas></div><div id="tl-insp"></div></div>
      </div>`;
    stage.appendChild(box);
    const $ = (id) => box.querySelector("#tl-" + id);
    ["play", "time", "mix", "song", "text", "viz", "media", "srt", "split", "dup", "del", "end", "mag", "fmt", "bg", "exp", "insp", "busy"].forEach((k) => (el[k] = $(k)));
    comp = $("prev").querySelector("canvas"); cg = comp.getContext("2d");
    tcv = $("track").querySelector("canvas"); tg = tcv.getContext("2d");
    el.fmt.value = P.format; el.bg.value = P.bg;

    el.play.onclick = () => (playing ? pause() : play());
    el.song.onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      ensureAudio();
      try { setSong(await actx.decodeAudioData(await f.arrayBuffer()), f.name); P.songSource = "file"; save(); paintTools(); }
      catch (err) { alert("Couldn't read that audio file: " + err.message); }
      e.target.value = "";
    };
    el.mix.onclick = () => { P.songSource = "transcend"; save(); mixDirty = true; loadTranscendMix(); };
    el.text.onclick = () => addText();
    el.viz.onclick = addViz;
    el.media.onchange = (e) => { [...e.target.files].forEach(addMediaFile); e.target.value = ""; };
    el.srt.onchange = async (e) => { const f = e.target.files[0]; if (f) importSRT(await f.text()); e.target.value = ""; };
    el.split.onclick = splitAtPlayhead;
    el.dup.onclick = duplicate;
    el.del.onclick = del;
    el.end.onclick = snapToEnd;
    el.mag.onclick = () => { P.magnet = !P.magnet; save(); paintTools(); };
    el.fmt.onchange = () => { P.format = el.fmt.value; save(); };
    el.bg.oninput = () => { P.bg = el.bg.value; save(); };
    el.exp.onclick = exportVideo;

    new ResizeObserver(resizeTrack).observe($("track"));
    hookTrack();
    window.addEventListener("keydown", (e) => {
      if (!API.timelineActive || API.ui.view !== "infinity") return;
      const tag = (e.target && e.target.tagName) || "";
      if (["INPUT", "SELECT", "TEXTAREA"].includes(tag)) return;
      if (e.code === "Space") { e.preventDefault(); if (!e.repeat) (playing ? pause() : play()); }
      if ((e.key === "Delete" || e.key === "Backspace") && sel) { e.preventDefault(); del(); }
      if (e.key === "s" || e.key === "S") splitAtPlayhead();
      if (e.key === "e" || e.key === "E") snapToEnd();
    });
    paintTools(); renderInspector();
    requestAnimationFrame(frame);
  }

  let peaks = null, mixDirty = true, mixToken = 0, engineHooked = false;

  // Follow Transcend: reload the mix after each change (Transcend re-measures the mix
  // after every edit, so its "analysis" event means "the mix changed").
  function hookEngine() {
    const e = window.engine;
    if (engineHooked || !e) return;
    engineHooked = true;
    // ...and the other way round: Transcend, Studio or a plug-in window starting the song stops this one.
    e.on("transport", () => { if (e.playing && playing && !exporting) pause(); });
    e.on("stale", () => { mixDirty = true; });     // a song with plug-ins changed: load it again next time
    e.on("analysis", () => {
      mixDirty = true;
      if (P.songSource === "transcend" && API.timelineActive && API.ui.view === "infinity" && !playing) loadTranscendMix();
    });
  }

  async function loadTranscendMix() {
    const e = window.engine;
    if (!e || !e.renderMix || exporting) return;
    ensureAudio();
    const token = ++mixToken;
    if (el.mix) el.mix.textContent = "Loading mix...";
    try {
      const buffer = await e.renderMix(actx);
      if (token !== mixToken || P.songSource !== "transcend") return;
      mixDirty = false;
      if (buffer) setSong(buffer, "Transcend mix", true);
      else { pause(); song = null; peaks = null; }
    } catch (err) {
      console.error("Couldn't load the Transcend mix", err);
    } finally {
      if (token === mixToken && el.mix) el.mix.textContent = "Transcend mix";
      paintTools();
    }
  }

  function setSong(buffer, name, keepPlayhead) {
    const at = playhead, was = keepPlayhead && playing;
    pause();
    song = { buffer, name };
    const d = buffer.getChannelData(0), N = 2000, step = Math.max(1, Math.floor(d.length / N));
    peaks = new Float32Array(N);
    for (let i = 0; i < N; i++) { let p = 0; for (let j = i * step; j < (i + 1) * step && j < d.length; j++) p = Math.max(p, Math.abs(d[j])); peaks[i] = p; }
    playhead = keepPlayhead ? Math.min(at, buffer.duration) : 0; paintTools();
    if (was) play();   // you pressed play while the mix was refreshing: carry on
  }

  function paintTools() {
    if (!el.play) return;
    el.play.textContent = playing ? "Pause" : "Play";
    el.play.classList.toggle("on", playing);
    el.mag.classList.toggle("on", P.magnet);
    if (el.mix) el.mix.classList.toggle("on", P.songSource === "transcend");
    el.busy.style.display = exporting ? "block" : "none";
  }

  // ---------------- inspector ----------------
  function renderInspector() {
    const box = el.insp; if (!box) return;
    const c = sel;
    if (!c) {
      box.innerHTML = `<h4>NOTHING SELECTED</h4><div>Click a clip to edit it.<br><br>
        <b>Space</b> play · <b>S</b> split · <b>E</b> snap to end · <b>Delete</b> remove<br>
        Drag edges to trim. Option-drag ignores the magnet.<br>Ctrl/⌘ + scroll to zoom.</div>`;
      return;
    }
    const rows = [];
    const num = (label, path, min, max, step) => rows.push({ kind: "range", label, path, min, max, step });
    const sel_ = (label, path, opts) => rows.push({ kind: "select", label, path, opts });
    const chk = (label, path) => rows.push({ kind: "check", label, path });
    const head = (t) => rows.push({ kind: "head", t });

    head(c.type === "text" ? "TEXT" : c.type === "viz" ? "VISUALIZER" : "MEDIA · " + (c.name || ""));
    if (c.type === "text") {
      rows.push({ kind: "textarea", path: "text" });
      num("Size", "size", 16, 260, 1);
      rows.push({ kind: "color", label: "Color", path: "color" });
      sel_("Weight", "weight", ["400", "600", "800", "900"]);
      sel_("Font", "font", ["system-ui", "Georgia", "Impact", "Courier New", "Futura", "Avenir Next"]);
      sel_("Animate in", "anim", ["none", "pop", "rise", "type"]);
      chk("Outline", "outline");
    }
    if (c.type === "viz") {
      sel_("Style", "mode", API.STYLES);
      [0, 1, 2].forEach((i) => rows.push({ kind: "color", label: "Color " + (i + 1), path: "colors." + i }));
    }
    if (c.type === "media") sel_("Fit", "fit", ["cover", "contain"]);
    head("TIMING");
    num("Start (s)", "start", 0, Math.max(10, videoEnd()), 0.05);
    if (!c.toEnd) num("Length (s)", "dur", 0.1, Math.max(10, videoEnd()), 0.05);
    chk("Until end", "toEnd");
    sel_("Layer", "layer", ["1", "2", "3", "4"]);
    head("POSITION");
    num("X", "x", 0, 1, 0.01); num("Y", "y", 0, 1, 0.01); num("Scale", "scale", 0.1, 3, 0.01); num("Opacity", "opacity", 0, 1, 0.01);
    head("EFFECTS");
    num("Fade in", "fx.fadeIn", 0, 3, 0.05); num("Fade out", "fx.fadeOut", 0, 3, 0.05);
    num("Zoom", "fx.zoom", -0.6, 0.6, 0.01); num("Drift X", "fx.driftX", -0.5, 0.5, 0.01); num("Drift Y", "fx.driftY", -0.5, 0.5, 0.01);
    num("Shake", "fx.shake", 0, 1, 0.01); chk("Shake on beat", "fx.shakeOnBeat");
    num("Pulse (beat)", "fx.pulse", 0, 1, 0.01); num("Glow", "fx.glow", 0, 1, 0.01);

    const get = (p) => p.split(".").reduce((o, k) => (o == null ? o : o[k]), c);
    const set = (p, v) => { const ks = p.split("."); let o = c; while (ks.length > 1) o = o[ks.shift()]; o[ks[0]] = v; };
    box.innerHTML = "";
    for (const r of rows) {
      if (r.kind === "head") { const h = document.createElement("h4"); h.textContent = r.t; box.appendChild(h); continue; }
      if (r.kind === "textarea") {
        const ta = document.createElement("textarea"); ta.rows = 3; ta.value = get(r.path) || "";
        ta.oninput = () => { set(r.path, ta.value); save(); };
        box.appendChild(ta); continue;
      }
      const row = document.createElement("div"); row.className = "r";
      const lab = document.createElement("span"); lab.textContent = r.label; row.appendChild(lab);
      let inp, out = document.createElement("span");
      if (r.kind === "range") {
        inp = document.createElement("input"); inp.type = "range"; inp.min = r.min; inp.max = r.max; inp.step = r.step;
        inp.value = get(r.path); out.textContent = (+get(r.path)).toFixed(2);
        inp.oninput = () => { set(r.path, parseFloat(inp.value)); out.textContent = (+inp.value).toFixed(2); save(); };
      } else if (r.kind === "select") {
        inp = document.createElement("select");
        r.opts.forEach((o) => { const op = document.createElement("option"); op.textContent = o; inp.appendChild(op); });
        inp.value = String(get(r.path));
        inp.onchange = () => { set(r.path, r.path === "layer" ? +inp.value : inp.value); save(); };
      } else if (r.kind === "check") {
        inp = document.createElement("input"); inp.type = "checkbox"; inp.checked = !!get(r.path);
        inp.onchange = () => {
          if (r.path === "toEnd" && !inp.checked) c.dur = durOf({ ...c, toEnd: true });
          set(r.path, inp.checked); save(); if (r.path === "toEnd") renderInspector();
        };
      } else if (r.kind === "color") {
        inp = document.createElement("input"); inp.type = "color"; inp.value = get(r.path);
        inp.oninput = () => { set(r.path, inp.value); save(); };
      }
      row.appendChild(inp); row.appendChild(out); box.appendChild(row);
    }
  }

  // ---------------- track area ----------------
  function resizeTrack() {
    if (!tcv) return;
    const dpr = window.devicePixelRatio || 1;
    tcv.width = Math.max(1, tcv.clientWidth * dpr); tcv.height = Math.max(1, tcv.clientHeight * dpr);
    tg.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  const xOfT = (t) => GUT + t * P.pxPerSec - P.scrollX;
  const tOfX = (x) => (x - GUT + P.scrollX) / P.pxPerSec;
  const rowY = (layer) => RUL + (LAYERS - layer) * ROW;            // layer 4 on top
  const layerOfY = (y) => Math.min(LAYERS, Math.max(1, LAYERS - Math.floor((y - RUL) / ROW)));

  function hitClip(x, y) {
    for (let i = P.clips.length - 1; i >= 0; i--) {
      const c = P.clips[i], x0 = xOfT(c.start), x1 = xOfT(c.start + durOf(c)), y0 = rowY(c.layer);
      if (x >= x0 && x <= x1 && y >= y0 + 2 && y <= y0 + ROW - 2) {
        return { c, edge: x - x0 < 7 ? "l" : x1 - x < 7 ? "r" : null };
      }
    }
    return null;
  }

  function magnet(t, e, ignore) {
    if (!P.magnet || (e && e.altKey)) return t;
    const cands = [0, playhead, videoEnd()];
    for (const c of P.clips) if (c !== ignore) cands.push(c.start, c.start + durOf(c));
    let best = t, bd = 8 / P.pxPerSec;
    for (const k of cands) if (Math.abs(k - t) < bd) { bd = Math.abs(k - t); best = k; }
    return best;
  }

  function hookTrack() {
    let drag = null;
    const pos = (e) => { const r = tcv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    tcv.addEventListener("pointerdown", (e) => {
      const [x, y] = pos(e);
      tcv.setPointerCapture(e.pointerId);
      if (y < RUL || x < GUT || y > rowY(1) + ROW) { drag = { kind: "scrub" }; seek(tOfX(Math.max(GUT, x))); return; }
      const h = hitClip(x, y);
      if (!h) { sel = null; renderInspector(); drag = { kind: "scrub" }; seek(tOfX(x)); return; }
      sel = h.c; renderInspector();
      const c = h.c;
      if (h.edge === "r") drag = { kind: "r", c };
      else if (h.edge === "l") drag = { kind: "l", c, end: c.start + durOf(c) };
      else drag = { kind: "move", c, grab: tOfX(x) - c.start };
    });
    tcv.addEventListener("pointermove", (e) => {
      const [x, y] = pos(e);
      if (!drag) {
        const h = y > RUL && hitClip(x, y);
        tcv.style.cursor = h ? (h.edge ? "ew-resize" : "grab") : "default";
        return;
      }
      const t = tOfX(x), c = drag.c;
      if (drag.kind === "scrub") { seek(t); return; }
      if (drag.kind === "move") {
        const d = durOf(c);
        let s = Math.max(0, t - drag.grab);
        const sm = magnet(s, e, c), em = magnet(s + d, e, c) - d;
        s = Math.abs(sm - s) <= Math.abs(em - s) ? sm : em;
        c.start = Math.max(0, s);
        c.layer = layerOfY(y);
      } else if (drag.kind === "r") {
        const end = magnet(Math.max(c.start + 0.1, t), e, c);
        c.toEnd = false; c.dur = Math.max(0.1, end - c.start);
      } else if (drag.kind === "l") {
        const s = Math.min(drag.end - 0.1, Math.max(0, magnet(t, e, c)));
        if (c.type === "media") c.trimIn = Math.max(0, (c.trimIn || 0) + (s - c.start));
        if (!c.toEnd) c.dur = drag.end - s;
        c.start = s;
      }
    });
    const up = () => { if (drag && drag.kind !== "scrub") { save(); renderInspector(); } drag = null; };
    tcv.addEventListener("pointerup", up); tcv.addEventListener("pointercancel", up);
    tcv.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const [x] = pos(e), t = tOfX(x);
        P.pxPerSec = Math.min(400, Math.max(4, P.pxPerSec * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
        P.scrollX = Math.max(0, GUT + t * P.pxPerSec - x);
      } else P.scrollX = Math.max(0, P.scrollX + (e.deltaX || e.deltaY));
    }, { passive: false });
  }

  function drawTrack() {
    const w = tcv.clientWidth, h = tcv.clientHeight, end = videoEnd();
    tg.clearRect(0, 0, w, h);
    for (let L = LAYERS; L >= 1; L--) {
      tg.fillStyle = L % 2 ? "rgba(255,255,255,.025)" : "rgba(255,255,255,.045)";
      tg.fillRect(GUT, rowY(L), w, ROW);
    }
    // song row
    const sy = rowY(1) + ROW + 4;
    tg.fillStyle = "rgba(0,229,255,.06)"; tg.fillRect(GUT, sy, w, SONG_ROW);
    if (peaks) {
      tg.fillStyle = "rgba(0,229,255,.55)";
      const x0 = xOfT(0), x1 = xOfT(end);
      for (let px = Math.max(GUT, Math.floor(x0)); px < Math.min(w, x1); px++) {
        const i = Math.floor(((px - x0) / (x1 - x0)) * peaks.length), v = peaks[i] || 0;
        tg.fillRect(px, sy + SONG_ROW / 2 - v * SONG_ROW / 2, 1, Math.max(1, v * SONG_ROW));
      }
    }
    // beyond end
    tg.fillStyle = "rgba(0,0,0,.45)"; tg.fillRect(xOfT(end), RUL, w, h);
    tg.fillStyle = "#ff3ea5"; tg.fillRect(xOfT(end), RUL, 2, h);
    // clips
    tg.font = "11px system-ui"; tg.textBaseline = "middle";
    for (const c of P.clips) {
      const x0 = xOfT(c.start), x1 = xOfT(c.start + durOf(c)), y0 = rowY(c.layer) + 3, ch = ROW - 6;
      if (x1 < GUT || x0 > w) continue;
      tg.fillStyle = COLORS[c.type] + (c === sel ? "ee" : "99");
      rr(tg, x0, y0, Math.max(4, x1 - x0), ch, 6); tg.fill();
      if (c === sel) { tg.strokeStyle = "#fff"; tg.lineWidth = 2; rr(tg, x0, y0, Math.max(4, x1 - x0), ch, 6); tg.stroke(); }
      tg.save(); tg.beginPath(); tg.rect(x0 + 4, y0, Math.max(0, x1 - x0 - 8), ch); tg.clip();
      tg.fillStyle = "#05010b";
      const label = c.type === "text" ? (c.text || "").replace(/\n/g, " ") : c.type === "viz" ? "Visualizer · " + c.mode : c.name || "Media";
      tg.fillText((c.toEnd ? "⇥ " : "") + label, x0 + 6, y0 + ch / 2);
      tg.restore();
    }
    // ruler
    tg.fillStyle = "#0b0614"; tg.fillRect(0, 0, w, RUL);
    tg.fillStyle = "#b9a8d6"; tg.textBaseline = "middle"; tg.textAlign = "left";
    const stepS = P.pxPerSec > 80 ? 0.5 : P.pxPerSec > 25 ? 1 : P.pxPerSec > 10 ? 5 : 10;
    for (let t = Math.floor(tOfX(GUT) / stepS) * stepS; xOfT(t) < w; t += stepS) {
      if (t < 0) continue;
      const x = xOfT(t); tg.fillRect(x, RUL - 6, 1, 6); tg.fillText(fmt(t).replace(/\.0$/, ""), x + 3, 9);
    }
    // gutter
    tg.fillStyle = "#0b0614"; tg.fillRect(0, RUL, GUT, h);
    tg.fillStyle = "#cdbde8";
    for (let L = LAYERS; L >= 1; L--) tg.fillText("Layer " + L, 10, rowY(L) + ROW / 2);
    tg.fillStyle = "#00e5ff"; tg.fillText(song ? (P.songSource === "transcend" ? "♪ Mix" : "♪ Song") : "♪ (no song)", 10, sy + SONG_ROW / 2);
    // playhead
    const px = xOfT(playhead);
    if (px >= GUT) { tg.fillStyle = "#00e5ff"; tg.fillRect(px - 1, 0, 2, h); }
    el.time.textContent = `${fmt(playhead)} / ${fmt(end)}`;
  }
  function rr(g, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  function frame() {
    hookEngine();
    if (playing) {
      playhead = now();
      if (playhead >= videoEnd()) {
        playhead = videoEnd(); pause();
        if (exporting) exporting.stop();
      }
      if (exporting) el.busy.textContent = `Exporting ${Math.round((playhead / videoEnd()) * 100)}% · keep this window open`;
    }
    if (API.timelineActive && API.ui.view === "infinity") {
      syncVideos(playhead);
      render(playhead);
      drawTrack();
    } else if (exporting) render(playhead);
    requestAnimationFrame(frame);
  }

  // Leaving Infinity stops its copy, so it can't play on behind Transcend.
  window.addEventListener("ss-view", (e) => { if (e.detail !== "infinity" && playing && !exporting) pause(); });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
