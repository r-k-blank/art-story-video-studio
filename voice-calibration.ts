import { createHash, randomInt, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { inputError } from "./studio-core.js";
import { APPROVED_VOICE_PRESETS, JOSEFF_VOICE_ID, VOICE_DIRECTION_PROFILES } from "./voice-director.js";
import { voiceConfigurationSHA256, voiceTextSHA256 } from "./voice-manifest.js";
import { preparePronunciation } from "./pronunciation.js";
import { verifiedPronunciation } from "./voice-pronunciation.js";

type Dependencies = { loadProject: (id: string) => any; projectDirectory: (id: string) => string; configuration?: () => { root: string; voiceId: string } };
type Ratings = { identity: number; intelligibility: number; naturalness: number; continuity: number; emotional_fit: number };
type Review = { auditioned_a: true; auditioned_b: true; ratings_a: Ratings; ratings_b: Ratings; choice: "a" | "b" | "no_preference"; approve_profile: boolean; notes?: string };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const dimensions = ["identity", "intelligibility", "naturalness", "continuity", "emotional_fit"] as const;
const hash = (value: any) => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const body = (value: any, fields: readonly string[]) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw inputError(`Use only these comparison fields: ${fields.join(", ")}.`);
  return value;
};
const id = (value: any) => { if (typeof value !== "string" || !UUID.test(value)) throw inputError("Choose a saved local comparison or voice take."); return value; };
const invalid = () => inputError("This saved listening comparison or its audio provenance is invalid.", 409);
function speechTextMatches(take: any): boolean {
  try {
    if (!take.pronunciation) return voiceTextSHA256(take.request.text) === take.script_sha256;
    const map = verifiedPronunciation(take.pronunciation);
    return map.display_sha256 === take.script_sha256 && map.spoken_text === take.request.text && map.spoken_sha256 === take.spoken_sha256;
  } catch { return false; }
}
function pronunciationSignature(take: any): string {
  return take.pronunciation?.signature ?? preparePronunciation(take.request.text).signature;
}
const readJSON = (file: string, maximum = 512 * 1024): any => {
  if (!fs.existsSync(file)) throw inputError("The listening comparison or prepared voice take was not found.", 404);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximum) throw invalid();
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw invalid(); }
};
function atomicNew(file: string, value: any): void {
  const json = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(json) > 512 * 1024) throw inputError("The listening comparison exceeds its size limit.");
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temp, "wx");
    try { fs.writeFileSync(fd, json, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // A hard link is an atomic create-if-absent on the same filesystem. Reviews
    // cannot replace an earlier human evaluation, including across processes.
    fs.linkSync(temp, file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}
function audioHash(file: string): string {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 44 || info.size > 100 * 1024 * 1024) throw invalid();
  const digest = createHash("sha256"), chunk = Buffer.alloc(1024 * 1024), descriptor = fs.openSync(file, "r");
  try { let size: number; while ((size = fs.readSync(descriptor, chunk)) > 0) digest.update(chunk.subarray(0, size)); } finally { fs.closeSync(descriptor); }
  return digest.digest("hex");
}

/** Contextual human observations, not automatic certification of a cloned
 * voice. Nothing in this store synthesizes, adopts audio or alters a profile.
 */
export class VoiceCalibrationStore {
  constructor(private dependencies: Dependencies) {}
  private folder(projectId: string, collection: "takes" | "plans" | "calibrations", create = false): string {
    this.dependencies.loadProject(projectId);
    const root = fs.realpathSync(this.dependencies.projectDirectory(projectId));
    let folder = root;
    for (const part of ["voice", collection]) {
      folder = path.join(folder, part);
      if (!fs.existsSync(folder)) { if (!create) throw inputError("The listening comparison or prepared voice take was not found.", 404); fs.mkdirSync(folder); }
      const stat = fs.lstatSync(folder), relative = path.relative(root, fs.realpathSync(folder));
      if (!stat.isDirectory() || stat.isSymbolicLink() || !relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw invalid();
    }
    return folder;
  }
  private take(projectId: string, takeId: string): any {
    id(takeId);
    const take = readJSON(path.join(this.folder(projectId, "takes"), `${takeId}.json`));
    if (take.version !== 1 || take.take_id !== takeId || take.project_id !== projectId || take.filename !== `voice-take-${takeId}.wav`
      || !UUID.test(take.voice?.id) || !SHA.test(take.voice?.reference_sha256) || !SHA.test(take.script_sha256)
      || !SHA.test(take.configuration_sha256) || !SHA.test(take.data_root_id) || !SHA.test(take.audio?.sha256)
      || take.processing?.full_decode_verified !== true || typeof take.request?.text !== "string"
      || !speechTextMatches(take) || take.request.voice_id !== take.voice.id
      || take.request.engine !== "indextts" || !Array.isArray(take.request.paragraphs) || !take.request.paragraphs.length || take.request.paragraphs.length > 24
      || take.request.paragraphs.some((row: any, index: number) => row.id !== `p${index + 1}` || row.voice_id !== take.voice.id || row.engine !== "indextts"
        || APPROVED_VOICE_PRESETS[row.preset] !== "indextts" || typeof row.text !== "string" || !Number.isInteger(row.seed) || !Number.isFinite(row.speed))) throw invalid();
    const file = path.join(fs.realpathSync(this.dependencies.projectDirectory(projectId)), take.filename);
    if (!fs.existsSync(file) || audioHash(file) !== take.audio.sha256) throw invalid();
    return take;
  }
  private session(projectId: string, sessionId: string): any {
    const session = readJSON(path.join(this.folder(projectId, "calibrations"), `${id(sessionId)}.json`));
    if (session.version !== 1 || session.session_id !== sessionId || session.project_id !== projectId || !SHA.test(session.pair_sha256)
      || !SHA.test(session.context?.script_sha256) || !SHA.test(session.context?.reference_sha256)
      || !["a", "b"].includes(session.baseline_slot) || !UUID.test(session.slots?.a?.take_id) || !UUID.test(session.slots?.b?.take_id)
      || !SHA.test(session.slots.a.audio_sha256) || !SHA.test(session.slots.b.audio_sha256) || !Array.isArray(session.confounds)
      || (session.context.pronunciation_signature !== undefined && !SHA.test(session.context.pronunciation_signature))
      || (session.context.spoken_sha256 !== undefined && !SHA.test(session.context.spoken_sha256))
      || !VOICE_DIRECTION_PROFILES.some(row => row.id === session.profile_id) || !Number.isFinite(Date.parse(session.created_at))) throw invalid();
    return session;
  }
  private reviewFile(projectId: string, sessionId: string): string { return path.join(this.folder(projectId, "calibrations"), `${id(sessionId)}.review.json`); }
  private isStale(projectId: string, session: any): boolean {
    const project = this.dependencies.loadProject(projectId);
    let glossaryChanged = true;
    try {
      const prepared = preparePronunciation(project.package?.script, project.pronunciation?.entries ?? []);
      glossaryChanged = session.context.pronunciation_signature
        ? prepared.signature !== session.context.pronunciation_signature
        : prepared.spoken_text !== prepared.display_text;
    } catch { /* An invalid current glossary cannot approve a historical pair. */ }
    return project.package?.status !== "editor_approved" || typeof project.package?.script !== "string" || voiceTextSHA256(project.package.script) !== session.context.script_sha256
      || glossaryChanged
      || (!!this.dependencies.configuration && voiceConfigurationSHA256(this.dependencies.configuration()) !== session.context.configuration_sha256);
  }
  private publicSession(projectId: string, session: any): any {
    const reviewFile = this.reviewFile(projectId, session.session_id), review = fs.existsSync(reviewFile) ? readJSON(reviewFile) : null;
    if (review && (review.version !== 1 || review.session_id !== session.session_id || review.context_sha256 !== hash(session.context))) throw invalid();
    return { session_id: session.session_id, project_id: projectId, created_at: session.created_at, status: review ? "human_review_recorded" : "awaiting_human_review",
      stale: this.isStale(projectId, session), profile_id: session.profile_id, profile_version: 1, confounds: session.confounds,
      audio: { a: `/api/projects/${projectId}/voice/calibrations/${session.session_id}/audio/a`, b: `/api/projects/${projectId}/voice/calibrations/${session.session_id}/audio/b` },
      context: { script_sha256: session.context.script_sha256, reference_sha256: session.context.reference_sha256, engine: "indextts", catalog_sha256: session.context.catalog_sha256 },
      ...(review ? { review, revealed: { baseline_slot: session.baseline_slot, directed_slot: session.baseline_slot === "a" ? "b" : "a" } } : { review: null }),
      note: "A human review applies only to these audio masters, this script and this reference. It is not a global voice-quality certification." };
  }
  list(projectId: string): any[] {
    let folder: string;
    try { folder = this.folder(projectId, "calibrations"); } catch (error) { if ((error as any).status === 404) return []; throw error; }
    const files = fs.readdirSync(folder).filter(name => UUID.test(name.slice(0, -5)) && name.endsWith(".json"));
    if (files.length > 1000) throw inputError("The local comparison history exceeds its supported size.", 409);
    return files.map(name => this.publicSession(projectId, this.session(projectId, name.slice(0, -5)))).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  create(projectId: string, request: any): any {
    body(request, ["baseline_take_id", "directed_take_id", "profile_id"]);
    const baseline = this.take(projectId, request.baseline_take_id), directed = this.take(projectId, request.directed_take_id);
    if (baseline.take_id === directed.take_id) throw inputError("Choose two different prepared audio masters.");
    const profile = VOICE_DIRECTION_PROFILES.find(row => row.id === (request.profile_id ?? "joseff_documentary_v1"));
    if (!profile || profile.id === "calm_v1") throw inputError("Choose the documentary profile that produced the directed take.");
    if (profile.voice_id && directed.voice.id !== JOSEFF_VOICE_ID) throw inputError("The Joseff comparison requires the saved Joseff voice and its unchanged reference.");
    if (baseline.script_sha256 !== directed.script_sha256 || baseline.request.text !== directed.request.text || baseline.voice.id !== directed.voice.id
      || pronunciationSignature(baseline) !== pronunciationSignature(directed)
      || baseline.voice.reference_sha256 !== directed.voice.reference_sha256 || baseline.configuration_sha256 !== directed.configuration_sha256
      || baseline.data_root_id !== directed.data_root_id || !SHA.test(baseline.provenance?.catalog_sha256)
      || baseline.provenance.catalog_sha256 !== directed.provenance?.catalog_sha256) throw inputError("Compare the same exact text, saved voice, reference, data directory and verified native catalog.");
    if (baseline.request.paragraphs.some((row: any) => row.preset !== "index_calm")) throw inputError("The baseline take must use IndexTTS calm for every canonical passage.");
    if (directed.request.paragraphs.every((row: any) => row.preset === "index_calm")) throw inputError("The directed take needs at least one native direction accent to compare against calm.");
    const signature = (take: any) => take.request.paragraphs.map((row: any) => ({ id: row.id, text: row.text }));
    if (JSON.stringify(signature(baseline)) !== JSON.stringify(signature(directed))) throw inputError("Both takes must preserve the same native canonical passages.");
    const plan = readJSON(path.join(this.folder(projectId, "plans"), `${id(directed.plan_id)}.json`));
    if (plan.project_id !== projectId || plan.plan_id !== directed.plan_id || plan.script_sha256 !== directed.script_sha256
      || plan.direction?.profile_id !== profile.id || plan.direction?.catalog_sha256 !== directed.provenance.catalog_sha256
      || hash(plan.plan?.paragraphs) !== hash(directed.request.paragraphs)) throw inputError("The directed take does not belong to this versioned narrative profile. Prepare a narrative plan first.");
    const confounds: string[] = [];
    const sameFields = (keys: string[]) => baseline.request.paragraphs.every((row: any, index: number) => keys.every(key => row[key] === directed.request.paragraphs[index][key]));
    if (!sameFields(["seed"])) confounds.push("Passage seeds differ; this is not a controlled preset-only comparison.");
    if (!sameFields(["speed"]) || baseline.request.speed !== directed.request.speed) confounds.push("Speech speed differs.");
    if (baseline.request.cleanup !== directed.request.cleanup) confounds.push("Cleanup settings differ.");
    if (hash(baseline.provenance.generation_source_sha256) !== hash(directed.provenance.generation_source_sha256)) confounds.push("Generation source versions differ.");
    if (hash(baseline.provenance.generation_runtime_versions) !== hash(directed.provenance.generation_runtime_versions)) confounds.push("Recorded runtime versions differ.");
    if (baseline.provenance.generation_runtime_versions == null || directed.provenance.generation_runtime_versions == null) confounds.push("Generation runtime versions are unknown; a review cannot certify the profile globally.");
    const context = { script_sha256: directed.script_sha256, voice_id: directed.voice.id, reference_sha256: directed.voice.reference_sha256, engine: "indextts",
      configuration_sha256: directed.configuration_sha256, data_root_id: directed.data_root_id, catalog_sha256: directed.provenance.catalog_sha256,
      pronunciation_signature: pronunciationSignature(directed), spoken_sha256: voiceTextSHA256(directed.request.text),
      canonical_passages_sha256: hash(signature(directed)) };
    const pair_sha256 = hash({ baseline: baseline.take_id, directed: directed.take_id, profile_id: profile.id, context });
    for (const previous of this.list(projectId)) {
      const stored = this.session(projectId, previous.session_id);
      if (stored.pair_sha256 === pair_sha256) return this.publicSession(projectId, stored);
    }
    const session_id = randomUUID(), baseline_slot = randomInt(2) ? "a" : "b", slot = (take: any) => ({ take_id: take.take_id, audio_sha256: take.audio.sha256 });
    const session = { version: 1, session_id, project_id: projectId, created_at: new Date().toISOString(), profile_id: profile.id, pair_sha256, context, confounds,
      baseline_slot, slots: baseline_slot === "a" ? { a: slot(baseline), b: slot(directed) } : { a: slot(directed), b: slot(baseline) } };
    if (this.isStale(projectId, session)) throw inputError("The comparison no longer matches the approved script or selected voice. Keep it as history and prepare current takes.", 409);
    atomicNew(path.join(this.folder(projectId, "calibrations", true), `${session_id}.json`), session);
    return this.publicSession(projectId, session);
  }
  audio(projectId: string, sessionId: string, slot: string): { path: string; sha256: string } {
    if (!["a", "b"].includes(slot)) throw inputError("Choose listening sample A or B.");
    const session = this.session(projectId, sessionId), take = this.take(projectId, session.slots[slot].take_id);
    if (take.audio.sha256 !== session.slots[slot].audio_sha256 || take.script_sha256 !== session.context.script_sha256 || take.voice.reference_sha256 !== session.context.reference_sha256) throw invalid();
    return { path: path.join(fs.realpathSync(this.dependencies.projectDirectory(projectId)), take.filename), sha256: take.audio.sha256 };
  }
  review(projectId: string, sessionId: string, request: Review): any {
    body(request, ["auditioned_a", "auditioned_b", "ratings_a", "ratings_b", "choice", "approve_profile", "notes"]);
    if (request.auditioned_a !== true || request.auditioned_b !== true) throw inputError("Listen to both complete samples and explicitly confirm the two auditions before recording a comparison.");
    for (const ratings of [request.ratings_a, request.ratings_b]) {
      body(ratings, dimensions);
      if (dimensions.some(key => !Number.isInteger(ratings[key]) || ratings[key] < 1 || ratings[key] > 5)) throw inputError("Rate identity, intelligibility, naturalness, continuity and emotional fit from 1 to 5 for both samples.");
    }
    if (!["a", "b", "no_preference"].includes(request.choice) || typeof request.approve_profile !== "boolean"
      || (request.notes !== undefined && (typeof request.notes !== "string" || request.notes.length > 2000))) throw inputError("Choose a preference and an explicit profile decision; keep notes within 2,000 characters.");
    const session = this.session(projectId, sessionId), file = this.reviewFile(projectId, sessionId);
    const reviewHash = hash({ ...request, notes: request.notes ?? "" });
    if (fs.existsSync(file)) {
      const previous = readJSON(file);
      if (previous.request_sha256 !== reviewHash) throw inputError("This listening review is already recorded. Start a new comparison to record another evaluation.", 409);
      return this.publicSession(projectId, session);
    }
    this.audio(projectId, sessionId, "a"); this.audio(projectId, sessionId, "b");
    if (this.isStale(projectId, session)) throw inputError("The approved script or selected voice changed. This comparison is historical; prepare current takes before approving a profile.", 409);
    const directedSlot = session.baseline_slot === "a" ? "b" : "a", directedRatings = request[`ratings_${directedSlot}` as "ratings_a" | "ratings_b"];
    const minimumsMet = dimensions.every(key => directedRatings[key] >= (key === "emotional_fit" ? 3 : 4));
    const materialConfounds = session.confounds.filter((value: string) => !value.startsWith("Generation runtime versions are unknown"));
    const accepted = request.approve_profile && request.choice === directedSlot && minimumsMet && materialConfounds.length === 0;
    if (request.approve_profile && !accepted) throw inputError("Profile approval needs the directed preference, strong identity/clarity/naturalness/continuity ratings, acceptable emotional fit and no known control differences. You can still record the listening review without approval.");
    const review = { version: 1, session_id: sessionId, context_sha256: hash(session.context), recorded_at: new Date().toISOString(),
      source: "explicit-human-review", request_sha256: reviewHash, ...request, notes: request.notes ?? "", accepted_for_profile: accepted,
      acceptance_scope: "these-two-audio-masters-and-this-reference-only", globally_calibrated: false,
      interpretation: "A preference for greater drama alone does not establish identity, clarity or naturalness." };
    try { atomicNew(file, review); } catch (error) { if ((error as any).code !== "EEXIST") throw error; if (readJSON(file).request_sha256 !== reviewHash) throw inputError("Another listening review was already recorded.", 409); }
    return this.publicSession(projectId, session);
  }
}

export function registerVoiceCalibrationApi(app: Express, dependencies: Dependencies): void {
  const store = new VoiceCalibrationStore(dependencies);
  const failure = (res: any, error: any) => res.status(typeof error?.status === "number" ? error.status : 500).json({ code: "voice_comparison_invalid",
    detail: typeof error?.status === "number" ? error.message : "The listening comparison could not be saved. Existing audio and reviews were preserved." });
  app.get("/api/projects/:project_id/voice/calibrations", (req, res) => { try { res.json({ sessions: store.list(req.params.project_id), perceptual_approval: "human-review-required" }); } catch (error) { failure(res, error); } });
  app.post("/api/projects/:project_id/voice/calibrations", (req, res) => { try { res.json({ session: store.create(req.params.project_id, req.body) }); } catch (error) { failure(res, error); } });
  app.get("/api/projects/:project_id/voice/calibrations/:session_id/audio/:slot", (req, res) => {
    try { const audio = store.audio(req.params.project_id, req.params.session_id, req.params.slot); res.set({ "Content-Type": "audio/wav", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ETag: `"${audio.sha256}"` }); res.sendFile(audio.path); } catch (error) { failure(res, error); }
  });
  app.post("/api/projects/:project_id/voice/calibrations/:session_id/review", (req, res) => { try { res.json({ session: store.review(req.params.project_id, req.params.session_id, req.body) }); } catch (error) { failure(res, error); } });
}
