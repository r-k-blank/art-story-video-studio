// Moves hard cuts onto the music's beat. Shared by the canvas preview and the
// export, so both cut at the same instant. The narration stays the authority:
// a cut moves by at most 120 ms and never across or into a spoken word.
export const BEAT_SYNC = Object.freeze({ windowSeconds: .12, minShotSeconds: .7 });

const isCut = (beat) => beat?.transition === 'hard_cut' || /cut/.test(String(beat?.edit_instruction || ''));

/** Beats with their hard cuts snapped to the nearest music beat, and the moves made. */
export function snapCutsToBeats(beats, beatTimes, words = []) {
  const result = (Array.isArray(beats) ? beats : []).map((beat) => ({ ...beat }));
  const grid = (Array.isArray(beatTimes) ? beatTimes : []).filter(Number.isFinite).sort((a, b) => a - b);
  const spoken = (Array.isArray(words) ? words : []).filter((word) => Number.isFinite(word?.start) && Number.isFinite(word?.end));
  const moved = [];
  if (!grid.length) return { beats: result, moved };
  for (let index = 1; index < result.length; index++) {
    if (!isCut(result[index])) continue;
    const from = Number(result[index].start_seconds);
    let to = null;
    for (const time of grid) if (Math.abs(time - from) <= BEAT_SYNC.windowSeconds + 1e-9 && (to === null || Math.abs(time - from) < Math.abs(to - from))) to = time;
    if (to === null || Math.abs(to - from) < .005) continue;
    const low = Math.min(from, to), high = Math.max(from, to);
    // The move stays in the same pause: no word starts or ends between the two
    // instants and the new cut does not land inside a word.
    if (spoken.some((word) => (word.start > low && word.start < high) || (word.end > low && word.end < high) || (word.start < to && word.end > to))) continue;
    const previousStart = Number(result[index - 1].start_seconds), end = Number(result[index].end_seconds);
    if (to - previousStart < BEAT_SYNC.minShotSeconds || end - to < BEAT_SYNC.minShotSeconds) continue;
    result[index - 1].end_seconds = Math.round(to * 1000) / 1000;
    result[index].start_seconds = Math.round(to * 1000) / 1000;
    moved.push({ index, from_seconds: Math.round(from * 1000) / 1000, to_seconds: Math.round(to * 1000) / 1000 });
  }
  return { beats: result, moved };
}
