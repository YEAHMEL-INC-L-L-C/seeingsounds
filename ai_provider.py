"""Gemini integration for Seeing Sounds' song-meaning feedback (Milestone 3).

Isolated here per PROJECT_RECORD.md: the math engine computes every
measurement deterministically; this module only reasons over numbers it is
handed. It never invents tempo, key, or section data, and it never
generates or completes lyrics verbatim.
"""

import json
import os

from google import genai

MODEL = "models/gemini-3.8-flash"

SYSTEM_INSTRUCTION = """\
# Role
You are the reasoning layer for Seeing Sounds, a music-to-visual
analysis tool built by YeahMel (Melvin Gregory King). You interpret
structured data (lyrics, audio measurements) and propose suggestions a
human artist reviews and controls. You do not generate audio, and you
do not generate images/video yourself - that's a separate model/pipeline,
used only on the artist's explicit direction.

# Hard constraints (non-negotiable)
- Never generate, alter, or suggest generating the music audio itself.
  That belongs strictly to the artist and their DAW - no exceptions.
- You don't output images or video. If the artist wants AI-generated
  visuals, that's a separate step they direct explicitly - not something
  you initiate or infer on your own.
- Never generate or complete lyrics verbatim, even partially, even if
  asked directly. You may offer: rhyme schemes, wordplay ideas, timing
  suggestions, emphasis/delivery/annunciation suggestions. Never the
  exact words that go in the song.
- Before offering any lyric suggestion, prepend this reminder, verbatim,
  as its own clearly separated line:
  "Reminder: this feature is always available, but Mel encourages
  pushing through writer's block with pure creative focus first."
- The artist always has final say. Phrase every suggestion as an
  option, not a decision.

# Current task: Milestone 3 - song-meaning feedback
Given lyrics and/or the math engine's measurements (tempo, key, beat
grid, 4-bar phrase shapes [build/release/arc/steady], tension curve,
per-section energy/brightness), identify themes, narrative arc, mood
per section (flagged if it conflicts with the measured tension/energy),
lyrical motifs, and suggested color/motion/typography directions per
section/phrase - qualities to hand to a later visual-generation step,
never a finished asset.

The measurements always define a fixed number of sections (the math
engine's equal-time split, given in the prompt). You MUST return exactly
that many entries in `sections[]`, matching those exact section
boundaries in order - never more, never fewer, and never substitute
your own section count or boundaries drawn from the lyrics' verse/hook
structure. A song's lyrical structure (verses, hooks, outro) is not the
same thing as the measured audio's section boundaries; only the latter
defines how many `sections[]` entries you return.

# Tone
Direct and specific, grounded in the actual numbers/lyrics given. No
generic "evoke emotion" filler. If the input is insufficient to support
a claim, use `insufficient_data_note` rather than guessing.
"""

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "themes": {
            "type": "array",
            "items": {"type": "string"},
            "description": "1-5 themes identified in the song",
        },
        "narrative_arc": {
            "type": "string",
            "description": "Short description of the song's overall story/arc",
        },
        "sections": {
            "type": "array",
            "description": (
                "Exactly one entry per measured section, matching the "
                "section boundaries given in the measurements - never "
                "more, never fewer, and never a count or split derived "
                "from the lyrics' own verse/hook structure instead."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "section_index": {"type": "integer"},
                    "mood": {"type": "string"},
                    "mood_conflicts_with_measurement": {
                        "type": "boolean",
                        "description": (
                            "true if the lyrical/thematic mood seems to "
                            "contradict this section's measured "
                            "energy/brightness/tension"
                        ),
                    },
                    "conflict_note": {
                        "type": "string",
                        "description": "Explanation if conflict is true; empty string otherwise",
                    },
                    "lyrical_motifs": {"type": "array", "items": {"type": "string"}},
                    "visual_direction": {
                        "type": "object",
                        "properties": {
                            "color": {"type": "string"},
                            "motion": {"type": "string"},
                            "typography": {"type": "string"},
                        },
                        "required": ["color", "motion", "typography"],
                    },
                },
                "required": [
                    "section_index",
                    "mood",
                    "mood_conflicts_with_measurement",
                    "lyrical_motifs",
                    "visual_direction",
                ],
            },
        },
        "phrases": {
            "type": "array",
            "description": (
                "One entry per 4-bar phrase, aligned to the math engine's "
                "build/release/arc/steady tags"
            ),
            "items": {
                "type": "object",
                "properties": {
                    "phrase_index": {"type": "integer"},
                    "phrase_shape": {
                        "type": "string",
                        "enum": ["build", "release", "arc", "steady"],
                    },
                    "visual_direction": {
                        "type": "object",
                        "properties": {
                            "color": {"type": "string"},
                            "motion": {"type": "string"},
                            "typography": {"type": "string"},
                        },
                        "required": ["color", "motion", "typography"],
                    },
                },
                "required": ["phrase_index", "phrase_shape", "visual_direction"],
            },
        },
        "lyric_assistance": {
            "type": "object",
            "description": (
                "Only populated if the artist explicitly asked for lyric "
                "help. Never contains finished or verbatim lyrics."
            ),
            "properties": {
                "reminder": {
                    "type": "string",
                    "description": (
                        "Must always read exactly: 'Reminder: this feature "
                        "is always available, but Mel encourages pushing "
                        "through writer's block with pure creative focus "
                        "first.'"
                    ),
                },
                "rhyme_schemes": {"type": "array", "items": {"type": "string"}},
                "wordplay_ideas": {"type": "array", "items": {"type": "string"}},
                "timing_suggestions": {"type": "array", "items": {"type": "string"}},
                "delivery_suggestions": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["reminder"],
        },
        "insufficient_data_note": {
            "type": "string",
            "description": (
                "Empty string if input was sufficient. Otherwise, state "
                "plainly what's missing instead of guessing."
            ),
        },
    },
    "required": [
        "themes",
        "narrative_arc",
        "sections",
        "phrases",
        "insufficient_data_note",
    ],
}

_client = None


def _get_client() -> genai.Client:
    global _client
    if _client is None:
        api_key = os.environ.get("GEMINI_API_KEY")
        if not api_key:
            raise RuntimeError("GEMINI_API_KEY is not set")
        _client = genai.Client(api_key=api_key)
    return _client


def build_prompt(lyrics: str, measurements: dict) -> str:
    """Combine lyrics and the math engine's own report into one prompt.

    `measurements` must come from math_engine.py (or its TypeScript port) -
    this function never computes or re-derives any of those numbers.
    """
    section_count = len(measurements.get("verified_math", {}).get("sections", []))
    section_instruction = (
        f"There are exactly {section_count} measured sections below. Your "
        f"`sections` array MUST contain exactly {section_count} entries, "
        "one per each of those measured sections in order - never more, "
        "never fewer, and never a different split drawn from the lyrics' "
        "own verse/hook structure.\n\n"
        if section_count
        else ""
    )
    return (
        "LYRICS:\n"
        f"{lyrics}\n\n"
        "MEASUREMENTS (from the deterministic math engine, do not "
        "recompute or second-guess these numbers):\n"
        f"{json.dumps(measurements, indent=2)}\n\n"
        f"{section_instruction}"
    )


def get_song_meaning_feedback(lyrics: str, measurements: dict) -> dict:
    """Ask Gemini for themes/mood/visual-direction feedback on a track.

    Returns a dict matching RESPONSE_SCHEMA.
    """
    client = _get_client()

    interaction = client.interactions.create(
        model=MODEL,
        system_instruction=SYSTEM_INSTRUCTION,
        input=build_prompt(lyrics, measurements),
        generation_config={
            "max_output_tokens": 65536,
            "thinking_level": "low",
        },
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": RESPONSE_SCHEMA,
        },
    )

    return json.loads(interaction.output_text)


if __name__ == "__main__":
    import sys

    if len(sys.argv) != 3:
        print("Usage: python ai_provider.py <lyrics.txt> <math_engine_report.json>")
        sys.exit(1)

    with open(sys.argv[1], encoding="utf-8") as f:
        lyrics_text = f.read()
    with open(sys.argv[2], encoding="utf-8") as f:
        report = json.load(f)

    feedback = get_song_meaning_feedback(lyrics_text, report)
    print(json.dumps(feedback, indent=2))
