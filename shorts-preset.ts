/** The Shorts / Reels / TikTok preset: an explicit, versioned set of
 * presentation choices. Projects without it keep their existing rendering.
 */
import { inputError } from "./studio-core.js";

export const SHORTS_PRESET_VERSION = 1;
export const HEADLINE_MODES = ["off", "intro", "until_turn"] as const;
export type HeadlineMode = typeof HEADLINE_MODES[number];
export const WHOLE_BACKDROPS = ["blurred", "matte"] as const;
export type WholeBackdrop = typeof WHOLE_BACKDROPS[number];
export type ShortsSettings = {
  version: typeof SHORTS_PRESET_VERSION; enabled: boolean;
  headline: { mode: HeadlineMode; text: string | null };
  captions: { emphasis: boolean };
  whole_painting: { reveal: boolean; backdrop: WholeBackdrop };
  /** Series badge ("FIND IT · #4"), drawn as a small kicker line above the
   * headline. Absent = no badge, and every output stays as before. */
  badge?: SeriesBadge;
};
export type SeriesBadge = { text: string; episode: number | null };

export const HEADLINE_LIMITS = { minWords: 2, maxWords: 8, maxCharacters: 48 } as const;
const CLICKBAIT = /\b(you won'?t believe|mind[- ]?blowing|jaw[- ]?dropping|shocking|insane|must see|gone wrong)\b/i;
const UNSUPPORTED_MYSTERY = /\b(secret|hidden meaning|nobody (knows|notices)|mystery)\b/i;

/** Faults in the on-screen headline (or, with other limits, the cover text);
 * each message is shown to the editor. */
export function headlineIssues(value: unknown, options: { limits?: { minWords: number; maxWords: number; maxCharacters: number }; label?: string } = {}): string[] {
  const limits = options.limits || HEADLINE_LIMITS, label = options.label || "on-screen headline";
  if (typeof value !== "string") return [`Write the ${label} as text.`];
  const text = value.trim(), words = text.split(/\s+/u).filter(Boolean), issues: string[] = [];
  if (words.length < limits.minWords || words.length > limits.maxWords) issues.push(`Use ${limits.minWords}–${limits.maxWords} words in the ${label}.`);
  if (Array.from(text).length > limits.maxCharacters) issues.push(`Keep the ${label} under ${limits.maxCharacters} characters so it stays readable on a phone.`);
  if (/[\x00-\x1f{}<>\\]/u.test(text)) issues.push(`Remove control characters, braces, angle brackets and backslashes from the ${label}.`);
  if (/\p{Extended_Pictographic}/u.test(text)) issues.push(`Remove emoji from the ${label}.`);
  if (/(^|\s)[#@]\w|https?:\/\//iu.test(text)) issues.push(`Remove hashtags, mentions and links from the ${label}.`);
  if (CLICKBAIT.test(text)) issues.push(`Remove clickbait wording from the ${label}.`);
  if (UNSUPPORTED_MYSTERY.test(text)) issues.push(`Avoid "secret", "mystery" or "hidden meaning" in the ${label} unless the narration itself says so.`);
  if (words.length >= 3 && text === text.toUpperCase() && /\p{L}/u.test(text)) issues.push(`Write the ${label} in sentence case; all capitals are harder to read.`);
  return issues;
}

export const BADGE_LIMITS = { maxWords: 3, maxCharacters: 18, maxEpisode: 999 } as const;
/** Faults in a series badge: a short series name, letters and digits only. */
export function badgeIssues(text: unknown): string[] {
  if (typeof text !== "string" || !text.trim()) return ["Write the series badge as text."];
  const value = text.trim(), issues: string[] = [];
  if (value.split(/\s+/u).length > BADGE_LIMITS.maxWords || Array.from(value).length > BADGE_LIMITS.maxCharacters)
    issues.push(`Keep the series badge to ${BADGE_LIMITS.maxWords} words and ${BADGE_LIMITS.maxCharacters} characters.`);
  if (!/^[\p{L}\p{N}][\p{L}\p{N} &'’-]*$/u.test(value)) issues.push("Use only letters, digits, spaces, apostrophes, hyphens and & in the series badge.");
  return issues;
}
/** The kicker line drawn above the headline, e.g. "FIND IT · #4". */
export const badgeText = (badge: SeriesBadge) => `${badge.text.toLocaleUpperCase("en")}${badge.episode ? ` · #${badge.episode}` : ""}`;

const DISABLED: ShortsSettings = { version: SHORTS_PRESET_VERSION, enabled: false, headline: { mode: "off", text: null },
  captions: { emphasis: false }, whole_painting: { reveal: false, backdrop: "blurred" } };
const strictObject = (value: any, keys: string[], message: string) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw inputError(message);
  return value;
};

export function validateShortsSettings(value: any): ShortsSettings {
  strictObject(value, ["version", "enabled", "headline", "captions", "whole_painting", "badge"], "The Shorts preset has unsupported fields.");
  if (value.version !== undefined && value.version !== SHORTS_PRESET_VERSION) throw inputError("This Shorts preset version is not supported.");
  if (typeof value.enabled !== "boolean") throw inputError("Choose whether the Shorts preset is enabled.");
  const headline = strictObject(value.headline ?? { mode: "off", text: null }, ["mode", "text"], "The headline settings have unsupported fields.");
  if (!HEADLINE_MODES.includes(headline.mode)) throw inputError("Choose no headline, an opening headline or a headline until the turn.");
  let text: string | null = null;
  if (headline.text !== undefined && headline.text !== null && String(headline.text).trim()) {
    const issues = headlineIssues(headline.text);
    if (issues.length) throw inputError(issues.join(" "));
    text = String(headline.text).trim();
  }
  const captions = strictObject(value.captions ?? { emphasis: false }, ["emphasis"], "The Shorts caption settings have unsupported fields.");
  if (typeof captions.emphasis !== "boolean") throw inputError("Choose whether captions emphasise key words.");
  const whole = strictObject(value.whole_painting ?? { reveal: false, backdrop: "blurred" }, ["reveal", "backdrop"], "The whole-painting settings have unsupported fields.");
  if (typeof whole.reveal !== "boolean" || !WHOLE_BACKDROPS.includes(whole.backdrop ?? "blurred")) throw inputError("Choose whether to reveal the whole painting and a blurred or matte backdrop.");
  const result: ShortsSettings = { version: SHORTS_PRESET_VERSION, enabled: value.enabled, headline: { mode: headline.mode, text },
    captions: { emphasis: captions.emphasis }, whole_painting: { reveal: whole.reveal, backdrop: whole.backdrop ?? "blurred" } };
  if (value.badge !== undefined && value.badge !== null) {
    const badge = strictObject(value.badge, ["text", "episode"], "The series badge has unsupported fields.");
    const issues = badgeIssues(badge.text);
    if (issues.length) throw inputError(issues.join(" "));
    const episode = badge.episode ?? null;
    if (episode !== null && !(Number.isInteger(episode) && episode >= 1 && episode <= BADGE_LIMITS.maxEpisode)) throw inputError(`The episode number is a whole number from 1 to ${BADGE_LIMITS.maxEpisode}.`);
    result.badge = { text: String(badge.text).trim(), episode };
  }
  return result;
}

/** Saved settings, or the disabled preset for projects created before it existed. */
export function resolveShorts(project: any): ShortsSettings {
  const saved = project?.presentation?.shorts;
  if (!saved) return structuredClone(DISABLED);
  try { return validateShortsSettings(saved); } catch { return structuredClone(DISABLED); }
}

/** Presentation choices applied to a new project when the editor opts in. */
export function shortsPresetPresentation() {
  return {
    version: 1,
    shorts: { version: SHORTS_PRESET_VERSION, enabled: true, headline: { mode: "intro" as HeadlineMode, text: null },
      captions: { emphasis: true }, whole_painting: { reveal: true, backdrop: "blurred" as WholeBackdrop } },
    ending: { mode: "loop", duration_seconds: 1.5, channel: "ART MINDS" },
    captions: { safe_zone: { preset: "universal_vertical" }, keywords: [] },
    sound: { motion_sfx: "subtle", loudness_preset: "mobile", music_sync: "beats" },
    // Indicators and comparisons are planned locally and verified; parallax stays an explicit experiment.
    visual: { version: 1, indicators: "auto" as const, split_screen: "auto" as const, parallax: "off" as const, disabled: [] as string[] },
  };
}

/** A Shorts draft aims for a short, densely paced clip. */
export const SHORTS_DRAFT = { minSeconds: 30, maxSeconds: 45, pacing: "detailed" } as const;
/** Applies the preset to a production-run snapshot (never to the source
 * project). Existing music, assets and keyword choices are kept; an AutoDraft
 * also gets a 30–45 s target and detailed camera pacing.
 */
export function applyShortsDraft(snapshot: any, mode: string) {
  if (snapshot?.format === "horizontal") throw inputError("The Shorts preset needs a vertical project.");
  const preset = shortsPresetPresentation(), current = snapshot.presentation || {};
  snapshot.presentation = { ...current, version: 1, shorts: preset.shorts, ending: preset.ending,
    captions: { ...(current.captions || {}), safe_zone: preset.captions.safe_zone, keywords: Array.isArray(current.captions?.keywords) ? current.captions.keywords : [] },
    sound: { ...(current.sound || {}), motion_sfx: current.sound?.motion_sfx || preset.sound.motion_sfx,
      loudness_preset: current.sound?.loudness_preset || preset.sound.loudness_preset, music_sync: current.sound?.music_sync || preset.sound.music_sync },
    visual: current.visual || preset.visual };
  if (mode === "auto-draft") {
    const requested = Number(snapshot.requested_seconds) || SHORTS_DRAFT.minSeconds;
    snapshot.requested_seconds = Math.min(SHORTS_DRAFT.maxSeconds, Math.max(SHORTS_DRAFT.minSeconds, requested));
    snapshot.editing_settings = { ...(snapshot.editing_settings || {}), camera_pacing: SHORTS_DRAFT.pacing };
  }
  return snapshot;
}

const sentenceEnd = (word: string) => /[.!?]["'’”)]*$/u.test(word);
/** The headline shown over the opening, with its exact time window, or null. */
export function resolveHeadline(project: any, passages: { role: string; start: number }[] = []) {
  const settings = resolveShorts(project);
  if (!settings.enabled || settings.headline.mode === "off") return null;
  const title = String(project?.package?.metadata?.title || "").trim();
  const text = settings.headline.text || (title && !headlineIssues(title).length ? title : null);
  if (!text) return null;
  const duration = Number(project?.audio_duration || project?.requested_seconds || 0);
  if (!(duration > 0)) return null;
  const words = Array.isArray(project?.captions?.words) ? project.captions.words : [];
  const firstSentence = words.find((word: any) => sentenceEnd(String(word?.word ?? "")));
  const hookEnd = Number(firstSentence?.end);
  let end = Number.isFinite(hookEnd) ? hookEnd + .3 : 3.2;
  end = Math.max(2, Math.min(5.5, end));
  if (settings.headline.mode === "until_turn") {
    const turn = passages.find(passage => passage.role === "turn")?.start;
    end = Number.isFinite(turn) && turn! > end ? turn! : Math.max(end, duration * .4);
  }
  const result: { text: string; mode: HeadlineMode; start: number; end: number; source: "editor" | "publishing-title"; kicker?: string } = {
    text, mode: settings.headline.mode, start: 0, end: Math.round(Math.min(duration, end) * 100) / 100,
    source: settings.headline.text ? "editor" : "publishing-title" };
  // The series badge rides with the headline (same window and fade); without a headline there is no badge.
  if (settings.badge) result.kicker = badgeText(settings.badge);
  return result;
}
