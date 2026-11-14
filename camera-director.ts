export const CAMERA_PACING = {
  calm: { target: 4.8, min: 2.4, max: 7.0 },
  balanced: { target: 3.8, min: 2.0, max: 5.6 },
  detailed: { target: 2.9, min: 1.8, max: 4.4 },
};
export function cameraPacing(value: any): keyof typeof CAMERA_PACING {
  return Object.hasOwn(CAMERA_PACING, value) ? value : "detailed";
}
export function cameraBudget(duration: number, pacing: any) {
  const pace = CAMERA_PACING[cameraPacing(pacing)];
  return { ...pace, minimum: Math.max(1, Math.ceil(duration / pace.max)), targetCount: Math.max(1, Math.round(duration / pace.target)), maximum: Math.max(1, Math.floor(duration / pace.min)) };
}

type DirectorNarration = {
  words?: { start: number; end: number }[];
  cues?: { start: number; end: number }[];
};
const ROUNDING_TOLERANCE = 0.15;
const SILENCE_REPAIR_LIMIT = 2;

/** Keep the chosen shots; repair rounding and short, verified speech-free gaps. */
export function normalizeDirectorTiming(value: any, duration: number, narration: DirectorNarration = {}): any {
  if (!Array.isArray(value?.shots) || !value.shots.length || !Number.isFinite(duration) || duration <= 0) return value;
  const shots = value.shots.map((shot: any) => shot && typeof shot === "object" ? { ...shot } : shot);
  const validShot = (shot: any) => shot && Number.isFinite(shot.start_seconds) && Number.isFinite(shot.end_seconds)
    && shot.start_seconds >= 0 && shot.end_seconds > shot.start_seconds;
  // Words are more precise than subtitle blocks, which can span real pauses.
  // A broken alignment cannot establish that an interval contains no speech.
  const source = narration.words?.length ? narration.words : narration.cues || [];
  const aligned = source.length > 0 && source.every((item) => item && Number.isFinite(item.start) && Number.isFinite(item.end)
    && item.start >= 0 && item.end > item.start);
  const silent = (start: number, end: number) => aligned && end - start <= SILENCE_REPAIR_LIMIT
    && !source.some((item) => Math.min(item.end, end) - Math.max(item.start, start) > 1e-6);
  const first = shots[0];
  if (validShot(first) && (first.start_seconds <= ROUNDING_TOLERANCE || silent(0, first.start_seconds))) first.start_seconds = 0;
  for (let index = 1; index < shots.length; index++) {
    const previous = shots[index - 1], next = shots[index];
    if (!validShot(previous) || !validShot(next) || next.start_seconds <= previous.start_seconds) continue;
    const gap = next.start_seconds - previous.end_seconds;
    if (Math.abs(gap) <= ROUNDING_TOLERANCE + 1e-6 || (gap > 0 && silent(previous.end_seconds, next.start_seconds))) {
      // Keep the next spoken idea at its chosen start; hold the previous frame
      // through a pause rather than moving all later shots or scaling the plan.
      previous.end_seconds = next.start_seconds;
    }
  }
  const last = shots[shots.length - 1];
  if (validShot(last) && last.start_seconds < duration) {
    const tail = duration - last.end_seconds;
    if (Math.abs(tail) <= ROUNDING_TOLERANCE + 1e-6 || (tail > 0 && silent(last.end_seconds, duration))) last.end_seconds = duration;
  }
  return { ...value, shots };
}

export function directorIssues(value: any, duration: number, regionIds: string[], pacing: any): string[] {
  const shots = value?.shots;
  if (!Array.isArray(shots) || !shots.length) return ["shots must be a nonempty array"];
  const budget = cameraBudget(duration, pacing);
  const issues: string[] = [];
  if (shots.length < budget.minimum || shots.length > budget.maximum) issues.push(`use ${budget.minimum}-${budget.maximum} purposeful shots, aiming for ${budget.targetCount}`);
  let end = 0;
  for (const [index, shot] of shots.entries()) {
    if (!shot || typeof shot !== "object") { issues.push(`shot ${index + 1}: use a shot object`); continue; }
    if (!regionIds.includes(shot.region_id)) issues.push(`shot ${index + 1}: choose a supplied region_id`);
    if (shot.from_region_id && !regionIds.includes(shot.from_region_id)) issues.push(`shot ${index + 1}: choose a supplied origin region`);
    if (shot.motion === "guided_pan" && shot.from_region_id === shot.region_id) issues.push(`shot ${index + 1}: a guided pan needs a real origin and destination`);
    if (!Number.isFinite(shot.start_seconds) || !Number.isFinite(shot.end_seconds) || shot.end_seconds <= shot.start_seconds) issues.push(`shot ${index + 1}: use increasing numeric timestamps`);
    if (shot.start_seconds < 0 || shot.end_seconds > duration + ROUNDING_TOLERANCE) issues.push(`shot ${index + 1}: keep timestamps inside the narration duration`);
    if (Math.abs(Number(shot.start_seconds) - end) > ROUNDING_TOLERANCE) issues.push(`shot ${index + 1}: close the timeline gap or overlap`);
    // Small timing deviations are repairable at real word boundaries. Do not
    // throw away an otherwise useful visual plan for a single 1.6s phrase.
    if (shot.end_seconds - shot.start_seconds > budget.max * 2.5) issues.push(`shot ${index + 1}: divide the excessively long shot at a spoken detail`);
    if (duration > budget.min && shot.end_seconds - shot.start_seconds < .7) issues.push(`shot ${index + 1}: the shot is too short to repair reliably`);
    end = Number(shot.end_seconds);
  }
  if (!Number.isFinite(end) || Math.abs(end - duration) > ROUNDING_TOLERANCE) issues.push("shots must cover the full narration duration");
  return issues.slice(0, 8);
}

export function directorInstructions(duration: number, pacing: any, shotLimit?: number): string {
  const b = cameraBudget(duration, pacing);
  const maximum = Math.min(b.maximum, shotLimit ?? b.maximum);
  return `Guide the viewer through the painting as one visual story. Follow the meaning of the narration, not a list of objects or subtitle blocks.
Build connected passages, punctuated by meaningful cuts. Example (adapt, do not copy): push toward a woman and her flowers -> follow her gaze to the boat with a pan -> cut when the story turns to another conversation -> gentle drift, then pull back. Use slow_push or micro_push for emphasis, continuous_reframe to shift attention, guided_pan between related objects, action_track along a gesture, ambient_drift for a quiet moment, and slow_pullback to reveal context. Reserve hook_reveal for the opening and macro views for verified small details.
Movement and transition are separate choices. Prefer continuous transitions within the same idea. Use hard_cut for a genuine change of idea, decisive contrast or instant reveal; distance alone does not require a cut. For a continuous A-to-B move, from_region_id is the previous visible region and region_id is the destination. Begin travelling before the new detail is named; arrive while its words are spoken and leave time to see it.
Alternate context and detail when it clarifies the story. Preserve both participants in an action or relationship. Use only supplied regions and semantic anchors. Avoid repeated framings, unnecessary jumps, invented objects and mechanically cycling through every movement.
Aim near ${Math.min(b.targetCount, maximum)} purposeful shots for ${duration.toFixed(2)}s (${Math.min(b.minimum, maximum)}-${maximum} allowed, usually ${b.min}-${b.max}s each). Use real word timestamps or cue boundaries for changes, not one shot per caption. TIMELINE: first start_seconds=0; every end_seconds equals the next start_seconds; final end_seconds=${duration}. Hold framing through pauses and the audio tail, even after the final word; do not add tiny silence-only shots. Give each shot a short reason naming the spoken idea and why its movement connects to its neighbours.`;
}
