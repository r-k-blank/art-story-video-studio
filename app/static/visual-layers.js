// Visual indicators (ring, trace, label, loupe) and the split-screen comparison.
// Timing and geometry are decided here once and mirrored by
// engine/art_engine/visual_layers.py, which plans, verifies and renders them;
// the canvas preview draws from the same functions. Keep both sides in step
// (pinned by tests). Dependency-free apart from the shared caption accent.
import { EMPHASIS_STYLE } from './caption-layout.js';

export const VISUAL_LAYERS_VERSION = 1;
export const INDICATOR_KINDS = Object.freeze(['ring', 'trace', 'label', 'loupe']);
/** One accent colour shared with the caption emphasis; thin lines. */
export const INDICATOR_STYLE = Object.freeze({
  color: EMPHASIS_STYLE.color, lineRatio: .0045, ringScale: 1.15, ringPadRatio: .012,
  labelFontRatio: .034, labelGapRatio: .018, loupeRadiusRatio: .17, loupeBorderRatio: .006,
  loupeMaxScale: 2.2, loupeMinGain: 1.6,
});
/** Budget: one indicator at a time, at most one every 10 s, 1.5–4 s each. */
export const INDICATOR_TIMING = Object.freeze({ drawSeconds: .4, fadeInSeconds: .2, fadeOutSeconds: .25, minSeconds: 1.5, maxSeconds: 4, spacingSeconds: 10 });
export const SPLIT_TIMING = Object.freeze({ slideSeconds: .35, minSeconds: 2, maxSeconds: 5, pushZoom: 1.04, spacingSeconds: 12, maxCount: 2, lineRatio: .004 });
/** The "Spot it" search timer: a thin bar under the headline that drains while the viewer searches. */
/** The lantern: the frame outside a ring's ellipse darkens by up to `strength`,
 * with a soft edge `feather` ring-radii wide. Mirrors DIM_STRENGTH/DIM_FEATHER. */
export const DIM_STYLE = Object.freeze({ strength: .55, feather: .6, kinds: Object.freeze(['ring', 'trace', 'label']) });
export function dimAmount(distance) {
  const t = Math.max(0, Math.min(1, (distance - 1) / DIM_STYLE.feather));
  return t * t * (3 - 2 * t);
}
export const TIMER_STYLE = Object.freeze({ widthRatio: .56, thicknessRatio: .009, minSeconds: 1.5, defaultTop: .1, trackAlpha: .45 });
export const LABEL_PLACEMENTS = Object.freeze(['above', 'below', 'right', 'left']);
export const LOUPE_PLACEMENTS = Object.freeze(['upper-left', 'upper-right', 'middle-left', 'middle-right']);
const LOUPE_ROWS = Object.freeze({ upper: .32, middle: .52 });

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
/** C2-continuous easing; mirrors _minimum_jerk in camera_renderer.py. */
export function minimumJerk(t) {
  const x = clamp(Number(t) || 0, 0, 1);
  return x * x * x * (10 + x * (-15 + 6 * x));
}

/** Drawing progress and opacity of an indicator at `time`, or null when inactive. */
export function indicatorEnvelope(indicator, time) {
  const start = Number(indicator?.start_seconds), end = Number(indicator?.end_seconds);
  if (!(end > start) || !(time >= start) || !(time < end)) return null;
  const elapsed = time - start, remaining = end - time;
  return {
    draw: minimumJerk(elapsed / INDICATOR_TIMING.drawSeconds),
    alpha: clamp(Math.min(elapsed / INDICATOR_TIMING.fadeInSeconds, remaining / INDICATOR_TIMING.fadeOutSeconds), 0, 1),
  };
}

/** Ellipse around a region rectangle (output pixels). */
export function ringGeometry(rect, width) {
  const pad = INDICATOR_STYLE.ringPadRatio * width;
  return {
    cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2,
    rx: rect.w / 2 * INDICATOR_STYLE.ringScale + pad, ry: rect.h / 2 * INDICATOR_STYLE.ringScale + pad,
    thickness: Math.max(2, Math.round(INDICATOR_STYLE.lineRatio * width)),
  };
}
/** The ring is drawn clockwise from the top, like a hand-drawn circle. */
export function ringArc(fraction) {
  return { startDegrees: -90, endDegrees: -90 + 360 * clamp(fraction, 0, 1) };
}

/** Label box beside a region, never over it (output pixels). */
export function labelBox(rect, placement, textWidth, fontSize, width) {
  const gap = INDICATOR_STYLE.labelGapRatio * width;
  const w = textWidth + fontSize * .9, h = fontSize * 1.6;
  const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
  if (placement === 'above') return { x: cx - w / 2, y: rect.y - gap - h, w, h };
  if (placement === 'below') return { x: cx - w / 2, y: rect.y + rect.h + gap, w, h };
  if (placement === 'left') return { x: rect.x - gap - w, y: cy - h / 2, w, h };
  return { x: rect.x + rect.w + gap, y: cy - h / 2, w, h };
}
export const labelFontSize = (width) => Math.round(INDICATOR_STYLE.labelFontRatio * width);

/** Loupe circle in a free part of the frame (output pixels). */
export function loupeGeometry(placement, width, height, sides = .1) {
  const r = INDICATOR_STYLE.loupeRadiusRatio * width;
  const [row, column] = String(placement).split('-');
  const cx = column === 'left' ? width * sides + r : width * (1 - sides) - r;
  return { cx, cy: height * (LOUPE_ROWS[row] ?? LOUPE_ROWS.middle), r, border: Math.max(2, Math.round(INDICATOR_STYLE.loupeBorderRatio * width)) };
}

/** Points of a polyline up to `fraction` of its length (the drawn trace). */
export function polylinePrefix(points, fraction) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const lengths = [0];
  for (let index = 1; index < points.length; index++) lengths.push(lengths[index - 1] + Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]));
  const total = lengths.at(-1), goal = total * clamp(fraction, 0, 1);
  if (!(total > 0)) return [];
  const result = [points[0]];
  for (let index = 1; index < points.length; index++) {
    if (lengths[index] <= goal) { result.push(points[index]); continue; }
    const t = (goal - lengths[index - 1]) / Math.max(1e-9, lengths[index] - lengths[index - 1]);
    result.push([points[index - 1][0] + (points[index][0] - points[index - 1][0]) * t, points[index - 1][1] + (points[index][1] - points[index - 1][1]) * t]);
    break;
  }
  return result;
}

/** Share of the search time left and the bar's opacity, or null when inactive. */
export function timerState(timer, time) {
  const start = Number(timer?.start_seconds), end = Number(timer?.end_seconds);
  if (!(end > start) || !(time >= start) || !(time < end)) return null;
  const elapsed = time - start, remaining = end - time;
  return { remaining: clamp(remaining / (end - start), 0, 1),
    alpha: clamp(Math.min(elapsed / INDICATOR_TIMING.fadeInSeconds, remaining / INDICATOR_TIMING.fadeOutSeconds), 0, 1) };
}
/** The bar's ends, centre line and thickness in output pixels; `top` is a share of the height. */
export function timerGeometry(width, height, top) {
  const thickness = Math.max(2, Math.round(TIMER_STYLE.thicknessRatio * width)), half = TIMER_STYLE.widthRatio * width / 2;
  return { x0: width / 2 - half + thickness / 2, x1: width / 2 + half - thickness / 2, y: top * height + thickness / 2, thickness };
}

/** Slide offset (share of the width still off screen) and gentle push of an active split. */
export function splitState(split, time) {
  const start = Number(split?.start_seconds), end = Number(split?.end_seconds);
  if (!(end > start) || !(time >= start) || !(time < end)) return null;
  const elapsed = time - start, remaining = end - time;
  const slide = minimumJerk(Math.min(elapsed, remaining) / SPLIT_TIMING.slideSeconds);
  return { offset: 1 - slide, push: 1 + (SPLIT_TIMING.pushZoom - 1) * clamp(elapsed / (end - start), 0, 1) };
}

/** The indicator or split visible at `time` (the planner never overlaps them). */
export function activeLayers(layers, time) {
  const indicators = Array.isArray(layers?.indicators) ? layers.indicators : [];
  const splits = Array.isArray(layers?.splits) ? layers.splits : [];
  const split = splits.find((item) => splitState(item, time));
  const timers = Array.isArray(layers?.timers) ? layers.timers : [];
  return { split: split || null, indicators: split ? [] : indicators.filter((item) => item.enabled !== false && indicatorEnvelope(item, time)),
    timers: split ? [] : timers.filter((item) => timerState(item, time)) };
}
