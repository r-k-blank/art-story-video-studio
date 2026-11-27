/** A copy of the current voice without its leading silence (SH1-03).
 *
 * Short-form viewers decide in the first second, so a voice that starts late
 * loses them before the hook. Studio never edits the adopted master: it writes
 * a new WAV next to it, offers it for listening and uses it only after the
 * editor confirms. The cut needs two independent signals, the aligned first
 * word and a measured quiet opening, and keeps a margin before the word so no
 * sound of it is cut.
 */
import type { Express } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { inputError } from "./studio-core.js";
import { cancelled, execute, jobStage } from "./studio-runtime.js";
import { applyProjectAudio } from "./voice-manifest.js";

export const LEAD_TRIM_VERSION = 1;
export const LEAD_TRIM = {
  /** A first word later than this is worth trimming (plan SH1-03). */
  triggerSeconds: .25,
  /** Audio kept before the first word, so its onset is never cut. */
  marginSeconds: .06,
  minimumTrimSeconds: .1,
  /** Quiet means below this level for at least `minimumQuietSeconds`. */
  noiseDb: -40,
  minimumQuietSeconds: .1,
  fadeInSeconds: .01,
} as const;
const TRIMMED_FILE = /^voice-trimmed-[a-f0-9-]{36}\.wav$/;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

/** End of the quiet stretch that opens the file, read from ffmpeg
 * silencedetect output over the first `window` seconds, or null when the file
 * does not open quietly.
 */
export function leadingQuietEnd(stderr: string, window: number): number | null {
  const starts = [...stderr.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)].map(match => Number(match[1]));
  const ends = [...stderr.matchAll(/silence_end:\s*(-?\d+(?:\.\d+)?)/g)].map(match => Number(match[1]));
  if (!starts.length || !(starts[0] <= .02)) return null;
  // A quiet stretch that lasts the whole window has no reported end.
  const end = ends.length ? ends[0] : window;
  return Number.isFinite(end) && end > 0 ? Math.min(end, window) : null;
}

export type LeadTrimDecision = { trim_seconds: number; first_word_seconds: number; quiet_until_seconds: number } | { reason: string };
/** Where to cut, from the aligned first word and the measured quiet opening. */
export function leadTrimPoint(firstWord: number, quietUntil: number | null): LeadTrimDecision {
  if (!Number.isFinite(firstWord) || firstWord <= LEAD_TRIM.triggerSeconds) return { reason: `The voice already starts within ${LEAD_TRIM.triggerSeconds} s.` };
  if (quietUntil === null || !Number.isFinite(quietUntil)) return { reason: "The opening of the voice is not quiet enough to cut without losing sound." };
  // Rounded down to the millisecond (never towards the word); the epsilon absorbs float error.
  const trim = Math.floor((Math.min(firstWord, quietUntil) - LEAD_TRIM.marginSeconds) * 1000 + 1e-6) / 1000;
  if (!(trim >= LEAD_TRIM.minimumTrimSeconds)) return { reason: `Less than ${LEAD_TRIM.minimumTrimSeconds} s of quiet audio can be removed safely.` };
  return { trim_seconds: trim, first_word_seconds: round3(firstWord), quiet_until_seconds: round3(quietUntil) };
}

type Dependencies = { loadProject: (id: string) => any; saveProject: (project: any) => void; publicProject: (project: any) => any;
  projectDirectory: (id: string) => string; execute?: typeof execute };

const hashes = new Map<string, string>();
/** SHA-256 of a media file, cached by path, size and modification time. */
function fileSha256(file: string): string {
  const info = fs.statSync(file), key = `${file}\n${info.size}\n${info.mtimeMs}`;
  const known = hashes.get(key);
  if (known) return known;
  const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (hashes.size > 64) hashes.clear();
  hashes.set(key, digest);
  return digest;
}

export function registerVoiceLeadTrimApi(app: Express, deps: Dependencies) {
  const run = deps.execute ?? execute;
  const directory = (id: string) => deps.projectDirectory(id);
  const fileUrl = (id: string, filename: string, stamp: string) => `/api/projects/${id}/files/${filename}?v=${encodeURIComponent(stamp)}`;

  /** The current voice file with its hash, or why the trim cannot be judged. */
  function source(project: any): { file: string; sha256: string } | { reason: string } {
    const filename = project.audio_filename;
    if (typeof filename !== "string" || path.basename(filename) !== filename) return { reason: "Add the voice-over first." };
    const file = path.join(directory(project.id), filename);
    if (!fs.existsSync(file)) return { reason: "The voice-over file is missing. Upload or adopt it again." };
    return { file, sha256: fileSha256(file) };
  }
  /** The aligned first word, only when the captions were aligned to exactly this file. */
  function firstWord(project: any, sha256: string): number | null {
    const words = Array.isArray(project.captions?.words) ? project.captions.words : [];
    const start = Number(words[0]?.start);
    return words.length && project.captions?.audio_sha256 === sha256 && Number.isFinite(start) ? start : null;
  }
  function currentProposal(project: any, sha256: string | null) {
    const proposal = project.voice_lead_trim;
    if (!proposal || !sha256 || proposal.source?.sha256 !== sha256 || proposal.source?.filename !== project.audio_filename
      || !TRIMMED_FILE.test(String(proposal.filename)) || !fs.existsSync(path.join(directory(project.id), proposal.filename))) return null;
    return proposal;
  }
  function view(project: any) {
    const base = { version: LEAD_TRIM_VERSION, trigger_seconds: LEAD_TRIM.triggerSeconds, margin_seconds: LEAD_TRIM.marginSeconds,
      applied: project.audio_derivation?.kind === "lead-trim" && project.audio_derivation.filename === project.audio_filename ? project.audio_derivation : null };
    const current = source(project);
    if ("reason" in current) return { ...base, first_word_seconds: null, needed: false, reason: current.reason, proposal: null };
    const first = firstWord(project, current.sha256);
    const proposal = currentProposal(project, current.sha256);
    const reason = first === null ? "Align the current voice to measure where the first word starts." : null;
    return { ...base, first_word_seconds: first === null ? null : round3(first), needed: first !== null && first > LEAD_TRIM.triggerSeconds, reason,
      proposal: proposal && { ...proposal, audio_url: fileUrl(project.id, proposal.filename, proposal.created_at) } };
  }

  async function probe(file: string): Promise<{ duration: number; codec: string; sampleRate: number; channels: number; container: string }> {
    const report = await run("ffprobe", ["-v", "error", "-show_entries", "format=format_name,duration:stream=codec_type,codec_name,sample_rate,channels",
      "-select_streams", "a:0", "-of", "json", file], { timeout: 30000 });
    const parsed = JSON.parse(report.stdout), stream = parsed.streams?.[0];
    const result = { duration: Number(parsed.format?.duration), codec: String(stream?.codec_name || ""), sampleRate: Number(stream?.sample_rate),
      channels: Number(stream?.channels), container: String(parsed.format?.format_name || "") };
    if (stream?.codec_type !== "audio" || !(result.duration > 0)) throw inputError("The voice-over cannot be measured.", 415);
    return result;
  }

  app.get("/api/projects/:project_id/voice/lead-trim", (req, res, next) => {
    try { res.json(view(deps.loadProject(req.params.project_id))); } catch (error) { next(error); }
  });

  app.post("/api/projects/:project_id/voice/lead-trim", async (req, res, next) => {
    let temporary: string | null = null;
    try {
      const project = deps.loadProject(req.params.project_id);
      const current = source(project);
      if ("reason" in current) throw inputError(current.reason, 409);
      const first = firstWord(project, current.sha256);
      if (first === null) throw inputError("Align the current voice first so Studio knows where the first word starts.", 409);
      const existing = currentProposal(project, current.sha256);
      if (existing) return res.json({ lead_trim: view(project), revision: project.revision });

      jobStage("Measuring the quiet opening");
      const window = round3(first + .5);
      const measured = await run("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", "-t", String(window), "-i", current.file, "-map", "0:a:0",
        "-af", `silencedetect=noise=${LEAD_TRIM.noiseDb}dB:d=${LEAD_TRIM.minimumQuietSeconds}`, "-f", "null", "-"], { timeout: 60000 });
      const decision = leadTrimPoint(first, leadingQuietEnd(measured.stderr, window));
      if ("reason" in decision) throw inputError(decision.reason, 409);
      cancelled();

      jobStage("Writing the trimmed voice");
      const original = await probe(current.file);
      // PCM keeps its sample format; a compressed upload is decoded once to 24-bit PCM.
      const codec = /^pcm_[a-z0-9]+$/.test(original.codec) && original.container.split(",").includes("wav") ? original.codec : "pcm_s24le";
      const filename = `voice-trimmed-${randomUUID()}.wav`, target = path.join(directory(project.id), filename);
      temporary = path.join(directory(project.id), `.voice-trim-${randomUUID()}.wav`);
      await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", current.file, "-map", "0:a:0", "-af",
        `atrim=start=${decision.trim_seconds},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${LEAD_TRIM.fadeInSeconds}`, "-c:a", codec, "-f", "wav", temporary], { timeout: 120000 });
      const written = await probe(temporary);
      if (!/^pcm_/.test(written.codec) || written.channels !== original.channels || written.sampleRate !== original.sampleRate
        || Math.abs(written.duration - (original.duration - decision.trim_seconds)) > .25) throw new Error("The trimmed voice did not validate.");
      await run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", temporary, "-map", "0:a:0", "-f", "null", "-"], { timeout: 60000 });
      cancelled();

      const latest = deps.loadProject(project.id), still = source(latest);
      if ("reason" in still || still.sha256 !== current.sha256 || latest.audio_filename !== project.audio_filename)
        throw inputError("The voice changed while the trim was prepared. Try again with the current voice.", 409);
      fs.renameSync(temporary, target);
      temporary = null;
      const previous = latest.voice_lead_trim?.filename;
      // A replaced proposal that was never used is derived data; adopted audio is kept.
      if (TRIMMED_FILE.test(String(previous)) && previous !== latest.audio_filename && previous !== filename) fs.rmSync(path.join(directory(project.id), previous), { force: true });
      latest.voice_lead_trim = { version: LEAD_TRIM_VERSION, filename, sha256: fileSha256(target), bytes: fs.statSync(target).size,
        duration_seconds: round3(written.duration), sample_rate: written.sampleRate, channels: written.channels, codec: written.codec,
        trim_seconds: decision.trim_seconds, first_word_seconds: decision.first_word_seconds, quiet_until_seconds: decision.quiet_until_seconds,
        margin_seconds: LEAD_TRIM.marginSeconds, fade_in_seconds: LEAD_TRIM.fadeInSeconds, noise_floor_db: LEAD_TRIM.noiseDb,
        source: { filename: latest.audio_filename, sha256: current.sha256, duration_seconds: round3(original.duration), voice_take_id: latest.voice_take_id ?? null },
        created_at: new Date().toISOString() };
      deps.saveProject(latest);
      res.json({ lead_trim: view(latest), revision: latest.revision });
    } catch (error) { next(error); }
    finally { if (temporary) fs.rmSync(temporary, { force: true }); }
  });

  app.post("/api/projects/:project_id/voice/lead-trim/adopt", (req, res, next) => {
    try {
      if (req.body?.auditioned !== true) throw inputError("Listen to the trimmed voice and confirm it before using it.");
      const project = deps.loadProject(req.params.project_id);
      const current = source(project);
      const proposal = "reason" in current ? null : currentProposal(project, current.sha256);
      if (!proposal) throw inputError("The voice changed after this trim was prepared. Prepare the trim again.", 409);
      const file = path.join(directory(project.id), proposal.filename);
      if (fs.statSync(file).size !== proposal.bytes || fileSha256(file) !== proposal.sha256) throw inputError("The trimmed voice changed on disk. Prepare the trim again.", 409);
      const { audio_url: _url, version: _version, ...recorded } = proposal;
      applyProjectAudio(project, { filename: proposal.filename, duration_seconds: proposal.duration_seconds,
        // A trimmed MyVoice take keeps its provenance; the derivation names the exact source.
        voice_take_id: project.voice_take_id ?? undefined, manifest: project.voice_manifest ?? undefined,
        derivation: { kind: "lead-trim", version: LEAD_TRIM_VERSION, ...recorded, adopted_at: new Date().toISOString(), auditioned: true } });
      project.voice_lead_trim = null;
      deps.saveProject(project);
      res.json(deps.publicProject(project));
    } catch (error) { next(error); }
  });
}
