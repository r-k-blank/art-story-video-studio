from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .audio_alignment import align_audio
from .camera_renderer import render_camera
from .editorial_planner import plan_edit
from .image_analysis import analyze_image


def main() -> int:
    parser = argparse.ArgumentParser(prog="art-engine")
    subparsers = parser.add_subparsers(dest="command", required=True)

    image_parser = subparsers.add_parser("analyze-image")
    image_parser.add_argument("--input", required=True)
    image_parser.add_argument("--semantic-json")
    image_parser.add_argument("--heatmap")

    audio_parser = subparsers.add_parser("align-audio")
    audio_parser.add_argument("--audio", required=True)
    audio_parser.add_argument("--script-file", required=True)
    audio_parser.add_argument("--model", default="small")
    audio_parser.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto")

    camera_parser = subparsers.add_parser("render-camera")
    camera_parser.add_argument("--input", required=True)
    camera_parser.add_argument("--plan", required=True)
    camera_parser.add_argument("--output", required=True)
    camera_parser.add_argument("--ffmpeg", default="ffmpeg")

    edit_parser = subparsers.add_parser("plan-edit")
    edit_parser.add_argument("--input", required=True)

    args = parser.parse_args()
    try:
        if args.command == "analyze-image":
            semantic = None
            if args.semantic_json:
                semantic = json.loads(Path(args.semantic_json).read_text(encoding="utf-8"))
            result = analyze_image(args.input, semantic=semantic, heatmap_path=args.heatmap)
        elif args.command == "align-audio":
            script = Path(args.script_file).read_text(encoding="utf-8")
            result = align_audio(args.audio, script, model_name=args.model, device=args.device)
        elif args.command == "render-camera":
            result = render_camera(args.input, args.plan, args.output, ffmpeg_path=args.ffmpeg)
        else:
            result = plan_edit(json.loads(Path(args.input).read_text(encoding="utf-8")))
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"error": str(exc), "type": type(exc).__name__}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
