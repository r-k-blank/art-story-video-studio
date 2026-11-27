/** Deterministic camera polish for the Shorts preset: the payoff ends on the
 * whole painting. In a 9:16 frame a near-square painting is otherwise never
 * seen complete, because zoom 1 fills the frame and crops its sides.
 */
import { containZoom } from "./camera-director.js";
import { resolveShorts } from "./shorts-preset.js";

/** Whole-painting shots stay a short, final moment of the clip. */
export const WHOLE_REVEAL = { minimumSeconds: 1.6, preferredShare: .18, maximumShare: .2, minimumGain: .97 } as const;
const round = (value: number) => Math.round(value * 100) / 100;

export function applyWholeReveal(beats: any[], project: any): { beats: any[]; applied: boolean; reason: string } {
  const cleared = (Array.isArray(beats) ? beats : []).map(beat => { const { framing, ...rest } = beat || {}; return rest; });
  const settings = resolveShorts(project);
  if (!settings.enabled || !settings.whole_painting.reveal) return { beats: cleared, applied: false, reason: "The Shorts whole-painting reveal is off." };
  const zoom = containZoom(project?.analysis?.result?.image_dimensions, project?.format || "vertical");
  if (zoom === null) return { beats: cleared, applied: false, reason: "The image dimensions are unknown." };
  if (zoom >= WHOLE_REVEAL.minimumGain) return { beats: cleared, applied: false, reason: "The output already shows almost the whole painting." };
  if (cleared.length < 2) return { beats: cleared, applied: false, reason: "The plan has no shot after the opening to reveal the whole painting." };
  const last = cleared.at(-1), start = Number(last.start_seconds), end = Number(last.end_seconds);
  const duration = Number(cleared.at(-1)?.end_seconds) || 0;
  if (!(end - start >= WHOLE_REVEAL.minimumSeconds) || !(duration > 0)) return { beats: cleared, applied: false, reason: "The final shot is too short to reveal the whole painting." };
  const length = Math.min(end - start, Math.max(WHOLE_REVEAL.minimumSeconds, duration * WHOLE_REVEAL.preferredShare));
  const whole = { ...last, framing: "whole", x: .5, y: .5, zoom: 1, edit_instruction: "slow_pullback", focus_label: "The whole painting",
    framing_intent: "whole", whole_reveal_source: "shorts-preset" };
  if (end - start <= duration * WHOLE_REVEAL.maximumShare || end - start - length < WHOLE_REVEAL.minimumSeconds) {
    return { beats: [...cleared.slice(0, -1), { ...whole, transition: last.transition === "hard_cut" ? "hard_cut" : "continuous" }], applied: true, reason: "The final shot opens to the whole painting." };
  }
  // A long final shot keeps its subject first, then opens without a cut.
  const split = round(end - length);
  return { beats: [...cleared.slice(0, -1), { ...last, end_seconds: split }, { ...whole, start_seconds: split, end_seconds: end, transition: "continuous" }],
    applied: true, reason: "The end of the final shot opens to the whole painting." };
}
