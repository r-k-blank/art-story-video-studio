from __future__ import annotations

import json
import math
import subprocess
import sys
import time
import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .camera_framing import JOINABLE_MOTIONS


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def _minimum_jerk(t: float) -> float:
    """C2-continuous easing: zero velocity and acceleration at both ends."""
    t = _clamp(t, 0.0, 1.0)
    return t * t * t * (10.0 + t * (-15.0 + 6.0 * t))


def _flow_ease(t: float) -> float:
    """Front-loaded cinematic travel that never drops to zero speed mid-shot."""
    t = _clamp(t, 0.0, 1.0)
    return _clamp(t + 0.18 * math.sin(math.pi * t), 0.0, 1.0)


def _lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def _safe_pose(pose: dict[str, Any], min_zoom: float = 1.0) -> dict[str, float]:
    return {
        "x": _clamp(float(pose.get("x", 0.5)), 0.0, 1.0),
        "y": _clamp(float(pose.get("y", 0.5)), 0.0, 1.0),
        "zoom": _clamp(float(pose.get("zoom", 1.0)), min_zoom, 5.0),
    }


def contain_zoom(source_w: float, source_h: float, width: float, height: float) -> float:
    """Zoom at which the whole painting fits inside the output frame.

    Zoom 1 fills the frame (cover). Below 1 the bounded side of the painting
    shrinks until it fits. Mirrors `containZoom` in camera-director.ts.
    """
    if source_w <= 0 or source_h <= 0 or width <= 0 or height <= 0:
        return 1.0
    target_aspect, source_aspect = width / height, source_w / source_h
    return min(1.0, target_aspect / source_aspect, source_aspect / target_aspect)


def _continuous_motion_beats(
    beats: list[dict[str, Any]], fps: int,
) -> tuple[list[tuple[int, dict[str, Any]]], list[dict[str, Any]]]:
    """Continue identical pushes/pullbacks instead of reaching their limit early.

    The authored timeline stays intact. Only the render spans are joined, so
    narration, effects, cuts, and the final framing retain their exact times.
    An explicit cut, a gap, or a different subject always starts a new span.
    """
    joinable = JOINABLE_MOTIONS
    spans: list[tuple[int, dict[str, Any]]] = []
    repairs: list[dict[str, Any]] = []
    for index, beat in enumerate(beats):
        mode = str(beat.get("edit_instruction", "smooth_focus")).lower()
        if spans:
            first_index, prior = spans[-1]
            prior_mode = str(prior.get("edit_instruction", "smooth_focus")).lower()
            prior_pose, pose = _safe_pose(prior), _safe_pose(beat)
            contiguous = abs(float(prior.get("end_seconds", 0)) - float(beat.get("start_seconds", 0))) <= 0.5 / fps
            same_pose = all(abs(prior_pose[key] - pose[key]) <= 1e-9 for key in ("x", "y", "zoom"))
            # A whole-painting shot is never absorbed into the shot before it:
            # both can share x/y/zoom 1, but only the second may go below zoom 1.
            same_framing = prior.get("framing") == beat.get("framing")
            if (mode in joinable and prior_mode == mode and contiguous and same_pose and same_framing
                    and beat.get("transition") != "hard_cut"):
                spans[-1] = (first_index, {**prior, "end_seconds": beat.get("end_seconds")})
                if repairs and repairs[-1]["first_shot"] == first_index + 1:
                    repairs[-1]["last_shot"] = index + 1
                    repairs[-1]["end_seconds"] = float(beat["end_seconds"])
                else:
                    repairs.append({
                        "kind": "continued_identical_motion", "first_shot": first_index + 1,
                        "last_shot": index + 1, "motion": mode,
                        "start_seconds": float(prior.get("start_seconds", 0)),
                        "end_seconds": float(beat["end_seconds"]),
                        "reason": "Identical consecutive camera moves continue as one motion, reaching their shared framing at the end of the span.",
                    })
                continue
        spans.append((index, dict(beat)))
    return spans, repairs


def _font(size: int, bold: bool = False, serif: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = ([r"C:\Windows\Fonts\georgiab.ttf", r"C:\Windows\Fonts\Georgia.ttf"] if serif else
                  ([r"C:\Windows\Fonts\seguisb.ttf", r"C:\Windows\Fonts\arialbd.ttf"] if bold else
                   [r"C:\Windows\Fonts\segoeui.ttf", r"C:\Windows\Fonts\arial.ttf"]))
    for candidate in candidates:
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default()


def _fit_lines(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_width: int, max_lines: int = 2) -> list[str]:
    words = str(text or "Untitled").split()
    lines: list[str] = []
    for word in words:
        candidate = f"{lines[-1]} {word}".strip() if lines else word
        if lines and draw.textbbox((0, 0), candidate, font=font)[2] > max_width:
            if len(lines) >= max_lines:
                lines[-1] = (lines[-1].rstrip(" .") + "...")
                break
            lines.append(word)
        elif lines:
            lines[-1] = candidate
        else:
            lines.append(word)
    return lines or ["Untitled"]


def _outro_card(width: int, height: int, title: str, artist: str, channel: str) -> np.ndarray:
    card = Image.new("RGB", (width, height), (4, 5, 7))
    draw = ImageDraw.Draw(card)
    gold = (201, 164, 92)
    white = (244, 242, 235)
    muted = (164, 166, 170)
    channel_font = _font(max(24, round(width * 0.032)), bold=True)
    title_font = _font(max(34, round(width * 0.054)), serif=True)
    artist_font = _font(max(22, round(width * 0.027)))
    centre_x = width // 2
    channel_y = round(height * 0.34)
    channel_text = str(channel or "ART MINDS").upper()
    box = draw.textbbox((0, 0), channel_text, font=channel_font)
    draw.text((centre_x - (box[2] - box[0]) / 2, channel_y), channel_text, font=channel_font, fill=gold)
    line_y = channel_y + round(width * 0.06)
    line_half = round(width * 0.09)
    draw.line((centre_x - line_half, line_y, centre_x + line_half, line_y), fill=gold, width=max(2, width // 700))
    lines = _fit_lines(draw, title, title_font, round(width * 0.78), 2)
    line_height = round(title_font.size * 1.18) if hasattr(title_font, "size") else 48
    title_y = line_y + round(height * 0.055)
    for index, line in enumerate(lines):
        bounds = draw.textbbox((0, 0), line, font=title_font)
        draw.text((centre_x - (bounds[2] - bounds[0]) / 2, title_y + index * line_height), line, font=title_font, fill=white)
    author_text = f"by {artist or 'Unknown artist'}"
    author_y = title_y + len(lines) * line_height + round(height * 0.035)
    bounds = draw.textbbox((0, 0), author_text, font=artist_font)
    draw.text((centre_x - (bounds[2] - bounds[0]) / 2, author_y), author_text, font=artist_font, fill=muted)
    return cv2.cvtColor(np.asarray(card), cv2.COLOR_RGB2BGR)


def _ending_configuration(value: dict[str, Any]) -> tuple[str, float]:
    mode = str(value.get("mode") or ("art_minds" if value.get("enabled", False) else "none"))
    if mode not in {"art_minds", "signature", "loop", "none"}:
        raise ValueError("Unsupported ending mode.")
    if not value.get("enabled", mode != "none") or mode == "none": return "none", 0.0
    duration = float(value.get("duration", 3.0 if mode == "art_minds" else 1.5))
    if not math.isfinite(duration) or not (1.8 if mode == "art_minds" else 1.0) <= duration <= (5.0 if mode == "art_minds" else 3.0):
        raise ValueError("Invalid ending duration.")
    return mode, duration


def _signature_frame(frame: np.ndarray, channel: str, opacity: float) -> np.ndarray:
    height, width = frame.shape[:2]
    overlay = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(overlay)
    font = _font(max(16, round(width * .028)), bold=True)
    text = str(channel or "ART MINDS")[:60]
    bounds = draw.textbbox((0, 0), text, font=font)
    x, y = (width - (bounds[2] - bounds[0])) / 2, height * .86
    draw.text((x + 1, y + 1), text, font=font, fill=(8, 8, 8), stroke_width=2, stroke_fill=(8, 8, 8))
    draw.text((x, y), text, font=font, fill=(244, 242, 235))
    signed = cv2.cvtColor(np.asarray(overlay), cv2.COLOR_RGB2BGR)
    return cv2.addWeighted(frame, 1.0 - opacity, signed, opacity, 0)


def _centre_bounds(frame: tuple[int, int, int, int], zoom: float) -> tuple[float, float, float, float]:
    """Normalised (low x, high x, low y, high y) of the centre `_camera_affine` can show at this zoom."""
    source_w, source_h, width, height = frame
    base_w, base_h = _base_view(source_w, source_h, width, height)
    sx, sy = base_w / zoom / width, base_h / zoom / height
    fit = min(1., (source_w - 1) / ((width - 1) * sx), (source_h - 1) / ((height - 1) * sy))
    half_w, half_h = (width - 1) * sx * fit / 2, (height - 1) * sy * fit / 2
    return half_w / source_w, (source_w - 1 - half_w) / source_w, half_h / source_h, (source_h - 1 - half_h) / source_h


def _reachable_pose(pose: dict[str, float], frame: tuple[int, int, int, int] | None) -> dict[str, float]:
    """The framing the export actually shows for this pose.

    The renderer keeps the frame inside the painting, and how far it can go
    depends on the zoom. Interpolating between requested anchors near an edge
    while the zoom changes made the shown centre first move towards the edge,
    then turn back. Between two reachable poses every interpolated pose stays
    reachable (the limit is convex in the zoom), so each move goes one way.
    Whole-painting poses (zoom below 1) are centred by their own geometry.
    """
    if frame is None or pose["zoom"] < 1.0 - 1e-9:
        return pose
    low_x, high_x, low_y, high_y = _centre_bounds(frame, pose["zoom"])
    return {"x": _clamp(pose["x"], low_x, high_x), "y": _clamp(pose["y"], low_y, high_y), "zoom": pose["zoom"]}


def build_camera_path(plan: dict[str, Any]) -> tuple[np.ndarray, dict[str, Any]]:
    fps = int(_clamp(float(plan.get("fps", 60)), 24, 60))
    # [source width, source height, frame width, frame height] from prepared_camera_plan.
    # Without it (older callers) poses are interpolated as requested.
    frame_geometry = plan.get("camera_frame")
    reach_frame = tuple(int(value) for value in frame_geometry) if frame_geometry else None
    duration = max(0.1, float(plan.get("duration", 1.0)))
    frame_count = max(2, round(duration * fps))
    beats = list(plan.get("beats") or [])
    if not beats:
        beats = [{"start_seconds": 0, "end_seconds": duration, "x": 0.5, "y": 0.5, "zoom": 1.0, "edit_instruction": "hold"}]

    path = np.zeros((frame_count, 3), dtype=np.float64)
    filled = np.zeros(frame_count, dtype=np.bool_)
    previous = {"x": 0.5, "y": 0.5, "zoom": 1.0}
    cut_frames: list[int] = []
    # Only shots marked "whole" may go below zoom 1, to show the entire painting.
    whole_zoom = _clamp(float(plan.get("minimum_zoom", 1.0)), 0.2, 1.0)
    whole_shots = 0

    render_beats, motion_repairs = _continuous_motion_beats(beats, fps)
    for index, beat in render_beats:
        start = max(0, min(frame_count - 1, round(float(beat.get("start_seconds", 0)) * fps)))
        end_seconds = float(beat.get("end_seconds", duration))
        end = max(start + 1, min(frame_count, round(end_seconds * fps)))
        target = _safe_pose(beat)
        mode = str(beat.get("edit_instruction", "smooth_focus")).lower()
        legacy_detail_cut = "detail_cut" in mode
        legacy_cut = "cut" in mode
        is_cut = beat.get("transition") == "hard_cut" or legacy_cut
        if legacy_cut:
            mode = "slow_push" if legacy_detail_cut else "motivated_cut"
        start_pose = dict(previous)
        direction = -1.0 if index % 2 else 1.0
        curve_control: dict[str, float] | None = None
        end_pose = _safe_pose(target)
        local_start = index == 0 or is_cut
        if local_start:
            # A cut, and the opening, start on their own framing. Before the
            # first shot there is no real framing to travel from, so the first
            # frame shows the hook's subject instead of drifting in from the
            # centre of the painting.
            start_pose = dict(target)
            if is_cut and index:
                cut_frames.append(start)
        # A path origin is an actual framing, not a Bezier handle. On a
        # continuous boundary, the current camera is the origin: never teleport
        # to a newly supplied anchor before starting the visible journey.
        path_origin = _safe_pose({
            "x": beat.get("path_from_x", target["x"]),
            "y": beat.get("path_from_y", target["y"]),
            "zoom": beat.get("path_from_zoom", target["zoom"]),
        })
        distinct_origin = (abs(path_origin["x"] - target["x"])
                           + abs(path_origin["y"] - target["y"])) > .025
        if local_start and mode in {"guided_pan", "action_track"} and distinct_origin:
            start_pose = path_origin

        if beat.get("framing") == "whole" and whole_zoom < 1.0 - 1e-6:
            # Show the entire painting. A cut enters slightly closer and settles;
            # a continuous boundary travels from the current framing. Two whole
            # shots in a row keep moving with a gentle push.
            whole_shots += 1
            end_pose = {"x": 0.5, "y": 0.5, "zoom": whole_zoom}
            if local_start:
                start_pose = {"x": 0.5, "y": 0.5, "zoom": min(5.0, whole_zoom * 1.08)}
            elif abs(start_pose["zoom"] - whole_zoom) < 0.01 and abs(start_pose["x"] - 0.5) + abs(start_pose["y"] - 0.5) < 0.01:
                end_pose = {"x": 0.5, "y": 0.5, "zoom": whole_zoom * 1.035}
            curve_control = None
        elif "hook_reveal" in mode:
            fallback_hook_zoom = min(5.0, max(1.35, target["zoom"] * 1.16))
            start_pose = _safe_pose({
                "x": beat.get("hook_x", target["x"]),
                "y": beat.get("hook_y", target["y"]),
                "zoom": beat.get("hook_zoom", fallback_hook_zoom),
            })
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * 0.995})
        elif legacy_cut and not legacy_detail_cut:
            # Keep existing manual cut presets visually stable. New director
            # plans use the separate transition field with any movement.
            end_pose = _safe_pose({
                "x": target["x"] + direction * 0.008 / max(1.0, target["zoom"]),
                "y": target["y"] - direction * 0.005 / max(1.0, target["zoom"]),
                "zoom": target["zoom"] * 1.004,
            })
        elif "slow_pullback" in mode or "pull_back" in mode or "zoom_out" in mode:
            if local_start:
                start_pose = _safe_pose({
                    "x": target["x"] + direction * 0.012 / max(1.0, target["zoom"]),
                    "y": target["y"] - direction * 0.008 / max(1.0, target["zoom"]),
                    "zoom": target["zoom"] * 1.14,
                })
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * 0.995})
        elif "slow_push" in mode:
            if local_start:
                start_pose = _safe_pose({**target, "zoom": target["zoom"] * (0.955 if legacy_detail_cut else 0.90)})
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * (1.018 if legacy_detail_cut else 1.012)})
        elif "micro_push" in mode:
            if local_start:
                start_pose = _safe_pose({**target, "zoom": target["zoom"] * 0.975})
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * 1.006})
        elif "ambient_drift" in mode or "drift" in mode or "hold" in mode:
            drift_x = 0.018 / max(1.0, target["zoom"])
            drift_y = 0.012 / max(1.0, target["zoom"])
            if local_start:
                start_pose = _safe_pose({
                    "x": target["x"] - direction * drift_x,
                    "y": target["y"] + direction * drift_y,
                    "zoom": target["zoom"] * 0.998,
                })
            curve_control = _safe_pose({
                "x": target["x"] - direction * drift_x * 0.35,
                "y": target["y"] - direction * drift_y * 1.35,
                "zoom": target["zoom"],
            })
            end_pose = _safe_pose({
                "x": target["x"] + direction * drift_x,
                "y": target["y"] - direction * drift_y,
                "zoom": target["zoom"] * 1.002,
            })
        elif "action_track" in mode:
            curve_control = _safe_pose({
                "x": (start_pose["x"] + target["x"]) / 2.0,
                "y": (start_pose["y"] + target["y"]) / 2.0,
                "zoom": target["zoom"] * 1.015,
            })
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * 1.005})
        elif "guided_pan" in mode or "pan" in mode:
            distance = abs(start_pose["x"] - target["x"]) + abs(start_pose["y"] - target["y"])
            if distance < 0.03:
                curve_control = _safe_pose({
                    "x": target["x"] - direction * 0.13 / max(1.0, target["zoom"]),
                    "y": target["y"] + direction * 0.025 / max(1.0, target["zoom"]),
                    "zoom": target["zoom"] * 0.985,
                })
            else:
                curve_control = _safe_pose({
                    "x": (start_pose["x"] + target["x"]) / 2.0,
                    "y": (start_pose["y"] + target["y"]) / 2.0,
                    "zoom": min(start_pose["zoom"], target["zoom"]) * 0.985,
                })
            end_pose = _safe_pose({**target, "zoom": target["zoom"] * 1.002})
        else:  # continuous_reframe and legacy smooth_focus
            distance = abs(start_pose["x"] - target["x"]) + abs(start_pose["y"] - target["y"])
            if local_start and distance < 0.015 and abs(start_pose["zoom"] - target["zoom"]) < 0.025:
                start_pose = _safe_pose({
                    "x": target["x"] - direction * 0.032 / max(1.0, target["zoom"]),
                    "y": target["y"] - direction * 0.018 / max(1.0, target["zoom"]),
                    "zoom": target["zoom"] * 0.965,
                })
            end_pose = _safe_pose({
                "x": target["x"] + direction * 0.004 / max(1.0, target["zoom"]),
                "y": target["y"] - direction * 0.003 / max(1.0, target["zoom"]),
                "zoom": target["zoom"] * 1.004,
            })

        start_pose = _reachable_pose(start_pose, reach_frame)
        end_pose = _reachable_pose(end_pose, reach_frame)
        if curve_control is not None:
            curve_control = _reachable_pose(curve_control, reach_frame)
        beat_frames = max(1, end - start)
        for frame in range(start, end):
            local = frame - start
            progress = _flow_ease(local / max(1, beat_frames - 1))
            if curve_control is not None:
                inverse = 1.0 - progress
                path[frame, 0] = inverse * inverse * start_pose["x"] + 2.0 * inverse * progress * curve_control["x"] + progress * progress * end_pose["x"]
                path[frame, 1] = inverse * inverse * start_pose["y"] + 2.0 * inverse * progress * curve_control["y"] + progress * progress * end_pose["y"]
                path[frame, 2] = inverse * inverse * start_pose["zoom"] + 2.0 * inverse * progress * curve_control["zoom"] + progress * progress * end_pose["zoom"]
            else:
                path[frame, 0] = _lerp(start_pose["x"], end_pose["x"], progress)
                path[frame, 1] = _lerp(start_pose["y"], end_pose["y"], progress)
                path[frame, 2] = _lerp(start_pose["zoom"], end_pose["zoom"], progress)
            filled[frame] = True
        previous = end_pose

    last = np.array([0.5, 0.5, 1.0], dtype=np.float64)
    for frame in range(frame_count):
        if filled[frame]:
            last = path[frame].copy()
        else:
            path[frame] = last

    # Quantisation-level micro motion is visually unpleasant. Preserve real
    # moves while making settled camera sections mathematically motionless.
    delta = np.diff(path, axis=0, prepend=path[:1])
    tiny = (np.abs(delta[:, 0]) < 2e-7) & (np.abs(delta[:, 1]) < 2e-7) & (np.abs(delta[:, 2]) < 2e-7)
    for frame in range(1, frame_count):
        if tiny[frame] and frame not in cut_frames:
            path[frame] = path[frame - 1]

    velocity = np.linalg.norm(np.diff(path, axis=0), axis=1)
    acceleration = np.abs(np.diff(velocity))
    jerk = np.abs(np.diff(acceleration))
    # Declared editorial cuts are discontinuities by design and must not be
    # misclassified as camera shake. Ignore a small QA window around them.
    def without_cuts(values: np.ndarray) -> np.ndarray:
        if not values.size or not cut_frames:
            return values
        mask = np.ones(values.size, dtype=np.bool_)
        for cut in cut_frames:
            centre = max(0, cut - 1)
            mask[max(0, centre - 4) : min(values.size, centre + 5)] = False
        return values[mask]
    smooth_velocity = without_cuts(velocity)
    smooth_acceleration = without_cuts(acceleration)
    smooth_jerk = without_cuts(jerk)
    stable_ratio = float(np.mean(velocity < 1e-6)) if velocity.size else 1.0
    static = velocity < 1e-7
    longest_static = 0
    current_static = 0
    for is_static in static:
        current_static = current_static + 1 if is_static else 0
        longest_static = max(longest_static, current_static)
    report = {
        "engine": "opencv-subpixel-camera-v5",
        "fps": fps,
        "frames": frame_count,
        "duration": duration,
        "cuts": len(cut_frames),
        "authored_shots": len(beats),
        "render_motion_spans": len(render_beats),
        "automatic_motion_repairs": motion_repairs,
        "stable_frame_ratio": round(stable_ratio, 4),
        "moving_frame_ratio": round(1.0 - stable_ratio, 4),
        "longest_static_seconds": round(longest_static / fps, 4),
        "max_normalized_speed": round(float(smooth_velocity.max(initial=0.0)), 8),
        "max_normalized_acceleration": round(float(smooth_acceleration.max(initial=0.0)), 8),
        "max_normalized_jerk": round(float(smooth_jerk.max(initial=0.0)), 8),
        "border_exposure_frames": None,
        "whole_painting_shots": whole_shots,
        "whole_painting_zoom": round(whole_zoom, 6),
    }
    return path, report


def _camera_failure_reasons(report: dict[str, Any], expected_samples: int, total_frames: int, fps: int) -> list[str]:
    """Expose each strict export check, so a failure can be corrected precisely."""
    reasons: list[str] = []
    if report["border_exposure_frames"] != 0:
        reasons.append(f"{report['border_exposure_frames']} camera frames expose the image border.")
    if report["decoded_sample_frames"] != expected_samples:
        reasons.append(f"Only {report['decoded_sample_frames']} of {expected_samples} encoded sample frames decoded at the expected dimensions.")
    if abs(report["encoded_frames"] - total_frames) > 1:
        reasons.append(f"The encoded video has {report['encoded_frames']} frames; expected {total_frames}.")
    if not abs(report["encoded_fps"] - fps) < 0.05:
        reasons.append(f"The encoded frame rate is {report['encoded_fps']:.3f} fps; expected {fps} fps.")
    if not report["max_normalized_jerk"] < 0.08:
        reasons.append(f"An undeclared camera jump exceeds the motion limit ({report['max_normalized_jerk']:.5f}; maximum below 0.08). Check the movement or declare an intentional cut.")
    if not report["longest_static_seconds"] <= 0.8:
        reasons.append(f"The camera stops for {report['longest_static_seconds']:.2f}s (maximum 0.80s). The selected move may already be at its framing or zoom limit; combine duplicate shots or choose another movement.")
    return reasons


def _camera_affine(source_w: int, source_h: int, width: int, height: int,
                   visible_w: float, visible_h: float, center_x: float, center_y: float) -> np.ndarray:
    sx, sy = visible_w / width, visible_h / height
    # Valid source pixel centres end at size-1. Clamping the rectangle's outer
    # edges to size used to overshoot at high zoom or when enlarging small art.
    fit = min(1., (source_w - 1) / ((width - 1) * sx), (source_h - 1) / ((height - 1) * sy))
    sx, sy = sx * fit, sy * fit
    half_w, half_h = (width - 1) * sx / 2, (height - 1) * sy / 2
    cx = _clamp(center_x * source_w, half_w, source_w - 1 - half_w)
    cy = _clamp(center_y * source_h, half_h, source_h - 1 - half_h)
    return np.array([[sx, 0., cx - half_w], [0., sy, cy - half_h]], dtype=np.float64)


def _effect_number(effect: dict[str, Any], key: str, fallback: float) -> float:
    try:
        value = float(effect.get(key, fallback))
        return value if math.isfinite(value) else fallback
    except (TypeError, ValueError):
        return fallback


def _effect_envelope(effect: dict[str, Any], now: float) -> float:
    """Fade the whole treatment, never flash a monochrome frame at the edges."""
    start = _effect_number(effect, "start_seconds", 0.0)
    end = _effect_number(effect, "end_seconds", start)
    if end <= start or now <= start or now >= end:
        return 0.0
    fade = min(max(0.01, _effect_number(effect, "fade_seconds", 0.45)), (end - start) / 2.0)
    return _minimum_jerk(min((now - start) / fade, (end - now) / fade, 1.0))


def _whole_affine(source_w: int, source_h: int, width: int, height: int,
                  visible_w: float, visible_h: float, center_x: float, center_y: float) -> np.ndarray:
    """Affine for zoom below 1: a side larger than the painting is centred.

    Matches `_camera_affine` at zoom 1 within a quarter pixel (that one shrinks
    by <0.1% to keep pixel centres inside), so travel into a whole shot is continuous.
    """
    sx, sy = visible_w / width, visible_h / height
    half_w, half_h = (width - 1) * sx / 2, (height - 1) * sy / 2

    def axis(centre: float, size: int, half: float) -> float:
        if half * 2 >= size - 1:
            return (size - 1) / 2
        return _clamp(centre * size, half, size - 1 - half)

    cx, cy = axis(center_x, source_w, half_w), axis(center_y, source_h, half_h)
    return np.array([[sx, 0., cx - half_w], [0., sy, cy - half_h]], dtype=np.float64)


def _whole_backdrop(image: np.ndarray, width: int, height: int, base_w: float, base_h: float, mode: str) -> np.ndarray:
    """Background for whole-painting shots, derived only from the same image.

    It is clearly a background: heavily blurred and darkened, or a neutral matte.
    """
    if mode == "matte":
        return np.full((height, width, 3), (20, 18, 17), dtype=np.uint8)
    source_h, source_w = image.shape[:2]
    matrix = _camera_affine(source_w, source_h, width, height, base_w, base_h, .5, .5)
    cover = cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
    small = cv2.resize(cover, (max(16, width // 8), max(16, height // 8)), interpolation=cv2.INTER_AREA)
    small = cv2.GaussianBlur(small, (0, 0), sigmaX=max(1.0, width * 0.035 / 8), borderType=cv2.BORDER_REPLICATE)
    blurred = cv2.resize(small, (width, height), interpolation=cv2.INTER_LINEAR)
    return np.clip(blurred.astype(np.float32) * 0.5, 0, 255).astype(np.uint8)


def _apply_spotlights(
    frame: np.ndarray,
    matrix: np.ndarray,
    effects: list[dict[str, Any]],
    effect_masks: dict[str, np.ndarray],
    now: float,
    coverage: np.ndarray | None = None,
) -> np.ndarray:
    """Composite color accents in one pass; overlaps preserve both subjects.

    The strongest treatment wins in the background. Subject protection is
    normalized by the active envelope, so one object's entrance does not flash
    another object or repeatedly darken the painting.
    """
    active = [(effect, _effect_envelope(effect, now)) for effect in effects]
    active = [(effect, strength) for effect, strength in active if strength > 0.0]
    if not active:
        return frame
    height, width = frame.shape[:2]
    envelope = max(strength for _, strength in active)
    protection = np.zeros((height, width), dtype=np.float32)
    desaturation = 0.0
    darkness = 0.0
    for effect, strength in active:
        source_mask = effect_masks[str(effect.get("mask_path") or "")]
        transformed = cv2.warpAffine(
            source_mask, matrix, (width, height),
            flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
            borderMode=cv2.BORDER_REPLICATE,
        ).astype(np.float32) / 255.0
        feather = _clamp(_effect_number(effect, "edge_feather", 4.0), 0.0, 40.0)
        if feather > 0.0:
            sigma = max(0.1, feather * min(width, height) / 1080.0)
            transformed = cv2.GaussianBlur(transformed, (0, 0), sigmaX=sigma, borderType=cv2.BORDER_REPLICATE)
        if coverage is not None:
            transformed *= coverage
        np.maximum(protection, transformed * (strength / envelope), out=protection)
        saturation = _clamp(_effect_number(effect, "background_saturation", 0.15), 0.0, 1.0)
        desaturation = max(desaturation, (1.0 - saturation) * strength)
        darkness = max(darkness, _clamp(_effect_number(effect, "background_darkness", 0.08), 0.0, 0.65) * strength)
    outside = (1.0 - protection)[:, :, None]
    original = frame.astype(np.float32)
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32)[:, :, None]
    result = original + (gray - original) * (outside * desaturation)
    result *= 1.0 - outside * darkness
    return np.clip(np.rint(result), 0, 255).astype(np.uint8)


# Anamorphic view (mirrors app/static/anamorphic.js; pinned by the same literals in
# both suites): a beat with `anamorphic: {angle_deg, factor}` shows the painting
# compressed along one axis about the beat's target, as seen from a grazing angle.
ANAMORPHIC = {"min_factor": .12, "max_factor": .9, "rise_share": .6, "min_rise_seconds": .6,
              "release_seconds": .5, "release_share": .2, "min_beat_seconds": 1.5, "max_zoom": 4.0, "wall_rgb": (20, 22, 24)}


def normalize_anamorphic(value: Any) -> dict[str, float] | None:
    if not isinstance(value, dict):
        return None
    try:
        factor, angle = float(value.get("factor")), float(value.get("angle_deg"))
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(factor) and math.isfinite(angle)) or not ANAMORPHIC["min_factor"] <= factor <= ANAMORPHIC["max_factor"]:
        return None
    folded = ((angle + 90) % 180 + 180) % 180 - 90
    result: dict[str, float] = {"angle_deg": round(folded, 2) + 0.0, "factor": round(factor, 3)}
    if value.get("zoom") is not None:
        try:
            zoom = float(value.get("zoom"))
        except (TypeError, ValueError):
            return None
        if not math.isfinite(zoom) or not 1 <= zoom <= ANAMORPHIC["max_zoom"]:
            return None
        result["zoom"] = round(zoom, 3)
    return result


def anamorphic_turn(beat: dict[str, Any], time: float) -> float | None:
    setting = normalize_anamorphic(beat.get("anamorphic")) if isinstance(beat, dict) else None
    try:
        start, end = float(beat.get("start_seconds")), float(beat.get("end_seconds"))
    except (TypeError, ValueError, AttributeError):
        return None
    if setting is None or end - start < ANAMORPHIC["min_beat_seconds"] or not start <= time < end:
        return None
    duration = end - start
    release = min(ANAMORPHIC["release_seconds"], duration * ANAMORPHIC["release_share"])
    rise = min(duration - release, max(ANAMORPHIC["min_rise_seconds"], duration * ANAMORPHIC["rise_share"]))
    return _minimum_jerk((time - start) / rise) * (1 - _minimum_jerk((time - (end - release)) / release))


def anamorphic_scale(beat: dict[str, Any], time: float) -> float | None:
    turn = anamorphic_turn(beat, time)
    return None if turn is None else 1 + (normalize_anamorphic(beat.get("anamorphic"))["factor"] - 1) * turn


def anamorphic_camera(view: dict[str, Any], center: tuple[float, float], zoom: float) -> tuple[float, float, float]:
    """The camera while the painting turns (normalised centre, zoom); mirrors anamorphicCamera."""
    t, target = float(view["turn"]), float(view.get("zoom") or zoom)
    return (center[0] + (view["pivot"][0] - center[0]) * t, center[1] + (view["pivot"][1] - center[1]) * t,
            math.exp(math.log(zoom) + (math.log(target) - math.log(zoom)) * t))


def anamorphic_at(beats: list[Any], time: float) -> dict[str, Any] | None:
    for beat in beats or []:
        turn = anamorphic_turn(beat, time)
        if turn is None:
            continue
        setting = normalize_anamorphic(beat.get("anamorphic"))
        x = float(beat.get("x") or .5)
        y = float(beat.get("y") or .5)
        return {"pivot": (_clamp(x, 0, 1), _clamp(y, 0, 1)), "angle_deg": setting["angle_deg"],
                "scale": 1 + (setting["factor"] - 1) * turn, "turn": turn, "zoom": setting.get("zoom")}
    return None


def anamorphic_affine(matrix: np.ndarray, source_w: int, source_h: int, view: dict[str, Any]) -> np.ndarray:
    """Output-to-source affine of the turned painting: the camera maps output pixels
    into the compressed painting, which is then expanded back about the pivot."""
    theta = math.radians(float(view["angle_deg"]))
    c, s = math.cos(theta), math.sin(theta)
    rotation = np.array([[c, -s], [s, c]], dtype=np.float64)
    expand = rotation @ np.diag([1.0 / float(view["scale"]), 1.0]) @ rotation.T
    pivot = np.array([view["pivot"][0] * source_w, view["pivot"][1] * source_h], dtype=np.float64)
    linear = expand @ matrix[:, :2]
    offset = expand @ (matrix[:, 2] - pivot) + pivot
    return np.hstack([linear, offset[:, None]])


def _base_view(source_w: int, source_h: int, width: int, height: int) -> tuple[float, float]:
    """Source width and height that zoom 1 shows (the cover fit of the output)."""
    target_aspect = width / height
    if source_w / source_h >= target_aspect:
        return float(source_h) * target_aspect, float(source_h)
    return float(source_w), float(source_w) / target_aspect


def prepared_camera_plan(plan: dict[str, Any], source_w: int, source_h: int, width: int, height: int) -> tuple[dict[str, Any], bool]:
    """The plan with the minimum zoom whole-painting shots need, whether any exist,
    and the frame geometry the path uses to move only between framings it can show."""
    whole_requested = any(isinstance(beat, dict) and beat.get("framing") == "whole" for beat in plan.get("beats") or [])
    plan = {**plan, "camera_frame": [int(source_w), int(source_h), int(width), int(height)]}
    if whole_requested:
        plan["minimum_zoom"] = contain_zoom(source_w, source_h, width, height)
    return plan, whole_requested


def camera_affine_function(source_w: int, source_h: int, width: int, height: int, whole_requested: bool):
    """affine(x, y, zoom) -> (output-to-source affine, whole-painting frame?).

    The geometry of every camera frame; the drawer and the visual-layer planner share it.
    """
    base_w, base_h = _base_view(source_w, source_h, width, height)

    def affine(center_x: float, center_y: float, zoom: float) -> tuple[np.ndarray, bool]:
        visible_w, visible_h = base_w / zoom, base_h / zoom
        if zoom >= 1.0 - 1e-9 or not whole_requested:
            return _camera_affine(source_w, source_h, width, height, visible_w, visible_h, center_x, center_y), False
        return _whole_affine(source_w, source_h, width, height, visible_w, visible_h, center_x, center_y), True

    return affine


def camera_frame_drawer(image: np.ndarray, plan: dict[str, Any], width: int, height: int):
    """Return (draw, plan): draw(x, y, zoom) gives the camera frame, its affine and,
    for a whole-painting frame, the painting's coverage. The returned plan carries
    the minimum zoom whole-painting shots need, so the path and the frames agree.
    Video frames and cover frames both come from here, so a cover equals its video frame.
    """
    source_h, source_w = image.shape[:2]
    base_w, base_h = _base_view(source_w, source_h, width, height)
    plan, whole_requested = prepared_camera_plan(plan, source_w, source_h, width, height)
    affine = camera_affine_function(source_w, source_h, width, height, whole_requested)
    cache: dict[str, np.ndarray] = {}

    def draw(center_x: float, center_y: float, zoom: float, view: dict[str, Any] | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
        matrix, whole = affine(center_x, center_y, zoom)
        if view is not None and not whole:
            # The painting turned away from the viewer, on a plain dark wall. The camera
            # leaves its edge clamp and moves onto the pivot as the painting turns.
            half_w, half_h = (width - 1) * matrix[0, 0] / 2, (height - 1) * matrix[1, 1] / 2
            clamped = ((matrix[0, 2] + half_w) / source_w, (matrix[1, 2] + half_h) / source_h)
            x, y, z = anamorphic_camera(view, clamped, zoom)
            sx, sy = base_w / z / width, base_h / z / height
            camera = np.array([[sx, 0., x * source_w - (width - 1) * sx / 2], [0., sy, y * source_h - (height - 1) * sy / 2]], dtype=np.float64)
            turned = anamorphic_affine(camera, source_w, source_h, view)
            if "coverage" not in cache:
                cache["coverage"] = np.full((source_h, source_w), 255, dtype=np.uint8)
            painting = cv2.warpAffine(image, turned, (width, height), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
            coverage = cv2.warpAffine(cache["coverage"], turned, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                                      borderMode=cv2.BORDER_CONSTANT, borderValue=0).astype(np.float32) / 255.0
            wall = np.array(ANAMORPHIC["wall_rgb"][::-1], dtype=np.float32)
            alpha = coverage[:, :, None]
            frame = np.clip(np.rint(painting.astype(np.float32) * alpha + wall * (1.0 - alpha)), 0, 255).astype(np.uint8)
            return frame, turned, coverage
        if not whole:
            frame = cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
            return frame, matrix, None
        if "backdrop" not in cache:
            cache["backdrop"] = _whole_backdrop(image, width, height, base_w, base_h, str(plan.get("whole_backdrop") or "blurred"))
            cache["coverage"] = np.full((source_h, source_w), 255, dtype=np.uint8)
        painting = cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)
        coverage = cv2.warpAffine(cache["coverage"], matrix, (width, height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                                  borderMode=cv2.BORDER_CONSTANT, borderValue=0).astype(np.float32) / 255.0
        alpha = coverage[:, :, None]
        frame = np.clip(np.rint(painting.astype(np.float32) * alpha + cache["backdrop"].astype(np.float32) * (1.0 - alpha)), 0, 255).astype(np.uint8)
        return frame, matrix, coverage

    return draw, plan


def load_effect_masks(effects: list[dict[str, Any]], image: np.ndarray) -> dict[str, np.ndarray]:
    source_h, source_w = image.shape[:2]
    masks: dict[str, np.ndarray] = {}
    for effect in effects:
        mask_path = str(effect.get("mask_path") or "")
        if not mask_path:
            raise ValueError("A spotlight has no object mask. Build its mask or remove the spotlight before rendering.")
        if mask_path not in masks:
            loaded = cv2.imread(mask_path, cv2.IMREAD_GRAYSCALE)
            if loaded is None or not np.any(loaded) or np.all(loaded >= 254):
                raise ValueError("A spotlight mask is missing or empty. Rebuild the object mask before rendering.")
            if loaded.shape[:2] != image.shape[:2]:
                mask_aspect = loaded.shape[1] / loaded.shape[0]
                if abs(mask_aspect / (source_w / source_h) - 1.0) > 0.01:
                    raise ValueError("A spotlight mask belongs to a different image shape. Rebuild it before rendering.")
                loaded = cv2.resize(loaded, (source_w, source_h), interpolation=cv2.INTER_LINEAR)
            masks[mask_path] = loaded
    return masks


def render_camera(
    image_path: str,
    plan_path: str,
    output_path: str,
    ffmpeg_path: str = "ffmpeg",
) -> dict[str, Any]:
    plan = json.loads(Path(plan_path).read_text(encoding="utf-8"))
    width = int(plan.get("width", 1080))
    height = int(plan.get("height", 1920))
    fps = int(plan.get("fps", 60))
    if width < 16 or height < 16 or width % 2 or height % 2 or fps not in {24, 25, 30, 50, 60}:
        raise ValueError("Invalid render dimensions or frame rate.")
    duration = max(0.1, float(plan.get("duration", 1.0)))
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    source_h, source_w = image.shape[:2]
    draw, plan = camera_frame_drawer(image, plan, width, height)
    camera_path, report = build_camera_path(plan)

    outro = dict(plan.get("outro") or {})
    outro_mode, outro_duration = _ending_configuration(outro)
    outro_enabled = outro_mode != "none"
    effects = list(plan.get("visual_effects") or [])
    effect_masks = load_effect_masks(effects, image)
    # Imported here: the layer planner itself builds on this module's camera path.
    from .visual_layers import VisualLayerPainter
    painter = VisualLayerPainter(image, plan, width, height)
    layers_seconds = 0.0
    from .parallax import ParallaxWarp
    parallax = ParallaxWarp(plan, width, height, source_w, source_h)
    if parallax:
        whole = any(isinstance(beat, dict) and beat.get("framing") == "whole" for beat in plan.get("beats") or [])
        parallax.qualify(camera_path, int(plan.get("fps", fps)), camera_affine_function(source_w, source_h, width, height, whole))
    command = [
        ffmpeg_path, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
        "-r", str(fps), "-i", "pipe:0", "-an", "-c:v", "libx264",
        "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
        "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-movflags", "+faststart", str(output_path),
    ]
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=creationflags)
    # Drain encoder errors while feeding frames, so a full stderr pipe cannot deadlock.
    errors: list[bytes] = []
    def drain_errors() -> None:
        if process.stderr:
            for line in iter(process.stderr.readline, b""):
                errors.append(line)
                if len(errors) > 100:
                    del errors[0]
    error_reader = threading.Thread(target=drain_errors, daemon=True)
    error_reader.start()
    exposed_frames = 0
    whole_frames = 0
    anamorphic_frames = 0
    plan_beats = [beat for beat in plan.get("beats") or [] if isinstance(beat, dict)]
    turning = any(normalize_anamorphic(beat.get("anamorphic")) for beat in plan_beats)
    from .channel_view import ChannelView
    channel_view = ChannelView(plan_beats, width, height)
    last_progress = 0.0
    total_frames = len(camera_path) + round(outro_duration * fps)
    def progress(frame: int, phase: str) -> None:
        nonlocal last_progress
        now = time.monotonic()
        if now - last_progress >= 0.5 or frame == total_frames:
            print("STUDIO_PROGRESS " + json.dumps({"phase": phase, "progress": round(frame / max(1, total_frames) * 100, 1)}), file=sys.stderr, flush=True)
            last_progress = now
    try:
        assert process.stdin is not None
        last_frame: np.ndarray | None = None
        for frame_index, (center_x, center_y, zoom) in enumerate(camera_path):
            now = frame_index / fps
            view = anamorphic_at(plan_beats, now) if turning else None
            frame, matrix, coverage = draw(float(center_x), float(center_y), float(zoom), view)
            if view is not None and coverage is not None:
                # The turned painting shows the wall by design; layers, parallax and
                # spotlights are planned on the facing painting, so none is drawn here.
                anamorphic_frames += 1
                process.stdin.write(frame.tobytes())
                last_frame = frame
                progress(frame_index + 1, "Rendering camera")
                continue
            if coverage is None:
                sx, sy = matrix[0, 0], matrix[1, 1]
                left, top = matrix[0, 2], matrix[1, 2]
                right = left + (width - 1) * sx
                bottom = top + (height - 1) * sy
                if left < -0.5 or top < -0.5 or right > source_w - 0.5 or bottom > source_h - 0.5:
                    exposed_frames += 1
            else:
                # A whole-painting frame shows the backdrop by design.
                whole_frames += 1
            if effects:
                frame = _apply_spotlights(frame, matrix, effects, effect_masks, now, coverage)
            if parallax:
                frame = parallax.apply(frame, matrix, now)
            if channel_view:
                frame = channel_view.apply(frame, now)
            if painter:
                layers_started = time.monotonic()
                frame = painter.apply(frame, matrix, now)
                layers_seconds += time.monotonic() - layers_started
            process.stdin.write(frame.tobytes())
            last_frame = frame
            progress(frame_index + 1, "Rendering camera")
        if outro_enabled and last_frame is not None:
            card = _outro_card(width, height, str(outro.get("title") or "Untitled"), str(outro.get("artist") or ""), str(outro.get("channel") or "ART MINDS")) if outro_mode == "art_minds" else None
            black = np.zeros_like(last_frame)
            outro_frames = max(1, round(outro_duration * fps))
            for outro_index in range(outro_frames):
                t = outro_index / max(1, outro_frames - 1)
                if outro_mode == "loop":
                    ease = _minimum_jerk(t)
                    origin, destination = camera_path[-1], camera_path[0]
                    center_x = _lerp(float(origin[0]), float(destination[0]), ease)
                    center_y = _lerp(float(origin[1]), float(destination[1]), ease)
                    zoom = math.exp(_lerp(math.log(float(origin[2])), math.log(float(destination[2])), ease))
                    outro_frame, _, _ = draw(center_x, center_y, zoom)
                    if t < .20:
                        blend = _minimum_jerk(t / .20)
                        outro_frame = cv2.addWeighted(last_frame, 1.0 - blend, outro_frame, blend, 0)
                elif outro_mode == "signature":
                    outro_frame = _signature_frame(last_frame, str(outro.get("channel") or "ART MINDS"), _minimum_jerk(min(1, t / .25)))
                elif t < 0.22:
                    fade = _minimum_jerk(t / 0.22)
                    outro_frame = cv2.addWeighted(last_frame, 1.0 - fade, black, fade, 0)
                elif t < 0.40:
                    fade = _minimum_jerk((t - 0.22) / 0.18)
                    outro_frame = cv2.addWeighted(black, 1.0 - fade, card, fade, 0)
                elif t < 0.88:
                    outro_frame = card
                else:
                    fade = _minimum_jerk((t - 0.88) / 0.12)
                    outro_frame = cv2.addWeighted(card, 1.0 - fade, black, fade, 0)
                process.stdin.write(outro_frame.tobytes())
                progress(len(camera_path) + outro_index + 1, "Rendering ending")
        process.stdin.close()
        return_code = process.wait()
        error_reader.join(timeout=5)
        stderr = b"".join(errors).decode("utf-8", errors="replace")
        if return_code != 0:
            raise RuntimeError(f"FFmpeg camera encoding failed: {stderr[-2000:]}")
    except Exception:
        process.kill()
        process.wait()
        Path(output_path).unlink(missing_ok=True)
        raise
    finally:
        error_reader.join(timeout=5)
        for pipe in (process.stdin, process.stderr):
            if pipe is not None and not pipe.closed:
                try:
                    pipe.close()
                except OSError:
                    pass

    capture = cv2.VideoCapture(str(output_path))
    decoded_samples = 0
    encoded_frames = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
    encoded_fps = float(capture.get(cv2.CAP_PROP_FPS))
    try:
        for index in sorted({0, max(0, total_frames // 2), max(0, total_frames - 1)}):
            capture.set(cv2.CAP_PROP_POS_FRAMES, index)
            ok, sample = capture.read()
            if ok and sample.shape[:2] == (height, width):
                decoded_samples += 1
    finally:
        capture.release()
    expected_samples = len({0, max(0, total_frames // 2), max(0, total_frames - 1)})
    report.update({
        "border_exposure_frames": exposed_frames,
        "whole_painting_frames": whole_frames,
        "decoded_sample_frames": decoded_samples,
        "encoded_frames": encoded_frames,
        "encoded_fps": encoded_fps,
        "qa_scope": "camera geometry and decoded first/middle/last frames; artistic quality requires review",
        "output": str(output_path),
        "width": width,
        "height": height,
        "source_width": source_w,
        "source_height": source_h,
        "visual_effects": len(effects),
        "visual_effects_engine": "smooth-selective-color-v2",
        "parallax": parallax.report(),
        "anamorphic_frames": anamorphic_frames,
        "channel_view_frames": channel_view.frames,
        "visual_layers": {"engine": "visual-layers-v1", "indicators": len(painter.indicators), "splits": len(painter.splits),
                          "frames": painter.drawn_frames, "render_seconds": round(layers_seconds, 2)},
        "outro_seconds": outro_duration,
        "ending_mode": outro_mode,
        "ending_starts_after_narration_seconds": duration,
        "output_frames": len(camera_path) + round(outro_duration * int(plan.get("fps", 60))),
        "output_duration": float(plan.get("duration", 0)) + outro_duration,
    })
    report["failure_reasons"] = _camera_failure_reasons(report, expected_samples, total_frames, fps)
    report["quality_passed"] = not report["failure_reasons"]
    return report
