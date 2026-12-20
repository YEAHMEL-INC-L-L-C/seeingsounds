"""Tests for the enhance engine: directional correctness on synthetic signals.

Mirrors tests/test_mastering.py's approach - known, constructed signals with
a clearly weak/strong/balanced property in one dimension, checked against
the engine's diagnosis and (for apply_proposals) the measured after-effect.
"""
import numpy as np
import pytest
from scipy import signal as sg

import enhance_engine as ee
from mastering_engine import spectrum_bands

SR = 44100


def _tone(freq, seconds, amp, sr=SR):
    t = np.arange(int(sr * seconds)) / sr
    return amp * np.sin(2 * np.pi * freq * t)


def _band_noise(lo, hi, seconds, amp, sr=SR, seed=1):
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(int(sr * seconds))
    sos = sg.butter(4, [lo, hi], btype="band", fs=sr, output="sos")
    x = sg.sosfiltfilt(sos, x)
    return (amp * x / (np.std(x) + 1e-12)).astype(np.float64)


def _stereo(mono):
    return np.stack([mono, mono], axis=1).astype(np.float32)


def _hit_track(hit_every_sec, decay_ms, attack_ms, amp, seconds=8, seed=2):
    """A row of band-limited-noise drum hits with a given attack/decay shape."""
    rng = np.random.default_rng(seed)
    n = int(SR * seconds)
    out = np.zeros(n)
    sos = sg.butter(4, [2000, 9000], btype="band", fs=SR, output="sos")
    noise = sg.sosfiltfilt(sos, rng.standard_normal(n))
    t_local = np.arange(int(SR * 0.25)) / SR
    decay = np.exp(-t_local / (decay_ms / 1000.0))
    ramp = np.clip(t_local / (attack_ms / 1000.0), 0, 1)
    env = decay * ramp
    step = int(SR * hit_every_sec)
    for s in range(0, n - len(env), step):
        out[s:s + len(env)] += amp * env * noise[s:s + len(env)]
    return _stereo(out.astype(np.float32))


def _track_with_sub(sub_amp, mid_amp=0.1, seconds=6, sub_freq=55):
    sig = _tone(sub_freq, seconds, sub_amp) + _band_noise(300, 2000, seconds, mid_amp)
    return _stereo(sig.astype(np.float32))


def _track_with_air(air_amp, mid_amp=0.1, seconds=6):
    sig = _band_noise(300, 2000, seconds, mid_amp) + _band_noise(6000, 12000, seconds, air_amp, seed=5)
    return _stereo(sig.astype(np.float32))


# --------------------------------------------------------------------------- #
# 808 / sub weight
# --------------------------------------------------------------------------- #

def test_weak_sub_proposes_a_boost():
    result = ee._diagnose_sub(*spectrum_bands(_track_with_sub(0.005), SR))
    assert result["within_target"] is False
    assert result["proposal"]["action"] == "peak_eq"
    assert result["proposal"]["gain_db"] > 0


def test_boomy_sub_proposes_a_cut():
    result = ee._diagnose_sub(*spectrum_bands(_track_with_sub(0.08), SR))
    assert result["within_target"] is False
    assert result["proposal"]["gain_db"] < 0


def test_balanced_sub_needs_no_fix():
    result = ee._diagnose_sub(*spectrum_bands(_track_with_sub(0.01), SR))
    assert result["within_target"] is True
    assert result["proposal"] is None


def test_sub_boost_is_bounded():
    # An absurdly quiet sub shouldn't propose an absurd boost.
    sig = _band_noise(300, 2000, 6, 0.1)  # no sub content at all
    result = ee._diagnose_sub(*spectrum_bands(_stereo(sig.astype(np.float32)), SR))
    if result["proposal"]:
        assert abs(result["proposal"]["gain_db"]) <= ee.SUB_MAX_MOVE_DB


# --------------------------------------------------------------------------- #
# Snare / hi-hat transients
# --------------------------------------------------------------------------- #

def test_dull_transient_proposes_a_sharpen():
    result = ee._diagnose_transients(_hit_track(0.5, 80, 15.0, 0.6), SR)
    assert result["skipped"] is False
    assert result["within_target"] is False
    assert result["proposal"]["action"] == "transient_shape"
    assert result["proposal"]["amount_db"] > 0


def test_clicky_transient_proposes_a_soften():
    result = ee._diagnose_transients(_hit_track(0.5, 10, 0.05, 0.9), SR)
    assert result["within_target"] is False
    assert result["proposal"]["amount_db"] < 0


def test_already_sharp_transient_needs_no_fix():
    result = ee._diagnose_transients(_hit_track(0.5, 40, 0.05, 0.6), SR)
    assert result["within_target"] is True
    assert result["proposal"] is None


def test_transient_sharpening_moves_the_measurement_in_the_right_direction():
    track = _hit_track(0.5, 80, 15.0, 0.6)
    before = ee._diagnose_transients(track, SR)
    amount = before["proposal"]["amount_db"]
    shaped = ee._apply_transient_shape(track, SR, ee.TRANSIENT_BAND_HZ, amount)
    after = ee._diagnose_transients(shaped, SR)
    assert after["measured"]["attack_to_tail_db"] > before["measured"]["attack_to_tail_db"]


def test_too_few_hits_is_skipped_not_guessed():
    silence = _stereo(np.zeros(4 * SR, dtype=np.float32))
    result = ee._diagnose_transients(silence, SR)
    assert result["skipped"] is True


# --------------------------------------------------------------------------- #
# Top-end air
# --------------------------------------------------------------------------- #

def test_dull_top_end_proposes_a_boost():
    result = ee._diagnose_air(*spectrum_bands(_track_with_air(0.05), SR))
    assert result["within_target"] is False
    assert result["proposal"]["action"] == "highshelf_eq"
    assert result["proposal"]["gain_db"] > 0


def test_harsh_top_end_proposes_a_cut():
    result = ee._diagnose_air(*spectrum_bands(_track_with_air(0.8), SR))
    assert result["within_target"] is False
    assert result["proposal"]["gain_db"] < 0


def test_balanced_top_end_needs_no_fix():
    result = ee._diagnose_air(*spectrum_bands(_track_with_air(0.3), SR))
    assert result["within_target"] is True
    assert result["proposal"] is None


# --------------------------------------------------------------------------- #
# Vocal categories: honestly not built yet, never silently guessed
# --------------------------------------------------------------------------- #

def test_vocal_categories_are_always_reported_as_not_built():
    report = ee.analyze(_track_with_sub(0.005), SR)
    by_cat = {p["category"]: p for p in report["proposals"]}
    assert by_cat["vocal_pitch"]["skipped"] is True
    assert by_cat["adlib_level"]["skipped"] is True


def test_pitch_and_adlib_stubs_raise_not_implemented():
    with pytest.raises(NotImplementedError):
        ee.detect_pitch_issues(np.zeros(SR), SR, key=None)
    with pytest.raises(NotImplementedError):
        ee.propose_adlib_levels(_stereo(np.zeros(SR, dtype=np.float32)), SR, [], [])


# --------------------------------------------------------------------------- #
# End-to-end: analyze() + apply_proposals()
# --------------------------------------------------------------------------- #

def test_analyze_returns_five_categories():
    report = ee.analyze(_track_with_sub(0.005), SR)
    assert {p["category"] for p in report["proposals"]} == {
        "sub_808", "snare_hats_transient", "hats_air", "vocal_pitch", "adlib_level",
    }


def test_apply_proposals_only_touches_accepted_categories():
    track = _track_with_sub(0.005)  # weak sub only; everything else should read within target or skipped
    report = ee.analyze(track, SR)
    out, apply_report = ee.apply_proposals(track, SR, report["proposals"], accept=[])
    assert apply_report["applied"] == []
    assert np.allclose(out, np.ascontiguousarray(track, dtype=np.float32))


def test_apply_proposals_moves_the_sub_ratio_toward_target():
    track = _track_with_sub(0.005)
    report = ee.analyze(track, SR)
    out, apply_report = ee.apply_proposals(track, SR, report["proposals"], accept=["sub_808"])
    assert apply_report["applied"] == ["sub_808"]
    before_ratio = report["proposals"][0]["measured"]["ratio_db"]
    freqs, levels = spectrum_bands(out, SR)
    after = ee._diagnose_sub(freqs, levels)
    assert abs(after["measured"]["ratio_db"] - 1.0) < abs(before_ratio - 1.0)  # closer to mid-target


def test_apply_proposals_defaults_to_every_out_of_target_proposal():
    track = _track_with_sub(0.005)
    report = ee.analyze(track, SR)
    expected = {p["category"] for p in report["proposals"] if not p.get("skipped") and not p["within_target"]}
    out, apply_report = ee.apply_proposals(track, SR, report["proposals"])
    assert expected  # sanity: this track does have at least one out-of-target category
    assert set(apply_report["applied"]) == expected
