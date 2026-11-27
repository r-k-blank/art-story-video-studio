"""Experimental 2.5D parallax (SH2-04): near and far parts of the painting drift
slightly apart on wide, quiet shots, from a depth map.

It modifies the painting's geometry slightly, so it is opt-in. The camera path
is unchanged; frames are only remapped horizontally by at most 1.5% of the
width. A beat whose depth edges would tear the image falls back to its normal
drift, and without a depth map nothing is remapped.
"""
from __future__ import annotations

import math
import time
from typing import Any

import cv2
import numpy as np

AMPLITUDE = .012          # share of the output width at the nearest/farthest point
MAX_SHIFT = .015          # hard limit from the plan
TEAR_THRESHOLD = .35      # local stretch between neighbouring pixels at the peak


def _envelope(progress: float) -> float:
    """0 at both ends of the beat (no jump into or out of the parallax), 1 in the middle."""
    return math.sin(math.pi * max(0.0, min(1.0, progress))) ** 2


class ParallaxWarp:
    def __init__(self, plan: dict[str, Any], width: int, height: int, source_w: int, source_h: int):
        config = plan.get("parallax") or {}
        self.width, self.height = width, height
        self.amplitude = min(MAX_SHIFT, max(0.0, float(config.get("amplitude", AMPLITUDE))))
        beats = plan.get("beats") or []
        self.candidates = [(int(index), float(beats[int(index)]["start_seconds"]), float(beats[int(index)]["end_seconds"]))
                           for index in config.get("beats") or []
                           if isinstance(index, int) and 0 <= index < len(beats) and beats[index].get("framing") != "whole"]
        self.depth: np.ndarray | None = None
        self.applied: list[tuple[int, float, float]] = []
        self.fallback: list[dict[str, Any]] = []
        self.frames = 0
        self.seconds = 0.0
        path = config.get("depth_path")
        if path and self.candidates and self.amplitude > 0:
            loaded = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
            if loaded is None or loaded.ndim != 2:
                raise ValueError("The parallax depth map is missing or invalid. Estimate it again or turn parallax off.")
            depth = loaded.astype(np.float32) / (65535.0 if loaded.dtype == np.uint16 else 255.0)
            if depth.shape != (source_h, source_w):
                depth = cv2.resize(depth, (source_w, source_h), interpolation=cv2.INTER_LINEAR)
            # Soft depth edges stretch the painting instead of tearing it.
            self.depth = cv2.GaussianBlur(depth, (0, 0), sigmaX=max(1.0, .006 * max(source_w, source_h)))
        self.columns = np.tile(np.arange(width, dtype=np.float32), (height, 1))
        self.rows = np.tile(np.arange(height, dtype=np.float32)[:, None], (1, width))

    def __bool__(self) -> bool:
        return self.depth is not None

    def _frame_depth(self, matrix: np.ndarray) -> np.ndarray:
        assert self.depth is not None
        return cv2.warpAffine(self.depth, matrix, (self.width, self.height), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)

    def qualify(self, camera_path: np.ndarray, fps: int, affine) -> None:
        """Keep only the beats whose strongest stretch stays below the tear threshold."""
        if self.depth is None:
            return
        for index, start, end in self.candidates:
            middle = min(len(camera_path) - 1, int((start + end) / 2 * fps))
            x, y, zoom = camera_path[middle]
            depth = self._frame_depth(affine(float(x), float(y), float(zoom))[0])
            gradient = np.abs(np.diff(depth, axis=1))
            stretch = float(np.percentile(gradient, 99.5)) * 2 * self.amplitude * self.width
            if stretch > TEAR_THRESHOLD:
                self.fallback.append({"beat": index, "stretch": round(stretch, 3), "reason": "depth edges would tear the painting; the normal drift is kept"})
            else:
                self.applied.append((index, start, end))

    def apply(self, frame: np.ndarray, matrix: np.ndarray, now: float) -> np.ndarray:
        active = next(((start, end) for _, start, end in self.applied if start <= now < end), None)
        if active is None or self.depth is None:
            return frame
        envelope = _envelope((now - active[0]) / max(1e-6, active[1] - active[0]))
        if envelope <= 1e-4:
            return frame
        started = time.monotonic()
        depth = self._frame_depth(matrix)
        shift = (depth - .5) * (2 * self.amplitude * self.width * envelope)
        warped = cv2.remap(frame, self.columns + shift, self.rows, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        self.frames += 1
        self.seconds += time.monotonic() - started
        return warped

    def report(self) -> dict[str, Any]:
        return {"enabled": self.depth is not None, "beats_applied": [index for index, _, _ in self.applied], "beats_fallback": self.fallback,
                "frames": self.frames, "max_shift_share": self.amplitude, "extra_render_seconds": round(self.seconds, 2),
                "note": "Experimental: slightly modifies the painting's geometry on wide, quiet shots."}
