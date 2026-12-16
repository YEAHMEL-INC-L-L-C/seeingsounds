# Seeing Sounds — Project Record
**Founder:** Melvin Gregory King (YeahMel) | **Last Updated:** Dec 14, 2026

## Product Vision
An interactive, ethical music-to-visual analysis and design studio ("CapCut-style control tuned for musicians, driven by verified music math"). Helps independent artists inspect the mathematical and cognitive structure of their tracks and map sound to customizable visual elements (color, motion, typography). Everything that is Seeing Sounds is pure creativity, fueled by an ultra learning machine, and the artist keeps the final say on everything they write, record, produce and release.

## Confirmed Requirements
- **Creative AI policy** (set by Mel on Dec 12, 2026, with AI audio added on Dec 14, 2026 and the local stem splitter on Dec 16, 2026; replaces the earlier no-AI-generation rules):
  - Generative AI for images, video and audio is allowed. Asking for a detailed image, video or sound of what you want is a creative choice and breaks no rule. Generative AI isn't cheating, whoever uses it: it is AI doing its job.
  - Guardrails for all AI generation: off by default and turned on per project by the artist; labeled in the app and in export metadata; used only after the artist approves it; never allowed to change the measurements; no cloning or imitating real people's voices or likenesses, and no inputs the artist lacks the rights to.
  - The strictest line: AI never writes the artist's lyrics word for word and never alters a voice to sound like someone else. Any processing of the artist's audio (such as the mastering studio) is measured math, not AI, with one exception: the stem splitter below. Mixing and editing stay in the artist's DAW.
  - Stem splitter (added by Mel on Dec 16, 2026, to keep up with DAWs like FL Studio and Logic Pro): the desktop app may split a song into stems with a local AI model. It runs only on the artist's own computer and never uploads audio. Stems are new tracks next to the original, labeled as AI-split in the app and in export metadata; the original file is never changed. All the guardrails above apply: off by default and turned on per project, used only after the artist approves it, never allowed to change the measurements, and only on audio the artist has the rights to use. The model and its weights must have a license that allows this use.
  - AI may give quick suggestions: rhyme and structure schemes, wordplay ideas, timing, emphasis, conviction and enunciation.
  - Before any suggestions, the app shows Mel's reminder in a yellow box with red text: "Although these features are always available, Mel believes in pushing through any writer's block with pure creative focus." A checkbox in the box asks the person to agree to the updated Terms of Service and Privacy Policy. Suggestions stay locked until it is ticked; the agreement is saved on the device for that version of the terms and asked again when they change.
  - The human has the final say on what they write, record, produce and release. What happens after release is in their hands.
- Visuals: the visualizer is driven by deterministic audio math and human-editable rules by default. AI images, video and audio, when added, follow the Seeing Sounds style guide (palette, fonts, mood) and the guardrails above, and the artist picks, edits or rejects every result.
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
