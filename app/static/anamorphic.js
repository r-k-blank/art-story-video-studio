// Anamorphic view: the painting seen from a grazing angle, as a visitor sees
// Holbein's skull by stepping to the side of The Ambassadors.
//
// A beat with `anamorphic: { angle_deg, factor, zoom? }` compresses the painting
// along one axis (angle in source-pixel space, y down) about the beat's target,
// from full size to `factor` and back. As it turns, the camera moves onto the
// target without the edge clamp (the wall around the painting may show) and,
// with `zoom`, closes in to that zoom. No pixel is invented: it is the orthographic
// view of the flat canvas from the side, and around the turned painting only a
// plain dark wall is shown. Isomorphic and dependency-free: the server uses it to
// validate beats, the preview to draw them, and camera_renderer.py mirrors
// `anamorphicAt` (pinned by the same literal values in both test suites).

export const ANAMORPHIC = Object.freeze({
  minFactor: .12, maxFactor: .9,
  // The turn takes this share of the beat (at least `minRiseSeconds`), then holds;
  // the painting turns back to face the viewer over the last `releaseSeconds`.
  riseShare: .6, minRiseSeconds: .6, releaseSeconds: .5, releaseShare: .2,
  minBeatSeconds: 1.5, maxZoom: 4,
  wall: Object.freeze([20, 22, 24]), // RGB of the wall around the turned painting
});

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const minimumJerk = (value) => { const t = clamp(value, 0, 1); return t * t * t * (10 + t * (-15 + 6 * t)); };

/** A valid `anamorphic` setting, or null. Angles are folded into [-90, 90). */
export function normalizeAnamorphic(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const factor = Number(value.factor), angle = Number(value.angle_deg);
  if (!Number.isFinite(factor) || !Number.isFinite(angle)) return null;
  if (factor < ANAMORPHIC.minFactor || factor > ANAMORPHIC.maxFactor) return null;
  let folded = ((angle + 90) % 180 + 180) % 180 - 90;
  if (Math.abs(folded) < 1e-9) folded = 0;
  const result = { angle_deg: Math.round(folded * 100) / 100, factor: Math.round(factor * 1000) / 1000 };
  if (value.zoom !== undefined && value.zoom !== null) {
    const zoom = Number(value.zoom);
    if (!Number.isFinite(zoom) || zoom < 1 || zoom > ANAMORPHIC.maxZoom) return null;
    result.zoom = Math.round(zoom * 1000) / 1000;
  }
  return result;
}

/** How far the painting has turned at `time` (0 facing, 1 fully turned), or null outside the beat. */
export function anamorphicTurn(beat, time) {
  const setting = normalizeAnamorphic(beat?.anamorphic);
  const start = Number(beat?.start_seconds), end = Number(beat?.end_seconds);
  if (!setting || !finite(start) || !finite(end) || end - start < ANAMORPHIC.minBeatSeconds || !(time >= start) || !(time < end)) return null;
  const duration = end - start;
  const release = Math.min(ANAMORPHIC.releaseSeconds, duration * ANAMORPHIC.releaseShare);
  const rise = Math.min(duration - release, Math.max(ANAMORPHIC.minRiseSeconds, duration * ANAMORPHIC.riseShare));
  return minimumJerk((time - start) / rise) * (1 - minimumJerk((time - (end - release)) / release));
}

/** Compression at `time` inside one beat: 1 at the start, `factor` after the rise, 1 again at the end. */
export function anamorphicScale(beat, time) {
  const turn = anamorphicTurn(beat, time);
  return turn === null ? null : 1 + (normalizeAnamorphic(beat.anamorphic).factor - 1) * turn;
}

/** The camera while the painting turns: from the camera's own (clamped) centre to the
 * pivot, and from its zoom towards the setting's zoom, both by the turn. Normalised. */
export function anamorphicCamera(view, center, zoom) {
  const t = view.turn, target = view.zoom ?? zoom;
  return { x: center[0] + (view.pivot[0] - center[0]) * t, y: center[1] + (view.pivot[1] - center[1]) * t,
    zoom: Math.exp(Math.log(zoom) + (Math.log(target) - Math.log(zoom)) * t) };
}

/** The active anamorphic view at `time`: pivot (normalised), angle and current scale, or null. */
export function anamorphicAt(beats, time) {
  for (const beat of Array.isArray(beats) ? beats : []) {
    const turn = anamorphicTurn(beat, time);
    if (turn === null) continue;
    const setting = normalizeAnamorphic(beat.anamorphic);
    return { pivot: [clamp(Number(beat.x) || .5, 0, 1), clamp(Number(beat.y) || .5, 0, 1)], angle_deg: setting.angle_deg,
      scale: 1 + (setting.factor - 1) * turn, turn, zoom: setting.zoom ?? null };
  }
  return null;
}
