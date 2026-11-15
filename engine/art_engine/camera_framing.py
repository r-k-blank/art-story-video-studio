"""Camera geometry shared by analysis, planning and editorial quality checks."""
from __future__ import annotations

import math
from typing import Any


# Identical consecutive moves that the renderer continues as one motion. The
# planner must not grade such a pair as a duplicate framing.
JOINABLE_MOTIONS = frozenset({"slow_push", "micro_push", "slow_pullback", "pull_back", "zoom_out"})


def crop_fractions(source_aspect: float, target_aspect: float) -> tuple[float, float]:
    return min(1.0, target_aspect / source_aspect), min(1.0, source_aspect / target_aspect)


def resolution_zoom_limit(image_width: float, image_height: float, target_aspect: float) -> float:
    """Zoom beyond which the output upscales the source more than 2.2x.

    Mirrored by resolutionZoomLimit in camera-director.ts; keep both in step.
    """
    source_aspect = float(image_width) / max(1.0, float(image_height))
    bw, bh = crop_fractions(source_aspect, target_aspect)
    output_w, output_h = (1920, 1080) if target_aspect > 1 else (1080, 1920)
    return max(1.25, min(4.2, bw * float(image_width) / output_w * 2.2, bh * float(image_height) / output_h * 2.2))


def box_share_inside(inner: dict[str, Any], outer: dict[str, Any]) -> float:
    """Share of the inner region's box inside the outer region's box (0-1).

    An inner region without a box counts by its anchor; an outer region
    without a box cannot vouch for anything and returns 0.
    """
    outer_w, outer_h = float(outer.get("width") or 0), float(outer.get("height") or 0)
    if outer_w <= 0 or outer_h <= 0:
        return 0.0
    left, top = float(outer.get("x") or 0), float(outer.get("y") or 0)
    inner_w, inner_h = float(inner.get("width") or 0), float(inner.get("height") or 0)
    if inner_w <= 0 or inner_h <= 0:
        ax, ay = float(inner.get("anchor_x", .5)), float(inner.get("anchor_y", .5))
        return 1.0 if left <= ax <= left + outer_w and top <= ay <= top + outer_h else 0.0
    x, y = float(inner.get("x") or 0), float(inner.get("y") or 0)
    overlap_w = max(0.0, min(x + inner_w, left + outer_w) - max(x, left))
    overlap_h = max(0.0, min(y + inner_h, top + outer_h) - max(y, top))
    return min(1.0, overlap_w * overlap_h / (inner_w * inner_h))


def visible_fraction(region: dict[str, Any], beat: dict[str, Any], source_aspect: float, target_aspect: float) -> float:
    """Share of a region's box inside the beat's final viewport (0-1).

    A region without a box counts as visible when its anchor is inside the view.
    """
    cx, cy, vw, vh = viewport(beat, source_aspect, target_aspect)
    left, top = cx - vw / 2, cy - vh / 2
    width, height = float(region.get("width") or 0), float(region.get("height") or 0)
    if width <= 0 or height <= 0:
        ax, ay = float(region.get("anchor_x", .5)), float(region.get("anchor_y", .5))
        return 1.0 if left <= ax <= left + vw and top <= ay <= top + vh else 0.0
    rx, ry = float(region.get("x", float(region.get("anchor_x", .5)) - width / 2)), float(region.get("y", float(region.get("anchor_y", .5)) - height / 2))
    overlap_w = max(0.0, min(left + vw, rx + width) - max(left, rx))
    overlap_h = max(0.0, min(top + vh, ry + height) - max(top, ry))
    return min(1.0, overlap_w * overlap_h / (width * height))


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
