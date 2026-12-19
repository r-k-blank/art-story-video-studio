"""Visual indicators (ring, trace, label, loupe) and split-screen comparisons.

Timing and geometry mirror app/static/visual-layers.js; keep both in step
(pinned by tests). This module is the geometric authority: it plans the layers
from the narration, verifies every one against the real camera path, and
draws them on export frames. Zero layers is a valid result.
"""
from __future__ import annotations

import hashlib
import math
import re
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw

from .camera_framing import crop_fractions, region_framing, visible_fraction
from .camera_renderer import (_font, _minimum_jerk, build_camera_path, camera_affine_function,
                              camera_frame_drawer, prepared_camera_plan)
from .editorial_planner import CONTRAST_WORDS, _named_region, _subject_tokens, _tokens

VISUAL_LAYERS_VERSION = 1
INDICATOR_KINDS = ("ring", "trace", "label", "loupe")
# Mirrors INDICATOR_STYLE: the caption emphasis colour (#ffd75b) in BGR.
ACCENT_BGR = (91, 215, 255)
LINE_RATIO, RING_SCALE, RING_PAD_RATIO = .0045, 1.15, .012
LABEL_FONT_RATIO, LABEL_GAP_RATIO = .034, .018
LOUPE_RADIUS_RATIO, LOUPE_BORDER_RATIO, LOUPE_MAX_SCALE, LOUPE_MIN_GAIN = .17, .006, 2.2, 1.6
DRAW_SECONDS, FADE_IN_SECONDS, FADE_OUT_SECONDS = .4, .2, .25
INDICATOR_MIN_SECONDS, INDICATOR_MAX_SECONDS, INDICATOR_SPACING_SECONDS = 1.5, 4.0, 10.0
SPLIT_SLIDE_SECONDS, SPLIT_MIN_SECONDS, SPLIT_MAX_SECONDS, SPLIT_PUSH = .35, 2.0, 5.0, 1.04
SPLIT_SPACING_SECONDS, SPLIT_MAX_COUNT, SPLIT_LINE_RATIO = 12.0, 2, .004
# The search timer of a "Spot it" challenge: a thin bar under the headline that
# drains while the viewer searches. Mirrors TIMER_STYLE in visual-layers.js.
TIMER_WIDTH_RATIO, TIMER_THICKNESS_RATIO, TIMER_MIN_SECONDS, TIMER_DEFAULT_TOP = .56, .009, 1.5, .1
# The "lantern" (presentation.visual.dim = "auto"): while a ring, outline or label
# shows a detail, the rest of the frame darkens by up to DIM_STRENGTH outside the
# ring's ellipse, with a soft edge DIM_FEATHER ring-radii wide. Mirrors DIM_STYLE.
DIM_STRENGTH, DIM_FEATHER = .55, .6
DIM_KINDS = ("ring", "trace", "label")
LABEL_PLACEMENTS = ("above", "below", "right", "left")
LOUPE_PLACEMENTS = ("upper-left", "upper-right", "middle-left", "middle-right")
LOUPE_ROWS = {"upper": .32, "middle": .52}

LOOK_CUES = re.compile(r"\b(look(?:s|ing)?\s+(?:back\s+(?:at|to)|up\s+at|down\s+at|at|closely|closer|again|here|there)|notice[sd]?"
                       r"|see\s+(?:how|the|that|her|his|its|this|those|these|where)|watch|follow|spot|find|trace)\b", re.IGNORECASE)
TRACE_CUES = re.compile(r"\b(follow|trace|outline|shape|curve|contour|edge|line)s?\b", re.IGNORECASE)
LOUPE_CUES = re.compile(r"\b(tiny|minute|barely|detail|details|closer|close up|signature|inscription|letters|lettering|reflection|reflected|small)\b",
                        re.IGNORECASE)
# A split screen needs the narration to set two details against each other.
# Contrast words divide a sentence: one detail must be named before the word
# and the other after it ("the masts rise, while waves break"). Relation words
# compare inside one clause ("the stove and the umbrella answer each other").
# Words that are mostly spatial or descriptive ("like", "between", "faces")
# are not comparisons; in 38 real narrations they paired a subject with itself.
CONTRAST_RELATIONS = (set(CONTRAST_WORDS) - {"contrast"}) | {"whereas", "other"}
SYMMETRIC_RELATIONS = {"both", "same", "mirror", "mirrors", "mirrored", "mirroring", "echo", "echoes", "echoed", "echoing",
                       "answer", "answers", "answered", "compare", "compared", "match", "matches", "matched", "matching", "opposite",
                       "twin", "twins", "rhyme", "rhymes", "parallel", "parallels", "versus", "contrast", "contrasts", "contrasted"}
RELATION_CUES = CONTRAST_RELATIONS | SYMMETRIC_RELATIONS
# Two outline boxes sharing more than half of the smaller one show the same subject.
SPLIT_MAX_OVERLAP = .5
JOINERS = {"of", "the", "a", "an", "in", "on", "with"}
# A hyphen before one of these words stands for a dash ("a fine brush-but the canvas").
DASH_WORDS = r"(?:but|and|or|nor|not|yet|so|then|no|the|a|an|to|which|who|while|as|only)"
# Words that end a region label's naming phrase ("woman | resting her hand on ...").
HEAD_BREAKS = {"in", "on", "at", "with", "beside", "near", "above", "below", "under", "beneath", "behind", "across", "over", "against",
               "by", "for", "from", "into", "through", "toward", "towards", "around", "inside", "outside", "along", "upon", "within",
               "while", "to", "as", "that", "which", "who", "where", "whose"}
ING_NOUNS = {"painting", "building", "ceiling", "clothing", "wedding", "railing", "string", "ring", "king", "wing", "evening", "morning",
             "awning", "stocking", "stockings", "bedding", "drawing", "carving", "engraving", "lightning", "offering", "opening",
             "pudding", "sapling", "seedling", "sibling", "swing", "thing", "writing", "landing", "dwelling", "lining", "earring", "earrings"}
# A first-mention circle only helps when the subject is hard to find in the frame.
LOCATE_MAX_SHARE = .12
OPENING_CLEAR_SECONDS = 1.0


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


# ---- Shared timing and geometry (mirrors visual-layers.js) -----------------

def indicator_envelope(indicator: dict[str, Any], time: float) -> dict[str, float] | None:
    start, end = float(indicator.get("start_seconds", 0)), float(indicator.get("end_seconds", 0))
    if not end > start or not start <= time < end:
        return None
    elapsed, remaining = time - start, end - time
    return {"draw": _minimum_jerk(elapsed / DRAW_SECONDS),
            "alpha": _clamp(min(elapsed / FADE_IN_SECONDS, remaining / FADE_OUT_SECONDS), 0.0, 1.0)}


def ring_geometry(rect: tuple[float, float, float, float], width: float) -> dict[str, float]:
    x, y, w, h = rect
    pad = RING_PAD_RATIO * width
    return {"cx": x + w / 2, "cy": y + h / 2, "rx": w / 2 * RING_SCALE + pad, "ry": h / 2 * RING_SCALE + pad,
            "thickness": max(2, round(LINE_RATIO * width))}


def dim_amount(distance: Any) -> Any:
    """0 inside the ring's ellipse (distance <= 1), 1 beyond its feathered edge."""
    t = np.clip((np.asarray(distance, dtype=np.float64) - 1.0) / DIM_FEATHER, 0.0, 1.0)
    return t * t * (3 - 2 * t)


def ring_arc(fraction: float) -> tuple[float, float]:
    return -90.0, -90.0 + 360.0 * _clamp(fraction, 0.0, 1.0)


def label_box(rect: tuple[float, float, float, float], placement: str, text_width: float, font_size: float, width: float) -> tuple[float, float, float, float]:
    x, y, w, h = rect
    gap = LABEL_GAP_RATIO * width
    bw, bh = text_width + font_size * .9, font_size * 1.6
    cx, cy = x + w / 2, y + h / 2
    if placement == "above":
        return cx - bw / 2, y - gap - bh, bw, bh
    if placement == "below":
        return cx - bw / 2, y + h + gap, bw, bh
    if placement == "left":
        return x - gap - bw, cy - bh / 2, bw, bh
    return x + w + gap, cy - bh / 2, bw, bh


def label_font_size(width: float) -> int:
    return round(LABEL_FONT_RATIO * width)


def loupe_geometry(placement: str, width: float, height: float, sides: float = .1) -> dict[str, float]:
    r = LOUPE_RADIUS_RATIO * width
    row, _, column = str(placement).partition("-")
    cx = width * sides + r if column == "left" else width * (1 - sides) - r
    return {"cx": cx, "cy": height * LOUPE_ROWS.get(row, LOUPE_ROWS["middle"]), "r": r,
            "border": max(2, round(LOUPE_BORDER_RATIO * width))}


def timer_state(timer: dict[str, Any], time: float) -> dict[str, float] | None:
    """Share of the search time left and the bar's opacity, or None when inactive."""
    start, end = float(timer.get("start_seconds", 0)), float(timer.get("end_seconds", 0))
    if not (end > start) or not (start <= time < end):
        return None
    elapsed, remaining = time - start, end - time
    return {"remaining": _clamp(remaining / (end - start), 0.0, 1.0),
            "alpha": _clamp(min(elapsed / FADE_IN_SECONDS, remaining / FADE_OUT_SECONDS), 0.0, 1.0)}


def timer_geometry(width: float, height: float, top: float) -> dict[str, float]:
    """The bar's ends, centre line and thickness in output pixels."""
    thickness = max(2, round(TIMER_THICKNESS_RATIO * width))
    half = TIMER_WIDTH_RATIO * width / 2
    return {"x0": width / 2 - half + thickness / 2, "x1": width / 2 + half - thickness / 2, "y": top * height + thickness / 2, "thickness": thickness}


def polyline_prefix(points: list[list[float]], fraction: float) -> list[list[float]]:
    if len(points) < 2:
        return []
    lengths = [0.0]
    for a, b in zip(points, points[1:]):
        lengths.append(lengths[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
    total = lengths[-1]
    if total <= 0:
        return []
    goal = total * _clamp(fraction, 0.0, 1.0)
    result = [list(points[0])]
    for index in range(1, len(points)):
        if lengths[index] <= goal:
            result.append(list(points[index]))
            continue
        t = (goal - lengths[index - 1]) / max(1e-9, lengths[index] - lengths[index - 1])
        a, b = points[index - 1], points[index]
        result.append([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
        break
    return result


def split_state(split: dict[str, Any], time: float) -> dict[str, float] | None:
    start, end = float(split.get("start_seconds", 0)), float(split.get("end_seconds", 0))
    if not end > start or not start <= time < end:
        return None
    elapsed, remaining = time - start, end - time
    slide = _minimum_jerk(min(elapsed, remaining) / SPLIT_SLIDE_SECONDS)
    return {"offset": 1.0 - slide, "push": 1.0 + (SPLIT_PUSH - 1.0) * _clamp(elapsed / (end - start), 0.0, 1.0)}


def panel_zoom_limit(source_w: float, source_h: float, panel_w: float, panel_h: float) -> float:
    """Zoom beyond which a split panel upscales the source more than 2.2x."""
    bw, bh = crop_fractions(source_w / max(1.0, source_h), panel_w / panel_h)
    return max(1.0, min(4.2, bw * source_w / panel_w * 2.2, bh * source_h / panel_h * 2.2))


# ---- Planning ---------------------------------------------------------------

def _rect_in_frame(region: dict[str, Any], matrix: np.ndarray, source_w: int, source_h: int) -> tuple[float, float, float, float]:
    sx, sy, tx, ty = matrix[0, 0], matrix[1, 1], matrix[0, 2], matrix[1, 2]
    x0 = (float(region["x"]) * source_w - tx) / sx
    y0 = (float(region["y"]) * source_h - ty) / sy
    return x0, y0, float(region["width"]) * source_w / sx, float(region["height"]) * source_h / sy


def _inside_share(rect: tuple[float, float, float, float], left: float, top: float, right: float, bottom: float) -> float:
    x, y, w, h = rect
    if w <= 0 or h <= 0:
        return 0.0
    overlap = max(0.0, min(x + w, right) - max(x, left)) * max(0.0, min(y + h, bottom) - max(y, top))
    return overlap / (w * h)


def _intersects(a: tuple[float, float, float, float], b: tuple[float, float, float, float], margin: float = 0.0) -> bool:
    return (a[0] < b[0] + b[2] + margin and b[0] < a[0] + a[2] + margin
            and a[1] < b[1] + b[3] + margin and b[1] < a[1] + a[3] + margin)


def _sentences(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    current: list[tuple[int, dict[str, Any]]] = []
    for index, word in enumerate(words):
        current.append((index, word))
        if re.search(r"[.!?][\"'’”)]*$", str(word.get("word", ""))) or index == len(words) - 1:
            result.append({"words": current, "text": " ".join(str(item.get("word", "")) for _, item in current),
                           "start": float(current[0][1]["start"]), "end": float(current[-1][1]["end"])})
            current = []
    return result


def _word_at_char(sentence: dict[str, Any], position: int) -> int:
    """Index inside the sentence of the word that contains a character position."""
    offset = 0
    for index, (_, word) in enumerate(sentence["words"]):
        offset += len(str(word.get("word", ""))) + 1
        if offset > position:
            return index
    return len(sentence["words"]) - 1


def _first_mention(sentence: dict[str, Any], region: dict[str, Any]) -> int | None:
    subject = _subject_tokens(region)
    for index, (_, word) in enumerate(sentence["words"]):
        if _tokens(word.get("word")) & subject:
            return index
    return None


def _spoken_word(word: Any) -> str:
    """A caption word without punctuation, cut at a hyphen used as a dash."""
    text = re.split(rf"[-‐‑–—](?={DASH_WORDS}\b)", str(word or ""), maxsplit=1, flags=re.IGNORECASE)[0]
    return re.sub(r"^[^\w']+|[^\w']+$", "", text)


def _spoken_label(sentence: dict[str, Any], region: dict[str, Any]) -> tuple[str, bool] | None:
    """The spoken words that name the region (at most three), as a short label,
    and whether they include a name (capitalised inside the sentence)."""
    subject = _subject_tokens(region)
    words = [_spoken_word(word.get("word")) for _, word in sentence["words"]]
    best: list[str] = []
    best_start = 0
    index = 0
    while index < len(words):
        if not (_tokens(words[index]) & subject):
            index += 1
            continue
        run, end = [words[index]], index + 1
        while end < len(words) and len(run) < 3 and (words[end].lower() in JOINERS or _tokens(words[end]) & subject):
            run.append(words[end])
            end += 1
        while run and run[-1].lower() in JOINERS:
            run.pop()
        if len(run) > len(best):
            best, best_start = run, index
        index = end
    if not best:
        return None
    proper = any(word[:1].isupper() for offset, word in enumerate(best) if best_start + offset > 0)
    text = " ".join(best)
    return text[:1].upper() + text[1:], proper


def _label_heads(region: dict[str, Any]) -> set[str]:
    """The nouns a region label is about: the last word of each part of its
    naming phrase ("Skull and raven at bottom left" → skull, raven;
    "Woman resting her hand on the man's shoulder" → woman)."""
    words = re.findall(r"[A-Za-z0-9'’-]+", str(region.get("label", region.get("focus_label", ""))))
    phrase: list[str] = []
    for index, word in enumerate(words):
        lower = word.lower().replace("’", "'")
        if index and (lower in HEAD_BREAKS or (lower.endswith("ing") and len(lower) > 5 and lower not in ING_NOUNS)):
            break
        phrase.append(lower)
    heads: set[str] = set()
    part: list[str] = []
    for word in phrase + ["and"]:
        if word in {"and", "or", "of", "&"}:
            if part:
                heads |= _tokens(part[-1])
            part = []
        else:
            part.append(word)
    return heads


def label_names_region(label: str, proper: bool, region: dict[str, Any], regions: list[dict[str, Any]]) -> bool:
    """A label is worth drawing when it names this region's own subject: at least
    two words or a name, and its words point at this subject rather than at a
    neighbour ("Older man" over the woman's hand on his shoulder is refused)."""
    words = label.split()
    if len(words) < 2 and not proper:
        return False
    tokens = _tokens(label)
    if tokens & _label_heads(region):
        return True
    last = _tokens(words[-1])
    others = set().union(*(_label_heads(other) for other in regions if other.get("id") != region.get("id")))
    return bool(last) and last <= _subject_tokens(region) and not last & others


def label_tokens_supported(label: str, region: dict[str, Any], claims: list[str]) -> bool:
    """A label may only use words of its region's label/keywords or of a supported claim."""
    allowed = _subject_tokens(region) | set().union(*(_tokens(claim) for claim in claims)) if claims else _subject_tokens(region)
    tokens = _tokens(label)
    return bool(tokens) and tokens <= allowed


def _stable_id(prefix: str, *parts: Any) -> str:
    return f"{prefix}-" + hashlib.sha1("|".join(str(part) for part in parts).encode("utf-8")).hexdigest()[:12]


def _mask_contour(path: str, source_w: int, source_h: int) -> list[list[float]] | None:
    mask = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if mask is None or not np.any(mask):
        return None
    if mask.shape[:2] != (source_h, source_w):
        mask = cv2.resize(mask, (source_w, source_h), interpolation=cv2.INTER_LINEAR)
    contours, _ = cv2.findContours((mask >= 128).astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not contours:
        return None
    largest = max(contours, key=cv2.contourArea)
    if cv2.contourArea(largest) < 0.0005 * source_w * source_h:
        return None
    epsilon = 0.002 * cv2.arcLength(largest, True)
    simplified = cv2.approxPolyDP(largest, epsilon, True)
    while len(simplified) > 120:
        epsilon *= 1.5
        simplified = cv2.approxPolyDP(largest, epsilon, True)
    points = [[round(float(p[0][0]) / source_w, 4), round(float(p[0][1]) / source_h, 4)] for p in simplified]
    return points + [points[0]] if len(points) >= 3 else None


class _Camera:
    """The real camera path of the export, sampled for verification."""

    def __init__(self, document: dict[str, Any]):
        image = document.get("image_dimensions") or {}
        self.source_w, self.source_h = int(image["width"]), int(image["height"])
        self.width, self.height = int(document.get("width", 1080)), int(document.get("height", 1920))
        self.fps = int(document.get("fps", 30))
        plan = {"fps": self.fps, "duration": float(document["duration"]), "beats": document.get("beats") or []}
        plan, whole = prepared_camera_plan(plan, self.source_w, self.source_h, self.width, self.height)
        self.path, _ = build_camera_path(plan)
        self.affine = camera_affine_function(self.source_w, self.source_h, self.width, self.height, whole)
        self.beats = plan.get("beats") or []

    def frames(self, start: float, end: float) -> list[int]:
        first = max(0, int(math.floor(start * self.fps)))
        last = min(len(self.path) - 1, int(math.ceil(end * self.fps)) - 1)
        step = max(1, self.fps // 6)
        indices = list(range(first, last + 1, step))
        return indices + ([last] if indices and indices[-1] != last else [])

    def matrix(self, frame: int) -> np.ndarray:
        x, y, zoom = self.path[frame]
        return self.affine(float(x), float(y), float(zoom))[0]

    def rect(self, region: dict[str, Any], frame: int) -> tuple[float, float, float, float]:
        return _rect_in_frame(region, self.matrix(frame), self.source_w, self.source_h)

    def whole_during(self, start: float, end: float) -> bool:
        return any(beat.get("framing") == "whole" and float(beat.get("start_seconds", 0)) < end and float(beat.get("end_seconds", 0)) > start
                   for beat in self.beats)


def _bounds(document: dict[str, Any], camera: _Camera, time_start: float, time_end: float) -> tuple[float, float, float, float]:
    """Frame area free of the headline (while it shows) and of the caption band."""
    safe = document.get("safe_zone") or {}
    sides = float(safe.get("sides", .08))
    top = float(safe.get("top", .08)) * camera.height
    headline = document.get("headline")
    if headline and float(headline.get("start", 0)) < time_end and float(headline.get("end", 0)) > time_start:
        top = max(top, float(headline.get("bottom", .24)) * camera.height)
    bottom = (1.0 - float(safe.get("bottom", .2)) - .1) * camera.height
    return sides * camera.width, top, (1 - sides) * camera.width, bottom


def _verify_indicator(candidate: dict[str, Any], region: dict[str, Any], camera: _Camera, document: dict[str, Any]) -> str | None:
    """None when the indicator stays legible and beside its subject for its whole interval."""
    start, end = candidate["start_seconds"], candidate["end_seconds"]
    frames = camera.frames(start, end)
    if not frames:
        return "the moment falls outside the camera path"
    left, top, right, bottom = _bounds(document, camera, start, end)
    headline = document.get("headline")
    headline_bottom = (float(headline.get("bottom", .24)) * camera.height
                       if headline and float(headline.get("start", 0)) < end and float(headline.get("end", 0)) > start else 0.0)
    frame_area = camera.width * camera.height
    rects = [camera.rect(region, frame) for frame in frames]
    if min(_inside_share(rect, 0, 0, camera.width, camera.height) for rect in rects) < .98:
        return "the subject is not completely in the frame for the whole moment"
    kind = candidate["kind"]
    if kind == "ring":
        locate = candidate.get("cue") == "first mention"
        for rect in rects:
            if rect[2] * rect[3] > .45 * frame_area:
                return "the subject already fills the frame"
            if locate and rect[2] * rect[3] > LOCATE_MAX_SHARE * frame_area:
                return "the subject is already easy to find"
            if rect[2] * rect[3] < .0015 * frame_area:
                return "the subject is too small to circle"
            ring = ring_geometry(rect, camera.width)
            box = (ring["cx"] - ring["rx"], ring["cy"] - ring["ry"], 2 * ring["rx"], 2 * ring["ry"])
            if _inside_share(box, 0, 0, camera.width, camera.height) < .999 or box[1] < headline_bottom:
                return "the circle would leave the frame or cover the headline"
        return None
    if kind == "trace":
        contour = candidate.get("contour") or []
        for frame in frames:
            matrix = camera.matrix(frame)
            points = [((px * camera.source_w - matrix[0, 2]) / matrix[0, 0], (py * camera.source_h - matrix[1, 2]) / matrix[1, 1]) for px, py in contour]
            if sum(0 <= x <= camera.width and 0 <= y <= camera.height for x, y in points) < .98 * len(points):
                return "the outline would leave the frame"
        return None
    if kind == "label":
        font_size = label_font_size(camera.width)
        text_width = float(_font(font_size, bold=True).getbbox(candidate["label"])[2]) * 1.08
        for placement in LABEL_PLACEMENTS:
            fits = True
            for rect in rects:
                if rect[2] * rect[3] > .2 * frame_area:
                    return "the subject is already large and readable"
                box = label_box(rect, placement, text_width, font_size, camera.width)
                if (box[0] < left or box[1] < top or box[0] + box[2] > right or box[1] + box[3] > bottom
                        or _intersects(box, rect)):
                    fits = False
                    break
            if fits:
                candidate["placement"] = placement
                return None
        return "there is no free space beside the subject for a label"
    if kind == "loupe":
        region_px = max(float(region["width"]) * camera.source_w, float(region["height"]) * camera.source_h) * 1.25
        diameter = 2 * LOUPE_RADIUS_RATIO * camera.width
        # Planned at the export size, so 2.2 output pixels per source pixel is the
        # same resolution limit as the camera's.
        scale = min(LOUPE_MAX_SCALE, diameter / max(1.0, region_px))
        main_scale = max(1.0 / camera.matrix(frame)[0, 0] for frame in frames)
        if scale < LOUPE_MIN_GAIN * main_scale:
            return "the camera already shows the detail at the size a loupe could add"
        safe_sides = float((document.get("safe_zone") or {}).get("sides", .08))
        for placement in LOUPE_PLACEMENTS:
            loupe = loupe_geometry(placement, camera.width, camera.height, safe_sides)
            circle = (loupe["cx"] - loupe["r"], loupe["cy"] - loupe["r"], 2 * loupe["r"], 2 * loupe["r"])
            if circle[1] < top or circle[1] + circle[3] > bottom:
                continue
            if all(not _intersects(circle, rect, camera.width * .02) for rect in rects):
                candidate["placement"] = placement
                # Rounded up, so the stored loupe never magnifies past the limit.
                candidate["source_radius"] = math.ceil(loupe["r"] / scale / camera.source_w * 1e5) / 1e5
                return None
        return "every loupe position would cover the subject"
    return "unknown indicator"


def _box_overlap(a: dict[str, Any], b: dict[str, Any]) -> float:
    """Shared area of two outline boxes as a share of the smaller box."""
    width = max(0.0, min(float(a["x"]) + float(a["width"]), float(b["x"]) + float(b["width"])) - max(float(a["x"]), float(b["x"])))
    height = max(0.0, min(float(a["y"]) + float(a["height"]), float(b["y"]) + float(b["height"])) - max(float(a["y"]), float(b["y"])))
    smaller = min(float(a["width"]) * float(a["height"]), float(b["width"]) * float(b["height"]))
    return width * height / smaller if smaller > 0 else 1.0


def _compared_pair(text: str, regions: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """Two regions the sentence sets against each other, or None."""
    for match in re.finditer(r"[a-z']+", text.lower()):
        if match.group(0) in CONTRAST_RELATIONS:
            first = _named_region(text[:match.start()], regions, None)
            second = _named_region(text[match.end():], regions, None, {first["id"]}) if first else None
            if first and second:
                return first, second
    for clause in re.split(r"[:;,–—]|\s-\s", text):
        if set(re.findall(r"[a-z']+", clause.lower())) & SYMMETRIC_RELATIONS:
            first = _named_region(clause, regions, None)
            second = _named_region(clause, regions, None, {first["id"]}) if first else None
            if first and second:
                return first, second
    return None


def _plan_splits(document: dict[str, Any], camera: _Camera, sentences: list[dict[str, Any]], regions: list[dict[str, Any]],
                 rejected: list[dict[str, Any]]) -> list[dict[str, Any]]:
    duration = float(document["duration"])
    panel_w, panel_h = camera.width, camera.height / 2
    source_aspect = camera.source_w / camera.source_h
    panel_aspect = panel_w / panel_h
    limit = panel_zoom_limit(camera.source_w, camera.source_h, panel_w, panel_h)
    headline = document.get("headline") or {}
    splits: list[dict[str, Any]] = []
    for index, sentence in enumerate(sentences):
        if index == 0 or index == len(sentences) - 1 or len(splits) >= SPLIT_MAX_COUNT:
            continue
        pair = _compared_pair(sentence["text"], regions)
        if not pair:
            continue
        first, second = pair
        start = max(0.0, sentence["start"] - .15)
        end = min(duration, max(sentence["end"] + .3, start + SPLIT_MIN_SECONDS), start + SPLIT_MAX_SECONDS)
        reason = None
        if end - start < SPLIT_MIN_SECONDS:
            reason = "the sentence is too short for a comparison"
        elif start < 3.0 or (headline and start < float(headline.get("end", 0))):
            reason = "the opening keeps the hook's single subject"
        elif camera.whole_during(start, end):
            reason = "the whole painting is on screen"
        elif splits and start - splits[-1]["start_seconds"] < SPLIT_SPACING_SECONDS:
            reason = "another comparison is too recent"
        elif any(not region.get("width") or not region.get("height") for region in (first, second)):
            reason = "a subject has no verified outline box"
        elif _box_overlap(first, second) > SPLIT_MAX_OVERLAP:
            reason = "the two details overlap, so both halves would show the same subject"
        if reason is None:
            frames = camera.frames(start, end)
            shares = [min(_inside_share(camera.rect(region, frame), 0, 0, camera.width, camera.height) for region in (first, second)) for frame in frames]
            if shares and min(shares) >= .9:
                reason = "the frame already shows both subjects"
        panels: list[dict[str, Any]] = []
        if reason is None:
            order = sorted((first, second), key=lambda region: _first_mention(sentence, region) or 0)
            for region in order:
                framed = region_framing({**region, "_max_zoom": limit / SPLIT_PUSH}, "medium", source_aspect, panel_aspect)
                zoom = _clamp(framed["zoom"], 1.0, limit / SPLIT_PUSH)
                pose = {"x": framed["x"], "y": framed["y"], "zoom": zoom}
                pushed = {**pose, "zoom": zoom * SPLIT_PUSH}
                if min(visible_fraction(region, pose, source_aspect, panel_aspect), visible_fraction(region, pushed, source_aspect, panel_aspect)) < .9:
                    reason = f"{region.get('label', 'a subject')} does not fit in half of the frame"
                    break
                panels.append({"region_id": region["id"], "label": str(region.get("label", ""))[:80],
                               "x": round(float(pose["x"]), 4), "y": round(float(pose["y"]), 4), "zoom": round(float(zoom), 4)})
        if reason:
            rejected.append({"kind": "split", "start_seconds": round(start, 2), "region_ids": [first["id"], second["id"]], "reason": reason})
            continue
        splits.append({"id": _stable_id("split", panels[0]["region_id"], panels[1]["region_id"], sentence["words"][0][0]),
                       "start_seconds": round(start, 3), "end_seconds": round(end, 3), "top": panels[0], "bottom": panels[1],
                       "zoom_limit": round(limit, 3), "excerpt": sentence["text"][:300]})
    return splits


def plan_visual_layers(document: dict[str, Any]) -> dict[str, Any]:
    """Indicators and split screens for the narration and the final camera plan."""
    modes = document.get("modes") or {}
    words = [word for word in document.get("words") or []
             if math.isfinite(float(word.get("start", math.nan))) and math.isfinite(float(word.get("end", math.nan)))]
    regions = [region for region in document.get("regions") or [] if region.get("id") and region.get("id") != "region-overview"]
    duration = float(document.get("duration") or 0)
    report: dict[str, Any] = {"engine": "visual-layers-v1", "modes": modes}
    if not words or not regions or duration <= 0 or not document.get("image_dimensions"):
        return {"version": VISUAL_LAYERS_VERSION, "indicators": [], "splits": [], "rejected": [],
                "report": {**report, "insufficient": "Align the voice and analyze the artwork first."}}
    camera = _Camera(document)
    sentences = _sentences(words)
    by_id = {str(region["id"]): region for region in regions}
    disabled = set(document.get("disabled") or [])
    claims = [str(claim) for claim in document.get("claims") or []]
    masks = document.get("masks") or {}
    rejected: list[dict[str, Any]] = []
    searching = [(float(a), float(b)) for a, b in document.get("challenge") or []]
    splits = _plan_splits(document, camera, sentences, regions, rejected) if modes.get("split_screen") == "auto" else []
    for split in [s for s in splits if any(s["start_seconds"] < b and s["end_seconds"] > a for a, b in searching)]:
        splits.remove(split)
        rejected.append({"kind": "split", "id": split["id"], "region_id": split["top"]["region_id"], "start_seconds": split["start_seconds"],
                         "reason": "the viewer is still searching for the challenge's answer"})
    busy = [(float(a), float(b)) for a, b in document.get("avoid") or []] + [(s["start_seconds"], s["end_seconds"]) for s in splits]

    candidates: list[dict[str, Any]] = []
    if modes.get("indicators") == "auto":
        mentioned: set[str] = set()
        for sentence in sentences:
            cue = LOOK_CUES.search(sentence["text"])
            loupe_cue = LOUPE_CUES.search(sentence["text"])
            named_after = None
            if cue:
                named_after = _named_region(sentence["text"][cue.end():], regions, None) or _named_region(sentence["text"], regions, None)
            named = named_after or _named_region(sentence["text"], regions, None)
            if not named or not named.get("width") or not named.get("height"):
                continue
            mention = _first_mention(sentence, named)
            proposal: dict[str, Any] | None = None
            if cue and named_after:
                index = _word_at_char(sentence, cue.start())
                contour = None
                if TRACE_CUES.search(sentence["text"]) and masks.get(named["id"]):
                    contour = _mask_contour(masks[named["id"]], camera.source_w, camera.source_h)
                proposal = {"kind": "trace" if contour else "ring", "word": index, "cue": cue.group(0), **({"contour": contour} if contour else {})}
            elif loupe_cue and mention is not None:
                proposal = {"kind": "loupe", "word": min(mention, _word_at_char(sentence, loupe_cue.start())), "cue": loupe_cue.group(0)}
            elif named["id"] not in mentioned and mention is not None:
                spoken = _spoken_label(sentence, named)
                if spoken and label_tokens_supported(spoken[0], named, claims) and label_names_region(spoken[0], spoken[1], named, regions):
                    proposal = {"kind": "label", "word": mention, "cue": "first mention", "label": spoken[0]}
                elif _tokens(sentence["text"]) & _label_heads(named):
                    # The caption already says the words; a circle shows where they are.
                    proposal = {"kind": "ring", "word": mention, "cue": "first mention"}
            mentioned.add(named["id"])
            if not proposal:
                continue
            global_index, word = sentence["words"][proposal.pop("word")]
            # The opening frame stays clean: it is the frame a scrolling viewer judges.
            start = max(OPENING_CLEAR_SECONDS, float(word["start"]) - .1)
            candidates.append({"id": _stable_id("ind", proposal["kind"], named["id"], global_index), "region_id": named["id"],
                               "label_text": str(named.get("label", ""))[:80], "start_seconds": round(start, 3),
                               "latest_start": max(start, sentence["end"] - .3), "sentence_end": sentence["end"],
                               "excerpt": sentence["text"][:300], **proposal})

    def timed(candidate: dict[str, Any], start: float) -> dict[str, Any]:
        end = min(duration, start + _clamp(candidate["sentence_end"] + .5 - start, INDICATOR_MIN_SECONDS, INDICATOR_MAX_SECONDS))
        return {**candidate, "start_seconds": round(start, 3), "end_seconds": round(end, 3)}

    indicators: list[dict[str, Any]] = []
    for proposed in candidates:
        reason = None
        if proposed["id"] in disabled:
            reason = "turned off by the editor"
        elif indicators and proposed["start_seconds"] - indicators[-1]["start_seconds"] < INDICATOR_SPACING_SECONDS:
            reason = "another indicator is too recent (at most one every 10 s)"
        candidate = timed(proposed, proposed["start_seconds"])
        if reason is None:
            # The camera may still be travelling to the subject when it is named:
            # wait for it to arrive, while the sentence is still being spoken.
            delay = 0.0
            while True:
                candidate = timed(proposed, proposed["start_seconds"] + delay)
                if candidate["end_seconds"] - candidate["start_seconds"] < INDICATOR_MIN_SECONDS - 1e-6:
                    reason = "too little narration remains for the indicator"
                elif any(candidate["start_seconds"] < b and candidate["end_seconds"] > a for a, b in searching):
                    reason = "the viewer is still searching for the challenge's answer"
                elif any(candidate["start_seconds"] < b and candidate["end_seconds"] > a for a, b in busy):
                    reason = "a split screen or colour spotlight already guides this moment"
                else:
                    reason = _verify_indicator(candidate, by_id[candidate["region_id"]], camera, document)
                if reason is None or proposed["start_seconds"] + delay + .2 > proposed["latest_start"]:
                    break
                delay += .2
        for key in ("latest_start", "sentence_end"):
            candidate.pop(key, None)
        if reason:
            rejected.append({"kind": candidate["kind"], "id": candidate["id"], "region_id": candidate["region_id"],
                             "start_seconds": proposed["start_seconds"], "reason": reason})
            continue
        if candidate["kind"] == "label":
            candidate["text"] = candidate.pop("label")
        indicators.append(candidate)
    # A visible clock for the challenge: the bar drains until the answer comes.
    timers: list[dict[str, Any]] = []
    if modes.get("indicators") == "auto":
        headline = document.get("headline")
        for window_start, window_end in searching:
            start, end = max(OPENING_CLEAR_SECONDS, window_start), min(duration, window_end)
            if end - start < TIMER_MIN_SECONDS:
                rejected.append({"kind": "timer", "start_seconds": round(start, 2), "reason": "the search is too short for a timer"})
                continue
            under_headline = headline and float(headline.get("start", 0)) < end and float(headline.get("end", 0)) > start
            top = float(headline.get("bottom", .24)) if under_headline else float((document.get("safe_zone") or {}).get("top", TIMER_DEFAULT_TOP))
            timers.append({"id": _stable_id("timer", round(window_start, 3), round(window_end, 3)), "start_seconds": round(start, 3),
                           "end_seconds": round(end, 3), "top": round(_clamp(top, 0.0, .6), 4)})
    report.update({"indicators": len(indicators), "splits": len(splits), "timers": len(timers), "rejected": len(rejected),
                   "note": "Placed from the narration and verified against the real camera path; no AI request."})
    return {"version": VISUAL_LAYERS_VERSION, "indicators": indicators, "splits": splits, "timers": timers, "rejected": rejected[:40], "report": report}


# ---- Drawing ----------------------------------------------------------------

def _blend(frame: np.ndarray, overlay: np.ndarray, alpha: float, box: tuple[int, int, int, int]) -> None:
    x0, y0, x1, y1 = box
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(frame.shape[1], x1), min(frame.shape[0], y1)
    if x1 <= x0 or y1 <= y0 or alpha <= 0:
        return
    frame[y0:y1, x0:x1] = cv2.addWeighted(overlay[y0:y1, x0:x1], alpha, frame[y0:y1, x0:x1], 1.0 - alpha, 0)


class VisualLayerPainter:
    """Draws planned indicators and split screens on export frames."""

    def __init__(self, image: np.ndarray, plan: dict[str, Any], width: int, height: int):
        self.image = image
        self.source_h, self.source_w = image.shape[:2]
        self.width, self.height = width, height
        self.indicators = [item for item in plan.get("visual_indicators") or [] if item.get("kind") in INDICATOR_KINDS]
        self.splits = list(plan.get("visual_splits") or [])
        self.timers = list(plan.get("visual_timers") or [])
        self.dim = _clamp(float(plan.get("visual_dim") or 0.0), 0.0, DIM_STRENGTH)
        self._grid: tuple[np.ndarray, np.ndarray] | None = None
        self.regions = {str(region.get("id")): region for region in plan.get("visual_regions") or []}
        self.sides = float(plan.get("visual_safe_sides", .1))
        self.panel_height = height // 2
        self.panel_draw = camera_frame_drawer(image, {"beats": []}, width, self.panel_height)[0] if self.splits else None
        self._labels: dict[str, np.ndarray] = {}
        self.drawn_frames = 0

    def __bool__(self) -> bool:
        return bool(self.indicators or self.splits or self.timers)

    def apply(self, frame: np.ndarray, matrix: np.ndarray, now: float) -> np.ndarray:
        split = next((item for item in self.splits if split_state(item, now)), None)
        if split is not None:
            self.drawn_frames += 1
            return self._split(frame, split, split_state(split, now))
        active = [(item, indicator_envelope(item, now)) for item in self.indicators]
        active = [(item, envelope) for item, envelope in active if envelope]
        timers = [(item, timer_state(item, now)) for item in self.timers]
        timers = [(item, state) for item, state in timers if state]
        if not active and not timers:
            return frame
        frame = frame.copy()
        lit = next(((item, envelope) for item, envelope in active if self.dim and item.get("kind") in DIM_KINDS
                    and self.regions.get(str(item.get("region_id")))), None)
        if lit is not None:
            self._dim(frame, _rect_in_frame(self.regions[str(lit[0]["region_id"])], matrix, self.source_w, self.source_h), lit[1])
        for item, state in timers:
            self._timer(frame, item, state)
        for item, envelope in active:
            region = self.regions.get(str(item.get("region_id")))
            if not region:
                continue
            rect = _rect_in_frame(region, matrix, self.source_w, self.source_h)
            getattr(self, f"_{item['kind']}")(frame, item, rect, matrix, envelope)
        self.drawn_frames += 1
        return frame

    def _dim(self, frame, rect, envelope):
        ring = ring_geometry(rect, self.width)
        if self._grid is None:
            self._grid = (np.arange(self.width, dtype=np.float32) + .5, np.arange(self.height, dtype=np.float32) + .5)
        xs, ys = self._grid
        dx = ((xs - ring["cx"]) / max(1e-6, ring["rx"]))[None, :] ** 2
        dy = ((ys - ring["cy"]) / max(1e-6, ring["ry"]))[:, None] ** 2
        factor = 1.0 - self.dim * envelope["alpha"] * dim_amount(np.sqrt(dx + dy)).astype(np.float32)
        frame[:] = np.clip(np.rint(frame.astype(np.float32) * factor[:, :, None]), 0, 255).astype(np.uint8)

    def _timer(self, frame, item, state):
        bar = timer_geometry(self.width, self.height, float(item.get("top", TIMER_DEFAULT_TOP)))
        thickness, y = int(bar["thickness"]), bar["y"]
        filled = bar["x0"] + (bar["x1"] - bar["x0"]) * state["remaining"]
        shift = 4
        scale = 1 << shift
        point = lambda x: (round(x * scale), round(y * scale))
        track = frame.copy()
        cv2.line(track, point(bar["x0"]), point(bar["x1"]), (14, 12, 12), thickness, cv2.LINE_AA, shift)
        box = (int(bar["x0"]) - thickness - 2, int(y) - thickness - 2, int(bar["x1"]) + thickness + 2, int(y) + thickness + 2)
        _blend(frame, track, .45 * state["alpha"], box)
        if filled > bar["x0"] + .5:
            fill = frame.copy()
            cv2.line(fill, point(bar["x0"]), point(filled), ACCENT_BGR, thickness, cv2.LINE_AA, shift)
            _blend(frame, fill, state["alpha"], box)

    def _ring(self, frame, item, rect, matrix, envelope):
        ring = ring_geometry(rect, self.width)
        start, end = ring_arc(envelope["draw"])
        if end <= start:
            return
        overlay = frame.copy()
        shift = 4
        scale = 1 << shift
        cv2.ellipse(overlay, (round(ring["cx"] * scale), round(ring["cy"] * scale)), (round(ring["rx"] * scale), round(ring["ry"] * scale)),
                    0, start, end, ACCENT_BGR, int(ring["thickness"]), cv2.LINE_AA, shift)
        pad = int(ring["thickness"]) + 3
        _blend(frame, overlay, envelope["alpha"], (int(ring["cx"] - ring["rx"]) - pad, int(ring["cy"] - ring["ry"]) - pad,
                                                   int(ring["cx"] + ring["rx"]) + pad, int(ring["cy"] + ring["ry"]) + pad))

    def _trace(self, frame, item, rect, matrix, envelope):
        points = [[(px * self.source_w - matrix[0, 2]) / matrix[0, 0], (py * self.source_h - matrix[1, 2]) / matrix[1, 1]]
                  for px, py in item.get("contour") or []]
        drawn = polyline_prefix(points, envelope["draw"])
        if len(drawn) < 2:
            return
        overlay = frame.copy()
        thickness = max(2, round(LINE_RATIO * self.width))
        cv2.polylines(overlay, [np.rint(np.array(drawn) * 16).astype(np.int32)], False, ACCENT_BGR, thickness, cv2.LINE_AA, 4)
        xs, ys = [p[0] for p in drawn], [p[1] for p in drawn]
        _blend(frame, overlay, envelope["alpha"], (int(min(xs)) - thickness - 3, int(min(ys)) - thickness - 3, int(max(xs)) + thickness + 3, int(max(ys)) + thickness + 3))

    def _label_sprite(self, text: str) -> np.ndarray:
        if text not in self._labels:
            size = label_font_size(self.width)
            font = _font(size, bold=True)
            text_width = float(font.getbbox(text)[2])
            bw, bh = round(text_width + size * .9), round(size * 1.6)
            sprite = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
            draw = ImageDraw.Draw(sprite)
            draw.rounded_rectangle((0, 0, bw - 1, bh - 1), radius=round(bh * .28), fill=(12, 12, 14, 158))
            bar = max(2, round(LINE_RATIO * self.width))
            draw.rectangle((0, round(bh * .22), bar - 1, round(bh * .78)), fill=(255, 215, 91, 255))
            draw.text((size * .45 + bar * .5, bh / 2), text, font=font, fill=(255, 255, 255, 255), anchor="lm")
            self._labels[text] = np.array(sprite)
        return self._labels[text]

    def _label(self, frame, item, rect, matrix, envelope):
        sprite = self._label_sprite(str(item.get("text") or ""))
        size = label_font_size(self.width)
        box = label_box(rect, str(item.get("placement") or "above"), sprite.shape[1] - size * .9, size, self.width)
        x0, y0 = round(box[0]), round(box[1])
        h, w = sprite.shape[:2]
        fx0, fy0, fx1, fy1 = max(0, x0), max(0, y0), min(self.width, x0 + w), min(self.height, y0 + h)
        if fx1 <= fx0 or fy1 <= fy0:
            return
        part = sprite[fy0 - y0:fy1 - y0, fx0 - x0:fx1 - x0].astype(np.float32)
        alpha = part[:, :, 3:4] / 255.0 * envelope["alpha"]
        rgb = part[:, :, 2::-1]
        target = frame[fy0:fy1, fx0:fx1].astype(np.float32)
        frame[fy0:fy1, fx0:fx1] = np.clip(np.rint(rgb * alpha + target * (1 - alpha)), 0, 255).astype(np.uint8)

    def _loupe(self, frame, item, rect, matrix, envelope):
        loupe = loupe_geometry(str(item.get("placement")), self.width, self.height, self.sides)
        radius = loupe["r"]
        size = int(math.ceil(radius * 2)) + 2
        region = self.regions.get(str(item.get("region_id"))) or {}
        centre_x = (float(region.get("x", 0)) + float(region.get("width", 0)) / 2) * self.source_w
        centre_y = (float(region.get("y", 0)) + float(region.get("height", 0)) / 2) * self.source_h
        source_radius = float(item.get("source_radius", .05)) * self.source_w
        step = source_radius / radius
        origin_x, origin_y = loupe["cx"] - size / 2, loupe["cy"] - size / 2
        inset_matrix = np.array([[step, 0, centre_x - (loupe["cx"] - origin_x) * step], [0, step, centre_y - (loupe["cy"] - origin_y) * step]], dtype=np.float64)
        inset = cv2.warpAffine(self.image, inset_matrix, (size, size), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
        yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
        distance = np.hypot(xx + origin_x - loupe["cx"] + .5, yy + origin_y - loupe["cy"] + .5)
        alpha = (np.clip(radius - distance + .5, 0, 1) * envelope["alpha"])[:, :, None]
        x0, y0 = int(round(origin_x)), int(round(origin_y))
        fx0, fy0, fx1, fy1 = max(0, x0), max(0, y0), min(self.width, x0 + size), min(self.height, y0 + size)
        if fx1 <= fx0 or fy1 <= fy0:
            return
        sub = (slice(fy0 - y0, fy1 - y0), slice(fx0 - x0, fx1 - x0))
        target = frame[fy0:fy1, fx0:fx1].astype(np.float32)
        frame[fy0:fy1, fx0:fx1] = np.clip(np.rint(inset[sub].astype(np.float32) * alpha[sub] + target * (1 - alpha[sub])), 0, 255).astype(np.uint8)
        overlay = frame.copy()
        cv2.circle(overlay, (round(loupe["cx"] * 16), round(loupe["cy"] * 16)), round(radius * 16), ACCENT_BGR, int(loupe["border"]), cv2.LINE_AA, 4)
        pad = int(loupe["border"]) + 3
        _blend(frame, overlay, envelope["alpha"], (int(loupe["cx"] - radius) - pad, int(loupe["cy"] - radius) - pad, int(loupe["cx"] + radius) + pad, int(loupe["cy"] + radius) + pad))

    def _split(self, frame, split, state):
        assert self.panel_draw is not None
        out = frame.copy()
        shift = int(round(state["offset"] * self.width))
        for name, top in (("top", 0), ("bottom", self.panel_height)):
            pose = split[name]
            panel, _, _ = self.panel_draw(float(pose["x"]), float(pose["y"]), float(pose["zoom"]) * state["push"])
            rows = slice(top, top + self.panel_height)
            if shift >= self.width:
                continue
            if name == "top":
                out[rows, 0:self.width - shift] = panel[:, shift:]
            else:
                out[rows, shift:self.width] = panel[:, :self.width - shift]
        line = max(2, round(SPLIT_LINE_RATIO * self.width))
        visible = 1.0 - state["offset"]
        if visible > 0:
            overlay = out.copy()
            cv2.rectangle(overlay, (0, self.panel_height - line // 2), (self.width - 1, self.panel_height + (line - line // 2) - 1), ACCENT_BGR, -1)
            _blend(out, overlay, visible, (0, self.panel_height - line, self.width, self.panel_height + line))
        return out
