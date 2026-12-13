"""Tests for ai_provider.py.

No network calls: the Gemini client is mocked so these tests run offline
and cost nothing. They check that the request is built correctly (system
instruction, schema, and the measurements passed through unmodified) and
that a well-formed response is parsed back into a dict.
"""
import json
from unittest.mock import MagicMock, patch

import ai_provider as ap


SAMPLE_MEASUREMENTS = {
    "tempo_bpm": 92,
    "key": "C minor",
    "sections": [
        {"index": 0, "energy": 0.3, "brightness": 0.4, "tension": 0.2},
        {"index": 1, "energy": 0.7, "brightness": 0.6, "tension": 0.8},
    ],
}

SAMPLE_RESPONSE = {
    "themes": ["perseverance"],
    "narrative_arc": "A slow build from doubt to resolve.",
    "sections": [],
    "phrases": [],
    "insufficient_data_note": "",
}


def test_build_prompt_includes_lyrics_and_measurements():
    prompt = ap.build_prompt("verse one\nverse two", SAMPLE_MEASUREMENTS)

    assert "verse one" in prompt
    assert "verse two" in prompt
    assert json.dumps(SAMPLE_MEASUREMENTS, indent=2) in prompt


def test_get_song_meaning_feedback_sends_schema_and_system_instruction():
    mock_interaction = MagicMock()
    mock_interaction.output_text = json.dumps(SAMPLE_RESPONSE)

    mock_client = MagicMock()
    mock_client.interactions.create.return_value = mock_interaction

    with patch.dict("os.environ", {"GEMINI_API_KEY": "test-key"}):
        with patch("ai_provider.genai.Client", return_value=mock_client):
            ap._client = None  # reset the module-level cache between tests
            result = ap.get_song_meaning_feedback("some lyrics", SAMPLE_MEASUREMENTS)

    assert result == SAMPLE_RESPONSE

    _, kwargs = mock_client.interactions.create.call_args
    assert kwargs["model"] == ap.MODEL
    assert kwargs["system_instruction"] == ap.SYSTEM_INSTRUCTION
    assert kwargs["response_format"]["schema"] == ap.RESPONSE_SCHEMA
    assert kwargs["response_format"]["mime_type"] == "application/json"
    assert "some lyrics" in kwargs["input"]


def test_get_song_meaning_feedback_requires_api_key():
    with patch.dict("os.environ", {}, clear=True):
        ap._client = None
        try:
            ap.get_song_meaning_feedback("lyrics", SAMPLE_MEASUREMENTS)
            assert False, "expected RuntimeError for missing GEMINI_API_KEY"
        except RuntimeError:
            pass
