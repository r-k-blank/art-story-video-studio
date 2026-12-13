// Artist reels: which painting each part of the timeline shows. Shared by the
// export (artist-reel.ts renders one camera segment per painting) and the
// canvas preview, so both cut between paintings on the same frame. Keep this
// file dependency-free and isomorphic, like caption-layout.js.

/** The project's own image is painting "p1"; shots without a painting id show it. */
export const REEL_MAIN_PAINTING = 'p1';
/** A painting change shorter than this cannot carry a shot of its own. */
export const REEL_MIN_SEGMENT_SECONDS = 0.5;

export function paintingOf(beat) {
  return beat && typeof beat.painting_id === 'string' && beat.painting_id ? beat.painting_id : REEL_MAIN_PAINTING;
}

/** True when the camera plan shows any painting other than the project's own image. */
export function isReelPlan(beats) {
  return Array.isArray(beats) && beats.some((beat) => paintingOf(beat) !== REEL_MAIN_PAINTING);
}

const precise = (value) => Math.round(value * 1e6) / 1e6;

/** Consecutive shots of one painting form a segment (`first_beat` is the index of its first shot in `beats`). Segment starts lie on the
 * frame grid, so per-segment renders add up to exactly the frames of one render,
 * and every shot keeps the frame its cut falls on (round((t - s) * fps) =
 * round(t * fps) - s * fps when s * fps is a whole number). Each segment carries
 * its shots in its own time, starting at 0 and ending at its duration. */
export function reelSegments(beats, duration, fps = 60) {
  const list = Array.isArray(beats) ? beats : [];
  const total = Number(duration);
  if (!list.length || !(total > 0) || !(fps > 0)) return [];
  const groups = [];
  list.forEach((beat, index) => {
    const painting = paintingOf(beat);
    if (!groups.length || groups[groups.length - 1].painting_id !== painting) {
      groups.push({ painting_id: painting, first_beat: index, start: index === 0 ? 0 : Math.round(Number(beat.start_seconds) * fps) / fps, beats: [] });
    }
    groups[groups.length - 1].beats.push(beat);
  });
  return groups.map((group, index) => {
    const end = index === groups.length - 1 ? total : groups[index + 1].start;
    const length = precise(end - group.start);
    const local = group.beats.map((beat, position) => ({
      ...beat,
      start_seconds: position === 0 ? 0 : precise(Number(beat.start_seconds) - group.start),
      end_seconds: position === group.beats.length - 1 ? length : precise(Number(beat.end_seconds) - group.start),
    }));
    return { painting_id: group.painting_id, first_beat: group.first_beat, start: precise(group.start), end: precise(end), duration: length,
      frames: Math.round(end * fps) - Math.round(group.start * fps), beats: local };
  });
}

/** The segment shown at `time` (the last one after the narration ends). */
export function reelSegmentAt(segments, time) {
  if (!Array.isArray(segments) || !segments.length) return null;
  return segments.find((segment) => time < segment.end) || segments[segments.length - 1];
}
