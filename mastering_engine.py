"""Seeing Sounds mastering engine (Phase 1: offline, measured, deterministic).

Reads stereo audio, runs one of three style chains, and returns the mastered
audio with before/after measurements. Every step is plain signal math (filters,
a feed-forward compressor, a look-ahead limiter). No machine learning, no AI
audio. The same file and style always give the same output.

Measurements follow ITU-R BS.1770-4 / EBU R128:
  * integrated loudness (LUFS): K-weighting, 400 ms blocks, absolute and relative gates
  * true peak (dBTP): 4x oversampled
and an averaged spectrum in log-spaced bands for the before/after meter.

Chain order: high-pass -> EQ -> compressor -> soft saturation -> gain to the
target loudness -> look-ahead limiter, repeated until the loudness lands on the
target and the true peak sits under the ceiling.
"""
import io
import math
from dataclasses import dataclass, field

import numpy as np
import soundfile as sf
from scipy import signal
from scipy.ndimage import minimum_filter1d, uniform_filter1d

SILENCE_DB = -120.0
MAX_PRE_GAIN_DB = 30.0
LUFS_TOLERANCE = 0.1
SPECTRUM_BANDS = 48
SPECTRUM_LOW_HZ = 30.0
SPECTRUM_HIGH_HZ = 20000.0


# --------------------------------------------------------------------------- #
# Measurement
# --------------------------------------------------------------------------- #

def _k_weighting_sos(sr):
    """BS.1770 K-weighting (high shelf + high-pass) as second-order sections."""
    f0, gain_db, q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * f0 / sr)
    vh = 10 ** (gain_db / 20)
    vb = vh ** 0.4996667741545416
    a0 = 1 + k / q + k * k
    shelf = [
        [(vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0,
         1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0],
    ]
    f0, q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * f0 / sr)
    a0 = 1 + k / q + k * k
    high_pass = [[1, -2, 1, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]]
    return np.array(shelf + high_pass, dtype=np.float64)


def _db(x, floor=SILENCE_DB):
    return float(max(floor, 20 * math.log10(x))) if x > 0 else floor


def integrated_lufs(audio, sr):
    """Integrated loudness in LUFS (BS.1770-4 with both gates). audio: (n, channels)."""
    channels = audio[:, :2] if audio.shape[1] >= 2 else audio
    block, step = int(round(0.4 * sr)), int(round(0.1 * sr))
    if channels.shape[0] < block:
        pad = np.zeros((block - channels.shape[0], channels.shape[1]), dtype=channels.dtype)
        channels = np.vstack([channels, pad])
    weighted = signal.sosfilt(_k_weighting_sos(sr), channels.astype(np.float64), axis=0)
    cumulative = np.vstack([np.zeros((1, weighted.shape[1])), np.cumsum(weighted ** 2, axis=0)])
    starts = np.arange(0, weighted.shape[0] - block + 1, step)
    mean_sq = (cumulative[starts + block] - cumulative[starts]) / block  # (blocks, channels)
    power = mean_sq.sum(axis=1)  # channel weights are 1.0 for left and right
    with np.errstate(divide="ignore"):
        loudness = -0.691 + 10 * np.log10(power)
    keep = loudness > -70.0
    if not keep.any():
        return SILENCE_DB
    relative_gate = -0.691 + 10 * math.log10(power[keep].mean()) - 10.0
    keep &= loudness > relative_gate
    if not keep.any():
        return SILENCE_DB
    return float(-0.691 + 10 * math.log10(power[keep].mean()))


TP_CHUNK = 1 << 20
TP_PAD = 512


def true_peak_db(audio, sr):
    """True peak in dBTP: the highest sample after 8x oversampling (4x at 96 kHz and up).

    BS.1770 asks for at least 4x. Measured against 16x, 4x can read up to about
    0.05 dB low on dense, limited material, so this uses 8x. Long files are
    processed in overlapping chunks to keep memory flat.
    """
    factor = 8 if sr < 96000 else 4
    n = audio.shape[0]
    peak = float(np.max(np.abs(audio))) if n else 0.0
    for ch in range(audio.shape[1]):
        x = audio[:, ch].astype(np.float32)
        for start in range(0, n, TP_CHUNK):
            lo, hi = max(0, start - TP_PAD), min(n, start + TP_CHUNK + TP_PAD)
            up = signal.resample_poly(x[lo:hi], factor, 1)
            keep = up[(start - lo) * factor:(min(n, start + TP_CHUNK) - lo) * factor]
            if keep.size:
                peak = max(peak, float(np.max(np.abs(keep))))
    return _db(peak)


def sample_peak_db(audio):
    return _db(float(np.max(np.abs(audio)))) if audio.size else SILENCE_DB


def spectrum_bands(audio, sr, bands=SPECTRUM_BANDS):
    """Average spectrum of the mono mix, in dB, over log-spaced bands.

    Returns (centers_hz, levels_db). Levels are mean power density per band, so
    two files measured this way can be drawn on one chart.
    """
    mono = audio.mean(axis=1)
    freqs, psd = signal.welch(mono, fs=sr, nperseg=min(8192, max(256, mono.shape[0])), noverlap=None)
    top = min(SPECTRUM_HIGH_HZ, sr / 2)
    edges = np.geomspace(SPECTRUM_LOW_HZ, top, bands + 1)
    centers, levels = [], []
    for lo, hi in zip(edges[:-1], edges[1:]):
        in_band = (freqs >= lo) & (freqs < hi)
        if in_band.any():
            power = float(psd[in_band].mean())
        else:  # band narrower than one FFT bin: interpolate
            power = float(np.interp(math.sqrt(lo * hi), freqs, psd))
        centers.append(round(math.sqrt(lo * hi), 1))
        levels.append(round(10 * math.log10(power + 1e-20), 2))
    return centers, levels


def measure(audio, sr):
    return {
        "lufs": round(integrated_lufs(audio, sr), 2),
        "true_peak_db": round(true_peak_db(audio, sr), 2),
        "sample_peak_db": round(sample_peak_db(audio), 2),
    }


# --------------------------------------------------------------------------- #
# Building blocks
# --------------------------------------------------------------------------- #

def _rbj(kind, sr, freq, gain_db=0.0, q=0.7071):
    """Biquad (RBJ cookbook) as one second-order section."""
    a_lin = 10 ** (gain_db / 40)
    w0 = 2 * math.pi * min(freq, sr * 0.45) / sr
    cos_w, sin_w = math.cos(w0), math.sin(w0)
    alpha = sin_w / (2 * q)
    if kind == "peak":
        b = [1 + alpha * a_lin, -2 * cos_w, 1 - alpha * a_lin]
        a = [1 + alpha / a_lin, -2 * cos_w, 1 - alpha / a_lin]
    elif kind == "lowshelf":
        s = 2 * math.sqrt(a_lin) * alpha
        b = [a_lin * ((a_lin + 1) - (a_lin - 1) * cos_w + s),
             2 * a_lin * ((a_lin - 1) - (a_lin + 1) * cos_w),
             a_lin * ((a_lin + 1) - (a_lin - 1) * cos_w - s)]
        a = [(a_lin + 1) + (a_lin - 1) * cos_w + s,
             -2 * ((a_lin - 1) + (a_lin + 1) * cos_w),
             (a_lin + 1) + (a_lin - 1) * cos_w - s]
    elif kind == "highshelf":
        s = 2 * math.sqrt(a_lin) * alpha
        b = [a_lin * ((a_lin + 1) + (a_lin - 1) * cos_w + s),
             -2 * a_lin * ((a_lin - 1) + (a_lin + 1) * cos_w),
             a_lin * ((a_lin + 1) + (a_lin - 1) * cos_w - s)]
        a = [(a_lin + 1) - (a_lin - 1) * cos_w + s,
             2 * ((a_lin - 1) - (a_lin + 1) * cos_w),
             (a_lin + 1) - (a_lin - 1) * cos_w - s]
    else:
        raise ValueError(f"unknown filter kind: {kind}")
    return np.array([b[0] / a[0], b[1] / a[0], b[2] / a[0], 1.0, a[1] / a[0], a[2] / a[0]])


def apply_eq(audio, sr, highpass_hz, bands):
    """High-pass plus a list of (kind, freq, gain_db, q) bands."""
    sections = []
    if highpass_hz:
        sections.extend(signal.butter(2, highpass_hz, btype="high", fs=sr, output="sos"))
    sections.extend(_rbj(kind, sr, freq, gain, q) for kind, freq, gain, q in bands)
    if not sections:
        return audio
    return signal.sosfilt(np.array(sections), audio.astype(np.float64), axis=0).astype(np.float32)


def compress(audio, sr, threshold_db, ratio, attack_ms, release_ms, knee_db):
    """Linked-stereo feed-forward compressor, detected and smoothed at 1 kHz.

    Gain is computed per millisecond (not per sample) and interpolated, which
    keeps the loop short and the result smooth. Returns (audio, max_reduction_db).
    """
    hop = max(1, sr // 1000)
    n = audio.shape[0]
    frames = n // hop + 1
    padded = np.zeros((frames * hop, audio.shape[1]), dtype=np.float32)
    padded[:n] = audio
    rms = np.sqrt((padded.reshape(frames, hop, -1) ** 2).mean(axis=1)).max(axis=1)
    level = 20 * np.log10(np.maximum(rms, 1e-9))

    over = level - threshold_db
    slope = 1.0 / ratio - 1.0
    reduction = np.where(
        2 * over < -knee_db, 0.0,
        np.where(2 * np.abs(over) <= knee_db, slope * (over + knee_db / 2) ** 2 / (2 * knee_db), slope * over),
    )
    attack = math.exp(-1.0 / max(attack_ms, 0.1))
    release = math.exp(-1.0 / max(release_ms, 0.1))
    smooth = np.empty_like(reduction)
    state = 0.0
    for i, target in enumerate(reduction):
        coeff = attack if target < state else release
        state = coeff * state + (1 - coeff) * target
        smooth[i] = state

    centers = (np.arange(frames) + 0.5) * hop
    gain_db = np.interp(np.arange(n), centers, smooth)
    return (audio * (10 ** (gain_db / 20))[:, None]).astype(np.float32), float(-smooth.min())


def soft_saturate(audio, drive):
    """Gentle tanh saturation scaled to the track's own peak, at 2x oversampling.

    Small signals pass at unity; only the loudest parts bend. Oversampling keeps
    the added harmonics from folding back as aliasing.
    """
    peak = float(np.max(np.abs(audio)))
    if drive <= 0 or peak <= 0:
        return audio
    up = signal.resample_poly(audio, 2, 1, axis=0)
    shaped = peak * np.tanh(drive * up / peak) / drive
    return signal.resample_poly(shaped, 1, 2, axis=0)[: audio.shape[0]].astype(np.float32)


def limit(audio, sr, ceiling_db, lookahead_ms):
    """Look-ahead peak limiter. The output never exceeds the ceiling (sample peak).

    The gain curve is the minimum needed at each sample, widened by a sliding
    minimum over the look-ahead window, then smoothed by two box filters whose
    combined width fits inside that window. That smoothing can only raise the
    gain where a wider-than-needed minimum already protected it, so every peak
    stays under the ceiling. Returns (audio, max_reduction_db).
    """
    ceiling = 10 ** (ceiling_db / 20)
    peak = np.abs(audio).max(axis=1)
    needed = np.minimum(1.0, ceiling / np.maximum(peak, 1e-12))
    width = max(3, int(sr * lookahead_ms / 1000) | 1)  # odd
    widened = minimum_filter1d(needed, size=2 * width - 1, mode="nearest")
    half = (width + 1) // 2
    smooth = uniform_filter1d(uniform_filter1d(widened, size=half, mode="nearest"), size=half, mode="nearest")
    smooth = np.minimum(smooth, needed)  # guard against float rounding
    out = (audio * smooth[:, None]).astype(np.float32)
    return out, float(-20 * math.log10(max(smooth.min(), 1e-6)))


# --------------------------------------------------------------------------- #
# Styles
# --------------------------------------------------------------------------- #

@dataclass(frozen=True)
class Style:
    key: str
    label: str
    blurb: str
    target_lufs: float
    ceiling_dbtp: float
    highpass_hz: float
    eq: tuple = field(default_factory=tuple)  # (kind, freq_hz, gain_db, q)
    comp: tuple = (-20.0, 2.0, 30.0, 200.0, 8.0)  # threshold, ratio, attack ms, release ms, knee
    saturation: float = 0.0
    lookahead_ms: float = 10.0


STYLES = {
    "clean": Style(
        key="clean", label="Clean",
        blurb="Transparent. Gentle glue, a little air, plenty of dynamics. Streaming-safe at -13 LUFS.",
        target_lufs=-13.0, ceiling_dbtp=-1.2, highpass_hz=25,
        eq=(("peak", 300, -1.0, 0.9), ("highshelf", 10000, 2.5, 0.7)),
        comp=(-20.0, 1.8, 30.0, 200.0, 8.0), saturation=0.0, lookahead_ms=10.0,
    ),
    "loud": Style(
        key="loud", label="Loud",
        blurb="Competitive level at -9 LUFS. Tighter dynamics, brighter top, light saturation.",
        target_lufs=-9.0, ceiling_dbtp=-1.0, highpass_hz=25,
        eq=(("lowshelf", 80, 1.5, 0.7), ("peak", 350, -1.5, 1.0), ("highshelf", 8000, 2.5, 0.7)),
        comp=(-22.0, 2.5, 15.0, 120.0, 6.0), saturation=1.2, lookahead_ms=15.0,
    ),
    "knock": Style(
        key="knock", label="808 Knock",
        blurb="Low end that hits. Sub weight, scooped mud, slow attack so kicks keep their punch. -10 LUFS.",
        target_lufs=-10.0, ceiling_dbtp=-1.0, highpass_hz=22,
        eq=(("lowshelf", 60, 2.5, 0.7), ("peak", 90, 1.5, 1.2), ("peak", 250, -2.0, 1.0),
            ("peak", 3500, 1.5, 0.8), ("highshelf", 10000, 1.5, 0.7)),
        comp=(-20.0, 2.2, 40.0, 150.0, 6.0), saturation=0.8, lookahead_ms=22.0,
    ),
}


def style_list():
    return [{"key": s.key, "label": s.label, "blurb": s.blurb,
             "target_lufs": s.target_lufs, "ceiling_dbtp": s.ceiling_dbtp} for s in STYLES.values()]


# --------------------------------------------------------------------------- #
# Mastering
# --------------------------------------------------------------------------- #

def master(audio, sr, style_key):
    """Master (n, channels) float audio. Returns (mastered, report).

    The report holds before/after measurements, the spectrum of each, and what
    the chain did (gain applied, compressor and limiter reduction).
    """
    if style_key not in STYLES:
        raise ValueError(f"Unknown style '{style_key}'. Choose one of: {', '.join(STYLES)}.")
    style = STYLES[style_key]
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    if audio.ndim == 1:
        audio = audio[:, None]
    if audio.shape[0] < sr // 2:
        raise ValueError("This track is shorter than half a second.")

    before = measure(audio, sr)
    if before["lufs"] <= SILENCE_DB or before["sample_peak_db"] <= -90:
        raise ValueError("This track is silent, so there is nothing to master.")
    before_freqs, before_spec = spectrum_bands(audio, sr)

    shaped = apply_eq(audio, sr, style.highpass_hz, style.eq)
    shaped, comp_reduction = compress(shaped, sr, *style.comp)
    shaped = soft_saturate(shaped, style.saturation)

    # Find the input gain that lands the limited result on the target loudness.
    gain_db = style.target_lufs - integrated_lufs(shaped, sr)
    ceiling = style.ceiling_dbtp
    out, limiter_reduction = shaped, 0.0
    for _ in range(8):
        gain_db = float(np.clip(gain_db, -MAX_PRE_GAIN_DB, MAX_PRE_GAIN_DB))
        out, limiter_reduction = limit(shaped * np.float32(10 ** (gain_db / 20)), sr, ceiling, style.lookahead_ms)
        error = style.target_lufs - integrated_lufs(out, sr)
        tp_excess = true_peak_db(out, sr) - style.ceiling_dbtp
        if tp_excess > 0.0:
            ceiling -= tp_excess + 0.02  # inter-sample peaks: pull the limiter ceiling down
            continue
        if abs(error) <= LUFS_TOLERANCE or gain_db >= MAX_PRE_GAIN_DB:
            break
        gain_db += error
    leftover = true_peak_db(out, sr) - style.ceiling_dbtp
    if leftover > 0.0:  # never hand back a file over its ceiling
        out = (out * np.float32(10 ** (-(leftover + 0.02) / 20))).astype(np.float32)
    after = measure(out, sr)
    after_freqs, after_spec = spectrum_bands(out, sr)

    report = {
        "style": {"key": style.key, "label": style.label, "target_lufs": style.target_lufs,
                  "ceiling_dbtp": style.ceiling_dbtp},
        "sample_rate": sr,
        "channels": int(audio.shape[1]),
        "duration_sec": round(audio.shape[0] / sr, 2),
        "before": before,
        "after": after,
        "chain": {
            "input_gain_db": round(gain_db, 2),
            "compressor_max_reduction_db": round(comp_reduction, 2),
            "limiter_max_reduction_db": round(limiter_reduction, 2),
        },
        "spectrum": {"freqs_hz": before_freqs, "before_db": before_spec, "after_db": after_spec},
        "within_target": bool(abs(after["lufs"] - style.target_lufs) <= 0.3
                              and after["true_peak_db"] <= style.ceiling_dbtp + 0.05),
    }
    return out, report


# --------------------------------------------------------------------------- #
# File I/O
# --------------------------------------------------------------------------- #

OUTPUT_FORMATS = {"pcm24": "PCM_24", "float32": "FLOAT"}


def read_audio(path):
    """Read an audio file as (n, channels) float32 at its own sample rate.

    More than two channels keep only the first two (left and right).
    """
    audio, sr = sf.read(path, dtype="float32", always_2d=True)
    return audio[:, :2], int(sr)


def encode_wav(audio, sr, fmt):
    """Encode as a WAV file: 24-bit integer ('pcm24') or 32-bit float ('float32')."""
    if fmt not in OUTPUT_FORMATS:
        raise ValueError(f"Unknown format '{fmt}'. Choose one of: {', '.join(OUTPUT_FORMATS)}.")
    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV", subtype=OUTPUT_FORMATS[fmt])
    return buf.getvalue()
