# The Chopper

One sample, 32 pads. Open it with **F3**, or right-click a clip in the playlist and pick **Chop this up**.

1. **Choose a sample.** The app works out its tempo and key. If it counted double or half, press **½** or **×2**.
2. **Find chops** fills the pads with strong hits that don't all sound alike. Press it again for the next set. **Lock** the pads you want to keep.
3. Or cut it yourself: click the waveform (it jumps to the nearest hit), or use **Slice** for even pieces.
4. Play the pads with `1-8`, `Q-I`, `A-K` and `Z-,`, or with a MIDI pad controller (pad 1 is note 36).
5. **Match song** stretches the chops to your tempo without touching the pitch. **- / +** shifts the key without touching the speed. **Vinyl** ties the two together, like an old sampler.
6. **Vocals, Melody, Bass, Drums** mute parts of the sample while it plays. Shift-click to hear one alone.

**Learn** walks you through it.

## Stems

- **Quick split** is always there. It's plain maths, so it's fast and rough. It needs a stereo sample to find a voice.
- **AI stems** are much cleaner. Run `scripts/ss stems-install` once (Mac and Linux). The model runs only on your computer, nothing is uploaded, and the original file is never changed. A split is remembered, so it's only slow the first time.

The models are KUIELab's MDX-Net (Kim et al., 2021). They aren't in this repo; the installer downloads them and checks them.

## How it works

`engine/Chopper.cpp`. Tempo, key and hits are measured, never guessed by AI: the same sample always gives the same answer. Stretching is a phase vocoder that leaves untouched chops exactly as recorded.
