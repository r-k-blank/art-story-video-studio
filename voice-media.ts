import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { inputError } from "./studio-core.js";
import { execute } from "./studio-runtime.js";
import { voiceIntentPayloadSHA256, voiceJobMatchesIntent } from "./voice-revision-intent.js";
import { isDraftPreview, isProductionSnapshot } from "./production-context.js";
import { pronunciationCurrent, verifiedPronunciation } from "./voice-pronunciation.js";
import type { PronunciationMap } from "./pronunciation.js";
import { applyProjectAudio, voiceConfigurationSHA256, voiceTextSHA256,
  type VoiceSourceSnapshot, type VoiceTake, type VoiceTakeManifest } from "./voice-manifest.js";

export type { VoiceSourceSnapshot, VoiceTake, VoiceTakeManifest } from "./voice-manifest.js";
type Configuration = { root: string; voiceId: string };
export type VoiceMediaDependencies = {
  projectDirectory: (projectId: string) => string;
  loadProject: (projectId: string) => any;
  saveProject: (project: any) => void;
  configuration: () => Configuration;
  verifySource: (operation: any, signal?: AbortSignal) => Promise<VoiceSourceSnapshot>;
  execute?: (file: string, args: readonly string[], options?: any) => Promise<{ stdout: string; stderr: string }>;
};
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SECONDS = 600;
const ENGINES = new Set(["indextts", "cosyvoice"]);
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw inputError("Stopped preparing local voice. The previous audio was preserved.", 409); };
const stale = () => inputError("This voice take no longer matches the approved script, selected voice or MyVoice settings. Prepare a new take.", 409);
const invalid = () => inputError("The saved voice take or its provenance is invalid.", 409);
const hashObject = (value: unknown) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const stamp = () => new Date().toISOString();
function intentHash(payload: any, revision?: any): string {
  try { return voiceIntentPayloadSHA256(payload, revision); } catch { throw invalid(); }
}

function identifier(value: unknown): asserts value is string { if (typeof value !== "string" || !UUID.test(value)) throw invalid(); }
function hash(value: unknown): asserts value is string { if (typeof value !== "string" || !SHA.test(value)) throw invalid(); }
function isObject(value: unknown): value is Record<string, any> { return !!value && typeof value === "object" && !Array.isArray(value); }
function sourceHashes(value: any): { config: string | null; performance: string | null; runtime: string | null } {
  return Object.fromEntries(["config", "performance", "runtime"].map(key => {
    const result = value?.[key] ?? null;
    if (result !== null) hash(result);
    return [key, result];
  })) as any;
}
function runtimeVersions(value: any): Record<string, string | null> | null {
  if (!isObject(value)) return null;
  const result: Record<string, string | null> = {};
  for (const key of ["python", "torch", "transformers", "indextts", "cosyvoice", "engine_version", "model_version", "catalog_version"]) {
    if (value[key] === null) result[key] = null;
    else if (typeof value[key] === "string" && value[key].length <= 100) result[key] = value[key];
  }
  return Object.keys(result).length ? result : null;
}
function catalogHash(value: any): string | null { if (value == null) return null; hash(value); return value; }
function configurationMatches(project: any, scriptHash: string, configurationHash: string, configuration: Configuration, pronunciation?: PronunciationMap): boolean {
  return (project.package?.status === "editor_approved" || isDraftPreview(project)) && typeof project.package?.script === "string"
    && voiceTextSHA256(project.package.script) === scriptHash && voiceConfigurationSHA256(configuration) === configurationHash
    && pronunciationCurrent(project, pronunciation);
}
function spokenMatches(map: any, displayHash: string, spokenText: string): boolean {
  try {
    if (!map) return voiceTextSHA256(spokenText) === displayHash;
    const verified = verifiedPronunciation(map);
    return verified.display_sha256 === displayHash && verified.spoken_text === spokenText;
  } catch { return false; }
}
function cacheKey(manifest: Omit<VoiceTakeManifest, "cache"> | VoiceTakeManifest): string {
  return hashObject({ version: manifest.version, project_id: manifest.project_id, operation_id: manifest.operation_id,
    job_id: manifest.job_id, script_sha256: manifest.script_sha256, configuration_sha256: manifest.configuration_sha256,
    request_payload_sha256: manifest.request_payload_sha256, voice_id: manifest.voice.id,
    reference_sha256: manifest.voice.reference_sha256, data_root_id: manifest.data_root_id,
    audio: manifest.audio, processing: manifest.processing, provenance: manifest.provenance,
    ...(manifest.revision ? { request: manifest.request, revision: manifest.revision } : {}),
    ...(manifest.pronunciation ? { pronunciation: manifest.pronunciation, spoken_sha256: manifest.spoken_sha256 } : {}) });
}

/** Immutable local masters. Preparing enables audition; only adopt() changes the
 * active project, and only after the caller confirms that the take was heard.
 */
export class VoiceMediaStore {
  private run: NonNullable<VoiceMediaDependencies["execute"]>;
  private locks = new Map<string, Promise<void>>();
  constructor(private dependencies: VoiceMediaDependencies) { this.run = dependencies.execute ?? execute; }

  private async serial<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.locks.set(projectId, current);
    await previous;
    try { return await action(); } finally { release(); if (this.locks.get(projectId) === current) this.locks.delete(projectId); }
  }
  private projectDirectory(projectId: string): string {
    this.dependencies.loadProject(projectId);
    const actual = fs.realpathSync(this.dependencies.projectDirectory(projectId));
    if (!fs.statSync(actual).isDirectory()) throw invalid();
    return actual;
  }
  private directory(projectId: string, name: "takes" | "staging", create = false): string {
    const project = this.projectDirectory(projectId);
    let folder = project;
    for (const part of ["voice", name]) {
      folder = path.join(folder, part);
      if (!fs.existsSync(folder)) {
        if (!create) throw inputError("Voice take not found.", 404);
        fs.mkdirSync(folder);
      }
      const info = fs.lstatSync(folder);
      if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
      const relative = path.relative(project, fs.realpathSync(folder));
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid();
    }
    return folder;
  }
  private manifest(projectId: string, takeId: string): VoiceTakeManifest {
    identifier(takeId);
    const file = path.join(this.directory(projectId, "takes"), `${takeId}.json`);
    if (!fs.existsSync(file)) throw inputError("Voice take not found.", 404);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_MANIFEST_BYTES) throw invalid();
    let value: VoiceTakeManifest;
    try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw invalid(); }
    if (value?.version !== 1 || value.take_id !== takeId || value.project_id !== projectId
      || value.filename !== `voice-take-${takeId}.wav`) throw invalid();
    identifier(value.operation_id); identifier(value.job_id); identifier(value.plan_id); identifier(value.voice?.id);
    for (const result of [value.script_sha256, value.configuration_sha256, value.data_root_id,
      value.request_payload_sha256, value.voice.reference_sha256, value.audio?.sha256, value.cache?.key]) hash(result);
    if (!isObject(value.request) || typeof value.request.text !== "string"
      || !spokenMatches(value.pronunciation, value.script_sha256, value.request.text)
      || (value.pronunciation && value.spoken_sha256 !== value.pronunciation.spoken_sha256)
      || value.request.voice_id !== value.voice.id || !ENGINES.has(value.request.engine)
      || value.request.external_request_id !== `studio:${projectId}:${value.operation_id}`
      || intentHash(value.request, value.revision) !== value.request_payload_sha256
      || value.processing?.policy !== "unaltered-myvoice-master" || value.processing.full_decode_verified !== true
      || value.cache.scope !== "same-completed-job-and-actual-master" || value.cache.deterministic_resynthesis_claimed !== false
      || value.cache.key !== cacheKey(value) || typeof value.voice.name !== "string" || value.voice.name.length > 200
      || !Number.isFinite(Date.parse(value.created_at))) throw invalid();
    this.validAudio(value.audio);
    return value;
  }
  private validAudio(audio: any): void {
    if (!isObject(audio) || !Number.isSafeInteger(audio.bytes) || audio.bytes < 44 || audio.bytes > MAX_AUDIO_BYTES
      || !Number.isFinite(audio.duration_seconds) || audio.duration_seconds <= 0 || audio.duration_seconds > MAX_SECONDS
      || !Number.isInteger(audio.channels) || audio.channels < 1 || audio.channels > 2
      || !Number.isInteger(audio.sample_rate) || audio.sample_rate < 8000 || audio.sample_rate > 192000
      || typeof audio.codec !== "string" || !/^pcm_[a-z0-9_]+$/.test(audio.codec)) throw invalid();
  }
  private audioPath(projectId: string, manifest: VoiceTakeManifest): string {
    const project = this.projectDirectory(projectId);
    const candidate = path.join(project, manifest.filename);
    if (!fs.existsSync(candidate)) throw inputError("The saved voice master is missing. Prepare the audio again.", 409);
    const info = fs.lstatSync(candidate);
    if (!info.isFile() || info.isSymbolicLink() || path.dirname(fs.realpathSync(candidate)) !== project
      || info.size !== manifest.audio.bytes) throw inputError("The saved voice master changed. Prepare the audio again.", 409);
    return candidate;
  }
  private async fileHash(file: string, signal?: AbortSignal): Promise<string> {
    cancelled(signal);
    const before = fs.statSync(file);
    if (before.size > MAX_AUDIO_BYTES) throw invalid();
    const result = createHash("sha256"); let bytes = 0;
    for await (const chunk of createReadStream(file, { signal, highWaterMark: 64 * 1024 })) {
      cancelled(signal); bytes += chunk.length;
      if (bytes > MAX_AUDIO_BYTES) throw invalid();
      result.update(chunk);
    }
    const after = fs.statSync(file);
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw inputError("The voice master changed during validation. Try again.", 409);
    return result.digest("hex");
  }
  private dto(project: any, manifest: VoiceTakeManifest, reused = false): VoiceTake {
    return { take_id: manifest.take_id, operation_id: manifest.operation_id, job_id: manifest.job_id, project_id: manifest.project_id,
      duration_seconds: manifest.audio.duration_seconds, sha256: manifest.audio.sha256,
      audio_url: `/api/projects/${manifest.project_id}/voice/takes/${manifest.take_id}/audio`,
      voice_name: manifest.voice.name, created_at: manifest.created_at, sample_rate: manifest.audio.sample_rate,
      channels: manifest.audio.channels, adopted: project.voice_take_id === manifest.take_id && project.audio_filename === manifest.filename,
      stale: !configurationMatches(project, manifest.script_sha256, manifest.configuration_sha256, this.dependencies.configuration(), manifest.pronunciation),
      ...(reused ? { cache_reused: true } : {}),
      ...(manifest.revision ? { revision_kind: manifest.revision.kind, source_operation_id: manifest.revision.source_operation_id } : {}) };
  }
  private operation(projectId: string, value: any): any {
    if (!isObject(value) || value.project_id !== projectId || value.job?.status !== "completed") throw inputError("Complete the local voice job before preparing its audio.", 409);
    identifier(value.operation_id); identifier(value.plan_id); identifier(value.job.id); identifier(value.voice?.id);
    hash(value.script_sha256); hash(value.payload_sha256); hash(value.data_root_id); hash(value.voice.reference_sha256);
    if (!isObject(value.configuration) || typeof value.configuration.root !== "string" || value.configuration.voiceId !== value.voice.id
      || !isObject(value.payload) || typeof value.payload.text !== "string" || !value.payload.text.trim()
      || Array.from(value.payload.text).length > 2000 || !ENGINES.has(value.payload.engine)
      || value.payload.voice_id !== value.voice.id || value.payload.external_request_id !== `studio:${projectId}:${value.operation_id}`
      || value.job.request_payload_sha256 !== value.payload_sha256 || value.job.external_request_id !== value.payload.external_request_id
      || value.job.text !== value.payload.text || value.job.engine !== value.payload.engine || value.job.voice_id !== value.voice.id
      || intentHash(value.payload, value.revision) !== value.payload_sha256
      || (value.revision && !voiceJobMatchesIntent(value.job, value))
      || !spokenMatches(value.pronunciation, value.script_sha256, value.payload.text)
      || (value.pronunciation && value.spoken_sha256 !== value.pronunciation.spoken_sha256)) throw invalid();
    const snapshot = JSON.parse(JSON.stringify(value));
    this.assertCurrent(projectId, snapshot.script_sha256, voiceConfigurationSHA256(snapshot.configuration), snapshot.pronunciation);
    return snapshot;
  }
  private assertCurrent(projectId: string, scriptHash: string, configurationHash: string, pronunciation?: PronunciationMap): any {
    const project = this.dependencies.loadProject(projectId);
    if (!configurationMatches(project, scriptHash, configurationHash, this.dependencies.configuration(), pronunciation)) throw stale();
    return project;
  }
  private async verifiedSource(operation: any, signal?: AbortSignal): Promise<VoiceSourceSnapshot> {
    cancelled(signal);
    const current = await this.dependencies.verifySource(operation, signal);
    cancelled(signal);
    if (current?.voice_id !== operation.voice.id || current.reference_sha256 !== operation.voice.reference_sha256
      || current.data_root_id !== operation.data_root_id) throw stale();
    return { voice_id: current.voice_id, reference_sha256: current.reference_sha256, data_root_id: current.data_root_id,
      source_sha256: sourceHashes(current.source_sha256), catalog_sha256: catalogHash(current.catalog_sha256),
      runtime_versions: runtimeVersions(current.runtime_versions) ?? undefined };
  }
  private async probe(file: string, expectedDuration: unknown, signal?: AbortSignal): Promise<Omit<VoiceTakeManifest["audio"], "sha256" | "bytes">> {
    cancelled(signal);
    try {
      const report = await this.run("ffprobe", ["-v", "error", "-show_entries",
        "format=format_name,duration:stream=codec_type,codec_name,sample_rate,channels,duration", "-of", "json", file], { timeout: 30000, signal });
      cancelled(signal);
      const parsed = JSON.parse(report.stdout);
      const stream = parsed.streams?.[0];
      const duration = Number(parsed.format?.duration ?? stream?.duration);
      const sampleRate = Number(stream?.sample_rate), channels = Number(stream?.channels);
      if (!Array.isArray(parsed.streams) || parsed.streams.length !== 1 || stream?.codec_type !== "audio"
        || !String(parsed.format?.format_name).split(",").includes("wav") || !/^pcm_[a-z0-9_]+$/.test(stream.codec_name)
        || !Number.isFinite(duration) || duration <= 0 || duration > MAX_SECONDS
        || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000
        || !Number.isInteger(channels) || channels < 1 || channels > 2
        || (typeof expectedDuration === "number" && (!Number.isFinite(expectedDuration) || Math.abs(expectedDuration - duration) > .25))) {
        throw new Error();
      }
      await this.run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-i", file,
        "-map", "0:a:0", "-f", "null", "-"], { timeout: 60000, signal });
      cancelled(signal);
      return { duration_seconds: duration, sample_rate: sampleRate, channels, codec: stream.codec_name };
    } catch {
      cancelled(signal);
      throw inputError("The MyVoice master is not a complete, decodable PCM WAV with the expected duration. The previous audio was preserved.", 415);
    }
  }
  private writeManifest(projectId: string, manifest: VoiceTakeManifest): void {
    const folder = this.directory(projectId, "takes", true);
    const content = JSON.stringify(manifest, null, 2);
    if (Buffer.byteLength(content) > MAX_MANIFEST_BYTES) throw invalid();
    const temporary = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      const descriptor = fs.openSync(temporary, "wx");
      try { fs.writeFileSync(descriptor, content); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
      fs.linkSync(temporary, path.join(folder, `${manifest.take_id}.json`));
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }

  async prepare(projectId: string, operationRecord: any, audio: Buffer, options: { signal?: AbortSignal } = {}): Promise<VoiceTake> {
    return this.serial(projectId, async () => {
      const operation = this.operation(projectId, operationRecord);
      const configurationHash = voiceConfigurationSHA256(operation.configuration);
      if (!Buffer.isBuffer(audio) || audio.length < 44 || audio.length > MAX_AUDIO_BYTES
        || audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") {
        throw inputError("The MyVoice response must be a WAV file no larger than 100 MB.", 415);
      }
      await this.verifiedSource(operation, options.signal);
      const staging = this.directory(projectId, "staging", true);
      const staged = path.join(staging, `${randomUUID()}.wav`);
      let master: string | undefined;
      try {
        const fd = fs.openSync(staged, "wx");
        try { fs.writeFileSync(fd, audio); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        const checked = await this.probe(staged, operation.job.duration_seconds, options.signal);
        const audioHash = await this.fileHash(staged, options.signal);
        const current = await this.verifiedSource(operation, options.signal);
        const project = this.assertCurrent(projectId, operation.script_sha256, configurationHash, operation.pronunciation);
        const takeId = randomUUID();
        const provenance = operation.provenance ?? {};
        const manifest: VoiceTakeManifest = {
          version: 1, take_id: takeId, project_id: projectId, operation_id: operation.operation_id,
          job_id: operation.job.id, plan_id: operation.plan_id, created_at: stamp(), filename: `voice-take-${takeId}.wav`,
          script_sha256: operation.script_sha256, configuration_sha256: configurationHash, data_root_id: operation.data_root_id,
          voice: { id: operation.voice.id, name: typeof operation.voice.name === "string" ? operation.voice.name.slice(0, 200) : "Saved MyVoice voice",
            reference_sha256: operation.voice.reference_sha256 },
          request_payload_sha256: operation.payload_sha256, request: operation.payload,
          ...(operation.revision ? { revision: operation.revision } : {}),
          ...(operation.pronunciation ? { pronunciation: operation.pronunciation, spoken_sha256: operation.spoken_sha256 } : {}),
          audio: { sha256: audioHash, bytes: audio.length, ...checked },
          processing: { policy: "unaltered-myvoice-master", full_decode_verified: true, reference_preparation: "myvoice-owned" },
          provenance: { provider: "myvoice", contract_version: 1,
            generation_source_sha256: sourceHashes(provenance.source_sha256), validation_source_sha256: sourceHashes(current.source_sha256),
            catalog_sha256: catalogHash(provenance.catalog_sha256 ?? current.catalog_sha256),
            generation_runtime_versions: runtimeVersions(provenance.runtime_versions),
            validation_runtime_versions: runtimeVersions(current.runtime_versions),
            runtime_note: "Missing generation runtime versions are unknown. This cache reuses an actual completed master; it does not claim deterministic resynthesis." },
          cache: { key: "", scope: "same-completed-job-and-actual-master", deterministic_resynthesis_claimed: false },
        };
        manifest.cache.key = cacheKey(manifest);
        for (const saved of this.listManifests(projectId)) {
          if (saved.cache.key !== manifest.cache.key) continue;
          try {
            const cached = this.audioPath(projectId, saved);
            if (await this.fileHash(cached, options.signal) === saved.audio.sha256) {
              await this.verifiedSource(operation, options.signal);
              const latest = this.assertCurrent(projectId, operation.script_sha256, configurationHash, operation.pronunciation);
              return this.dto(latest, saved, true);
            }
          } catch (error) { cancelled(options.signal); /* A damaged old take is never overwritten or used as a cache hit. */ }
        }
        cancelled(options.signal);
        await this.verifiedSource(operation, options.signal);
        this.assertCurrent(projectId, operation.script_sha256, configurationHash, operation.pronunciation);
        master = path.join(this.projectDirectory(projectId), manifest.filename);
        fs.linkSync(staged, master);
        this.writeManifest(projectId, manifest);
        master = undefined; // The validated immutable take is committed, even if no active project has adopted it.
        return this.dto(project, manifest);
      } finally {
        if (master && fs.existsSync(master)) fs.unlinkSync(master);
        if (fs.existsSync(staged)) fs.unlinkSync(staged);
      }
    });
  }
  private listManifests(projectId: string): VoiceTakeManifest[] {
    let folder: string;
    try { folder = this.directory(projectId, "takes"); } catch (error) { if ((error as any).status === 404) return []; throw error; }
    const files = fs.readdirSync(folder).filter(file => UUID.test(file.slice(0, -5)) && file.endsWith(".json"));
    if (files.length > 5000) throw inputError("The voice-take history exceeds its inspection limit.", 409);
    return files.map(file => this.manifest(projectId, file.slice(0, -5))).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  list(projectId: string): VoiceTake[] {
    const project = this.dependencies.loadProject(projectId);
    return this.listManifests(projectId).map(value => this.dto(project, value));
  }
  get(projectId: string, takeId: string): VoiceTake {
    return this.dto(this.dependencies.loadProject(projectId), this.manifest(projectId, takeId));
  }
  readAudio(projectId: string, takeId: string): string {
    const manifest = this.manifest(projectId, takeId);
    const file = this.audioPath(projectId, manifest);
    const content = fs.readFileSync(file);
    if (createHash("sha256").update(content).digest("hex") !== manifest.audio.sha256) throw inputError("The saved voice master changed. Prepare the audio again.", 409);
    return file;
  }
  private activeAudio(project: any, projectId: string): string {
    let file: any = null;
    if (typeof project.audio_filename === "string" && path.basename(project.audio_filename) === project.audio_filename) {
      try { const info = fs.statSync(path.join(this.projectDirectory(projectId), project.audio_filename)); file = [info.size, info.mtimeMs]; } catch {}
    }
    return hashObject([project.audio_filename, project.voice_take_id, project.audio_duration, file]);
  }
  async adopt(projectId: string, takeId: string, options: { signal?: AbortSignal; auditioned?: boolean } = {}): Promise<{ project: any; take: VoiceTake; reused: boolean }> {
    return this.commitTake(projectId, takeId, options, false);
  }
  async stageForPreview(projectId: string, takeId: string, options: { signal?: AbortSignal } = {}) {
    if (!isProductionSnapshot(this.dependencies.loadProject(projectId))) throw inputError("Preview staging is available only inside an isolated production run.", 409);
    return this.commitTake(projectId, takeId, options, true);
  }
  private async commitTake(projectId: string, takeId: string, options: { signal?: AbortSignal; auditioned?: boolean }, preview: boolean): Promise<{ project: any; take: VoiceTake; reused: boolean }> {
    return this.serial(projectId, async () => {
      if (!preview && options.auditioned !== true) throw inputError("Listen to the voice take and confirm it before adopting it.");
      const manifest = this.manifest(projectId, takeId);
      const original = this.assertCurrent(projectId, manifest.script_sha256, manifest.configuration_sha256, manifest.pronunciation);
      const active = this.activeAudio(original, projectId);
      const operation = { operation_id: manifest.operation_id, project_id: projectId, plan_id: manifest.plan_id,
        script_sha256: manifest.script_sha256, data_root_id: manifest.data_root_id, voice: manifest.voice,
        configuration: this.dependencies.configuration(), payload: manifest.request, payload_sha256: manifest.request_payload_sha256,
        ...(manifest.revision ? { revision: manifest.revision } : {}),
        ...(manifest.pronunciation ? { pronunciation: manifest.pronunciation, spoken_sha256: manifest.spoken_sha256 } : {}),
        job: { id: manifest.job_id, status: "completed", request_payload_sha256: manifest.request_payload_sha256 } };
      await this.verifiedSource(operation, options.signal);
      const file = this.audioPath(projectId, manifest);
      if (await this.fileHash(file, options.signal) !== manifest.audio.sha256) throw inputError("The saved voice master changed. Prepare the audio again.", 409);
      await this.verifiedSource(operation, options.signal);
      const latest = this.assertCurrent(projectId, manifest.script_sha256, manifest.configuration_sha256, manifest.pronunciation);
      if (this.activeAudio(latest, projectId) !== active) throw inputError("The active voice changed while this take was being checked. Review it before replacing the current audio.", 409);
      cancelled(options.signal);
      if (latest.voice_take_id === takeId && latest.audio_filename === manifest.filename) return { project: latest, take: this.dto(latest, manifest), reused: true };
      const project = structuredClone(latest);
      applyProjectAudio(project, { filename: manifest.filename, duration_seconds: manifest.audio.duration_seconds, voice_take_id: takeId,
        manifest: { version: 1, take_id: takeId, operation_id: manifest.operation_id, job_id: manifest.job_id,
          sha256: manifest.audio.sha256, request_payload_sha256: manifest.request_payload_sha256,
          script_sha256: manifest.script_sha256, reference_sha256: manifest.voice.reference_sha256,
          ...(manifest.pronunciation ? { pronunciation: manifest.pronunciation, spoken_sha256: manifest.spoken_sha256 } : {}) } });
      if (preview) project.voice_preview_review = { auditioned: false, adoption: "isolated-preview-only" };
      this.dependencies.saveProject(project);
      return { project, take: this.dto(project, manifest), reused: false };
    });
  }
}
