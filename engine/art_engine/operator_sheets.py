"""Review sheets for the person or agent operating Studio.

An operator cannot always watch a clip or open the editor, so each sheet turns
one production state into a single image (plus numbers) that can be checked:
the analysed regions with their ids, and later the frames of a render.
"""
from __future__ import annotations

import unicodedata
from pathlib import Path
from typing import Any

import cv2
import numpy as np

SHEET_MAX_SIDE = 1600
LEGEND_ROW = 26
COLOURS = [(64, 196, 255), (80, 220, 120), (255, 170, 60), (220, 90, 250), (90, 120, 255),
           (60, 230, 230), (250, 110, 150), (200, 200, 60)]


def ascii_text(text: Any, limit: int = 90) -> str:
    """OpenCV's Hershey fonts draw ASCII only: fold accents instead of drawing '?'."""
    folded = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode("ascii")
    return folded if len(folded) <= limit else folded[: limit - 1] + "~"


def _read_image(path: str) -> np.ndarray:
    data = np.fromfile(path, dtype=np.uint8)  # works with non-ASCII Windows paths
    image = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Cannot read image: {path}")
    return image


def _write_image(path: str, image: np.ndarray) -> None:
    extension = Path(path).suffix.lower() or ".jpg"
    ok, encoded = cv2.imencode(extension, image, [cv2.IMWRITE_JPEG_QUALITY, 88] if extension in (".jpg", ".jpeg") else [])
    if not ok:
        raise ValueError(f"Cannot encode {path}")
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    encoded.tofile(path)


def region_sheet(image_path: str, regions: list[dict[str, Any]], output_path: str) -> dict[str, Any]:
    """Draws every region box with its number over the painting, and a legend below.

    Regions are normalised boxes (x, y, width, height in 0..1) with an id and label,
    as stored in project.analysis.result.regions.
    """
    if not isinstance(regions, list):
        raise ValueError("regions must be a list")
    image = _read_image(image_path)
    height, width = image.shape[:2]
    scale = min(1.0, SHEET_MAX_SIDE / max(width, height))
    canvas = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
    canvas = cv2.addWeighted(canvas, 0.82, np.zeros_like(canvas), 0.18, 0)  # dim so boxes read on bright paintings
    ch, cw = canvas.shape[:2]
    drawn = []
    for index, region in enumerate(regions, start=1):
        try:
            x, y, w, h = (float(region[key]) for key in ("x", "y", "width", "height"))
        except (KeyError, TypeError, ValueError):
            continue
        colour = COLOURS[(index - 1) % len(COLOURS)]
        left, top = round(x * cw), round(y * ch)
        right, bottom = round((x + w) * cw), round((y + h) * ch)
        cv2.rectangle(canvas, (left, top), (right, bottom), colour, 2, cv2.LINE_AA)
        tag = str(index)
        (tw, th), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.7, 2)
        tx, ty = min(max(left + 3, 0), cw - tw - 6), min(max(top + th + 5, th + 4), ch - 4)
        cv2.rectangle(canvas, (tx - 3, ty - th - 4), (tx + tw + 3, ty + 4), colour, -1)
        cv2.putText(canvas, tag, (tx, ty), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 0), 2, cv2.LINE_AA)
        zoom = region.get("recommended_zoom_vertical")
        drawn.append({"number": index, "id": str(region.get("id", "")), "label": str(region.get("label", "")),
                      "zoom_vertical": zoom if isinstance(zoom, (int, float)) else None, "colour": colour})
    legend = np.full((LEGEND_ROW * max(1, len(drawn)) + 12, cw, 3), 24, dtype=np.uint8)
    for row, item in enumerate(drawn):
        y = 22 + row * LEGEND_ROW
        zoom = f"  z{item['zoom_vertical']:.2f}" if item["zoom_vertical"] is not None else ""
        text = ascii_text(f"{item['number']:>2}  {item['id']}  {item['label']}{zoom}", 140)
        cv2.rectangle(legend, (8, y - 14), (24, y + 2), item["colour"], -1)
        cv2.putText(legend, text, (32, y), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (235, 235, 235), 1, cv2.LINE_AA)
    sheet = np.vstack([canvas, legend])
    _write_image(output_path, sheet)
    return {"output": str(output_path), "width": int(sheet.shape[1]), "height": int(sheet.shape[0]),
            "regions": [{key: item[key] for key in ("number", "id", "label", "zoom_vertical")} for item in drawn]}


# --- Render proof -----------------------------------------------------------
# Motion is measured on a central band (captions sit lower, the headline higher),
# blurred and reduced, as the mean absolute difference to the frame one second
# earlier. Calibrated on delivered videos (2026-12-17): a slow push stays under
# about 8, a camera travel, a cut or the Arcimboldo flip reach 30-60, a held
# frame reads 0-2. The thresholds below are operator heuristics, not platform rules.
PROOF_SAMPLE_FPS = 10
PROOF_BAND = (0.22, 0.60)
STRONG_CHANGE = 25.0
STILL_CHANGE = 2.0
FIRST_CHANGE_TARGET_SECONDS = 4.0
LONGEST_STILL_WARNING_SECONDS = 3.0
SHORT_DURATION_WARNING_SECONDS = 45.0
OPENING_SECONDS, OPENING_STEP = 6.0, 0.5


def _motion_image(frame: np.ndarray) -> np.ndarray:
    height, width = frame.shape[:2]
    band = frame[int(height * PROOF_BAND[0]):int(height * PROOF_BAND[1])]
    small = cv2.resize(band, (96, max(1, round(96 * band.shape[0] / width))), interpolation=cv2.INTER_AREA)
    return cv2.GaussianBlur(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY), (3, 3), 0).astype(np.float32)


def motion_series(samples: list[tuple[float, np.ndarray]]) -> list[tuple[float, float | None]]:
    """(time, change against the sample one second earlier); None during the first second."""
    lag = PROOF_SAMPLE_FPS
    return [(time, float(np.abs(image - samples[index - lag][1]).mean()) if index >= lag else None)
            for index, (time, image) in enumerate(samples)]


def motion_summary(series: list[tuple[float, float | None]], duration: float) -> dict[str, Any]:
    events, stills = [], []
    for time, change in series:
        if change is None:
            continue
        if change >= STRONG_CHANGE and (not events or time - events[-1]["end_seconds"] > 0.15):
            events.append({"start_seconds": round(time, 2), "end_seconds": round(time, 2), "peak": round(change, 1)})
        elif change >= STRONG_CHANGE:
            events[-1]["end_seconds"] = round(time, 2)
            events[-1]["peak"] = max(events[-1]["peak"], round(change, 1))
        if change < STILL_CHANGE:
            if stills and time - stills[-1]["end_seconds"] <= 0.15:
                stills[-1]["end_seconds"] = round(time, 2)
            else:
                # The window looks back one second: the frame was already still then.
                stills.append({"start_seconds": round(max(0.0, time - 1.0), 2), "end_seconds": round(time, 2)})
    for still in stills:
        still["seconds"] = round(still["end_seconds"] - still["start_seconds"], 2)
    stills = [still for still in stills if still["seconds"] >= 1.5]
    first = events[0]["start_seconds"] if events else None
    longest = max(stills, key=lambda still: still["seconds"]) if stills else None
    return {"first_strong_change_by_seconds": first, "strong_changes": events, "still_stretches": stills,
            "longest_still_seconds": longest["seconds"] if longest else 0.0, "duration_seconds": round(duration, 2)}


def proof_warnings(summary: dict[str, Any], vertical: bool) -> list[str]:
    warnings = []
    first = summary["first_strong_change_by_seconds"]
    if first is None:
        warnings.append("No strong visual change (cut, travel, flip) anywhere in the video.")
    elif first > FIRST_CHANGE_TARGET_SECONDS:
        warnings.append(f"The first strong visual change comes by {first:.1f} s; aim for {FIRST_CHANGE_TARGET_SECONDS:.0f} s or earlier.")
    if summary["longest_still_seconds"] > LONGEST_STILL_WARNING_SECONDS:
        still = max(summary["still_stretches"], key=lambda item: item["seconds"])
        warnings.append(f"The picture holds still for {still['seconds']:.1f} s ({still['start_seconds']:.1f}-{still['end_seconds']:.1f} s).")
    if vertical and summary["duration_seconds"] > SHORT_DURATION_WARNING_SECONDS:
        warnings.append(f"The Short lasts {summary['duration_seconds']:.1f} s; the clips that kept viewers best ran about 40 s.")
    return warnings


def _wrap(text: str, width: int, lines: int) -> list[str]:
    words, rows, row = ascii_text(text, 400).split(), [], ""
    for word in words:
        if len(row) + len(word) + 1 > width:
            rows.append(row)
            row = word
            if len(rows) == lines:
                break
        else:
            row = f"{row} {word}".strip()
    if len(rows) < lines and row:
        rows.append(row)
    if len(rows) == lines and len(" ".join(rows)) < len(" ".join(words)):
        rows[-1] = rows[-1][: max(0, width - 1)] + "~"
    return rows


def _tile(frame: np.ndarray, width: int, caption: list[str]) -> np.ndarray:
    height = round(width * frame.shape[0] / frame.shape[1])
    image = cv2.resize(frame, (width, height), interpolation=cv2.INTER_AREA)
    panel = np.full((18 * len(caption) + 8, width, 3), 28, dtype=np.uint8)
    for index, text in enumerate(caption):
        cv2.putText(panel, text, (5, 16 + 18 * index), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (230, 230, 230), 1, cv2.LINE_AA)
    return np.vstack([image, panel, np.full((6, width, 3), 12, dtype=np.uint8)])


def _grid(tiles: list[np.ndarray], columns: int, width: int) -> np.ndarray:
    rows = []
    for start in range(0, len(tiles), columns):
        row = tiles[start:start + columns]
        height = max(tile.shape[0] for tile in row)
        padded = [np.vstack([tile, np.full((height - tile.shape[0], tile.shape[1], 3), 12, dtype=np.uint8)]) for tile in row]
        line = np.hstack(padded)
        rows.append(np.hstack([line, np.full((height, width - line.shape[1], 3), 12, dtype=np.uint8)]) if line.shape[1] < width else line)
    return np.vstack(rows) if rows else np.zeros((0, width, 3), dtype=np.uint8)


def _motion_chart(series, beats, duration: float, width: int) -> np.ndarray:
    height, top = 120, 10
    chart = np.full((height, width, 3), 20, dtype=np.uint8)
    scale = lambda value: height - 14 - int(min(value, 60.0) / 60.0 * (height - top - 14))
    x_of = lambda time: int(8 + (width - 16) * min(max(time / max(duration, 0.01), 0.0), 1.0))
    for beat in beats:
        x = x_of(float(beat.get("start_seconds", 0)))
        cv2.line(chart, (x, top), (x, height - 14), (70, 70, 70), 1)
    for level, colour in ((STRONG_CHANGE, (60, 160, 255)), (STILL_CHANGE, (120, 120, 120))):
        cv2.line(chart, (8, scale(level)), (width - 8, scale(level)), colour, 1)
    points = [(x_of(time), scale(change)) for time, change in series if change is not None]
    for start, end in zip(points, points[1:]):
        cv2.line(chart, start, end, (120, 230, 120), 1, cv2.LINE_AA)
    for second in range(0, int(duration) + 1, 5):
        cv2.putText(chart, f"{second}s", (x_of(second) - 6, height - 2), cv2.FONT_HERSHEY_SIMPLEX, 0.35, (170, 170, 170), 1, cv2.LINE_AA)
    return chart


def proof_sheet(video_path: str, request: dict[str, Any], output_path: str) -> dict[str, Any]:
    """Opening frames, one frame per beat and a motion chart of a rendered video, plus its numbers."""
    beats = [beat for beat in (request.get("beats") or []) if isinstance(beat, dict)]
    capture = cv2.VideoCapture(video_path)
    if not capture.isOpened():
        raise ValueError(f"Cannot open video: {video_path}")
    fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
    frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    step = max(1, round(fps / PROOF_SAMPLE_FPS))
    opening = [round(index * OPENING_STEP, 2) for index in range(int(OPENING_SECONDS / OPENING_STEP))]
    midpoints = [(float(b.get("start_seconds", 0)) + float(b.get("end_seconds", 0))) / 2 for b in beats]
    targets = sorted({*opening, *(round(m, 2) for m in midpoints)})
    frames: dict[float, np.ndarray] = {}
    samples: list[tuple[float, np.ndarray]] = []
    index, target_at, size = 0, 0, None
    while capture.grab():
        time = index / fps
        need_target = target_at < len(targets) and time + 0.5 / fps >= targets[target_at]
        if index % step == 0 or need_target:
            ok, frame = capture.retrieve()
            if ok:
                size = frame.shape[1], frame.shape[0]
                if index % step == 0:
                    samples.append((time, _motion_image(frame)))
                while target_at < len(targets) and time + 0.5 / fps >= targets[target_at]:
                    frames[targets[target_at]] = frame.copy() if len(frames) < 64 else frame
                    target_at += 1
        index += 1
    capture.release()
    if not samples or size is None:
        raise ValueError("The video has no decodable frames.")
    duration = index / fps
    series = motion_series(samples)
    summary = motion_summary(series, duration)
    vertical = size[1] > size[0]
    warnings = proof_warnings(summary, vertical)
    tile_width, columns = (180, 6) if vertical else (300, 4)
    sheet_width = tile_width * columns
    header = np.full((60, sheet_width, 3), 34, dtype=np.uint8)
    first = summary["first_strong_change_by_seconds"]
    cv2.putText(header, ascii_text(f"{Path(video_path).name}  {size[0]}x{size[1]}  {duration:.2f} s  {fps:.0f} fps", 120), (8, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (240, 240, 240), 1, cv2.LINE_AA)
    cv2.putText(header, f"first strong change by {first:.1f} s" if first is not None else "no strong change", (8, 48), cv2.FONT_HERSHEY_SIMPLEX, 0.55,
                (90, 220, 120) if first is not None and first <= FIRST_CHANGE_TARGET_SECONDS else (60, 120, 255), 1, cv2.LINE_AA)
    cv2.putText(header, f"longest still {summary['longest_still_seconds']:.1f} s", (330, 48), cv2.FONT_HERSHEY_SIMPLEX, 0.55,
                (90, 220, 120) if summary["longest_still_seconds"] <= LONGEST_STILL_WARNING_SECONDS else (60, 120, 255), 1, cv2.LINE_AA)
    opening_tiles = [_tile(frames[t], tile_width, [f"{t:.1f} s"]) for t in opening if t in frames]
    beat_tiles = []
    for number, (beat, middle) in enumerate(zip(beats, midpoints), start=1):
        key = round(middle, 2)
        if key not in frames:
            continue
        label = f"#{number} {beat.get('narrative_role') or ''} {float(beat.get('start_seconds', 0)):.1f}-{float(beat.get('end_seconds', 0)):.1f}s"
        if beat.get("transition") == "hard_cut":
            label += " CUT"
        characters = max(12, tile_width // 9)  # Hershey simplex at scale 0.42 is about 8-9 px per character
        beat_tiles.append(_tile(frames[key], tile_width, [ascii_text(label, characters), *_wrap(beat.get("narration_excerpt") or beat.get("focus_label") or "", characters, 3)]))
    divider = lambda text: cv2.putText(np.full((26, sheet_width, 3), 34, dtype=np.uint8), text, (8, 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (200, 200, 200), 1, cv2.LINE_AA)
    parts = [header, divider("Opening, every 0.5 s"), _grid(opening_tiles, columns, sheet_width),
             divider("Motion vs 1 s earlier (blue: strong change, grey: still); beat starts as vertical lines"), _motion_chart(series, beats, duration, sheet_width)]
    if beat_tiles:
        parts += [divider("Middle of each beat"), _grid(beat_tiles, columns, sheet_width)]
    sheet = np.vstack(parts)
    _write_image(output_path, sheet)
    return {"output": str(output_path), "video": {"width": size[0], "height": size[1], "fps": round(fps, 3), "frames": index,
            "declared_frames": frame_count}, **summary, "warnings": warnings,
            "thresholds": {"strong_change": STRONG_CHANGE, "still_change": STILL_CHANGE, "first_change_target_seconds": FIRST_CHANGE_TARGET_SECONDS,
                           "longest_still_warning_seconds": LONGEST_STILL_WARNING_SECONDS, "band": list(PROOF_BAND), "sample_fps": PROOF_SAMPLE_FPS},
            "beats": [{"number": n, "start_seconds": b.get("start_seconds"), "end_seconds": b.get("end_seconds"), "role": b.get("narrative_role"),
                       "region": b.get("focus_label"), "transition": b.get("transition")} for n, b in enumerate(beats, start=1)]}
