import { inputError } from "./studio-core.js";
const normal = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Use display-word alignment, never TTS passage durations, to place the evidence. */
export function alignNarrativeCamera(narrative: any[], words: any[], regions: any[], duration: number, format: string) {
  if (!Array.isArray(narrative) || !narrative.length || !words.length) throw inputError("Narrative camera needs aligned display words.");
  let offset = 0;
  const beats = narrative.map((beat, index) => {
    const tokens = beat.excerpt.trim().split(/\s+/), aligned = words.slice(offset, offset + tokens.length);
    if (aligned.length !== tokens.length || aligned.some((w, i) => normal(w.word) !== normal(tokens[i]))) throw inputError("Narrative excerpts changed after word alignment. Realign the current script.", 409);
    offset += tokens.length;
    const region = regions.find(r => r.id === beat.region_id);
    if (!region) throw inputError("A narrative evidence region is missing. Review the camera plan.", 409);
    const safe = Number(format === "horizontal" ? region.safe_zoom_horizontal : region.safe_zoom_vertical) || 1;
    const recommended = Number(format === "horizontal" ? region.recommended_zoom_horizontal : region.recommended_zoom_vertical) || safe;
    return { start_seconds: index === 0 ? 0 : Number(aligned[0].start), end_seconds: duration, focus_label: region.label, region_id: region.id,
      x: region.action_point_x ?? region.anchor_x ?? (Number(region.x) + Number(region.width) / 2),
      y: region.action_point_y ?? region.anchor_y ?? (Number(region.y) + Number(region.height) / 2),
      zoom: Math.max(1, Math.min(safe, recommended)), edit_instruction: beat.role === "payoff" ? "hold" : "smooth_focus",
      narrative_role: beat.role, evidence_claim_ids: beat.claim_ids, narration_excerpt: beat.excerpt,
      timing_source: "display-word alignment on adopted master", payoff_hold_seconds: beat.role === "payoff" ? Math.max(0, duration - Number(aligned.at(-1).end)) : 0 };
  });
  if (offset !== words.length) throw inputError("Narrative beats do not cover all aligned words.", 409);
  for (let i = 0; i < beats.length - 1; i++) beats[i].end_seconds = beats[i + 1].start_seconds;
  if (beats.some(b => !Number.isFinite(b.start_seconds) || !Number.isFinite(b.end_seconds) || b.end_seconds <= b.start_seconds)) throw inputError("Narrative camera has overlapping or empty shots. Review the word alignment.", 409);
  return beats;
}
