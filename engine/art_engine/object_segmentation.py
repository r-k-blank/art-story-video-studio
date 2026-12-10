from __future__ import annotations

from pathlib import Path
from typing import Any
import math

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    value = float(value)
    if not math.isfinite(value):
        raise ValueError("Object selection coordinates must be finite numbers.")
    return max(low, min(high, value))


def segment_object(
    image_path: str,
    output_path: str,
    box: dict[str, Any],
    positive_points: list[dict[str, Any]] | None = None,
    negative_points: list[dict[str, Any]] | None = None,
    strict_foreground: bool = False,
) -> dict[str, Any]:
    """Create a clean full-resolution object mask from a semantic box and edit points.

    GrabCut is deliberately used as the always-available offline baseline. The
    persisted full-resolution mask is model-agnostic, so a SAM adapter can replace
    this predictor later without changing projects, preview, or rendering.
    """
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    source_height, source_width = image.shape[:2]
    if min(source_width, source_height) < 8:
        raise ValueError("The image is too small to isolate an object.")
    # Segment at a bounded resolution, then retain a full-resolution, antialiased
    # mask. Large scans should not freeze the editor or need gigabytes of RAM.
    analysis_scale = min(1.0, 1400.0 / max(source_width, source_height))
    if analysis_scale < 1.0:
        image = cv2.resize(image, (max(8, round(source_width * analysis_scale)), max(8, round(source_height * analysis_scale))), interpolation=cv2.INTER_AREA)
    height, width = image.shape[:2]

    x = int(_clamp(box.get("x", 0.2)) * width)
    y = int(_clamp(box.get("y", 0.2)) * height)
    w = max(3, int(_clamp(box.get("width", 0.6), 0.01, 1.0) * width))
    h = max(3, int(_clamp(box.get("height", 0.6), 0.01, 1.0) * height))
    x = min(max(0, x), width - 2)
    y = min(max(0, y), height - 2)
    w = min(w, width - x)
    h = min(h, height - y)

    positives = list(positive_points or [])
    negatives = list(negative_points or [])
    if strict_foreground and not positives:
        raise ValueError("Automatic object isolation needs at least one foreground point inside the named object.")
    # Give GrabCut useful context while keeping the named object as probable FG.
    pad_x, pad_y = max(3, int(w * 0.12)), max(3, int(h * 0.12))
    outer_x, outer_y = max(0, x - pad_x), max(0, y - pad_y)
    outer_r, outer_b = min(width, x + w + pad_x), min(height, y + h + pad_y)
    for point in positives:
        px, py = round(_clamp(point.get("x", 0.5)) * (width - 1)), round(_clamp(point.get("y", 0.5)) * (height - 1))
        outer_x, outer_y = min(outer_x, max(0, px - pad_x)), min(outer_y, max(0, py - pad_y))
        outer_r, outer_b = max(outer_r, min(width, px + pad_x + 1)), max(outer_b, min(height, py + pad_y + 1))
    mask = np.full((height, width), cv2.GC_BGD, dtype=np.uint8)
    mask[outer_y:outer_b, outer_x:outer_r] = cv2.GC_PR_BGD
    inset_x, inset_y = max(1, int(w * 0.05)), max(1, int(h * 0.05))
    # For AI accents the tight box is a search region, not proof that every
    # color inside belongs to the object. Learn foreground only from explicit
    # points so a blue sculpture cannot become foreground merely because it
    # surrounds a yellow garland. Manual selection retains the familiar box
    # initialization and can still isolate subjects without any clicks.
    mask[y + inset_y:max(y + inset_y + 1, y + h - inset_y), x + inset_x:max(x + inset_x + 1, x + w - inset_x)] = (
        cv2.GC_PR_BGD if strict_foreground else cv2.GC_PR_FGD
    )

    # A centre click invented by the predictor is often background between an
    # object's limbs. Only explicit user clicks become certain foreground.
    radius = max(2, min(12, round(min(width, height) * 0.006)))
    for point in positives:
        px, py = round(_clamp(point.get("x", 0.5)) * (width - 1)), round(_clamp(point.get("y", 0.5)) * (height - 1))
        cv2.circle(mask, (px, py), radius, cv2.GC_FGD, -1)
    for point in negatives:
        px, py = round(_clamp(point.get("x", 0.5)) * (width - 1)), round(_clamp(point.get("y", 0.5)) * (height - 1))
        cv2.circle(mask, (px, py), radius, cv2.GC_BGD, -1)

    bg_model = np.zeros((1, 65), np.float64)
    fg_model = np.zeros((1, 65), np.float64)
    try:
        cv2.grabCut(image, mask, None, bg_model, fg_model, 7, cv2.GC_INIT_WITH_MASK)
    except cv2.error as exc:
        raise ValueError("Could not isolate this object. Tighten the box and add foreground/background points.") from exc
    binary = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)

    # Keep explicitly prompted components, or the largest candidate. Broad
    # opening/closing erased thin stems and filled deliberate background holes;
    # edge feathering belongs in the compositor, not in object geometry.
    count, labels, stats, _ = cv2.connectedComponentsWithStats(binary, 8)
    keep = np.zeros_like(binary)
    prompted_labels = set()
    for point in positives:
        px, py = round(_clamp(point.get("x", 0.5)) * (width - 1)), round(_clamp(point.get("y", 0.5)) * (height - 1))
        label = int(labels[py, px])
        if label > 0:
            prompted_labels.add(label)
    if prompted_labels:
        for label in prompted_labels:
            keep[labels == label] = 255
    elif count > 1:
        largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        keep[labels == largest] = 255
    if not np.any(keep):
        raise ValueError("No object boundary was found. Tighten the box and add a point inside the object.")

    selected_area = int(np.count_nonzero(keep))
    coverage = selected_area / float(width * height)
    inside_area = int(np.count_nonzero(keep[y:y + h, x:x + w]))
    box_fill = inside_area / max(1, w * h)
    leakage = (selected_area - inside_area) / max(1, selected_area)
    ys, xs = np.nonzero(keep)
    warnings: list[str] = []
    quality_passed = True
    if selected_area < 16 or selected_area / max(1, w * h) < 0.01:
        warnings.append("Only a tiny fragment was isolated. Add foreground points on the missing parts.")
        quality_passed = False
    if coverage > 0.85:
        warnings.append("The mask covers almost the whole painting. Tighten the selection and exclude the background.")
        quality_passed = False
    if box_fill > 0.90:
        warnings.append("The selection fills almost the entire box; review its contour before using the effect.")
    if coverage > 0.35:
        warnings.append("This broad mask keeps much of the painting in color. Check for nearby figures or background; a tighter detail often gives a clearer accent.")
    if leakage > 0.20:
        warnings.append("Much of the selection extends beyond the object box. Exclude nearby background or widen the intended box.")
    for point in positives:
        px, py = round(_clamp(point.get("x", 0.5)) * (width - 1)), round(_clamp(point.get("y", 0.5)) * (height - 1))
        if keep[py, px] == 0:
            warnings.append("A foreground point conflicts with an exclusion point. Move one of the points and rebuild.")
            quality_passed = False
            break

    # A manual selection can remain editable despite broad geometry. Automatic
    # editorial accents must be much more conservative: the caller also reviews
    # a proof image, since these measurements cannot identify the named object.
    auto_rejections: list[str] = []
    if not quality_passed:
        auto_rejections.append("The mask did not pass basic geometry or prompt consistency checks.")
    if leakage > 0.15:
        auto_rejections.append("Too much of the mask extends outside the requested object box.")
    if box_fill > 0.90:
        auto_rejections.append("The mask almost fills its box; a rectangular or background selection is possible.")
    if coverage > 0.30:
        auto_rejections.append("The mask covers too much of the painting for an automatic visual accent.")
    if selected_area < 64 or coverage < 0.00015 or box_fill < 0.03:
        auto_rejections.append("The isolated detail is too small or incomplete to use automatically.")
    component_areas = [int(stats[label, cv2.CC_STAT_AREA]) for label in prompted_labels] if prompted_labels else [selected_area]
    largest_component_ratio = max(component_areas) / max(1, selected_area)
    if len(component_areas) > 6 or (len(component_areas) > 2 and largest_component_ratio < 0.50):
        auto_rejections.append("The selection breaks into several small fragments.")
    for positive in positives:
        px = round(_clamp(positive.get("x", 0.5)) * (width - 1))
        py = round(_clamp(positive.get("y", 0.5)) * (height - 1))
        conflict = any(math.hypot(px - round(_clamp(negative.get("x", 0.5)) * (width - 1)),
                                  py - round(_clamp(negative.get("y", 0.5)) * (height - 1))) <= radius * 2
                       for negative in negatives)
        if conflict:
            auto_rejections.append("Foreground and background guidance overlap; a contour correction is needed.")
            break

    if analysis_scale < 1.0:
        keep = cv2.resize(keep, (source_width, source_height), interpolation=cv2.INTER_LINEAR)

    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(output_path), keep):
        raise RuntimeError(f"Could not write mask: {output_path}")
    return {
        "engine": "opencv-grabcut-guided-v3",
        "foreground_initialization": "explicit-points" if strict_foreground else "selection-box",
        "output": str(output_path),
        "width": source_width,
        "height": source_height,
        "analysis_width": width,
        "analysis_height": height,
        "coverage": round(coverage, 6),
        "selection_box_fill": round(box_fill, 4),
        "outside_selection_ratio": round(leakage, 4),
        "components": len(prompted_labels) if prompted_labels else 1,
        "bounding_box": {"x": round(float(xs.min()) / width, 6), "y": round(float(ys.min()) / height, 6),
                         "width": round(float(xs.max() - xs.min() + 1) / width, 6), "height": round(float(ys.max() - ys.min() + 1) / height, 6)},
        "warnings": warnings,
        "manual_review_recommended": True,
        "quality_scope": "mask coverage, prompt consistency and box leakage; inspect the object contour visually",
        "quality_passed": quality_passed,
        "auto_usable": not auto_rejections,
        "auto_rejection_reasons": auto_rejections,
        "largest_component_ratio": round(largest_component_ratio, 4),
    }


def _proof_font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in ([r"C:\Windows\Fonts\seguisb.ttf", "DejaVuSans-Bold.ttf"] if bold else
                      [r"C:\Windows\Fonts\segoeui.ttf", "DejaVuSans.ttf"]):
        try:
            return ImageFont.truetype(candidate, size=size)
        except OSError:
            pass
    return ImageFont.load_default()


def build_effect_review_sheet(image_path: str, output_path: str, effects: list[dict[str, Any]],
                              camera_plan: dict[str, Any] | None = None) -> dict[str, Any]:
    """Create an indexed visual proof for semantic review, using the real matte.

    A metric can approve a neat mask of the wrong object. Each row therefore
    retains artwork context, an original crop, an explicit matte overlay, and
    the actual effected camera frame. The overlay exposes wrong-object pixels
    even when a gentle final treatment hides their retained color.
    This is a review artifact; creating it never approves an effect by itself.
    """
    from .camera_renderer import _apply_spotlights, _camera_affine, build_camera_path

    if not isinstance(effects, list) or not 1 <= len(effects) <= 4:
        raise ValueError("Review requires between one and four spotlight candidates.")
    source = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if source is None:
        raise ValueError("Could not decode the artwork for spotlight review.")
    source_h, source_w = source.shape[:2]
    camera_path = None
    if camera_plan is not None:
        camera_width, camera_height = int(camera_plan.get("width", 540)), int(camera_plan.get("height", 960))
        camera_fps = int(camera_plan.get("fps", 30))
        camera_duration = float(camera_plan.get("duration", 0))
        if (not math.isfinite(camera_duration) or not 0 < camera_duration <= 7200
                or not 16 <= min(camera_width, camera_height) or max(camera_width, camera_height) > 1920
                or camera_fps not in {24, 25, 30, 50, 60}):
            raise ValueError("Invalid camera plan for spotlight review.")
        camera_path, _ = build_camera_path({**camera_plan, "fps": camera_fps, "duration": camera_duration,
                                            "camera_frame": [source_w, source_h, camera_width, camera_height]})
        target_aspect = camera_width / camera_height
        if source_w / source_h >= target_aspect:
            base_h, base_w = float(source_h), float(source_h) * target_aspect
        else:
            base_w, base_h = float(source_w), float(source_w) / target_aspect
    sheet_w, row_h, footer_h = 1560, min(620, 1550 // len(effects)), 32
    sheet = Image.new("RGB", (sheet_w, row_h * len(effects) + footer_h), (245, 247, 247))
    draw = ImageDraw.Draw(sheet)
    title_font, label_font = _proof_font(20, True), _proof_font(17)
    panels: list[dict[str, Any]] = []
    columns = [(12, 250), (274, 410), (696, 410), (1118, 430)]

    def place(image: Image.Image, column: int, top: int) -> None:
        left, cell_w = columns[column]
        rect = (left, top + 65, left + cell_w, top + row_h - 12)
        thumb = ImageOps.contain(image, (cell_w, row_h - 77), Image.Resampling.LANCZOS)
        sheet.paste(thumb, (rect[0] + (cell_w - thumb.width) // 2, rect[1] + (rect[3] - rect[1] - thumb.height) // 2))

    for offset, effect in enumerate(effects):
        if not isinstance(effect, dict):
            raise ValueError("Each spotlight review candidate must be an object.")
        mask = cv2.imread(str(effect.get("mask_path") or ""), cv2.IMREAD_GRAYSCALE)
        if mask is None or mask.shape != (source_h, source_w) or not np.any(mask) or np.all(mask >= 254):
            raise ValueError("A review candidate has a missing, empty, full-frame, or mismatched object mask.")
        box = effect.get("selection_box")
        if not isinstance(box, dict):
            raise ValueError("Each spotlight review candidate requires its object selection box.")
        x, y = _clamp(box.get("x", 0)), _clamp(box.get("y", 0))
        width, height = _clamp(box.get("width", 0)), _clamp(box.get("height", 0))
        if width <= 0 or height <= 0 or x >= 1 or y >= 1 or x + width > 1.001 or y + height > 1.001:
            raise ValueError("The spotlight review selection box must fit inside the artwork.")
        width, height = min(width, 1 - x), min(height, 1 - y)
        start, end = float(effect.get("start_seconds", 0)), float(effect.get("end_seconds", 1))
        if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start:
            raise ValueError("Spotlight review timing must be a finite positive interval.")
        # Include enough context to reveal spill onto an adjacent object without
        # shrinking the actual boundary to a tiny crop in a full-artwork view.
        pad_x, pad_y = max(width * .18, .008), max(height * .18, .008)
        left = max(0, math.floor((x - pad_x) * source_w))
        upper = max(0, math.floor((y - pad_y) * source_h))
        right = min(source_w, math.ceil((x + width + pad_x) * source_w))
        lower = min(source_h, math.ceil((y + height + pad_y) * source_h))
        crop = source[upper:lower, left:right]
        crop_mask = mask[upper:lower, left:right]
        # Limit working pixels before compositing high-resolution museum scans.
        scale = min(1., 1500. / max(crop.shape[:2]))
        if scale < 1:
            dimensions = (max(1, round(crop.shape[1] * scale)), max(1, round(crop.shape[0] * scale)))
            crop = cv2.resize(crop, dimensions, interpolation=cv2.INTER_AREA)
            crop_mask = cv2.resize(crop_mask, dimensions, interpolation=cv2.INTER_AREA)
        overlay_alpha = (crop_mask.astype(np.float32) / 255. * .55)[:, :, None]
        overlay = np.clip(crop.astype(np.float32) * (1. - overlay_alpha)
                          + np.array([65., 255., 25.]) * overlay_alpha, 0, 255).astype(np.uint8)
        contours, _ = cv2.findContours((crop_mask >= 128).astype(np.uint8), cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(overlay, contours, -1, (35, 235, 10), max(1, round(max(crop.shape[:2]) / 500)))
        proof_effect = {"start_seconds": 0., "end_seconds": 2., "fade_seconds": .1,
                        "mask_path": "proof", "background_saturation": effect.get("background_saturation", .15),
                        "background_darkness": effect.get("background_darkness", .08),
                        "edge_feather": effect.get("edge_feather", 4.)}
        treated = _apply_spotlights(crop, np.array([[1., 0., 0.], [0., 1., 0.]]), [proof_effect], {"proof": crop_mask}, 1.)
        visibility: dict[str, Any] = {}
        if camera_path is not None:
            if end > camera_duration + .05:
                raise ValueError("A spotlight review interval extends beyond the camera plan.")
            ratios = []
            total_mask = float(np.sum(mask, dtype=np.float64))
            for fraction in [.15, .30, .50, .70, .85]:
                at = start + (end - start) * fraction
                frame_index = min(len(camera_path) - 1, max(0, round(at * camera_fps)))
                center_x, center_y, zoom = camera_path[frame_index]
                matrix = _camera_affine(source_w, source_h, camera_width, camera_height,
                                        base_w / zoom, base_h / zoom, center_x, center_y)
                view_left, view_top = max(0, math.floor(matrix[0, 2])), max(0, math.floor(matrix[1, 2]))
                view_right = min(source_w, math.ceil(matrix[0, 2] + (camera_width - 1) * matrix[0, 0]) + 1)
                view_bottom = min(source_h, math.ceil(matrix[1, 2] + (camera_height - 1) * matrix[1, 1]) + 1)
                ratios.append(float(np.sum(mask[view_top:view_bottom, view_left:view_right], dtype=np.float64)) / total_mask)
                if fraction == .50:
                    camera_frame = cv2.warpAffine(source, matrix, (camera_width, camera_height),
                                                  flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP,
                                                  borderMode=cv2.BORDER_REPLICATE)
                    rendered_effect = {**effect, "mask_path": "proof"}
                    treated = _apply_spotlights(camera_frame, matrix, [rendered_effect], {"proof": mask}, at)
                    midpoint_time = frame_index / camera_fps
            mean_ratio = float(np.mean(ratios))
            visibility = {"camera_visible_ratio": round(mean_ratio, 4),
                          "camera_midpoint_visible_ratio": round(ratios[2], 4),
                          "camera_usable": ratios[2] >= .60 and mean_ratio >= .50,
                          "camera_frame_time": round(midpoint_time, 4),
                          "camera_visibility_samples": [round(ratio, 4) for ratio in ratios]}
        index = offset + 1
        label = " ".join(str(effect.get("object_label") or effect.get("id") or "Spotlight").split())[:100]
        identity = str(effect.get("id") or f"effect-{index}")
        top = offset * row_h
        draw.rectangle((0, top, sheet_w, top + 35), fill=(225, 235, 235))
        draw.text((12, top + 5), f"{index}. {label}  |  {start:.2f} - {end:.2f} s", font=title_font, fill=(23, 44, 47))
        rendered_heading = f"Video midpoint at {midpoint_time:.2f}s" if camera_path is not None else "Rendered selective color"
        for heading, (column_left, _) in zip(["Context + object box", "Original detail", "Mask: green stays in color", rendered_heading], columns):
            draw.text((column_left, top + 40), heading, font=label_font, fill=(34, 60, 65))
        context = Image.fromarray(cv2.cvtColor(source, cv2.COLOR_BGR2RGB))
        context.thumbnail((columns[0][1], row_h - 77), Image.Resampling.LANCZOS)
        context_draw = ImageDraw.Draw(context)
        context_draw.rectangle((round(x * context.width), round(y * context.height),
                                round((x + width) * context.width) - 1, round((y + height) * context.height) - 1),
                               outline=(255, 62, 80), width=3)
        place(context, 0, top)
        place(Image.fromarray(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB)), 1, top)
        place(Image.fromarray(cv2.cvtColor(overlay, cv2.COLOR_BGR2RGB)), 2, top)
        place(Image.fromarray(cv2.cvtColor(treated, cv2.COLOR_BGR2RGB)), 3, top)
        panels.append({"index": index, "id": identity, "object_label": label,
                       "start_seconds": start, "end_seconds": end,
                       "selection_box": {"x": x, "y": y, "width": width, "height": height},
                       "crop_box": {"x": left / source_w, "y": upper / source_h,
                                    "width": (right - left) / source_w, "height": (lower - upper) / source_h},
                       "mask_coverage": round(float(np.count_nonzero(mask)) / mask.size, 6), **visibility})
    draw.text((12, sheet.height - 27), "Green marks every protected pixel. Reject unrelated objects, face/neck or background in a flower mask. Check camera visibility separately.",
              font=_proof_font(16), fill=(45, 64, 68))
    Path(output_path).parent.mkdir(parents=True, exist_ok=True)
    sheet.save(str(output_path), format="JPEG", quality=94, subsampling=0)
    return {"engine": "spotlight-semantic-review-v1", "output": str(output_path),
            "width": sheet.width, "height": sheet.height, "panels": panels}
