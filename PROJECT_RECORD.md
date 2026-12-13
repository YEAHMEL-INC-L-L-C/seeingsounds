# Seeing Sounds — Project Record
**Founder:** Melvin Gregory King (YeahMel) | **Last Updated:** Dec 13, 2026

## Product Vision
An interactive, ethical music-to-visual analysis and design studio ("CapCut-style control tuned for musicians, driven by verified music math"). Helps independent artists inspect the mathematical and cognitive structure of their tracks and map sound to customizable visual elements (color, motion, typography) while keeping 100% of audio creation, editing, and visual judgment in human hands.

## Confirmed Requirements
- Zero AI audio generation, voice alteration, or audio editing (belongs strictly to DAWs).
- AI-generated images and video are allowed for visuals, driven by the artist's direction (a detailed prompt/description) alongside the deterministic audio math and human-editable rules — visuals are never auto-generated without artist input.
- Lyrics are never generated or completed verbatim by AI. Lyric *assistance* (rhyme schemes, wordplay, timing/emphasis/delivery suggestions) is an opt-in feature, gated behind a reminder and a Terms of Service / Privacy Policy acknowledgment — see "Lyric Assistance" below.
- Mathematical accuracy first: all beat grids, durations, and energy/pitch numbers must add up.
- Cognitive & music-theoretic grounding (GTTM phrasing, Implication-Realization tension/release, semiotic segmentation, modular pitch math).
- Gemini API (`gemini-3.8-flash` via `google-genai` SDK) acts as core reasoning/structuring engine, isolated behind `ai_provider.py`.
- Target V1 environment: Local web app running on 2017 Intel MacBook Pro; $300 Google Cloud Credits; beginner-friendly, step-by-step workflow.

## Lyric Assistance (opt-in feature)
- Scope: rhyme schemes, wordplay ideas, timing/emphasis/delivery/annunciation suggestions only. Never exact lyrics or verbatim completions — strictest line in the product.
- Before any suggestion is shown, display a reminder in a **yellow box with red text**: the feature is always available, but Mel encourages pushing through writer's block with pure creative focus first.
- Gate access behind a checkbox: "I agree to the Terms of Service and Privacy Policy" (links to an updated ToS/Privacy Policy covering this feature — not yet drafted; real legal copy needed, not placeholder text — see Open Items).
- Final say on anything written, recorded, produced, or released stays with the human artist, always.

## Open Items
- [ ] Draft actual Terms of Service and Privacy Policy covering lyric assistance and AI-generated visuals (needs real legal drafting/review).
- [ ] Design the yellow-box/red-text reminder + checkbox UI component for the Lyric Assistance feature.
- [ ] Define how AI-generated visual direction is captured in the UI (prompt field per section/phrase, tied to the existing tension/energy/brightness data).

## Architecture Decisions
- **Frontend:** React + TypeScript + Tailwind CSS (Vite), Web Audio API for decoding and playback, SVG for charts. Lives in `src/`.
- **Backend:** Node + Express (`server.ts`) running the TypeScript port of the math engine (`src/engine/`). Deterministic, CPU only, no cloud cost.
- **Python tools:** `math_engine.py` (reference engine, same math as the TypeScript port) and the offline ZEAL cover visualizer (`visualizer/`).
- **AI Layer:** Planned, not yet wired in. `google-genai` SDK calling `gemini-3.8-flash` with JSON Schema Structured Outputs.
- **Storage:** Local JSON files (`./projects/`) + `.env` for `GEMINI_API_KEY`.

## Completed Milestones
- [x] Discovery & product definition locked (Option B: Interactive Music-Math & Cognitive Visualizer Studio).
- [x] V1 technical stack, cost guardrails, and privacy architecture established.
- [x] Deterministic audio math engine (Python + TypeScript).
- [x] Offline ZEAL cover visualizer.
- [x] Local web app: upload a track (or use the built-in sample) and see tempo, onsets, pitch, chroma, energy/brightness timeline, sections, and the integrity check.

- [x] Deeper analysis: key estimate, beat grid, 4-bar phrases with build/release shapes, tension curve, and per-section detail, shown in the web app.

## Next Concrete Task
- **Milestone 3:** Song meaning feedback (themes, story, mood, lyrics) through the AI layer.
