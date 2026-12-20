# Seeing Sounds on Linux

*Hear it in Transcend. See it in Infinity.* Now on Linux too.

This is the terminal-only guide for building and running the Seeing Sounds
desktop app on Linux, hosting LV2 plug-ins, and editing the UI live with nano
or vim. It's tested against **Linux Mint 22.3 (Ubuntu 24.04 base)**, x86_64,
running in VMware with PipeWire 1.0.5. The same `scripts/ss` helper works on
macOS too.

The source is the same on both machines. Linux and the Mac stay in sync
through this git repo: commit on one, `git pull` on the other, rebuild.

---

## 1. Get the project

```bash
cd ~ && git clone --recurse-submodules --shallow-submodules https://github.com/YEAHMEL-INC-L-L-C/YeahMelMasteringLab.git && cd YeahMelMasteringLab
```

JUCE 9.0.7 comes along as a git submodule (`external/JUCE`), pinned to the same
commit the Mac uses. The repo is private, so git asks you to sign in to GitHub. Use your GitHub
username, and a personal access token as the password.

## 2. Build dependencies (one time)

These come from JUCE's own Linux dependency list (`docs/Linux Dependencies.md`
in JUCE), plus the build tools and PipeWire's JACK bridge:

```bash
sudo apt update && sudo apt install -y build-essential clang cmake ninja-build pkg-config git curl python3 libasound2-dev libjack-jackd2-dev pipewire-jack ladspa-sdk libcurl4-openssl-dev libfreetype-dev libfontconfig1-dev libx11-dev libxcomposite-dev libxcursor-dev libxext-dev libxinerama-dev libxrandr-dev libxrender-dev libxi-dev libwebkit2gtk-4.1-dev libegl-dev libglu1-mesa-dev mesa-common-dev
```

`libwebkit2gtk-4.1-dev` is what lets the JUCE window show the web UI (on the Mac,
that's WKWebView). Check everything is in place:

```bash
scripts/ss doctor
```

## 3. Free LV2 plug-ins

```bash
scripts/ss lv2-install
```

That installs a starter pack aimed at making beats. All of these are free and in
the Ubuntu 24.04 archive:

| Package | What it is |
|---|---|
| `avldrums.lv2` | Sampled acoustic drum kit (MIDI in) |
| `geonkick` | Percussion synth: kicks, snares, hats |
| `zynaddsubfx-lv2` | Deep synth |
| `calf-plugins` | Monosynth, organ, compressors, EQ, delay |
| `lsp-plugins-lv2` | Pro EQs, compressors, limiters, sampler |
| `x42-plugins` | Meters, EQ, limiter, MIDI tools |
| `zam-plugins` | Mastering compressor, EQ, saturation |
| `dragonfly-reverb-lv2` | Rooms, halls, plates |
| `mda-lv2`, `swh-lv2`, `eq10q` | Classic synths and effects, parametric EQ |
| `lilv-utils` | `lv2ls`, which lists what's installed |

```bash
scripts/ss lv2                 # what's installed (lv2ls)
scripts/ss plugins             # what the Seeing Sounds engine can host
scripts/ss plugins --load      # also test-load every one (a couple of minutes)
scripts/ss plugins --load --only "Black Pearl" --seconds 1
```

`--load` creates each plug-in and runs it on silence for a quarter-second of real
time. Each one runs in its own process, so a plug-in that crashes shows up as
`CRASHED` and the scan keeps going.

JUCE looks for LV2 plug-ins in `~/.lv2`, `/usr/local/lib/lv2` and
`/usr/lib/lv2`, plus anything listed in `$LV2_PATH`. The apt packages install
into `/usr/lib/lv2`, so JUCE finds them without any setup.

Known problem plug-ins with JUCE 9.0.7:

- **Stereo DJ X-Fade** (x42) crashes. It labels its inputs in a way JUCE's LV2
  host doesn't handle, and JUCE leaves two of its ports unconnected. See
  [upstream/juce-lv2-duplicate-designation.md](upstream/juce-lv2-duplicate-designation.md).
- **AVL drum kits** load their samples in the background. If one is removed less
  than a second after it's added, it crashes. Left loaded, as in normal use, it
  works.

Some plug-ins draw their own windows with GTK rather than plain X11. JUCE's LV2
host can only embed X11 windows, so for those plug-ins you may get JUCE's
generic slider panel instead of their own look. The sound is the same.

## 4. Build

```bash
scripts/ss build          # the Seeing Sounds app
scripts/ss build host     # JUCE's AudioPluginHost (good for testing plug-ins)
```

Release builds, using 2 compile jobs so the VM doesn't run out of memory. The
first app build takes about 5 to 10 minutes in the VM; after that, only changed
files rebuild. AudioPluginHost takes longer the first time (15 minutes or more in
the VM), because JUCE builds it with link-time optimisation.
Use `SS_JOBS=3 scripts/ss build` if you give the VM more RAM.

## 5. Live UI editing (no GUI editors)

Terminal 1:
```bash
scripts/ss run
```
Terminal 2:
```bash
nano ui/style.css
```

The app reads `ui/` straight from the project folder and watches it. Every save
shows up in the JUCE window within half a second. Saving a `.css` file swaps the
styles without reloading the page, so Infinity and the piano roll keep their state.
Saving anything else reloads the page. Set `SEEING_SOUNDS_LIVE=0` to turn this off.

To preview the UI in a normal browser (where Web Audio mic recording works), run
`scripts/ss ui` and open `http://127.0.0.1:3000`. It live-reloads the same way.

## 6. Making beats with low latency

### The Seeing Sounds engine

The app has its own native audio engine: tracks, transport, mixer, WAV export
and the loudness / true-peak / spectrogram measurements, running on the sound
card instead of in the web page. In the app window the page drives it through
`ui/engine-native.js`; in a normal browser (`scripts/ss ui`) the page falls back
to Web Audio, so you can still edit the design there. **Add audio** opens the
system file dialog. Dropped files are copied into
`~/.config/Seeing Sounds/Imported/` (on a Mac,
`~/Library/Application Support/Seeing Sounds/Imported/`) and loaded from there.

You can also drive the engine from the terminal:

```bash
scripts/ss play -l drums.wav bass.wav     # play files together through JACK
scripts/ss render drums.wav bass.wav -o mix.wav   # 24-bit, 48 kHz, no sound card
scripts/ss analyse master.wav             # LUFS, loudness range, true peak
scripts/ss test                           # the engine's own checks
```

`ss play` prints the device and its latency, for example:

```
device: JACK / system
        48000 Hz, 128 frames = 2.67 ms per buffer, output latency 8.00 ms
```

It reads WAV, AIFF, FLAC, Ogg and MP3, and converts other sample rates
(44.1 kHz, 96 kHz) to the device rate with a high-quality resampler. `ss test`
should end with `0 failed`.

On Linux the first run picks JACK whenever a JACK server is up, and `ss run`
and `ss play` always start one through PipeWire's JACK bridge. The device the
app last used is saved in `~/.config/Seeing Sounds/audio-device.xml` (on a Mac, `~/Library/Application Support/Seeing Sounds/`). Delete
that file to go back to the default.

### LV2 instruments in AudioPluginHost

Until the engine can play LV2 instruments (step 4), play them in JUCE's
AudioPluginHost:

```bash
scripts/ss build host
scripts/ss run host -l
```

In AudioPluginHost, right-click the graph to add a plug-in (for example
**Black Pearl Drumkit** or **Geonkick**), wire **MIDI Input** to it and its
outputs to **Audio Output**. Open **Options > Change the Audio Device Settings**,
choose **JACK**, and play with a MIDI keyboard or the on-screen keys.

JUCE leaves JACK switched off by default, so `ss build host` turns it on. If you
built the host before December 16, 2026, delete the old build first so the
setting takes: `rm -rf build/plugin-host && scripts/ss build host`.

`-l` runs it through PipeWire's JACK bridge (`pw-jack`) with a 128-frame buffer
at 48 kHz, about 2.7 ms per buffer. `scripts/ss run -l` and `scripts/ss play -l`
do the same for Seeing Sounds.

- Crackles or dropouts? Raise the buffer: `SS_QUANTUM=256 scripts/ss run host -l`.
- In VMware, 128 to 256 frames is realistic. Real hardware can go lower.
- This is set up for programming drums and synths, not for tracking vocals.

**How the sound flows.** LV2 plug-ins run inside the native JUCE engine.
Sounds made in the web page itself (Web Audio) don't pass through them. To play
LV2 instruments from the piano roll, the UI sends notes to the engine, and the
engine runs the plug-in chain. That's the job of the Transcend Patcher, the
node graph built on JUCE's AudioProcessorGraph.

## Daily loop

```bash
git pull && git submodule update --init && scripts/ss build && scripts/ss run
```

Edit, save, commit, push. Then `git pull && scripts/ss build` on the Mac.

## What never goes in this repo

Music: songs, beats, stems, bounces, MIDI, lyrics (`.srt` / `.lrc`) and video
renders. `.gitignore` blocks the usual file types. Keep them on your drive. The
code is AGPL; the art is yours.
