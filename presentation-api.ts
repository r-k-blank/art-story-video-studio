import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import multer from "multer";
import { inputError, invalidate } from "./studio-core.js";
import { execute } from "./studio-runtime.js";
import { captionSafeZone } from "./app/static/caption-layout.js";
import { resolveEnding, validateEndingSettings } from "./ending-configuration.js";
import { soundPolicy, validateSoundAccents, visualReviewSignature } from "./sound-director.js";
import { resolveShorts, validateShortsSettings } from "./shorts-preset.js";
import { storyPassageTimes } from "./narrative-camera.js";
import { retentionLint } from "./retention-lint.js";
import { motionSfxTrack, planMotionSfx } from "./motion-sfx.js";
import { resolveVisual, validateVisualSettings } from "./visual-language.js";
type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any;
  projectDirectory: (id: string) => string; execute?: typeof execute };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_BYTES = 100 * 1024 * 1024;
const fields = (value: any, allowed: string[]) => { if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw inputError("Presentation settings contain unsupported fields."); return value; };
function mediaPath(directory: string, filename: any, optional = false): string | null {
  if (filename == null && optional) return null;
  if (typeof filename !== "string" || path.basename(filename) !== filename || filename.length > 200) throw inputError("A presentation asset filename is invalid.", 409);
  const root = fs.realpathSync(directory), candidate = path.join(root, filename);
  if (!fs.existsSync(candidate) && optional) return null;
  if (!fs.existsSync(candidate)) throw inputError("A selected presentation asset is missing. Restore it or remove its use before rendering.", 409);
  const stat = fs.lstatSync(candidate);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES || path.dirname(fs.realpathSync(candidate)) !== root) throw inputError("A presentation asset is unsafe or too large.", 409);
  return candidate;
}
async function fileHash(file: string, signal?: AbortSignal): Promise<string> {
  const before = fs.statSync(file), hash = createHash("sha256"); let bytes = 0;
  for await (const chunk of fs.createReadStream(file, { signal })) { bytes += chunk.length; if (bytes > MAX_BYTES) throw inputError("A presentation asset is too large.", 413); hash.update(chunk); }
  const after = fs.statSync(file);
  if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw inputError("A presentation asset changed while it was being checked. Try again.", 409);
  return hash.digest("hex");
}
function provenance(value: any) {
  fields(value, ["rights_confirmed", "source_url", "license", "attribution"]);
  if (typeof value.rights_confirmed !== "boolean") throw inputError("Record whether you have permission to use the sound asset.");
  const result: any = { rights_confirmed: value.rights_confirmed, source_url: value.source_url || null, license: value.license || null, attribution: value.attribution || null };
  for (const key of ["source_url", "license", "attribution"]) if (result[key] !== null && (typeof result[key] !== "string" || result[key].length > (key === "source_url" ? 2048 : 1000) || /[\x00-\x08]/u.test(result[key]))) throw inputError("Sound asset provenance is too long or invalid.");
  if (result.source_url) { let url: URL; try { url = new URL(result.source_url); } catch { throw inputError("Use an HTTPS source link or leave it empty."); } if (url.protocol !== "https:" || url.username || url.password) throw inputError("Use an HTTPS source link without credentials."); result.source_url = url.href; }
  return result;
}
function captionSettings(value: any) {
  fields(value, ["safe_zone", "keywords"]);
  const keywords = value.keywords ?? [];
  if (!Array.isArray(keywords) || keywords.length > 3 || new Set(keywords).size !== keywords.length || keywords.some(k => typeof k !== "string" || k !== k.trim() || !k || Array.from(k).length > 24 || k.split(/\s+/u).length > 3 || /[{}<>\r\n\x00-\x1f]/u.test(k))) throw inputError("Choose up to three short, literal keyword phrases from the narration.");
  try { return { safe_zone: captionSafeZone(value.safe_zone), keywords }; } catch (error) { throw inputError((error as Error).message); }
}
export async function inspectPresentationAssets(project: any, directory: string, options: { useMusic?: boolean; signal?: AbortSignal } = {}) {
  const warnings: string[] = [], assets = Array.isArray(project.presentation?.assets) ? project.presentation.assets : [];
  if (assets.length > 16) throw inputError("The presentation asset registry exceeds its limit.", 409);
  const musicPath = options.useMusic ? mediaPath(directory, project.music_filename, true) : null;
  let music: any = null;
  if (options.useMusic && !musicPath) warnings.push("The selected music file is unavailable; the preview contains the voice without music.");
  if (musicPath) {
    const sha256 = await fileHash(musicPath, options.signal), previous = assets.find(a => a.role === "music" && a.filename === project.music_filename);
    if (previous && previous.sha256 !== sha256) throw inputError("The music file changed after its permission details were recorded. Review the current file or render without music.", 409);
    const record = previous;
    music = { path: musicPath, sha256, provenance: record ? { rights_confirmed: record.rights_confirmed, source_url: record.source_url, license: record.license, attribution: record.attribution }
      : { rights_confirmed: null, source_url: null, license: null, attribution: null } };
    if (!record) warnings.push("Music provenance is unavailable. Permission and attribution have not been recorded for these file bytes.");
    else if (record.rights_confirmed !== true) throw inputError("Confirm permission for the selected music or render without it.", 409);
  }
  const accents: any[] = [];
  for (const accent of validateSoundAccents(project.presentation?.accents || [], project).filter(a => a.enabled)) {
    const asset = assets.find(a => a.id === accent.asset_id && a.role === "accent");
    const file = mediaPath(directory, asset?.filename)!;
    if (!UUID.test(asset.id) || !/^[a-f0-9]{64}$/.test(asset.sha256) || await fileHash(file, options.signal) !== asset.sha256) throw inputError("A sound accent changed after approval. Upload or review the current asset before rendering.", 409);
    accents.push({ ...accent, path: file, sha256: asset.sha256, provenance: { rights_confirmed: true, source_url: asset.source_url ?? null, license: asset.license ?? null, attribution: asset.attribution ?? null } });
  }
  const voiceFile = mediaPath(directory, project.audio_filename, true), imageFile = mediaPath(directory, project.image_filename, true);
  return { music, accents, warnings, voice_sha256: voiceFile ? await fileHash(voiceFile, options.signal) : null, image_sha256: imageFile ? await fileHash(imageFile, options.signal) : null };
}
export function registerPresentationApi(app: Express, deps: Dependencies) {
  const run = deps.execute || execute;
  const probe = async (file: string) => {
    const output = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", file], { timeout: 30000 });
    const parsed = JSON.parse(output.stdout), duration = Number(parsed.format?.duration);
    if (!Array.isArray(parsed.streams) || parsed.streams.length !== 1 || parsed.streams[0].codec_type !== "audio" || !Number.isFinite(duration) || duration <= 0 || duration > 3600) throw inputError("Choose a decodable audio-only asset up to one hour long.", 415);
    return duration;
  };
  app.get("/api/projects/:project_id/presentation", (req, res, next) => { try {
    const p = deps.loadProject(req.params.project_id); res.json({ ending: resolveEnding(p), sound: soundPolicy(p), captions: p.presentation?.captions || { safe_zone: { preset: "legacy" }, keywords: [] }, shorts: resolveShorts(p), visual: resolveVisual(p), assets: p.presentation?.assets || [], accents: p.presentation?.accents || [], note: "Safe-zone presets are editable layout choices, not guarantees about every platform interface." });
  } catch (error) { next(error); } });
  app.put("/api/projects/:project_id/presentation", async (req, res, next) => { try {
    const value = fields(req.body, ["ending", "sound", "captions", "accents", "music_provenance", "shorts", "visual"]), initial = deps.loadProject(req.params.project_id);
    const directory = deps.projectDirectory(initial.id), updated = { ...(initial.presentation || {}), version: 1 };
    if (value.ending !== undefined) updated.ending = validateEndingSettings(value.ending);
    if (value.sound !== undefined) updated.sound = soundPolicy(initial, value.sound);
    if (value.captions !== undefined) updated.captions = captionSettings(value.captions);
    if (value.shorts !== undefined) updated.shorts = validateShortsSettings(value.shorts);
    if (value.visual !== undefined) updated.visual = validateVisualSettings(value.visual);
    if (value.accents !== undefined) updated.accents = validateSoundAccents(value.accents, { ...initial, presentation: updated });
    if (value.music_provenance !== undefined) {
      const notes = provenance(value.music_provenance), file = mediaPath(directory, initial.music_filename)!;
      const sha256 = await fileHash(file), duration_seconds = await probe(file), previous = updated.assets?.find(a => a.role === "music" && a.filename === initial.music_filename && a.sha256 === sha256);
      const record = { id: previous?.id || randomUUID(), role: "music", filename: initial.music_filename, sha256, duration_seconds, bytes: fs.statSync(file).size, title: initial.music_source_name || initial.music_filename,
        ...notes, recorded_at: new Date().toISOString() };
      updated.assets = [...(updated.assets || []).filter(a => a.role !== "music"), record];
    }
    if (value.sound !== undefined) {
      const voice = mediaPath(directory, initial.audio_filename, true), image = mediaPath(directory, initial.image_filename, true);
      updated.review = { voice_sha256: voice ? await fileHash(voice) : null, visual_signature: visualReviewSignature(initial, image ? await fileHash(image) : null) };
    }
    const p = deps.loadProject(initial.id);
    if (p.audio_filename !== initial.audio_filename || p.music_filename !== initial.music_filename || p.image_filename !== initial.image_filename || JSON.stringify(p.presentation || {}) !== JSON.stringify(initial.presentation || {})) throw inputError("The media or presentation settings changed during review. Reload before saving.", 409);
    p.presentation = updated; invalidate(p, "render"); deps.saveProject(p); res.json(deps.publicProject(p));
  } catch (error) { next(error); } });
  const narration = (p: any) => Number(p.audio_duration || p.captions?.cues?.at?.(-1)?.end || p.requested_seconds || 0);
  const sfxPlan = (p: any) => {
    const duration = narration(p), ending = resolveEnding(p);
    const events = planMotionSfx({ beats: p.package?.visual_beats || [], duration, mode: soundPolicy(p).motion_sfx,
      passages: storyPassageTimes(p, duration), loopEnding: ending.mode === "loop" });
    return { duration, total: duration + ending.duration_seconds, events };
  };
  app.get("/api/projects/:project_id/retention-lint", (req, res, next) => { try {
    const p = deps.loadProject(req.params.project_id), duration = narration(p);
    res.json(retentionLint(p, { passages: storyPassageTimes(p, duration), useMusic: req.query.use_music !== "false", burnCaptions: req.query.burn_captions !== "false" }));
  } catch (error) { next(error); } });
  app.get("/api/projects/:project_id/motion-sfx", (req, res, next) => { try {
    const p = deps.loadProject(req.params.project_id), plan = sfxPlan(p);
    res.json({ mode: soundPolicy(p).motion_sfx, events: plan.events, note: "Abstract transition sounds synthesized locally from the camera plan; no third-party audio." });
  } catch (error) { next(error); } });
  app.get("/api/projects/:project_id/motion-sfx/audio", (req, res, next) => { try {
    const p = deps.loadProject(req.params.project_id), plan = sfxPlan(p);
    if (!plan.events.length || !(plan.total > 0)) throw inputError("There are no camera sound effects to preview. Choose subtle or expressive effects and plan the camera first.", 404);
    res.setHeader("Cache-Control", "no-store"); res.type("audio/wav").send(motionSfxTrack(plan.events, plan.total).wav);
  } catch (error) { next(error); } });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 8 } });
  app.post("/api/projects/:project_id/presentation/assets", upload.single("file"), async (req, res, next) => {
    let temporary: string | undefined, committed: string | undefined;
    try {
      const initial = deps.loadProject(req.params.project_id), directory = fs.realpathSync(deps.projectDirectory(initial.id));
      if ((initial.presentation?.assets || []).length >= 16) throw inputError("Review the existing sound asset registry before adding more files.", 409);
      if (!req.file) throw inputError("Choose a local musical accent file.");
      const extension = path.extname(req.file.originalname).toLowerCase(); if (![".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"].includes(extension)) throw inputError("Choose a WAV, MP3, M4A, FLAC, OGG or AAC sound asset.", 415);
      const notes = provenance({ rights_confirmed: req.body.rights_confirmed === "true", source_url: req.body.source_url || null, license: req.body.license || null, attribution: req.body.attribution || null });
      if (!notes.rights_confirmed) throw inputError("Confirm permission to use this local musical asset before adding it.");
      const id = randomUUID(); temporary = path.join(directory, `.sound-upload-${id}.tmp`); fs.writeFileSync(temporary, req.file.buffer, { flag: "wx" });
      const duration_seconds = await probe(temporary); if (duration_seconds > 30) throw inputError("Choose a short sound accent up to 30 seconds long.", 415);
      await run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-i", temporary, "-map", "0:a:0", "-f", "null", "-"], { timeout: 60000 });
      const filename = `sound-asset-${id}${extension}`, sha256 = await fileHash(temporary);
      const p = deps.loadProject(initial.id); if ((p.presentation?.assets || []).length >= 16) throw inputError("The sound asset registry changed. Review it before adding another asset.", 409);
      committed = path.join(directory, filename); fs.linkSync(temporary, committed);
      const record = { id, role: "accent", filename, sha256, duration_seconds, bytes: req.file.buffer.length, title: path.basename(req.file.originalname).slice(0, 200), ...notes, recorded_at: new Date().toISOString() };
      p.presentation = { ...(p.presentation || {}), version: 1, assets: [...(p.presentation?.assets || []), record] };
      deps.saveProject(p); committed = undefined; res.json({ project: deps.publicProject(p), asset: record });
    } catch (error) { next(error); }
    finally { for (const file of [temporary, committed]) if (file && fs.existsSync(file)) fs.unlinkSync(file); }
  });
  app.get("/api/projects/:project_id/presentation/assets/:asset_id/audio", async (req, res, next) => { try {
    const p = deps.loadProject(req.params.project_id), asset = p.presentation?.assets?.find(a => a.id === req.params.asset_id);
    if (!UUID.test(req.params.asset_id) || !asset) throw inputError("Sound asset not found.", 404);
    const file = mediaPath(deps.projectDirectory(p.id), asset.filename)!;
    if (await fileHash(file) !== asset.sha256) throw inputError("The saved sound asset changed.", 409);
    res.setHeader("Cache-Control", "no-store"); res.sendFile(file);
  } catch (error) { next(error); } });
}
