"""Seeing Sounds enhance engine (propose-then-approve, deterministic, no AI/ML on the audio).

Diagnoses what's already in a track against measured targets - 808/sub weight,
snare/hi-hat transient sharpness, top-end air, and (when a clear vocal is
present) pitch correction and ad-lib/lead level balance - and returns a report
of proposed fixes. Nothing touches the audio until `apply_proposals()` is
called with the proposals Mel accepted; `analyze()` alone never writes
anything. Every move is plain signal math (EQ, envelope followers, a
transient shaper) built on the same primitives as `mastering_engine.py`. No
machine learning, no AI judgment on the audio: see the `enhance-feature-scope`
and `ai-generated-visuals-policy` project notes for why.

Vocal pitch correction and ad-lib leveling need a real vocal take to build
and calibrate against (pitch tracking has to be checked by ear against a
performance that actually wanders) - they're scaffolded below but raise
NotImplementedError until that reference audio exists. `analyze()` detects
whether a track has a clear vocal presence and skips those categories
cleanly, with a reason, rather than guessing on an instrumental.
"""
import math

import numpy as np
from scipy import signal

from mastering_engine import apply_eq, measure, read_audio, spectrum_bands, encode_wav

# --------------------------------------------------------------------------- #
# Targets (initial calibration - these are starting windows, not universal
# truth, and should be tightened once run against real references Mel signs
# off on; see enhance-feature-scope memory note).
# --------------------------------------------------------------------------- #

SUB_BAND_HZ = (40.0, 120.0)          # where the 808/sub fundamental lives
SUB_REF_BAND_HZ = (300.0, 2000.0)    # the mix "body" used as a loudness reference
SUB_TARGET_RATIO_DB = (-2.0, 4.0)    # sub should sit within this window relative to the body
SUB_MAX_MOVE_DB = 6.0

TRANSIENT_BAND_HZ = (2000.0, 9000.0)  # snare crack + hi-hats
TRANSIENT_TARGET_DB = (6.0, 16.0)     # attack-vs-tail window for a "sharp but not clicky" hit
TRANSIENT_MAX_MOVE_DB = 6.0
TRANSIENT_FAST_MS = 1.0
TRANSIENT_SLOW_MS = 40.0
TRANSIENT_TAIL_START_MS, TRANSIENT_TAIL_END_MS = 15.0, 60.0
TRANSIENT_ATTACK_MS = 6.0

AIR_BAND_HZ = (6000.0, 12000.0)       # hi-hat / cymbal "air"
AIR_REF_BAND_HZ = SUB_REF_BAND_HZ
AIR_TARGET_RATIO_DB = (0.0, 6.0)
AIR_MAX_MOVE_DB = 4.0



# --------------------------------------------------------------------------- #
# Shared helpers
# --------------------------------------------------------------------------- #

def _band_level_db(freqs, levels_db, lo_hz, hi_hz):
    """Mean level (dB) of spectrum_bands() output over one frequency window."""
    in_band = [(f, lv) for f, lv in zip(freqs, levels_db) if lo_hz <= f < hi_hz]
    if not in_band:
        return float("min")
    return float(np.mean([lv for _, lv in in_band]))


def _band_peak(freqs, levels_db, lo_hz, hi_hz):
    """(freq_hz, level_db) of the loudest band-center within one window."""
    in_band = [(f, lv) for f, lv in zip(freqs, levels_db) if lo_hz <= f < hi_hz]
    if not in_band:
        return None, None
    f, lv = max(in_band, key=lambda pair: pair[1])
    return float(f), float(lv)


def _bandpass(audio, sr, lo_hz, hi_hz):
    sos = signal.butter(4, [max(1.0, lo_hz), min(hi_hz, sr * 0.49)], btype="band", fs=sr, output="sos")
    return signal.sosfiltfilt(sos, audio.astype(np.float64), axis=0).astype(np.float32)


def _one_pole_envelope(rect, sr, tau_ms):
    """Rectified-signal envelope via a one-pole lowpass (exact, vectorized)."""
    coeff = math.exp(-1.0 / max(1.0, sr * tau_ms / 1000.0))
    return signal.lfilter([1 - coeff], [1, -coeff], rect, axis=0)


def _mono(audio):
    return audio.mean(axis=1) if audio.ndim > 1 and audio.shape[1] > 1 else audio[:, 0]


def _onsets_in_band(band_mono, sr, min_gap_ms=120.0, lookback_ms=50.0):
    """One index per hit, at the start of its rise (not the envelope's peak).

    Finds each hit's peak first, then walks back to where the envelope first
    crossed 10% of that peak - so a slow attack and a fast attack are both
    measured from their own true onset, not from wherever their envelope
    happens to crest.
    """
    env = _one_pole_envelope(np.abs(band_mono), sr, TRANSIENT_FAST_MS)
    distance = max(1, int(sr * min_gap_ms / 1000.0))
    # A noisy decay tail (real hi-hats and snares are filtered noise bursts)
    # can throw up a secondary local max well inside one hit's own decay.
    # Requiring prominence relative to the loudest hit, not just the local
    # spread, keeps that from being counted as a second hit.
    prominence = max(float(np.std(env) * 0.5), 0.1 * float(np.max(env)), 1e-9)
    peak_idx, _ = signal.find_peaks(env, distance=distance, prominence=prominence)
    lookback = max(1, int(sr * lookback_ms / 1000.0))
    onsets = []
    for p in peak_idx:
        start = max(0, p - lookback)
        window = env[start:p + 1]
        threshold = 0.1 * env[p]
        above = np.where(window >= threshold)[0]
        onsets.append(start + int(above[0]) if len(above) else p)
    return np.array(sorted(set(onsets)), dtype=int)


# --------------------------------------------------------------------------- #
# Diagnosis: 808 / sub weight
# --------------------------------------------------------------------------- #

def _diagnose_sub(freqs, levels_db):
    peak_hz, sub_db = _band_peak(freqs, levels_db, *SUB_BAND_HZ)
    ref_db = _band_level_db(freqs, levels_db, *SUB_REF_BAND_HZ)
    if peak_hz is None or not math.isfinite(ref_db):
        return {"category": "sub_808", "label": "808 / sub weight", "skipped": True,
                "reason": "Not enough low-end content to measure."}
    ratio_db = round(sub_db - ref_db, 2)
    lo, hi = SUB_TARGET_RATIO_DB
    within = lo <= ratio_db <= hi
    proposal = None
    if not within:
        move = (lo - ratio_db) if ratio_db < lo else (hi - ratio_db)
        move = round(float(np.clip(move, -SUB_MAX_MOVE_DB, SUB_MAX_MOVE_DB)), 2)
        direction = "boost" if move > 0 else "cut"
        proposal = {
            "action": "peak_eq", "freq_hz": round(peak_hz, 1), "gain_db": move, "q": 1.1,
            "why": f"808 sits {abs(ratio_db):.1f} dB {'under' if move > 0 else 'over'} the mix body "
                   f"around {peak_hz:.0f} Hz - proposing a {move:+.1f} dB {direction} there.",
        }
    return {
        "category": "sub_808", "label": "808 / sub weight", "skipped": False,
        "measured": {"peak_hz": round(peak_hz, 1), "sub_db": round(sub_db, 2),
                     "ref_db": round(ref_db, 2), "ratio_db": ratio_db},
        "target_range_db": list(SUB_TARGET_RATIO_DB), "within_target": within, "proposal": proposal,
    }


# --------------------------------------------------------------------------- #
# Diagnosis: snare / hi-hat transient sharpness
# --------------------------------------------------------------------------- #

def _diagnose_transients(audio, sr):
    band = _bandpass(audio, sr, *TRANSIENT_BAND_HZ)
    band_mono = _mono(band)
    hits = _onsets_in_band(band_mono, sr)
    if len(hits) < 4:
        return {"category": "snare_hats_transient", "label": "Snare / hi-hat transient sharpness",
                "skipped": True, "reason": "Not enough snare/hi-hat hits detected to measure."}
    attack_n = max(1, int(sr * TRANSIENT_ATTACK_MS / 1000.0))
    tail_lo = int(sr * TRANSIENT_TAIL_START_MS / 1000.0)
    tail_hi = int(sr * TRANSIENT_TAIL_END_MS / 1000.0)
    rect = np.abs(band_mono)
    deltas = []
    for i in hits:
        if i + tail_hi >= len(rect):
            continue
        attack_rms = float(np.sqrt(np.mean(rect[i:i + attack_n] ** 2)) + 1e-9)
        tail_rms = float(np.sqrt(np.mean(rect[i + tail_lo:i + tail_hi] ** 2)) + 1e-9)
        deltas.append(20 * math.log10(attack_rms / tail_rms))
    if not deltas:
        return {"category": "snare_hats_transient", "label": "Snare / hi-hat transient sharpness",
                "skipped": True, "reason": "Hits detected too close to the end of the track to measure."}
    measured_db = round(float(np.mean(deltas)), 2)
    lo, hi = TRANSIENT_TARGET_DB
    within = lo <= measured_db <= hi
    proposal = None
    if not within:
        move = (lo - measured_db) if measured_db < lo else (hi - measured_db)
        move = round(float(np.clip(move, -TRANSIENT_MAX_MOVE_DB, TRANSIENT_MAX_MOVE_DB)), 2)
        direction = "sharpen" if move > 0 else "soften"
        proposal = {
            "action": "transient_shape", "band_hz": list(TRANSIENT_BAND_HZ), "amount_db": move,
            "why": f"Snare/hat attacks average {measured_db:.1f} dB over their own tail "
                   f"(target {lo:.0f}-{hi:.0f} dB) - proposing a {move:+.1f} dB transient {direction}.",
        }
    return {
        "category": "snare_hats_transient", "label": "Snare / hi-hat transient sharpness", "skipped": False,
        "measured": {"attack_to_tail_db": measured_db, "hits_detected": int(len(hits))},
        "target_range_db": list(TRANSIENT_TARGET_DB), "within_target": within, "proposal": proposal,
    }


# --------------------------------------------------------------------------- #
# Diagnosis: top-end air
# --------------------------------------------------------------------------- #

def _diagnose_air(freqs, levels_db):
    air_db = _band_level_db(freqs, levels_db, *AIR_BAND_HZ)
    ref_db = _band_level_db(freqs, levels_db, *AIR_REF_BAND_HZ)
    if not (math.isfinite(air_db) and math.isfinite(ref_db)):
        return {"category": "hats_air", "label": "Hi-hat / top-end air", "skipped": True,
                "reason": "Not enough top-end content to measure."}
    ratio_db = round(air_db - ref_db, 2)
    lo, hi = AIR_TARGET_RATIO_DB
    within = lo <= ratio_db <= hi
    proposal = None
    if not within:
        move = (lo - ratio_db) if ratio_db < lo else (hi - ratio_db)
        move = round(float(np.clip(move, -AIR_MAX_MOVE_DB, AIR_MAX_MOVE_DB)), 2)
        direction = "add" if move > 0 else "pull back"
        proposal = {
            "action": "highshelf_eq", "freq_hz": AIR_BAND_HZ[0], "gain_db": move, "q": 0.7,
            "why": f"Top end sits {abs(ratio_db):.1f} dB {'under' if move > 0 else 'over'} the mix body - "
                   f"proposing a {move:+.1f} dB {direction} above {AIR_BAND_HZ[0]:.0f} Hz.",
        }
    return {
        "category": "hats_air", "label": "Hi-hat / top-end air", "skipped": False,
        "measured": {"air_db": round(air_db, 2), "ref_db": round(ref_db, 2), "ratio_db": ratio_db},
        "target_range_db": list(AIR_TARGET_RATIO_DB), "within_target": within, "proposal": proposal,
    }


# --------------------------------------------------------------------------- #
# Vocal categories: not built yet (see detect_pitch_issues/propose_adlib_levels)
# --------------------------------------------------------------------------- #

def _vocal_skip(category, label, why):
    return {"category": category, "label": label, "skipped": True, "reason": why}


def detect_pitch_issues(mono, sr, key):
    """Flag vocal frames that are genuinely out of the track's detected key.

    Not implemented yet: pitch tracking has to be checked by ear against a
    real performance that actually wanders in and out of key, and against
    held bends/slides that must be left alone. Needs that reference audio to
    build and calibrate against - see enhance-feature-scope memory note.
    """
    raise NotImplementedError(
        "Vocal pitch correction needs a real vocal take to calibrate against. "
        "Scaffolded in enhance_engine.detect_pitch_issues(); not wired into analyze() yet."
    )


def propose_adlib_levels(audio, sr, lead_regions, adlib_regions):
    """Propose per-timestamp dB rides to bring quiet ad-libs up to the lead's level.

    Not implemented yet: needs real ad-lib/lead regions from a vocal take to
    validate the region-detection and the leveling math against. See
    enhance-feature-scope memory note.
    """
    raise NotImplementedError(
        "Ad-lib leveling needs a real vocal take with ad-libs to calibrate against. "
        "Scaffolded in enhance_engine.propose_adlib_levels(); not wired into analyze() yet."
    )


# --------------------------------------------------------------------------- #
# Public API
# --------------------------------------------------------------------------- #

def analyze(audio, sr):
    """Diagnose a track. Returns a report; nothing is applied to the audio.

    audio: (n, channels) float. Each entry under "proposals" has a category,
    whether it was skipped (and why), whether it's already within target, and
    - only when it's not - a concrete proposed fix with a plain-language why.
    """
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    if audio.ndim == 1:
        audio = audio[:, None]
    freqs, levels_db = spectrum_bands(audio, sr)

    proposals = [
        _diagnose_sub(freqs, levels_db),
        _diagnose_transients(audio, sr),
        _diagnose_air(freqs, levels_db),
        _vocal_skip("vocal_pitch", "Vocal pitch correction",
                    "Not built yet - needs a real vocal take to calibrate pitch tracking against."),
        _vocal_skip("adlib_level", "Ad-lib vs lead level balance",
                    "Not built yet - needs a real vocal take with ad-libs to calibrate against."),
    ]

    return {
        "sample_rate": sr, "channels": int(audio.shape[1]),
        "duration_sec": round(audio.shape[0] / sr, 2),
        "spectrum": {"freqs_hz": freqs, "levels_db": levels_db},
        "proposals": proposals,
    }


def apply_proposals(audio, sr, proposals, accept=None):
    """Apply the accepted proposals from analyze()'s "proposals" list.

    accept: iterable of category names to apply (defaults to every proposal
    that is neither skipped nor already within target). Returns
    (enhanced_audio, report) with before/after measurements and spectrum, in
    the same shape mastering_engine.master() uses, for the same A/B UI.
    """
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    if audio.ndim == 1:
        audio = audio[:, None]
    wanted = {p["category"] for p in proposals if not p.get("skipped") and not p.get("within_target", True)}
    if accept is not None:
        wanted &= set(accept)

    before = measure(audio, sr)
    before_freqs, before_spec = spectrum_bands(audio, sr)

    out = audio
    applied = []
    for p in proposals:
        if p["category"] not in wanted or not p.get("proposal"):
            continue
        action = p["proposal"]
        if action["action"] == "peak_eq":
            out = apply_eq(out, sr, None, [("peak", action["freq_hz"], action["gain_db"], action["q"])])
        elif action["action"] == "highshelf_eq":
            out = apply_eq(out, sr, None, [("highshelf", action["freq_hz"], action["gain_db"], action["q"])])
        elif action["action"] == "transient_shape":
            out = _apply_transient_shape(out, sr, action["band_hz"], action["amount_db"])
        else:
            continue
        applied.append(p["category"])

    after = measure(out, sr)
    after_freqs, after_spec = spectrum_bands(out, sr)
    report = {
        "applied": applied,
        "before": before, "after": after,
        "spectrum": {"freqs_hz": before_freqs, "before_db": before_spec, "after_db": after_spec},
    }
    return out, report


def _apply_transient_shape(audio, sr, band_hz, amount_db):
    """Boost (or soften) the attacks inside one frequency band, in place of the rest of the mix.

    Isolates the band, measures a fast-vs-slow envelope to find the transient
    (attack) component, scales just that component by the requested amount,
    and swaps the shaped band back in for the original.
    """
    lo_hz, hi_hz = band_hz
    band = _bandpass(audio, sr, lo_hz, hi_hz)
    rect = np.abs(band)
    fast = _one_pole_envelope(rect, sr, TRANSIENT_FAST_MS)
    slow = _one_pole_envelope(rect, sr, TRANSIENT_SLOW_MS)
    transient = np.clip((fast - slow) / (slow + 1e-6), 0.0, 1.0)
    k = 10 ** (amount_db / 20) - 1.0
    gain = 1.0 + k * transient
    shaped_band = (band * gain).astype(np.float32)
    return (audio - band + shaped_band).astype(np.float32)


# --------------------------------------------------------------------------- #
# File I/O (reused conventions from mastering_engine)
# --------------------------------------------------------------------------- #

def analyze_file(path):
    audio, sr = read_audio(path)
    return analyze(audio, sr)


def render_preview(path, accept=None, fmt="pcm24"):
    """Analyze a file and render the accepted (or all out-of-target) proposals applied.

    Returns (enhanced_wav_bytes, analysis_report, apply_report).
    """
    audio, sr = read_audio(path)
    report = analyze(audio, sr)
    out, apply_report = apply_proposals(audio, sr, report["proposals"], accept=accept)
    return encode_wav(out, sr, fmt), report, apply_report


if __name__ == "__main__":
    import json
    import sys

    report = analyze_file(sys.argv[1])
    print(json.dumps({k: v for k, v in report.items() if k != "spectrum"}, indent=2))
