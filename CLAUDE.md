# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Art Story Video Studio: a Windows desktop app (Tauri) that turns an artwork image into a narrated vertical/landscape MP4 — research with sources, visual analysis, English script, publishing copy, voice (uploaded or local MyVoice TTS), word-aligned captions, and camera/effects montage. User-facing docs (README, `docs/planning/*`) are written in Romanian; code, identifiers and UI strings are English.

## Commands

```powershell
npm install
./setup-engine.ps1            # creates .venv311 (Python engine); required before tests
npm run dev                   # tsx server.ts → http://127.0.0.1:3000 (needs FFmpeg/FFprobe in PATH)
npm run lint                  # tsc --noEmit (tsconfig includes only server.ts; everything it imports is checked transitively)
npm test                      # full suite, see below
npm run test:browser          # Playwright browser test only (uses installed Microsoft Edge, channel "msedge")
npm run build                 # esbuild → dist/server.js
npm run build:desktop-server  # esbuild → dist/server.bundle.cjs (bundle shipped in the installer)
npm run voice:check [-- --files-only --root <dir> --voice <id>]   # MyVoice installation check
cargo check --offline --manifest-path src-tauri/Cargo.toml
npm run desktop:prepare       # builds server bundle, copies node.exe, PyInstaller-packages the engine into src-tauri/
npm run desktop:build         # NSIS installer (needs Rust + VS C++ Build Tools)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/desktop-smoke.ps1   # after build: native exe smoke test
```

`npm test` (`tests/run.cjs`) runs, in order and stopping at the first failure:
1. every `tests/*.test.ts` via `node --import tsx --test` (Node's built-in test runner);
2. `python -m unittest discover -s engine/tests` (with `PYTHONPATH=engine`);
3. `tests/test_studio.py` and `tests/test_voice_integration.py` (API tests against a real server with synthetic files);
4. `tests/browser.cjs` and every `tests/*-browser.cjs`.

Tests use temp data dirs and never call real AI services (`tests/mock-openai.mjs` stands in for OpenAI; browser tests point `OLLAMA_URL` at a dead port and strip API keys). Override the Python interpreter with `ART_VIDEO_PYTHON`.

Single tests:
```powershell
node --import tsx --test tests/camera-director.test.ts
node --import tsx --test --test-name-pattern "detailed pacing" tests/camera-director.test.ts
$env:PYTHONPATH="engine"; .venv311/Scripts/python.exe -m unittest engine.tests.test_camera_montage -v
node tests/voice-direction-browser.cjs
```

## Architecture

Three processes, all local:

- **Node/Express backend** (`server.ts` + flat `*.ts` modules at the repo root). `server.ts` is the monolith: project storage, AI provider calls (Ollama / OpenAI / Groq / Gemini, with Auto fallback order Local → OpenAI → Groq → Gemini), research, rendering orchestration. Feature areas are split into modules exposing `registerXxxApi(app, deps)` (voice, story, narrative, presentation, pronunciation, voice calibration, experiments, workflows); they receive `loadProject` / `saveProject` / `publicProject` / `projectDirectory` as injected dependencies rather than importing server state. Relative imports use `.js` extensions (NodeNext ESM).
- **Python media engine** (`engine/art_engine`, entry `cli.py`). Invoked by `runLocalEngine` in `server.ts` as a one-shot CLI per operation: `analyze-image`, `align-audio` (Faster-Whisper), `plan-edit`, `segment-object`, `review-effects`, `render-camera`, `cover-frames`, `plan-visual-layers`, `analyze-music`, `estimate-depth`, plus `resource-lease hold`. Contract: stdout is exactly one final JSON object; progress goes to stderr as `STUDIO_PROGRESS {json}` lines (parsed in `studio-runtime.ts` `execute`). In dev it runs `.venv311` Python with `-m art_engine.cli`; in the packaged app it runs the PyInstaller exe (`ART_VIDEO_ENGINE_EXE`).
- **Tauri shell** (`src-tauri/src`). In release builds it spawns the bundled Node backend on a free port, verifies its identity via `/desktop-ready` + an instance id (`ART_VIDEO_INSTANCE_ID`) before opening the window, ensures the shared MyVoice service (`myvoice_service.rs`), and on exit releases only its own MyVoice client lease (`/desktop-release-voice`) — it must never stop the shared service or other clients' jobs.

**Frontend** (`app/static`) is plain JS with no bundler or framework, served at `/static`. `index.html` loads a few classic scripts; `app.js` lazily `import()`s ES modules that each export a `mountXxx` function. `styles.css` is token-based (`:root` variables); the step-nav layout appears only while `#workspace` is visible (CSS `:has`), and `layout.js` owns step highlighting, opening collapsed sections and closing the Settings popover — `app.js` only reports progress via `window.StudioLayout.setProgress`. Browser tests select by IDs and `.settings-panel > summary` and assert no horizontal overflow at 900/1100 px, so keep IDs stable when restructuring markup. Global `[hidden] { display:none !important }` is relied on because buttons are `inline-flex`. `app/static/caption-layout.js` is shared: the server imports it too so canvas preview and the ASS/ffmpeg export compute identical caption timing and line breaks — keep it dependency-free and isomorphic.

**Cross-cutting runtime rules** (`studio-runtime.ts`, `studio-core.ts`):
- Long operations run as jobs tracked in `jobs` with `AsyncLocalStorage`; use `jobStage()` / `cancelled()` / `operationSignal()` so cancellation works. Incompatible operations on the same project are blocked.
- Mutations go through `mutationGuard`: clients may send the project revision in `If-Match`; stale revisions get HTTP 412.
- API requires the session token (`X-Studio-Token` header or `studio_session_<port>` cookie) issued by the main page and rejects foreign origins/hosts.
- Changing upstream inputs (artist, image, sources, script, research) calls `invalidate()` to drop dependent results; the previous `final.mp4` stays on disk but isn't offered as current. Renders write to a temp file and only replace `final.mp4` after dimension/duration/audio/decode checks pass — never produce placeholder outputs or fall back to canned AI content.
- GPU access is serialized by `resource-scheduler.ts` (and the CUDA lock in `gpu_resources.py` shared with MyVoice); voice alignment waits for the GPU and may fall back to CPU.

**Camera planning**: the AI director (`camera-director.ts` prompt, `server.ts` `generateAIEditorialDirection`) proposes shots by region id/shot size/motion; `engine/art_engine/editorial_planner.py` turns them into word-aligned framings and is the geometric authority (viewports, resolution zoom limit, named-subject visibility, jump-cut guard, A-B-A-B grading). Its `warnings` feed one AI revision pass; `automatic_repairs` are shown in the UI. A few constants are mirrored across languages and pinned by tests: `resolution_zoom_limit` ↔ `resolutionZoomLimit`, `contain_zoom` (camera_renderer.py) ↔ `containZoom` (camera-director.ts) ↔ `containCameraZoom` + the `framing: "whole"` pose branch in `app.js` `renderedCameraPoseAt`, the descriptive stop-word list in `editorial_planner.py` ↔ `region-matching.ts` (stop words are dropped as written, before singularising, so "his" never passes as "hi"), `JOINABLE_MOTIONS` (planner ↔ renderer), `DETAIL_COVERS_SUBJECT` (`narrative-camera.ts` ↔ `editorial_planner.py`: a detail inside the named subject keeps its closer view only when its box covers at least 20% of the subject's box, so the man within "man and woman turning" stays but a hand gripping hair opens out to the head). Change both sides together. The story flow's hybrid camera (`narrative-camera.ts`) is deterministic and uses `namedRegion`/`boxShareInside` as a geometry proxy. `namedRegion` ↔ `_named_region` name a region by two subject words, or by one label word no other region uses, spoken exactly as written (`exactWords` ↔ `_exact_words`: no singular or alias, so "head steward" never names "seed heads").

**Shorts preset** (`shorts-preset.ts`, opt-in per project via `presentation.shorts`; absent = old behaviour): on-screen headline (`resolveHeadline`, burned through the same ASS file and drawn by the preview from `shorts_preview.headline` in `publicProject`), kinetic captions with emphasis (`caption-layout.js` `KINETIC_POP`/`phraseEmphasis`, shared by canvas and ASS), and a final whole-painting shot (`shorts-camera.ts` `applyWholeReveal`, applied after camera planning; only `framing: "whole"` beats may go below zoom 1, composited on a backdrop in `camera_renderer.py`). Camera sound effects (`motion-sfx.ts`, `presentation.sound.motion_sfx`, default `off`) are synthesized deterministically from the camera plan into one extra mix input; never add Foley that implies the painting was filmed being made. `retention-lint.ts` is advisory only and never blocks export. A production run can apply the preset to its snapshot only (`WorkflowOptions.shorts` → `applyShortsDraft`; part of the request identity). The preset also opts into `presentation.sound.loudness_preset: "mobile"` (`sound-director.ts`: measured static voice gain towards −14 LUFS under −1 dBTP, mix limiter at −1.5 dBFS; `custom` keeps the old mix exactly). Every export's real loudness is measured after encoding (`exportLoudness` → `sound_mix_report.output`) and reported, never certified.

**Opening frame**: `build_camera_path` (and its mirror in `app.js` `renderedCameraPoseAt`) starts the first shot on its own framing, like a cut, so it never drifts in from the painting's centre and is moving from frame 0. `editorial_planner.py` `_open_on_the_hook` loosens a `hook_reveal` whose tighter start would crop the hook region. `analyze-image` adds `first_frame` (per-region opening score in the 9:16 crop) beside `regions`, not inside them, so prompts that dump the regions stay unchanged; it is informative only.

**Leading silence** (`voice-lead-trim.ts`): a voice whose aligned first word starts after 0.25 s can get a derived `voice-trimmed-<uuid>.wav`, cut only where the aligned word (captions must carry this file's `audio_sha256`) and a measured quiet opening agree, 60 ms before the word. It is a proposal (`project.voice_lead_trim`) until the editor auditions and adopts it; adoption goes through `applyProjectAudio` with `derivation` (→ `project.audio_derivation`), keeps the take's `voice_manifest`, drops captions for realignment, and never touches the original file.

**Publishing pack** (`publish-pack.ts` pure helpers, `publish-api.ts` endpoints): covers and the ZIP belong to one export through `renderKey` (`render.render_id`, with a fingerprint fallback for older renders) and are never offered for another. Covers come from `cover_frames.py`, which draws through the same `camera_frame_drawer` as `render_camera` and refuses to run unless `camera-plan.json` still hashes to `render.camera_quality.plan_hash`, so a cover is a frame of the actual video without captions. Per-platform texts are derived deterministically from the saved publishing copy (no extra AI call); the ZIP is written by the local stored-ZIP writer (no dependency) and its `pack.json` must never contain local paths or keys. Nothing is uploaded.

**Visual layers** (`visual-language.ts` settings/checks in `presentation.visual`; off unless chosen, on in the Shorts preset): indicators (ring, trace, label, loupe) and split-screen comparisons are planned from the narration by `engine/art_engine/visual_layers.py` (`plan-visual-layers`), the geometric authority: it verifies each layer on the real camera path (shared `camera_affine_function` in `camera_renderer.py`) and draws them on export frames. Timing/geometry are mirrored in `app/static/visual-layers.js` (canvas preview) and pinned by literal values in both test suites — change both sides together. Saved as `project.visual_layers` with an `inputs_sha256`; stale layers are re-planned at render. No AI request; labels may only use region-label or `claims_used` words (`labelIssues`) and must name their own region (`label_names_region`: a head noun of the region label, two words or a name); otherwise a first mention gets a text-free ring, only for a subject under 12% of the frame. No indicator starts before 1 s. A split needs a contrast word with one named region on each side, or a relation word with both regions in one clause (`_compared_pair`), and is refused when the two boxes overlap by more than half (`SPLIT_MAX_OVERLAP`). These rules came from running the planner over 38 real narrations; keep them when changing cues. Split screens are counted as visual events by `retention-lint.ts`, never as cuts.

**Depth parallax** (experimental, `presentation.visual.parallax: "experimental"`): `depth_estimation.py` uses the pinned Apache-2.0 Depth Anything V2 Small ONNX export (revision and SHA-256 in `MODEL`, mirrored by `DEPTH_MODEL` in `visual-language.ts`), downloaded once into `<data>/models` and run on CPU; never the CC-BY-NC Base/Large checkpoints or DepthFlow (AGPL). `parallax.py` remaps only wide, quiet beats (`parallaxBeats`), ≤1.5% of the width, and falls back per beat when depth edges would tear; the camera path is unchanged and the preview shows no parallax.

**Beat-aware music** (`presentation.sound.music_sync: "beats"`): `music_analysis.py` (`analyze-music`, numpy onset/tempo/beat tracking) is cached per music file in `project.music_analysis` (`music-sync.ts`). `app/static/beat-sync.js` `snapCutsToBeats` is shared by export and preview: hard cuts move ≤120 ms within the same pause, never across a word. `buildSoundMix` adds the payoff dip and a beat-aligned loop fade only in that mode; otherwise filters are identical to before.

**Formats, series, hook variants**: `channel-formats.ts` (`project.story_format`; `formatAvailability` refuses what the evidence cannot support, `formatIssues` checked with `briefIssues`; rotation from recent projects' formats). `story-series.ts` plans 2–4 episodes with one AI request and creates child projects (`project.series`, identity derived from the plan, same `evidenceContent`); the child's brief must keep its episode (`episodeIssues`). `hook-variants.ts` builds variants from the brief's other hooks (no AI): a production run with option `hook_variant` (always a `draft-preview` purpose) runs the `variant` step. The new hook is either an uploaded recording (`POST .../hook-variants/:hook_id/recording`, saved as `variant-hook-<uuid>.<ext>` in `project.hook_variant_recordings`, tied to the hook text hash, copied into the run snapshot via the `recording` option) — the path for voices made outside Studio such as ElevenLabs — or MyVoice speaking only the new hook in record slot `variant_hook_operation` (same seed/speed). `spliceVariant` converts the new hook to the approved voice's rate/channels, aligns its speech start to the approved first word, and reuses the approved voice sample-for-sample after the measured pause (a compressed approved voice is written as `pcm_f32le` WAV so the reused samples stay exact). An unclean uploaded hook fails the run with the reason (`splice.state: "refused"`, recorded as `audio_derivation.kind: "hook-variant-splice"` when clean, never a MyVoice manifest); an unclean MyVoice hook hands a full resynthesis to the `voice` step. Variant checks report only issues the new hook adds over the approved script. Series episodes can be queued as `guided` (research, brief, script; the default for uploaded voices) or `auto-draft`.

**Research and story structure**: `research-sources.ts` picks the Wikipedia article about the artwork by content, never by search rank:
- It uses the artwork cue, the artist surname and exact-title provenance, and gives a +8 bonus to an article titled exactly like the artwork. A bracket must say "painting" or name the artist, never "(film)".
- The artist's biography is never the artwork (`BIOGRAPHY_LEAD`, or a title equal to the artist).
- `fromArtist` keeps the artist's page eligible as the artist article even when the title search also returned it.
- It builds an extract that leads with the description sections, plus `full_text` for the directives.
- HTTP is injected, so tests use recorded responses. Story passages use `NARRATIVE_ROLES` from `story-schemas.ts` (hook, reward, context, detail, turn, payoff) — add a role there and in every consumer (`story-director.ts` validation, `voice-director.ts`, `narrative-camera.ts`). A fresh story needs exactly one `turn` after 40% of the words, and `endingIssues` (content-prompts.ts) rejects disclaimer or repeated endings for both flows. In the turn and payoff, `unintroducedNames` (content-prompts.ts) rejects a person named without saying who they are to the story. It skips the artist, names introduced earlier (a possessive such as "Dadd's" counts as the name), names with an appositive after them or a role word before them, and single words after an article such as "the Argus" or "an African crew member"; the prompt asks the turn to state its consequence, and `editorialNotesBlock` asks models to keep the editor's listed facts in order where the evidence supports them. Complex facts are used most reliably when the editor marks them as claims in the evidence panel; without claims the models must quote source extracts verbatim and tend to drop them.

**AI output handling**: every structured AI result has a JSON schema plus a local `xxxIssues()` validator (`ai-output.ts`, `camera-director.ts`, `effects-director.ts`, `publishing-copy.ts`, `content-prompts.ts`, `story-schemas.ts`). On invalid structure the request is retried at most once with the rejected fields explained. Prompt text lives in these modules (e.g. hook/script rules in `content-prompts.ts`, camera director prompt in `camera-director.ts`), not inline in `server.ts`. OpenAI uses the Responses API with `store: false` and strict schemas (`openai-provider.ts`). Writing requests (story brief/script/verification via the narrative `generate` dependency, series, the classic package and publishing copy) pass `openaiTask: "writing"` and use the separate `openai_writing_model` (empty = `openai_model`) with `openai_writing_effort` (low/medium/high, default medium); `reasoningOutputBudget` scales their output allowance because reasoning counts against `max_output_tokens`. Image analysis, camera direction and effect review stay on `openai_model` at effort `low`. `reasoningFor` sends `reasoning.effort` only to GPT-5/GPT-6/o-series models.

**Editorial directives** (`editorial-directives.ts`): lines in `manual_notes` labelled `Hook:`, `Ending:`/`Final:`, `Title:`/`Titlu:`, `Avoid:`/`Evită:`, `Include:` (quotes = exact words) are parsed by `parseEditorialDirectives` and listed first in writing prompts (`editorDirectivesBlock`, both flows; series use `{ directives: false }`). Each check returns `{ required, preferred }`:
- Only `Avoid:` is **required** and goes into the validator.
- The hook, the exact ending and the `Include:` items are **preferred**. They reach `generateUnifiedAI` as `preferenceIssues`. A response that passes the validator but misses them gets the one repair request. If it still misses them, it is returned, and the earlier valid response is kept when the retry breaks a check or misses more. A wish must never fail a draft; `narrationIssues` carries only the required part, and `narrationPreferences` carries the rest.
- The editor's hook counts when it is word-for-word or keeps its names (`carries`). `preferredHookId` selects it.
- Directives are checked against the source extracts. Unsupported ones are reported and never asked for.
- `withEditorFocus` puts the hook and `Include:` texts in `pack.focus` (not part of `version`), so `quotableSources` (cached per pack) appends their source sentences after the 3,200-character clip. Without this, the model cannot quote a fact that sits late in an article.
  - Those sentences are searched in the article's `full_text`. Research keeps it beside the 6,000-character story extract, without the references; it is carried into `EvidenceSource.full_text`, and the PUT research-sources handler preserves it for an unchanged extract.
  - `publicProject` strips `full_text` (it shows `has_full_text` instead), and no prompt receives it whole.
- Matching (`keyInfo`, `carries`, `evidenceSentences`):
  - A capital at the start of a sentence is a name only when another capitalised word follows.
  - Words are compared through `stem`.
  - A nameless idea counts as supported from one key word (calling it unsupported would tell the model not to use it); sentences are ranked by rarity, so "body … studio" outranks "paint … raft".
- `sourceQuoteIssues` tolerates diacritics and names the rejected quote in its message.
- `publicProject.editorial_directives.report` (`directivesReport`) is recomputed from the saved brief and script, so hand edits update it. It holds the hook status (`used`, `adjusted`, `built_on`, `not_used`, `unsupported`) and `script_unmet`, which includes a sentence-case title naming someone the script never says.
- `Title:` replaces the publishing title (`applyTitleDirective`).
- `SOURCE_TALK` (content-prompts.ts) rejects spoken text about "the sources/evidence" in hooks and narration.

**MyVoice** is an external local TTS install (default `D:/MyVoice`, configured via Settings or `ART_VIDEO_MYVOICE_DIR` / `ART_VIDEO_MYVOICE_VOICE_ID`). Studio submits persistent, idempotent jobs (same request hash → same job, even after restart — `voice-request-hash.ts`). Finished WAVs become immutable takes; a take becomes the project voice only when the user explicitly adopts it — never auto-adopt. Contracts: `docs/planning/CONTRACT_ADAPTOR_VOCAL.md`, `docs/planning/CONTRACT_JOBURI_MYVOICE.md`.

## Data and configuration

- Dev projects: `data/projects/<id>/` (`project.json`, `research.json`, `package.json`, `edit-plan.json`, `captions.srt`, `final.mp4`, `camera-last-check.json`, …). Override with `ART_VIDEO_DATA_DIR`. The installed app uses its AppData directory.
- `.env` is **not** loaded automatically; set env vars in the process (see `.env.example`). API keys entered in Settings are DPAPI-encrypted and never returned by the settings API or stored in localStorage.
- Repo root contains many generated/ignored dirs (`.preview-*`, `.engine-test`, `.desktop-profile`, `build/`, `dist/`, `engine-build/`, `engine-dist/`, `.venv311/`) — don't treat them as source.

## Releases and planning docs

- Version is kept in sync across `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`. Installers are copied to `build/downloads/`; earlier installers there are kept, not overwritten.
- Implementation progress, backlog and audits are tracked in `docs/planning/` (`PROGRES_IMPLEMENTARE.md`, `BACKLOG_IMPLEMENTARE.md`, `PLAN_COMPLET.md`, `AUDIT_*.md`), written in Romanian; update them alongside feature work, as existing commits do.
