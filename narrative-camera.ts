import { inputError } from "./studio-core.js";
import { CAMERA_PACING, cameraPacing, type FullViewShare } from "./camera-director.js";
import { boxShareInside, namedRegion } from "./region-matching.js";
const normal = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Index span of every narrative beat in the aligned display words. The local
 * aligner emits exactly one timed word per whitespace token of the script, so
 * a beat that no longer matches those words belongs to an earlier script.
 */
export function narrativeWordSpans(narrative: any[], words: any[]): { start: number; end: number }[] {
  if (!Array.isArray(narrative) || !narrative.length || !Array.isArray(words) || !words.length) throw inputError("Narrative camera needs aligned display words.");
  let offset = 0;
  const spans = narrative.map(beat => {
    const tokens = String(beat?.excerpt ?? "").trim().split(/\s+/).filter(Boolean), aligned = words.slice(offset, offset + tokens.length);
    if (!tokens.length || aligned.length !== tokens.length || aligned.some((w, i) => normal(String(w?.word ?? "")) !== normal(tokens[i]))) throw inputError("Narrative excerpts changed after word alignment. Realign the current script.", 409);
    const span = { start: offset, end: offset + tokens.length };
    offset = span.end;
    return span;
  });
  if (offset !== words.length) throw inputError("Narrative beats do not cover all aligned words.", 409);
  return spans;
}
/** Real spoken time span of every story passage, or [] when the story or its
 * alignment is unavailable or stale. Passages tile the narration from 0 to `duration`.
 */
export function storyPassageTimes(project: any, duration: number): { role: string; start: number; end: number; region_id: string }[] {
  const beats = project?.package?.story?.narrative_beats, words = project?.captions?.words || [];
  try {
    const spans = narrativeWordSpans(beats, words);
    return beats.map((beat: any, index: number) => ({ role: beat.role, region_id: beat.region_id,
      start: index === 0 ? 0 : Math.round(Number(words[spans[index].start].start) * 100) / 100,
      end: index === beats.length - 1 ? duration : Math.round(Number(words[spans[index + 1].start].start) * 100) / 100 }));
  } catch { return []; }
}
/** Real start of the payoff passage in the adopted master, or null when the
 * narrative beats, their roles or the word alignment are unavailable or stale.
 */
export function narrativePayoffSeconds(narrative: any, words: any): number | null {
  try {
    const spans = narrativeWordSpans(narrative, words), index = narrative.findIndex((beat: any) => beat?.role === "payoff");
    const start = index < 0 ? NaN : Number(words[spans[index].start]?.start);
    return Number.isFinite(start) && start >= 0 ? start : null;
  } catch { return null; }
}
/** The story beats replace only the preserved ("hybrid") montage. A requested
 * regeneration keeps the director's new plan, and any spotlights that were
 * checked against it; "keep original" keeps the editor's own shots.
 */
export function usesNarrativeCamera(syncMode: string, pkg: any): boolean {
  return syncMode === "hybrid" && Array.isArray(pkg?.story?.narrative_beats) && pkg.story.narrative_beats.length > 0;
}
/** A detail inside a named subject stands for that subject only while its box
 * covers at least this share of the subject's box: a principal part, such as the
 * man (27%) within "man and woman turning toward him", not a hand (8%) within
 * "young man holds the severed head by its hair". Mirrors DETAIL_COVERS_SUBJECT
 * in editorial_planner.py; keep both in step. */
export const DETAIL_COVERS_SUBJECT = .2;
type Pace = { target: number; min: number; max: number };
/** Cut times inside one long passage: the spoken boundaries closest to an even
 * rhythm, preferring sentence ends, then clause ends. Every piece lasts at least
 * the pacing minimum and a passage gets at most three pieces.
 */
export function passageCuts(passageWords: any[], start: number, end: number, pace: Pace): number[] {
  const length = end - start;
  if (!(length > pace.max) || passageWords.length < 2) return [];
  let count = Math.min(3, Math.max(2, Math.round(length / pace.target)));
  while (count > 1 && length / count < pace.min) count--;
  const candidates = passageWords.slice(1).map((word, index) => {
    const previous = String(passageWords[index]?.word ?? "");
    // A sentence end up to two seconds from the even split beats a cut inside a sentence.
    return { time: Number(word?.start), bonus: /[.!?]["'”’)]*$/.test(previous) ? 2 : /[,;:]["'”’)]*$/.test(previous) ? 1 : 0 };
  }).filter(candidate => Number.isFinite(candidate.time) && candidate.time > start && candidate.time < end);
  const cuts: number[] = [];
  let previous = start;
  for (let piece = 1; piece < count; piece++) {
    const target = start + length * piece / count, remaining = count - piece;
    const best = candidates.filter(candidate => candidate.time - previous >= pace.min && end - candidate.time >= pace.min * remaining)
      .map(candidate => ({ ...candidate, cost: Math.abs(candidate.time - target) - candidate.bonus })).sort((a, b) => a.cost - b.cost)[0];
    if (!best) break;
    cuts.push(best.time); previous = best.time;
  }
  return cuts;
}
/** Use display-word alignment, never TTS passage durations, to place the evidence.
 * Each passage opens on its region; long passages get extra shots, so the camera
 * keeps the pace chosen for the edit. When a later piece's words clearly name
 * another verified subject that the current framing does not show, the camera
 * travels to it: the viewer must see what the narration names.
 * `fullView` is the share of the canvas visible at zoom 1 in this format, so
 * the overview is not mistaken for the whole painting.
 */
export function alignNarrativeCamera(narrative: any[], words: any[], regions: any[], duration: number, format: string, pacing: unknown = "detailed",
  fullView: FullViewShare | null = null) {
  const spans = narrativeWordSpans(narrative, words);
  const pace = CAMERA_PACING[cameraPacing(pacing)];
  const overview = regions.find(r => r?.id === "region-overview");
  const starts = narrative.map((_, index) => index === 0 ? 0 : Number(words[spans[index].start].start));
  const framingFor = (region: any) => {
    const safe = Math.max(1, Number(format === "horizontal" ? region.safe_zoom_horizontal : region.safe_zoom_vertical) || 1);
    const recommended = Number(format === "horizontal" ? region.recommended_zoom_horizontal : region.recommended_zoom_vertical) || safe;
    return { safe, zoom: Math.max(1, Math.min(safe, recommended)),
      x: region.action_point_x ?? region.anchor_x ?? (Number(region.x) + Number(region.width) / 2),
      y: region.action_point_y ?? region.anchor_y ?? (Number(region.y) + Number(region.height) / 2) };
  };
  const shownBox = (region: any) => region?.id === "region-overview" && fullView
    ? { x: (1 - fullView.width) / 2, y: (1 - fullView.height) / 2, width: fullView.width, height: fullView.height } : region;
  // A detail stands for the wider subject it belongs to only when it is a principal
  // part of it: the man keeps his close-up when the words name "man and woman
  // turning toward him", but a hand gripping hair does not show the head it holds.
  const standsFor = (detail: any, subject: any) =>
    boxShareInside(detail, subject) >= .5 && boxShareInside(subject, detail) >= DETAIL_COVERS_SUBJECT;
  const shots: any[] = [];
  narrative.forEach((beat, index) => {
    const aligned = words.slice(spans[index].start, spans[index].end);
    const region = regions.find(r => r.id === beat.region_id);
    if (!region) throw inputError("A narrative evidence region is missing. Review the camera plan.", 409);
    const start = starts[index], end = index === narrative.length - 1 ? duration : starts[index + 1], payoff = beat.role === "payoff";
    const bounds = [start, ...passageCuts(aligned, start, end, pace), end];
    let current = region;
    for (let piece = 0; piece < bounds.length - 1; piece++) {
      const last = piece === bounds.length - 2;
      const pieceWords = aligned.filter(word => Number(word.start) >= bounds[piece] - 1e-6 && (last || Number(word.start) < bounds[piece + 1] - 1e-6));
      const { safe, zoom, x, y } = framingFor(current);
      let target: any = { focus_label: current.label, region_id: current.id, x, y, zoom }, instruction: string, transition = "continuous";
      const named = piece > 0 && !(payoff && last) ? namedRegion(pieceWords.map(word => word.word).join(" "), regions, current.id) : null;
      // The opening is a push already framed on the hook's evidence at 0.0 s; a
      // reframe would start on the whole artwork and spend the hook travelling.
      if (piece === 0 && beat.role === "turn" && shots.length && shots.at(-1).region_id !== current.id) {
        // The turn changes how the scene reads: cut to its evidence and push in.
        instruction = "slow_push"; transition = "hard_cut";
      } else if (piece === 0) instruction = index === 0 ? "slow_push" : payoff && bounds.length === 2 ? "hold" : "smooth_focus";
      else if (payoff && last && overview && overview.id !== current.id) {
        // The ending opens out to the whole painting, which also prepares a loop.
        target = { focus_label: overview.label, region_id: overview.id, x: overview.anchor_x ?? .5, y: overview.anchor_y ?? .5, zoom: 1 };
        instruction = "slow_pullback";
      } else if (named && boxShareInside(named, shownBox(current)) < .5 && !standsFor(current, named)) {
        // The named subject is not in the current frame, and the frame is not a
        // principal part of it, so the camera goes to it: across the painting,
        // or opening out from a small detail to the whole subject.
        const framing = framingFor(named);
        target = { focus_label: named.label, region_id: named.id, x: framing.x, y: framing.y, zoom: framing.zoom, from_region_id: current.id, subject_source: "spoken words" };
        instruction = "continuous_reframe";
        current = named;
      } else if (piece % 2 === 1 && safe / zoom >= 1.15) { target.zoom = Math.min(safe, zoom * 1.25); instruction = "slow_push"; }
      else if (zoom >= 1.3) { target.zoom = Math.max(1, zoom / 1.25); instruction = "slow_pullback"; }
      else instruction = "ambient_drift";
      shots.push({ start_seconds: bounds[piece], end_seconds: bounds[piece + 1], ...target, edit_instruction: instruction, transition,
        narrative_role: beat.role, evidence_claim_ids: beat.claim_ids, narration_excerpt: pieceWords.map(word => word.word).join(" ") || beat.excerpt,
        timing_source: "display-word alignment on adopted master",
        payoff_hold_seconds: payoff && last ? Math.max(0, duration - Number(aligned.at(-1).end)) : 0 });
    }
  });
  if (shots.some(b => !Number.isFinite(b.start_seconds) || !Number.isFinite(b.end_seconds) || b.end_seconds <= b.start_seconds)) throw inputError("Narrative camera has overlapping or empty shots. Review the word alignment.", 409);
  return shots;
}
