/** Shorts readiness: local, deterministic checks of the edit against common
 * short-form retention practice. Every threshold is an internal, editable
 * heuristic, not a platform rule, and no finding blocks the export.
 */
import { CAMERA_PACING, cameraPacing, fullViewShare } from "./camera-director.js";
import { resolveEnding } from "./ending-configuration.js";
import { resolveHeadline, resolveShorts } from "./shorts-preset.js";
import { captionSafeZone } from "./app/static/caption-layout.js";

export const RETENTION_LINT_VERSION = 1;
export const RETENTION_HEURISTICS = {
  label: "Internal heuristics from common short-form practice; not platform rules and not a prediction of reach.",
  first_word_seconds: .3, hook_sentence_seconds: 4.5, first_reward_seconds: 10, long_pause_seconds: .7,
  turn_window: [.4, .85] as const, payoff_hold_seconds: 1.5, tail_seconds: 1.5,
  content_id_minutes: 1, shorts_maximum_seconds: 180, long_short_seconds: 90,
};
export type Finding = { id: string; severity: "info" | "warning"; message: string; start_seconds?: number; end_seconds?: number };

const round = (value: number) => Math.round(value * 100) / 100;
const sentenceEnd = (word: string) => /[.!?]["'’”)]*$/u.test(word);
const tokens = (text: unknown) => String(text || "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/u).filter(word => word.length >= 4);

/** Visible top edge (0..1 of the frame) of a region during a beat. */
function regionTopInFrame(beat: any, region: any, share: { width: number; height: number } | null): number | null {
  if (!share || !region || !(Number(region.height) > 0)) return null;
  if (beat?.framing === "whole") {
    const fit = Math.min(1, share.width, share.height), paintingHeight = share.height > 0 ? fit / share.height : 1;
    return (1 - paintingHeight) / 2 + Number(region.y) * paintingHeight;
  }
  const zoom = Math.max(1, Number(beat?.zoom) || 1), visible = share.height / zoom;
  const top = Math.max(0, Math.min(1 - visible, (Number(beat?.y) || .5) - visible / 2));
  return (Number(region.y) - top) / visible;
}

const LOOP_STOP = new Set(["this", "that", "these", "those", "there", "here", "with", "from", "into", "what", "when", "where", "which", "while", "about",
  "again", "look", "looks", "looking", "back", "still", "every", "just", "only", "even", "then", "than", "have", "has", "been", "were", "would", "could",
  "nobody", "someone", "something", "everything", "painting", "picture", "scene", "your", "they", "their", "them"]);
const stem = (word: string) => word.slice(0, 5);
/** Whether the closing sentence points back to the hook (shared content word), or repeats it. */
export function loopLine(project: any, beats: any[] = project?.package?.visual_beats || []) {
  const sentences = String(project?.package?.script || "").replace(/\s+/gu, " ").match(/[^.!?]+[.!?]+["'’”)]*|[^.!?]+$/gu)?.map(s => s.trim()).filter(Boolean) || [];
  if (sentences.length < 2) return { missing: false, repeats: false, subject: null, start: null };
  const hook = sentences[0], last = sentences.at(-1)!;
  const region = (project?.analysis?.result?.regions || []).find((item: any) => item?.id === beats[0]?.region_id);
  const content = (text: unknown) => tokens(text).filter(word => !LOOP_STOP.has(word));
  const opening = new Set([...content(hook), ...content(region?.label)].map(stem));
  const normal = (text: string) => tokens(text).join(" ");
  const words = Array.isArray(project?.captions?.words) ? project.captions.words : [];
  const lastCount = last.split(/\s+/u).filter(Boolean).length;
  const start = words.length >= lastCount ? Number(words[words.length - lastCount]?.start) : NaN;
  return { repeats: normal(hook) === normal(last), missing: !content(last).some(word => opening.has(stem(word))),
    subject: region?.label ? String(region.label).slice(0, 60) : null, start: Number.isFinite(start) ? round(start) : null };
}

export function retentionLint(project: any, options: { passages?: { role: string; start: number; end: number }[]; useMusic?: boolean; burnCaptions?: boolean } = {}) {
  const findings: Finding[] = [], insufficient: string[] = [];
  const add = (finding: Finding) => findings.push(finding);
  const words = (Array.isArray(project?.captions?.words) ? project.captions.words : [])
    .map((word: any) => ({ word: String(word?.word ?? ""), start: Number(word?.start), end: Number(word?.end) }))
    .filter((word: any) => word.word && Number.isFinite(word.start) && Number.isFinite(word.end));
  const narration = Number(project?.audio_duration) || 0;
  const ending = resolveEnding(project), total = narration + ending.duration_seconds;
  const beats = Array.isArray(project?.package?.visual_beats) ? project.package.visual_beats : [];
  const passages = options.passages || [];
  const metrics: Record<string, number | null> = { narration_seconds: narration || null, total_seconds: narration ? round(total) : null,
    first_word_seconds: null, hook_sentence_seconds: null, longest_visual_gap_seconds: null, longest_pause_seconds: null, shots: beats.length };

  if (!narration) insufficient.push("Add the voice-over to measure timing.");
  if (!words.length) insufficient.push("Align the voice to measure the first word, the hook and pauses.");

  if (words.length) {
    const first = words[0].start;
    metrics.first_word_seconds = round(first);
    if (first > RETENTION_HEURISTICS.first_word_seconds) add({ id: "first_word_late", severity: "warning", start_seconds: 0, end_seconds: round(first),
      message: `The voice starts after ${first.toFixed(2)} s. Short-form viewers decide in the first second; trim the leading silence.` });
    const hookEnd = words.find((word: any) => sentenceEnd(word.word))?.end;
    if (Number.isFinite(hookEnd)) {
      metrics.hook_sentence_seconds = round(hookEnd);
      if (hookEnd > RETENTION_HEURISTICS.hook_sentence_seconds) add({ id: "hook_sentence_long", severity: "warning", start_seconds: 0, end_seconds: round(hookEnd),
        message: `The first sentence lasts until ${hookEnd.toFixed(1)} s. A hook that lands within about ${RETENTION_HEURISTICS.hook_sentence_seconds} s is easier to follow while scrolling.` });
    }
    let longest = 0, at = 0;
    for (let index = 1; index < words.length; index++) {
      const gap = words[index].start - words[index - 1].end;
      if (gap > longest) { longest = gap; at = words[index - 1].end; }
    }
    metrics.longest_pause_seconds = round(longest);
    if (longest > RETENTION_HEURISTICS.long_pause_seconds) add({ id: "long_pause", severity: "info", start_seconds: round(at), end_seconds: round(at + longest),
      message: `A ${longest.toFixed(1)} s pause in the narration. Keep it only if the picture rewards the wait.` });
    const tail = narration - words.at(-1).end;
    if (narration && tail > RETENTION_HEURISTICS.tail_seconds) add({ id: "silent_tail", severity: "warning", start_seconds: round(words.at(-1).end), end_seconds: round(narration),
      message: `${tail.toFixed(1)} s of silence follow the last word before the ending. Trim it so the loop or ending arrives on time.` });
    const identity = new Set([...tokens(project?.artist), ...tokens(project?.artwork_title)]);
    if (identity.size && !words.some((word: any) => identity.has(tokens(word.word)[0]))) add({ id: "identity_not_spoken", severity: "info",
      message: "Neither the artist nor the artwork title is spoken. Platforms transcribe speech for search; naming the work once (not in the hook) can help viewers find it." });
  }

  if (passages.length) {
    const reward = passages.find(passage => passage.role === "reward");
    if (reward && reward.start > RETENTION_HEURISTICS.first_reward_seconds) add({ id: "first_reward_late", severity: "warning", start_seconds: reward.start,
      message: `The first discovery starts at ${reward.start.toFixed(1)} s. Give the viewer something new within about ${RETENTION_HEURISTICS.first_reward_seconds} s.` });
    const turn = passages.find(passage => passage.role === "turn");
    if (turn && narration) {
      const position = turn.start / narration, [low, high] = RETENTION_HEURISTICS.turn_window;
      if (position < low || position > high) add({ id: "turn_position", severity: "info", start_seconds: turn.start,
        message: `The turn arrives at ${Math.round(position * 100)}% of the narration; it usually works best between ${low * 100}% and ${high * 100}%.` });
    }
    const payoff = passages.find(passage => passage.role === "payoff");
    if (payoff && payoff.end - payoff.start < RETENTION_HEURISTICS.payoff_hold_seconds) add({ id: "payoff_short", severity: "warning", start_seconds: payoff.start, end_seconds: payoff.end,
      message: "The payoff is very short. Hold the answer on screen long enough to see the evidence." });
  }

  if (beats.length && narration) {
    const pace = CAMERA_PACING[cameraPacing(project?.editing_settings?.camera_pacing)];
    // Spotlights, indicators and split screens are visual events too; a split screen
    // slides in and is never counted as an abrupt cut.
    const layers = project?.visual_layers ? [...(project.visual_layers.indicators || []), ...(project.visual_layers.splits || [])] : [];
    const effects = [...(project?.package?.visual_effects || []), ...layers].map((effect: any) => Number(effect?.start_seconds)).filter(Number.isFinite);
    const events = [...new Set([0, ...beats.map((beat: any) => Number(beat.start_seconds)), ...effects].filter(Number.isFinite))].sort((a, b) => a - b);
    events.push(narration);
    let longest = 0, at = 0;
    for (let index = 1; index < events.length; index++) if (events[index] - events[index - 1] > longest) { longest = events[index] - events[index - 1]; at = events[index - 1]; }
    metrics.longest_visual_gap_seconds = round(longest);
    if (longest > pace.max * 1.25) add({ id: "static_stretch", severity: "warning", start_seconds: round(at), end_seconds: round(at + longest),
      message: `${longest.toFixed(1)} s pass without a new framing or accent. Split the shot at a spoken detail or add a visual change.` });
    const whole = beats.filter((beat: any) => beat.framing === "whole");
    if (resolveShorts(project).whole_painting.reveal && !whole.length && (fullViewShare(project?.analysis?.result?.image_dimensions, project?.format || "vertical")?.width ?? 1) < .97)
      add({ id: "whole_never_shown", severity: "info", message: "The vertical frame never shows the whole painting. Regenerate the camera plan to add the whole-painting reveal at the payoff." });
  }

  if (ending.mode === "art_minds") add({ id: "ending_card", severity: "info", start_seconds: round(narration), end_seconds: round(total),
    message: "The 3-second Art Minds card follows the narration. A return to the opening keeps the loop; compare both if you test endings." });
  if (ending.mode === "loop") {
    const loop = loopLine(project, beats);
    if (loop.repeats) add({ id: "loop_line_repeats_hook", severity: "warning", start_seconds: loop.start ?? undefined,
      message: "The last line repeats the hook word for word. In a loop the hook plays again a second later; end on a short line that points back to it instead." });
    else if (loop.missing) add({ id: "loop_line_missing", severity: "info", start_seconds: loop.start ?? undefined,
      message: `The last line does not point back to the opening subject${loop.subject ? ` (${loop.subject})` : ""}. The clip restarts there; a short closing line that sends the eye back makes the restart feel intended.` });
  }

  if (total > RETENTION_HEURISTICS.shorts_maximum_seconds) add({ id: "too_long_for_shorts", severity: "warning",
    message: `The export lasts ${total.toFixed(0)} s; YouTube classifies vertical videos up to 3 minutes as Shorts.` });
  else if (total > RETENTION_HEURISTICS.long_short_seconds) add({ id: "long_short", severity: "info", message: `At ${total.toFixed(0)} s this is a long Short. The shortest version that still delivers the answer is usually easier to finish.` });
  const music = options.useMusic !== false && Boolean(project?.music_filename);
  if (music && total > RETENTION_HEURISTICS.content_id_minutes * 60) {
    const record = (project?.presentation?.assets || []).find((asset: any) => asset?.role === "music" && asset?.filename === project.music_filename);
    add({ id: "content_id_risk", severity: record?.rights_confirmed === true ? "info" : "warning",
      message: "YouTube blocks a Short longer than one minute while it has an active Content ID claim. Use music you are sure is claim-free, or keep the clip under a minute." });
  }
  if (options.burnCaptions === false) add({ id: "captions_off", severity: "warning", message: "Captions are not burned in. Many viewers scroll with the sound off." });

  const headline = resolveHeadline(project, passages);
  const shorts = resolveShorts(project);
  if (shorts.enabled && shorts.headline.mode !== "off" && !headline) add({ id: "headline_missing", severity: "info",
    message: "The on-screen headline is on, but there is no valid text yet. Write one or save a publishing title of up to 8 words." });
  if (headline && beats.length) {
    const share = fullViewShare(project?.analysis?.result?.image_dimensions, project?.format || "vertical");
    const region = (project?.analysis?.result?.regions || []).find((item: any) => item?.id === beats[0]?.region_id);
    const top = regionTopInFrame(beats[0], region, share), safe = captionSafeZone(project?.presentation?.captions?.safe_zone);
    const band = (safe.preset === "legacy" ? .13 : Number(safe.top)) + .09;
    if (top !== null && top < band) add({ id: "headline_covers_hook", severity: "warning", start_seconds: headline.start, end_seconds: headline.end,
      message: "The headline may cover the top of the opening subject. Shorten the headline, or frame the opening slightly lower." });
  }

  const order = { warning: 0, info: 1 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || (a.start_seconds ?? 0) - (b.start_seconds ?? 0));
  return { version: RETENTION_LINT_VERSION, heuristic: RETENTION_HEURISTICS.label, findings, metrics, insufficient,
    summary: { warnings: findings.filter(f => f.severity === "warning").length, notes: findings.filter(f => f.severity === "info").length } };
}
