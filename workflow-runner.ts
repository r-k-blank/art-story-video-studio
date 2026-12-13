import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Express } from "express";
import { inputError } from "./studio-core.js";
import { inProductionRun, productionContext } from "./production-context.js";
import { applyShortsDraft } from "./shorts-preset.js";
export type WorkflowMode = "guided" | "auto-draft" | "approved-continuation";
/** Options fixed at enqueue time; `shorts` applies the Shorts preset to the run's snapshot only;
 * `hook_variant` makes the run a draft preview of the approved script with another hook. */
export type HookVariantOption = { set_id: string; hook_id: string; headline_text: string | null;
  /** The editor's uploaded recording of the new hook, copied into the run's snapshot. */
  recording?: { filename: string; sha256: string } };
export const VARIANT_RECORDING_NAME = /^variant-hook-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:mp3|wav|m4a|aac|flac|ogg)$/;
export type WorkflowOptions = { shorts?: boolean; hook_variant?: HookVariantOption };
export type SnapshotTransform = (snapshot: any, variant: HookVariantOption) => void;
function runOptions(value: any): WorkflowOptions {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["shorts", "hook_variant"].includes(key)) || (value.shorts !== undefined && typeof value.shorts !== "boolean"))
    throw inputError("Production run options are invalid.");
  const variant = value.hook_variant;
  const recording = variant?.recording;
  if (recording !== undefined && (!recording || typeof recording !== "object" || Array.isArray(recording) || Object.keys(recording).some(key => !["filename", "sha256"].includes(key))
    || typeof recording.filename !== "string" || !VARIANT_RECORDING_NAME.test(recording.filename) || typeof recording.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(recording.sha256)))
    throw inputError("The hook variant recording is invalid.");
  if (variant !== undefined && (!variant || typeof variant !== "object" || Array.isArray(variant) || Object.keys(variant).some(key => !["set_id", "hook_id", "headline_text", "recording"].includes(key))
    || typeof variant.set_id !== "string" || !uuid.test(variant.set_id) || typeof variant.hook_id !== "string" || !/^[a-z0-9_-]{1,24}$/.test(variant.hook_id)
    || (variant.headline_text != null && (typeof variant.headline_text !== "string" || variant.headline_text.length > 48)))) throw inputError("The hook variant options are invalid.");
  return { ...(value.shorts ? { shorts: true } : {}), ...(variant ? { hook_variant: { set_id: variant.set_id, hook_id: variant.hook_id, headline_text: variant.headline_text ?? null,
    ...(recording ? { recording: { filename: recording.filename, sha256: recording.sha256 } } : {}) } } : {}) };
}
/** A hook variant is never an approved script: it renders a labelled draft preview. */
const purposeOf = (mode: WorkflowMode, options?: WorkflowOptions) => mode === "approved-continuation" && !options?.hook_variant ? "approved-continuation" : "draft-preview";
type State = "queued" | "running" | "waiting_for_review" | "completed" | "failed" | "cancelled";
export type WorkflowStep = { id: string; effect: "cloud" | "local" | "idempotent-tts";
  run: (context: { record: any; directory: string; project: any; signal: AbortSignal; checkpoint: () => void }) => Promise<void> };
type Dependencies = { directory: string; projectDirectory: (id: string) => string; loadProject: (id: string) => any;
  steps: WorkflowStep[]; accept: (record: any, snapshot: any, directory: string, review: any) => Promise<any>;
  cancelVoice?: (record: any) => Promise<void | { job: any; slot?: string }>; applyHookVariant?: SnapshotTransform };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const projectId = /^[a-f0-9]{32}$/;
const hash = (value: any) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const now = () => new Date().toISOString();
const states = new Set<State>(["queued", "running", "waiting_for_review", "completed", "failed", "cancelled"]);
const stepStates = new Set(["pending", "running", "completed", "uncertain", "failed", "cancelled"]);
const effects = new Set(["cloud", "local", "idempotent-tts"]);
const read = (file: string) => {
  const info = fs.lstatSync(file); if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw inputError("Workflow data is invalid.", 409);
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const atomic = (file: string, value: any) => {
  const temporary = `${file}.${randomUUID()}.tmp`, content = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw inputError("The workflow record is too large.", 413);
  try { const fd = fs.openSync(temporary, "wx"); try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(temporary, file); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
};
export function copySnapshotAssets(source: string, target: string, project: any, extra: string[] = []) {
  const sourceRoot = fs.realpathSync(source), targetRoot = fs.realpathSync(target);
  if (!fs.statSync(sourceRoot).isDirectory() || !fs.statSync(targetRoot).isDirectory() || sourceRoot === targetRoot) throw inputError("Snapshot asset directories are invalid.", 409);
  const names = new Set([project.image_filename, project.audio_filename, project.music_filename,
    ...(project.package?.visual_effects || []).map(e => e.mask_filename),
    // An artist reel renders its other paintings too.
    ...(Array.isArray(project.reel?.paintings) ? project.reel.paintings.map((painting: any) => painting?.image_filename) : []), ...extra].filter(Boolean));
  let bytes = 0;
  for (const name of names) {
    if (typeof name !== "string" || path.basename(name) !== name) throw inputError("A snapshot asset has an invalid name.", 409);
    const file = path.join(sourceRoot, name); if (!fs.existsSync(file)) throw inputError("A source asset is missing. Restore it before starting the workflow.", 409);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== sourceRoot || stat.size > 100 * 1024 * 1024 || (bytes += stat.size) > 400 * 1024 * 1024) throw inputError("Snapshot assets exceed the safe copy limit or contain an unsafe link.", 413);
    const destination = path.join(targetRoot, name);
    fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
    const current = fs.statSync(file);
    const digest = (filename: string) => {
      const hasher = createHash("sha256"), buffer = Buffer.alloc(64 * 1024), fd = fs.openSync(filename, "r"); let total = 0;
      try { for (;;) { const count = fs.readSync(fd, buffer); if (!count) break; if ((total += count) > 100 * 1024 * 1024) throw inputError("A snapshot asset changed size.", 409); hasher.update(buffer.subarray(0, count)); } }
      finally { fs.closeSync(fd); } return hasher.digest("hex");
    };
    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs || current.ino !== stat.ino || digest(file) !== digest(destination)) throw inputError("An asset changed while the snapshot was being prepared. Try again.", 409);
  }
  return bytes;
}
export class WorkflowRunner {
  private active?: { id: string; controller: AbortController; done: Promise<void> };
  private scheduled = false;
  private closed = false;
  private queuePaused = false;
  private timer?: ReturnType<typeof setTimeout>;
  private accepting = new Map<string, Promise<any>>();
  error: string | null = null;
  readonly root: string;
  storageLimitBytes = 10 * 1024 ** 3;
  constructor(private deps: Dependencies) {
    fs.mkdirSync(deps.directory, { recursive: true }); this.root = fs.realpathSync(deps.directory);
    try {
      const controlFile = path.join(this.root, "queue-control.json");
      if (fs.existsSync(controlFile)) {
        const saved = read(controlFile);
        if (saved.version !== 1 || typeof saved.paused !== "boolean") throw inputError("The saved production queue controls are invalid.", 409);
        this.queuePaused = saved.paused;
      }
      for (const run of this.all()) if (run.state === "running") {
      const step = run.steps.find(s => s.state === "running");
      if (step?.effect === "cloud") { run.state = "failed"; run.error = "A cloud request was interrupted. Its billing/result is unknown. Explicitly choose Retry uncertain stage before sending another request."; step.state = "uncertain"; }
      else { run.state = "queued"; if (step) step.state = "pending"; }
      this.save(run);
      }
    } catch { this.error = "The saved production queue is invalid. Restore its records before resuming; other projects remain available."; }
    this.schedule();
  }
  private folder(id: string): string {
    if (!uuid.test(id)) throw inputError("Workflow not found.", 404);
    const folder = path.join(this.root, id);
    if (!fs.existsSync(folder) || fs.lstatSync(folder).isSymbolicLink() || path.dirname(fs.realpathSync(folder)) !== this.root) throw inputError("Workflow not found.", 404);
    return folder;
  }
  get(id: string): any {
    const result = read(path.join(this.folder(id), "run.json"));
    if (result.version !== 1 || result.id !== id || !projectId.test(result.project_id) || !projectId.test(result.snapshot_id)
      || !states.has(result.state) || !["guided", "auto-draft", "approved-continuation"].includes(result.mode)
      || !Number.isFinite(Date.parse(result.created_at)) || !Array.isArray(result.steps) || result.steps.length > 20
      || new Set(result.steps.map(s => s?.id)).size !== result.steps.length || result.steps.some(s => !s || typeof s.id !== "string"
        || !/^[a-z][a-z0-9_-]{0,59}$/.test(s.id) || !effects.has(s.effect) || !stepStates.has(s.state)
        || (this.deps.steps.some(service => service.id === s.id) && this.deps.steps.find(service => service.id === s.id)?.effect !== s.effect)
        || (s.intent_id != null && !uuid.test(s.intent_id)))
      || (result.acceptance && (!projectId.test(result.acceptance.project_id) || !["pending", "completed"].includes(result.acceptance.state)
        || !/^[a-f0-9]{64}$/.test(result.acceptance.review_sha256)))
      || (result.ai_retry_epoch != null && (!Number.isSafeInteger(result.ai_retry_epoch) || result.ai_retry_epoch < 0 || result.ai_retry_epoch > 1000))) throw inputError("Workflow identity or checkpoint state is invalid.", 409);
    return result;
  }
  all(): any[] {
    const ids = fs.readdirSync(this.root).filter(id => uuid.test(id));
    if (ids.length > 2000) throw inputError("The workflow archive needs review before more runs can be queued.", 409);
    return ids.map(id => this.get(id)).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  private save(record: any) { record.updated_at = now(); atomic(path.join(this.folder(record.id), "run.json"), record); }
  snapshot(id: string) {
    const record = this.get(id), directory = this.snapshotDirectory(id), project = read(path.join(directory, "project.json"));
    if (project.id !== record.snapshot_id || project.workflow_origin?.run_id !== id || project.workflow_origin?.project_id !== record.project_id
      || project.production_purpose !== purposeOf(record.mode, record.options)) throw inputError("The workflow snapshot identity is invalid.", 409);
    return { record, directory, project };
  }
  private snapshotDirectory(id: string) {
    const parent = this.folder(id), directory = path.join(parent, "snapshot"), info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(fs.realpathSync(directory)) !== fs.realpathSync(parent)) throw inputError("The workflow snapshot directory is unsafe.", 409);
    return fs.realpathSync(directory);
  }
  storage() {
    let bytes = 0, files = 0;
    const walk = (folder: string) => { for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (++files > 30000) throw inputError("Workflow storage needs manual inspection.", 409);
      const file = path.join(folder, entry.name); if (entry.isSymbolicLink()) throw inputError("Workflow storage contains an unsafe link.", 409);
      if (entry.isDirectory()) walk(file); else if (entry.isFile()) bytes += fs.statSync(file).size;
    } }; walk(this.root);
    const reserved = this.all().filter(r => ["queued", "running"].includes(r.state)).length * 512 * 1024 ** 2;
    return { bytes, reserved_bytes: reserved, limit_bytes: this.storageLimitBytes, estimated_reserve_per_run_bytes: 512 * 1024 ** 2,
      note: "Reservation is a conservative storage estimate, not a prediction of compute cost. Approved projects are never deleted automatically." };
  }
  archiveCandidates() {
    const runs = this.all().filter(run => !["queued", "running"].includes(run.state)
      && !this.accepting.has(run.id) && run.acceptance?.state !== "pending");
    let inspectedFiles = 0;
    return runs.map(run => {
      let bytes = 0;
      const walk = (folder: string) => {
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
          if (++inspectedFiles > 30000) throw inputError("Workflow archive sizes need manual inspection.", 409);
          const file = path.join(folder, entry.name);
          if (entry.isSymbolicLink()) throw inputError("Workflow storage contains an unsafe link.", 409);
          if (entry.isDirectory()) walk(file); else if (entry.isFile()) bytes += fs.statSync(file).size;
        }
      };
      walk(this.folder(run.id));
      return { id: run.id, project_id: run.project_id, mode: run.mode, state: run.state,
        created_at: run.created_at, updated_at: run.updated_at, bytes,
        accepted_project_id: run.result?.accepted_project_id ?? null,
        note: run.state === "waiting_for_review" ? "This proposal still awaits review." : null };
    }).sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  queueStatus() {
    const runs = this.all();
    const pending = runs.filter(run => ["running", "queued"].includes(run.state));
    const active = pending.find(run => run.id === this.active?.id) ?? pending.find(run => run.state === "running");
    return { paused: this.queuePaused, active_run_id: active?.id ?? null,
      next_run_id: pending.find(run => run.state === "queued")?.id ?? null, pending_count: pending.length,
      pending_runs: pending.slice(0, 100).map(run => ({ id: run.id, project_id: run.project_id, mode: run.mode,
        state: run.state, created_at: run.created_at })) };
  }
  setQueuePaused(paused: boolean) {
    if (this.closed || this.error) throw inputError(this.error || "The production queue is closed.", 503);
    if (typeof paused !== "boolean") throw inputError("Queue pause state must be a boolean.");
    if (this.queuePaused !== paused) {
      atomic(path.join(this.root, "queue-control.json"), { version: 1, paused });
      this.queuePaused = paused;
    }
    if (!paused) this.schedule();
    return this.queueStatus();
  }
  enqueue(id: string, mode: WorkflowMode, requestId?: string, requestedOptions?: WorkflowOptions) {
    if (this.closed || this.error) throw inputError(this.error || "The production queue is closed.", 503);
    if (!["guided", "auto-draft", "approved-continuation"].includes(mode)) throw inputError("Choose guided, auto-draft or approved-continuation.");
    const options = runOptions(requestedOptions);
    if (options.shorts && mode === "guided") throw inputError("The Shorts preset applies to AutoDraft and approved continuation runs, which render a preview.");
    if (options.hook_variant && (mode !== "approved-continuation" || !this.deps.applyHookVariant)) throw inputError("A hook variant continues an approved script.");
    if (requestId !== undefined) {
      if (typeof requestId !== "string" || !uuid.test(requestId)) throw inputError("The production request identity must be a canonical UUID.");
      if (fs.existsSync(path.join(this.root, `.deleted-${requestId}.json`))) throw inputError("This production request was archived and deleted. Start a new request to create another run.", 410);
      if (fs.existsSync(path.join(this.root, requestId))) {
        const existing = this.get(requestId);
        if (existing.project_id !== id || existing.mode !== mode || Boolean(existing.options?.shorts) !== Boolean(options.shorts)
          || JSON.stringify(existing.options?.hook_variant ?? null) !== JSON.stringify(options.hook_variant ?? null)) throw inputError("This production request identity already belongs to a different run.", 409);
        return existing;
      }
    }
    if (this.all().length >= 2000) throw inputError("Review the archived preview runs before creating more production runs.", 409);
    const initial = this.deps.loadProject(id);
    if (!initial.image_filename || initial.image_rights_confirmed !== true) throw inputError("Upload an artwork and confirm image rights before starting a production run.");
    if (mode === "approved-continuation" && initial.package?.status !== "editor_approved") throw inputError("Approve the script before choosing approved continuation.");
    const storage = this.storage(); if (storage.bytes + storage.reserved_bytes + 512 * 1024 ** 2 > storage.limit_bytes) throw inputError("The workflow storage budget is full. Review old preview runs before queueing another.", 409);
    const runId = requestId ?? randomUUID(), snapshotId = randomUUID().replace(/-/g, ""), directory = path.join(this.root, `.preparing-${runId}`);
    fs.mkdirSync(directory); fs.mkdirSync(path.join(directory, "snapshot"));
    try {
      copySnapshotAssets(this.deps.projectDirectory(id), path.join(directory, "snapshot"), initial,
        options.hook_variant?.recording ? [options.hook_variant.recording.filename] : []);
      const snapshot = structuredClone(initial); snapshot.id = snapshotId; snapshot.production_purpose = purposeOf(mode, options);
      snapshot.workflow_origin = { project_id: id, run_id: runId, revision: initial.revision || 0 }; snapshot.render = null;
      // No imported paths, API keys or inferred approval are persisted in the run.
      if (mode !== "approved-continuation") { snapshot.package = null; snapshot.captions = null; snapshot.voice_take_id = null; snapshot.voice_manifest = null; snapshot.audio_filename = null; snapshot.audio_duration = null; delete snapshot.audio_derivation; delete snapshot.voice_lead_trim; }
      if (options.shorts) applyShortsDraft(snapshot, mode);
      if (options.hook_variant) this.deps.applyHookVariant!(snapshot, options.hook_variant);
      atomic(path.join(directory, "snapshot", "project.json"), snapshot);
      const selected = this.deps.steps.filter(s => mode === "guided" ? ["research", "brief", "script"].includes(s.id)
        : mode === "approved-continuation" ? !["research", "brief", "script"].includes(s.id) : true);
      const record: any = { version: 1, id: runId, project_id: id, snapshot_id: snapshotId, mode, state: "queued", created_at: now(), updated_at: now(),
        source_revision: initial.revision || 0, source_hash: hash(initial), steps: selected.map(s => ({ id: s.id, effect: s.effect, state: "pending" })),
        ai_retry_epoch: 0, usage: { cloud_reported: null, cloud_estimated: null, local_compute_seconds: 0, elapsed_seconds: 0 }, result: null,
        ...(options.shorts || options.hook_variant ? { options } : {}) };
      atomic(path.join(directory, "run.json"), record); fs.renameSync(directory, path.join(this.root, runId)); this.schedule(); return record;
    } catch (error) {
      // Only the newly created, verified child directory can be removed on a failed initial copy.
      if (fs.existsSync(directory) && path.dirname(fs.realpathSync(directory)) === this.root) fs.rmSync(directory, { recursive: true }); throw error;
    }
  }
  enqueueBatch(ids: string[], mode: WorkflowMode, batchId?: string, requestedOptions?: WorkflowOptions) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 10 || new Set(ids).size !== ids.length || ids.some(id => !projectId.test(id))) throw inputError("Queue one to ten distinct local projects.");
    if (this.closed || this.error) throw inputError(this.error || "The production queue is closed.", 503);
    if (!["guided", "auto-draft", "approved-continuation"].includes(mode)) throw inputError("Choose guided, auto-draft or approved-continuation.");
    if (batchId !== undefined && (typeof batchId !== "string" || !uuid.test(batchId))) throw inputError("The batch identity must be a canonical UUID.");
    if (batchId) {
      // Batches saved before run options existed keep their original intent hash.
      const options = runOptions(requestedOptions), file = path.join(this.root, `.batch-${batchId}.json`), intentHash = hash(options.shorts ? { ids, mode, shorts: true } : { ids, mode });
      if (fs.existsSync(file)) { if (read(file).intent_sha256 !== intentHash) throw inputError("This batch identity already belongs to a different project list or production mode.", 409); }
      else atomic(file, { version: 1, batch_id: batchId, intent_sha256: intentHash });
    }
    const result: any[] = [];
    for (const id of ids) {
      const bytes = batchId ? hash([batchId, id]).slice(0, 32) : null;
      const requestId = bytes ? `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-5${bytes.slice(13, 16)}-8${bytes.slice(17, 20)}-${bytes.slice(20)}` : undefined;
      try { result.push({ project_id: id, run: this.enqueue(id, mode, requestId, requestedOptions) }); } catch (error) { result.push({ project_id: id, error: (error as Error).message }); }
    } return result;
  }
  resume(id: string, retryUncertain = false) {
    if (this.closed || this.error) throw inputError(this.error || "The production queue is closed.", 503);
    const record = this.get(id); if (!["failed", "cancelled"].includes(record.state)) throw inputError("Only a failed or cancelled run can be resumed.", 409);
    if (record.steps.some(s => s.state === "uncertain") && !retryUncertain) throw inputError("This stage may already have incurred cloud usage. Explicitly acknowledge a new request before retrying it.", 409);
    if (record.steps.some(s => s.state === "uncertain") && retryUncertain) record.ai_retry_epoch = Number(record.ai_retry_epoch || 0) + 1;
    for (const step of record.steps) if (["running", "failed", "uncertain", "cancelled"].includes(step.state)) step.state = "pending";
    record.state = "queued"; delete record.error; delete record.cancel_requested; this.save(record); this.schedule(); return record;
  }
  async cancel(id: string) {
    const record = this.get(id); if (!["queued", "running"].includes(record.state)) return record;
    record.cancel_requested = true; this.save(record);
    if (this.active?.id === id) {
      const active = this.active; active.controller.abort();
      try {
        const result = await this.deps.cancelVoice?.(record); await active.done;
        if (result && result.job) { const current = this.get(id), slot = result.slot === "variant_hook_operation" ? "variant_hook_operation" : "voice_operation";
          if (current[slot]) { current[slot].job = result.job; current[slot].status = result.job.status; this.save(current); } }
      }
      catch (error) { await active.done; const current = this.get(id); current.state = "failed"; current.error = "Native cancellation is unconfirmed. Check the saved MyVoice job before starting another synthesis."; this.save(current); throw error; }
    }
    else { record.state = "cancelled"; this.save(record); }
    return this.get(id);
  }
  async accept(id: string, review: any) {
    const prior = this.accepting.get(id); if (prior) { await prior.catch(() => {}); return this.accept(id, review); }
    const accepted = this.acceptProposal(id, review); this.accepting.set(id, accepted);
    try { return await accepted; } finally { if (this.accepting.get(id) === accepted) this.accepting.delete(id); }
  }
  private async acceptProposal(id: string, review: any) {
    const snapshot = this.snapshot(id);
    if (!review || typeof review !== "object" || Array.isArray(review) || Object.keys(review).some(k => !["script_reviewed", "sources_reviewed", "audio_auditioned"].includes(k))
      || review.script_reviewed !== true || review.sources_reviewed !== true || (snapshot.project.audio_filename && review.audio_auditioned !== true)
      || (review.audio_auditioned != null && typeof review.audio_auditioned !== "boolean")) throw inputError("Review the complete script, sources and preview voice before accepting the proposal.");
    const reviewHash = hash({ script_reviewed: true, sources_reviewed: true, audio_auditioned: review.audio_auditioned === true });
    if (snapshot.record.acceptance && snapshot.record.acceptance.review_sha256 !== reviewHash) throw inputError("This proposal already has a different saved acceptance intent.", 409);
    if (snapshot.record.state === "completed" && snapshot.record.result?.accepted_project_id === snapshot.record.acceptance?.project_id) return this.deps.loadProject(snapshot.record.result.accepted_project_id);
    if (snapshot.record.state !== "waiting_for_review") throw inputError("Complete and review the proposal before accepting it.", 409);
    snapshot.record.acceptance ??= { project_id: randomUUID().replace(/-/g, ""), state: "pending", review_sha256: reviewHash };
    this.save(snapshot.record); // The destination survives a lost response or a crash after project publication.
    const result = await this.deps.accept(snapshot.record, snapshot.project, snapshot.directory, review);
    if (result?.id !== snapshot.record.acceptance.project_id) throw inputError("The accepted project does not match its saved destination.", 409);
    snapshot.record.state = "completed"; snapshot.record.acceptance.state = "completed";
    snapshot.record.result = { accepted_project_id: result.id }; this.save(snapshot.record); return result;
  }
  prune(ids: string[]) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 20 || new Set(ids).size !== ids.length || ids.some(id => !uuid.test(id))) throw inputError("Select up to twenty distinct archived run IDs.");
    const folders = ids.map(id => { const run = this.get(id); if (["queued", "running"].includes(run.state) || this.accepting.has(id) || run.acceptance?.state === "pending") throw inputError("Finish active runs and pending acceptance before deleting their preview archive.", 409); return this.folder(id); });
    for (let index = 0; index < folders.length; index++) {
      const folder = folders[index]; if (path.dirname(fs.realpathSync(folder)) !== this.root) throw inputError("Unsafe workflow storage.", 409);
      atomic(path.join(this.root, `.deleted-${ids[index]}.json`), { version: 1, id: ids[index], deleted_at: now() });
      fs.rmSync(folder, { recursive: true });
    }
    return { removed: ids.length };
  }
  close() { this.closed = true; if (this.timer) clearTimeout(this.timer); }
  private schedule() {
    if (this.closed || this.error || this.queuePaused || this.scheduled) return; this.scheduled = true;
    this.timer = setTimeout(() => { this.scheduled = false; void this.drain().catch(() => { this.error = "The production queue could not inspect its saved storage. Restore it before resuming."; }); }, 0); this.timer.unref();
  }
  private async drain() {
    if (this.closed || this.error || this.queuePaused || this.active) return;
    const record = this.all().find(r => r.state === "queued"); if (!record) return;
    const controller = new AbortController(); const done = this.execute(record, controller.signal);
    this.active = { id: record.id, controller, done };
    try { await done; } finally { this.active = undefined; }
    this.schedule();
  }
  private async execute(record: any, signal: AbortSignal) {
    const directory = this.snapshot(record.id).directory; record.state = "running"; this.save(record);
    const started = Date.now();
    try {
      await inProductionRun({ projectId: record.snapshot_id, directory, runId: record.id,
        purpose: purposeOf(record.mode, record.options), signal }, async () => {
        for (const checkpoint of record.steps) {
          if (signal.aborted) throw inputError("Workflow cancelled.", 409);
          if (checkpoint.state === "completed") continue;
          const service = this.deps.steps.find(s => s.id === checkpoint.id); if (!service) throw inputError("A workflow service is unavailable.", 503);
          checkpoint.state = "running"; checkpoint.started_at = now(); checkpoint.intent_id ??= randomUUID(); this.save(record);
          const project = read(path.join(directory, "project.json")); checkpoint.input_hash = hash(project); this.save(record);
          const current = productionContext()!;
          current.step = { id: checkpoint.id, intent_id: checkpoint.intent_id, input_hash: checkpoint.input_hash, ai_call_index: 0, retry_epoch: Number(record.ai_retry_epoch || 0) };
          const stageStarted = Date.now();
          await service.run({ record, directory, project, signal, checkpoint: () => this.save(record) });
          checkpoint.elapsed_seconds = Math.round((Date.now() - stageStarted) / 1000);
          if (service.effect !== "cloud") record.usage.local_compute_seconds += checkpoint.elapsed_seconds;
          if (signal.aborted) throw inputError("Workflow cancelled.", 409);
          checkpoint.output_hash = hash(read(path.join(directory, "project.json"))); checkpoint.state = "completed"; checkpoint.completed_at = now(); this.save(record);
        }
      });
      record.state = "waiting_for_review";
    } catch (error) {
      const checkpoint = record.steps.find(s => s.state === "running"); if (checkpoint) checkpoint.state = checkpoint.effect === "cloud" ? "uncertain" : signal.aborted ? "cancelled" : "failed";
      record.state = signal.aborted ? "cancelled" : "failed"; record.error = (error as Error).message.slice(0, 1500);
    } finally { record.usage.elapsed_seconds = Number(record.usage.elapsed_seconds || 0) + Math.round((Date.now() - started) / 1000); this.save(record); }
  }
}
export function registerWorkflowApi(app: Express, runner: WorkflowRunner, publicProject: (p: any) => any) {
  const own = (req: any) => { const run = runner.get(req.params.run_id); if (run.project_id !== req.params.project_id) throw inputError("Workflow not found.", 404); return run; };
  app.get("/api/projects/:project_id/workflows", (req, res, next) => { try { res.json({ runs: runner.all().filter(r => r.project_id === req.params.project_id), storage: runner.storage(), queue: runner.queueStatus(), queue_error: runner.error }); } catch (e) { next(e); } });
  app.post("/api/projects/:project_id/workflows", (req, res, next) => { try { res.status(202).json(runner.enqueue(req.params.project_id, req.body?.mode, req.body?.request_id, req.body?.shorts === undefined ? undefined : { shorts: req.body.shorts })); } catch (e) { next(e); } });
  app.post("/api/workflows/batch", (req, res, next) => { try { res.status(202).json({ results: runner.enqueueBatch(req.body?.project_ids, req.body?.mode, req.body?.batch_id, req.body?.shorts === undefined ? undefined : { shorts: req.body.shorts }) }); } catch (e) { next(e); } });
  app.post("/api/workflows/queue/pause", (_req, res, next) => { try { res.json(runner.setQueuePaused(true)); } catch (e) { next(e); } });
  app.post("/api/workflows/queue/resume", (_req, res, next) => { try { res.json(runner.setQueuePaused(false)); } catch (e) { next(e); } });
  app.get("/api/workflows/archive/candidates", (_req, res, next) => { try { res.json({ candidates: runner.archiveCandidates(), storage: runner.storage() }); } catch (e) { next(e); } });
  app.get("/api/projects/:project_id/workflows/:run_id", (req, res, next) => { try { res.json(own(req)); } catch (e) { next(e); } });
  app.get("/api/projects/:project_id/workflows/:run_id/review", (req, res, next) => { try { own(req); const snapshot = runner.snapshot(req.params.run_id); res.json({ run: snapshot.record, proposal: snapshot.project }); } catch (e) { next(e); } });
  app.get("/api/projects/:project_id/workflows/:run_id/preview", (req, res, next) => { try { own(req); const { directory, project } = runner.snapshot(req.params.run_id); if (!project.render?.validated) throw inputError("A validated preview is not ready.", 404); res.sendFile(path.join(directory, "preview-run.mp4")); } catch (e) { next(e); } });
  app.post("/api/projects/:project_id/workflows/:run_id/resume", (req, res, next) => { try { own(req); res.json(runner.resume(req.params.run_id, req.body?.retry_uncertain === true)); } catch (e) { next(e); } });
  app.post("/api/projects/:project_id/workflows/:run_id/cancel", async (req, res, next) => { try { own(req); res.json(await runner.cancel(req.params.run_id)); } catch (e) { next(e); } });
  app.post("/api/projects/:project_id/workflows/:run_id/accept", async (req, res, next) => { try { own(req); res.json(publicProject(await runner.accept(req.params.run_id, req.body))); } catch (e) { next(e); } });
  app.delete("/api/workflows/archive", (req, res, next) => { try { res.json(runner.prune(req.body?.run_ids)); } catch (e) { next(e); } });
}
