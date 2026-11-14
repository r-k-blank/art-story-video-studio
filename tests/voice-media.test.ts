import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execute } from "../studio-runtime.js";
import { myVoiceRequestPayloadSHA256 } from "../myvoice-provider.js";
import { applyProjectAudio, voiceTextSHA256 } from "../voice-manifest.js";
import { VoiceMediaStore, type VoiceMediaDependencies } from "../voice-media.js";
import { inProductionRun } from "../production-context.js";
import { voiceIntentPayloadSHA256 } from "../voice-revision-intent.js";

function wav(seconds = 1, frequency = 180): Buffer {
  const rate = 16000, frames = Math.round(rate * seconds);
  const buffer = Buffer.alloc(44 + frames * 2);
  buffer.write("RIFF"); buffer.writeUInt32LE(36 + frames * 2, 4); buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34); buffer.write("data", 36); buffer.writeUInt32LE(frames * 2, 40);
  for (let index = 0; index < frames; index++) buffer.writeInt16LE(Math.round(1500 * Math.sin(index * 2 * Math.PI * frequency / rate)), 44 + index * 2);
  return buffer;
}
function fixture(options: Partial<VoiceMediaDependencies> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-voice-media-"));
  const id = "a".repeat(32), projectDirectory = path.join(directory, id);
  fs.mkdirSync(projectDirectory);
  const projectFile = path.join(projectDirectory, "project.json");
  const text = "Follow the painted hand toward the easel.";
  const voiceId = randomUUID(), operationId = randomUUID();
  const config = { root: path.join(directory, "MyVoice"), voiceId };
  const source = { voice_id: voiceId, reference_sha256: "a".repeat(64), data_root_id: "b".repeat(64),
    source_sha256: { config: "c".repeat(64), performance: "d".repeat(64), runtime: "e".repeat(64) }, catalog_sha256: "f".repeat(64) };
  const project = { id, revision: 1, requested_seconds: 30, artist: "Synthetic test", audio_filename: "audio.wav", audio_duration: 30,
    package: { script: text, status: "editor_approved", metadata: { title: "Existing title" }, visual_beats: [
      { start_seconds: 0, end_seconds: 15, x: .25, zoom: 2, edit_instruction: "slow_push" },
      { start_seconds: 15, end_seconds: 30, x: .75, zoom: 1.5, edit_instruction: "guided_pan" },
    ] }, captions: { filename: "captions.srt" }, render: { validated: true }, music_filename: "music.wav",
    audio_loudness: { measurement: "old measurement" } };
  fs.writeFileSync(projectFile, JSON.stringify(project));
  fs.writeFileSync(path.join(projectDirectory, "audio.wav"), wav(2));
  fs.writeFileSync(path.join(projectDirectory, "captions.srt"), "previous subtitle bytes");
  fs.writeFileSync(path.join(projectDirectory, "final.mp4"), "previous valid export sentinel");
  fs.writeFileSync(path.join(projectDirectory, "music.wav"), "independent music sentinel");
  const payload = { external_request_id: `studio:${id}:${operationId}`, text, voice_id: voiceId, engine: "indextts",
    direction_mode: "manual", paragraphs: [{ id: "p1", text, preset: "index_calm", engine: "indextts", voice_id: voiceId,
      seed: 123, speed: 1, reason: "Manual test" }], plan_source: "manual", speed: 1, cleanup: false, seed: 456 };
  const payloadHash = myVoiceRequestPayloadSHA256(JSON.stringify(payload));
  const operation = { version: 1, project_id: id, operation_id: operationId, plan_id: randomUUID(),
    script_sha256: voiceTextSHA256(text), payload_sha256: payloadHash, data_root_id: source.data_root_id,
    configuration: { ...config }, voice: { id: voiceId, name: "Synthetic Joseff fixture", reference_sha256: source.reference_sha256 }, payload,
    job: { id: randomUUID(), status: "completed", text, voice_id: voiceId, engine: "indextts", duration_seconds: 1,
      external_request_id: payload.external_request_id, request_payload_sha256: payloadHash } };
  const dependencies: VoiceMediaDependencies = { projectDirectory: () => projectDirectory,
    loadProject: () => JSON.parse(fs.readFileSync(projectFile, "utf8")),
    saveProject: value => { value.revision++; fs.writeFileSync(projectFile, JSON.stringify(value)); },
    configuration: () => config, verifySource: async () => structuredClone(source), ...options };
  const store = new VoiceMediaStore(dependencies);
  const previous = ["project.json", "audio.wav", "captions.srt", "final.mp4", "music.wav"]
    .map(name => [name, fs.readFileSync(path.join(projectDirectory, name))] as const);
  const unchanged = (metadata = true) => { for (const [name, bytes] of previous) if (metadata || name !== "project.json") assert.deepEqual(fs.readFileSync(path.join(projectDirectory, name)), bytes, name); };
  const edit = (change: (value: any) => void) => { const value = dependencies.loadProject(id); change(value); fs.writeFileSync(projectFile, JSON.stringify(value)); };
  return { directory, projectDirectory, projectFile, id, source, config, operation, dependencies, store, unchanged, edit,
    close: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

test("revised masters keep native command provenance and can be auditioned, adopted and rolled back independently", async () => {
  const item = fixture();
  try {
    const original = await item.store.prepare(item.id, item.operation, wav());
    await item.store.adopt(item.id, original.take_id, { auditioned: true });
    const revised: any = structuredClone(item.operation), operationId = randomUUID(), sourceJob = item.operation.job.id;
    revised.operation_id = operationId;
    revised.payload.external_request_id = `studio:${item.id}:${operationId}`;
    Object.assign(revised.payload.paragraphs[0], { preset: "index_tense_subtle", seed: 981 });
    revised.revision = { kind: "performance", source_job: sourceJob, source_operation_id: item.operation.operation_id,
      candidate_sha256: myVoiceRequestPayloadSHA256(JSON.stringify(revised.payload)),
      request: { external_request_id: revised.payload.external_request_id, source_external_request_id: item.operation.payload.external_request_id,
        paragraph_id: "p1", settings: { preset: "index_tense_subtle", seed: 981 } } };
    revised.payload_sha256 = voiceIntentPayloadSHA256(revised.payload, revised.revision);
    Object.assign(revised.job, { id: randomUUID(), source_job: sourceJob, revision_kind: "performance", paragraphs: revised.payload.paragraphs,
      external_request_id: revised.payload.external_request_id, request_payload_sha256: revised.payload_sha256 });
    const child = await item.store.prepare(item.id, revised, wav(1, 270));
    assert.equal(child.revision_kind, "performance"); assert.equal(child.source_operation_id, item.operation.operation_id);
    assert.equal(item.dependencies.loadProject(item.id).voice_take_id, original.take_id);
    const manifest = JSON.parse(fs.readFileSync(path.join(item.projectDirectory, "voice", "takes", `${child.take_id}.json`), "utf8"));
    assert.deepEqual(manifest.revision, revised.revision);
    assert.notEqual(manifest.request_payload_sha256, myVoiceRequestPayloadSHA256(JSON.stringify(manifest.request)));
    await assert.rejects(item.store.adopt(item.id, child.take_id), /Listen/);
    await item.store.adopt(item.id, child.take_id, { auditioned: true });
    assert.equal(item.dependencies.loadProject(item.id).voice_take_id, child.take_id);
    await item.store.adopt(item.id, original.take_id, { auditioned: true });
    assert.equal(item.dependencies.loadProject(item.id).voice_take_id, original.take_id);
    assert.equal(item.store.list(item.id).length, 2);
    assert.deepEqual(fs.readFileSync(item.store.readAudio(item.id, original.take_id)), wav());
    const cached = await item.store.prepare(item.id, revised, wav(1, 270)); assert.equal(cached.take_id, child.take_id);
    const corrupted = structuredClone(revised); corrupted.payload.paragraphs[0].speed = .9;
    await assert.rejects(item.store.prepare(item.id, corrupted, wav(1, 270)), /invalid/);
  } finally { item.close(); }
});

test("prepare fully validates a WAV and retains an immutable master without changing project media", async () => {
  const item = fixture();
  try {
    const input = wav();
    const take = await item.store.prepare(item.id, item.operation, input);
    item.unchanged();
    assert.equal(take.duration_seconds, 1); assert.equal(take.sample_rate, 16000); assert.equal(take.channels, 1);
    assert.equal(take.adopted, false); assert.equal(take.stale, false);
    assert.equal(take.sha256, createHash("sha256").update(input).digest("hex"));
    assert.deepEqual(fs.readFileSync(item.store.readAudio(item.id, take.take_id)), input);
    const manifest = JSON.parse(fs.readFileSync(path.join(item.projectDirectory, "voice", "takes", `${take.take_id}.json`), "utf8"));
    assert.equal(manifest.processing.full_decode_verified, true);
    assert.equal(manifest.provenance.generation_runtime_versions, null);
    assert.equal(manifest.provenance.validation_source_sha256.runtime, item.source.source_sha256.runtime);
    assert.equal(manifest.cache.scope, "same-completed-job-and-actual-master");
    assert.equal(manifest.cache.deterministic_resynthesis_claimed, false);
    assert.deepEqual(manifest.request, item.operation.payload);
    assert.ok(!JSON.stringify(take).includes(item.directory));
    assert.equal(item.store.list(item.id).length, 1);
    assert.deepEqual(fs.readdirSync(path.join(item.projectDirectory, "voice", "staging")), []);
  } finally { item.close(); }
});
test("draft preview staging requires internal snapshot context and never claims human approval", async () => {
  const item = fixture(), runId = randomUUID();
  try {
    item.edit(p => { p.package.status = "draft_needs_editor_approval"; p.production_purpose = "draft-preview"; p.workflow_origin = { run_id: runId }; });
    await assert.rejects(item.store.prepare(item.id, item.operation, wav()), /no longer matches/);
    await inProductionRun({ projectId: item.id, directory: item.projectDirectory, runId, purpose: "draft-preview", signal: new AbortController().signal }, async () => {
      const take = await item.store.prepare(item.id, item.operation, wav()); await item.store.stageForPreview(item.id, take.take_id);
      const snapshot = item.dependencies.loadProject(item.id); assert.equal(snapshot.package.status, "draft_needs_editor_approval");
      assert.equal(snapshot.voice_preview_review.auditioned, false); assert.equal(snapshot.voice_preview_review.adoption, "isolated-preview-only");
    });
    const snapshot = item.dependencies.loadProject(item.id); await assert.rejects(item.store.stageForPreview(item.id, snapshot.voice_take_id), /only inside/);
    item.unchanged(false);
  } finally { item.close(); }
});

test("adoption requires audition, reloads independent changes, invalidates timing and keeps earlier files", async () => {
  const item = fixture();
  try {
    const take = await item.store.prepare(item.id, item.operation, wav());
    await assert.rejects(item.store.adopt(item.id, take.take_id), /Listen/);
    item.unchanged();
    let calls = 0;
    item.dependencies.verifySource = async () => {
      if (++calls === 1) item.edit(value => { value.music_filename = "a-new-track.wav"; value.package.metadata.title = "Independent publishing edit"; });
      return item.source;
    };
    const result = await item.store.adopt(item.id, take.take_id, { auditioned: true });
    assert.equal(result.reused, false); assert.equal(result.take.adopted, true);
    const project = item.dependencies.loadProject(item.id);
    assert.equal(project.audio_filename, `voice-take-${take.take_id}.wav`); assert.equal(project.voice_take_id, take.take_id);
    assert.equal(project.audio_duration, 1); assert.equal(project.audio_loudness, null);
    assert.equal(project.music_filename, "a-new-track.wav"); assert.equal(project.package.metadata.title, "Independent publishing edit");
    assert.equal(project.package.status, "editor_approved"); assert.equal(project.captions, null); assert.equal(project.render, null);
    assert.equal(project.package.visual_beats[0].x, .25); assert.equal(project.package.visual_beats[1].edit_instruction, "guided_pan");
    assert.deepEqual(project.package.visual_beats.map((row: any) => [row.start_seconds, row.end_seconds]), [[0, .5], [.5, 1]]);
    item.unchanged(false);
    const before = fs.readFileSync(item.projectFile);
    const again = await item.store.adopt(item.id, take.take_id, { auditioned: true });
    assert.equal(again.reused, true); assert.deepEqual(fs.readFileSync(item.projectFile), before);
  } finally { item.close(); }
});

test("invalid, truncated, oversized and wrong-duration masters never replace prior assets", async () => {
  const item = fixture();
  try {
    for (const audio of [Buffer.from("not WAV"), wav().subarray(0, 80), Buffer.alloc(100 * 1024 * 1024 + 1)]) {
      await assert.rejects(item.store.prepare(item.id, item.operation, audio)); item.unchanged();
    }
    await assert.rejects(item.store.prepare(item.id, item.operation, wav(2)), /expected duration/);
    item.unchanged(); assert.deepEqual(item.store.list(item.id), []);
  } finally { item.close(); }
});

test("script changed during decoding discards staging and preserves the latest project and old audio", async () => {
  const item = fixture();
  try {
    const store = new VoiceMediaStore({ ...item.dependencies, execute: async (file, args, options) => {
      const result = await execute(file, args, options);
      if (file === "ffmpeg") item.edit(value => { value.package.script = "A different approved narration."; });
      return result;
    } });
    await assert.rejects(store.prepare(item.id, item.operation, wav()), /no longer matches/);
    assert.equal(item.dependencies.loadProject(item.id).package.script, "A different approved narration.");
    item.unchanged(false); assert.deepEqual(store.list(item.id), []);
    assert.deepEqual(fs.readdirSync(path.join(item.projectDirectory, "voice", "staging")), []);
  } finally { item.close(); }
});

test("changed selected voice, reference, configuration or DATA invalidates preparation and adoption", async () => {
  for (const field of ["voice", "reference", "configuration", "data"]) {
    const item = fixture();
    try {
      const take = await item.store.prepare(item.id, item.operation, wav());
      if (field === "voice") item.source.voice_id = randomUUID();
      if (field === "reference") item.source.reference_sha256 = "0".repeat(64);
      if (field === "configuration") item.config.root = path.join(item.directory, "OtherMyVoice");
      if (field === "data") item.source.data_root_id = "1".repeat(64);
      await assert.rejects(item.store.adopt(item.id, take.take_id, { auditioned: true }), /no longer matches/);
      await assert.rejects(item.store.prepare(item.id, item.operation, wav()));
      item.unchanged();
    } finally { item.close(); }
  }
});

test("same completed master reuses only verified actual bytes; damaged cache is never adopted or overwritten", async () => {
  const item = fixture();
  try {
    const first = await item.store.prepare(item.id, item.operation, wav());
    const repeated = await item.store.prepare(item.id, item.operation, wav());
    assert.equal(repeated.take_id, first.take_id); assert.equal(repeated.cache_reused, true);
    const file = item.store.readAudio(item.id, first.take_id);
    const damaged = wav(); damaged[500] ^= 127; fs.writeFileSync(file, damaged);
    await assert.rejects(item.store.adopt(item.id, first.take_id, { auditioned: true }), /master changed/);
    await assert.rejects(Promise.resolve().then(() => item.store.readAudio(item.id, first.take_id)), /master changed/);
    const replacement = await item.store.prepare(item.id, item.operation, wav());
    assert.notEqual(replacement.take_id, first.take_id); assert.deepEqual(fs.readFileSync(file), damaged);
    assert.equal(item.store.list(item.id).length, 2); item.unchanged();
  } finally { item.close(); }
});

test("another job with the same script produces another immutable take; previous takes can be restored", async () => {
  const item = fixture();
  try {
    const first = await item.store.prepare(item.id, item.operation, wav());
    await item.store.adopt(item.id, first.take_id, { auditioned: true });
    const other = structuredClone(item.operation);
    other.operation_id = randomUUID(); other.job.id = randomUUID();
    other.payload.external_request_id = `studio:${item.id}:${other.operation_id}`;
    other.payload.seed++;
    other.payload_sha256 = myVoiceRequestPayloadSHA256(JSON.stringify(other.payload));
    other.job.external_request_id = other.payload.external_request_id; other.job.request_payload_sha256 = other.payload_sha256;
    const second = await item.store.prepare(item.id, other, wav(1, 240));
    assert.notEqual(second.take_id, first.take_id);
    await item.store.adopt(item.id, second.take_id, { auditioned: true });
    const restored = await item.store.adopt(item.id, first.take_id, { auditioned: true });
    assert.equal(restored.project.voice_take_id, first.take_id); assert.equal(item.store.list(item.id).length, 2);
    assert.deepEqual(fs.readFileSync(item.store.readAudio(item.id, first.take_id)), wav());
  } finally { item.close(); }
});

test("project-save failure retains the previous project, caption and export bytes and allows retry", async () => {
  const item = fixture();
  try {
    const take = await item.store.prepare(item.id, item.operation, wav());
    const failing = new VoiceMediaStore({ ...item.dependencies, saveProject: () => { throw new Error("simulated atomic project save failure"); } });
    await assert.rejects(failing.adopt(item.id, take.take_id, { auditioned: true }), /simulated atomic/);
    item.unchanged(); assert.equal(item.store.get(item.id, take.take_id).adopted, false);
    const result = await item.store.adopt(item.id, take.take_id, { auditioned: true });
    assert.equal(result.take.adopted, true);
  } finally { item.close(); }
});

test("an audio upload during source verification is preserved instead of being silently replaced", async () => {
  const item = fixture();
  try {
    const take = await item.store.prepare(item.id, item.operation, wav());
    let calls = 0;
    item.dependencies.verifySource = async () => {
      if (++calls === 1) item.edit(value => { value.audio_filename = "audio-upload-new.wav"; value.audio_duration = 4; });
      return item.source;
    };
    await assert.rejects(item.store.adopt(item.id, take.take_id, { auditioned: true }), /active voice changed/);
    assert.equal(item.dependencies.loadProject(item.id).audio_filename, "audio-upload-new.wav");
    item.unchanged(false);
  } finally { item.close(); }
});

test("invalid operation identity, payload or unapproved script fails before decoder calls", async () => {
  const item = fixture();
  try {
    let decoderCalls = 0;
    const store = new VoiceMediaStore({ ...item.dependencies, execute: async () => { decoderCalls++; throw new Error("must not decode"); } });
    for (const update of [(op: any) => { op.job.status = "running"; }, (op: any) => { op.payload.text = "Changed narration"; },
      (op: any) => { op.job.id = "../../escape"; }, (op: any) => { op.job.request_payload_sha256 = "0".repeat(64); }]) {
      const operation = structuredClone(item.operation); update(operation);
      await assert.rejects(store.prepare(item.id, operation, wav()));
    }
    item.edit(value => { value.package.status = "draft"; });
    await assert.rejects(store.prepare(item.id, item.operation, wav()), /no longer matches/);
    assert.equal(decoderCalls, 0); item.unchanged(false);
  } finally { item.close(); }
});

test("manual and generated audio share invalidation while manual uploads clear generated provenance", () => {
  const item = fixture();
  try {
    const project = item.dependencies.loadProject(item.id);
    project.voice_take_id = randomUUID(); project.voice_manifest = { old: true };
    applyProjectAudio(project, { filename: "audio-upload-new.wav", duration_seconds: 15 });
    assert.equal(project.voice_take_id, null); assert.equal(project.voice_manifest, null);
    assert.equal(project.captions, null); assert.equal(project.render, null);
    assert.equal(project.package.visual_beats[1].end_seconds, 15);
    item.unchanged();
  } finally { item.close(); }
});

test("cancellation before validation does not write or adopt media", async () => {
  const item = fixture();
  try {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(item.store.prepare(item.id, item.operation, wav(), { signal: controller.signal }), /Stopped preparing/);
    item.unchanged(); assert.deepEqual(item.store.list(item.id), []);
  } finally { item.close(); }
});
