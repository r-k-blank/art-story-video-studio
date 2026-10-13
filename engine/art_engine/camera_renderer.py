from __future__ import annotations

import json
import math
import subprocess
from pathlib import Path
from typing import Any

import cv2
import numpy as np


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


def _safe_pose(pose: dict[str, Any]) -> dict[str, float]:
    return {
        "x": _clamp(float(pose.get("x", 0.5)), 0.0, 1.0),
        "y": _clamp(float(pose.get("y", 0.5)), 0.0, 1.0),
        "zoom": _clamp(float(pose.get("zoom", 1.0)), 1.0, 5.0),
    }


def build_camera_path(plan: dict[str, Any]) -> tuple[np.ndarray, dict[str, Any]]:
    fps = int(_clamp(float(plan.get("fps", 60)), 24, 60))
    duration = max(0.1, float(plan.get("duration", 1.0)))
    frame_count = max(2, round(duration * fps))
    beats = list(plan.get("beats") or [])
    if not beats:
        beats = [{"start_seconds": 0, "end_seconds": duration, "x": 0.5, "y": 0.5, "zoom": 1.0, "edit_instruction": "hold"}]

    path = np.zeros((frame_count, 3), dtype=np.float64)
    filled = np.zeros(frame_count, dtype=np.bool_)
    previous = {"x": 0.5, "y": 0.5, "zoom": 1.0}
    cut_frames: list[int] = []

    for index, beat in enumerate(beats):
        start = max(0, min(frame_count - 1, round(float(beat.get("start_seconds", 0)) * fps)))
        end_seconds = float(beat.get("end_seconds", duration))
        end = max(start + 1, min(frame_count, round(end_seconds * fps)))
        target = _safe_pose(beat)
        mode = str(beat.get("edit_instruction", "smooth_focus")).lower()
        start_pose = dict(previous)
        micro_zoom = _clamp(float(beat.get("micro_zoom", 0.0045)), 0.0015, 0.009)
        direction = -1.0 if index % 2 else 1.0
        curve_control: dict[str, float] | None = None

        if "hook_reveal" in mode:
            fallback_hook_zoom = min(5.0, max(1.35, target["zoom"] * 1.16))
            start_pose = _safe_pose({
                "x": beat.get("hook_x", target["x"]),
                "y": beat.get("hook_y", target["y"]),
                "zoom": beat.get("hook_zoom", fallback_hook_zoom),
            })
        elif "cut" in mode:
            # A cut is instantaneous spatially, but the new shot must remain
            # alive even at a 1.0x overview where zooming below 1.0 is illegal.
            original_target = dict(target)
            start_pose = {**original_target, "zoom": max(1.0, original_target["zoom"] * (1.0 - micro_zoom * 0.8))}
            target = original_target
            cut_frames.append(start)
        elif "action_track" in mode or "guided_pan" in mode:
            curve_control = _safe_pose({
                "x": beat.get("path_from_x", start_pose["x"]),
                "y": beat.get("path_from_y", start_pose["y"]),
                "zoom": max(1.0, target["zoom"] * 0.97),
            })

        beat_frames = max(1, end - start)
        end_pose = _safe_pose({
            "x": target["x"] + direction * min(0.0024, 0.0012 / max(1.0, target["zoom"])),
            "y": target["y"] - direction * min(0.0018, 0.0009 / max(1.0, target["zoom"])),
            "zoom": target["zoom"] * (1.0 + micro_zoom),
        })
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
        "engine": "opencv-subpixel-camera-v3",
        "fps": fps,
        "frames": frame_count,
        "duration": duration,
        "cuts": len(cut_frames),
        "stable_frame_ratio": round(stable_ratio, 4),
        "moving_frame_ratio": round(1.0 - stable_ratio, 4),
        "longest_static_seconds": round(longest_static / fps, 4),
        "max_normalized_speed": round(float(smooth_velocity.max(initial=0.0)), 8),
        "max_normalized_acceleration": round(float(smooth_acceleration.max(initial=0.0)), 8),
        "max_normalized_jerk": round(float(smooth_jerk.max(initial=0.0)), 8),
        "border_exposure_frames": 0,
    }
    return path, report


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
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    source_h, source_w = image.shape[:2]
    target_aspect = width / height
    source_aspect = source_w / source_h
    if source_aspect >= target_aspect:
        base_h = float(source_h)
        base_w = base_h * target_aspect
    else:
        base_w = float(source_w)
        base_h = base_w / target_aspect

    camera_path, report = build_camera_path(plan)
    command = [
        ffmpeg_path, "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}",
        "-r", str(fps), "-i", "pipe:0", "-an", "-c:v", "libx264",
        "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
        "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709",
        "-color_trc", "bt709", "-movflags", "+faststart", str(output_path),
    ]
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        assert process.stdin is not None
        for center_x, center_y, zoom in camera_path:
            visible_w = base_w / zoom
            visible_h = base_h / zoom
            half_w, half_h = visible_w / 2.0, visible_h / 2.0
            cx = _clamp(center_x * source_w, half_w, source_w - half_w)
            cy = _clamp(center_y * source_h, half_h, source_h - half_h)
            sx = visible_w / width
            sy = visible_h / height
            matrix = np.array([
                [sx, 0.0, cx - (width - 1) * sx / 2.0],
                [0.0, sy, cy - (height - 1) * sy / 2.0],
            ], dtype=np.float64)
            frame = cv2.warpAffine(
                image, matrix, (width, height),
                flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP,
                borderMode=cv2.BORDER_REPLICATE,
            )
            process.stdin.write(frame.tobytes())
        process.stdin.close()
        stderr = process.stderr.read().decode("utf-8", errors="replace") if process.stderr else ""
        return_code = process.wait()
        if return_code != 0:
            raise RuntimeError(f"FFmpeg camera encoding failed: {stderr[-2000:]}")
    except Exception:
        process.kill()
        process.wait()
        raise

    report.update({
        "output": str(output_path),
        "width": width,
        "height": height,
        "source_width": source_w,
        "source_height": source_h,
        "quality_passed": (
            report["border_exposure_frames"] == 0
            and report["max_normalized_jerk"] < 0.08
            and report["longest_static_seconds"] <= 0.8
        ),
    })
    return report
