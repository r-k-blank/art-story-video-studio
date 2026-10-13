from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any


STOP_WORDS = {
    "a", "an", "the", "to", "of", "in", "on", "and", "or", "but", "with", "for",
    "at", "by", "as", "from", "into", "his", "her", "its", "our", "your", "their",
    "this", "that", "is", "was", "were", "are", "be", "been", "being", "it", "they",
    "he", "she", "we", "you", "i", "not", "so", "than", "then", "there", "here",
}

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
    words = re.findall(r"[a-z0-9']+", str(value or "").lower())
    return {word[:-2] if word.endswith("'s") else word for word in words if word not in STOP_WORDS}


def _distance(a: dict[str, Any], b: dict[str, Any]) -> float:
    return math.hypot(float(a.get("x", 0.5)) - float(b.get("x", 0.5)),
                      float(a.get("y", 0.5)) - float(b.get("y", 0.5)))


def _region_score(text: str, region: dict[str, Any]) -> float:
    text_tokens = _tokens(text)
    region_tokens = _tokens(" ".join([
        str(region.get("label", "")), str(region.get("reason", "")),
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
    if end >= duration - 2.8 or tokens & CONCLUSION_WORDS:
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
    target_duration = {"draft": 4.8, "balanced": 4.15, "cinematic": 3.65}.get(preset, 3.65)
    max_duration = {"draft": 7.0, "balanced": 6.5, "cinematic": 6.0}.get(preset, 6.0)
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
        safe = float(region.get("safe_zoom_horizontal" if format_name == "horizontal" else "safe_zoom_vertical", 1.7))
        recommended = float(region.get("recommended_zoom_horizontal" if format_name == "horizontal" else "recommended_zoom_vertical", safe))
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
                target_x = action_x if action_x is not None and unit["role"] in {"ACTION", "SPATIAL_RELATION"} else region.get("anchor_x", 0.5)
                target_y = action_y if action_y is not None and unit["role"] in {"ACTION", "SPATIAL_RELATION"} else region.get("anchor_y", 0.5)
                candidates.append({
                    "start_seconds": unit["start_seconds"], "end_seconds": unit["end_seconds"],
                    "focus_label": region.get("label", source.get("focus_label", "Visual detail")),
                    "x": _clamp(float(target_x), 0.03, 0.97), "y": _clamp(float(target_y), 0.03, 0.97),
                    "zoom": round(_clamp(zoom, 1.0, 5.0), 3), "edit_instruction": motion,
                    "region_id": region.get("id"), "region_kind": region.get("kind", "object"),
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


def _candidate_score(candidate: dict[str, Any], unit: dict[str, Any], previous: dict[str, Any] | None,
                     sequence: list[dict[str, Any]]) -> float:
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
    return score


def _global_select(timeline: list[dict[str, Any]], regions: list[dict[str, Any]], beats: list[dict[str, Any]],
                   format_name: str) -> list[dict[str, Any]]:
    beam: list[tuple[float, list[dict[str, Any]]]] = [(0.0, [])]
    for unit in timeline:
        expanded: list[tuple[float, list[dict[str, Any]]]] = []
        for total, sequence in beam:
            previous = sequence[-1] if sequence else None
            for candidate in _candidate_beats(unit, regions, beats, format_name, previous):
                expanded.append((total + _candidate_score(candidate, unit, previous, sequence), sequence + [candidate]))
        beam = sorted(expanded, key=lambda item: item[0], reverse=True)[:16]
    return beam[0][1] if beam else []


def _director_select(document: dict[str, Any], timeline: list[dict[str, Any]],
                     regions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Translate Gemini's editorial intent into safe, renderer-ready camera beats."""
    plan = document.get("director_plan") or {}
    raw_shots = list(plan.get("shots") or [])
    if len(raw_shots) < 4:
        return []
    duration = max(0.1, float(document.get("duration", 1.0)))
    format_name = str(document.get("format", "vertical"))
    by_id = {str(region.get("id")): region for region in regions if region.get("id")}
    valid: list[dict[str, Any]] = []
    for raw in sorted(raw_shots, key=lambda shot: float(shot.get("start_seconds", 0))):
        region = by_id.get(str(raw.get("region_id")))
        if not region:
            continue
        start = _clamp(float(raw.get("start_seconds", 0)), 0.0, duration)
        if valid and start - float(valid[-1]["raw_start"]) < 1.55:
            continue
        valid.append({"raw": raw, "region": region, "raw_start": start})
    if len(valid) < 4:
        return []

    # The model chooses the boundaries, while this pass guarantees complete,
    # gap-free coverage and readable minimum shot durations.
    starts = [0.0]
    for item in valid[1:]:
        proposed = float(item["raw_start"])
        starts.append(_clamp(proposed, starts[-1] + 1.55, duration - 0.4))
    selected: list[dict[str, Any]] = []
    size_factor = {"wide": 0.72, "medium": 0.92, "close": 1.08, "macro": 1.24}
    cues = list(document.get("cues") or [])
    for index, item in enumerate(valid):
        raw, region = item["raw"], item["region"]
        start = starts[index]
        end = duration if index == len(valid) - 1 else starts[index + 1]
        if end <= start + 0.3:
            continue
        safe = float(region.get("safe_zoom_horizontal" if format_name == "horizontal" else "safe_zoom_vertical", 1.7))
        recommended = float(region.get("recommended_zoom_horizontal" if format_name == "horizontal" else "recommended_zoom_vertical", safe))
        shot_size = str(raw.get("shot_size", "medium")).lower()
        if region.get("id") == "region-overview" or shot_size == "wide" and safe <= 1.05:
            zoom = 1.0
        else:
            zoom = min(safe, max(1.05, recommended * size_factor.get(shot_size, 0.92)))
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
        if index > 0 and transition == "hard_cut":
            motion = "detail_cut" if shot_size == "macro" else "motivated_cut"
        role = _role(str(raw.get("reason", "")), start, end, duration, str(region.get("kind", "object")))
        use_action_point = motion in {"action_track", "guided_pan"} and region.get("action_point_x") is not None
        target_x = region.get("action_point_x") if use_action_point else region.get("anchor_x", 0.5)
        target_y = region.get("action_point_y") if use_action_point else region.get("anchor_y", 0.5)
        from_region = by_id.get(str(raw.get("from_region_id"))) or region
        excerpt = " ".join(str(cue.get("text", "")).strip() for cue in cues
                           if float(cue.get("end", 0)) > start and float(cue.get("start", 0)) < end).strip()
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
            "path_from_x": float(from_region.get("anchor_x", region.get("anchor_x", 0.5))),
            "path_from_y": float(from_region.get("anchor_y", region.get("anchor_y", 0.5))),
            "shot_size": shot_size, "transition": transition,
            "mapping_reason": str(raw.get("reason", "Gemini-directed visual emphasis.")),
            "timing_source": "gemini multimodal editorial direction",
            "motion_profile": "continuous-breathing-v4",
        }
        if index == 0 and motion == "hook_reveal":
            beat.update({
                "hook_x": beat["x"], "hook_y": beat["y"],
                "hook_zoom": round(min(safe, max(1.35, beat["zoom"] * 1.16)), 3),
            })
        selected.append(beat)
    return selected if len(selected) >= 4 else []


def _repair_and_grade(beats: list[dict[str, Any]], duration: float) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    repairs: list[str] = []
    last_cut_at = -100.0
    repeated_motion = 0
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
        if "cut" in motion:
            if beat["start_seconds"] - last_cut_at < 3.2 or (previous and "cut" in str(previous.get("edit_instruction", ""))):
                beat["edit_instruction"] = "continuous_reframe"
                repairs.append(f"beat {index + 1}: crowded cut softened")
                motion = "continuous_reframe"
            else:
                last_cut_at = beat["start_seconds"]
        if previous and previous.get("edit_instruction") == beat.get("edit_instruction"):
            repeated_motion += 1
            if repeated_motion >= 2:
                beat["edit_instruction"] = "micro_push" if motion != "micro_push" else "ambient_drift"
                repairs.append(f"beat {index + 1}: repeated motion varied")
                repeated_motion = 0
        else:
            repeated_motion = 0
        if previous and previous.get("region_id") == beat.get("region_id") and abs(float(previous.get("zoom", 1)) - beat["zoom"]) < 0.035:
            safe_delta = -0.055 if float(previous.get("zoom", 1)) > 1.25 else 0.055
            beat["zoom"] = round(_clamp(beat["zoom"] + safe_delta, 1.0, 5.0), 3)
            repairs.append(f"beat {index + 1}: repeated framing varied")
        beat["entry_share"] = 0.22 if "cut" not in str(beat.get("edit_instruction")) else 0.0
        beat["travel_share"] = 0.62
        beat["settle_share"] = 0.16
        beat["micro_zoom"] = round(0.003 + float(beat.get("narrative_energy", 0.5)) * 0.004, 4)

    # A still-image documentary needs genuine editorial punctuation, not only
    # one uninterrupted Ken Burns move. Add a small number of well-spaced cuts
    # at the strongest subject changes when the director supplied too few.
    desired_cuts = 3 if duration >= 42 else 2 if duration >= 25 else 1
    current_cuts = sum("cut" in str(beat.get("edit_instruction", "")) for beat in beats)
    if current_cuts < desired_cuts:
        candidates: list[tuple[float, int]] = []
        for index in range(1, len(beats)):
            previous, beat = beats[index - 1], beats[index]
            if previous.get("region_id") == beat.get("region_id"):
                continue
            distance = _distance(previous, beat)
            contrast = abs(float(previous.get("zoom", 1)) - float(beat.get("zoom", 1)))
            role_bonus = 0.8 if beat.get("narrative_role") in {"ACTION", "CONTRAST", "OBJECT_REVEAL"} else 0.0
            candidates.append((distance * 2.0 + contrast + role_bonus, index))
        for _, index in sorted(candidates, reverse=True):
            if current_cuts >= desired_cuts:
                break
            start = float(beats[index].get("start_seconds", 0))
            other_cuts = [float(beat.get("start_seconds", 0)) for beat in beats
                          if "cut" in str(beat.get("edit_instruction", ""))]
            neighbouring_cut = any(
                "cut" in str(beats[neighbour].get("edit_instruction", ""))
                for neighbour in (index - 1, index + 1) if 0 <= neighbour < len(beats)
            )
            if neighbouring_cut or any(abs(start - other) < 4.2 for other in other_cuts):
                continue
            beats[index]["edit_instruction"] = "motivated_cut"
            beats[index]["entry_share"] = 0.0
            repairs.append(f"beat {index + 1}: motivated editorial cut added")
            current_cuts += 1

    durations = [float(beat["end_seconds"]) - float(beat["start_seconds"]) for beat in beats]
    cuts = sum("cut" in str(beat.get("edit_instruction", "")) for beat in beats)
    long_without_event = sum(value > 6.5 for value in durations)
    short_shots = sum(value < 1.8 for value in durations[1:])
    distinct_regions = len({beat.get("region_id") for beat in beats if beat.get("region_id")})
    score = 100 - short_shots * 12 - long_without_event * 10
    return beats, {
        "planner": "global-semantic-editor-v3", "quality_score": max(0, score),
        "shots": len(beats), "cuts": cuts, "distinct_regions": distinct_regions,
        "median_shot_seconds": round(sorted(durations)[len(durations) // 2], 3) if durations else 0,
        "min_shot_seconds": round(min(durations), 3) if durations else 0,
        "max_shot_seconds": round(max(durations), 3) if durations else 0,
        "short_shots": short_shots, "long_shots_without_event": long_without_event,
        "automatic_repairs": repairs, "quality_passed": short_shots == 0 and long_without_event == 0,
    }


def plan_edit(document: dict[str, Any]) -> dict[str, Any]:
    duration = max(0.1, float(document.get("duration", 1.0)))
    regions = list(document.get("regions") or [])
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
    repaired, report = _repair_and_grade(selected, duration)
    report["planner"] = "gemini-hybrid-editor-v4" if director_used else "global-semantic-editor-v4-local"
    report["director_source"] = "gemini-multimodal" if director_used else "local-fallback"
    report["timeline_beats"] = len(timeline)
    report["quality_preset"] = str(document.get("quality_preset", "cinematic"))
    return {"version": 3, "timeline": timeline, "beats": repaired, "report": report}
