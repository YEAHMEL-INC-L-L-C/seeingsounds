# The song object

The page (`ui/song.js`) owns the arrangement as one plain object and sends it to the
engine with `engineSetSong(song, heard)` after every edit. The engine
(`EngineController::setSong`) turns beats into samples. Sounds and plug-ins live in the
engine and are referred to by id.

| Field | Meaning |
|---|---|
| `bpm`, `bar` | tempo, beats per bar |
| `master` | master volume in dB |
| `mode`, `pattern` | `"song"` or `"pattern"`, and the pattern in hand |
| `loop` | `{ on, a, b }` in beats |
| `sel` | selected track: live keys play it |
| `tracks[]` | `{ id, kind: "audio" / "inst", name, sound, db, pan, mute, solo, arm, mon, input }`. `sound`: 0 = Vice Keys, else a source id for the sampler. `input`: 0, 1, or 2 = inputs 1+2 |
| `tracks[].chop` | only on a Chopper: `{ bpm, beat (seconds), key (0-11 major, 12-23 minor, -1 none), sync, speed, shift (semitones), vinyl, poly, keys, sel, stems: [vocals, melody, bass, drums] levels, ai, pads[32] }`. `bpm` is null until the sample has been measured. A pad is null or `{ a, b (seconds), st (semitones), sp (speed), db, pan, rev, gate, lock }`. Pad 1 is note 36 |
| `clips[]` | `{ id, track, src, start (beats), off, len, fi, fo (seconds), gain (dB), mute }` |
| `patterns[]` | `{ id, name, bars, notes: [{ id, tr, p, t, d, v }] }`, with times in beats and p = 60 as C5 |
| `blocks[]` | a pattern placed in the song: `{ id, pat, lane, start, len, off, mute }` in beats |

A sound with a `builtIn` id comes from the app's own kit (`soundKit()` in
`engine/Instruments.cpp`), so it has no file. Never rename those ids: songs save them.

`.seeingsounds` files are JSON: the song, where each sound is on disk, and each
plug-in's settings. Recordings are in `Music/Seeing Sounds/Recordings`.
