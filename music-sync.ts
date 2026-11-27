/** Beat-aware music (SH4-02): the local tempo and beat analysis of the selected
 * music, cached per file bytes, and what the export and preview take from it.
 */
import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
import { soundPolicy } from "./sound-director.js";

export const MUSIC_ANALYSIS_VERSION = 1;
const identity = (file: string) => { const stat = fs.statSync(file); return [stat.size, Math.round(stat.mtimeMs)]; };
async function fileSha256(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any;
  projectDirectory: (id: string) => string; runEngine: (args: string[]) => Promise<any>; engineAvailable: () => boolean; ffmpegPath: () => string };

/** The beat analysis of the project's music, measured once per file bytes. */
export async function ensureMusicAnalysis(project: any, deps: Pick<Dependencies, "projectDirectory" | "runEngine" | "engineAvailable" | "ffmpegPath">, known?: { path: string; sha256: string }) {
  if (!project.music_filename) return null;
  const file = known?.path || path.join(deps.projectDirectory(project.id), project.music_filename);
  if (!fs.existsSync(file)) return null;
  const sha256 = known?.sha256 || await fileSha256(file);
  const saved = project.music_analysis;
  if (saved?.version === MUSIC_ANALYSIS_VERSION && saved.music_sha256 === sha256) {
    if (JSON.stringify(saved.identity) !== JSON.stringify(identity(file))) project.music_analysis = { ...saved, identity: identity(file) };
    return project.music_analysis;
  }
  if (!deps.engineAvailable()) throw inputError("The local media engine is needed to measure the music's beat.", 503);
  const result = await deps.runEngine(["analyze-music", "--input", file, "--ffmpeg", deps.ffmpegPath()]);
  const beats = (Array.isArray(result?.beats) ? result.beats : []).filter((time: any) => typeof time === "number" && Number.isFinite(time) && time >= 0).slice(0, 4000);
  project.music_analysis = { version: MUSIC_ANALYSIS_VERSION, music_filename: project.music_filename, music_sha256: sha256, identity: identity(file),
    engine: String(result?.engine || "").slice(0, 40), tempo_bpm: Number.isFinite(result?.tempo_bpm) ? result.tempo_bpm : null,
    confidence: Number.isFinite(result?.confidence) ? result.confidence : null, reliable: result?.reliable === true && beats.length >= 4,
    beats: result?.reliable === true ? beats : [], measured_at: new Date().toISOString() };
  return project.music_analysis;
}

/** Beats the preview may use: only for the current music bytes and when beat timing is on. */
export function previewMusicBeats(project: any, directory: string): number[] | null {
  const saved = project?.music_analysis;
  try {
    if (!saved?.reliable || soundPolicy(project).music_sync !== "beats" || saved.music_filename !== project.music_filename) return null;
    const file = path.join(directory, project.music_filename);
    return fs.existsSync(file) && JSON.stringify(identity(file)) === JSON.stringify(saved.identity) ? saved.beats : null;
  } catch { return null; }
}

export function registerMusicSyncApi(app: Express, deps: Dependencies) {
  app.post("/api/projects/:project_id/music/analyze", async (req, res, next) => { try {
    const initial = deps.loadProject(req.params.project_id);
    if (!initial.music_filename) throw inputError("Choose a music file first.", 409);
    const analysis = await ensureMusicAnalysis(initial, deps);
    const project = deps.loadProject(initial.id);
    if (project.music_filename !== initial.music_filename) throw inputError("The music changed while it was measured. Measure it again.", 409);
    project.music_analysis = analysis; deps.saveProject(project);
    res.json({ analysis: { tempo_bpm: analysis?.tempo_bpm ?? null, confidence: analysis?.confidence ?? null, reliable: analysis?.reliable === true, beats: analysis?.beats?.length ?? 0 },
      project: deps.publicProject(project) });
  } catch (error) { next(error); } });
}
