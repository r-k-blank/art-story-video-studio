import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
import type { VoiceEngine, VoicePlan, VoiceProfile } from "./voice-provider.js";
import { NARRATIVE_ROLES, type NarrativeRole } from "./story-schemas.js";

export const JOSEFF_VOICE_ID = "664d5833-ce69-44d0-bbab-35e0771f2987";
export const VOICE_DIRECTION_VERSION = 1;
export const APPROVED_VOICE_PRESETS: Readonly<Record<string, VoiceEngine>> = Object.freeze({
  index_calm: "indextts", index_tense_subtle: "indextts", index_tense_clear: "indextts",
  cosy_tense_subtle: "cosyvoice", cosy_angry: "cosyvoice",
});
export const VOICE_DIRECTION_PROFILES = Object.freeze([
  { id: "documentary_v1", version: 1, label: "Documentary", description: "A stable delivery with a few restrained narrative accents.", voice_id: null, perceptual_approval: "requires-human-comparison" },
  { id: "joseff_documentary_v1", version: 1, label: "Joseff documentary", description: "Joseff, a calm IndexTTS baseline and restrained accents. Human calibration is recorded separately.", voice_id: JOSEFF_VOICE_ID, perceptual_approval: "requires-human-comparison" },
  { id: "calm_v1", version: 1, label: "Calm baseline", description: "Stable IndexTTS calm delivery for a controlled comparison.", voice_id: null, perceptual_approval: "requires-human-comparison" },
] as const);
export type DirectionIntensity = "calm" | "restrained" | "clear";
/** The saved voice is used as MyVoice delivers it: native calm preset, 1.00x,
 * 200 ms. Emotional accents are added only when an intensity is chosen.
 */
export const DEFAULT_DIRECTION_INTENSITY: DirectionIntensity = "calm";
export type NarrativeVoiceBeat = { role: NarrativeRole; excerpt: string };
export type DirectionOverride = { paragraph_id: string; preset: string; speed?: number; performed_anger?: boolean };
export type VoiceDirection = {
  version: 1; compiler: "studio-narrative-v1"; profile_id: string; profile_version: 1;
  intensity: DirectionIntensity; speed: number; pause_ms: 200 | 280 | 360; catalog_sha256: string; source_text_sha256: string;
  canonical_passages_sha256: string; offset_unit: "utf16"; story_alignment: "exact" | "unavailable";
  engine_policy: "same-engine"; perceptual_approval: "requires-human-comparison";
  notes: string[]; passages: { paragraph_id: string; start: number; end: number; roles: string[]; preset: string; source: "baseline" | "narrative" | "explicit-override"; reason: string }[];
};
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const invalid = (message: string): never => { throw inputError(message); };
const strictObject = (value: any, fields: string[]) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));

export function validateDirectionCatalog(profiles: VoiceProfile[], catalogSHA256: string): void {
  if (!/^[a-f0-9]{64}$/.test(catalogSHA256) || !Array.isArray(profiles) || profiles.length !== 5
    || new Set(profiles.map(row => row.id)).size !== 5
    || profiles.some(row => APPROVED_VOICE_PRESETS[row.id] !== row.engine)) {
    invalid("The native voice preset catalog changed. Check MyVoice and prepare a new plan.");
  }
}

/** The canonical plan MUST be the fresh result of MyVoiceProvider.plan(). The
 * compiler never implements a second splitter and accepts no replacement text,
 * paragraph IDs or boundaries. Native validate_plan remains the final guard.
 */
export function compileVoiceDirection(input: {
  text: string; canonicalPlan: VoicePlan; profiles: VoiceProfile[]; catalog_sha256: string;
  beats?: NarrativeVoiceBeat[]; profile_id?: string; intensity?: DirectionIntensity; speed?: number; pause_ms?: number; overrides?: DirectionOverride[];
}): { plan: VoicePlan; direction: VoiceDirection } {
  validateDirectionCatalog(input.profiles, input.catalog_sha256);
  const { text, canonicalPlan } = input;
  if (typeof text !== "string" || !text.trim() || text !== text.trim() || Array.from(text).length > 2000
    || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)
    || canonicalPlan?.version !== 2 || !["indextts", "cosyvoice"].includes(canonicalPlan.engine)
    || !Array.isArray(canonicalPlan.paragraphs) || canonicalPlan.paragraphs.length < 1 || canonicalPlan.paragraphs.length > 24) {
    invalid("Use the complete approved text and its native canonical voice plan.");
  }
  const profile = VOICE_DIRECTION_PROFILES.find(row => row.id === (input.profile_id ?? "documentary_v1"));
  if (!profile) invalid("Choose a supported versioned voice direction profile.");
  const intensity = input.intensity ?? DEFAULT_DIRECTION_INTENSITY;
  if (!["calm", "restrained", "clear"].includes(intensity)) invalid("Choose calm, restrained or clear voice intensity.");
  const speed = input.speed ?? 1, pause_ms = input.pause_ms ?? 200;
  if (!Number.isFinite(speed) || speed < .9 || speed > 1.1 || ![200, 280, 360].includes(pause_ms)) invalid("Choose a small pace adjustment and a supported pause between narration passages.");
  if (profile.voice_id && canonicalPlan.paragraphs.some(row => row.voice_id !== profile.voice_id)) invalid("The Joseff profile requires the saved Joseff voice. It will not substitute another voice.");
  if (profile.id === "calm_v1" && canonicalPlan.engine !== "indextts") invalid("The calm baseline uses the native IndexTTS calm preset. CosyVoice has no native calm preset in this catalog.");
  let cursor = 0;
  const voice = canonicalPlan.paragraphs[0].voice_id;
  const spans = canonicalPlan.paragraphs.map((row, index) => {
    if (row.id !== `p${index + 1}` || typeof row.text !== "string" || !row.text.trim() || row.text !== row.text.trim()
      || row.engine !== canonicalPlan.engine || APPROVED_VOICE_PRESETS[row.preset] !== row.engine || row.voice_id !== voice
      || !Number.isInteger(row.seed) || row.seed < 0 || row.seed > 2 ** 31 - 1 || !Number.isFinite(row.speed) || row.speed < .75 || row.speed > 1.25) invalid("The native canonical passage plan is inconsistent.");
    const start = text.indexOf(row.text, cursor);
    if (start < cursor || !/^\s*$/.test(text.slice(cursor, start))) invalid("Canonical passages must preserve the exact approved text and order.");
    cursor = start + row.text.length;
    return { start, end: cursor };
  });
  if (!/^\s*$/.test(text.slice(cursor))) invalid("Canonical passages must include the entire approved text.");

  if (input.beats !== undefined && (!Array.isArray(input.beats) || input.beats.length > 100)) invalid("Narrative voice beats are invalid.");
  for (const beat of input.beats ?? []) {
    if (!beat || !(NARRATIVE_ROLES as readonly string[]).includes(beat.role) || typeof beat.excerpt !== "string" || !beat.excerpt.trim()) invalid("Narrative voice beats must contain an exact script excerpt and supported role.");
  }
  // Story beats can only add accents. A calm delivery uses none, so beats left
  // over from before a manual script edit never direct it and never block it.
  const accentsRequested = profile.id !== "calm_v1" && intensity !== "calm";
  let beatCursor = 0, mismatch: "" | "order" | "coverage" = "";
  let beats: { role: NarrativeVoiceBeat["role"]; start: number; end: number }[] = [];
  for (const beat of input.beats ?? []) {
    const start = text.indexOf(beat.excerpt, beatCursor);
    if (start < beatCursor || !/^\s*$/.test(text.slice(beatCursor, start))) { mismatch = "order"; break; }
    beatCursor = start + beat.excerpt.length;
    beats.push({ role: beat.role, start, end: beatCursor });
  }
  if (!mismatch && beats.length && !/^\s*$/.test(text.slice(beatCursor))) mismatch = "coverage";
  if (mismatch && accentsRequested) {
    invalid(mismatch === "order" ? "The narrative beats no longer match this script. Refresh the story or choose calm intensity."
      : "The narrative beats do not cover this exact script. Refresh the story or choose calm intensity.");
  }
  if (mismatch) beats = [];
  const overrides = input.overrides ?? [];
  if (!Array.isArray(overrides) || overrides.length > 24) invalid("Use at most 24 passage overrides.");
  const seen = new Set<string>();
  for (const row of overrides) {
    if (!strictObject(row, ["paragraph_id", "preset", "speed", "performed_anger"]) || seen.has(row.paragraph_id)
      || !canonicalPlan.paragraphs.some(passage => passage.id === row.paragraph_id)
      || APPROVED_VOICE_PRESETS[row.preset] !== canonicalPlan.engine
      || (row.speed !== undefined && (!Number.isFinite(row.speed) || row.speed < .9 || row.speed > 1.1))
      || (row.performed_anger !== undefined && typeof row.performed_anger !== "boolean")) invalid("Passage overrides must use an existing canonical passage, the selected engine and a small speed adjustment (0.9–1.1).");
    if (row.preset === "cosy_angry" && row.performed_anger !== true) invalid("Anger requires an explicit performed-anger choice and a separate listening comparison.");
    seen.add(row.paragraph_id);
  }
  const maximumAccents = Math.max(1, Math.floor(spans.length / 3));
  let accents = 0;
  const passages: VoiceDirection["passages"] = [];
  const paragraphs = canonicalPlan.paragraphs.map((row, index) => {
    const span = spans[index], roles = [...new Set(beats.filter(beat => beat.start < span.end && beat.end > span.start).map(beat => beat.role))];
    let preset = row.engine === "indextts" ? "index_calm" : "cosy_tense_subtle";
    let reason = row.engine === "indextts" ? "Stable calm baseline; preserve identity and clarity." : "Stable native CosyVoice delivery; this catalog has no calm CosyVoice preset.";
    let source: "baseline" | "narrative" | "explicit-override" = "baseline";
    // Historical conflict is not an instruction to perform anger. Negated
    // threats stay calm, and a passage containing the payoff gets room to land.
    const negatedThreat = /\b(?:no|not|never|without|isn['’]t|wasn['’]t)\b[^.!?]{0,65}\b(?:danger|threat|violent|violence|anger|angry|attack|risk|fear|afraid|conflict)\b/i.test(row.text);
    if (profile.id !== "calm_v1" && intensity !== "calm" && row.engine === "indextts" && !negatedThreat
      && !roles.includes("payoff") && !roles.includes("context") && roles.some(role => role === "hook" || role === "detail" || role === "turn") && accents < maximumAccents) {
      const urgent = /\b(?:look closely|look at|notice|watch|hidden|unexpected|reveals?|secret|disappears?)\b/i.test(row.text);
      preset = intensity === "clear" && urgent ? "index_tense_clear" : "index_tense_subtle";
      reason = `Restrained ${roles.includes("hook") ? "opening" : roles.includes("turn") ? "turn" : "detail"} accent grounded in an exact narrative beat; return to the stable baseline.`;
      source = "narrative"; accents++;
    }
    const override = overrides.find(value => value.paragraph_id === row.id);
    if (override) { preset = override.preset; source = "explicit-override"; reason = override.preset === "cosy_angry" ? "Explicit performed-anger choice; requires separate human listening validation." : "Explicit native preset choice; preserve the canonical passage and selected voice."; }
    passages.push({ paragraph_id: row.id, ...span, roles, preset, source, reason });
    return { ...row, preset, reason, speed: override?.speed ?? speed };
  });
  const direction: VoiceDirection = { version: 1, compiler: "studio-narrative-v1", profile_id: profile.id, profile_version: 1, intensity, speed, pause_ms: pause_ms as 200 | 280 | 360,
    catalog_sha256: input.catalog_sha256, source_text_sha256: hash(text), canonical_passages_sha256: hash(JSON.stringify(canonicalPlan.paragraphs.map(row => ({ id: row.id, text: row.text })))),
    offset_unit: "utf16", story_alignment: beats.length ? "exact" : "unavailable", engine_policy: "same-engine", perceptual_approval: "requires-human-comparison",
    notes: ["Direction changes native performance controls only. Text, reference, passage order and seeds stay fixed.", "Human comparison is required to judge identity, clarity, naturalness, continuity and emotional fit.",
      `Narration pace ${speed.toFixed(2)}x with ${pause_ms} ms between canonical passages; sentence text and punctuation stay unchanged.`,
      ...(beats.length ? [] : [mismatch ? "The story beats belong to an earlier version of this script; the calm delivery does not use them."
        : "Exact narrative beats are unavailable; the compiler keeps a stable baseline."]),
      ...(canonicalPlan.engine === "cosyvoice" ? ["CosyVoice has no approved calm preset; no invented calm or warm control is sent."] : [])], passages };
  return { plan: { ...canonicalPlan, mode: "suggested", source: "rules", note: "Studio narrative direction on the native canonical passages. Audition before adoption.", paragraphs }, direction };
}
