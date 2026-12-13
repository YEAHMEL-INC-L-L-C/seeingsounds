# Seeing Sounds

**See exactly what you hear.**

Seeing Sounds started as a song by [YeahMel](https://yeahmel.com), produced by Stoic Beats. It grew into a brand, and now into software: tools that measure what is happening in a track and turn those measurements into visuals an artist controls.

> Status: early development, built in the open. Expect things to change.

## Principles

- **Math first.** Visuals are driven by measurements of the audio, and the numbers have to add up.
- **No AI-generated or AI-edited audio.** Making, performing, and producing the music belongs to the artist and their DAW, always.
- **AI-generated visuals, on the artist's direction.** Seeing Sounds can generate images and video for a track's visuals when the artist describes what they want. Asking for a detailed image or video is direction, not a shortcut — it isn't treated as lesser than drawing it by hand. Illustration, filmography, and hand-made visual art remain, to their maker, the highest form of visual art there is; that respect doesn't change.
- **Lyrics stay the artist's own words.** Seeing Sounds never generates or completes lyrics verbatim. It can offer quick suggestions — rhyme schemes, wordplay, timing, emphasis, delivery — but the words that get written, recorded, and released are the artist's alone. See [PROJECT_RECORD.md](PROJECT_RECORD.md) for how that feature is gated.
- **The artist decides.** The software measures and suggests. Creative judgment — what actually ships — stays human.

The full product definition is in [PROJECT_RECORD.md](PROJECT_RECORD.md).

## What is in this repository

### Audio math engine

[`math_engine.py`](math_engine.py) reads an audio file and prints a JSON report:

- Sample rate and duration
- Estimated tempo (BPM) and onset count
- Dominant pitch class and a 12-note chroma profile
- Four equal sections with start, end, and duration
- An integrity check that the section and phrase durations add up to the track length within 1 ms

It also reports a deeper analysis under `detailed`:

- Estimated key (Krumhansl-Kessler profiles) with a match score and the runner-up key
- A beat grid at the measured tempo: beats, downbeats, bars, and how close the onsets land to it
- Four-bar phrases cut on downbeats, each tagged build, release, arc, or steady
- A tension curve made from energy (50%), brightness (30%), and onset density (20%)
- Per-section energy, brightness, tension, onsets per second, and main note

The TypeScript engine in `src/engine/` gives the same numbers.

```
python math_engine.py path/to/track.wav
```

### Local web app

A browser app for the math engine. Drop in a track, or use the built-in 92 BPM sample, and see:

- Tempo, onset count, dominant pitch, and the integrity check
- Key, beat grid, how tightly the hits land on the beat, and the tension peak
- An energy, brightness, and tension timeline with beat, phrase, and onset markers and the four sections. Click to jump playback there.
- Phrase cards (build, release, arc, steady) and per-section detail
- The 12-note chroma profile
- A downloadable JSON report

It also shows a 60 fps visualizer drawn from the track (a pulsing orb, vocal ring, drips and sparkles in the logo's colors) and exports it as a video, up to 1080p at 60 fps with stereo audio, ending on a "Powered by Seeing Sounds / YeahMel" card. Videos can be shared from phones or downloaded.

Uploads can be mono or stereo WAV at 16, 24 or 32-bit, FLAC, MP3 and more, of any length. On the web, the Python server analyzes them; in the desktop and iOS app, or offline, the same engines run on the device.

```
npm install
npm run dev
```

Then open http://localhost:3000.

### Mastering studio (Phase 1)

The **Master** tab masters a finished mix, measured end to end. Drop in a track, pick a style, and get:

- Three styles: **Clean** (-13 LUFS, -1.2 dBTP), **Loud** (-9 LUFS, -1.0 dBTP) and **808 Knock** (-10 LUFS, -1.0 dBTP)
- Before and after loudness (LUFS, ITU-R BS.1770), true peak (dBTP, 8x oversampled) and average spectrum
- An A/B player that switches between your original and the master in place, with optional loudness matching
- A download as a 24-bit or 32-bit float WAV

[`mastering_engine.py`](mastering_engine.py) is plain signal math: high-pass, EQ, a feed-forward compressor, light saturation, and a look-ahead limiter, looped until the loudness hits the target and the true peak sits under the ceiling. No machine learning, and the same file and style always give the same result. The meters are checked against ffmpeg's EBU R128 filter in `tests/test_mastering.py`.

Mastering runs on the Python server, so in development start it next to the web app: `hypercorn api.main:app --bind 127.0.0.1:8080`. Phase 2 adds reference matching and sliders; Phase 3 brings it into the CLAP/VST plug-in.

### Web app on Google Cloud Run

The web version runs as one container on Google Cloud Run: a FastAPI server that runs the Python engines and serves the interface, scaling to zero when idle. See [docs/cloud-run.md](docs/cloud-run.md) for deployment, upload limits and costs.

### Desktop and iOS app

The same app ships as a desktop app (macOS, Windows, Linux) and an iOS app through [Tauri](https://v2.tauri.app). See [docs/desktop-and-ios.md](docs/desktop-and-ios.md) for the tools to install and the build steps.

### ZEAL cover visualizer

[`visualizer/`](visualizer/) animates the layered cover art for ZEAL, YeahMel's 14-track mixtape, in time with a track. The crown hops on the kick, the mouth opens with the vocal, the flames flicker with the highs, and the collage borders sway with the overall energy. It exports MP4 in 16:9, 9:16, and square.

Setup, options, and the full list of what drives each movement are in [visualizer/README.md](visualizer/README.md).

Artwork and music are not included in this repository.

## Getting started

You need Node.js 20 or newer for the web app, and Python 3 for the Python tools. The visualizer also needs ffmpeg.

```
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pip install -r visualizer/requirements.txt
```

On Windows, activate the environment with `.venv\Scripts\activate`.

## Roadmap

- [x] Product definition and technical plan
- [x] Deterministic audio math engine
- [x] Offline cover visualizer for ZEAL (16:9, 9:16, square)
- [x] Deeper analysis: key, beat grid, phrasing, tension and release
- [x] Local web app: upload a track and see the analysis
- [x] Mastering studio, Phase 1: three styles, measured before/after, A/B, WAV download
- [ ] Mastering studio, Phase 2: reference matching and sliders
- [ ] Editable rules that map sound to color, motion, and type
- [ ] First public demo

## About the creator

Built by **YeahMel** (Melvin Gregory King), an independent hip-hop artist and creative entrepreneur from the Cleveland, Ohio area. The goal is to give independent artists the same quality of tools and knowledge that larger industry players have. The community around the music is called The Zealots.

## Contributing

Ideas and feedback are welcome. Open an issue to share a suggestion or report a problem.

## License

No license has been chosen yet, so all rights are reserved. The ZEAL artwork and music are not part of this repository.
