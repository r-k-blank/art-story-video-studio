"""Cover candidates for a rendered clip.

Every cover is drawn from the exact camera plan of the validated export,
through the same frame drawer as the video, so a cover shows a frame the
viewer will actually see: painting pixels, the derived whole-painting
backdrop and, for the text variant, the chosen words. Nothing else is added.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .camera_renderer import _apply_spotlights, _font, build_camera_path, camera_frame_drawer, load_effect_masks

COVER_VERSION = 1
# The Instagram profile grid shows a centred 3:4 crop of a 9:16 cover, so the
# text stays inside the central band. Thumbnail legibility is checked with the
# short side at 270 px (270x480 for a vertical cover), roughly a phone grid tile.
GRID_BAND = (0.125, 0.875)
THUMBNAIL_WIDTH = 270
MIN_THUMBNAIL_CAP_PX = 9.0
MIN_CONTRAST = 3.0  # WCAG AA for large text
TEXT_FILL = (246, 244, 238)
TEXT_STROKE = (14, 12, 10)
CLOSEUP_MIN_ZOOM = 1.35


def _relative_luminance(rgb: np.ndarray) -> np.ndarray:
    channel = rgb.astype(np.float32) / 255.0
    linear = np.where(channel <= 0.04045, channel / 12.92, ((channel + 0.055) / 1.055) ** 2.4)
    return linear[..., 0] * 0.2126 + linear[..., 1] * 0.7152 + linear[..., 2] * 0.0722


def _text_luminance() -> float:
    return float(_relative_luminance(np.array([[TEXT_FILL]], dtype=np.uint8))[0, 0])


def _wrap(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_width: float) -> list[str] | None:
    """One line, or two balanced lines, without truncation; None when two lines are not enough."""
    words = text.split()
    width = lambda line: draw.textbbox((0, 0), line, font=font)[2]
    if not words:
        return None
    if width(text) <= max_width:
        return [" ".join(words)]
    # The split whose longer line is shortest: no single orphaned word when avoidable.
    splits = [(max(width(" ".join(words[:i])), width(" ".join(words[i:]))), i) for i in range(1, len(words))]
    fitting = [(longest, i) for longest, i in splits if longest <= max_width]
    if not fitting:
        return None
    _, index = min(fitting)
    return [" ".join(words[:index]), " ".join(words[index:])]


def _layout(text: str, width: int, height: int) -> dict[str, Any] | None:
    probe = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    short = min(width, height)  # letters scale with the short side, also for landscape covers
    size, minimum = round(short * 0.088), round(short * 0.058)
    while size >= minimum:
        font = _font(size, bold=True)
        lines = _wrap(probe, text, font, width * 0.84)
        if lines:
            line_height = round(size * 1.16)
            cap = probe.textbbox((0, 0), "H", font=font)
            top = round(height * 0.16)
            widths = [probe.textbbox((0, 0), line, font=font)[2] for line in lines]
            return {"font": font, "size": size, "lines": lines, "line_height": line_height, "top": top,
                    "cap_height": float(cap[3] - cap[1]), "widths": widths,
                    "box": (round((width - max(widths)) / 2), top, round((width + max(widths)) / 2), top + line_height * len(lines))}
        size -= 2
    return None


def _scrim(frame: np.ndarray, box: tuple[int, int, int, int], pad: int, strength: float) -> np.ndarray:
    """Feathered darkening behind the text; strength 0 keeps the frame unchanged."""
    if strength <= 0:
        return frame
    height, width = frame.shape[:2]
    mask = np.zeros((height, width), dtype=np.float32)
    x0, y0, x1, y1 = box
    cv2.rectangle(mask, (max(0, x0 - pad), max(0, y0 - pad)), (min(width - 1, x1 + pad), min(height - 1, y1 + pad)), 1.0, -1)
    mask = cv2.GaussianBlur(mask, (0, 0), sigmaX=max(1.0, pad / 2))
    factor = 1.0 - strength * mask[:, :, None]
    return np.clip(np.rint(frame.astype(np.float32) * factor), 0, 255).astype(np.uint8)


def _contrast(frame_rgb: np.ndarray, box: tuple[int, int, int, int]) -> float:
    x0, y0, x1, y1 = box
    region = frame_rgb[max(0, y0):max(y0 + 1, y1), max(0, x0):max(x0 + 1, x1)]
    background = float(np.percentile(_relative_luminance(region), 90)) if region.size else 0.0
    return (_text_luminance() + 0.05) / (background + 0.05)


def _with_text(frame_bgr: np.ndarray, text: str) -> tuple[np.ndarray, dict[str, Any]]:
    height, width = frame_bgr.shape[:2]
    layout = _layout(text, width, height)
    if layout is None:
        raise ValueError("The cover text does not fit on two lines. Use five words or fewer.")
    pad = round(layout["size"] * 0.45)
    rgb = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2RGB)
    contrast, strength = _contrast(rgb, layout["box"]), 0.0
    # Darken only as much as the text needs to reach large-text contrast.
    while contrast < MIN_CONTRAST and strength < 0.6:
        strength = round(strength + 0.05, 2)
        rgb = cv2.cvtColor(_scrim(frame_bgr, layout["box"], pad, strength), cv2.COLOR_BGR2RGB)
        contrast = _contrast(rgb, layout["box"])
    canvas = Image.fromarray(rgb)
    draw = ImageDraw.Draw(canvas)
    stroke = max(2, layout["size"] // 14)
    for index, line in enumerate(layout["lines"]):
        x = (width - layout["widths"][index]) / 2
        y = layout["top"] + index * layout["line_height"]
        draw.text((x, y), line, font=layout["font"], fill=TEXT_FILL, stroke_width=stroke, stroke_fill=TEXT_STROKE)
    x0, y0, x1, y1 = layout["box"]
    scale = THUMBNAIL_WIDTH / min(width, height)
    thumbnail_cap = layout["cap_height"] * scale
    grid_safe = y0 >= height * GRID_BAND[0] and y1 <= height * GRID_BAND[1]
    legibility = {
        "thumbnail": f"{round(width * scale)}x{round(height * scale)}",
        "thumbnail_cap_height_px": round(thumbnail_cap, 1), "contrast_ratio": round(contrast, 2),
        "scrim_strength": strength, "font_px": layout["size"], "lines": len(layout["lines"]), "grid_safe": bool(grid_safe),
        "passed": bool(thumbnail_cap >= MIN_THUMBNAIL_CAP_PX and contrast >= MIN_CONTRAST and grid_safe),
    }
    return cv2.cvtColor(np.asarray(canvas), cv2.COLOR_RGB2BGR), legibility


def _candidates(plan: dict[str, Any], duration: float, fps: int) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    beats = [beat for beat in plan.get("beats") or [] if isinstance(beat, dict)]
    frame = 1.0 / fps
    chosen: list[dict[str, Any]] = [{"id": "hook", "time_seconds": round(min(0.6, duration * 0.25), 3),
                                     "reason": "The opening frame of the hook, as the viewer first sees it."}]
    skipped: list[dict[str, str]] = []
    whole = [beat for beat in beats if beat.get("framing") == "whole"]
    if whole:
        end = min(duration, float(whole[-1].get("end_seconds", duration)))
        chosen.append({"id": "whole", "time_seconds": round(max(0.0, end - 2 * frame), 3), "reason": "The whole painting, at the end of the reveal."})
    else:
        skipped.append({"id": "whole", "reason": "The camera plan has no whole-painting shot."})
    closeups = [(float(beat.get("zoom", 1)), index, beat) for index, beat in enumerate(beats)
                if index > 0 and beat.get("framing") != "whole" and float(beat.get("zoom", 1)) >= CLOSEUP_MIN_ZOOM]
    if closeups:
        _, _, beat = max(closeups, key=lambda item: (item[0], -item[1]))
        start, end = float(beat.get("start_seconds", 0)), float(beat.get("end_seconds", duration))
        chosen.append({"id": "closeup", "time_seconds": round(min(duration - frame, start + (end - start) * 0.7), 3),
                       "reason": f"The closest detail: {str(beat.get('focus_label') or beat.get('region_id') or 'a detail')[:80]}."})
    else:
        skipped.append({"id": "closeup", "reason": "No later shot is a close-up."})
    return chosen, skipped


def make_covers(image_path: str, plan_path: str, request_path: str, output_dir: str) -> dict[str, Any]:
    plan = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    request = json.loads(Path(request_path).read_text(encoding="utf-8"))
    width, height = int(request.get("width", 1080)), int(request.get("height", 1920))
    if not (16 <= width <= 4096 and 16 <= height <= 4096) or width % 2 or height % 2:
        raise ValueError("Invalid cover dimensions.")
    text = request.get("text")
    if text is not None and (not isinstance(text, str) or not text.strip() or len(text) > 60):
        raise ValueError("Invalid cover text.")
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    draw, plan = camera_frame_drawer(image, plan, width, height)
    camera_path, _ = build_camera_path(plan)
    fps = int(max(24, min(60, float(plan.get("fps", 60)))))
    duration = max(0.1, float(plan.get("duration", 1.0)))
    effects = list(plan.get("visual_effects") or [])
    masks = load_effect_masks(effects, image) if effects else {}
    chosen, skipped = _candidates(plan, duration, fps)
    results: list[dict[str, Any]] = []
    for candidate in chosen:
        index = max(0, min(len(camera_path) - 1, round(candidate["time_seconds"] * fps)))
        x, y, zoom = (float(value) for value in camera_path[index])
        frame, matrix, coverage = draw(x, y, zoom)
        if effects:
            frame = _apply_spotlights(frame, matrix, effects, masks, index / fps, coverage)
        filename = f"cover-{candidate['id']}.jpg"
        if not cv2.imwrite(str(output / filename), frame, [cv2.IMWRITE_JPEG_QUALITY, 92]):
            raise RuntimeError("A cover could not be written.")
        entry = {**candidate, "filename": filename, "width": width, "height": height,
                 "pose": {"x": round(x, 4), "y": round(y, 4), "zoom": round(zoom, 4)}, "whole_painting": coverage is not None,
                 "text_filename": None, "legibility": None}
        if text:
            titled, legibility = _with_text(frame, text.strip())
            entry["text_filename"] = f"cover-{candidate['id']}-text.jpg"
            if not cv2.imwrite(str(output / entry["text_filename"]), titled, [cv2.IMWRITE_JPEG_QUALITY, 92]):
                raise RuntimeError("A cover could not be written.")
            entry["legibility"] = legibility
        results.append(entry)
    return {"version": COVER_VERSION, "engine": "cover-frames-v1", "width": width, "height": height, "text": text.strip() if text else None,
            "candidates": results, "skipped": skipped,
            "note": "Covers are frames of the validated camera plan without captions. The text variant may darken the painting softly behind the words for contrast; nothing else is added."}
