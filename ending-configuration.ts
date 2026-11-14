import { inputError } from "./studio-core.js";
export type EndingMode = "art_minds" | "signature" | "loop" | "none";
export type EndingSettings = { mode: EndingMode; duration_seconds: number; channel: string };
const modes = new Set<EndingMode>(["art_minds", "signature", "loop", "none"]);
export function validateEndingSettings(value: any): EndingSettings {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["mode", "duration_seconds", "channel"].includes(k))
    || !modes.has(value.mode)) throw inputError("Choose an Art Minds ending, a signature, a return to the opening or no ending.");
  const duration = value.mode === "none" ? 0 : value.mode === "art_minds" ? 3 : Number(value.duration_seconds ?? 1.5);
  if (!Number.isFinite(duration) || (value.mode !== "none" && (duration < 1 || duration > 3))) throw inputError("A signature or return to the opening lasts 1–3 seconds after the narration.");
  const channel = value.channel ?? "ART MINDS";
  if (typeof channel !== "string" || !channel.trim() || Array.from(channel).length > 60 || /[\x00-\x1f]/u.test(channel)) throw inputError("Use a short channel signature.");
  return { mode: value.mode, duration_seconds: duration, channel: channel.trim() };
}
/** Absent settings preserve the exact existing 3-second Art Minds ending. */
export function resolveEnding(project: any, options: any = {}) {
  const saved = project.presentation?.ending;
  const supplied = options.ending ?? saved;
  const legacyEnabled = options.add_outro !== undefined ? options.add_outro !== false : project.outro_settings?.enabled !== false;
  const settings = supplied ? validateEndingSettings(supplied) : { mode: legacyEnabled ? "art_minds" as const : "none" as const,
    duration_seconds: legacyEnabled ? 3 : 0, channel: "ART MINDS" };
  const enabled = settings.mode !== "none";
  return { ...settings, enabled, renderer: { enabled, mode: settings.mode, duration: settings.duration_seconds,
    channel: settings.channel, title: String(project.artwork_title || "Untitled").slice(0, 300), artist: String(project.artist || "Unknown artist").slice(0, 300) } };
}
