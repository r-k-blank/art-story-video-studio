# Local media engine

The engine is intentionally isolated from the desktop UI and Node service. It offers two JSON CLI commands:

- `analyze-image`: saliency, face/detail regions, semantic-point refinement and format-safe crops.
- `align-audio`: Faster-Whisper word timestamps, script alignment and SRT cue generation.

Create the environment with `setup-engine.ps1`. Large speech models are downloaded only when audio alignment is first used.
