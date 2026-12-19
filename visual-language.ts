/** Visual language over the camera: indicators (ring, trace, label, loupe),
 * split-screen comparisons and the experimental depth parallax. The engine
 * plans and verifies the layers against the real camera path; this module
 * owns the settings, the planning input and the checks on what comes back.
 */
import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
import { captionSafeZone, headlineLayout } from "./app/static/caption-layout.js";
import { INDICATOR_KINDS, INDICATOR_TIMING, LABEL_PLACEMENTS, LOUPE_PLACEMENTS, SPLIT_TIMING, TIMER_STYLE, DIM_STYLE, VISUAL_LAYERS_VERSION } from "./app/static/visual-layers.js";
import { meaningfulTokens } from "./region-matching.js";

export const VISUAL_SETTINGS_VERSION = 1;
export const INDICATOR_MODES = ["off", "auto"] as const;
export const SPLIT_MODES = ["off", "auto"] as const;
export const PARALLAX_MODES = ["off", "experimental"] as const;
export type VisualSettings = { version: typeof VISUAL_SETTINGS_VERSION; indicators: typeof INDICATOR_MODES[number];
  split_screen: typeof SPLIT_MODES[number]; parallax: typeof PARALLAX_MODES[number]; disabled: string[];
  /** The lantern around ring/outline/label indicators; absent = off, and plans hash as before. */
  dim?: typeof DIM_MODES[number] };
export const DIM_MODES = ["off", "auto"] as const;
const OFF: VisualSettings = { version: VISUAL_SETTINGS_VERSION, indicators: "off", split_screen: "off", parallax: "off", disabled: [] };
const LAYER_ID = /^(ind|split|timer)-[a-f0-9]{12}$/;

export function validateVisualSettings(value: any): VisualSettings {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["version", "indicators", "split_screen", "parallax", "disabled", "dim"].includes(key)))
    throw inputError("The visual-language settings have unsupported fields.");
  if (value.version !== undefined && value.version !== VISUAL_SETTINGS_VERSION) throw inputError("This visual-language settings version is not supported.");
  const indicators = value.indicators ?? "off", split = value.split_screen ?? "off", parallax = value.parallax ?? "off", disabled = value.disabled ?? [];
  if (!INDICATOR_MODES.includes(indicators)) throw inputError("Choose no visual indicators or automatic indicators.");
  if (!SPLIT_MODES.includes(split)) throw inputError("Choose no split screen or automatic comparisons.");
  if (!PARALLAX_MODES.includes(parallax)) throw inputError("Choose no parallax or the experimental depth parallax.");
  if (!Array.isArray(disabled) || disabled.length > 60 || disabled.some(id => typeof id !== "string" || !LAYER_ID.test(id))) throw inputError("The list of turned-off indicators is invalid.");
  if (value.dim !== undefined && !DIM_MODES.includes(value.dim)) throw inputError("Choose no lantern or the automatic lantern around indicators.");
  const result: VisualSettings = { version: VISUAL_SETTINGS_VERSION, indicators, split_screen: split, parallax, disabled: [...new Set<string>(disabled)] };
  if (value.dim !== undefined) result.dim = value.dim;
  return result;
}
/** Saved settings, or everything off for projects that never chose them. */
export function resolveVisual(project: any): VisualSettings {
  const saved = project?.presentation?.visual;
  if (!saved) return structuredClone(OFF);
  try { return validateVisualSettings(saved); } catch { return structuredClone(OFF); }
}

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const finite = (value: any) => typeof value === "number" && Number.isFinite(value);
/** Region masks that passed their checks may be traced; others may not. */
function verifiedMasks(project: any, directory: string): Record<string, { file: string; modified_ms: number }> {
  const masks: Record<string, { file: string; modified_ms: number }> = {};
  for (const effect of project?.package?.visual_effects || []) {
    if (!effect?.region_id || !/^effect-mask-[a-z0-9-]+\.png$/i.test(String(effect.mask_filename || "")) || effect.mask_dirty) continue;
    if (effect.mask_report?.quality_passed !== true || (effect.origin === "ai" && effect.ai_review?.accepted !== true)) continue;
    const file = path.join(directory, effect.mask_filename);
    if (fs.existsSync(file) && !masks[effect.region_id]) masks[effect.region_id] = { file, modified_ms: fs.statSync(file).mtimeMs };
  }
  return masks;
}

/** The engine's planning input. Planned at the export size; the geometry is relative,
 * so a half-size preview render uses the same layers. */
export function visualLayersDocument(project: any, directory: string, headline: { start: number; end: number; text: string } | null) {
  const settings = resolveVisual(project);
  const vertical = project?.format !== "horizontal";
  const [width, height] = vertical ? [1080, 1920] : [1920, 1080];
  const zone = captionSafeZone(project?.presentation?.captions?.safe_zone);
  const safe = zone.preset === "legacy" ? { top: .08, bottom: .2, sides: .08 } : { top: zone.top, bottom: zone.bottom, sides: zone.sides };
  let headlineWindow: any = null;
  if (headline) {
    const layout = headlineLayout(headline.text, width, height, "large", project?.presentation?.captions?.safe_zone, undefined, (headline as any).kicker);
    headlineWindow = { start: headline.start, end: headline.end, bottom: Math.min(.5, (layout.top + layout.lines.length * layout.lineHeight) / height + .02) };
  }
  const masks = verifiedMasks(project, directory);
  const words = (Array.isArray(project?.captions?.words) ? project.captions.words : [])
    .filter((word: any) => finite(word?.start) && finite(word?.end)).map((word: any) => ({ word: String(word.word ?? ""), start: word.start, end: word.end }));
  const document = {
    version: VISUAL_LAYERS_VERSION, fps: 30, duration: Number(project?.audio_duration) || 0, width, height, format: vertical ? "vertical" : "horizontal",
    image_dimensions: project?.analysis?.result?.image_dimensions || null,
    beats: project?.package?.visual_beats || [], regions: project?.analysis?.result?.regions || [], words,
    modes: { indicators: settings.indicators, split_screen: settings.split_screen }, disabled: settings.disabled,
    masks: Object.fromEntries(Object.entries(masks).map(([id, mask]) => [id, mask.file])),
    claims: (project?.package?.claims_used || []).filter((claim: any) => typeof claim === "string").slice(0, 40),
    safe_zone: safe, headline: headlineWindow,
    avoid: (project?.package?.visual_effects || []).map((effect: any) => [Number(effect.start_seconds), Number(effect.end_seconds)]).filter((pair: number[]) => pair.every(Number.isFinite)),
  } as Record<string, any>;
  // A "Spot it" search window stays free of indicators: they would show the answer.
  // Only present when there is one, so the inputs of other projects hash as before.
  const searching = (project?.package?.visual_beats || []).filter((beat: any) => beat?.challenge === "search")
    .map((beat: any) => [Number(beat.start_seconds), Number(beat.end_seconds)]).filter((pair: number[]) => pair.every(Number.isFinite));
  if (searching.length) document.challenge = searching;
  // Mask files are identified by name and modification time, never by local path.
  const inputs = sha({ ...document, masks: Object.fromEntries(Object.entries(masks).map(([id, mask]) => [id, [path.basename(mask.file), mask.modified_ms]])) });
  return { document, inputs_sha256: inputs, settings };
}

const unitBox = (value: any) => value && [value.x, value.y, value.zoom].every(finite) && value.x >= 0 && value.x <= 1 && value.y >= 0 && value.y <= 1 && value.zoom >= 1 && value.zoom <= 5;
/** A label may use only words of its region's label and keywords or of a claim the script uses. */
export function labelIssues(label: unknown, region: any, claims: string[] = []): string[] {
  if (typeof label !== "string" || !label.trim()) return ["A label needs text."];
  const words = label.trim().split(/\s+/u);
  if (words.length > 3 || Array.from(label).length > 32) return ["A label has at most three short words."];
  if (/[\x00-\x1f{}<>\\]|\p{Extended_Pictographic}/u.test(label)) return ["A label is plain text without symbols or emoji."];
  const allowed = new Set([...meaningfulTokens(`${region?.label || ""} ${(region?.keywords || []).join(" ")}`), ...claims.flatMap(claim => [...meaningfulTokens(claim)])]);
  const used = [...meaningfulTokens(label)];
  if (!used.length || used.some(token => !allowed.has(token))) return [`The label "${label}" uses words that neither its region nor a sourced claim supports.`];
  return [];
}

/** Keep only well-formed layers inside the narration; everything else is dropped with a note. */
export function normalizeVisualLayers(result: any, project: any) {
  const duration = Number(project?.audio_duration) || 0;
  const regions = new Map((project?.analysis?.result?.regions || []).map((region: any) => [String(region.id), region]));
  const claims = (project?.package?.claims_used || []).filter((claim: any) => typeof claim === "string");
  const dropped: string[] = [];
  const within = (item: any, minimum: number, maximum: number) => finite(item?.start_seconds) && finite(item?.end_seconds) && item.start_seconds >= 0
    && item.end_seconds <= duration + .01 && item.end_seconds - item.start_seconds >= minimum - .01 && item.end_seconds - item.start_seconds <= maximum + .01;
  const indicators = (Array.isArray(result?.indicators) ? result.indicators : []).filter((item: any) => {
    const region = regions.get(String(item?.region_id));
    const ok = item && LAYER_ID.test(String(item.id)) && INDICATOR_KINDS.includes(item.kind) && region && within(item, INDICATOR_TIMING.minSeconds, INDICATOR_TIMING.maxSeconds)
      && (item.kind !== "label" || (LABEL_PLACEMENTS.includes(item.placement) && !labelIssues(item.text, region, claims).length))
      && (item.kind !== "loupe" || (LOUPE_PLACEMENTS.includes(item.placement) && finite(item.source_radius) && item.source_radius > 0 && item.source_radius < .5))
      && (item.kind !== "trace" || (Array.isArray(item.contour) && item.contour.length >= 4 && item.contour.length <= 122
        && item.contour.every((point: any) => Array.isArray(point) && point.length === 2 && point.every((value: any) => finite(value) && value >= 0 && value <= 1))));
    if (!ok) dropped.push(`${item?.kind || "indicator"} at ${Number(item?.start_seconds || 0).toFixed(1)} s`);
    return ok;
  }).map((item: any) => ({ id: item.id, kind: item.kind, region_id: item.region_id, start_seconds: item.start_seconds, end_seconds: item.end_seconds,
    excerpt: String(item.excerpt || "").slice(0, 300), cue: String(item.cue || "").slice(0, 40), label_text: String(item.label_text || "").slice(0, 80),
    ...(item.kind === "label" ? { text: item.text, placement: item.placement } : {}),
    ...(item.kind === "loupe" ? { placement: item.placement, source_radius: item.source_radius } : {}),
    ...(item.kind === "trace" ? { contour: item.contour } : {}) }));
  const splits = (Array.isArray(result?.splits) ? result.splits : []).filter((item: any) => {
    const ok = item && LAYER_ID.test(String(item.id)) && within(item, SPLIT_TIMING.minSeconds, SPLIT_TIMING.maxSeconds)
      && ["top", "bottom"].every(key => unitBox(item[key]) && regions.has(String(item[key].region_id)) && item[key].zoom * SPLIT_TIMING.pushZoom <= Number(item.zoom_limit) + 2e-3)
      && item.top.region_id !== item.bottom.region_id;
    if (!ok) dropped.push(`split screen at ${Number(item?.start_seconds || 0).toFixed(1)} s`);
    return ok;
  }).map((item: any) => ({ id: item.id, start_seconds: item.start_seconds, end_seconds: item.end_seconds, zoom_limit: item.zoom_limit,
    excerpt: String(item.excerpt || "").slice(0, 300),
    top: { region_id: item.top.region_id, label: String(item.top.label || "").slice(0, 80), x: item.top.x, y: item.top.y, zoom: item.top.zoom },
    bottom: { region_id: item.bottom.region_id, label: String(item.bottom.label || "").slice(0, 80), x: item.bottom.x, y: item.bottom.y, zoom: item.bottom.zoom } }));
  // A search timer stays inside the "Spot it" search window, under the headline.
  const searching = (project?.package?.visual_beats || []).filter((beat: any) => beat?.challenge === "search")
    .map((beat: any) => [Number(beat.start_seconds), Number(beat.end_seconds)]);
  const timers = (Array.isArray(result?.timers) ? result.timers : []).filter((item: any) => {
    const ok = item && /^timer-[a-f0-9]{12}$/.test(String(item.id)) && within(item, TIMER_STYLE.minSeconds, 30) && finite(item.top) && item.top >= 0 && item.top <= .6
      && searching.some(([start, end]: number[]) => item.start_seconds >= start - .01 && item.end_seconds <= end + .01);
    if (!ok) dropped.push(`search timer at ${Number(item?.start_seconds || 0).toFixed(1)} s`);
    return ok;
  }).map((item: any) => ({ id: item.id, start_seconds: item.start_seconds, end_seconds: item.end_seconds, top: item.top }));
  // The planner never overlaps layers; a stored set that does is not used.
  const intervals = [...indicators, ...splits, ...timers].map(item => [item.start_seconds, item.end_seconds]).sort((a, b) => a[0] - b[0]);
  if (intervals.some((pair, index) => index && pair[0] < intervals[index - 1][1] - 1e-6)) return { indicators: [], splits: [], timers: [], dropped: ["overlapping layers"] };
  const rejected = (Array.isArray(result?.rejected) ? result.rejected : []).slice(0, 40).map((item: any) => ({ kind: String(item?.kind || "").slice(0, 12),
    id: typeof item?.id === "string" && LAYER_ID.test(item.id) ? item.id : null, region_id: item?.region_id ? String(item.region_id).slice(0, 60) : null,
    start_seconds: finite(item?.start_seconds) ? item.start_seconds : null, reason: String(item?.reason || "").slice(0, 200) }));
  return { indicators, splits, timers, rejected, dropped };
}

/** Saved layers when they were planned from the current inputs, else null. */
export function currentVisualLayers(project: any, inputs: string) {
  const saved = project?.visual_layers;
  return saved && saved.version === VISUAL_LAYERS_VERSION && saved.inputs_sha256 === inputs ? saved : null;
}

type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any;
  projectDirectory: (id: string) => string; runEngine: (args: string[]) => Promise<any>; engineAvailable: () => boolean;
  headline: (project: any) => { start: number; end: number; text: string } | null };

/** Plans the layers when they are switched on and stale; returns the layers to render. */
export async function ensureVisualLayers(project: any, deps: Dependencies, options: { force?: boolean } = {}) {
  const directory = deps.projectDirectory(project.id);
  const { document, inputs_sha256, settings } = visualLayersDocument(project, directory, deps.headline(project));
  if (settings.indicators === "off" && settings.split_screen === "off") return { layers: null, settings, changed: false };
  const current = currentVisualLayers(project, inputs_sha256);
  if (current && !options.force) return { layers: current, settings, changed: false };
  if (!document.words.length || !document.image_dimensions || !document.regions.length || !(document.duration > 0))
    throw inputError("Align the voice and analyze the artwork before planning visual indicators.", 409);
  if (!deps.engineAvailable()) throw inputError("The local media engine is needed to plan visual indicators.", 503);
  const temporary = path.join(directory, `.visual-layers-${createHash("sha256").update(inputs_sha256 + Date.now()).digest("hex").slice(0, 12)}.json`);
  fs.writeFileSync(temporary, JSON.stringify(document));
  let result: any;
  try { result = await deps.runEngine(["plan-visual-layers", "--input", temporary]); } finally { fs.rmSync(temporary, { force: true }); }
  const normalized = normalizeVisualLayers(result, project);
  const layers = { version: VISUAL_LAYERS_VERSION, inputs_sha256, planned_at: new Date().toISOString(), indicators: normalized.indicators, splits: normalized.splits,
    ...(normalized.timers?.length ? { timers: normalized.timers } : {}), rejected: normalized.rejected || [], dropped: normalized.dropped, report: { indicators: normalized.indicators.length, splits: normalized.splits.length, timers: normalized.timers?.length ?? 0,
      engine: String(result?.report?.engine || "visual-layers-v1").slice(0, 40), note: String(result?.report?.note || result?.report?.insufficient || "").slice(0, 300) } };
  project.visual_layers = layers;
  return { layers, settings, changed: true };
}

/** The layers as the renderer needs them: regions for geometry and the side inset. */
export function rendererLayers(project: any, layers: any) {
  if (!layers || (!layers.indicators?.length && !layers.splits?.length && !layers.timers?.length)) return {};
  const settings = resolveVisual(project), ids = new Set([...layers.indicators.map((item: any) => item.region_id),
    ...layers.splits.flatMap((item: any) => [item.top.region_id, item.bottom.region_id])]);
  const zone = captionSafeZone(project?.presentation?.captions?.safe_zone);
  return { visual_indicators: settings.indicators === "auto" ? layers.indicators : [], visual_splits: settings.split_screen === "auto" ? layers.splits : [],
    visual_timers: settings.indicators === "auto" ? layers.timers || [] : [],
    visual_regions: (project?.analysis?.result?.regions || []).filter((region: any) => ids.has(region.id)).map((region: any) => ({ id: region.id, x: region.x, y: region.y, width: region.width, height: region.height })),
    visual_safe_sides: zone.preset === "legacy" ? .08 : zone.sides,
    ...(settings.dim === "auto" && settings.indicators === "auto" && layers.indicators.length ? { visual_dim: DIM_STYLE.strength } : {}) };
}

export function registerVisualLayersApi(app: Express, deps: Dependencies) {
  const status = (project: any) => {
    const { inputs_sha256, settings } = visualLayersDocument(project, deps.projectDirectory(project.id), deps.headline(project));
    return { settings, layers: project.visual_layers || null, current: Boolean(currentVisualLayers(project, inputs_sha256)),
      note: "Indicators are placed from the narration and checked against the real camera path. No AI request; zero indicators is a valid result." };
  };
  app.get("/api/projects/:project_id/visual-layers", (req, res, next) => { try { res.json(status(deps.loadProject(req.params.project_id))); } catch (error) { next(error); } });
  app.post("/api/projects/:project_id/visual-layers/plan", async (req, res, next) => { try {
    const initial = deps.loadProject(req.params.project_id);
    if (resolveVisual(initial).indicators === "off" && resolveVisual(initial).split_screen === "off") throw inputError("Turn on visual indicators or split-screen comparisons first.", 409);
    const planned = await ensureVisualLayers(initial, deps, { force: true });
    const project = deps.loadProject(initial.id);
    if (JSON.stringify(project.package?.visual_beats || []) !== JSON.stringify(initial.package?.visual_beats || []) || project.captions?.audio_sha256 !== initial.captions?.audio_sha256)
      throw inputError("The camera or the voice changed while indicators were planned. Plan them again.", 409);
    project.visual_layers = planned.layers; deps.saveProject(project);
    res.json({ ...status(project), project: deps.publicProject(project) });
  } catch (error) { next(error); } });
}

/** Experimental depth parallax (SH2-04): the pinned model revision (mirrors
 * MODEL in depth_estimation.py), the beats it may move and the depth map. */
export const DEPTH_MODEL = { name: "depth-anything-v2-small", license: "Apache-2.0", revision: "4472b7362082ad9968fee890ca0f1e5aca36b93d", download_mb: 27 } as const;
export const PARALLAX_AMPLITUDE = .012;
const QUIET_MOTIONS = new Set(["ambient_drift", "slow_pullback", "slow_push", "micro_push", "hold"]);
/** Wide, quiet shots only: never the opening shot, a whole-painting frame or a close-up. */
export function parallaxBeats(beats: any[]): number[] {
  return (Array.isArray(beats) ? beats : []).flatMap((beat, index) => index > 0 && beat?.framing !== "whole" && QUIET_MOTIONS.has(String(beat?.edit_instruction))
    && Number(beat?.zoom || 1) <= 1.35 && Number(beat?.end_seconds) - Number(beat?.start_seconds) >= 1.5 ? [index] : []);
}
type DepthDependencies = { projectDirectory: (id: string) => string; runEngine: (args: string[]) => Promise<any>; engineAvailable: () => boolean; modelsDirectory: () => string };
/** The depth map of the current image, estimated once per image bytes and model revision. */
export async function ensureDepthMap(project: any, imageSha256: string, deps: DepthDependencies) {
  const directory = deps.projectDirectory(project.id), filename = `depth-map-${imageSha256.slice(0, 16)}-${DEPTH_MODEL.revision.slice(0, 8)}.png`;
  const saved = project.depth_map;
  if (saved?.filename === filename && saved.image_sha256 === imageSha256 && fs.existsSync(path.join(directory, filename))) return path.join(directory, filename);
  if (!deps.engineAvailable()) throw inputError("The local media engine is needed for the depth parallax.", 503);
  const result = await deps.runEngine(["estimate-depth", "--input", path.join(directory, project.image_filename), "--output", path.join(directory, filename), "--models-dir", deps.modelsDirectory()]);
  if (result?.model?.revision !== DEPTH_MODEL.revision || !fs.existsSync(path.join(directory, filename))) throw inputError("The depth model did not return a map for the pinned revision.", 502);
  for (const name of fs.readdirSync(directory)) if (/^depth-map-[a-f0-9]{16}-[a-f0-9]{8}\.png$/.test(name) && name !== filename) fs.rmSync(path.join(directory, name), { force: true });
  project.depth_map = { filename, image_sha256: imageSha256, model: { name: DEPTH_MODEL.name, license: DEPTH_MODEL.license, revision: DEPTH_MODEL.revision },
    seconds: Number(result.seconds) || null, device: "cpu", created_at: new Date().toISOString() };
  return path.join(directory, filename);
}
