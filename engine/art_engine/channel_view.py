"""Red-channel view: a camera beat shown through the red channel of the photograph.

Dark marks on red paint (pencil, ink) almost vanish in colour but stand out in the
photograph's own red channel. A beat with `channel_view: "red"` fades into that channel,
with its tones stretched, and back before it ends. No pixel is invented, and a note on
screen says what the viewer is looking at: this is not an infrared photograph.
"""
from __future__ import annotations

from typing import Any

import numpy as np

from .camera_renderer import _font, _minimum_jerk

CHANNEL_VIEWS = {"red": 2}  # index in a BGR frame
MIN_SECONDS, FADE_IN_SECONDS, FADE_OUT_SECONDS = 1.5, .5, .3
NOTE_TEXT, NOTE_TOP, NOTE_FONT_RATIO = "Same photo, red channel only", .13, .03
LOW_PERCENTILE, HIGH_PERCENTILE, MIN_RANGE = 1.0, 99.0, 24.0


def channel_windows(beats: list[Any]) -> list[dict[str, Any]]:
    """The time windows shown through one channel; touching beats share a window."""
    windows: list[dict[str, Any]] = []
    for beat in beats or []:
        if not isinstance(beat, dict) or beat.get("channel_view") not in CHANNEL_VIEWS:
            continue
        if beat.get("framing") == "whole" or beat.get("anamorphic"):
            continue
        start, end = float(beat.get("start_seconds") or 0), float(beat.get("end_seconds") or 0)
        if windows and windows[-1]["view"] == beat["channel_view"] and abs(windows[-1]["end"] - start) < .05:
            windows[-1]["end"] = end
        else:
            windows.append({"view": beat["channel_view"], "start": start, "end": end})
    return [window for window in windows if window["end"] - window["start"] >= MIN_SECONDS]


def channel_strength(window: dict[str, Any], now: float) -> float:
    """0 in natural colour, 1 fully in the channel."""
    if not window["start"] <= now < window["end"]:
        return 0.0
    return _minimum_jerk(min(1.0, (now - window["start"]) / FADE_IN_SECONDS)) * _minimum_jerk(min(1.0, (window["end"] - now) / FADE_OUT_SECONDS))


class ChannelView:
    """Applies the channel windows of a plan to finished camera frames."""

    def __init__(self, beats: list[Any], width: int, height: int):
        self.windows = channel_windows(beats)
        self.width, self.height = width, height
        self.frames = 0
        self._note: tuple[np.ndarray, np.ndarray] | None = None

    def __bool__(self) -> bool:
        return bool(self.windows)

    def apply(self, frame: np.ndarray, now: float) -> np.ndarray:
        for window in self.windows:
            strength = channel_strength(window, now)
            if strength <= 0:
                continue
            channel = frame[:, :, CHANNEL_VIEWS[window["view"]]].astype(np.float32)
            if "range" not in window:
                # Measured once, on the window's first visible frame, so the tones never flicker.
                low, high = np.percentile(channel, [LOW_PERCENTILE, HIGH_PERCENTILE])
                middle, half = (low + high) / 2, max(MIN_RANGE, high - low) / 2
                window["range"] = (float(middle - half), float(middle + half))
            low, high = window["range"]
            grey = np.clip((channel - low) / (high - low) * 255.0, 0, 255)[:, :, None]
            shown = frame.astype(np.float32) * (1 - strength) + grey * strength
            self._draw_note(shown, strength)
            self.frames += 1
            return np.clip(np.rint(shown), 0, 255).astype(np.uint8)
        return frame

    def _draw_note(self, frame: np.ndarray, strength: float) -> None:
        if self._note is None:
            from PIL import Image, ImageDraw
            size = max(10, round(self.width * NOTE_FONT_RATIO))
            font = _font(size, bold=True)
            w, h = min(self.width, round(font.getbbox(NOTE_TEXT)[2] + size * 1.2)), round(size * 1.8)
            sprite = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            draw = ImageDraw.Draw(sprite)
            draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=round(h * .28), fill=(12, 12, 14, 178))
            draw.text((w / 2, h / 2), NOTE_TEXT, font=font, fill=(255, 255, 255, 255), anchor="mm")
            pixels = np.array(sprite, dtype=np.float32)
            self._note = (pixels[:, :, 2::-1], pixels[:, :, 3:4] / 255.0)
        colour, alpha = self._note
        h, w = colour.shape[:2]
        x, y = (self.width - w) // 2, round(self.height * NOTE_TOP)
        part = frame[y:y + h, x:x + w]
        cover = alpha[:part.shape[0]] * strength
        frame[y:y + h, x:x + w] = colour[:part.shape[0]] * cover + part * (1 - cover)
