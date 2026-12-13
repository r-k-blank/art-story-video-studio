/** Artist reels: one Short that presents two to four paintings by the same artist.
 *
 * The project's own image is painting "p1" and opens the clip. Up to three more
 * paintings are uploaded into the same project, each analysed like the main
 * image (AI vision + the local `analyze-image`), with its region ids stored
 * unprefixed in its own analysis. Everywhere a region is shared with the story
 * (evidence pack, narrative beats, camera shots) a region of painting N >= 2 is
 * written "pN:region-3", so the existing story flow, validators and claims work
 * unchanged. The camera is planned per painting by the existing narrative camera
 * and rendered per painting by the existing `render-camera`, then the segments
 * are joined into one camera track; voice, captions, music and validation are
 * the ordinary export. Segment boundaries come from app/static/reel-segments.js,
 * which the canvas preview shares.
 */
import type { Express, RequestHandler } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fingerprint, inputError, invalidate } from "./studio-core.js";
import { alignNarrativeCamera, narrativeWordSpans } from "./narrative-camera.js";
import { applyWholeReveal } from "./shorts-camera.js";
import { fullViewShare } from "./camera-director.js";
import { REEL_MAIN_PAINTING, REEL_MIN_SEGMENT_SECONDS, paintingOf, reelSegments } from "./app/static/reel-segments.js";

export { isReelPlan } from "./app/static/reel-segments.js";
export const REEL_LIMITS = { paintings: 4, titleCharacters: 200, yearCharacters: 40, observationsPerPainting: 6 } as const;
/** `editing_report.planner` of a camera planned by alignReelCamera. */
export const REEL_PLANNER = "artist-reel-word-alignment-v1";
const EXTRA_ID = /^p[2-4]$/;
const IMAGE_FILE = /^reel-p[2-4]-[a-f0-9]{16}\.(?:jpe?g|png|webp)$/;
const PREFIXED = /^(p[2-4]):(.+)$/;

export type ReelPainting = { id: string; title: string; year: string | null; image_filename: string; image_sha256: string; added_at: string;
  analysis: { provider: string; model: string; result: any }; source: { title: string; url: string } | null };
export type ReelSummary = { paintings: { id: string; title: string; year: string | null }[] };

const object = (value: any): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** The paintings added to the project's own image, in the order they were added. */
export function reelExtras(project: any): ReelPainting[] {
  const list = Array.isArray(project?.reel?.paintings) ? project.reel.paintings : [];
  return list.filter((painting: any) => object(painting) && EXTRA_ID.test(painting.id) && typeof painting.title === "string"
    && IMAGE_FILE.test(String(painting.image_filename || "")) && Array.isArray(painting.analysis?.result?.regions));
}
export const isReelProject = (project: any) => reelExtras(project).length > 0;

/** "region-3" on painting p1, "p2:region-3" on painting p2. */
export const reelRegionId = (paintingId: string, regionId: string) => paintingId === REEL_MAIN_PAINTING ? regionId : `${paintingId}:${regionId}`;
export function splitReelRegionId(id: unknown): { painting_id: string; region_id: string } {
  const match = PREFIXED.exec(String(id ?? ""));
  return match ? { painting_id: match[1], region_id: match[2] } : { painting_id: REEL_MAIN_PAINTING, region_id: String(id ?? "") };
}

export function reelPainting(project: any, paintingId: string): ReelPainting | null {
  return reelExtras(project).find(painting => painting.id === paintingId) || null;
}
/** A painting's analysis result: the project's own for p1. */
function paintingAnalysis(project: any, paintingId: string): any {
  return paintingId === REEL_MAIN_PAINTING ? project?.analysis?.result || null : reelPainting(project, paintingId)?.analysis?.result || null;
}
/** A painting's regions with their own (unprefixed) ids. */
export const paintingRegions = (project: any, paintingId: string): any[] => {
  const regions = paintingAnalysis(project, paintingId)?.regions;
  return Array.isArray(regions) ? regions : [];
};
/** A region by its shared id ("p2:region-3"), carrying that id. */
export function findReelRegion(project: any, id: string): any | null {
  const { painting_id, region_id } = splitReelRegionId(id);
  const region = paintingRegions(project, painting_id).find(item => item?.id === region_id);
  return region ? { ...region, id } : null;
}
export function paintingTitle(project: any, paintingId: string): string {
  return paintingId === REEL_MAIN_PAINTING ? String(project?.artwork_title || "Painting 1") : reelPainting(project, paintingId)?.title || paintingId;
}

/** What the evidence pack adds for a reel: the other paintings' regions (prefixed
 * ids), their visual observations (named after their painting) and a version
 * input. Null for a single-painting project, whose pack stays exactly as before. */
export function reelEvidence(project: any): { summary: ReelSummary; regions: any[]; observations: string[]; version: unknown } | null {
  const extras = reelExtras(project);
  if (!extras.length) return null;
  const year = (value: any) => typeof value === "string" && value.trim() ? value.trim() : null;
  const summary = { paintings: [{ id: REEL_MAIN_PAINTING, title: paintingTitle(project, REEL_MAIN_PAINTING), year: year(project.artwork_year) },
    ...extras.map(painting => ({ id: painting.id, title: painting.title, year: painting.year }))] };
  const regions = extras.flatMap(painting => painting.analysis.result.regions.filter((region: any) => object(region) && typeof region.id === "string")
    .map((region: any) => ({ ...region, id: reelRegionId(painting.id, region.id) })));
  const observations = extras.flatMap(painting => {
    const result = painting.analysis.result;
    return [...(Array.isArray(result.visible_subjects) ? result.visible_subjects : []), ...(Array.isArray(result.notable_details) ? result.notable_details : [])]
      .filter((value: any) => typeof value === "string" && value.trim()).slice(0, REEL_LIMITS.observationsPerPainting)
      .map((value: string) => `In ${painting.title}: ${value.trim()}`);
  });
  return { summary, regions, observations,
    version: extras.map(painting => ({ id: painting.id, title: painting.title, year: painting.year, image_sha256: painting.image_sha256, analysis: sha256(JSON.stringify(painting.analysis.result)) })) };
}

/** Story rules a reel adds: it opens on its own painting and shows every painting. */
export function reelStoryIssues(beats: any[], reel: ReelSummary | undefined | null): string[] {
  if (!reel?.paintings?.length || !Array.isArray(beats) || !beats.length) return [];
  const issues: string[] = [];
  const shown = beats.map(beat => splitReelRegionId(beat?.region_id).painting_id);
  if (shown[0] !== REEL_MAIN_PAINTING) issues.push(`Open the first beat on painting 1, ${reel.paintings[0].title} (a region id without a "p2:" style prefix).`);
  for (const painting of reel.paintings) {
    if (!shown.includes(painting.id)) issues.push(`Show every painting of the reel: no beat shows ${painting.id}, ${painting.title}${painting.id === REEL_MAIN_PAINTING ? "" : ` (its region ids start with "${painting.id}:")`}.`);
  }
  return issues;
}
/** A hook of a reel opens on painting 1. */
export function reelHookIssues(openingRegionId: unknown, reel: ReelSummary | undefined | null): string[] {
  if (!reel?.paintings?.length) return [];
  return splitReelRegionId(openingRegionId).painting_id === REEL_MAIN_PAINTING ? [] : [`opening_region_id must be on painting 1, ${reel.paintings[0].title}: the clip opens on it.`];
}

/** Prompt block for the brief and the narration of a reel; empty otherwise. */
export function reelBlock(reel: ReelSummary | undefined | null, artist: unknown): string {
  if (!reel?.paintings?.length) return "";
  const list = reel.paintings.map((painting, index) => `${index + 1}. ${painting.title}${painting.year ? ` (${painting.year})` : ""}${index === 0 ? " — opens the clip; its region ids have no prefix" : ` — region ids start with "${painting.id}:"`}`).join("\n");
  return `
ARTIST REEL
This video presents ${reel.paintings.length} paintings by ${typeof artist === "string" && artist ? artist : "the same artist"}, not one:
${list}
- Tell one story about the artist through these paintings: a single question that the paintings answer together, with a turn and an answer. Never a list of paintings with a fact each.
- The first beat shows painting 1. Every painting appears in at least one beat. Each beat shows one painting; the camera cuts when the painting changes, so the first words over a new painting say which painting it is or what it shows ("In Summer, ..." or "His librarian is built from books.").
- A fact about one painting needs evidence about that painting. Observations from the other paintings are named after them ("In Summer: ...").
`;
}

/** The story camera of a reel: the existing narrative camera on each run of
 * consecutive passages that show the same painting, in that painting's own
 * regions and time, then shifted back into the clip. A new painting starts with
 * a cut; the camera never travels between two paintings. The Shorts whole
 * reveal applies to the final painting, with its own dimensions. */
export function alignReelCamera(narrative: any[], words: any[], project: any, duration: number): any[] {
  const spans = narrativeWordSpans(narrative, words);
  const groups: { painting_id: string; first: number; last: number }[] = [];
  narrative.forEach((beat, index) => {
    const painting = splitReelRegionId(beat?.region_id).painting_id;
    if (painting !== REEL_MAIN_PAINTING && !reelPainting(project, painting)) throw inputError(`A story passage shows ${painting}, which is no longer in this reel. Write the story again.`, 409);
    if (groups.at(-1)?.painting_id === painting) groups.at(-1)!.last = index;
    else groups.push({ painting_id: painting, first: index, last: index });
  });
  const shots: any[] = [];
  groups.forEach((group, index) => {
    const start = index === 0 ? 0 : Number(words[spans[group.first].start].start);
    const end = index === groups.length - 1 ? duration : Number(words[spans[group.last + 1].start].start);
    if (!(end - start >= REEL_MIN_SEGMENT_SECONDS)) throw inputError("A painting of the reel is on screen for less than half a second. Give it a longer passage.", 409);
    const local = (value: any) => Math.round((Number(value) - start) * 1000) / 1000;
    const localWords = words.slice(spans[group.first].start, spans[group.last].end).map(word => ({ ...word, start: local(word.start), end: local(word.end) }));
    const localBeats = narrative.slice(group.first, group.last + 1).map(beat => ({ ...beat, region_id: splitReelRegionId(beat.region_id).region_id }));
    const dimensions = paintingAnalysis(project, group.painting_id)?.image_dimensions;
    const planned = alignNarrativeCamera(localBeats, localWords, paintingRegions(project, group.painting_id), end - start, project.format,
      project.editing_settings?.camera_pacing, fullViewShare(dimensions, project.format));
    const shift = (value: any) => Math.round((Number(value) + start) * 1000) / 1000;
    const placed = planned.map((shot: any, position: number) => ({ ...shot, painting_id: group.painting_id,
      start_seconds: shift(shot.start_seconds), end_seconds: position === planned.length - 1 ? Math.round(end * 1000) / 1000 : shift(shot.end_seconds),
      region_id: shot.region_id ? reelRegionId(group.painting_id, shot.region_id) : shot.region_id,
      ...(shot.from_region_id ? { from_region_id: reelRegionId(group.painting_id, shot.from_region_id) } : {}),
      ...(index > 0 && position === 0 ? { transition: "hard_cut", painting_cut: true } : {}) }));
    if (index === groups.length - 1) {
      // The reveal reads the final painting's own size; the whole clip's length sets its share.
      const finalPainting = { ...project, analysis: { result: { image_dimensions: dimensions } } };
      const revealed = applyWholeReveal(placed, finalPainting).beats;
      shots.push(...revealed.map((shot: any) => ({ ...shot, painting_id: group.painting_id })));
    } else shots.push(...placed);
  });
  return shots;
}

/** Why a camera plan cannot be exported as this reel: it must open on painting 1,
 * show every painting, and frame each painting only with its own regions (a
 * planner that knows one painting would put painting 1's regions on another). */
export function reelPlanIssues(project: any, beats: any[]): string[] {
  const extras = reelExtras(project);
  if (!extras.length) return [];
  const list = Array.isArray(beats) ? beats : [];
  const issues: string[] = [];
  if (!list.length || paintingOf(list[0]) !== REEL_MAIN_PAINTING) issues.push(`The camera does not open on ${paintingTitle(project, REEL_MAIN_PAINTING)}.`);
  for (const id of [REEL_MAIN_PAINTING, ...extras.map(painting => painting.id)]) {
    if (!list.some(beat => paintingOf(beat) === id)) issues.push(`The camera never shows ${paintingTitle(project, id)}.`);
  }
  list.forEach((beat, index) => {
    const painting = paintingOf(beat);
    if (painting !== REEL_MAIN_PAINTING && !reelPainting(project, painting)) issues.push(`Shot ${index + 1} shows ${painting}, which is no longer in this reel.`);
    else if (beat?.region_id && (splitReelRegionId(beat.region_id).painting_id !== painting || !findReelRegion(project, beat.region_id))) {
      issues.push(`Shot ${index + 1} frames ${String(beat.region_id)}, which is not a region of ${paintingTitle(project, painting)}.`);
    }
  });
  return issues;
}

/** Plans the camera segments of a reel export: one `render-camera` plan per
 * painting segment, in the same format as a single-painting plan. Pure. */
export function reelSegmentPlans(project: any, input: { directory: string; beats: any[]; duration: number; fps: number; width: number; height: number;
  ending: any; wholeBackdrop: string }) {
  const segments = reelSegments(input.beats, input.duration, input.fps);
  if (!segments.length) throw inputError("The reel has no camera shots. Align the voice again.", 409);
  const loop = input.ending?.mode === "loop" && input.ending?.enabled;
  const none = { ...(input.ending?.renderer || {}), enabled: false, mode: "none", duration: 0 };
  return segments.map((segment: any, index: number) => {
    if (segment.duration < REEL_MIN_SEGMENT_SECONDS || segment.frames < 2) throw inputError("A painting of the reel is on screen for less than half a second. Review the camera sequence.", 409);
    const extra = segment.painting_id === REEL_MAIN_PAINTING ? null : reelPainting(project, segment.painting_id);
    const filename = extra ? extra.image_filename : project.image_filename;
    if (!filename || (segment.painting_id !== REEL_MAIN_PAINTING && !extra)) throw inputError(`The reel shows ${segment.painting_id}, which is no longer in this project. Align the voice again.`, 409);
    const imagePath = path.join(input.directory, filename);
    if (!fs.existsSync(imagePath)) throw inputError(`The image of ${paintingTitle(project, segment.painting_id)} is missing. Add the painting again.`, 409);
    const last = index === segments.length - 1;
    const content = JSON.stringify({
      version: 5, camera_engine: "opencv-subpixel-camera-v5", visual_effects_engine: "smooth-selective-color-v2",
      image_sha256: fingerprint(fs.readFileSync(imagePath).toString("base64")),
      width: input.width, height: input.height, fps: input.fps, duration: segment.frames / input.fps, beats: segment.beats,
      ...(segment.beats.some((beat: any) => beat.framing === "whole") ? { whole_backdrop: input.wholeBackdrop } : {}),
      visual_effects: [], outro: last && !loop ? input.ending.renderer : none,
    }, null, 2);
    return { ...segment, image_path: imagePath, content };
  });
}

type RenderDependencies = { runEngine: (args: string[]) => Promise<any>; engineFfmpeg: string;
  execFile: (file: string, args: string[], options?: any) => Promise<{ stdout: string; stderr: string }>;
  cancelled: () => void; jobStage: (phase: string, progress?: number | null) => void };
const ENCODE = ["-an", "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709",
  "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart"];

/** Renders the camera track of a reel into `camera-source.mp4`: each painting
 * segment with `render-camera` on its own image, a "return to the opening"
 * ending made from the opening frames played backwards (so the clip ends on its
 * own first frame), then the parts joined without re-encoding. The first
 * segment's plan is saved as camera-plan.json: covers are frames of the opening
 * painting, which is the project's own image. */
export async function renderReelCamera(project: any, input: Parameters<typeof reelSegmentPlans>[1], deps: RenderDependencies) {
  const plans = reelSegmentPlans(project, input);
  const directory = input.directory, fps = input.fps;
  const loop = input.ending?.mode === "loop" && input.ending?.enabled;
  const endingFrames = loop ? Math.max(1, Math.round(Number(input.ending.duration_seconds) * fps)) : 0;
  const expectedFrames = plans.reduce((sum: number, plan: any) => sum + plan.frames, 0)
    + (loop ? endingFrames : Math.round((input.ending?.enabled ? Number(input.ending.duration_seconds) : 0) * fps));
  const planHash = fingerprint(plans.map((plan: any) => [plan.painting_id, plan.content]).concat([["ending", loop ? endingFrames : 0]]));
  const output = path.join(directory, "camera-source.mp4"), cacheFile = path.join(directory, "reel-camera-cache.json");
  const firstPlan = path.join(directory, "camera-plan.json");
  // A single-painting render may have replaced camera-source.mp4 since: the cache names the exact file it made.
  let cached: any = null;
  try { cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch {}
  const identity = () => { const stat = fs.statSync(output); return `${stat.size}:${stat.mtimeMs}`; };
  if (cached?.reel_plan_hash === planHash && cached?.quality_passed === true && fs.existsSync(output) && cached.source_identity === identity()
    && fs.existsSync(firstPlan) && fs.readFileSync(firstPlan, "utf8") === plans[0].content) {
    return { ...cached, reused_for_caption_render: true };
  }
  fs.rmSync(path.join(directory, "camera-cache.json"), { force: true });
  const scratch = path.join(directory, `reel-render-${randomBytes(6).toString("hex")}`);
  fs.mkdirSync(scratch);
  try {
    const parts: string[] = [], reports: any[] = [];
    for (const [index, plan] of plans.entries()) {
      deps.jobStage(`Rendering painting ${index + 1} of ${plans.length}: ${paintingTitle(project, plan.painting_id)}`);
      const planPath = path.join(scratch, `plan-${index + 1}.json`), part = path.join(scratch, `part-${index + 1}.mp4`);
      fs.writeFileSync(planPath, plan.content, "utf-8");
      const report = await deps.runEngine(["render-camera", "--input", plan.image_path, "--plan", planPath, "--output", part, "--ffmpeg", deps.engineFfmpeg]);
      deps.cancelled();
      if (!report?.quality_passed) {
        const reasons = (Array.isArray(report?.failure_reasons) ? report.failure_reasons : []).filter((reason: any) => typeof reason === "string").slice(0, 3).join(" ");
        throw inputError(`Camera motion on ${paintingTitle(project, plan.painting_id)} did not pass validation. ${reasons || "The camera track failed its motion or video checks."} The previous export is preserved.`, 422);
      }
      parts.push(part);
      reports.push({ painting_id: plan.painting_id, title: paintingTitle(project, plan.painting_id), start_seconds: plan.start, end_seconds: plan.end, frames: plan.frames,
        plan_hash: fingerprint(plan.content), quality_passed: true, engine: report.engine, warnings: Array.isArray(report.warnings) ? report.warnings : [],
        metrics: { cuts: report.cuts, stable_frame_ratio: report.stable_frame_ratio, border_exposure_frames: report.border_exposure_frames,
          max_normalized_speed: report.max_normalized_speed, whole_painting_frames: report.whole_painting_frames, encoded_frames: report.encoded_frames } });
    }
    if (loop) {
      // The opening frames backwards end on the very first frame, so the clip loops without a jump.
      deps.jobStage("Rendering the return to the opening");
      const opening = Math.min(endingFrames, plans[0].frames), ending = path.join(scratch, "ending.mp4");
      const filter = `trim=end_frame=${opening},setpts=PTS-STARTPTS,reverse${endingFrames > opening ? `,tpad=stop_mode=clone:stop=${endingFrames - opening}` : ""}`;
      await deps.execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", parts[0], "-vf", filter, "-frames:v", String(endingFrames), "-r", String(fps), ...ENCODE, ending]);
      deps.cancelled();
      parts.push(ending);
    }
    deps.jobStage("Joining the paintings");
    const list = path.join(scratch, "parts.txt"), joined = path.join(scratch, "joined.mp4");
    fs.writeFileSync(list, parts.map(part => `file '${path.basename(part)}'`).join("\n") + "\n", "utf-8");
    await deps.execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", "parts.txt", "-c", "copy", "-movflags", "+faststart", "joined.mp4"], { cwd: scratch });
    const { stdout } = await deps.execFile("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets,width,height", "-of", "json", joined]);
    const stream = JSON.parse(stdout)?.streams?.[0] || {};
    if (Number(stream.nb_read_packets) !== expectedFrames || Number(stream.width) !== input.width || Number(stream.height) !== input.height) {
      throw new Error(`The joined reel camera has ${stream.nb_read_packets} frames at ${stream.width}x${stream.height}; expected ${expectedFrames} at ${input.width}x${input.height}.`);
    }
    await deps.execFile("ffmpeg", ["-v", "error", "-i", joined, "-map", "0:v:0", "-f", "null", "-"]);
    deps.cancelled();
    fs.writeFileSync(firstPlan, plans[0].content, "utf-8");
    fs.renameSync(joined, output);
    // The figures the export panel shows for a single render, over the whole reel.
    const segmentFrames = reports.reduce((sum, item) => sum + item.frames, 0);
    const report = { engine: "artist-reel-v1", segment_engine: reports[0].engine, quality_passed: true, output, fps, width: input.width, height: input.height,
      plan_hash: fingerprint(plans[0].content), reel_plan_hash: planHash, frames: expectedFrames,
      border_exposure_frames: reports.reduce((sum, item) => sum + (Number(item.metrics?.border_exposure_frames) || 0), 0),
      stable_frame_ratio: Math.round(reports.reduce((sum, item) => sum + (Number(item.metrics?.stable_frame_ratio) || 0) * item.frames, 0) / Math.max(1, segmentFrames) * 1e4) / 1e4,
      ending: loop ? "reversed-opening" : input.ending?.mode || "none", segments: reports, source_identity: identity() };
    fs.writeFileSync(cacheFile, JSON.stringify(report));
    fs.writeFileSync(path.join(directory, "camera-last-check.json"), JSON.stringify({ ...report, checked_at: new Date().toISOString() }, null, 2));
    return report;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

/** The reel as the UI sees it: no analysis payloads, only what the panel and preview need. */
export function publicReel(project: any): any {
  const extras = reelExtras(project);
  return { limit: REEL_LIMITS.paintings,
    main: { id: REEL_MAIN_PAINTING, title: paintingTitle(project, REEL_MAIN_PAINTING), region_count: paintingRegions(project, REEL_MAIN_PAINTING).length },
    paintings: extras.map(painting => ({ id: painting.id, title: painting.title, year: painting.year, added_at: painting.added_at,
      image_url: `/api/projects/${project.id}/reel/paintings/${painting.id}/image?v=${painting.image_sha256.slice(0, 12)}`,
      image_dimensions: painting.analysis.result.image_dimensions || null, provider: painting.analysis.provider,
      regions: painting.analysis.result.regions.filter((region: any) => region?.id !== "region-overview").map((region: any) => ({ id: reelRegionId(painting.id, region.id), label: region.label })),
      source: painting.source })) };
}

type ApiDependencies = { loadProject: (id: string) => any; saveProject: (project: any) => void; publicProject: (project: any) => any;
  projectDirectory: (id: string) => string; upload: RequestHandler; allowedImageExtensions: Set<string>;
  validateImage: (file: string) => Promise<{ width: number; height: number }>;
  analyzeArtwork: (input: { imagePath: string; artist: string; title: string; directory: string; prefix: string }, request: any) => Promise<{ provider: string; model: string; result: any }>;
  research: (artist: string, title: string) => Promise<{ sources: any[] }>; now: () => string; jobStage: (phase: string) => void; cancelled: () => void };
const text = (value: unknown, maximum: number) => typeof value === "string" && value.trim().length > 0 && Array.from(value.trim()).length <= maximum && !/[\x00-\x1f]/.test(value);

export function registerArtistReelApi(app: Express, deps: ApiDependencies) {
  // POST adds one painting: its image, an AI image analysis with the local region check, and its Wikipedia article when one is found.
  app.post("/api/projects/:project_id/reel/paintings", deps.upload, async (req: any, res, next) => {
    let stored: string | null = null, prefix: string | null = null;
    try {
      const file = req.file, body = req.body || {};
      try {
        if (!file) throw inputError("Choose the image of the painting.");
        if (!text(body.title, REEL_LIMITS.titleCharacters)) throw inputError("Give the painting its title (at most 200 characters).");
        if (body.year !== undefined && body.year !== "" && !text(body.year, REEL_LIMITS.yearCharacters)) throw inputError("Give the year as a short text, for example 1563 or c. 1566.");
        if (body.rights_confirmed !== "true") throw inputError("Confirm that you may use this image before adding it.");
        const initial = deps.loadProject(req.params.project_id);
        if (!initial.image_filename || !initial.analysis?.result?.regions?.length) throw inputError("Upload and analyze the reel's opening painting first: it is the project's own image.", 409);
        const used = new Set(reelExtras(initial).map(painting => painting.id));
        const id = ["p2", "p3", "p4"].find(candidate => !used.has(candidate));
        if (!id) throw inputError(`A reel shows at most ${REEL_LIMITS.paintings} paintings. Remove one first.`, 409);
        const extension = path.extname(String(file.originalname || "")).toLowerCase();
        if (!deps.allowedImageExtensions.has(extension)) throw inputError("Use a JPEG, PNG or WebP image.", 415);
        deps.jobStage("Validating the painting image");
        await deps.validateImage(file.path);
        deps.cancelled();
        const directory = deps.projectDirectory(initial.id);
        const filename = `reel-${id}-${randomBytes(8).toString("hex")}${extension === ".jpeg" ? ".jpg" : extension}`;
        stored = path.join(directory, filename); prefix = `reel-${id}-`;
        fs.renameSync(file.path, stored);
        const title = body.title.trim(), year = typeof body.year === "string" && body.year.trim() ? body.year.trim() : null;
        deps.jobStage(`Analyzing ${title}`);
        const analysis = await deps.analyzeArtwork({ imagePath: stored, artist: String(initial.artist || ""), title, directory, prefix }, req);
        deps.cancelled();
        if (!Array.isArray(analysis.result?.regions) || analysis.result.regions.filter((region: any) => region?.id !== "region-overview").length < 1 || !analysis.result.image_dimensions)
          throw inputError("The local analysis found no usable regions in this painting. Try a sharper image.", 422);
        deps.jobStage(`Looking for the article about ${title}`);
        let source: ReelPainting["source"] = null, article: any = null;
        try {
          const research = await deps.research(String(initial.artist || ""), title);
          article = (research.sources || []).find((item: any) => item?.role === "artwork") || null;
          if (article) source = { title: String(article.title), url: String(article.url) };
        } catch { /* The painting stays usable; the editor can add a source by hand. */ }
        deps.cancelled();
        const project = deps.loadProject(initial.id);
        if (project.revision !== initial.revision) throw inputError("The project changed while the painting was analyzed. Add it again.", 409);
        const painting: ReelPainting = { id, title, year, image_filename: filename, image_sha256: sha256(fs.readFileSync(stored)), added_at: deps.now(),
          analysis: { provider: analysis.provider, model: analysis.model, result: analysis.result }, source };
        project.reel = { version: 1, paintings: [...reelExtras(project), painting] };
        if (article && project.research && Array.isArray(project.research.sources) && !project.research.sources.some((item: any) => item?.url === article.url)) {
          project.research = { ...project.research, sources: [...project.research.sources, { ...article, reel_painting_id: id }] };
        }
        // New evidence: the story written without this painting no longer describes the reel.
        if (project.package) project.package_history = [...(project.package_history || []), { package: project.package, saved_at: deps.now() }].slice(-12);
        invalidate(project, "package");
        deps.saveProject(project);
        stored = null; prefix = null;
        res.json(deps.publicProject(project));
      } finally { if (file?.path && fs.existsSync(file.path)) fs.rmSync(file.path, { force: true }); }
    } catch (error) {
      if (stored) {
        fs.rmSync(stored, { force: true });
        for (const name of ["analysis-semantic.json", "analysis-heatmap.jpg", "ai-vision-proxy.jpg"]) fs.rmSync(path.join(path.dirname(stored), `${prefix}${name}`), { force: true });
      }
      next(error);
    }
  });

  app.delete("/api/projects/:project_id/reel/paintings/:painting_id", (req, res, next) => {
    try {
      const project = deps.loadProject(req.params.project_id), painting = reelPainting(project, req.params.painting_id);
      if (!painting) throw inputError("This painting is not in the reel.", 404);
      const directory = deps.projectDirectory(project.id);
      project.reel = { version: 1, paintings: reelExtras(project).filter(item => item.id !== painting.id) };
      if (Array.isArray(project.research?.sources)) project.research = { ...project.research, sources: project.research.sources.filter((source: any) => source?.reel_painting_id !== painting.id) };
      if (project.package) project.package_history = [...(project.package_history || []), { package: project.package, saved_at: deps.now() }].slice(-12);
      invalidate(project, "package");
      deps.saveProject(project);
      for (const name of [painting.image_filename, ...["analysis-semantic.json", "analysis-heatmap.jpg", "ai-vision-proxy.jpg"].map(file => `reel-${painting.id}-${file}`)]) fs.rmSync(path.join(directory, name), { force: true });
      res.json(deps.publicProject(project));
    } catch (error) { next(error); }
  });

  app.get("/api/projects/:project_id/reel/paintings/:painting_id/image", (req, res, next) => {
    try {
      const project = deps.loadProject(req.params.project_id), painting = reelPainting(project, req.params.painting_id);
      if (!painting) throw inputError("This painting is not in the reel.", 404);
      const file = path.join(deps.projectDirectory(project.id), painting.image_filename);
      if (!fs.existsSync(file)) throw inputError("The image of this painting is missing.", 404);
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(file);
    } catch (error) { next(error); }
  });
}
