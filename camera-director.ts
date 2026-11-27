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

/** The story's passages with the region each needs on screen while it is spoken. */
export function storyBeatInstructions(beats: { role: string; start: number; end: number; region_id: string }[]): string {
  if (!Array.isArray(beats) || !beats.length) return "";
  return `STORY PASSAGES (from the approved story; times follow the real voice): ${JSON.stringify(beats)}
Keep each passage's region visible while it is spoken, alone or framed together with its neighbours. The first shot opens on the hook passage's region at 0.0 s. Mark the turn passage with a decisive change as it begins (a hard_cut or a clear push to its region). Give the payoff passage a held framing that includes its region. You may add shots inside a long passage for rhythm, but do not leave its subject before it ends.`;
}

type ImageSize = { width?: unknown; height?: unknown } | null | undefined;
export type FullViewShare = { width: number; height: number };
/** Share of the painting's width and height inside the full view (zoom 1) of the output format. */
export function fullViewShare(image: ImageSize, format: string): FullViewShare | null {
  const width = Number(image?.width), height = Number(image?.height);
  if (!(width > 0) || !(height > 0)) return null;
  const sourceAspect = width / height, targetAspect = format === "horizontal" ? 16 / 9 : 9 / 16;
  return { width: Math.min(1, targetAspect / sourceAspect), height: Math.min(1, sourceAspect / targetAspect) };
}
/** Zoom at which the entire painting fits inside the output (below 1 shows a
 * backdrop). Mirrors contain_zoom in camera_renderer.py; keep both in step. */
export function containZoom(image: ImageSize, format: string): number | null {
  const share = fullViewShare(image, format);
  return share ? Math.min(1, share.width, share.height) : null;
}
/** Zoom beyond which the output upscales the source more than 2.2x. Mirrors
 * resolution_zoom_limit in camera_framing.py; keep both in step. */
export function resolutionZoomLimit(image: ImageSize, format: string): number | null {
  const share = fullViewShare(image, format);
  if (!share) return null;
  const [outputWidth, outputHeight] = format === "horizontal" ? [1920, 1080] : [1080, 1920];
  return Math.max(1.25, Math.min(4.2, share.width * Number(image!.width) / outputWidth * 2.2, share.height * Number(image!.height) / outputHeight * 2.2));
}
/** Share of a region's box that the centred full view shows; 1 when the region has no box to judge. */
export function regionFullViewShare(region: any, share: FullViewShare | null | undefined): number {
  const width = Number(region?.width), height = Number(region?.height);
  if (!share || !(width > 0) || !(height > 0)) return 1;
  const x = Number(region.x) || 0, y = Number(region.y) || 0;
  const visibleWidth = Math.min(x + width, (1 + share.width) / 2) - Math.max(x, (1 - share.width) / 2);
  const visibleHeight = Math.min(y + height, (1 + share.height) / 2) - Math.max(y, (1 - share.height) / 2);
  return Math.min(1, Math.round(Math.max(0, visibleWidth) * Math.max(0, visibleHeight) / (width * height) * 1e6) / 1e6);
}

export type DirectorContext = { format?: string; zoomLimit?: number | null; fullViewShare?: FullViewShare | null };
export function directorInstructions(duration: number, pacing: any, shotLimit?: number, context: DirectorContext = {}): string {
  const b = cameraBudget(duration, pacing);
  const maximum = Math.min(b.maximum, shotLimit ?? b.maximum);
  const share = context.fullViewShare;
  // The model sees the whole painting; the output does not. Without these two
  // numbers it plans reveals of the full canvas and close-ups that cannot exist.
  const formatLine = share ? `\nFORMAT: ${context.format === "horizontal" ? "horizontal" : "vertical"} output at zoom 1 shows ${Math.round(share.width * 100)}% of the painting's width and ${Math.round(share.height * 100)}% of its height, so region-overview is the centre of the canvas, not all of it; regions with full_view=false lie outside it and outside wide shots.` : "";
  const zoomLine = context.zoomLimit ? `${share ? " " : "\n"}This image supports zoom up to ${context.zoomLimit.toFixed(2)}; a detail whose safe_zoom equals that limit cannot be isolated further, so frame it inside its subject instead of planning a separate close-up that looks the same.` : "";
  return `Guide the viewer through the painting as one visual story. Follow the meaning of the narration, not a list of objects or subtitle blocks.
Build connected passages, punctuated by meaningful cuts. Example (adapt, do not copy): push toward a woman and her flowers -> follow her gaze to the boat with a pan -> cut when the story turns to another conversation -> gentle drift, then pull back. Use slow_push or micro_push for emphasis, continuous_reframe to shift attention, guided_pan between related objects, action_track along a gesture, ambient_drift for a quiet moment, and slow_pullback to reveal context. Reserve hook_reveal for the opening and macro views for verified small details.
Movement and transition are separate choices. Prefer continuous transitions within the same idea. Use hard_cut for a genuine change of idea, decisive contrast or instant reveal; distance alone does not require a cut, and never cut between two nearly identical framings. For a continuous A-to-B move, from_region_id is the previous visible region and region_id is the destination. Begin travelling before the new detail is named; arrive while its words are spoken and leave time to see it.
COVERAGE: whatever the words name must be on screen while it is said; when a sentence names a new subject, travel to it or frame it with the current one. Keep both participants of an action or relationship. Use only supplied regions.${formatLine}${zoomLine}
OPENING: at 0.0 s show the first sentence's subject, close or with hook_reveal, never an empty area.
RHYTHM: consecutive shots differ clearly (another region or about 1.3x zoom); mix wide, medium and close. Never push in and out between the same two framings of one subject; on a return, show another part (face, hand, a neighbour) or shot size. Long journeys take at least 2 s; prefer a hard_cut to a rushed pan.
ENDING: show the payoff's evidence, then settle (hold, slow_pullback to the whole painting, or the opening detail) so the video can loop.
Aim near ${Math.min(b.targetCount, maximum)} purposeful shots for ${duration.toFixed(2)}s (${Math.min(b.minimum, maximum)}-${maximum} allowed, usually ${b.min}-${b.max}s each). Use real word timestamps or cue boundaries for changes, not one shot per caption. TIMELINE: first start_seconds=0; every end_seconds equals the next start_seconds; final end_seconds=${duration}. Hold framing through pauses and the audio tail, even after the final word; do not add tiny silence-only shots. Give each shot a short reason naming the spoken idea and why its movement connects to its neighbours.`;
}
