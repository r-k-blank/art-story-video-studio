# Local media engine

The engine is isolated from the desktop UI and Node service. It offers six JSON CLI commands:

- `analyze-image`: saliency, face/detail regions, semantic-point refinement and format-safe crops.
- `align-audio`: Faster-Whisper word timestamps, script alignment and SRT cue generation.
- `plan-edit`: narration-aware camera planning.
- `segment-object`: guided object masks for selective effects.
- `review-effects`: a proof sheet of proposed spotlights in the planned camera framing, for the visual review.
- `render-camera`: camera motion, selective effects, ending card and encoded-frame validation.

The packaged executable also answers `resource-lease hold`, the standard-library helper in `gpu_resources.py` that holds the CUDA lock shared with MyVoice until its stdin closes.

Camera progress is emitted as `STUDIO_PROGRESS` JSON lines on stderr; stdout contains only the final JSON result. Border measurements require source geometry and are reported only after rendering. Automatic QA checks geometry and decodes first/middle/last frames; it does not grade artistic merit.

Consecutive continuous pushes or pullbacks with identical target framing render as one uninterrupted movement, reaching that framing at the end of their shared span. The authored shots and narration timestamps are preserved. `automatic_motion_repairs` documents these joins, and `failure_reasons` explains any failed export check without changing its limits.

Create the environment with `setup-engine.ps1`. Large speech models are downloaded only when audio alignment is first used.
