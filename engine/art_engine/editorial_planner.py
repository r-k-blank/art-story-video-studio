from __future__ import annotations

import math
import re
import copy
from dataclasses import dataclass
from typing import Any
from .camera_framing import (JOINABLE_MOTIONS, box_share_inside, region_framing, framing_change, viewport, region_zoom,
                             resolution_zoom_limit, visible_fraction)

PACING = {"calm": (4.8, 2.4, 7.0), "balanced": (3.8, 2.0, 5.6), "detailed": (2.9, 1.8, 4.4)}
# Below this viewport share, a named subject counts as off screen.
SUBJECT_VISIBLE_SHARE = .5
# A detail inside a named subject stands for that subject only while its box
# covers at least this share of the subject's box (a principal part, not a hand
# of a whole figure). Mirrored by DETAIL_COVERS_SUBJECT in narrative-camera.ts;
# keep both in step.
DETAIL_COVERS_SUBJECT = .2
# A hard cut between framings closer than this is a jump cut, not an edit.
JUMP_CUT_CHANGE = .3
# Framings closer than this read as the same shot when they return.
RETURN_CHANGE = .2

def _pacing(document: dict[str, Any]) -> tuple[float, float, float]:
    return PACING.get(str(document.get("camera_pacing", "detailed")), PACING["detailed"])

def _excerpt(document: dict[str, Any], start: float, end: float) -> str:
    words = [str(word.get("word", "")).strip() for word in document.get("words") or []
             if start <= float(word.get("start", 0)) < end]
    if words:
        return " ".join(words)
    return " ".join(str(cue.get("text", "")) for cue in document.get("cues") or []
                    if float(cue.get("end", 0)) > start and float(cue.get("start", 0)) < end)


STOP_WORDS = {
    "a", "an", "the", "to", "of", "in", "on", "and", "or", "but", "with", "for",
    "at", "by", "as", "from", "into", "his", "her", "its", "our", "your", "their",
    "this", "that", "is", "was", "were", "are", "be", "been", "being", "it", "they",
    "he", "she", "we", "you", "i", "not", "so", "than", "then", "there", "here",
    "these", "those", "him", "them", "who", "what", "which", "has", "have", "had", "does", "do", "did",
    "can", "will", "would", "about", "after", "before", "over", "under", "through", "around",
    "across", "between", "against", "along", "off", "out", "down", "up",
    # Descriptive and relational words name no subject on their own: "small"
    # must not send the camera to a "small picture" during "these small turns".
    # Mirrored by meaningfulTokens in region-matching.ts; keep both in step.
    "small", "large", "big", "little", "tall", "dark", "pale", "bright", "brighter", "light",
    "open", "closed", "right", "left", "lower", "upper", "behind", "beside", "above", "below",
    "near", "toward", "towards", "two", "three", "four", "more", "one", "first", "second",
    "last", "other", "another", "same", "own", "still", "just", "back", "front", "side",
    "part", "partly", "full", "whole",
}

IRREGULAR_PLURALS = {
    "children": "child", "men": "man", "women": "woman", "people": "person", "feet": "foot",
    "teeth": "tooth", "mice": "mouse", "geese": "goose", "oxen": "ox", "knives": "knife",
    "wives": "wife", "leaves": "leaf", "lives": "life", "wolves": "wolf", "halves": "half",
    "shelves": "shelf", "loaves": "loaf", "scarves": "scarf", "calves": "calf",
}


def _singular(word: str) -> str:
    if word in IRREGULAR_PLURALS:
        return IRREGULAR_PLURALS[word]
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 4 and word.endswith(("ches", "shes", "sses", "xes")):
        return word[:-2]
    if len(word) > 3 and word.endswith("s") and not word.endswith(("ss", "us", "is")):
        return word[:-1]
    return word

ACTION_WORDS = {
    "draw", "draws", "drawing", "touch", "touches", "hold", "holds", "holding", "reach",
    "reaches", "pour", "pours", "rise", "rises", "rising", "look", "looks", "gaze",
    "walk", "walks", "point", "points", "cut", "cuts", "carry", "carries", "burn",
    "burns", "flow", "flows", "turn", "turns", "strike", "strikes", "embrace", "embraces",
}

CONTEXT_WORDS = {
    "scene", "composition", "landscape", "background", "world", "setting", "environment",
    "space", "overall", "surrounding", "architecture", "horizon", "history", "period",
}

EMOTION_WORDS = {
    "fear", "hope", "power", "mystery", "mysterious", "tension", "calm", "lonely",
    "isolation", "isolated", "ominous", "sacred", "dramatic", "intense", "gentle",
}

CONTRAST_WORDS = {"but", "however", "while", "instead", "yet", "unlike", "contrast", "although"}
CONCLUSION_WORDS = {"finally", "ultimately", "therefore", "thus", "leaving", "reveals", "becomes"}


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def _tokens(value: Any) -> set[str]:
    words = (word[:-2] if word.endswith("'s") else word for word in re.findall(r"[a-z0-9']+", str(value or "").lower()))
    # A stop word is dropped as written, before "does" can lose its "s" and
    # pass as "doe". Mirrors meaningfulTokens in region-matching.ts.
    singular = {_singular(word) for word in words if word not in STOP_WORDS}
    return {word for word in singular if word not in STOP_WORDS}


def _exact_words(value: Any) -> set[str]:
    """Words exactly as written, only lower-cased and without a possessive: no
    singular, so "heads" is not "head". Mirrors exactWords in region-matching.ts."""
    words = re.findall(r"[a-z0-9']+", str(value or "").lower())
    return {word for word in (w[:-2] if w.endswith("'s") else w for w in words) if word not in STOP_WORDS}


def _subject_tokens(region: dict[str, Any]) -> set[str]:
    """The curated words that identify a region: its label and keywords, never
    its free-text reason, which may mention neighbouring subjects."""
    return _tokens(" ".join([str(region.get("label", region.get("focus_label", ""))),
                             " ".join(region.get("keywords") or [])]))


def _named_region(text: str, regions: list[dict[str, Any]], current_id: str | None,
                  exclude_ids: set[str] | None = None) -> dict[str, Any] | None:
    """The region the spoken words clearly name, or None.

    Clear means at least two of the region's subject words, or one word of its
    label, spoken exactly as written, that no other region uses, and a score
    margin over the current region. A single shared or descriptive word never
    moves the camera, and a single word in another form never does either:
    "Its head steward" does not name "Oversized seed heads".
    """
    text_tokens = _tokens(text)
    if not text_tokens:
        return None
    spoken_exact = _exact_words(text)
    counts: dict[str, int] = {}
    for region in regions:
        subject = " ".join([str(region.get("label", region.get("focus_label", ""))), " ".join(region.get("keywords") or [])])
        for word in _exact_words(subject):
            counts[word] = counts.get(word, 0) + 1
    current = next((region for region in regions if region.get("id") == current_id), None)
    current_score = _region_score(text, current) if current else 0.0
    excluded = {current_id, "region-overview", *(exclude_ids or set())}
    best: dict[str, Any] | None = None
    best_score = -math.inf
    for region in regions:
        if region.get("id") in excluded:
            continue
        overlap = text_tokens & _subject_tokens(region)
        label_words = _exact_words(region.get("label", region.get("focus_label", "")))
        unique = any(word in spoken_exact and counts.get(word) == 1 for word in label_words)
        if len(overlap) < 2 and not unique:
            continue
        score = _region_score(text, region)
        if score > current_score + 2 and score > best_score:
            best, best_score = region, score
    return best


def _show_named_subjects(beats: list[dict[str, Any]], regions: list[dict[str, Any]], document: dict[str, Any]) -> list[str]:
    """Keep what the words name on screen while it is said.

    When a shot's narration clearly names another verified region that its
    final framing does not show, the shot becomes a continuous journey from its
    planned framing to that subject, also when it opens out from a small detail
    of that subject. The opening keeps the hook's framing; a subject that is
    already the shot's origin is on screen when it is named.
    """
    repairs: list[str] = []
    source_aspect = float(document.get("source_aspect", 1.0))
    target_aspect = 16 / 9 if document.get("format") == "horizontal" else 9 / 16
    by_id = {str(region.get("id")): region for region in regions if region.get("id")}
    for index, beat in enumerate(beats):
        if index == 0:
            continue
        current_id = str(beat.get("region_id"))
        named = _named_region(str(beat.get("narration_excerpt", "")), regions, current_id,
                              {str(beat.get("from_region_id"))} if beat.get("from_region_id") else set())
        if not named or visible_fraction(named, beat, source_aspect, target_aspect) >= SUBJECT_VISIBLE_SHARE:
            continue
        # A detail inside the named subject stands for it only as a principal
        # part: the man within "man and woman turning toward him" keeps his
        # closer view, but a hand gripping hair does not show the head it holds,
        # so the camera opens out to the subject.
        current = by_id.get(current_id)
        if (current and box_share_inside(current, named) >= SUBJECT_VISIBLE_SHARE
                and box_share_inside(named, current) >= DETAIL_COVERS_SUBJECT):
            continue
        size = str(beat.get("shot_size", "medium")).lower()
        small = float(named.get("width") or 0) * float(named.get("height") or 0) < .02 or named.get("kind") == "face"
        framing = region_framing(named, "close" if small else size, source_aspect, target_aspect)
        origin = by_id.get(current_id, {})
        motion = str(beat.get("edit_instruction", ""))
        beat.update({
            "from_region_id": current_id, "path_from_x": float(beat.get("x", .5)), "path_from_y": float(beat.get("y", .5)),
            "path_from_zoom": float(beat.get("zoom", 1.0)),
            "region_id": named.get("id"), "focus_label": named.get("label", "Visual detail"),
            "x": _clamp(float(framing["x"]), 0.03, 0.97), "y": _clamp(float(framing["y"]), 0.03, 0.97),
            "zoom": round(_clamp(float(framing["zoom"]), 1.0, 5.0), 3),
            "region_kind": named.get("kind", "object"), "keywords": named.get("keywords") or [],
            "region_confidence": float(named.get("confidence", 0.7)), "framing_quality": float(named.get("quality_score", 0.7)),
            "shot_size": "close" if small else size, "framing_intent": framing["framing_intent"],
            "edit_instruction": motion if motion in {"guided_pan", "action_track"} else "continuous_reframe",
            "subject_source": "spoken words",
            "mapping_reason": f"Show the spoken subject ({named.get('label', 'detail')}), travelling from {origin.get('label', current_id)}. "
                              + str(beat.get("mapping_reason", "")),
        })
        if index + 1 < len(beats) and beats[index + 1].get("from_region_id") == current_id:
            beats[index + 1]["from_region_id"] = named.get("id")
        repairs.append(f"shot {index + 1}: the words name {named.get('label', 'a detail')}, which was off screen; "
                       f"the camera now travels to it from {origin.get('label', 'the planned framing')}")
    return repairs


def _open_on_the_hook(beats: list[dict[str, Any]], regions: list[dict[str, Any]], document: dict[str, Any]) -> list[str]:
    """The first frame shows the hook's subject as completely as the shot's own
    framing does. A hook_reveal starts closer than its framing; when that start
    would crop the subject, it starts wider, or opens with a push when too
    little reveal would remain. The renderer starts every opening on its own
    framing and already moving, so only this tighter start needs a check.
    """
    if not beats or str(beats[0].get("edit_instruction")) != "hook_reveal":
        return []
    beat = beats[0]
    region = next((item for item in regions if item.get("id") == beat.get("region_id")), None)
    if not region or region.get("id") == "region-overview" or not (region.get("width") and region.get("height")):
        return []
    source_aspect = float(document.get("source_aspect", 1.0))
    target_aspect = 16 / 9 if document.get("format") == "horizontal" else 9 / 16
    zoom = float(beat.get("zoom", 1.0))
    required = min(.98, visible_fraction(region, beat, source_aspect, target_aspect)) - .01

    def shown(hook_zoom: float) -> float:
        pose = {"x": beat.get("hook_x", beat.get("x", .5)), "y": beat.get("hook_y", beat.get("y", .5)), "zoom": hook_zoom}
        return visible_fraction(region, pose, source_aspect, target_aspect)
    hook_zoom = float(beat.get("hook_zoom", min(5.0, max(1.35, zoom * 1.16))))
    if shown(hook_zoom) >= required:
        return []
    low, high = zoom, hook_zoom
    for _ in range(24):
        middle = (low + high) / 2
        low, high = (middle, high) if shown(middle) >= required else (low, middle)
    label = region.get("label", "the hook's subject")
    if low < zoom * 1.03:
        beat["edit_instruction"] = "slow_push"
        for key in ("hook_x", "hook_y", "hook_zoom"):
            beat.pop(key, None)
        return [f"shot 1: a reveal from closer would crop {label} in the first frame; the shot opens with a push instead"]
    beat["hook_zoom"] = round(low, 3)
    return [f"shot 1: the reveal starts wider so {label} is complete in the first frame"]


def _distance(a: dict[str, Any], b: dict[str, Any]) -> float:
    return math.hypot(float(a.get("x", 0.5)) - float(b.get("x", 0.5)),
                      float(a.get("y", 0.5)) - float(b.get("y", 0.5)))


def _is_cut(beat: dict[str, Any]) -> bool:
    """An edit boundary and the movement inside a shot are independent."""
    return (beat.get("transition") == "hard_cut"
            or "cut" in str(beat.get("edit_instruction", "")))


def _region_score(text: str, region: dict[str, Any]) -> float:
    text_tokens = _tokens(text)
    region_tokens = _tokens(" ".join([
        str(region.get("label", region.get("focus_label", ""))), str(region.get("reason", "")),
        " ".join(region.get("keywords") or []),
    ]))
    overlap = len(text_tokens & region_tokens)
    kind = str(region.get("kind", "object"))
    relation_bonus = 1.5 if kind in {"action", "relation", "path"} and overlap else 0.0
    return overlap * 3.2 + relation_bonus + float(region.get("confidence", 0.5)) + float(region.get("quality_score", 0.5))


def _role(text: str, start: float, end: float, duration: float, region_kind: str) -> str:
    tokens = _tokens(text)
    lowered = text.lower()
    if start <= 1.5:
        return "HOOK"
    if end >= duration - 2.8 or (start >= duration * .8 and tokens & CONCLUSION_WORDS):
        return "CONCLUSION"
    if tokens & CONTRAST_WORDS:
        return "CONTRAST"
    if region_kind in {"action", "path", "relation"} or tokens & ACTION_WORDS:
        return "ACTION" if region_kind != "relation" else "SPATIAL_RELATION"
    if tokens & CONTEXT_WORDS:
        return "CONTEXT"
    if tokens & EMOTION_WORDS:
        return "EMOTIONAL_DETAIL"
    if re.search(r"\b(behind|beside|above|below|between|toward|towards|next to|near)\b", lowered):
        return "SPATIAL_RELATION"
    return "OBJECT_REVEAL"


def _energy(text: str, start: float, end: float, pause_before: float) -> float:
    seconds = max(0.2, end - start)
    rate = len(str(text).split()) / seconds
    punctuation = 0.14 if re.search(r"[!?]", str(text)) else 0.0
    action = 0.12 if _tokens(text) & ACTION_WORDS else 0.0
    pause = min(0.16, max(0.0, pause_before) * 0.16)
    return round(_clamp(0.35 + (rate - 1.6) * 0.18 + punctuation + action + pause, 0.15, 1.0), 3)


def _beat_at(beats: list[dict[str, Any]], time: float) -> dict[str, Any]:
    for beat in beats:
        if float(beat.get("start_seconds", 0)) <= time < float(beat.get("end_seconds", 0)):
            return beat
    return beats[-1] if beats else {}


@dataclass
class Unit:
    start: float
    end: float
    text: str
    pause_before: float
    preferred_region_id: str | None
    preferred_motion: str


def build_narrative_timeline(document: dict[str, Any]) -> list[dict[str, Any]]:
    duration = max(0.1, float(document.get("duration", 1.0)))
    cues = list(document.get("cues") or [])
    source_beats = list(document.get("beats") or [])
    preset = str(document.get("quality_preset", "cinematic"))
    target_duration, min_duration, max_duration = _pacing(document)
    if not cues:
        cues = [{
            "start": beat.get("start_seconds", 0), "end": beat.get("end_seconds", duration),
            "text": beat.get("narration_excerpt", beat.get("focus_label", "")),
        } for beat in source_beats]
    normalized: list[dict[str, Any]] = []
    for index, cue in enumerate(cues):
        start = _clamp(float(cue.get("start", 0)), 0, duration)
        end = _clamp(float(cue.get("end", start + 0.2)), start + 0.04, duration)
        midpoint = (start + end) / 2
        preferred = _beat_at(source_beats, midpoint)
        pause = start - float(cues[index - 1].get("end", start)) if index else start
        normalized.append({
            "start": start, "end": end, "text": str(cue.get("text", "")).strip(),
            "pause": max(0.0, pause), "region_id": preferred.get("region_id"),
            "motion": str(preferred.get("edit_instruction", "")),
        })

    units: list[Unit] = []
    current: list[dict[str, Any]] = []
    for cue in normalized:
        current_duration = cue["end"] - current[0]["start"] if current else 0.0
        region_changed = bool(current and cue["region_id"] and current[-1]["region_id"] and cue["region_id"] != current[-1]["region_id"])
        sentence_closed = bool(current and re.search(r"[.!?]$", current[-1]["text"]))
        should_break = bool(current and (
            current_duration > max_duration
            or (region_changed and current_duration >= 2.0)
            or (sentence_closed and current_duration >= target_duration * 0.72)
            or (cue["pause"] >= 0.65 and current_duration >= 1.8)
        ))
        if should_break:
            units.append(Unit(current[0]["start"], current[-1]["end"], " ".join(c["text"] for c in current),
                              current[0]["pause"], current[-1]["region_id"], current[-1]["motion"]))
            current = []
        current.append(cue)
    if current:
        units.append(Unit(current[0]["start"], current[-1]["end"], " ".join(c["text"] for c in current),
                          current[0]["pause"], current[-1]["region_id"], current[-1]["motion"]))

    # A single long caption can otherwise become an inert 7-10 second shot.
    # Split it at the nearest real word boundary while preserving its semantic
    # target. This keeps montage pacing independent from subtitle chunking.
    aligned_words = list(document.get("words") or [])
    paced_units: list[Unit] = []
    for unit in units:
        pending = [unit]
        while pending:
            part = pending.pop(0)
            if part.end - part.start <= max_duration:
                paced_units.append(part)
                continue
            target = (part.start + part.end) / 2
            candidates = [word for word in aligned_words
                          if float(word.get("start", 0)) > part.start + 1.8
                          and float(word.get("start", 0)) < part.end - 1.8]
            split = min(candidates, key=lambda word: abs(float(word.get("start", target)) - target), default=None)
            split_time = float(split.get("start")) if split else target
            part_words = [word for word in aligned_words
                          if float(word.get("end", 0)) > part.start and float(word.get("start", 0)) < part.end]
            left_text = " ".join(str(word.get("word", "")).strip() for word in part_words
                                 if float(word.get("start", 0)) < split_time).strip()
            right_text = " ".join(str(word.get("word", "")).strip() for word in part_words
                                  if float(word.get("start", 0)) >= split_time).strip()
            if not left_text or not right_text:
                text_words = part.text.split()
                pivot = max(1, min(len(text_words) - 1, len(text_words) // 2))
                left_text, right_text = " ".join(text_words[:pivot]), " ".join(text_words[pivot:])
            pending.insert(0, Unit(split_time, part.end, right_text, 0.0,
                                   part.preferred_region_id, part.preferred_motion))
            pending.insert(0, Unit(part.start, split_time, left_text, part.pause_before,
                                   part.preferred_region_id, part.preferred_motion))
    units = paced_units

    # Merge orphan shots. Prefer the neighbour that already shows the same subject.
    index = 0
    while index < len(units) and len(units) > 1:
        unit = units[index]
        if unit.end - unit.start >= 1.8:
            index += 1
            continue
        if index > 0 and units[index - 1].preferred_region_id == unit.preferred_region_id:
            previous = units[index - 1]
            units[index - 1] = Unit(previous.start, unit.end, f"{previous.text} {unit.text}", previous.pause_before,
                                    previous.preferred_region_id, previous.preferred_motion)
            units.pop(index)
        elif index + 1 < len(units):
            following = units[index + 1]
            units[index + 1] = Unit(unit.start, following.end, f"{unit.text} {following.text}", unit.pause_before,
                                    following.preferred_region_id or unit.preferred_region_id, following.preferred_motion)
            units.pop(index)
        else:
            previous = units[index - 1]
            units[index - 1] = Unit(previous.start, unit.end, f"{previous.text} {unit.text}", previous.pause_before,
                                    previous.preferred_region_id, previous.preferred_motion)
            units.pop(index)

    if units:
        units[0].start = 0.0
        units[-1].end = duration
        for index in range(1, len(units)):
            boundary = round((units[index - 1].end + units[index].start) / 2, 3)
            units[index - 1].end = boundary
            units[index].start = boundary

    # Gap normalization above can lengthen an otherwise valid unit. Enforce
    # the pacing ceiling once more on the final continuous timeline.
    final_units: list[Unit] = []
    for unit in units:
        if unit.end - unit.start <= max_duration:
            final_units.append(unit)
            continue
        target = (unit.start + unit.end) / 2
        candidates = [word for word in aligned_words
                      if float(word.get("start", 0)) > unit.start + 1.8
                      and float(word.get("start", 0)) < unit.end - 1.8]
        split = min(candidates, key=lambda word: abs(float(word.get("start", target)) - target), default=None)
        split_time = float(split.get("start")) if split else target
        text_words = unit.text.split()
        pivot = max(1, min(len(text_words) - 1, len(text_words) // 2))
        final_units.extend([
            Unit(unit.start, split_time, " ".join(text_words[:pivot]), unit.pause_before,
                 unit.preferred_region_id, unit.preferred_motion),
            Unit(split_time, unit.end, " ".join(text_words[pivot:]), 0.0,
                 unit.preferred_region_id, unit.preferred_motion),
        ])
    units = final_units

    regions = {str(region.get("id")): region for region in document.get("regions") or []}
    timeline = []
    for index, unit in enumerate(units):
        region = regions.get(str(unit.preferred_region_id), {})
        role = _role(unit.text, unit.start, unit.end, duration, str(region.get("kind", "object")))
        timeline.append({
            "index": index, "start_seconds": round(unit.start, 3), "end_seconds": round(unit.end, 3),
            "duration": round(unit.end - unit.start, 3), "text": unit.text,
            "role": role, "energy": _energy(unit.text, unit.start, unit.end, unit.pause_before),
            "pause_before": round(unit.pause_before, 3), "preferred_region_id": unit.preferred_region_id,
            "preferred_motion": unit.preferred_motion,
        })
    return timeline


def _motion_options(unit: dict[str, Any], region: dict[str, Any], previous: dict[str, Any] | None) -> list[str]:
    role = unit["role"]
    kind = str(region.get("kind", "object"))
    is_overview = region.get("id") == "region-overview"
    if unit["index"] == 0:
        return ["hook_reveal", "slow_push"] if not is_overview else ["slow_push", "ambient_drift"]
    if role in {"CONCLUSION", "CONTEXT"} or is_overview:
        return ["slow_pullback", "ambient_drift"]
    if role == "CONTRAST":
        return ["motivated_cut", "continuous_reframe"]
    if role in {"ACTION", "SPATIAL_RELATION"} or kind in {"action", "path", "relation"}:
        if (unit.get("pause_before", 0) >= 0.65
                and previous and previous.get("region_id") != region.get("id")):
            return ["motivated_cut", "action_track", "guided_pan"]
        return ["action_track", "guided_pan", "continuous_reframe"]
    if role == "EMOTIONAL_DETAIL":
        return ["micro_push", "ambient_drift"]
    if previous and previous.get("region_id") == region.get("id"):
        return ["micro_push", "ambient_drift", "slow_pullback"]
    return ["continuous_reframe", "detail_cut", "slow_push"]


def _candidate_beats(unit: dict[str, Any], regions: list[dict[str, Any]], source_beats: list[dict[str, Any]], format_name: str,
                     previous: dict[str, Any] | None) -> list[dict[str, Any]]:
    midpoint = (unit["start_seconds"] + unit["end_seconds"]) / 2
    source = _beat_at(source_beats, midpoint)
    ranked = sorted(regions, key=lambda region: _region_score(unit["text"], region), reverse=True)
    preferred = next((region for region in regions if region.get("id") == unit.get("preferred_region_id")), None)
    selected: list[dict[str, Any]] = []
    for region in ([preferred] if preferred else []) + ranked[:4]:
        if region and region not in selected:
            selected.append(region)
    if unit["role"] in {"CONTEXT", "CONCLUSION"}:
        overview = next((region for region in regions if region.get("id") == "region-overview"), None)
        if overview:
            selected = [overview] + [region for region in selected if region is not overview]
    candidates = []
    for region in selected[:3]:
        size = "close" if unit["role"] in {"EMOTIONAL_DETAIL", "OBJECT_REVEAL", "HOOK"} else "medium"
        framing = region_framing(region, size, float(region.get("_source_aspect", 1.0)), 16 / 9 if format_name == "horizontal" else 9 / 16)
        safe = float(region.get("safe_zoom_horizontal" if format_name == "horizontal" else "safe_zoom_vertical", 1.7))
        recommended = float(framing["zoom"])
        if framing["framing_intent"] == "detail":
            safe = max(safe, recommended)
        if region.get("id") == "region-overview":
            recommended = 1.0
        confidence = float(region.get("confidence", 0.5))
        if confidence < 0.58:
            recommended = min(recommended, 1.5)
        zoom_levels = [min(safe, recommended)]
        if region.get("id") != "region-overview" and unit["duration"] >= 3.0:
            zoom_levels.append(min(safe, max(1.05, recommended * 0.9)))
        for zoom in zoom_levels:
            for motion in _motion_options(unit, region, previous)[:2]:
                action_x = region.get("action_point_x")
                action_y = region.get("action_point_y")
                target_x = action_x if action_x is not None and unit["role"] in {"ACTION", "SPATIAL_RELATION"} else framing["x"]
                target_y = action_y if action_y is not None and unit["role"] in {"ACTION", "SPATIAL_RELATION"} else framing["y"]
                candidates.append({
                    "start_seconds": unit["start_seconds"], "end_seconds": unit["end_seconds"],
                    "focus_label": region.get("label", source.get("focus_label", "Visual detail")),
                    "x": _clamp(float(target_x), 0.03, 0.97), "y": _clamp(float(target_y), 0.03, 0.97),
                    "zoom": round(_clamp(zoom, 1.0, 5.0), 3), "edit_instruction": motion,
                    "region_id": region.get("id"), "region_kind": region.get("kind", "object"),
                    "keywords": region.get("keywords") or [],
                    "shot_size": size, "framing_intent": framing["framing_intent"],
                    "region_confidence": confidence, "framing_quality": float(region.get("quality_score", 0.5)),
                    "narration_excerpt": unit["text"], "narrative_role": unit["role"],
                    "narrative_energy": unit["energy"], "pause_before": unit["pause_before"],
                    "path_from_x": float(region.get("anchor_x", target_x)),
                    "path_from_y": float(region.get("anchor_y", target_y)),
                    "motion_profile": "continuous-breathing-v3",
                })
                if motion == "hook_reveal":
                    candidates[-1].update({
                        "hook_x": candidates[-1]["x"], "hook_y": candidates[-1]["y"],
                        "hook_zoom": round(min(safe, candidates[-1]["zoom"] * 1.16), 3),
                    })
    return candidates or [dict(source)]


def _same_subject(region_a: Any, region_b: Any, by_id: dict[str, dict[str, Any]]) -> bool:
    """Whether two regions show one subject at two scales: the same region, the
    overview and anything, or one region mostly inside the other (the man within
    "man and woman turning toward him"). Bouncing between such framings is a
    push-pull without new information. Two separate subjects named in turn are
    a legitimate shot / reverse shot and return False. Unknown geometry counts
    as the same subject, so the framing check alone decides.
    """
    a, b = str(region_a), str(region_b)
    if a == b or "region-overview" in (a, b):
        return True
    first, second = by_id.get(a), by_id.get(b)
    if not first or not second:
        return True
    return box_share_inside(first, second) >= SUBJECT_VISIBLE_SHARE or box_share_inside(second, first) >= SUBJECT_VISIBLE_SHARE


def _candidate_score(candidate: dict[str, Any], unit: dict[str, Any], previous: dict[str, Any] | None,
                     sequence: list[dict[str, Any]], by_id: dict[str, dict[str, Any]] | None = None) -> float:
    score = float(candidate.get("framing_quality", 0.5)) * 2.0 + float(candidate.get("region_confidence", 0.5))
    score += min(7.0, _region_score(unit["text"], candidate)) * 0.55
    if candidate.get("region_id") == unit.get("preferred_region_id"):
        score += 2.4
    role = unit["role"]
    motion = str(candidate.get("edit_instruction", ""))
    if role in {"ACTION", "SPATIAL_RELATION"} and motion in {"action_track", "guided_pan"}:
        score += 2.0
    if "cut" in motion and "cut" in str(unit.get("preferred_motion", "")):
        score += 3.0
    elif "cut" in motion and float(unit.get("pause_before", 0)) >= 0.65:
        score += 1.4
    if role in {"CONTEXT", "CONCLUSION"} and motion == "slow_pullback":
        score += 1.6
    if role in {"CONTEXT", "CONCLUSION"} and candidate.get("region_id") == "region-overview":
        score += 3.0
    if candidate.get("region_id") == "region-overview":
        overview_time = sum(float(beat.get("end_seconds", 0)) - float(beat.get("start_seconds", 0))
                            for beat in sequence if beat.get("region_id") == "region-overview")
        if previous and previous.get("region_id") == "region-overview":
            score -= 5.0
        if overview_time > float(unit["end_seconds"]) * .35:
            score -= 3.5
    if role == "EMOTIONAL_DETAIL" and motion == "micro_push":
        score += 1.2
    if previous:
        distance = _distance(previous, candidate)
        duration = max(0.1, float(unit["duration"]))
        if previous.get("region_id") == candidate.get("region_id"):
            score += 0.8
            if abs(float(previous.get("zoom", 1)) - float(candidate.get("zoom", 1))) < 0.035:
                score -= 1.3
        else:
            score += min(1.0, distance * 1.5)
        is_cut = "cut" in motion
        if distance > 0.42 and duration < 3.1 and not is_cut:
            score -= 2.5
        if is_cut:
            last_cut = next((beat for beat in reversed(sequence) if "cut" in str(beat.get("edit_instruction", ""))), None)
            if last_cut and float(unit["start_seconds"]) - float(last_cut.get("start_seconds", 0)) < 4.0:
                score -= 5.0
            if "cut" in str(previous.get("edit_instruction", "")):
                score -= 6.0
        if str(previous.get("edit_instruction")) == motion:
            score -= 0.65
    if len(sequence) >= 2 and all(beat.get("region_id") == candidate.get("region_id") for beat in sequence[-2:]):
        score -= 2.3
    # A-B-A-B on one subject: returning to the view of two shots ago, right after
    # the previous shot also returned, is a push-pull; a new detail scores higher.
    if (len(sequence) >= 3 and candidate.get("region_id") == sequence[-2].get("region_id")
            and abs(float(candidate.get("zoom", 1)) - float(sequence[-2].get("zoom", 1))) < .2
            and sequence[-1].get("region_id") == sequence[-3].get("region_id")
            and sequence[-1].get("region_id") != candidate.get("region_id")
            and _same_subject(candidate.get("region_id"), sequence[-1].get("region_id"), by_id or {})):
        score -= 3.0
    return score


def _global_select(timeline: list[dict[str, Any]], regions: list[dict[str, Any]], beats: list[dict[str, Any]],
                   format_name: str) -> list[dict[str, Any]]:
    beam: list[tuple[float, list[dict[str, Any]]]] = [(0.0, [])]
    by_id = {str(region.get("id")): region for region in regions if region.get("id")}
    for unit in timeline:
        expanded: list[tuple[float, list[dict[str, Any]]]] = []
        for total, sequence in beam:
            previous = sequence[-1] if sequence else None
            for candidate in _candidate_beats(unit, regions, beats, format_name, previous):
                expanded.append((total + _candidate_score(candidate, unit, previous, sequence, by_id), sequence + [candidate]))
        beam = sorted(expanded, key=lambda item: item[0], reverse=True)[:16]
    return beam[0][1] if beam else []


def _director_select(document: dict[str, Any], timeline: list[dict[str, Any]],
                     regions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Translate provider intent into word-aligned, geometrically valid shots."""
    plan = document.get("director_plan") or {}
    raw_shots = list(plan.get("shots") or [])
    if not raw_shots:
        return []
    duration = max(0.1, float(document.get("duration", 1.0)))
    format_name = str(document.get("format", "vertical"))
    by_id = {str(region.get("id")): region for region in regions if region.get("id")}
    target_length, minimum_length, maximum_length = _pacing(document)
    source_aspect = float(document.get("source_aspect", 1.0))
    target_aspect = 16 / 9 if format_name == "horizontal" else 9 / 16
    anchors = sorted({float(word.get("start", 0)) for word in document.get("words") or []}
                     | {float(cue.get("start", 0)) for cue in document.get("cues") or []})
    refined: list[dict[str, Any]] = []
    ordered = sorted(raw_shots, key=lambda shot: float(shot.get("start_seconds", 0)))
    for index, raw in enumerate(ordered):
        if str(raw.get("region_id")) not in by_id:
            continue
        start = max(0., float(raw.get("start_seconds", 0))) if index else 0.
        nearest = min(anchors, key=lambda time: abs(time - start), default=start)
        if abs(nearest - start) <= .35:
            start = nearest
        end = float(ordered[index + 1].get("start_seconds", duration)) if index + 1 < len(ordered) else duration
        while end - start > maximum_length + .1:
            candidates = [time for time in anchors if start + minimum_length <= time <= end - minimum_length]
            split = min(candidates, key=lambda time: abs(time - start - target_length), default=start + target_length)
            refined.append({**raw, "start_seconds": start, "end_seconds": split})
            start = split
            # A new spoken detail can deserve its own verified region even when
            # the original director collapsed the entire sentence into one shot.
            text = _excerpt(document, start, min(end, start + target_length))
            ranked = sorted(regions, key=lambda region: _region_score(text, region), reverse=True)
            current_region = by_id[str(raw.get("region_id"))]
            if ranked and _region_score(text, ranked[0]) > _region_score(text, current_region) + 2:
                raw = {**raw, "region_id": ranked[0]["id"], "from_region_id": current_region["id"],
                       "shot_size": "close", "motion": "continuous_reframe", "transition": "continuous",
                       "reason": f"Follow the spoken detail: {text}"}
            elif raw.get("region_id") != "region-overview":
                # A planned cut to a tighter view of the same subject must stay a
                # reveal: the pacing piece before it opens up instead of pre-empting it.
                following = ordered[index + 1] if index + 1 < len(ordered) else None
                reveal_next = bool(following and following.get("region_id") == raw.get("region_id")
                                   and str(following.get("transition")) == "hard_cut"
                                   and str(following.get("shot_size")) in {"close", "macro"})
                raw = {**raw, "from_region_id": raw["region_id"],
                       "shot_size": "wide" if reveal_next else ("medium" if raw.get("shot_size") == "close" else "close"),
                       "motion": "slow_pullback" if reveal_next else "slow_push", "transition": "continuous"}
            else:
                raw = {**raw, "transition": "continuous"}
        refined.append({**raw, "start_seconds": start, "end_seconds": end})
    raw_shots = refined
    valid: list[dict[str, Any]] = []
    ordered_refined = sorted(raw_shots, key=lambda shot: float(shot.get("start_seconds", 0)))
    for shot_index, raw in enumerate(ordered_refined):
        region = by_id.get(str(raw.get("region_id")))
        if not region:
            continue
        start = _clamp(float(raw.get("start_seconds", 0)), 0.0, duration)
        if valid and start - float(valid[-1]["raw_start"]) < minimum_length - .12:
            earliest = float(valid[-1]["raw_start"]) + minimum_length
            latest = (float(ordered_refined[shot_index + 1].get("start_seconds", duration))
                      if shot_index + 1 < len(ordered_refined) else duration) - minimum_length
            candidates = [time for time in anchors if earliest <= time <= latest]
            if latest < earliest:
                continue
            start = min(candidates, key=lambda time: abs(time - start), default=earliest)
        valid.append({"raw": raw, "region": region, "raw_start": start})
    if not valid:
        return []

    # The model chooses the boundaries, while this pass guarantees complete,
    # gap-free coverage and readable minimum shot durations.
    starts = [0.0]
    for item in valid[1:]:
        proposed = float(item["raw_start"])
        if duration - proposed < minimum_length - .12:
            continue
        starts.append(_clamp(proposed, starts[-1] + minimum_length - .12, duration - .1))
    valid = valid[:len(starts)]
    selected: list[dict[str, Any]] = []
    size_factor = {"wide": 0.72, "medium": 0.92, "close": 1.08, "macro": 1.24}
    cues = list(document.get("cues") or [])
    for index, item in enumerate(valid):
        raw, region = item["raw"], item["region"]
        start = starts[index]
        end = duration if index == len(valid) - 1 else starts[index + 1]
        if end <= start + 0.3:
            continue
        shot_size = str(raw.get("shot_size", "medium")).lower()
        framing = region_framing(region, shot_size, source_aspect, target_aspect)
        zoom = framing["zoom"]
        motion = str(raw.get("motion", "continuous_reframe")).lower()
        allowed = {
            "hook_reveal", "slow_push", "micro_push", "ambient_drift",
            "continuous_reframe", "guided_pan", "action_track", "slow_pullback",
        }
        if motion not in allowed:
            motion = "continuous_reframe"
        if index > 0 and motion == "hook_reveal":
            motion = "slow_push"
        transition = str(raw.get("transition", "continuous")).lower()
        if transition not in {"continuous", "hard_cut"}:
            transition = "continuous"
        if index == 0:
            transition = "continuous"
        role = _role(str(raw.get("reason", "")), start, end, duration, str(region.get("kind", "object")))
        use_action_point = motion in {"action_track", "guided_pan"} and region.get("action_point_x") is not None
        target_x = region.get("action_point_x") if use_action_point else framing["x"]
        target_y = region.get("action_point_y") if use_action_point else framing["y"]
        from_region = by_id.get(str(raw.get("from_region_id"))) or region
        from_framing = region_framing(from_region, shot_size, source_aspect, target_aspect)
        excerpt = _excerpt(document, start, end)
        beat = {
            "start_seconds": round(start, 3), "end_seconds": round(end, 3),
            "focus_label": region.get("label", "Visual detail"),
            "x": _clamp(float(target_x), 0.03, 0.97), "y": _clamp(float(target_y), 0.03, 0.97),
            "zoom": round(_clamp(zoom, 1.0, 5.0), 3), "edit_instruction": motion,
            "region_id": region.get("id"), "region_kind": region.get("kind", "object"),
            "region_confidence": float(region.get("confidence", 0.7)),
            "framing_quality": float(region.get("quality_score", 0.7)),
            "narration_excerpt": excerpt, "narrative_role": role,
            "narrative_energy": 0.72 if transition == "hard_cut" else 0.5,
            "path_from_x": float(from_framing["x"]),
            "path_from_y": float(from_framing["y"]),
            "path_from_zoom": float(from_framing["zoom"]),
            "from_region_id": from_region.get("id"),
            "shot_size": shot_size, "transition": transition,
            "framing_intent": framing["framing_intent"],
            "mapping_reason": str(raw.get("reason", "Narration-directed visual emphasis.")),
            "timing_source": "word-aligned multimodal editorial direction",
            "motion_profile": "continuous-breathing-v4",
        }
        if index == 0 and motion == "hook_reveal":
            beat.update({
                "hook_x": beat["x"], "hook_y": beat["y"],
                "hook_zoom": round(min(4.2, max(1.35, beat["zoom"] * 1.16)), 3),
            })
        selected.append(beat)
    return selected


def _repair_and_grade(beats: list[dict[str, Any]], duration: float, document: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    repairs: list[str] = []
    source_aspect = float(document.get("source_aspect", 1.0))
    target_aspect = 16 / 9 if document.get("format") == "horizontal" else 9 / 16
    _, minimum_length, maximum_length = _pacing(document)
    for index, beat in enumerate(beats):
        beat["start_seconds"] = round(0.0 if index == 0 else float(beats[index - 1]["end_seconds"]), 3)
        if index == len(beats) - 1:
            beat["end_seconds"] = round(duration, 3)
        beat["zoom"] = round(_clamp(float(beat.get("zoom", 1.4)), 1.0, 5.0), 3)
        motion = str(beat.get("edit_instruction", "ambient_drift"))
        previous = beats[index - 1] if index else None
        if motion in {"hold", "static"}:
            beat["edit_instruction"] = "ambient_drift"
            repairs.append(f"beat {index + 1}: static hold replaced")
            motion = "ambient_drift"
        # A cut to a framing the viewer is already looking at is a jump cut: the
        # image twitches without a new idea. The move continues instead; the
        # duplicate report below still asks the director for a different detail.
        if previous is not None and _is_cut(beat) and framing_change(previous, beat, source_aspect, target_aspect) < JUMP_CUT_CHANGE:
            beat["transition"] = "continuous"
            if "cut" in motion:
                beat["edit_instruction"] = motion = "continuous_reframe"
            beat["narrative_energy"] = 0.5
            repairs.append(f"beat {index + 1}: a hard cut between two nearly identical framings now continues the move")
        # Do not turn travel into a cut simply because two useful details are
        # far apart. A deliberate A-to-B move explains their relationship.
        # Flag moves that exceed their time budget below for editorial review.
        # Do not disguise duplicate framings with a meaningless 0.05 zoom nudge
        # or a random motion cycle. The quality report must expose them.
        beat["entry_share"] = 0.0 if _is_cut(beat) else 0.22
        beat["travel_share"] = 0.62
        beat["settle_share"] = 0.16
        beat["micro_zoom"] = round(0.003 + float(beat.get("narrative_energy", 0.5)) * 0.004, 4)

    durations = [float(beat["end_seconds"]) - float(beat["start_seconds"]) for beat in beats]
    cuts = sum(_is_cut(beat) for beat in beats[1:])
    long_without_event = sum(value > maximum_length + .15 for value in durations)
    short_shots = sum(value < minimum_length - .12 for value in durations[1:])
    distinct_regions = len({beat.get("region_id") for beat in beats if beat.get("region_id")})

    def renderer_joins(a: dict[str, Any], b: dict[str, Any]) -> bool:
        # The renderer continues identical pushes or pullbacks as one motion, so
        # a split long shot is one movement, not two identical framings.
        return (str(a.get("edit_instruction")) == str(b.get("edit_instruction")) in JOINABLE_MOTIONS
                and not _is_cut(b)
                and all(abs(float(a.get(key, .5)) - float(b.get(key, .5))) <= 1e-9 for key in ("x", "y", "zoom")))
    duplicate_pairs = [index + 1 for index, (a, b) in enumerate(zip(beats, beats[1:]))
                       if framing_change(a, b, source_aspect, target_aspect) < .13 and not renderer_joins(a, b)]
    duplicate_framings = len(duplicate_pairs)
    # A-B-A-B on one subject: the camera pushes in and pulls out on the same
    # thing instead of finding a new detail. Two separate subjects named in turn
    # are a shot / reverse shot and are not reported. Each window starts at its first shot.
    by_id = {str(region.get("id")): region for region in document.get("regions") or [] if region.get("id")}
    alternation_starts: list[int] = []
    index = 0
    while index + 3 < len(beats):
        a, b, c, d = beats[index:index + 4]
        if (framing_change(a, b, source_aspect, target_aspect) >= RETURN_CHANGE
                and framing_change(a, c, source_aspect, target_aspect) < RETURN_CHANGE
                and framing_change(b, d, source_aspect, target_aspect) < RETURN_CHANGE
                and _same_subject(a.get("region_id"), b.get("region_id"), by_id)):
            alternation_starts.append(index + 1)
            index += 2
        else:
            index += 1
    alternations = len(alternation_starts)
    overview_share = sum(d for d, beat in zip(durations, beats) if beat.get("region_id") == "region-overview") / max(.1, duration)
    rushed_moves = sum(framing_change(a, b, source_aspect, target_aspect) / max(.1, float(b["end_seconds"]) - float(b["start_seconds"])) > 1.1
                       and a.get("region_id") != b.get("region_id")
                       and not _is_cut(b)
                       for a, b in zip(beats, beats[1:]))
    warnings: list[str] = []
    if duplicate_framings: warnings.append(f"Almost identical framings at shot pairs {', '.join(f'{index}-{index + 1}' for index in duplicate_pairs)}; choose a genuinely different verified detail or combine them.")
    if alternations: warnings.append(f"Shots {', '.join(f'{start}-{start + 3}' for start in alternation_starts)} push in and pull out between the same two framings of one subject; on the return, show a different part of it (face, hand, a neighbour) or another shot size.")
    if overview_share > .42 and len(beats) >= 5: warnings.append("Over 42% of the film repeats the overview; review opportunities for verified details.")
    if rushed_moves: warnings.append(f"{rushed_moves} camera moves cross over 1.1 view widths per second; allow more travel time or use a cut at an actual change of idea.")
    cut_share = cuts / max(1, len(beats) - 1)
    if len(beats) >= 6 and cut_share >= .8:
        warnings.append("Almost every shot starts with a cut. Review whether linked objects, gaze or gestures would be clearer as continuous pans; retain cuts when the idea genuinely changes.")
    if short_shots or long_without_event: warnings.append("Some shot durations do not match the selected pacing.")
    cut_dominance_penalty = 8 if len(beats) >= 6 and cut_share >= .8 else 0
    score = (100 - short_shots * 12 - long_without_event * 10 - duplicate_framings * 9 - rushed_moves * 10
             - min(18, alternations * 6) - (15 if overview_share > .42 and len(beats) >= 5 else 0) - cut_dominance_penalty)
    return beats, {
        "planner": "global-semantic-editor-v3", "quality_score": max(0, score),
        "shots": len(beats), "cuts": cuts, "distinct_regions": distinct_regions,
        "alternations": alternations, "alternation_starts": alternation_starts,
        "cut_share": round(cut_share, 3),
        "motion_counts": {motion: sum(beat.get("edit_instruction") == motion for beat in beats)
                          for motion in sorted({str(beat.get("edit_instruction", "")) for beat in beats})},
        "median_shot_seconds": round(sorted(durations)[len(durations) // 2], 3) if durations else 0,
        "min_shot_seconds": round(min(durations), 3) if durations else 0,
        "max_shot_seconds": round(max(durations), 3) if durations else 0,
        "short_shots": short_shots, "long_shots_without_event": long_without_event,
        "duplicate_framings": duplicate_framings, "duplicate_pairs": duplicate_pairs, "overview_share": round(overview_share, 3),
        "rushed_moves": rushed_moves, "warnings": warnings,
        "automatic_repairs": repairs, "quality_passed": not warnings,
    }


def plan_edit(document: dict[str, Any]) -> dict[str, Any]:
    document = copy.deepcopy(document)
    duration = max(0.1, float(document.get("duration", 1.0)))
    regions = list(document.get("regions") or [])
    image = document.get("image_dimensions") or {}
    source_aspect = float(image.get("width", 1)) / max(1., float(image.get("height", 1)))
    document["source_aspect"] = source_aspect
    target_aspect = 16 / 9 if document.get("format") == "horizontal" else 9 / 16
    zoom_limit = (resolution_zoom_limit(float(image["width"]), float(image["height"]), target_aspect)
                  if image.get("width") and image.get("height") else None)
    for region in regions:
        region["_source_aspect"] = source_aspect
        if zoom_limit is not None:
            region["_max_zoom"] = zoom_limit
        if region.get("width") and region.get("height") and region.get("id") != "region-overview":
            for suffix, aspect in (("vertical", 9 / 16), ("horizontal", 16 / 9)):
                safe = region_zoom(float(region["width"]), float(region["height"]), aspect, source_aspect)
                region[f"safe_zoom_{suffix}"] = safe
                region[f"recommended_zoom_{suffix}"] = 1 + (safe - 1) * .82
    source_beats = list(document.get("beats") or [])
    if not regions:
        # Preserve compatibility when only hand-authored beats exist.
        regions = [{
            "id": beat.get("region_id", f"legacy-{index}"), "label": beat.get("focus_label", "Detail"),
            "anchor_x": beat.get("x", 0.5), "anchor_y": beat.get("y", 0.5),
            "confidence": beat.get("region_confidence", 0.7), "quality_score": beat.get("framing_quality", 0.7),
            "recommended_zoom_vertical": beat.get("zoom", 1.5), "recommended_zoom_horizontal": beat.get("zoom", 1.5),
            "safe_zoom_vertical": max(1.0, float(beat.get("zoom", 1.5))),
            "safe_zoom_horizontal": max(1.0, float(beat.get("zoom", 1.5))), "kind": beat.get("region_kind", "object"),
            "keywords": [],
        } for index, beat in enumerate(source_beats)]
    timeline = build_narrative_timeline(document)
    selected = _director_select(document, timeline, regions)
    director_used = bool(selected)
    if not selected:
        selected = _global_select(timeline, regions, source_beats, str(document.get("format", "vertical")))
    subject_repairs = _show_named_subjects(selected, regions, document)
    opening_repairs = _open_on_the_hook(selected, regions, document)
    repaired, report = _repair_and_grade(selected, duration, document)
    report["automatic_repairs"] = subject_repairs + opening_repairs + list(report.get("automatic_repairs") or [])
    report["spoken_subject_repairs"] = len(subject_repairs)
    report["zoom_limit"] = round(zoom_limit, 3) if zoom_limit is not None else None
    provider = (document.get("director_plan") or {}).get("studio_provider", "ai")
    report["planner"] = "narration-camera-editor-v5" if director_used else "global-semantic-editor-v5-local"
    report["director_source"] = f"{provider}-multimodal" if director_used else "local-fallback"
    report["camera_pacing"] = document.get("camera_pacing", "detailed")
    report["timeline_beats"] = len(timeline)
    report["quality_preset"] = str(document.get("quality_preset", "cinematic"))
    return {"version": 3, "timeline": timeline, "beats": repaired, "report": report}
