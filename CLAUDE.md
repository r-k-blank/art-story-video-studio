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
- **Python media engine** (`engine/art_engine`, entry `cli.py`). Invoked by `runLocalEngine` in `server.ts` as a one-shot CLI per operation: `analyze-image`, `align-audio` (Faster-Whisper), `plan-edit`, `segment-object`, `review-effects`, `render-camera`, plus `resource-lease hold`. Contract: stdout is exactly one final JSON object; progress goes to stderr as `STUDIO_PROGRESS {json}` lines (parsed in `studio-runtime.ts` `execute`). In dev it runs `.venv311` Python with `-m art_engine.cli`; in the packaged app it runs the PyInstaller exe (`ART_VIDEO_ENGINE_EXE`).
- **Tauri shell** (`src-tauri/src`). In release builds it spawns the bundled Node backend on a free port, verifies its identity via `/desktop-ready` + an instance id (`ART_VIDEO_INSTANCE_ID`) before opening the window, ensures the shared MyVoice service (`myvoice_service.rs`), and on exit releases only its own MyVoice client lease (`/desktop-release-voice`) — it must never stop the shared service or other clients' jobs.

**Frontend** (`app/static`) is plain JS with no bundler or framework, served at `/static`. `index.html` loads a few classic scripts; `app.js` lazily `import()`s ES modules that each export a `mountXxx` function. `styles.css` is token-based (`:root` variables); the step-nav layout appears only while `#workspace` is visible (CSS `:has`), and `layout.js` owns step highlighting, opening collapsed sections and closing the Settings popover — `app.js` only reports progress via `window.StudioLayout.setProgress`. Browser tests select by IDs and `.settings-panel > summary` and assert no horizontal overflow at 900/1100 px, so keep IDs stable when restructuring markup. Global `[hidden] { display:none !important }` is relied on because buttons are `inline-flex`. `app/static/caption-layout.js` is shared: the server imports it too so canvas preview and the ASS/ffmpeg export compute identical caption timing and line breaks — keep it dependency-free and isomorphic.

**Cross-cutting runtime rules** (`studio-runtime.ts`, `studio-core.ts`):
- Long operations run as jobs tracked in `jobs` with `AsyncLocalStorage`; use `jobStage()` / `cancelled()` / `operationSignal()` so cancellation works. Incompatible operations on the same project are blocked.
- Mutations go through `mutationGuard`: clients may send the project revision in `If-Match`; stale revisions get HTTP 412.
- API requires the session token (`X-Studio-Token` header or `studio_session_<port>` cookie) issued by the main page and rejects foreign origins/hosts.
- Changing upstream inputs (artist, image, sources, script, research) calls `invalidate()` to drop dependent results; the previous `final.mp4` stays on disk but isn't offered as current. Renders write to a temp file and only replace `final.mp4` after dimension/duration/audio/decode checks pass — never produce placeholder outputs or fall back to canned AI content.
- GPU access is serialized by `resource-scheduler.ts` (and the CUDA lock in `gpu_resources.py` shared with MyVoice); voice alignment waits for the GPU and may fall back to CPU.

**Camera planning**: the AI director (`camera-director.ts` prompt, `server.ts` `generateAIEditorialDirection`) proposes shots by region id/shot size/motion; `engine/art_engine/editorial_planner.py` turns them into word-aligned framings and is the geometric authority (viewports, resolution zoom limit, named-subject visibility, jump-cut guard, A-B-A-B grading). Its `warnings` feed one AI revision pass; `automatic_repairs` are shown in the UI. A few constants are mirrored across languages and pinned by tests: `resolution_zoom_limit` ↔ `resolutionZoomLimit`, the descriptive stop-word list in `editorial_planner.py` ↔ `region-matching.ts`, `JOINABLE_MOTIONS` (planner ↔ renderer). Change both sides together. The story flow's hybrid camera (`narrative-camera.ts`) is deterministic and uses `namedRegion`/`boxShareInside` as a geometry proxy.

**Research and story structure**: `research-sources.ts` picks the Wikipedia article about the artwork by content (artwork cue + artist surname + exact-title provenance), never by search rank, and builds an extract that leads with the description sections; HTTP is injected so tests use recorded responses. Story passages use `NARRATIVE_ROLES` from `story-schemas.ts` (hook, reward, context, detail, turn, payoff) — add a role there and in every consumer (`story-director.ts` validation, `voice-director.ts`, `narrative-camera.ts`). A fresh story needs exactly one `turn` after 40% of the words, and `endingIssues` (content-prompts.ts) rejects disclaimer or repeated endings for both flows.

**AI output handling**: every structured AI result has a JSON schema plus a local `xxxIssues()` validator (`ai-output.ts`, `camera-director.ts`, `effects-director.ts`, `publishing-copy.ts`, `content-prompts.ts`, `story-schemas.ts`). On invalid structure the request is retried at most once with the rejected fields explained. Prompt text lives in these modules (e.g. hook/script rules in `content-prompts.ts`, camera director prompt in `camera-director.ts`), not inline in `server.ts`. OpenAI uses the Responses API with `store: false` and strict schemas (`openai-provider.ts`).

**MyVoice** is an external local TTS install (default `D:/MyVoice`, configured via Settings or `ART_VIDEO_MYVOICE_DIR` / `ART_VIDEO_MYVOICE_VOICE_ID`). Studio submits persistent, idempotent jobs (same request hash → same job, even after restart — `voice-request-hash.ts`). Finished WAVs become immutable takes; a take becomes the project voice only when the user explicitly adopts it — never auto-adopt. Contracts: `docs/planning/CONTRACT_ADAPTOR_VOCAL.md`, `docs/planning/CONTRACT_JOBURI_MYVOICE.md`.

## Data and configuration

- Dev projects: `data/projects/<id>/` (`project.json`, `research.json`, `package.json`, `edit-plan.json`, `captions.srt`, `final.mp4`, `camera-last-check.json`, …). Override with `ART_VIDEO_DATA_DIR`. The installed app uses its AppData directory.
- `.env` is **not** loaded automatically; set env vars in the process (see `.env.example`). API keys entered in Settings are DPAPI-encrypted and never returned by the settings API or stored in localStorage.
- Repo root contains many generated/ignored dirs (`.preview-*`, `.engine-test`, `.desktop-profile`, `build/`, `dist/`, `engine-build/`, `engine-dist/`, `.venv311/`) — don't treat them as source.

## Releases and planning docs

- Version is kept in sync across `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`. Installers are copied to `build/downloads/`; earlier installers there are kept, not overwritten.
- Implementation progress, backlog and audits are tracked in `docs/planning/` (`PROGRES_IMPLEMENTARE.md`, `BACKLOG_IMPLEMENTARE.md`, `PLAN_COMPLET.md`, `AUDIT_*.md`), written in Romanian; update them alongside feature work, as existing commits do.
