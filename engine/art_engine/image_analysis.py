from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from .camera_framing import region_framing, region_zoom, resolution_zoom_limit, viewport, visible_fraction

FIRST_FRAME_VERSION = 1
FACE_WORDS = re.compile(r"\b(faces?|eyes?|gaze|portrait|head|smile|expression|lips|mouth)\b", re.IGNORECASE)


@dataclass
class Region:
    id: str
    label: str
    x: float
    y: float
    width: float
    height: float
    anchor_x: float
    anchor_y: float
    confidence: float
    source: str
    reason: str
    safe_zoom_vertical: float
    safe_zoom_horizontal: float
    kind: str
    keywords: list[str]
    action_point_x: float | None
    action_point_y: float | None
    recommended_zoom_vertical: float
    recommended_zoom_horizontal: float
    quality_score: float


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, float(value)))


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ax2, ay2, bx2, by2 = ax1 + aw, ay1 + ah, bx1 + bw, by1 + bh
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    intersection = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    union = aw * ah + bw * bh - intersection
    return intersection / union if union > 0 else 0.0


def _safe_zoom(region_w: float, region_h: float, target_aspect: float, margin: float = 1.14, source_aspect: float = 1.0) -> float:
    """Largest useful zoom that keeps the complete region inside the output crop."""
    return min(3.2, region_zoom(region_w, region_h, target_aspect, source_aspect, margin))


def _weighted_anchor(saliency: np.ndarray, box: tuple[int, int, int, int]) -> tuple[float, float]:
    x, y, w, h = box
    roi = saliency[y : y + h, x : x + w]
    if roi.size == 0 or float(roi.sum()) < 1e-6:
        return x + w / 2, y + h / 2
    yy, xx = np.mgrid[0:h, 0:w]
    weights = np.power(roi.astype(np.float64), 1.5)
    total = float(weights.sum())
    return x + float((xx * weights).sum() / total), y + float((yy * weights).sum() / total)


def _recommended_zoom(
    region_w: float, region_h: float, target_aspect: float, confidence: float, kind: str, source_aspect: float = 1.0
) -> tuple[float, float]:
    """Retain more context for actions/relations and uncertain detections."""
    safe = _safe_zoom(region_w, region_h, target_aspect, source_aspect=source_aspect)
    context_factor = 0.72 if kind in {"action", "relation", "path"} else 0.82
    if confidence < 0.62:
        context_factor *= 0.82
    max_zoom = 2.05 if kind in {"action", "relation", "path"} else 2.35
    zoom = _clamp(1.0 + (safe - 1.0) * context_factor, 1.0, max_zoom)
    containment = min(1.0, safe / max(zoom, 1e-6))
    return zoom, _clamp(0.55 * containment + 0.45 * confidence)


def _infer_path_endpoint(
    image: np.ndarray,
    box: tuple[int, int, int, int],
    anchor: tuple[float, float],
    prefer_lower: bool = False,
    horizontal_hint: int = 0,
) -> tuple[float, float] | None:
    """Follow a prominent elongated tool from its semantic box to its far tip."""
    height, width = image.shape[:2]
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 45, 135, apertureSize=3)
    diagonal = math.hypot(width, height)
    lines = cv2.HoughLinesP(
        edges, 1, np.pi / 180, threshold=max(35, int(diagonal * 0.025)),
        minLineLength=max(35, int(diagonal * 0.10)), maxLineGap=max(12, int(diagonal * 0.025)),
    )
    if lines is None:
        return None
    bx, by, bw, bh = box
    box_pad = 0.055 * diagonal
    ax, ay = anchor

    def near_semantic(px: float, py: float) -> bool:
        return bx - box_pad <= px <= bx + bw + box_pad and by - box_pad <= py <= by + bh + box_pad

    best: tuple[float, float] | None = None
    best_score = 0.0
    for raw in lines[:, 0, :]:
        x1, y1, x2, y2 = map(float, raw)
        length = math.hypot(x2 - x1, y2 - y1)
        if length < diagonal * 0.10:
            continue
        near1, near2 = near_semantic(x1, y1), near_semantic(x2, y2)
        if not (near1 or near2):
            continue
        d1, d2 = math.hypot(x1 - ax, y1 - ay), math.hypot(x2 - ax, y2 - ay)
        far = (x1, y1) if d1 > d2 else (x2, y2)
        near = (x2, y2) if d1 > d2 else (x1, y1)
        # The tip must stay in the region the model named: a long edge that
        # leaves it (a floor, a frame) is not the tool and would move the
        # anchor onto another subject.
        if not near_semantic(*far):
            continue
        if prefer_lower and far[1] < ay - height * 0.05:
            continue
        if not prefer_lower and far[1] < ay - height * 0.22:
            continue
        if horizontal_hint < 0 and far[0] > ax + width * 0.03:
            continue
        if horizontal_hint > 0 and far[0] < ax - width * 0.03:
            continue
        semantic_distance = math.hypot(near[0] - ax, near[1] - ay)
        line_mask = np.zeros_like(gray)
        cv2.line(line_mask, (int(x1), int(y1)), (int(x2), int(y2)), 255, 5)
        darkness = 255.0 - float(cv2.mean(gray, mask=line_mask)[0])
        score = length * (0.5 + darkness / 255.0) - semantic_distance * 0.35
        if score > best_score:
            best_score = score
            best = far
    if best is None:
        return None
    return _clamp(best[0] / width, 0.02, 0.98), _clamp(best[1] / height, 0.02, 0.98)


def _saliency_map(image: np.ndarray) -> np.ndarray:
    detector = cv2.saliency.StaticSaliencySpectralResidual_create()
    ok, saliency = detector.computeSaliency(image)
    if not ok:
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        saliency = cv2.Laplacian(gray, cv2.CV_32F)
        saliency = np.abs(saliency)
    saliency = cv2.GaussianBlur(saliency.astype(np.float32), (0, 0), 7)
    return cv2.normalize(saliency, None, 0.0, 1.0, cv2.NORM_MINMAX)


def _candidate_boxes(image: np.ndarray, saliency: np.ndarray) -> list[tuple[str, tuple[int, int, int, int], float, str]]:
    height, width = image.shape[:2]
    candidates: list[tuple[str, tuple[int, int, int, int], float, str]] = []

    cascade_path = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
    face_detector = cv2.CascadeClassifier(str(cascade_path))
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    detected_faces = [] if face_detector.empty() else face_detector.detectMultiScale(gray, 1.08, 4, minSize=(24, 24))
    for index, (x, y, w, h) in enumerate(detected_faces):
        pad = int(max(w, h) * 0.22)
        bx, by = max(0, x - pad), max(0, y - pad)
        bw, bh = min(width - bx, w + 2 * pad), min(height - by, h + 2 * pad)
        candidates.append((f"Face {index + 1}", (bx, by, bw, bh), 0.94, "face"))

    threshold = float(np.quantile(saliency, 0.79))
    mask = (saliency >= threshold).astype(np.uint8) * 255
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=2)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    image_area = float(width * height)
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        area_ratio = (w * h) / image_area
        if area_ratio < 0.004 or area_ratio > 0.45 or w < 18 or h < 18:
            continue
        pad_x, pad_y = int(w * 0.35), int(h * 0.35)
        bx, by = max(0, x - pad_x), max(0, y - pad_y)
        bw, bh = min(width - bx, w + 2 * pad_x), min(height - by, h + 2 * pad_y)
        local_score = float(saliency[y : y + h, x : x + w].mean())
        center_distance = math.hypot((x + w / 2) / width - 0.5, (y + h / 2) / height - 0.5)
        score = 0.62 * local_score + 0.23 * min(1.0, area_ratio * 8) + 0.15 * (1.0 - min(1.0, center_distance))
        candidates.append(("Visual detail", (bx, by, bw, bh), score, "saliency"))

    return candidates


def first_frame_metrics(
    image: np.ndarray, gray: np.ndarray, saliency: np.ndarray, region: dict[str, Any],
    face_detector: Any, target_aspect: float = 9 / 16,
) -> dict[str, Any]:
    """How well a region works as the opening frame, measured in the crop the
    camera actually shows (the planner's medium framing in the target format).

    The score is an informative heuristic: visual pull of the crop relative to
    the whole painting (saliency), tonal contrast, how much of the frame the
    subject fills, a face, and whether the region is complete in the crop. It
    never chooses the hook by itself.
    """
    height, width = image.shape[:2]
    source_aspect = width / max(1, height)
    region = {**region, "_max_zoom": resolution_zoom_limit(width, height, target_aspect)}
    framing = region_framing(region, "medium", source_aspect, target_aspect)
    cx, cy, vw, vh = viewport(framing, source_aspect, target_aspect)
    x0, x1 = max(0, int(round((cx - vw / 2) * width))), min(width, int(round((cx + vw / 2) * width)))
    y0, y1 = max(0, int(round((cy - vh / 2) * height))), min(height, int(round((cy + vh / 2) * height)))
    crop_saliency, crop_gray = saliency[y0:y1, x0:x1], gray[y0:y1, x0:x1]
    saliency_ratio = float(crop_saliency.mean()) / max(1e-6, float(saliency.mean())) if crop_saliency.size else 0.0
    contrast = float(crop_gray.std()) / 255.0 if crop_gray.size else 0.0
    rx, ry, rw, rh = (float(region.get(key, 0) or 0) for key in ("x", "y", "width", "height"))
    overlap_w = max(0.0, min(cx + vw / 2, rx + rw) - max(cx - vw / 2, rx))
    overlap_h = max(0.0, min(cy + vh / 2, ry + rh) - max(cy - vh / 2, ry))
    subject_share = min(1.0, overlap_w * overlap_h / max(1e-6, vw * vh))
    visible = visible_fraction(region, framing, source_aspect, target_aspect)
    words = " ".join([str(region.get("label", "")), str(region.get("reason", "")), *[str(k) for k in region.get("keywords") or []]])
    face_evidence = "label" if FACE_WORDS.search(words) else None
    if face_evidence is None and face_detector is not None and crop_gray.size:
        # Painted textures fool the cascade easily; only a large, well-supported face counts.
        side = max(24, int(min(crop_gray.shape[:2]) * 0.12))
        if len(face_detector.detectMultiScale(crop_gray, 1.1, 6, minSize=(side, side))):
            face_evidence = "detector"
    terms = {
        "saliency": _clamp((saliency_ratio - 0.6) / 1.4),
        "contrast": _clamp(contrast / 0.22),
        "subject": _clamp(1.0 - abs(subject_share - 0.45) / 0.45),
        "face": 1.0 if face_evidence else 0.0,
    }
    raw = 0.35 * terms["saliency"] + 0.25 * terms["contrast"] + 0.2 * terms["subject"] + 0.2 * terms["face"]
    return {
        "score": int(round(100 * raw * (0.6 + 0.4 * visible))),
        "saliency_ratio": round(saliency_ratio, 3), "contrast": round(contrast, 3),
        "subject_share": round(subject_share, 3), "region_visible": round(visible, 3),
        "face": face_evidence is not None, "face_evidence": face_evidence,
        "zoom": round(float(framing["zoom"]), 3),
    }


# Saliency alone proposes at most 20 regions. Named regions from the vision model
# are all kept, up to 24: its prompt allows 18 focal and 4 action regions
# (visionLimits in ai-output.ts).
MAX_SALIENCY_REGIONS = 20
MAX_SEMANTIC_REGIONS = 24


def analyze_image(image_path: str, semantic: dict[str, Any] | None = None, heatmap_path: str | None = None) -> dict[str, Any]:
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    height, width = image.shape[:2]
    saliency = _saliency_map(image)
    candidates = _candidate_boxes(image, saliency)

    semantic_points = list((semantic or {}).get("focal_regions") or (semantic or {}).get("focal_points") or [])
    for action in list((semantic or {}).get("action_regions") or []):
        action = dict(action)
        action.setdefault("kind", "action")
        semantic_points.append(action)
    # Haar cascades are useful for photographs but generate many confident false
    # positives on painted textures. When a vision model supplied named regions,
    # use those as the source of truth and keep local saliency only for refining
    # the anchor inside each semantic box.
    if semantic_points:
        candidates = []
    for index, point in enumerate(semantic_points):
        has_box = float(point.get("width", 0) or 0) > 0 and float(point.get("height", 0) or 0) > 0
        if has_box:
            x = int(_clamp(float(point.get("x", 0))) * width)
            y = int(_clamp(float(point.get("y", 0))) * height)
            w = max(24, int(_clamp(float(point.get("width", 0.2)), 0.02, 1.0) * width))
            h = max(24, int(_clamp(float(point.get("height", 0.2)), 0.02, 1.0) * height))
            w, h = min(width - x, w), min(height - y, h)
        else:
            px = _clamp(float(point.get("anchor_x", point.get("x", 0.5)))) * width
            py = _clamp(float(point.get("anchor_y", point.get("y", 0.5)))) * height
            radius_x, radius_y = max(40, int(width * 0.12)), max(40, int(height * 0.12))
            x, y = max(0, int(px - radius_x)), max(0, int(py - radius_y))
            w, h = min(width - x, radius_x * 2), min(height - y, radius_y * 2)
        ax, ay = _weighted_anchor(saliency, (x, y, w, h))
        local_score = float(saliency[y : y + h, x : x + w].mean())
        confidence = _clamp(0.58 + local_score * 0.35, 0.35, 0.96)
        candidates.append((
            str(point.get("label") or f"Semantic focus {index + 1}"),
            (x, y, w, h),
            confidence,
            "semantic-action+saliency" if point.get("kind") in {"action", "relation", "path"} else "semantic+saliency",
        ))

    candidates.sort(key=lambda item: item[2], reverse=True)
    selected: list[tuple[str, tuple[int, int, int, int], float, str]] = []
    for candidate in candidates:
        norm_box = (
            candidate[1][0] / width,
            candidate[1][1] / height,
            candidate[1][2] / width,
            candidate[1][3] / height,
        )
        if any(_iou(norm_box, (b[1][0] / width, b[1][1] / height, b[1][2] / width, b[1][3] / height)) > 0.62 for b in selected):
            continue
        selected.append(candidate)
        if len(selected) >= (min(MAX_SEMANTIC_REGIONS, max(MAX_SALIENCY_REGIONS, len(semantic_points))) if semantic_points else MAX_SALIENCY_REGIONS):
            break

    regions: list[Region] = []
    for index, (label, (x, y, w, h), confidence, source) in enumerate(selected):
        semantic_point = next((point for point in semantic_points if str(point.get("label") or "") == label), {})
        semantic_description = f"{label} {semantic_point.get('reason', '')}".lower()
        inferred_action = any(term in semantic_description for term in (
            "point of contact", "touching", "drawing", "painting", "holding", "reaching", "pouring"
        ))
        kind = str(semantic_point.get("kind") or ("action" if "action" in source or inferred_action else "object"))
        ax, ay = _weighted_anchor(saliency, (x, y, w, h))
        action_x = semantic_point.get("action_point_x")
        action_y = semantic_point.get("action_point_y")
        if action_x is not None and action_y is not None:
            ax = _clamp(float(action_x)) * width
            ay = _clamp(float(action_y)) * height
        elif semantic_point.get("anchor_x") is not None and semantic_point.get("anchor_y") is not None:
            # A vision-language model's semantic anchor carries more meaning
            # than the brightest texture inside the box (especially in art).
            ax = _clamp(float(semantic_point["anchor_x"])) * width
            ay = _clamp(float(semantic_point["anchor_y"])) * height
        path_language = f"{label} {semantic_point.get('reason', '')}".lower()
        if action_x is None and action_y is None and any(term in path_language for term in (
            "point of contact", "wand", "staff", "brush", "pointer", "rod", "spear"
        )):
            endpoint = _infer_path_endpoint(
                image, (x, y, w, h), (ax, ay),
                prefer_lower=any(term in path_language for term in ("ground", "floor", "earth", "below")),
                horizontal_hint=-1 if "left hand" in path_language else (1 if "right hand" in path_language else 0),
            )
            if endpoint:
                action_x, action_y = endpoint
                ax, ay = action_x * width, action_y * height
        nw, nh = w / width, h / height
        safe_vertical = _safe_zoom(nw, nh, 9 / 16, source_aspect=width / height)
        safe_horizontal = _safe_zoom(nw, nh, 16 / 9, source_aspect=width / height)
        rec_vertical, quality_vertical = _recommended_zoom(nw, nh, 9 / 16, confidence, kind, width / height)
        rec_horizontal, quality_horizontal = _recommended_zoom(nw, nh, 16 / 9, confidence, kind, width / height)
        raw_keywords = semantic_point.get("keywords") or semantic_point.get("required_elements") or []
        keywords = [str(item).strip() for item in raw_keywords if str(item).strip()]
        regions.append(Region(
            id=f"region-{index + 1}",
            label=label,
            x=round(x / width, 6),
            y=round(y / height, 6),
            width=round(nw, 6),
            height=round(nh, 6),
            anchor_x=round(_clamp(ax / width, 0.03, 0.97), 6),
            anchor_y=round(_clamp(ay / height, 0.03, 0.97), 6),
            confidence=round(float(confidence), 4),
            source=source,
            reason=str(semantic_point.get("reason") or "High semantic or visual importance with a format-safe crop."),
            safe_zoom_vertical=round(safe_vertical, 3),
            safe_zoom_horizontal=round(safe_horizontal, 3),
            kind=kind,
            keywords=keywords,
            action_point_x=round(_clamp(float(action_x)), 6) if action_x is not None else None,
            action_point_y=round(_clamp(float(action_y)), 6) if action_y is not None else None,
            recommended_zoom_vertical=round(rec_vertical, 3),
            recommended_zoom_horizontal=round(rec_horizontal, 3),
            quality_score=round(max(quality_vertical, quality_horizontal), 4),
        ))

    full_region = Region(
        id="region-overview",
        label="Full composition",
        x=0.0,
        y=0.0,
        width=1.0,
        height=1.0,
        anchor_x=0.5,
        anchor_y=0.5,
        confidence=1.0,
        source="composition",
        reason="Establishing view of the complete artwork.",
        safe_zoom_vertical=1.0,
        safe_zoom_horizontal=1.0,
        kind="composition",
        keywords=["painting", "artwork", "composition", "scene", "landscape"],
        action_point_x=None,
        action_point_y=None,
        recommended_zoom_vertical=1.0,
        recommended_zoom_horizontal=1.0,
        quality_score=1.0,
    )
    regions.insert(0, full_region)

    # Opening-frame scores live beside the regions, so prompts that list the
    # regions do not change.
    cascade_path = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
    face_detector = cv2.CascadeClassifier(str(cascade_path))
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    first_frame = {
        "version": FIRST_FRAME_VERSION, "aspect": "9:16",
        "note": "Informative heuristic measured in the vertical crop the camera shows; it does not choose the hook.",
        "regions": {
            region.id: first_frame_metrics(image, gray, saliency, asdict(region), None if face_detector.empty() else face_detector)
            for region in regions if region.id != "region-overview"
        },
    }

    if heatmap_path:
        heat = np.uint8(np.clip(saliency * 255, 0, 255))
        heat = cv2.applyColorMap(heat, cv2.COLORMAP_TURBO)
        overlay = cv2.addWeighted(image, 0.62, heat, 0.38, 0)
        cv2.imwrite(str(heatmap_path), overlay)

    return {
        "engine": "opencv-semantic-action-regions-v2",
        "image": {"width": width, "height": height},
        "regions": [asdict(region) for region in regions],
        "recommended_points": [
            {
                "label": region.label,
                "x": region.anchor_x,
                "y": region.anchor_y,
                "zoom_vertical": region.safe_zoom_vertical,
                "zoom_horizontal": region.safe_zoom_horizontal,
                "recommended_zoom_vertical": region.recommended_zoom_vertical,
                "recommended_zoom_horizontal": region.recommended_zoom_horizontal,
                "kind": region.kind,
                "quality_score": region.quality_score,
                "confidence": region.confidence,
                "region_id": region.id,
            }
            for region in regions
        ],
        "heatmap_filename": Path(heatmap_path).name if heatmap_path else None,
        "first_frame": first_frame,
    }
