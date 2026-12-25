# Seeing Sounds desktop

Source for the **Seeing Sounds** desktop app, built with JUCE. It runs on macOS, Windows and Linux. This branch is the desktop app; `main` is the web version.

*Hear it in Transcend. See it in Infinity.*

- **Transcend** (audio): Moody Midnight Purple
- **Infinity** (visuals): Deep Gloss Black

## Quick start (terminal)

```bash
scripts/ss setup       # first time on Linux: tools, LV2 plug-ins, build
scripts/ss doctor      # check tools
scripts/ss build       # Release build
scripts/ss run         # the app (live-reloads ui/ on every save)
scripts/ss play a.wav b.wav   # play files through the native engine
scripts/ss test        # engine checks
scripts/ss stems-install   # the Chopper's AI stem splitter (optional, runs offline)
scripts/ss plugins     # LV2/VST3 plug-ins the engine can host
```

Windows: every push to this branch builds `Seeing-Sounds-Windows.zip` on GitHub (Actions tab), after the engine checks and a self test pass. See [docs/WINDOWS.md](docs/WINDOWS.md).

The Chopper turns one sample into 32 pads: [docs/CHOPPER.md](docs/CHOPPER.md).

Linux setup, LV2 plug-ins and low-latency beat making: [docs/LINUX.md](docs/LINUX.md).

Code is AGPL. Music, beats, stems, lyrics and renders never go in this repo.
