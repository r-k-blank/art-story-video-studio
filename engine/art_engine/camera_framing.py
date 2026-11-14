"""Camera geometry shared by analysis, planning and editorial quality checks."""
from __future__ import annotations

import math
from typing import Any


def crop_fractions(source_aspect: float, target_aspect: float) -> tuple[float, float]:
    return min(1.0, target_aspect / source_aspect), min(1.0, source_aspect / target_aspect)


def region_zoom(width: float, height: float, target_aspect: float, source_aspect: float = 1.0, margin: float = 1.14) -> float:
    base_w, base_h = crop_fractions(source_aspect, target_aspect)
    return max(1.0, min(5.0, base_w / max(.02, width * margin), base_h / max(.02, height * margin)))


def viewport(beat: dict[str, Any], source_aspect: float, target_aspect: float) -> tuple[float, float, float, float]:
    bw, bh = crop_fractions(source_aspect, target_aspect)
    zoom = max(1., float(beat.get("zoom", 1.)))
    w, h = bw / zoom, bh / zoom
    x = max(w / 2, min(1 - w / 2, float(beat.get("x", .5))))
    y = max(h / 2, min(1 - h / 2, float(beat.get("y", .5))))
    return x, y, w, h


def framing_change(a: dict[str, Any], b: dict[str, Any], source_aspect: float, target_aspect: float) -> float:
    ax, ay, aw, ah = viewport(a, source_aspect, target_aspect)
    bx, by, bw, bh = viewport(b, source_aspect, target_aspect)
    return math.hypot((ax - bx) / max(aw, bw), (ay - by) / max(ah, bh)) + abs(math.log(max(aw, bw) / min(aw, bw)))


def region_framing(region: dict[str, Any], shot_size: str, source_aspect: float, target_aspect: float) -> dict[str, Any]:
    """Context contains the region; close shots intentionally isolate its anchor."""
    is_overview = region.get("id") == "region-overview"
    x, y = float(region.get("anchor_x", .5)), float(region.get("anchor_y", .5))
    w, h = float(region.get("width", 0)), float(region.get("height", 0))
    suffix = "horizontal" if target_aspect > 1 else "vertical"
    safe = float(region.get(f"safe_zoom_{suffix}", 1.7))
    recommended = float(region.get(f"recommended_zoom_{suffix}", safe))
    detail = shot_size in {"close", "macro"} and region.get("kind") not in {"action", "relation", "path"}
    if is_overview:
        return {"x": .5, "y": .5, "zoom": 1., "framing_intent": "context"}
    if w > 0 and h > 0:
        if detail:
            # Crops refer to a supplied semantic anchor, never an invented point.
            limit_w, limit_h = (.22, .20) if shot_size == "macro" else (.36, .34)
            w, h = min(w, limit_w), min(h, limit_h)
        safe = region_zoom(w, h, target_aspect, source_aspect)
        zoom = max(1., min(float(region.get("_max_zoom", 3.2)), safe * ({"wide": .78, "medium": .94, "close": 1., "macro": 1.}.get(shot_size, .94))))
        # Centre context crops so the whole subject survives a face-biased anchor.
        if not detail:
            bw, bh = crop_fractions(source_aspect, target_aspect)
            half_w, half_h = bw / zoom / 2, bh / zoom / 2
            left, top = float(region.get("x", x - w / 2)), float(region.get("y", y - h / 2))
            x = max(left + w - half_w, min(left + half_w, x)) if w <= half_w * 2 else left + w / 2
            y = max(top + h - half_h, min(top + half_h, y)) if h <= half_h * 2 else top + h / 2
    else:
        zoom = min(safe, max(1., recommended * {"wide": .78, "medium": .94, "close": 1.08, "macro": 1.24}.get(shot_size, .94)))
    result = {"x": x, "y": y, "zoom": zoom, "framing_intent": "detail" if detail else "context"}
    cx, cy, _, _ = viewport(result, source_aspect, target_aspect)
    result.update(x=cx, y=cy)
    return result
