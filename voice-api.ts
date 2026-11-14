import type { Express, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { MyVoiceProvider, myVoiceRequestPayloadSHA256 } from "./myvoice-provider.js";
import { inputError } from "./studio-core.js";
import { operationSignal } from "./studio-runtime.js";
import { VoiceMediaStore, type VoiceSourceSnapshot } from "./voice-media.js";
import { inspectMyVoiceInstallation } from "./myvoice-installation.js";
import { sameVoiceParagraphs, voiceIntentPayloadSHA256, voiceJobMatchesIntent } from "./voice-revision-intent.js";
import type { VoicePerformanceRevision, VoiceTextRevision, VoiceSubmission } from "./voice-provider.js";
import { preparePronunciation } from "./pronunciation.js";
import { pronunciationCurrent, publicVoicePlan, verifiedPronunciation } from "./voice-pronunciation.js";
import { compileVoiceDirection, VOICE_DIRECTION_PROFILES } from "./voice-director.js";

type Configuration = { root: string; voiceId: string };
type Dependencies = {
  configuration: () => Configuration;
  loadProject: (id: string) => any;
  projectDirectory: (id: string) => string;
  saveProject: (project: any) => void;
  publicProject: (project: any) => any;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const stamp = () => new Date().toISOString();
const activeStates = new Set(["submitting", "submission_unknown", "queued", "running", "cancel_requested"]);
const maximumRecordBytes = 512 * 1024;

function objectBody(value: unknown, allowed: string[]): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw inputError(`Use only these voice request fields: ${allowed.join(", ")}.`);
  }
  return value;
}
function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !uuid.test(value)) throw inputError(`${label} must be a canonical UUID.`);
  return value;
}
function scriptOf(project: any): string {
  if (project.package?.status !== "editor_approved") throw inputError("Review and approve the script before preparing local voice.");
  const text = project.package.script;
  if (typeof text !== "string" || !text.trim() || Array.from(text).length > 2000 || text !== text.trim()) {
    throw inputError("The approved voice script must contain 1–2,000 Unicode characters without leading or trailing whitespace. Edit and approve it again; it will not be truncated.");
  }
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)) throw inputError("The script contains invalid Unicode. Edit and approve it again.");
  return text;
}
function configurationKey(config: Configuration): string {
  const root = path.resolve(config.root);
  return `${process.platform === "win32" ? root.toLowerCase() : root}\n${config.voiceId}`;
}
function changed(): Error { return inputError("The script, saved voice or MyVoice settings changed. Prepare a new voice plan.", 409); }

// Voice requests have their own records. They never update project.json or
// replace an approved/uploaded WAV; adoption belongs to the media stage.
class Records {
  constructor(private dependencies: Dependencies) {}
  directory(projectId: string, collection: "plans" | "operations", create = false): string {
    const project = fs.realpathSync(this.dependencies.projectDirectory(projectId));
    let folder = project;
    for (const part of ["voice", collection]) {
      folder = path.join(folder, part);
      if (!fs.existsSync(folder)) {
        if (!create) throw inputError("Voice record not found.", 404);
        fs.mkdirSync(folder);
      }
      const info = fs.lstatSync(folder);
      if (!info.isDirectory() || info.isSymbolicLink()) throw inputError("The voice record directory is unsafe.", 409);
      const relative = path.relative(project, fs.realpathSync(folder));
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw inputError("The voice record directory is unsafe.", 409);
    }
    return folder;
  }
  read(projectId: string, collection: "plans" | "operations", id: string): any {
    identifier(id, collection === "plans" ? "plan_id" : "operation_id");
    const file = path.join(this.directory(projectId, collection), `${id}.json`);
    if (!fs.existsSync(file)) throw inputError("Voice record not found.", 404);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maximumRecordBytes) throw inputError("Voice record is unreadable.", 500);
    let record: any;
    try { record = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw inputError("Voice record is unreadable.", 500); }
    if (record?.version !== 1 || record.project_id !== projectId || record[collection === "plans" ? "plan_id" : "operation_id"] !== id) throw inputError("Voice record has an invalid identity.", 500);
    return record;
  }
  optional(projectId: string, collection: "plans" | "operations", id: string): any | null {
    try { return this.read(projectId, collection, id); } catch (error) { if ((error as any).status === 404) return null; throw error; }
  }
  write(projectId: string, collection: "plans" | "operations", id: string, record: any): void {
    // The project must still exist after an awaited upstream request.
    this.dependencies.loadProject(projectId);
    const folder = this.directory(projectId, collection, true);
    const json = JSON.stringify(record, null, 2);
    if (Buffer.byteLength(json) > maximumRecordBytes) throw inputError("Voice record exceeds its size limit.", 500);
    const temp = path.join(folder, `.${id}-${randomUUID()}.tmp`);
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(temp, "wx");
      fs.writeFileSync(descriptor, json, "utf8"); fs.fsyncSync(descriptor); fs.closeSync(descriptor); descriptor = undefined;
      fs.renameSync(temp, path.join(folder, `${id}.json`));
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
  active(projectId: string): string | null {
    let folder: string;
    try { folder = this.directory(projectId, "operations"); } catch (error) { if ((error as any).status === 404) return null; throw error; }
    const file = path.join(folder, "active.json");
    if (!fs.existsSync(file)) return null;
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 512) throw new Error();
      return identifier(JSON.parse(fs.readFileSync(file, "utf8")).operation_id, "operation_id");
    } catch { throw inputError("The active voice operation is unreadable. Restore its record before starting another job.", 409); }
  }
  setActive(projectId: string, operationId: string): void {
    const folder = this.directory(projectId, "operations", true);
    const file = path.join(folder, "active.json");
    const temp = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temp, "wx");
      try { fs.writeFileSync(fd, JSON.stringify({ operation_id: operationId })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, file);
    } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  }
  latestPlan(projectId: string): any | null {
    let folder: string;
    try { folder = this.directory(projectId, "plans"); } catch (error) { if ((error as any).status === 404) return null; throw error; }
    const file = path.join(folder, "latest.json");
    if (!fs.existsSync(file)) return null;
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 512) throw inputError("The latest voice plan is unreadable.", 409);
    try { return this.read(projectId, "plans", identifier(JSON.parse(fs.readFileSync(file, "utf8")).plan_id, "plan_id")); }
    catch { throw inputError("The latest voice plan is unreadable.", 409); }
  }
  setLatestPlan(projectId: string, planId: string): void {
    const folder = this.directory(projectId, "plans", true);
    const temporary = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temporary, "wx");
      try { fs.writeFileSync(fd, JSON.stringify({ plan_id: planId })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, path.join(folder, "latest.json"));
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
}

function errorInfo(error: any): { status: number; code: string; detail: string } {
  // Provider errors contain fixed, sanitized messages. Other exceptions are
  // never relayed with filesystem paths or raw upstream responses.
  if (typeof error?.code === "string" && typeof error?.statusCode === "number") return { status: error.statusCode, code: error.code, detail: error.message };
  if (typeof error?.status === "number") return { status: error.status, code: "voice_request_invalid", detail: error.message };
  return { status: 500, code: "voice_internal_error", detail: "The local voice operation could not be saved or checked. Its previous result has been preserved." };
}

export function registerVoiceApi(app: Express, dependencies: Dependencies): void {
  const records = new Records(dependencies);
  const pending = new Map<string, Promise<void>>();
  const serial = async <T>(projectId: string, action: () => Promise<T>): Promise<T> => {
    const prior = pending.get(projectId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    pending.set(projectId, current);
    await prior;
    try { return await action(); } finally { release(); if (pending.get(projectId) === current) pending.delete(projectId); }
  };
  const stale = (record: any, project: any) => project.package?.status !== "editor_approved" || typeof project.package?.script !== "string"
    || digest(project.package.script) !== record.script_sha256 || configurationKey(dependencies.configuration()) !== configurationKey(record.configuration)
    || !pronunciationCurrent(project, record.pronunciation);
  const publicOperation = (record: any, project: any) => ({
    operation_id: record.operation_id, project_id: record.project_id, plan_id: record.plan_id,
    status: record.status, script_sha256: record.script_sha256, stale: stale(record, project),
    created_at: record.created_at, updated_at: record.updated_at,
    waiting_stopped: record.waiting_stopped === true, ...(record.notice ? { notice: record.notice } : {}),
    ...(record.take_id ? { take_id: record.take_id } : {}),
    ...(record.revision ? { revision: { kind: record.revision.kind, source_operation_id: record.revision.source_operation_id,
      ...(record.revision.request?.paragraph_id ? { paragraph_id: record.revision.request.paragraph_id } : {}) } } : {}),
    ...(record.job ? { job: record.job } : {}), ...(record.error ? { error: record.error } : {}),
  });
  // Connection paths always come from the current server settings, never
  // from a saved/imported project or its voice-operation records.
  const providerFor = () => new MyVoiceProvider(dependencies.configuration());
  const expectedProvider = (record: any) => new MyVoiceProvider({ ...dependencies.configuration(),
    expectedDataRootId: record.data_root_id, expectedReferenceSha256: record.voice.reference_sha256 });
  const sourceSnapshot = async (record: any, signal?: AbortSignal): Promise<VoiceSourceSnapshot> => {
    const service = await expectedProvider(record).status(signal);
    const config = dependencies.configuration();
    const inventory = await inspectMyVoiceInstallation({ root: config.root, voiceId: config.voiceId, checkEngines: false, signal });
    const hashes = inventory.identity?.source_sha256;
    return { voice_id: service.voice.id, reference_sha256: service.voice.reference_sha256, data_root_id: service.identity.data_root_id,
      catalog_sha256: service.catalog_sha256,
      source_sha256: { config: hashes?.config || null, performance: hashes?.performance || null, runtime: hashes?.runtime || null } };
  };
  const media = new VoiceMediaStore({ ...dependencies, verifySource: sourceSnapshot });
  const publicPlan = (record: any) => record ? ({ plan_id: record.plan_id, project_id: record.project_id,
    script_sha256: record.script_sha256, voice: record.voice, engine: record.engine, plan: publicVoicePlan(record.plan, record.pronunciation), created_at: record.created_at,
    pace: record.pace || { speed: 1, pause_ms: 200 },
    ...(record.pronunciation ? { pronunciation: record.pronunciation, spoken_sha256: record.pronunciation.spoken_sha256 } : {}),
    planning_mode: record.planning_mode ?? record.plan.mode, catalog_sha256: record.catalog_sha256 ?? null,
    ...(record.direction ? { direction: record.direction } : {}) }) : null;
  const validateIntent = (record: any, project: any) => {
    const text = scriptOf(project), selected = dependencies.configuration();
    const prepared = preparePronunciation(text, project.pronunciation?.entries ?? []);
    if (record.pronunciation) verifiedPronunciation(record.pronunciation);
    if (!record.payload || record.payload.text !== prepared.spoken_text || !pronunciationCurrent(project, record.pronunciation) || record.payload.voice_id !== selected.voiceId
      || record.voice?.id !== selected.voiceId || record.payload.external_request_id !== `studio:${project.id}:${record.operation_id}`
      || !["indextts", "cosyvoice"].includes(record.payload.engine)
      || !["manual", "suggested"].includes(record.payload.direction_mode)
      || voiceIntentPayloadSHA256(record.payload, record.revision) !== record.payload_sha256
      || digest(text) !== record.script_sha256) throw inputError("The saved voice request does not match the approved script and selected voice. Restore the original operation record.", 409);
  };
  const respondError = (res: Response, error: unknown, record?: any, project?: any) => {
    const info = errorInfo(error);
    res.status(info.status).json({ ...(record && project ? publicOperation(record, project) : {}), code: info.code, detail: info.detail });
  };
  const requestSignal = (res: Response) => {
    const controller = new AbortController();
    const close = () => { if (!res.writableFinished) controller.abort(); };
    res.once("close", close);
    return { signal: AbortSignal.any([controller.signal, operationSignal(60000)]), clear: () => res.removeListener("close", close) };
  };

  app.get("/api/voice/providers/myvoice/status", async (_req, res) => {
    const wait = requestSignal(res);
    try { res.json({ connected: true, ...await providerFor().status(wait.signal) }); }
    catch (error) { respondError(res, error); } finally { wait.clear(); }
  });
  app.get("/api/voice/providers/myvoice/profiles", async (_req, res) => {
    const wait = requestSignal(res);
    try { const service = await providerFor().status(wait.signal); res.json({ profiles: service.profiles, limits: service.limits }); }
    catch (error) { respondError(res, error); } finally { wait.clear(); }
  });
  app.get("/api/voice/direction/profiles", (_req, res) => {
    res.json({ version: 1, profiles: VOICE_DIRECTION_PROFILES,
      intensities: ["calm", "restrained", "clear"], note: "Profiles describe a versioned control policy. Perceived identity and expression require a human comparison." });
  });
  app.post("/api/projects/:project_id/voice/plan", async (req, res) => {
    const wait = requestSignal(res);
    try { await serial(req.params.project_id, async () => {
      const body = objectBody(req.body, ["engine", "mode", "profile_id", "intensity", "speed", "pause_ms", "overrides"]);
      const engine = body.engine ?? "indextts", mode = body.mode ?? "manual";
      if (!["indextts", "cosyvoice"].includes(engine) || !["manual", "suggested", "narrative"].includes(mode)) throw inputError("Choose a supported local voice engine and plan mode.");
      if (mode !== "narrative" && ["profile_id", "intensity", "speed", "pause_ms", "overrides"].some(key => body[key] !== undefined)) throw inputError("Narrative direction options require narrative plan mode.");
      const pace = { speed: mode === "narrative" ? body.speed ?? 1 : 1,
        pause_ms: mode === "narrative" ? body.pause_ms ?? 200 : 200 };
      if (typeof pace.speed !== "number" || !Number.isFinite(pace.speed) || pace.speed < .9 || pace.speed > 1.1
        || ![200, 280, 360].includes(pace.pause_ms)) throw inputError("Choose a small pace adjustment and a 200, 280 or 360 ms passage pause.");
      const project = dependencies.loadProject(req.params.project_id);
      const text = scriptOf(project), config = { ...dependencies.configuration() };
      const pronunciation = preparePronunciation(text, project.pronunciation?.entries ?? []);
      const service = await new MyVoiceProvider(config).status(wait.signal);
      if (pace.pause_ms > 200 && service.capabilities.passage_pauses !== true) throw inputError("Restart MyVoice from the updated D:/MyVoice source to use the clearer passage pauses. No voice request was sent.", 409);
      const provider = new MyVoiceProvider({ ...config, expectedDataRootId: service.identity.data_root_id, expectedReferenceSha256: service.voice.reference_sha256 });
      const canonicalPlan = await provider.plan({ text: pronunciation.spoken_text, engine, mode: mode === "narrative" ? "manual" : mode }, wait.signal);
      const sourceBeats = project.package?.story?.narrative_beats;
      const beats = mode === "narrative" && Array.isArray(sourceBeats) ? sourceBeats.map((beat: any) => ({ ...beat,
        excerpt: preparePronunciation(beat.excerpt, project.pronunciation?.entries ?? []).spoken_text })) : sourceBeats;
      const compiled = mode === "narrative" ? compileVoiceDirection({ text: pronunciation.spoken_text, canonicalPlan, profiles: service.profiles,
        catalog_sha256: service.catalog_sha256, beats, speed: pace.speed, pause_ms: pace.pause_ms,
        profile_id: body.profile_id, intensity: body.intensity, overrides: body.overrides }) : null;
      const plan = compiled?.plan ?? canonicalPlan;
      const current = dependencies.loadProject(project.id);
      if (scriptOf(current) !== text || !pronunciationCurrent(current, pronunciation) || configurationKey(config) !== configurationKey(dependencies.configuration())) throw changed();
      const record = { version: 1, plan_id: randomUUID(), project_id: project.id, script_sha256: digest(text),
        voice: service.voice, engine, plan, pace, pronunciation, planning_mode: mode, catalog_sha256: service.catalog_sha256,
        ...(compiled ? { direction: compiled.direction } : {}), created_at: stamp(), configuration: config, data_root_id: service.identity.data_root_id };
      records.write(project.id, "plans", record.plan_id, record);
      records.setLatestPlan(project.id, record.plan_id);
      res.json(publicPlan(record));
    }); } catch (error) { respondError(res, error); } finally { wait.clear(); }
  });
  app.post("/api/projects/:project_id/voice/jobs", async (req, res) => {
    const wait = requestSignal(res);
    let operation: any;
    let attemptedSubmit = false;
    try { await serial(req.params.project_id, async () => {
      const body = objectBody(req.body, ["plan_id", "operation_id"]);
      const planId = identifier(body.plan_id, "plan_id"), operationId = identifier(body.operation_id, "operation_id");
      let project = dependencies.loadProject(req.params.project_id);
      operation = records.optional(project.id, "operations", operationId);
      if (operation && operation.plan_id !== planId) throw inputError("This operation_id already belongs to another voice plan.", 409);
      if (operation && stale(operation, project)) throw changed();
      if (operation) validateIntent(operation, project);
      if (operation?.job) { res.status(202).json(publicOperation(operation, project)); return; }
      const activeId = records.active(project.id);
      if (activeId && activeId !== operationId) {
        const active = records.read(project.id, "operations", activeId);
        if (!active.waiting_stopped && activeStates.has(active.status)) throw inputError("A local voice operation is already pending. Check, retry or explicitly stop waiting for that operation before starting another.", 409);
      }
      if (!operation) {
        const saved = records.read(project.id, "plans", planId);
        const text = scriptOf(project);
        if (stale(saved, project)) throw changed();
        const service = await expectedProvider(saved).status(wait.signal);
        if ((saved.pace?.pause_ms ?? 200) > 200 && service.capabilities.passage_pauses !== true) throw inputError("Restart MyVoice from the updated D:/MyVoice source to use the saved passage pause. No voice request was sent.", 409);
        if (saved.catalog_sha256 && saved.catalog_sha256 !== service.catalog_sha256) throw inputError("The native voice preset catalog changed. Prepare and review a new voice plan.", 409);
        const provider = expectedProvider(saved);
        let gpu = await provider.gpuPreflight(saved.engine, wait.signal);
        if (!gpu.ready && gpu.code === "runtime_release_required") {
          await provider.releaseRuntime(wait.signal);
          gpu = await provider.gpuPreflight(saved.engine, wait.signal);
        }
        if (!gpu.ready) throw inputError(gpu.free_mib != null
          ? `Not enough free GPU memory: ${gpu.free_mib} MiB available; ${gpu.required_free_mib} MiB required. Finish other GPU tasks and retry.`
          : "The NVIDIA GPU could not be verified. Check the driver and other GPU tasks before generating local voice.", 409);
        const provenance = await sourceSnapshot(saved, wait.signal);
        if (saved.catalog_sha256 && provenance.catalog_sha256 !== saved.catalog_sha256) throw inputError("The native voice preset catalog changed during preflight. Prepare and review a new voice plan.", 409);
        project = dependencies.loadProject(project.id);
        if (stale(saved, project)) throw changed();
        operation = { version: 1, operation_id: operationId, project_id: project.id, plan_id: planId, status: "submitting",
          script_sha256: saved.script_sha256, voice: saved.voice, data_root_id: service.identity.data_root_id,
          configuration: saved.configuration, created_at: stamp(), updated_at: stamp(), provenance, gpu_preflight: gpu,
          ...(saved.pronunciation ? { pronunciation: saved.pronunciation, spoken_sha256: saved.pronunciation.spoken_sha256 } : {}),
          ...(saved.direction ? { direction: saved.direction } : {}),
          payload: { external_request_id: `studio:${project.id}:${operationId}`, text: saved.pronunciation?.spoken_text ?? text, voice_id: saved.voice.id,
            engine: saved.engine, direction_mode: saved.plan.mode, paragraphs: saved.plan.paragraphs,
            plan_source: saved.plan.source, speed: 1, pause_ms: saved.pace?.pause_ms, cleanup: false, seed: randomInt(2 ** 31) } };
        operation.payload_sha256 = myVoiceRequestPayloadSHA256(JSON.stringify(operation.payload));
        records.write(project.id, "operations", operationId, operation);
      }
      validateIntent(operation, project);
      records.setActive(project.id, operationId);
      attemptedSubmit = true;
      const provider = expectedProvider(operation);
      const job = operation.revision?.kind === "performance"
        ? await provider.regenerate(operation.revision.source_job, operation.revision.request, operation.payload, wait.signal)
        : operation.revision?.kind === "text_rebase"
          ? await provider.rebase(operation.revision.source_job, operation.revision.request, operation.payload, wait.signal)
          : await provider.submit(operation.payload, wait.signal);
      operation.job = job; operation.status = job.status; operation.updated_at = stamp(); delete operation.error;
      project = dependencies.loadProject(project.id);
      records.write(project.id, "operations", operationId, operation);
      res.status(202).json(publicOperation(operation, project));
    }); } catch (error) {
      if (attemptedSubmit && operation && !operation.job) {
        const info = errorInfo(error);
        // A transport failure cannot tell us whether MyVoice accepted the job.
        // Keep its exact intent for a safe retry; never report cancellation.
        operation.status = ["invalid_request", "voice_request_invalid", "queue_full", "voice_missing", "engine_unavailable", "job_deleted"].includes(info.code) ? "failed" : "submission_unknown";
        operation.error = { code: info.code, detail: info.detail }; operation.updated_at = stamp();
        try { records.write(operation.project_id, "operations", operation.operation_id, operation); } catch { /* Keep the previous durable intent if shutdown/storage failed. */ }
      }
      let project: any; try { project = dependencies.loadProject(req.params.project_id); } catch {}
      respondError(res, error, operation, project);
    } finally { wait.clear(); }
  });
  for (const kind of ["performance", "text_rebase"] as const) {
    const action = kind === "performance" ? "regenerate" : "rebase";
    app.post(`/api/projects/:project_id/voice/jobs/:source_operation_id/${action}`, async (req, res) => {
      const wait = requestSignal(res);
      let operation: any, attempted = false;
      try { await serial(req.params.project_id, async () => {
        const body = objectBody(req.body, kind === "performance" ? ["operation_id", "paragraph_id", "settings"] : ["operation_id", "plan_id"]);
        const operationId = identifier(body.operation_id, "operation_id");
        const sourceId = identifier(req.params.source_operation_id, "source_operation_id");
        const inputHash = myVoiceRequestPayloadSHA256(JSON.stringify({ kind, source_operation_id: sourceId, body }));
        let project = dependencies.loadProject(req.params.project_id);
        operation = records.optional(project.id, "operations", operationId);
        if (operation) {
          if (operation.revision?.kind !== kind || operation.revision.source_operation_id !== sourceId || operation.revision_input_sha256 !== inputHash) {
            throw inputError("This operation_id already belongs to a different voice revision.", 409);
          }
          if (stale(operation, project)) throw changed();
          validateIntent(operation, project);
          if (operation.job) { res.status(202).json(publicOperation(operation, project)); return; }
        }
        const activeId = records.active(project.id);
        if (activeId && activeId !== operationId) {
          const active = records.read(project.id, "operations", activeId);
          if (!active.waiting_stopped && activeStates.has(active.status)) throw inputError("A local voice operation is already pending. Check it before starting another revision.", 409);
        }
        if (!operation) {
          const source = records.read(project.id, "operations", sourceId);
          const config = { ...dependencies.configuration() }, text = scriptOf(project);
          if (!source.job || source.job.status !== "completed" || source.payload?.voice_id !== config.voiceId
            || configurationKey(source.configuration) !== configurationKey(config) || !Array.isArray(source.payload.paragraphs)) {
            throw inputError("Choose a completed passage-based take for the selected saved voice.", 409);
          }
          const provider = new MyVoiceProvider({ ...config, expectedDataRootId: source.data_root_id });
          const service = await provider.status(wait.signal);
          const nativeSource = await provider.job(source.job.id, wait.signal);
          if (nativeSource.status !== "completed" || !voiceJobMatchesIntent(nativeSource, source)
            || !sameVoiceParagraphs(nativeSource.paragraphs, source.payload.paragraphs)) throw changed();
          if (!service.capabilities[kind === "performance" ? "idempotent_regeneration" : "idempotent_rebase"]) {
            throw inputError("Restart the updated MyVoice service to use voice revisions.", 409);
          }
          const payload: VoiceSubmission = JSON.parse(JSON.stringify(source.payload));
          payload.external_request_id = `studio:${project.id}:${operationId}`;
          const pronunciation = preparePronunciation(text, project.pronunciation?.entries ?? []);
          let saved: any, nativeRequest: VoicePerformanceRevision | VoiceTextRevision, engine: any;
          if (kind === "performance") {
            if (payload.text !== pronunciation.spoken_text || !pronunciationCurrent(project, source.pronunciation)
              || source.voice.reference_sha256 !== service.voice.reference_sha256) throw changed();
            const settings = objectBody(body.settings ?? {}, ["preset", "speed", "voice_id", "seed"]);
            const row = payload.paragraphs!.find(row => row.id === body.paragraph_id);
            if (!row) throw inputError("Choose a canonical passage from the completed take.");
            if (settings.preset !== undefined && !service.profiles.some(profile => profile.id === settings.preset)) throw inputError("Choose an available native delivery preset.");
            if (settings.voice_id !== undefined && settings.voice_id !== config.voiceId) throw inputError("Use the selected saved voice for this take.");
            if (settings.speed !== undefined && (typeof settings.speed !== "number" || !Number.isFinite(settings.speed) || settings.speed < .75 || settings.speed > 1.25)) throw inputError("Use a passage speed between 0.75 and 1.25.");
            if (settings.seed !== undefined && (!Number.isInteger(settings.seed) || settings.seed < 0 || settings.seed >= 2 ** 31)) throw inputError("Use a valid native variation seed.");
            const frozenSettings = { ...settings, seed: settings.seed ?? randomInt(2 ** 31) };
            Object.assign(row, frozenSettings);
            row.engine = service.profiles.find(profile => profile.id === row.preset)!.engine;
            engine = row.engine;
            const oldPlan = records.read(project.id, "plans", source.plan_id);
            if (oldPlan.catalog_sha256 && oldPlan.catalog_sha256 !== service.catalog_sha256) throw inputError("The native voice preset catalog changed after this source take. Prepare and review a new full voice plan before revising its delivery.", 409);
            saved = { ...oldPlan, plan_id: randomUUID(), created_at: stamp(), planning_mode: "manual",
              voice: service.voice, data_root_id: service.identity.data_root_id, configuration: config,
              plan: { ...oldPlan.plan, mode: payload.direction_mode, source: "manual", paragraphs: payload.paragraphs } };
            delete saved.direction;
            nativeRequest = { external_request_id: payload.external_request_id,
              source_external_request_id: source.payload.external_request_id, paragraph_id: row.id, settings: frozenSettings };
          } else {
            saved = records.read(project.id, "plans", identifier(body.plan_id, "plan_id"));
            if (stale(saved, project) || saved.voice.id !== config.voiceId || saved.voice.reference_sha256 !== service.voice.reference_sha256
              || saved.data_root_id !== service.identity.data_root_id) throw changed();
            if (saved.catalog_sha256 && saved.catalog_sha256 !== service.catalog_sha256) throw inputError("The native voice preset catalog changed. Prepare and review a new voice plan before rebasing.", 409);
            payload.text = pronunciation.spoken_text; payload.paragraphs = JSON.parse(JSON.stringify(saved.plan.paragraphs));
            payload.pause_ms = saved.pace?.pause_ms ?? payload.pause_ms;
            engine = payload.paragraphs![0].engine;
            nativeRequest = { external_request_id: payload.external_request_id,
              source_external_request_id: source.payload.external_request_id, text: payload.text, paragraphs: payload.paragraphs! };
          }
          let gpu = await provider.gpuPreflight(engine, wait.signal);
          if (!gpu.ready && gpu.code === "runtime_release_required") { await provider.releaseRuntime(wait.signal); gpu = await provider.gpuPreflight(engine, wait.signal); }
          if (!gpu.ready) throw inputError("Free the required NVIDIA video memory before revising local voice.", 409);
          const provenance = await sourceSnapshot(saved, wait.signal);
          if (saved.catalog_sha256 && provenance.catalog_sha256 !== saved.catalog_sha256) throw inputError("The native voice preset catalog changed during preflight. Prepare and review a new voice plan.", 409);
          project = dependencies.loadProject(project.id);
          if (scriptOf(project) !== text || !pronunciationCurrent(project, pronunciation) || configurationKey(config) !== configurationKey(dependencies.configuration())) throw changed();
          if (kind === "performance") { records.write(project.id, "plans", saved.plan_id, saved); records.setLatestPlan(project.id, saved.plan_id); }
          operation = { version: 1, operation_id: operationId, project_id: project.id, plan_id: saved.plan_id,
            status: "submitting", script_sha256: digest(text), voice: service.voice, data_root_id: service.identity.data_root_id,
            configuration: config, created_at: stamp(), updated_at: stamp(), provenance, gpu_preflight: gpu, payload,
            pronunciation, spoken_sha256: pronunciation.spoken_sha256,
            revision_input_sha256: inputHash, revision: { kind, source_job: source.job.id, source_operation_id: sourceId,
              candidate_sha256: myVoiceRequestPayloadSHA256(JSON.stringify(payload)), request: nativeRequest } };
          operation.payload_sha256 = voiceIntentPayloadSHA256(payload, operation.revision);
          records.write(project.id, "operations", operationId, operation);
        }
        validateIntent(operation, project);
        records.setActive(project.id, operationId);
        attempted = true;
        const provider = expectedProvider(operation), revision = operation.revision;
        const job = revision.kind === "performance"
          ? await provider.regenerate(revision.source_job, revision.request, operation.payload, wait.signal)
          : await provider.rebase(revision.source_job, revision.request, operation.payload, wait.signal);
        operation.job = job; operation.status = job.status; operation.updated_at = stamp(); delete operation.error;
        records.write(project.id, "operations", operationId, operation);
        res.status(202).json(publicOperation(operation, dependencies.loadProject(project.id)));
      }); } catch (error) {
        if (attempted && operation && !operation.job) {
          const info = errorInfo(error);
          operation.status = ["invalid_request", "voice_request_invalid", "queue_full", "voice_missing", "engine_unavailable", "job_deleted"].includes(info.code) ? "failed" : "submission_unknown";
          operation.error = { code: info.code, detail: info.detail }; operation.updated_at = stamp();
          try { records.write(operation.project_id, "operations", operation.operation_id, operation); } catch {}
        }
        let project: any; try { project = dependencies.loadProject(req.params.project_id); } catch {}
        respondError(res, error, operation, project);
      } finally { wait.clear(); }
    });
  }
  app.get("/api/projects/:project_id/voice/jobs/:operation_id", async (req, res) => {
    const wait = requestSignal(res);
    let operation: any;
    try { await serial(req.params.project_id, async () => {
      let project = dependencies.loadProject(req.params.project_id);
      operation = records.read(project.id, "operations", identifier(req.params.operation_id, "operation_id"));
      if (configurationKey(dependencies.configuration()) !== configurationKey(operation.configuration)) {
        res.json(publicOperation(operation, project)); return;
      }
      if (operation.job) {
        const job = await expectedProvider(operation).job(operation.job.id, wait.signal);
        if (!voiceJobMatchesIntent(job, operation) || job.external_request_id !== operation.payload.external_request_id
          || job.request_payload_sha256 !== operation.job.request_payload_sha256 || job.request_payload_sha256 !== operation.payload_sha256
          || job.text !== operation.payload.text || job.voice_id !== operation.payload.voice_id || job.engine !== operation.payload.engine) {
          throw inputError("MyVoice returned a job for a different operation.", 409);
        }
        operation.job = job; operation.status = job.status; operation.updated_at = stamp(); delete operation.error;
        project = dependencies.loadProject(project.id);
        records.write(project.id, "operations", operation.operation_id, operation);
      }
      res.json(publicOperation(operation, project));
    }); } catch (error) {
      let project: any; try { project = dependencies.loadProject(req.params.project_id); } catch {}
      respondError(res, error, operation, project);
    } finally { wait.clear(); }
  });
  app.post("/api/projects/:project_id/voice/jobs/:operation_id/stop-waiting", async (req, res) => {
    try { await serial(req.params.project_id, async () => {
      const body = objectBody(req.body, ["acknowledge_continues"]);
      if (body.acknowledge_continues !== true) throw inputError("Acknowledge that an accepted MyVoice job may continue before stopping the wait.");
      const project = dependencies.loadProject(req.params.project_id);
      const operation = records.read(project.id, "operations", identifier(req.params.operation_id, "operation_id"));
      operation.waiting_stopped = true; operation.updated_at = stamp();
      operation.notice = "An accepted MyVoice job may still be running; synthesis was not cancelled.";
      records.write(project.id, "operations", operation.operation_id, operation);
      res.json(publicOperation(operation, project));
    }); } catch (error) { respondError(res, error); }
  });
  app.post("/api/projects/:project_id/voice/jobs/:operation_id/cancel", async (req, res) => {
    const wait = requestSignal(res);
    let operation: any;
    try { await serial(req.params.project_id, async () => {
      objectBody(req.body, []);
      const project = dependencies.loadProject(req.params.project_id);
      operation = records.read(project.id, "operations", identifier(req.params.operation_id, "operation_id"));
      if (!operation.job) {
        throw inputError("This synthesis cannot be cancelled through the current connection. Check the saved operation in MyVoice.", 409);
      }
      // Cleanup belongs to the recorded operation even when the editor has
      // selected a new voice. The current configured DATA must still match;
      // no connection path is taken from the saved project.
      const provider = new MyVoiceProvider({ ...dependencies.configuration(), voiceId: operation.payload.voice_id, expectedDataRootId: operation.data_root_id });
      const job = await provider.cancel(operation.job.id, operation.payload.external_request_id, wait.signal);
      if (!voiceJobMatchesIntent(job, operation)) throw changed();
      operation.job = job; operation.status = job.status; operation.waiting_stopped = false; delete operation.notice; delete operation.error;
      operation.updated_at = stamp(); records.write(project.id, "operations", operation.operation_id, operation);
      res.status(job.status === "cancel_requested" ? 202 : 200).json(publicOperation(operation, dependencies.loadProject(project.id)));
    }); } catch (error) {
      let project: any; try { project = dependencies.loadProject(req.params.project_id); } catch {}
      respondError(res, error, operation, project);
    } finally { wait.clear(); }
  });
  app.get("/api/projects/:project_id/voice/state", async (req, res) => {
    try { await serial(req.params.project_id, async () => {
      const project = dependencies.loadProject(req.params.project_id);
      const active = records.active(project.id);
      const operation = active ? records.read(project.id, "operations", active) : null;
      const plan = records.latestPlan(project.id) || (operation ? records.read(project.id, "plans", operation.plan_id) : null);
      res.json({ operation: operation ? publicOperation(operation, project) : null, plan: publicPlan(plan), takes: media.list(project.id) });
    }); } catch (error) { respondError(res, error); }
  });
  app.get("/api/projects/:project_id/voice/takes", (req, res) => {
    try { res.json({ takes: media.list(req.params.project_id) }); } catch (error) { respondError(res, error); }
  });
  app.get("/api/projects/:project_id/voice/takes/:take_id/audio", (req, res) => {
    try {
      const projectId = req.params.project_id, takeId = identifier(req.params.take_id, "take_id");
      const take = media.get(projectId, takeId), file = media.readAudio(projectId, takeId);
      const fd = fs.openSync(file, "r"); let buffer: Buffer;
      try {
        const size = fs.fstatSync(fd).size;
        if (size > 100 * 1024 * 1024 || size < 44) throw inputError("The saved voice master is invalid.", 409);
        const data = Buffer.alloc(size + 1); let read = 0;
        while (read < data.length) { const count = fs.readSync(fd, data, read, data.length - read, null); if (!count) break; read += count; }
        if (read !== size) throw inputError("The saved voice master changed.", 409);
        buffer = data.subarray(0, size);
      } finally { fs.closeSync(fd); }
      if (createHash("sha256").update(buffer).digest("hex") !== take.sha256) throw inputError("The saved voice master changed. Prepare its audio again.", 409);
      res.setHeader("Cache-Control", "no-store"); res.type("audio/wav").send(buffer);
    } catch (error) { respondError(res, error); }
  });
  app.post("/api/projects/:project_id/voice/jobs/:operation_id/prepare-audio", async (req, res) => {
    const wait = requestSignal(res);
    try { await serial(req.params.project_id, async () => {
      objectBody(req.body, []);
      const project = dependencies.loadProject(req.params.project_id);
      const operation = records.read(project.id, "operations", identifier(req.params.operation_id, "operation_id"));
      if (stale(operation, project)) throw changed();
      validateIntent(operation, project);
      if (!operation.job || operation.job.status !== "completed") throw inputError("Wait for the local voice job to finish before preparing audio.", 409);
      const provider = expectedProvider(operation);
      const job = await provider.job(operation.job.id, wait.signal);
      if (job.status !== "completed" || !voiceJobMatchesIntent(job, operation) || job.request_payload_sha256 !== operation.payload_sha256 || job.external_request_id !== operation.payload.external_request_id
        || job.text !== operation.payload.text || job.voice_id !== operation.payload.voice_id || job.engine !== operation.payload.engine) throw changed();
      const audio = await provider.audio(job.id, wait.signal);
      const take = await media.prepare(project.id, operation, audio, { signal: wait.signal });
      operation.take_id = take.take_id; operation.updated_at = stamp();
      records.write(project.id, "operations", operation.operation_id, operation);
      res.json({ take });
    }); } catch (error) { respondError(res, error); } finally { wait.clear(); }
  });
  app.post("/api/projects/:project_id/voice/takes/:take_id/adopt", async (req, res) => {
    const wait = requestSignal(res);
    try { await serial(req.params.project_id, async () => {
      const body = objectBody(req.body, ["auditioned"]);
      if (body.auditioned !== true) throw inputError("Listen to this take before choosing it as the project voice.");
      const result = await media.adopt(req.params.project_id, identifier(req.params.take_id, "take_id"), { signal: wait.signal, auditioned: true });
      res.json({ project: dependencies.publicProject(result.project), take: result.take, reused: result.reused });
    }); } catch (error) { respondError(res, error); } finally { wait.clear(); }
  });
}
