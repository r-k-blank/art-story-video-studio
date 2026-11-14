from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .audio_alignment import align_audio
from .camera_renderer import render_camera
from .editorial_planner import plan_edit
from .image_analysis import analyze_image
from .object_segmentation import build_effect_review_sheet, segment_object


def main() -> int:
    # The packaged Windows executable can inherit a legacy console code page.
    # Always emit ASCII-safe JSON so artwork titles and narration containing
    # Unicode (or a replacement character) cannot break the media pipeline.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
        sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    parser = argparse.ArgumentParser(prog="art-engine")
    subparsers = parser.add_subparsers(dest="command", required=True)

    image_parser = subparsers.add_parser("analyze-image")
    image_parser.add_argument("--input", required=True)
    image_parser.add_argument("--semantic-json")
    image_parser.add_argument("--heatmap")

    audio_parser = subparsers.add_parser("align-audio")
    audio_parser.add_argument("--audio", required=True)
    audio_parser.add_argument("--script-file", required=True)
    audio_parser.add_argument("--text-map-file")
    audio_parser.add_argument("--model", default="small")
    audio_parser.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto")

    camera_parser = subparsers.add_parser("render-camera")
    camera_parser.add_argument("--input", required=True)
    camera_parser.add_argument("--plan", required=True)
    camera_parser.add_argument("--output", required=True)
    camera_parser.add_argument("--ffmpeg", default="ffmpeg")

    edit_parser = subparsers.add_parser("plan-edit")
    edit_parser.add_argument("--input", required=True)

    segment_parser = subparsers.add_parser("segment-object")
    segment_parser.add_argument("--input", required=True)
    segment_parser.add_argument("--request", required=True)
    segment_parser.add_argument("--output", required=True)

    review_parser = subparsers.add_parser("review-effects")
    review_parser.add_argument("--input", required=True)
    review_parser.add_argument("--request", required=True)
    review_parser.add_argument("--output", required=True)

    args = parser.parse_args()
    try:
        if args.command == "analyze-image":
            semantic = None
            if args.semantic_json:
                semantic = json.loads(Path(args.semantic_json).read_text(encoding="utf-8"))
            result = analyze_image(args.input, semantic=semantic, heatmap_path=args.heatmap)
        elif args.command == "align-audio":
            script = Path(args.script_file).read_text(encoding="utf-8")
            text_map = json.loads(Path(args.text_map_file).read_text(encoding="utf-8")) if args.text_map_file else None
            result = align_audio(args.audio, script, model_name=args.model, device=args.device, text_map=text_map)
        elif args.command == "render-camera":
            result = render_camera(args.input, args.plan, args.output, ffmpeg_path=args.ffmpeg)
        elif args.command == "segment-object":
            request = json.loads(Path(args.request).read_text(encoding="utf-8"))
            result = segment_object(
                args.input, args.output, request.get("box") or {},
                request.get("positive_points") or [], request.get("negative_points") or [],
                strict_foreground=request.get("strict_foreground") is True,
            )
        elif args.command == "review-effects":
            request = json.loads(Path(args.request).read_text(encoding="utf-8"))
            result = build_effect_review_sheet(args.input, args.output, request.get("effects"),
                                               request if "beats" in request else None)
        else:
            result = plan_edit(json.loads(Path(args.input).read_text(encoding="utf-8")))
        print(json.dumps(result, ensure_ascii=True))
        return 0
    except Exception as exc:
        print(json.dumps({"error": str(exc), "type": type(exc).__name__}, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
