#!/usr/bin/env python3
"""Seeing Sounds AI stem splitter. Runs on this computer only: no audio leaves it.

    python stems.py MODELS_FOLDER INPUT.wav OUTPUT_FOLDER

Reads a 24-bit 44.1 kHz stereo WAV and writes vocals.wav, bass.wav and drums.wav next to
each other in OUTPUT_FOLDER. Melody is whatever is left, which the app works out itself.
Prints "progress 0.42" lines as it goes. The app starts this; scripts/ss stems-install
sets it up. The models are KUIELab's MDX-Net (Kim et al., 2021), run with ONNX Runtime.
"""
import os
import sys
import wave

import numpy as np

RATE, HOP, BINS, FRAMES = 44100, 1024, 2048, 512
FFT = {"vocals": 6144, "drums": 4096, "bass": 16384}      # what each model was trained on


def read(path):
    with wave.open(path) as w:
        if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (2, 3, RATE):
            raise SystemExit("needs a 24-bit 44.1 kHz stereo WAV")
        raw = np.frombuffer(w.readframes(w.getnframes()), np.uint8).reshape(-1, 3)
    wide = np.zeros((len(raw), 4), np.uint8)
    wide[:, 1:] = raw
    return (wide.view("<i4").reshape(-1, 2) / 2147483648.0).astype(np.float32).T


def write(path, audio):
    whole = np.clip(np.rint(audio.T * 8388607.0), -8388608, 8388607).astype("<i4")
    with wave.open(path + ".part", "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(3)
        w.setframerate(RATE)
        w.writeframes(whole.reshape(-1, 1).view(np.uint8)[:, :3].tobytes())
    os.replace(path + ".part", path)


def split(session, mix, n_fft, tell):
    chunk, trim = HOP * (FRAMES - 1), n_fft // 2
    keep = chunk - 2 * trim
    window = np.hanning(n_fft + 1)[:-1].astype(np.float32)
    length = mix.shape[1]
    # Neighbouring chunks overlap and fade into each other, so their edges can't be heard.
    overlap = keep // 7
    ramp = (np.arange(keep) + 1) / overlap
    fade = np.minimum(1, np.minimum(ramp, ramp[::-1])).astype(np.float32)
    out, weight = np.zeros_like(mix), np.zeros(length, np.float32)
    starts = range(-overlap, length, keep - overlap)
    padded = np.pad(mix, ((0, 0), (trim + keep, trim + 2 * keep)))
    norm = np.zeros(chunk + n_fft, np.float32)
    for f in range(FRAMES):
        norm[f * HOP:f * HOP + n_fft] += window ** 2
    for done, start in enumerate(starts):
        piece = padded[:, start + keep:start + keep + chunk]
        x = np.pad(piece, ((0, 0), (n_fft // 2, n_fft // 2)), mode="reflect")
        frames = np.lib.stride_tricks.sliding_window_view(x, n_fft, axis=1)[:, ::HOP] * window
        spec = np.fft.rfft(frames, axis=2)[:, :, :BINS].transpose(0, 2, 1)          # channel, bin, frame
        put = np.stack([spec[0].real, spec[0].imag, spec[1].real, spec[1].imag])[None].astype(np.float32)
        got = session.run(None, {"input": put})[0][0]
        full = np.zeros((2, FRAMES, n_fft // 2 + 1), np.complex64)
        full[0, :, :BINS] = (got[0] + 1j * got[1]).T
        full[1, :, :BINS] = (got[2] + 1j * got[3]).T
        back = np.fft.irfft(full, n_fft, axis=2).astype(np.float32) * window
        y = np.zeros((2, chunk + n_fft), np.float32)
        for f in range(FRAMES):
            y[:, f * HOP:f * HOP + n_fft] += back[:, f]
        y = (y / np.maximum(norm, 1e-8))[:, n_fft // 2 + trim:n_fft // 2 + trim + keep]
        a, b = max(0, start), min(length, start + keep)
        if b > a:
            out[:, a:b] += y[:, a - start:b - start] * fade[a - start:b - start]
            weight[a:b] += fade[a - start:b - start]
        tell((done + 1) / len(starts))
    return out / np.maximum(weight, 1e-8)


def main():
    import onnxruntime as ort
    if hasattr(os, "nice"):
        os.nice(10)                                                                # the song you're playing comes first
    models, source, folder = sys.argv[1:4]
    mix = read(source)
    options = ort.SessionOptions()
    options.log_severity_level = 3
    options.intra_op_num_threads = max(1, (os.cpu_count() or 2) - 1)               # leave a core for the music
    names = list(FFT)
    for i, name in enumerate(names):
        session = ort.InferenceSession(os.path.join(models, f"kuielab_a_{name}.onnx"), options, providers=["CPUExecutionProvider"])
        stem = split(session, mix, FFT[name], lambda p: print(f"progress {(i + p) / len(names):.4f}", flush=True))
        write(os.path.join(folder, name + ".wav"), stem)
    print("done", flush=True)


if __name__ == "__main__":
    main()
