import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { test } from "node:test";
import { registerVoiceCalibrationApi } from "../voice-calibration.js";
import { compileVoiceDirection, APPROVED_VOICE_PRESETS, JOSEFF_VOICE_ID } from "../voice-director.js";
import { myVoiceRequestPayloadSHA256 } from "../myvoice-provider.js";
import { VoiceMediaStore } from "../voice-media.js";
import { voiceTextSHA256 } from "../voice-manifest.js";
import { inputError } from "../studio-core.js";
import type { VoicePlan } from "../voice-provider.js";
import { preparePronunciation } from "../pronunciation.js";

function wav(frequency: number) {
  const rate = 16000, frames = 8000, bytes = Buffer.alloc(44 + frames * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) bytes.writeInt16LE(Math.round(Math.sin(i * Math.PI * 2 * frequency / rate) * 1000), 44 + i * 2);
  return bytes;
}
async function fixture(options: { pronunciation?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-calibration-")), projectId = "a".repeat(32), folder = path.join(root, projectId); fs.mkdirSync(folder);
  const displayText = options.pronunciation ? "Adélaïde holds the painted brush." : "Look at the painted hand.";
  const entries = options.pronunciation ? [{ id: randomUUID(), display: "Adélaïde", spoken: "Ah day la eed", enabled: true, auditioned: false }] : [];
  const pronunciation = options.pronunciation ? preparePronunciation(displayText, entries) : undefined;
  const text = pronunciation?.spoken_text ?? displayText, file = path.join(folder, "project.json"), project = { id: projectId,
    package: { script: displayText, status: "editor_approved" }, ...(options.pronunciation ? { pronunciation: { entries } } : {}),
    audio_filename: "old.wav", captions: { filename: "old.srt" }, render: { validated: true } };
  fs.writeFileSync(file, JSON.stringify(project)); fs.writeFileSync(path.join(folder, "old.wav"), wav(110)); fs.writeFileSync(path.join(folder, "old.srt"), "prior subtitles"); fs.writeFileSync(path.join(folder, "final.mp4"), "prior final");
  const config = { root: path.join(root, "MyVoice"), voiceId: JOSEFF_VOICE_ID }, source = { voice_id: JOSEFF_VOICE_ID, reference_sha256: "a".repeat(64), data_root_id: "b".repeat(64),
    catalog_sha256: "c".repeat(64), source_sha256: { config: "d".repeat(64), performance: "e".repeat(64), runtime: "f".repeat(64) } };
  const loadProject = (id: string) => { if (id !== projectId) throw inputError("Project not found.", 404); return JSON.parse(fs.readFileSync(file, "utf8")); };
  const projectDirectory = (id: string) => { loadProject(id); return folder; };
  const media = new VoiceMediaStore({ loadProject, projectDirectory, saveProject: value => fs.writeFileSync(file, JSON.stringify(value)), configuration: () => config, verifySource: async () => source });
  const canonicalPlan: VoicePlan = { version: 2, mode: "manual", source: "manual", engine: "indextts", note: "Native fixture", paragraphs: [
    { id: "p1", text, voice_id: JOSEFF_VOICE_ID, engine: "indextts", seed: 123, speed: 1, preset: "index_calm", reason: "Calm native fixture" },
  ] };
  const compiled = compileVoiceDirection({ text, canonicalPlan, profiles: Object.entries(APPROVED_VOICE_PRESETS).map(([id, engine]) => ({ id, engine, label: id, description: id })), catalog_sha256: source.catalog_sha256,
    profile_id: "joseff_documentary_v1", intensity: "restrained", beats: [{ role: "hook", excerpt: text }] });
  const prepare = async (plan: VoicePlan, frequency: number, direction?: any) => {
    const operationId = randomUUID(), planId = randomUUID(), request = { external_request_id: `studio:${projectId}:${operationId}`, text, voice_id: JOSEFF_VOICE_ID, engine: "indextts", direction_mode: plan.mode,
      paragraphs: plan.paragraphs, plan_source: plan.source, seed: 456, speed: 1, cleanup: false };
    const operation = { version: 1, operation_id: operationId, project_id: projectId, plan_id: planId, script_sha256: voiceTextSHA256(displayText), configuration: config,
      ...(pronunciation ? { pronunciation, spoken_sha256: pronunciation.spoken_sha256 } : {}),
      voice: { id: JOSEFF_VOICE_ID, name: "Joseff fixture", reference_sha256: source.reference_sha256 }, data_root_id: source.data_root_id, payload: request,
      payload_sha256: myVoiceRequestPayloadSHA256(JSON.stringify(request)), job: { id: randomUUID(), text, status: "completed", voice_id: JOSEFF_VOICE_ID, engine: "indextts", duration_seconds: .5,
        external_request_id: request.external_request_id, request_payload_sha256: myVoiceRequestPayloadSHA256(JSON.stringify(request)) } };
    const take = await media.prepare(projectId, operation, wav(frequency));
    const plans = path.join(folder, "voice", "plans"); fs.mkdirSync(plans, { recursive: true });
    fs.writeFileSync(path.join(plans, `${planId}.json`), JSON.stringify({ version: 1, project_id: projectId, plan_id: planId, script_sha256: voiceTextSHA256(displayText), plan,
      ...(pronunciation ? { pronunciation, spoken_sha256: pronunciation.spoken_sha256 } : {}), ...(direction ? { direction } : {}) }));
    return take;
  };
  const baseline = await prepare(canonicalPlan, 180), directed = await prepare(compiled.plan, 220, compiled.direction);
  const app = express(); app.use(express.json({ limit: "64kb" })); registerVoiceCalibrationApi(app, { loadProject, projectDirectory, configuration: () => config });
  const server = await new Promise<any>(resolve => { const value = app.listen(0, "127.0.0.1", () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`, prefix = `/api/projects/${projectId}/voice/calibrations`;
  const call = async (route: string, request?: any) => { const response = await fetch(base + route, { method: request === undefined ? "GET" : "POST", headers: request === undefined ? {} : { "Content-Type": "application/json" }, body: request === undefined ? undefined : JSON.stringify(request) }); return { status: response.status, body: await response.json() }; };
  const create = () => call(prefix, { baseline_take_id: baseline.take_id, directed_take_id: directed.take_id, profile_id: "joseff_documentary_v1" });
  const stored = (sessionId: string) => JSON.parse(fs.readFileSync(path.join(folder, "voice", "calibrations", `${sessionId}.json`), "utf8"));
  const review = (sessionId: string, fields: any = {}) => { const session = stored(sessionId), rating = { identity: 5, intelligibility: 5, naturalness: 5, continuity: 5, emotional_fit: 4 }; return { auditioned_a: true, auditioned_b: true, ratings_a: { ...rating }, ratings_b: { ...rating }, choice: session.baseline_slot === "a" ? "b" : "a", approve_profile: true, ...fields }; };
  const updateManifest = (takeId: string, modify: (take: any) => void) => { const name = path.join(folder, "voice", "takes", `${takeId}.json`), value = JSON.parse(fs.readFileSync(name, "utf8")); modify(value); fs.writeFileSync(name, JSON.stringify(value)); };
  const previous = [file, path.join(folder, "old.wav"), path.join(folder, "old.srt"), path.join(folder, "final.mp4")].map(name => [name, fs.readFileSync(name)] as const);
  return { root, folder, file, projectId, baseline, directed, prefix, base, call, create, stored, review, updateManifest, config,
    unchanged() { for (const [file, bytes] of previous) assert.deepEqual(fs.readFileSync(file), bytes); },
    close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); } };
}

test("calibration begins empty, uses actual prepared WAVs and hides the random baseline until explicit review", async () => {
  const item = await fixture();
  try {
    const empty = await item.call(item.prefix); assert.deepEqual(empty.body.sessions, []); assert.equal(empty.body.perceptual_approval, "human-review-required");
    const result = await item.create(); assert.equal(result.status, 200, JSON.stringify(result.body));
    const session = result.body.session; assert.equal(session.status, "awaiting_human_review"); assert.equal(session.review, null); assert.equal(session.revealed, undefined);
    assert.ok(!JSON.stringify(session).includes(item.root)); assert.ok(!JSON.stringify(session).includes(item.baseline.take_id));
    const audio = await fetch(item.base + session.audio.a); assert.equal(audio.status, 200); assert.equal(audio.headers.get("content-type"), "audio/wav");
    const bytes = Buffer.from(await audio.arrayBuffer()); assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    const repeated = await item.create(); assert.equal(repeated.body.session.session_id, session.session_id); item.unchanged();
  } finally { await item.close(); }
});

test("ratings require two explicit auditions; drama preference alone cannot approve a profile", async () => {
  const item = await fixture();
  try {
    const session = (await item.create()).body.session, route = `${item.prefix}/${session.session_id}/review`;
    assert.equal((await item.call(route, item.review(session.session_id, { auditioned_b: false }))).status, 400);
    const request = item.review(session.session_id), directedSlot = item.stored(session.session_id).baseline_slot === "a" ? "b" : "a";
    request[`ratings_${directedSlot}`].identity = 2; request[`ratings_${directedSlot}`].emotional_fit = 5;
    assert.equal((await item.call(route, request)).status, 400);
    const recorded = await item.call(route, { ...request, approve_profile: false }); assert.equal(recorded.status, 200); assert.equal(recorded.body.session.review.accepted_for_profile, false);
    assert.equal(recorded.body.session.review.source, "explicit-human-review"); item.unchanged();
  } finally { await item.close(); }
});

test("strong explicit human approval is contextual, immutable and idempotent, never global certification", async () => {
  const item = await fixture();
  try {
    const session = (await item.create()).body.session, route = `${item.prefix}/${session.session_id}/review`, request = item.review(session.session_id);
    const result = await item.call(route, request); assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.session.review.accepted_for_profile, true); assert.equal(result.body.session.review.globally_calibrated, false);
    assert.equal(result.body.session.review.acceptance_scope, "these-two-audio-masters-and-this-reference-only"); assert.ok(result.body.session.revealed.baseline_slot);
    assert.equal((await item.call(route, request)).body.session.review.recorded_at, result.body.session.review.recorded_at);
    assert.equal((await item.call(route, { ...request, notes: "Different review" })).status, 409);
    assert.equal((await item.call(item.prefix)).body.sessions[0].review.globally_calibrated, false); item.unchanged();
  } finally { await item.close(); }
});

test("reference, catalog, text, engine and canonical passage mismatches cannot be presented as a controlled comparison", async () => {
  const item = await fixture();
  try {
    const manifest = path.join(item.folder, "voice", "takes", `${item.directed.take_id}.json`), previous = fs.readFileSync(manifest);
    for (const modify of [
      (take: any) => take.voice.reference_sha256 = "f".repeat(64),
      (take: any) => take.provenance.catalog_sha256 = "f".repeat(64),
      (take: any) => { take.request.text = "Changed text."; take.script_sha256 = voiceTextSHA256(take.request.text); },
      (take: any) => { take.request.engine = "cosyvoice"; },
      (take: any) => take.request.paragraphs[0].text += " Extra sentence.",
    ]) { item.updateManifest(item.directed.take_id, modify); const result = await item.create(); assert.ok(result.status >= 400, JSON.stringify(result.body)); fs.writeFileSync(manifest, previous); }
    assert.equal((await item.call(item.prefix)).body.sessions.length, 0); item.unchanged();
  } finally { await item.close(); }
});

test("seed and speed changes remain visible confounds and prevent profile approval", async () => {
  const item = await fixture();
  try {
    item.updateManifest(item.baseline.take_id, take => { take.request.paragraphs[0].seed++; take.request.paragraphs[0].speed = 1.05; });
    const session = (await item.create()).body.session; assert.match(session.confounds.join(" "), /seeds differ/); assert.match(session.confounds.join(" "), /speed differs/);
    assert.equal((await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id))).status, 400);
    assert.equal((await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id, { approve_profile: false }))).status, 200); item.unchanged();
  } finally { await item.close(); }
});

test("stale scripts retain comparison history and block approval without changing prior media", async () => {
  const item = await fixture();
  try {
    const session = (await item.create()).body.session, before = fs.readFileSync(path.join(item.folder, "old.wav")), project = JSON.parse(fs.readFileSync(item.file, "utf8"));
    project.package.script += " A new detail follows."; fs.writeFileSync(item.file, JSON.stringify(project));
    assert.equal((await item.call(item.prefix)).body.sessions[0].stale, true);
    assert.equal((await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id))).status, 409);
    assert.deepEqual(fs.readFileSync(path.join(item.folder, "old.wav")), before);
    assert.equal((await item.call(item.prefix)).body.sessions[0].review, null);
  } finally { await item.close(); }
});

test("changed actual audio hashes and another project cannot retrieve or approve the saved comparison", async () => {
  const item = await fixture();
  try {
    const session = (await item.create()).body.session, stored = item.stored(session.session_id), selected = stored.slots.a.take_id;
    fs.writeFileSync(path.join(item.folder, `voice-take-${selected}.wav`), wav(320));
    const audio = await fetch(item.base + session.audio.a); assert.equal(audio.status, 409);
    assert.equal((await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id))).status, 409);
    const other = await item.call(`/api/projects/${"b".repeat(32)}/voice/calibrations/${session.session_id}/review`, item.review(session.session_id)); assert.equal(other.status, 404); item.unchanged();
  } finally { await item.close(); }
});

test("spoken spelling comparisons preserve original names and become historical when the glossary changes", async () => {
  const item = await fixture({ pronunciation: true });
  try {
    const result = await item.create(); assert.equal(result.status, 200, JSON.stringify(result.body));
    const session = result.body.session, stored = item.stored(session.session_id), project = JSON.parse(fs.readFileSync(item.file, "utf8"));
    assert.equal(stored.context.script_sha256, voiceTextSHA256(project.package.script));
    assert.equal(stored.context.spoken_sha256, voiceTextSHA256("Ah day la eed holds the painted brush."));
    assert.equal(stored.context.pronunciation_signature, preparePronunciation(project.package.script, project.pronunciation.entries).signature);
    assert.equal(session.stale, false); assert.equal(session.review, null);
    const original = structuredClone(project.pronunciation.entries);
    project.pronunciation.entries[0].spoken = "A different pronunciation"; fs.writeFileSync(item.file, JSON.stringify(project));
    assert.equal((await item.call(item.prefix)).body.sessions[0].stale, true);
    assert.equal((await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id))).status, 409);
    const audio = await fetch(item.base + session.audio.a); assert.equal(audio.status, 200, "Historical audio remains available for audition."); await audio.arrayBuffer();
    project.pronunciation.entries = original; fs.writeFileSync(item.file, JSON.stringify(project));
    assert.equal((await item.call(item.prefix)).body.sessions[0].stale, false);
    const reviewed = await item.call(`${item.prefix}/${session.session_id}/review`, item.review(session.session_id));
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    assert.equal(reviewed.body.session.review.globally_calibrated, false);
  } finally { await item.close(); }
});
