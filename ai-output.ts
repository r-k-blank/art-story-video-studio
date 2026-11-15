import { publishingSchema, publishingIssues } from "./publishing-copy.js";
const text = { type: "string" };
const number = { type: "number" };
const strings = { type: "array", items: text };
const object = (properties: Record<string, any>, required = Object.keys(properties)) => ({ type: "object", properties, required });
export const visionLimits = {
  subjects: 12, notableDetails: 6, observations: 6, details: 6, focalRegions: 18, actionRegions: 4,
  keywords: 5, requiredElements: 6, labelCharacters: 100, itemCharacters: 180,
  summaryCharacters: 600, reasonCharacters: 180,
} as const;
const shortText = { type: "string", description: `Concise text, at most ${visionLimits.itemCharacters} characters.` };
const shortList = (maxItems: number) => ({ type: "array", maxItems, items: shortText });
const region = {
  label: { type: "string", description: `Specific visible detail, at most ${visionLimits.labelCharacters} characters.` },
  x: number, y: number, width: number, height: number, anchor_x: number, anchor_y: number, kind: text,
  keywords: shortList(visionLimits.keywords),
  reason: { type: "string", description: `One brief reason, at most ${visionLimits.reasonCharacters} characters.` },
};
export const visionSchema = object({
  visible_subjects: shortList(visionLimits.subjects),
  // Story material: easily missed visible details that can carry a hook.
  notable_details: shortList(visionLimits.notableDetails),
  composition: { type: "string", description: `At most ${visionLimits.summaryCharacters} characters.` },
  palette_and_light: { type: "string", description: `At most ${visionLimits.summaryCharacters} characters.` },
  style_observations: shortList(visionLimits.observations), details_to_verify: shortList(visionLimits.details),
  focal_regions: { type: "array", maxItems: visionLimits.focalRegions, items: object(region) },
  action_regions: { type: "array", maxItems: visionLimits.actionRegions, items: object({ ...region, action_point_x: number, action_point_y: number, required_elements: shortList(visionLimits.requiredElements) }) },
});

// Enforce the same bounds for providers whose JSON mode does not enforce schemas.
export function visionAnalysisIssues(value: any): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["Expected a JSON object"];
  const issues: string[] = [];
  const checkText = (name: string, value: any, limit: number) => {
    if (typeof value !== "string" || value.length > limit) issues.push(`${name} must be text of at most ${limit} characters`);
  };
  const checkList = (name: string, items: any, limit: number, required = false) => {
    if (items === undefined && !required) return;
    if (!Array.isArray(items) || items.length > limit) issues.push(`${name} must be an array of at most ${limit} items`);
    else items.forEach((item: any, index: number) => checkText(`${name}[${index}]`, item, visionLimits.itemCharacters));
  };
  checkList("visible_subjects", value.visible_subjects, visionLimits.subjects, true);
  if (!value.visible_subjects?.length) issues.push("visible_subjects must contain at least one subject");
  checkText("composition", value.composition, visionLimits.summaryCharacters);
  if (typeof value.composition === "string" && value.composition.trim().length < 20) issues.push("composition must describe the visible arrangement");
  if (value.palette_and_light !== undefined) checkText("palette_and_light", value.palette_and_light, visionLimits.summaryCharacters);
  checkList("notable_details", value.notable_details, visionLimits.notableDetails);
  checkList("style_observations", value.style_observations, visionLimits.observations);
  checkList("details_to_verify", value.details_to_verify, visionLimits.details);
  let regionCount = 0;
  for (const [name, limit] of [["focal_regions", visionLimits.focalRegions], ["action_regions", visionLimits.actionRegions]] as const) {
    const regions = value[name];
    if (regions === undefined) continue;
    if (!Array.isArray(regions) || regions.length > limit) { issues.push(`${name} must be an array of at most ${limit} regions`); continue; }
    regionCount += regions.length;
    regions.forEach((region: any, index: number) => {
      const prefix = `${name}[${index}]`;
      checkText(`${prefix}.label`, region?.label, visionLimits.labelCharacters);
      const coordinate = (value: any) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
      if (!region || ![region.x, region.y, region.width, region.height].every(coordinate)
        || region.width <= 0.01 || region.height <= 0.01 || region.x + region.width > 1.001 || region.y + region.height > 1.001) issues.push(`${prefix} needs a valid normalized bounding box`);
      if (region?.reason !== undefined) checkText(`${prefix}.reason`, region.reason, visionLimits.reasonCharacters);
      checkList(`${prefix}.keywords`, region?.keywords, visionLimits.keywords);
      checkList(`${prefix}.required_elements`, region?.required_elements, visionLimits.requiredElements);
    });
  }
  if (!regionCount) issues.push("Supply at least one visible focal or action region");
  return issues.slice(0, 8);
}
export const assignmentsSchema = object({ assignments: { type: "array", items: object({ index: number, region_id: text, transition: text, reason: text }) } });
export const shotsSchema = object({ shots: { type: "array", items: object({
  start_seconds: number, end_seconds: number, region_id: text, from_region_id: text,
  shot_size: { type: "string", enum: ["wide", "medium", "close", "macro"] },
  motion: { type: "string", enum: ["hook_reveal", "slow_push", "micro_push", "ambient_drift", "continuous_reframe", "guided_pan", "action_track", "slow_pullback"] },
  transition: { type: "string", enum: ["continuous", "hard_cut"] }, reason: text,
}) } });
export const creativePackageSchema = object({
  script: text,
  recommended_seconds: number,
  duration_rationale: text,
  claims_used: strings,
  claims_to_verify: strings,
  claim_sources: { type: "array", items: object({ claim: text, source_url: text }) },
  visual_beats: { type: "array", minItems: 1, items: object({ start_seconds: number, end_seconds: number, focus_label: text, x: number, y: number, zoom: number, edit_instruction: text }) },
  music: object({ mood: text, tempo: text, instrumentation: text, mix_note: text, search_terms: strings }),
  metadata: publishingSchema,
});

export function creativePackageIssues(value: any): string[] {
  const issues: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["Expected a JSON object"];
  if (typeof value.script !== "string" || value.script.trim().split(/\s+/).length < 5) issues.push("script must contain at least five words");
  for (const [name, items] of Object.entries({ claims_used: value.claims_used, claims_to_verify: value.claims_to_verify, "metadata.hashtags": value.metadata?.hashtags, "music.search_terms": value.music?.search_terms })) {
    if (items !== undefined && (!Array.isArray(items) || items.some((item) => typeof item !== "string"))) issues.push(`${name} must be an array of strings`);
  }
  for (const key of ["music", "metadata"]) if (value[key] !== undefined && (!value[key] || typeof value[key] !== "object" || Array.isArray(value[key]))) issues.push(`${key} must be an object`);
  for (const key of ["title", "description"]) if (value.metadata?.[key] !== undefined && typeof value.metadata[key] !== "string") issues.push(`metadata.${key} must be text`);
  if (value.metadata?.title_alternatives !== undefined) issues.push(...publishingIssues(value.metadata).map((issue) => `metadata.${issue}`));
  if (!Array.isArray(value.visual_beats) || !value.visual_beats.length) issues.push("visual_beats must contain at least one camera shot");
  else value.visual_beats.forEach((beat: any, index: number) => {
    if (!beat || beat.start_seconds == null || beat.end_seconds == null || !Number.isFinite(Number(beat.start_seconds)) || !Number.isFinite(Number(beat.end_seconds)) || Number(beat.end_seconds) <= Number(beat.start_seconds)) issues.push(`visual_beats[${index}] needs numeric start_seconds and end_seconds with end > start`);
  });
  return issues.slice(0, 8);
}

export function safeAIError(error: any, secrets: (string | undefined)[] = []): string {
  let message = String(error?.message || error || "Unknown provider error");
  for (const secret of secrets.filter(Boolean)) message = message.split(secret!).join("[redacted]");
  message = message.replace(/(?:AIza[\w-]+|gsk_[\w-]+|sk-[\w-]+)/g, "[redacted]");
  return message.slice(0, 900);
}
