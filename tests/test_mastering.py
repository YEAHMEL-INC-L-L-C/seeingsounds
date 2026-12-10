"""Tests for the mastering engine and the /api/master endpoint.

The loudness and true-peak meters are checked against closed-form values and,
when available, ffmpeg's EBU R128 filter as an independent reference.
"""
import base64
import io
import json
import re
import shutil
import subprocess

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

import mastering_engine as me
from api import main

SR = 44100


def music_like(seconds=8, seed=3):
    """Kick-and-chord test signal, stereo, quiet like an unmastered mix."""
    rng = np.random.default_rng(seed)
    t = np.arange(int(SR * seconds)) / SR
    beat = 60 / 109
    drums = np.zeros_like(t)
    for k in range(int(t[-1] / beat)):
        s = int(k * beat * SR)
        n = min(int(0.4 * SR), len(t) - s)
        tt = np.arange(n) / SR
        drums[s:s + n] += 0.8 * np.sin(2 * np.pi * (55 + 90 * np.exp(-tt * 30)) * tt) * np.exp(-tt * 9)
    chord = sum(np.sin(2 * np.pi * f * t) for f in (233.1, 293.7, 349.2, 466.2)) * 0.06
    left = drums + chord + 0.01 * rng.standard_normal(len(t))
    right = drums * 0.9 + chord * 1.1 + 0.01 * rng.standard_normal(len(t))
    return (np.stack([left, right], 1) * 0.5).astype(np.float32)


@pytest.fixture(scope="module")
def track():
    return music_like()


def test_lufs_of_a_stereo_sine_matches_the_standard():
    # 1 kHz sine at -20 dBFS peak in both channels. K-weighting is ~+0.7 dB at 1 kHz,
    # two channels add 3.01 dB, and a sine's mean square is half its peak squared.
    t = np.arange(SR * 6) / SR
    tone = (10 ** (-20 / 20) * np.sin(2 * np.pi * 1000 * t)).astype(np.float32)
    got = me.integrated_lufs(np.stack([tone, tone], 1), SR)
    assert got == pytest.approx(-0.691 + 10 * np.log10(2 * 0.5 * 10 ** (-40 / 20)) + 0.69, abs=0.1)


def test_true_peak_sees_intersample_peaks():
    # Two samples of equal height straddling a zero crossing: the real peak sits between them.
    x = np.zeros((SR, 2), dtype=np.float32)
    x[1000, :] = 0.7
    x[1001, :] = 0.7
    assert me.sample_peak_db(x) == pytest.approx(20 * np.log10(0.7), abs=0.01)
    assert me.true_peak_db(x, SR) > me.sample_peak_db(x) + 0.5


def test_true_peak_chunks_match_a_single_pass(monkeypatch, track):
    whole = me.true_peak_db(track, SR)
    monkeypatch.setattr(me, "TP_CHUNK", 5000)
    assert me.true_peak_db(track, SR) == pytest.approx(whole, abs=0.001)


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg is the independent reference")
def test_meters_agree_with_ffmpeg_ebur128(tmp_path, track):
    path = tmp_path / "t.wav"
    sf.write(path, track, SR, subtype="FLOAT")
    out = subprocess.run(["ffmpeg", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
                         capture_output=True, text=True).stderr
    summary = out[out.rfind("Summary"):]
    ref_lufs = float(re.search(r"I:\s+(-?[\d.]+) LUFS", summary).group(1))
    ref_tp = float(re.search(r"Peak:\s+(-?[\d.]+) dBFS", summary).group(1))
    assert me.integrated_lufs(track, SR) == pytest.approx(ref_lufs, abs=0.1)
    assert me.true_peak_db(track, SR) == pytest.approx(ref_tp, abs=0.15)


@pytest.mark.parametrize("key", list(me.STYLES))
def test_each_style_hits_its_target_and_ceiling(track, key):
    out, report = me.master(track, SR, key)
    style = me.STYLES[key]
    assert out.shape == track.shape and np.isfinite(out).all()
    assert report["after"]["lufs"] == pytest.approx(style.target_lufs, abs=0.3)
    assert report["after"]["true_peak_db"] <= style.ceiling_dbtp + 0.05
    assert report["within_target"] is True
    # the report's numbers describe the returned audio, not just the chain's intent
    assert me.integrated_lufs(out, SR) == pytest.approx(report["after"]["lufs"], abs=0.01)
    assert report["before"]["lufs"] < report["after"]["lufs"]


def test_mastering_is_deterministic(track):
    a, _ = me.master(track, SR, "loud")
    b, _ = me.master(track, SR, "loud")
    assert np.array_equal(a, b)


def test_limiter_never_passes_its_ceiling():
    rng = np.random.default_rng(1)
    x = (rng.standard_normal((SR * 2, 2)) * 0.8).astype(np.float32)
    out, reduction = me.limit(x, SR, -1.0, 10.0)
    assert np.abs(out).max() <= 10 ** (-1.0 / 20) + 1e-6
    assert reduction > 0


def test_mono_stays_mono(track):
    out, report = me.master(track[:, :1], SR, "clean")
    assert out.shape[1] == 1 and report["channels"] == 1


def test_spectrum_has_matching_before_and_after_bands(track):
    _, report = me.master(track, SR, "knock")
    spec = report["spectrum"]
    assert len(spec["freqs_hz"]) == len(spec["before_db"]) == len(spec["after_db"]) == me.SPECTRUM_BANDS
    assert spec["freqs_hz"] == sorted(spec["freqs_hz"])


def test_silence_and_short_audio_are_rejected():
    with pytest.raises(ValueError, match="silent"):
        me.master(np.zeros((SR * 2, 2), dtype=np.float32), SR, "clean")
    with pytest.raises(ValueError, match="shorter"):
        me.master(np.ones((100, 2), dtype=np.float32) * 0.1, SR, "clean")
    with pytest.raises(ValueError, match="Unknown style"):
        me.master(music_like(2), SR, "nope")


# ---- API ------------------------------------------------------------------ #

@pytest.fixture(scope="module")
def client():
    return TestClient(main.app)


def wav_bytes(audio, subtype="PCM_16"):
    buf = io.BytesIO()
    sf.write(buf, audio, SR, format="WAV", subtype=subtype)
    return buf.getvalue()


def post_master(client, body, **params):
    return client.post("/api/master", content=body, params=params, headers={"Content-Type": "audio/wav"})


def test_styles_endpoint_lists_all_styles(client):
    data = client.get("/api/master/styles").json()
    assert [s["key"] for s in data["styles"]] == list(me.STYLES)
    assert data["formats"] == ["pcm24", "float32"]


@pytest.mark.parametrize("fmt,subtype", [("pcm24", "PCM_24"), ("float32", "FLOAT")])
def test_master_returns_wav_in_the_requested_format_and_a_report(client, track, fmt, subtype):
    res = post_master(client, wav_bytes(track), style="clean", format=fmt, filename="My Song (v2).wav")
    assert res.status_code == 200, res.text
    info = sf.info(io.BytesIO(res.content))
    assert info.subtype == subtype and info.samplerate == SR and info.channels == 2
    report = json.loads(res.headers["x-master-report"])
    assert report["style"]["key"] == "clean" and report["format"] == fmt and report["within_target"]
    assert res.headers["content-disposition"] == 'attachment; filename="My_Song_v2_clean.wav"'
    # the file that comes back measures what the report says
    out, _ = sf.read(io.BytesIO(res.content), dtype="float32", always_2d=True)
    assert me.integrated_lufs(out, SR) == pytest.approx(report["after"]["lufs"], abs=0.05)


def test_master_rejects_bad_input(client, track):
    assert post_master(client, wav_bytes(track), style="nope").status_code == 400
    assert post_master(client, wav_bytes(track), format="mp3").status_code == 400
    assert post_master(client, b"").status_code == 400
    assert post_master(client, b"not audio at all").status_code == 400
    silent = post_master(client, wav_bytes(np.zeros((SR * 2, 2), dtype=np.float32)))
    assert silent.status_code == 400 and "silent" in silent.json()["error"]
