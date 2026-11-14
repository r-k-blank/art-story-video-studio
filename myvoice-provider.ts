import { canonicalUUID, checkAbort, MyVoiceRuntime, object, sameIdentity,
  type RuntimeConfig, type RuntimeDependencies, type VerifiedSession } from "./myvoice-runtime.js";
import { createHash } from "node:crypto";
import { myVoiceRequestPayloadSHA256 } from "./voice-request-hash.js";
export { myVoiceRequestPayloadSHA256 } from "./voice-request-hash.js";
import { myVoiceRevisionRequestPayloadSHA256, sameVoiceParagraphs } from "./voice-revision-intent.js";
import { VoiceProviderError, type SavedVoice, type VoiceEngine, type VoiceJob, type VoiceParagraph, type VoicePlan,
  type VoiceProfile, type VoiceProvider, type VoiceServiceStatus, type VoiceSubmission,
  type VoicePerformanceRevision, type VoiceTextRevision } from "./voice-provider.js";

const profiles: Record<string, VoiceEngine> = {
  index_calm: "indextts", index_tense_subtle: "indextts", index_tense_clear: "indextts",
  cosy_tense_subtle: "cosyvoice", cosy_angry: "cosyvoice",
};
const isEngine = (value: unknown): value is VoiceEngine => value === "indextts" || value === "cosyvoice";
const isText = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length <= maximum;
const goodSeed = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) < 2 ** 31;
const goodSpeed = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= .75 && value <= 1.25;
const bad = (): never => { throw new VoiceProviderError("incompatible_service"); };
const invalid = (): never => { throw new VoiceProviderError("invalid_request", 400); };
/** Python's request_identity hashes parsed JSON, not the transport bytes.
 * Submission number fields are either bounded integers or floats in [0, 1.5]
 * (speed [.75, 1.25]); these need Python's small-float scientific notation.
 * All permitted object keys are ASCII, so sorted key order agrees in both VMs.
 */
export function validateVoiceText(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || Array.from(value.trim()).length > 2000
    || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) invalid();
}
function safeProfiles(health: any): VoiceProfile[] {
  const rows = health.performance?.presets;
  if (!Array.isArray(rows) || rows.length !== Object.keys(profiles).length) bad();
  const seen = new Set();
  return rows.map(row => {
    if (!object(row) || !(row.id in profiles) || row.engine !== profiles[row.id] || seen.has(row.id)
      || !isText(row.label, 200) || !isText(row.description, 500)) bad();
    seen.add(row.id);
    return { id: row.id, engine: row.engine, label: row.label, description: row.description };
  });
}
function paragraphRows(value: unknown, text: string, voiceId: string): VoiceParagraph[] {
  if (!Array.isArray(value) || !value.length || value.length > 24) bad();
  const rows = value as any[];
  let cursor = 0;
  return rows.map((row, index) => {
    if (!object(row) || row.id !== `p${index + 1}` || !isText(row.text, 4000) || !row.text.trim()
      || row.text !== row.text.trim() || !(row.preset in profiles) || row.engine !== profiles[row.preset]
      || row.voice_id !== voiceId || !goodSeed(row.seed) || !goodSpeed(row.speed) || !isText(row.reason, 240)) bad();
    const start = text.indexOf(row.text, cursor);
    if (start < cursor || !/^\s*$/.test(text.slice(cursor, start))) bad();
    cursor = start + row.text.length;
    if (index === rows.length - 1 && !/^\s*$/.test(text.slice(cursor))) bad();
    return { id: row.id, text: row.text, preset: row.preset, engine: row.engine, voice_id: row.voice_id,
      seed: row.seed, speed: row.speed, reason: row.reason };
  });
}
function responseError(status: number, body: any, route: "voice" | "job" | "submit" | "plan"): never {
  if (status === 403) throw new VoiceProviderError("session_changed", 409);
  if (status === 409) throw new VoiceProviderError("request_conflict", 409);
  if (status === 410) throw new VoiceProviderError("job_deleted", 410);
  if (status === 404) throw new VoiceProviderError(route === "voice" ? "voice_missing" : "job_missing", 404);
  if (status === 400) {
    // Only recognize the known queue condition; arbitrary provider diagnostics
    // can include paths, spoken text or secrets and never leave this boundary.
    if (typeof body?.error === "string" && /coada/i.test(body.error) && /plin/i.test(body.error)) throw new VoiceProviderError("queue_full", 409);
    throw new VoiceProviderError("invalid_request", 400);
  }
  if (status === 503) throw new VoiceProviderError("service_absent");
  throw new VoiceProviderError("provider_error", 502);
}
function safeJob(value: any, voiceId: string): VoiceJob {
  if (!object(value) || !canonicalUUID(value.id) || !["queued", "running", "completed", "failed", "cancel_requested", "cancelled"].includes(value.status)
    || typeof value.text !== "string" || !value.text.trim() || Array.from(value.text).length > 2000
    || value.voice_id !== voiceId || !isEngine(value.engine)) bad();
  const job: VoiceJob = { id: value.id, status: value.status, text: value.text, voice_id: value.voice_id, engine: value.engine };
  if (value.external_request_id !== undefined) {
    if (!isText(value.external_request_id, 128) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.external_request_id)
      || !isText(value.request_payload_sha256, 64) || !/^[a-f0-9]{64}$/.test(value.request_payload_sha256)
      || value.idempotency_version !== 1) bad();
    job.external_request_id = value.external_request_id; job.request_payload_sha256 = value.request_payload_sha256; job.idempotency_version = 1;
  }
  if (value.seed !== undefined) { if (!goodSeed(value.seed)) bad(); job.seed = value.seed; }
  if (value.pause_ms !== undefined) { if (!Number.isInteger(value.pause_ms) || value.pause_ms < 200 || value.pause_ms > 400) bad(); job.pause_ms = value.pause_ms; }
  if (value.preset !== undefined) { if (!(value.preset in profiles)) bad(); job.preset = value.preset; }
  if (value.direction_mode !== undefined) {
    if (!["direct", "manual", "suggested"].includes(value.direction_mode)) bad(); job.direction_mode = value.direction_mode;
  }
  if (value.paragraphs !== undefined) job.paragraphs = paragraphRows(value.paragraphs, value.text, voiceId);
  if (value.source_job !== undefined || value.revision_kind !== undefined) {
    if (!canonicalUUID(value.source_job) || (value.revision_kind !== undefined && !["performance", "text_rebase"].includes(value.revision_kind))) bad();
    job.source_job = value.source_job;
    if (value.revision_kind !== undefined) job.revision_kind = value.revision_kind;
    if (value.regenerate_paragraph_id !== undefined) {
      if (!/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(value.regenerate_paragraph_id)) bad();
      job.regenerate_paragraph_id = value.regenerate_paragraph_id;
    }
    if (value.reuse_candidates !== undefined) {
      if (!Array.isArray(value.reuse_candidates) || value.reuse_candidates.length > 24) bad();
      const current = new Set(), previous = new Set();
      job.reuse_candidates = value.reuse_candidates.map((row: any) => {
        if (!object(row) || !/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(row.paragraph_id)
          || !/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(row.source_paragraph_id)
          || current.has(row.paragraph_id) || previous.has(row.source_paragraph_id)) bad();
        current.add(row.paragraph_id); previous.add(row.source_paragraph_id);
        return { paragraph_id: row.paragraph_id, source_paragraph_id: row.source_paragraph_id };
      });
    }
  }
  for (const key of ["created_at", "started_at", "completed_at"] as const) {
    if (value[key] !== undefined) { if (!isText(value[key], 80) || !Number.isFinite(Date.parse(value[key]))) bad(); job[key] = value[key]; }
  }
  if (object(value.metrics) && typeof value.metrics.duration === "number" && Number.isFinite(value.metrics.duration) && value.metrics.duration > 0 && value.metrics.duration <= 7200) {
    job.duration_seconds = value.metrics.duration;
  }
  if (object(value.metrics) && (value.metrics.rendered_paragraphs !== undefined || value.metrics.reused_paragraphs !== undefined)) {
    const rendered = value.metrics.rendered_paragraphs, reused = value.metrics.reused_paragraphs;
    if (![rendered, reused].every(count => Number.isInteger(count) && count >= 0 && count <= 24)
      || rendered + reused !== job.paragraphs?.length) bad();
    job.rendered_passages = rendered; job.reused_passages = reused;
  }
  if (job.status === "failed") job.error = "The local voice job failed. Open MyVoice to inspect its diagnostic.";
  if (value.events !== undefined || value.event_sequence !== undefined) {
    if (!Number.isSafeInteger(value.event_sequence) || value.event_sequence < 0 || !Array.isArray(value.events) || value.events.length > 128) bad();
    const phases = new Set(["queued", "starting", "waiting_resource", "model_loading", "model_loaded", "paragraph", "assembling",
      "cancel_requested", "cancelled", "completed", "failed", "cancellation_unconfirmed"]);
    let previous = 0;
    job.event_sequence = value.event_sequence;
    job.events = value.events.map((row: any) => {
      if (!object(row) || !Number.isSafeInteger(row.seq) || row.seq <= previous || row.seq > value.event_sequence
        || row.job_id !== value.id || !canonicalUUID(row.instance_id) || !phases.has(row.phase) || row.progress !== null
        || !isText(row.created_at, 80) || !Number.isFinite(Date.parse(row.created_at))) bad();
      previous = row.seq;
      const event: any = { seq: row.seq, job_id: row.job_id, instance_id: row.instance_id, phase: row.phase, progress: null, created_at: row.created_at };
      if (row.paragraph_id !== undefined) { if (!/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(row.paragraph_id)) bad(); event.paragraph_id = row.paragraph_id; }
      for (const key of ["completed_passages", "total_passages"]) if (row[key] !== undefined) {
        if (!Number.isInteger(row[key]) || row[key] < 0 || row[key] > 24 || (key === "total_passages" && row[key] === 0)) bad(); event[key] = row[key];
      }
      if (event.completed_passages !== undefined && event.total_passages !== undefined && event.completed_passages > event.total_passages) bad();
      if (row.warm_start !== undefined) { if (typeof row.warm_start !== "boolean") bad(); event.warm_start = row.warm_start; }
      return event;
    });
  }
  return job;
}

/** Attach-only, bounded local API adapter. No launch, model import, audio adoption or service shutdown. */
export class MyVoiceProvider implements VoiceProvider {
  private runtime: MyVoiceRuntime;
  constructor(private config: RuntimeConfig, dependencies: RuntimeDependencies = {}) {
    this.runtime = new MyVoiceRuntime(config, dependencies);
  }
  private async voice(session: VerifiedSession, signal?: AbortSignal): Promise<SavedVoice> {
    const response = await this.runtime.json(session.record,
      `/api/integration/voices/${this.config.voiceId}?instance_id=${session.record.instance_id}`, { signal });
    if (response.status !== 200) responseError(response.status, response.body, "voice");
    const value = response.body;
    if (!object(value) || value.id !== this.config.voiceId || !isText(value.name, 200) || !value.name.trim()
      || typeof value.duration_seconds !== "number" || !Number.isFinite(value.duration_seconds) || value.duration_seconds < 5 || value.duration_seconds > 60
      || !isText(value.reference_sha256, 64) || !/^[a-f0-9]{64}$/.test(value.reference_sha256)) bad();
    if (this.config.expectedReferenceSha256 !== undefined && this.config.expectedReferenceSha256 !== value.reference_sha256) {
      throw new VoiceProviderError("session_changed", 409);
    }
    return { id: value.id, name: value.name, duration_seconds: value.duration_seconds, reference_sha256: value.reference_sha256 };
  }
  private statusFrom(session: VerifiedSession, voice: SavedVoice): VoiceServiceStatus {
    const { health, record } = session;
    if (!object(health.limits) || health.limits.text_characters !== 2000 || health.limits.passages !== 24
      || health.limits.generation_timeout_seconds !== 900 || !object(health.engines)) bad();
    const engines = (["indextts", "cosyvoice"] as const).map(id => {
      const engine = health.engines[id];
      if (!object(engine) || typeof engine.ready !== "boolean" || !Array.isArray(engine.languages)
        || engine.languages.some((value: any) => value !== "en") || !Array.isArray(engine.devices)
        || engine.devices.some((value: any) => value !== "cpu" && value !== "cuda")) bad();
      return { id, ready: engine.ready, languages: [...engine.languages], devices: [...engine.devices] };
    });
    const capabilities = Object.fromEntries(["local_synthesis", "plans", "partial_delivery_regeneration", "text_rebase",
      "job_lookup", "job_cancel", "runtime_release", "idempotent_submission", "structured_progress",
      "integration_session", "voice_lookup", "instance_header", "gpu_lease", "gpu_preflight",
      "idempotent_regeneration", "idempotent_rebase", "passage_pauses"].map(key => [key, health.capabilities[key] === true]));
    return { provider: "myvoice", connected: true, ready: engines.some(engine => engine.ready),
      identity: { contract_version: 1, instance_id: record.instance_id, data_root_id: record.data_root_id, pid: record.pid, port: record.port },
      voice, limits: { text_characters: 2000, passages: 24, generation_timeout_seconds: 900 }, engines,
      profiles: safeProfiles(health), capabilities,
      catalog_sha256: createHash("sha256").update(JSON.stringify(health.performance)).digest("hex") };
  }
  async status(signal?: AbortSignal): Promise<VoiceServiceStatus> {
    const session = await this.runtime.connect(signal);
    return this.statusFrom(session, await this.voice(session, signal));
  }
  async plan(request: { text: string; engine?: VoiceEngine; mode?: "manual" | "suggested" }, signal?: AbortSignal): Promise<VoicePlan> {
    validateVoiceText(request?.text);
    const engine = request.engine ?? "indextts", mode = request.mode ?? "suggested";
    if (!isEngine(engine) || !["manual", "suggested"].includes(mode)) invalid();
    const session = await this.runtime.connect(signal);
    const status = this.statusFrom(session, await this.voice(session, signal));
    if (!status.engines.find(row => row.id === engine)?.ready) throw new VoiceProviderError("engine_unavailable", 409);
    const body = JSON.stringify({ text: request.text, engine, mode, voice_id: this.config.voiceId, planner: "rules" });
    const response = await this.authenticated(session, "/api/plans", body, signal, false);
    if (response.status !== 200) responseError(response.status, response.body, "plan");
    const result = response.body;
    if (!object(result) || result.version !== 2 || result.mode !== mode || result.engine !== engine
      || result.source !== (mode === "manual" ? "manual" : "rules") || !isText(result.note, 2000)) bad();
    return { version: 2, mode, engine, source: result.source, note: result.note,
      paragraphs: paragraphRows(result.paragraphs, request.text, this.config.voiceId) };
  }
  private submission(request: VoiceSubmission): string {
    if (!object(request)) invalid();
    const allowed = new Set(["external_request_id", "text", "voice_id", "engine", "direction_mode", "paragraphs", "plan_source", "preset",
      "seed", "speed", "pause_ms", "cleanup", "accent", "style", "expression"]);
    if (Object.keys(request).some(key => !allowed.has(key)) || request.voice_id !== this.config.voiceId || !isEngine(request.engine)
      || !["direct", "manual", "suggested"].includes(request.direction_mode)
      || typeof request.external_request_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.external_request_id)) invalid();
    validateVoiceText(request.text);
    if ((request.seed !== undefined && !goodSeed(request.seed)) || (request.speed !== undefined && !goodSpeed(request.speed))
      || (request.pause_ms !== undefined && (!Number.isInteger(request.pause_ms) || request.pause_ms < 200 || request.pause_ms > 400))
      || (request.cleanup !== undefined && typeof request.cleanup !== "boolean")
      || (request.accent !== undefined && !["en-gb", "en-us"].includes(request.accent))
      || (request.style !== undefined && !["narrator", "conversational"].includes(request.style))
      || (request.expression !== undefined && (typeof request.expression !== "number" || !Number.isFinite(request.expression) || request.expression < 0 || request.expression > 1.5))
      || (request.plan_source !== undefined && !isText(request.plan_source, 80))) invalid();
    if (request.direction_mode === "direct") {
      if (request.paragraphs !== undefined || (request.preset !== undefined && profiles[request.preset] !== request.engine)) invalid();
    } else {
      try { paragraphRows(request.paragraphs, request.text, this.config.voiceId); } catch { invalid(); }
      if (request.paragraphs.some(row => Object.keys(row).some(key => !["id", "text", "preset", "engine", "voice_id", "seed", "speed", "reason"].includes(key)))) invalid();
    }
    const serialized = JSON.stringify(request);
    if (Buffer.byteLength(serialized) > 65536) invalid();
    return serialized;
  }
  private async authenticated(session: VerifiedSession, route: string, body: string, signal?: AbortSignal, retryTransport = true) {
    let current = session;
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.runtime.json(current.record, route, { method: "POST", body, token: current.token, signal,
          maximum: route === "/api/jobs" || /\/(?:cancel|regenerate|rebase)$/.test(route) ? 256 * 1024 : 65536 });
        if (result.status !== 403 || attempt > 0) return result;
      } catch (error) {
        if (!(error instanceof VoiceProviderError) || !retryTransport || attempt > 0 || !["transport_error", "timed_out"].includes(error.code)) throw error;
      }
      checkAbort(signal);
      current = await this.runtime.connect(signal);
      if (!sameIdentity(current.record, session.record)) throw new VoiceProviderError("session_changed", 409);
      await this.voice(current, signal);
    }
  }
  async submit(request: VoiceSubmission, signal?: AbortSignal): Promise<VoiceJob> {
    // Freeze once, before any asynchronous call or retry can observe caller edits.
    const body = this.submission(request);
    const snapshot: VoiceSubmission = JSON.parse(body);
    const session = await this.runtime.connect(signal);
    const status = this.statusFrom(session, await this.voice(session, signal));
    if (!status.capabilities.local_synthesis) throw new VoiceProviderError("incompatible_service");
    const used = snapshot.paragraphs?.map(row => row.engine) ?? [snapshot.engine];
    if (used.some(engine => !status.engines.find(row => row.id === engine)?.ready)) throw new VoiceProviderError("engine_unavailable", 409);
    const response = await this.authenticated(session, "/api/jobs", body, signal);
    if (response.status !== 202) responseError(response.status, response.body, "submit");
    const job = safeJob(response.body, this.config.voiceId);
    if (job.external_request_id !== snapshot.external_request_id || job.text !== snapshot.text.trim() || job.engine !== snapshot.engine
      || job.request_payload_sha256 !== myVoiceRequestPayloadSHA256(body)) bad();
    return job;
  }
  private async revision(sourceId: string, kind: "performance" | "text_rebase",
    request: VoicePerformanceRevision | VoiceTextRevision, expected: VoiceSubmission, signal?: AbortSignal): Promise<VoiceJob> {
    if (!canonicalUUID(sourceId) || !object(request)) invalid();
    const candidate = JSON.parse(this.submission(expected)) as VoiceSubmission;
    // Validate a frozen command independently of the caller's mutable object.
    const serialized = JSON.stringify(request), snapshot = JSON.parse(serialized);
    if (Buffer.byteLength(serialized) > 65536 || snapshot.external_request_id !== candidate.external_request_id
      || !(snapshot.source_external_request_id === null || (typeof snapshot.source_external_request_id === "string"
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(snapshot.source_external_request_id)))) invalid();
    const allowed = kind === "performance" ? ["external_request_id", "source_external_request_id", "paragraph_id", "settings"]
      : ["external_request_id", "source_external_request_id", "text", "paragraphs"];
    if (Object.keys(snapshot).length !== allowed.length || Object.keys(snapshot).some(key => !allowed.includes(key))) invalid();
    if (kind === "text_rebase") {
      if (snapshot.text !== candidate.text || !sameVoiceParagraphs(snapshot.paragraphs, candidate.paragraphs)) invalid();
    } else {
      if (!/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(snapshot.paragraph_id) || !object(snapshot.settings)
        || Object.keys(snapshot.settings).some(key => !["preset", "speed", "voice_id", "seed"].includes(key))
        || !goodSeed(snapshot.settings.seed)) invalid();
      const row = candidate.paragraphs?.find(row => row.id === snapshot.paragraph_id);
      if (!row || Object.entries(snapshot.settings).some(([key, value]) => row[key as keyof VoiceParagraph] !== value)) invalid();
    }
    const session = await this.runtime.connect(signal);
    if (session.health.capabilities?.[kind === "performance" ? "idempotent_regeneration" : "idempotent_rebase"] !== true) bad();
    const route = `/api/jobs/${sourceId}/${kind === "performance" ? "regenerate" : "rebase"}`;
    const response = await this.authenticated(session, route, serialized, signal);
    if (response.status !== 202) responseError(response.status, response.body, "submit");
    const job = safeJob(response.body, this.config.voiceId);
    if (job.source_job !== sourceId || job.revision_kind !== kind || job.external_request_id !== candidate.external_request_id
      || job.request_payload_sha256 !== myVoiceRevisionRequestPayloadSHA256(sourceId, kind, snapshot)
      || job.text !== candidate.text || job.engine !== candidate.engine || !sameVoiceParagraphs(job.paragraphs, candidate.paragraphs)) bad();
    return job;
  }
  async regenerate(sourceId: string, request: VoicePerformanceRevision, expected: VoiceSubmission, signal?: AbortSignal): Promise<VoiceJob> {
    return this.revision(sourceId, "performance", request, expected, signal);
  }
  async rebase(sourceId: string, request: VoiceTextRevision, expected: VoiceSubmission, signal?: AbortSignal): Promise<VoiceJob> {
    return this.revision(sourceId, "text_rebase", request, expected, signal);
  }
  async job(id: string, signal?: AbortSignal): Promise<VoiceJob> {
    if (!canonicalUUID(id)) invalid();
    const session = await this.runtime.connect(signal);
    const response = await this.runtime.json(session.record, `/api/jobs/${id}`, { signal, maximum: 256 * 1024 });
    if (response.status !== 200) responseError(response.status, response.body, "job");
    const job = safeJob(response.body, this.config.voiceId);
    if (job.id !== id) bad();
    return job;
  }
  async audio(id: string, signal?: AbortSignal): Promise<Buffer> {
    if (!canonicalUUID(id)) invalid();
    const session = await this.runtime.connect(signal);
    await this.voice(session, signal);
    const response = await this.runtime.json(session.record, `/api/jobs/${id}`, { signal, maximum: 256 * 1024 });
    if (response.status !== 200) responseError(response.status, response.body, "job");
    const job = safeJob(response.body, this.config.voiceId);
    if (job.id !== id || job.status !== "completed") throw new VoiceProviderError("invalid_request", 409);
    return this.runtime.audio(session.record, `/api/jobs/${id}/audio`, signal);
  }
  async releaseRuntime(signal?: AbortSignal): Promise<{ released: boolean }> {
    const session = await this.runtime.connect(signal);
    if (session.health.capabilities?.runtime_release !== true) bad();
    const response = await this.authenticated(session, "/api/runtime/release", "{}", signal, false);
    if (response.status === 409) throw new VoiceProviderError("queue_full", 409);
    if (response.status !== 200 || !object(response.body) || typeof response.body.released !== "boolean") bad();
    return { released: response.body.released };
  }
  async gpuPreflight(engine: VoiceEngine, signal?: AbortSignal): Promise<Record<string, any>> {
    if (!isEngine(engine)) invalid();
    const session = await this.runtime.connect(signal);
    await this.voice(session, signal);
    if (session.health.capabilities?.gpu_preflight !== true || session.health.capabilities?.gpu_lease !== true) bad();
    const response = await this.authenticated(session, "/api/runtime/preflight", JSON.stringify({ engine }), signal, false);
    if (response.status === 409) throw new VoiceProviderError("queue_full", 409);
    if (response.status !== 200 || !object(response.body) || typeof response.body.ready !== "boolean" || response.body.engine !== engine
      || response.body.resource !== "cuda" || typeof response.body.cold_start !== "boolean") bad();
    const value = response.body;
    const output: Record<string, any> = { engine, resource: "cuda", ready: value.ready, cold_start: value.cold_start };
    if (["runtime_release_required", "gpu_unavailable"].includes(value.code)) output.code = value.code;
    if (isEngine(value.current_engine)) output.current_engine = value.current_engine;
    for (const key of ["free_mib", "total_mib", "required_free_mib"]) {
      if (value[key] != null && (!Number.isSafeInteger(value[key]) || value[key] < 0)) bad();
      output[key] = value[key] ?? null;
    }
    if (value.physical_device != null && (!object(value.physical_device) || !/^GPU-[A-Za-z0-9-]{1,100}$/.test(value.physical_device.uuid)
      || !Number.isSafeInteger(value.physical_device.index) || value.physical_device.index < 0)) bad();
    output.physical_device = value.physical_device ?? null;
    if (value.cold_start && value.ready && (value.free_mib < (engine === "indextts" ? 4096 : 3072))) bad();
    return output;
  }
  async cancel(id: string, externalRequestId: string, signal?: AbortSignal): Promise<VoiceJob> {
    if (!canonicalUUID(id) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(externalRequestId)) invalid();
    const session = await this.runtime.connect(signal);
    if (session.health.capabilities?.job_cancel !== true) bad();
    const response = await this.authenticated(session, `/api/jobs/${id}/cancel`, JSON.stringify({ external_request_id: externalRequestId }), signal, false);
    if (![200, 202].includes(response.status)) responseError(response.status, response.body, "job");
    const job = safeJob(response.body, this.config.voiceId);
    if (job.id !== id || job.external_request_id !== externalRequestId) bad();
    return job;
  }
}
