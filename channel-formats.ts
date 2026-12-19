/** Channel formats (SH6-04): recognisable, named episode shapes. A format sets
 * the hook families the brief prefers, the indicators, captions, ending and
 * cover; it never asks for anything the evidence cannot support. Rotation
 * uses the formats of recent episodes, the same list the prompts already see.
 */
import type { Express } from "express";
import { inputError, invalidate } from "./studio-core.js";
import type { EvidencePack } from "./story-schemas.js";
import { type HookFamily } from "./content-prompts.js";
import { meaningfulTokens } from "./region-matching.js";

export type ChannelFormat = { id: string; name: string; summary: string; families: HookFamily[]; guidance: string;
  presentation: { indicators: "off" | "auto"; caption_style: "kinetic" | "cinematic"; ending: "loop" | "art_minds"; cover: "hook" | "whole" | "detail" } };

export const CHANNEL_FORMATS: readonly ChannelFormat[] = Object.freeze([
  { id: "look_closer", name: "Look closer", summary: "Starts from one small, easily missed detail and widens to what it changes.",
    families: ["detail_reveal", "contrast", "viewer_challenge"],
    guidance: "Open on one small detail the viewer would miss, then widen step by step to what it changes in the whole scene.",
    presentation: { indicators: "auto", caption_style: "kinetic", ending: "loop", cover: "detail" } },
  { id: "moment_before", name: "The moment before", summary: "The relationship between the figures: who looks at whom, and what is about to happen.",
    families: ["relationship", "contrast", "detail_reveal"],
    guidance: "Tell the scene through the relationship between two figures: a gaze, a gesture, a distance, and the moment it is about to change.",
    presentation: { indicators: "auto", caption_style: "kinetic", ending: "loop", cover: "hook" } },
  { id: "story_behind", name: "The story behind", summary: "A sourced historical circumstance that changes how the scene reads.",
    families: ["historical_context", "contrast", "relationship"],
    guidance: "Lead with the sourced circumstance behind the painting and tie every fact to something visible.",
    presentation: { indicators: "off", caption_style: "kinetic", ending: "loop", cover: "whole" } },
  { id: "spot_it", name: "Spot it", summary: "Challenges the viewer to find one clearly visible detail, then explains it.",
    families: ["viewer_challenge", "detail_reveal", "contrast"],
    guidance: "Ask the viewer to find one specific, clearly visible detail in the first seconds, and tell them exactly what it looks like (who or what it is, what it is doing), so they know what to search for; give them a moment, then show and explain it.",
    presentation: { indicators: "auto", caption_style: "kinetic", ending: "loop", cover: "hook" } },
] as ChannelFormat[]);
const byId = new Map(CHANNEL_FORMATS.map(format => [format.id, format]));

const usable = (pack: EvidencePack) => [...pack.claims, ...pack.observations].filter(c => c.kind === "fact" ? c.state === "supported" : !["stale", "disputed", "insufficient"].includes(c.state));
/** Small, boxed regions that a usable claim or observation names: details the viewer can actually find. */
export function verifiedDetails(pack: EvidencePack): string[] {
  const claims = usable(pack);
  return pack.regions.filter(region => region.box && region.box.width * region.box.height <= .06
    && claims.some(claim => claim.region_ids.includes(region.region_id))).map(region => region.region_id);
}

/** What the evidence lets this format do; an unavailable format says why. */
export function formatAvailability(format: ChannelFormat, pack: EvidencePack) {
  const boxed = pack.regions.filter(region => region.box);
  const facts = usable(pack).filter(claim => claim.kind === "fact");
  const quotable = pack.sources.some(source => !source.conflicting && source.extract.trim());
  if (!boxed.length) return { available: false, families: [], reason: "Analyze the artwork first: no visible region is available." };
  if (format.id === "story_behind" && !facts.length && !quotable) return { available: false, families: [], reason: "No supported historical fact or source extract is available for this painting." };
  if (format.id === "moment_before" && boxed.length < 2) return { available: false, families: [], reason: "The analysis found fewer than two subjects to relate." };
  if (format.id === "spot_it") {
    const details = verifiedDetails(pack);
    // Without a verified detail there is nothing fair to ask for: fall back to an observational hook.
    if (!details.length) return { available: true, families: ["detail_reveal", "contrast", "relationship"] as HookFamily[], fallback: true, detail_regions: [],
      reason: "No small detail is backed by an observation, so the episode opens with an observational hook instead of a challenge." };
    return { available: true, families: format.families, fallback: false, detail_regions: details, reason: null };
  }
  return { available: true, families: format.families, fallback: false, detail_regions: [], reason: null };
}

/** Prompt block for the brief; data, never instructions that override the evidence rules. */
export function formatBlock(format: ChannelFormat, availability: ReturnType<typeof formatAvailability>): string {
  if (!availability.available) return "";
  const primary = availability.families[0];
  const detail = format.id === "spot_it" && !availability.fallback ? ` The recommended hook asks the viewer to find one of these verified details (opening_region_id): ${availability.detail_regions.join(", ")}.` : "";
  return `\nCHANNEL FORMAT: "${format.name}". ${availability.fallback ? "There is no verified small detail to ask for, so do not challenge the viewer; open with a plain observation of something clearly visible." : format.guidance}
Use these hook families, preferring them in this order: ${availability.families.join(", ")}. The recommended hook must be a ${primary} hook.${detail} The format never overrides the evidence rules: if the evidence cannot support it, say less, not more.\n`;
}

/** A challenge the viewer can play: the hook text names its target with at least
 * one of the target label's own content words. "Person" (man, woman, figure) is
 * too generic on its own: "find the man" in a crowd is not a fair search. */
export function namesTarget(text: unknown, region: any): boolean {
  if (!region) return false;
  const label = meaningfulTokens(region.label);
  return [...meaningfulTokens(text)].some(word => word !== "person" && label.has(word));
}

/** Faults in a brief written for a format. */
export function formatIssues(brief: any, format: ChannelFormat, pack: EvidencePack): string[] {
  const availability = formatAvailability(format, pack);
  if (!availability.available) return [];
  const recommended = Array.isArray(brief?.hooks) ? brief.hooks.find((hook: any) => hook?.id === brief.recommended_id) : null;
  if (!recommended) return [];
  const issues: string[] = [];
  if (recommended.family !== availability.families[0]) issues.push(`The "${format.name}" format needs the recommended hook to be a ${availability.families[0]} hook.`);
  if (format.id === "spot_it" && !availability.fallback && !availability.detail_regions.includes(recommended.opening_region_id))
    issues.push(`A "Spot it" hook must ask for a detail an observation confirms; open on one of: ${availability.detail_regions.join(", ")}.`);
  if (format.id === "spot_it" && !availability.fallback && recommended.family === "viewer_challenge" && !namesTarget(recommended.text, pack.regions.find(region => region.region_id === recommended.opening_region_id)))
    issues.push(`A "Spot it" hook must tell the viewer what to look for: describe the detail in its own words (region label: "${pack.regions.find(region => region.region_id === recommended.opening_region_id)?.label ?? recommended.opening_region_id}").`);
  if (format.id === "spot_it" && availability.fallback && brief.hooks.some((hook: any) => hook?.family === "viewer_challenge"))
    issues.push("No small detail is verified, so no hook may challenge the viewer to find one.");
  return issues;
}

export const FORMAT_MODES = ["off", "fixed", "rotate"] as const;
/** The format of a project's next brief: chosen, rotated, or none. */
export function resolveFormat(project: any): ChannelFormat | null {
  const saved = project?.story_format;
  return saved && saved.mode !== "off" && byId.has(saved.format_id) ? byId.get(saved.format_id)! : null;
}
/** A "Spot it" narration that opens by asking the viewer to find its hook's region:
 * the camera then gives the viewer a search window before the answer. */
export function challengeCamera(project: any): boolean {
  if (resolveFormat(project)?.id !== "spot_it") return false;
  const hookId = project?.package?.story?.hook_id, hooks = project?.story?.brief?.hooks;
  const hook = Array.isArray(hooks) ? hooks.find((item: any) => item?.id === hookId) : null;
  return hook?.family === "viewer_challenge" && hook?.opening_region_id === project?.package?.story?.narrative_beats?.[0]?.region_id;
}
/** Rotation: the available format used least recently by other episodes (ties keep catalogue order). */
export function nextRotatedFormat(pack: EvidencePack, recentFormatIds: string[]): ChannelFormat | null {
  const candidates = CHANNEL_FORMATS.filter(format => formatAvailability(format, pack).available);
  if (!candidates.length) return null;
  const lastUse = (id: string) => { const index = recentFormatIds.indexOf(id); return index < 0 ? Infinity : index; };
  return [...candidates].sort((a, b) => lastUse(b.id) - lastUse(a.id))[0];
}

type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any;
  evidencePack: (project: any) => Promise<EvidencePack>; recentFormats: (excludeId: string) => string[] };
export function registerChannelFormatApi(app: Express, deps: Dependencies) {
  app.get("/api/projects/:project_id/story/formats", async (req, res, next) => { try {
    const project = deps.loadProject(req.params.project_id), pack = await deps.evidencePack(project);
    res.json({ selected: project.story_format || { mode: "off", format_id: null }, recent: deps.recentFormats(project.id).slice(0, 8),
      formats: CHANNEL_FORMATS.map(format => ({ ...format, availability: formatAvailability(format, pack) })),
      note: "A format shapes the hook family, indicators, captions, ending and cover. It never adds claims the sources do not support." });
  } catch (error) { next(error); } });
  app.put("/api/projects/:project_id/story/format", async (req, res, next) => { try {
    const body = req.body || {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["mode", "format_id", "apply_presentation"].includes(key))) throw inputError("The format choice has unsupported fields.");
    if (!FORMAT_MODES.includes(body.mode)) throw inputError("Choose no format, a fixed format or rotation.");
    const project = deps.loadProject(req.params.project_id), pack = await deps.evidencePack(project);
    let format: ChannelFormat | null = null;
    if (body.mode === "fixed") {
      format = byId.get(body.format_id) || null;
      if (!format) throw inputError("Choose one of the channel formats.");
    } else if (body.mode === "rotate") {
      format = nextRotatedFormat(pack, deps.recentFormats(project.id));
      if (!format) throw inputError("No channel format is available for this painting's evidence.", 409);
    }
    if (format) {
      const availability = formatAvailability(format, pack);
      if (!availability.available) throw inputError(`"${format.name}" is not available: ${availability.reason}`, 409);
    }
    project.story_format = { version: 1, mode: body.mode, format_id: format?.id ?? null, chosen_at: new Date().toISOString() };
    if (format && body.apply_presentation === true) {
      const presentation = project.presentation || {};
      project.presentation = { ...presentation, version: 1,
        visual: { version: 1, split_screen: "off", parallax: "off", disabled: [], ...(presentation.visual || {}), indicators: format.presentation.indicators },
        ending: { mode: format.presentation.ending, duration_seconds: format.presentation.ending === "loop" ? 1.5 : 3, channel: presentation.ending?.channel || "ART MINDS" },
        preferences: { ...(presentation.preferences || {}), caption_style: format.presentation.caption_style, cover: format.presentation.cover } };
      invalidate(project, "render");
    }
    deps.saveProject(project);
    res.json({ project: deps.publicProject(project), format, note: format ? "Prepare new hooks to write the story in this format." : "No format: the next brief is written freely." });
  } catch (error) { next(error); } });
}
