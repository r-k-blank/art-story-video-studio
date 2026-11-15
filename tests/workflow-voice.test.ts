import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { workflowVoiceServices } from "../workflow-voice.js";
import { APPROVED_VOICE_PRESETS, JOSEFF_VOICE_ID } from "../voice-director.js";
import { myVoiceRequestPayloadSHA256 } from "../myvoice-provider.js";

// A deterministic stand-in for MyVoice and the media store. No model, GPU or
// network is involved; the stage's own planning and reconciliation code runs.
function fixture(options: { loseFirstSubmitResponse?: boolean; statuses?: string[] } = {}) {
  const sentences = ["Look closely at the hand.", "The studio links the three women.", "Notice the hidden brush.", "The brush reveals her ambition."];
  const project: any = { id: "a".repeat(32), production_purpose: "draft-preview", package: { status: "draft_needs_editor_approval", script: sentences.join(" "),
    story: { narrative_beats: sentences.map((excerpt, index) => ({ excerpt, role: ["hook", "context", "detail", "payoff"][index], region_id: "hand", claim_ids: ["claim-1"] })) } } };
  const profiles = Object.entries(APPROVED_VOICE_PRESETS).map(([id, engine]) => ({ id, engine, label: id, description: id }));
  const status = { provider: "myvoice", connected: true, ready: true, voice: { id: JOSEFF_VOICE_ID, name: "Joseff fixture", duration_seconds: 36.9, reference_sha256: "a".repeat(64) },
    identity: { contract_version: 1, instance_id: randomUUID(), data_root_id: "b".repeat(64), pid: 1, port: 1 }, profiles, catalog_sha256: "c".repeat(64), capabilities: {}, engines: [], limits: {} };
  const calls = { status: 0, preflight: 0, plan: 0, submit: 0, job: 0, audio: 0, cancel: 0, prepare: 0, stage: 0, checkpoints: 0 };
  const submitted: any[] = [], pending = [...(options.statuses ?? ["running", "completed"])], jobId = randomUUID();
  let lose = options.loseFirstSubmitResponse === true, current = "queued";
  const job = (payload: any, state: string) => ({ id: jobId, status: state, text: payload.text, voice_id: payload.voice_id, engine: payload.engine,
    external_request_id: payload.external_request_id, request_payload_sha256: myVoiceRequestPayloadSHA256(JSON.stringify(payload)) });
  const provider: any = {
    status: async () => { calls.status++; return status; },
    gpuPreflight: async () => { calls.preflight++; return { ready: true }; },
    releaseRuntime: async () => ({ released: true }),
    plan: async ({ engine }: any) => { calls.plan++; return { version: 2, mode: "manual", source: "manual", engine, note: "Native canonical fixture",
      paragraphs: sentences.map((sentence, index) => ({ id: `p${index + 1}`, text: sentence, voice_id: JOSEFF_VOICE_ID, engine, preset: "index_calm", seed: 700 + index, speed: 1, reason: "Native" })) }; },
    submit: async (payload: any) => {
      calls.submit++; submitted.push(structuredClone(payload));
      if (lose) { lose = false; throw Error("The response was lost after MyVoice accepted the job."); }
      return job(payload, current);
    },
    job: async () => { calls.job++; if (current !== "cancelled") current = pending.shift() ?? current; return job(submitted[0], current); },
    audio: async () => { calls.audio++; return Buffer.from("fixture audio"); },
    cancel: async () => { calls.cancel++; current = "cancelled"; return job(submitted[0], current); },
  };
  const media: any = { prepare: async () => { calls.prepare++; return { take_id: randomUUID() }; }, stageForPreview: async () => { calls.stage++; return {}; } };
  const services = workflowVoiceServices({ configuration: () => ({ root: "D:/MyVoice", voiceId: JOSEFF_VOICE_ID }), loadProject: () => structuredClone(project),
    saveProject: () => {}, projectDirectory: () => "unused", providerFactory: () => provider, mediaFactory: () => media,
    // Yield to the event loop like the real 1.5 s poll, so a concurrent cancel can run.
    waitForPoll: () => new Promise<void>(resolve => setImmediate(resolve)),
    inspectInstallation: (async () => ({ identity: { source_sha256: { config: "d".repeat(64), performance: "e".repeat(64), runtime: "f".repeat(64) } } })) as any });
  const record: any = { mode: "auto-draft" };
  const run = (value = project) => services.run({ record, project: structuredClone(value), signal: new AbortController().signal, checkpoint: () => { calls.checkpoints++; } });
  return { project, record, calls, submitted, services, run, jobId };
}

test("an unattended production run keeps the saved voice's native calm delivery", async () => {
  const f = fixture(); await f.run();
  assert.equal(f.calls.submit, 1); assert.equal(f.record.voice_operation.direction.intensity, "calm");
  assert.equal(f.record.voice_operation.direction.profile_id, "joseff_documentary_v1");
  // "Look closely" and "Notice the hidden" open hook/detail beats: any other intensity would add tension here.
  assert.deepEqual(f.submitted[0].paragraphs.map((row: any) => [row.preset, row.speed]), Array(4).fill(["index_calm", 1]));
  assert.equal(f.submitted[0].text, f.project.package.script); assert.equal(f.submitted[0].voice_id, JOSEFF_VOICE_ID); assert.equal(f.submitted[0].speed, 1);
  assert.equal(f.record.voice_operation.status, "completed"); assert.equal(f.calls.prepare, 1); assert.equal(f.calls.stage, 1);
  assert.ok(f.calls.checkpoints >= 3, "the frozen intent, the accepted job and the take are each saved");
});

test("a lost submit response is retried with the identical frozen request and never replanned", async () => {
  const f = fixture({ loseFirstSubmitResponse: true });
  await assert.rejects(f.run(), /response was lost/);
  assert.equal(f.record.voice_operation.status, "submission_unknown"); assert.equal(f.record.voice_operation.job, undefined);
  await f.run();
  assert.equal(f.calls.plan, 1, "the saved intent is reused"); assert.equal(f.calls.submit, 2);
  assert.deepEqual(f.submitted[1], f.submitted[0], "the same external request ID, text and seed let MyVoice return the same job");
  assert.equal(f.record.voice_operation.job.id, f.jobId); assert.equal(f.calls.prepare, 1);
  // Resuming a finished stage stages the saved take again without any new synthesis.
  await f.run(); assert.equal(f.calls.submit, 2); assert.equal(f.calls.prepare, 1); assert.equal(f.calls.stage, 2);
});

test("a script edited after the request was frozen cannot reuse it", async () => {
  const f = fixture({ loseFirstSubmitResponse: true });
  await assert.rejects(f.run(), /response was lost/);
  const edited = structuredClone(f.project); edited.package.script += " One more sentence.";
  await assert.rejects(f.run(edited), /frozen request changed/); assert.equal(f.calls.submit, 1);
});

test("a failed native job stops the stage without preparing audio", async () => {
  const f = fixture({ statuses: ["running", "failed"] });
  await assert.rejects(f.run(), /native voice job is failed/);
  assert.equal(f.calls.audio, 0); assert.equal(f.calls.prepare, 0); assert.equal(f.calls.stage, 0);
});

test("cancellation is confirmed by the native job and never claimed for an uncertain submission", async () => {
  const f = fixture({ statuses: Array(10000).fill("running") }), running = f.run();
  running.catch(() => {});
  for (let attempt = 0; attempt < 5000 && f.record.voice_operation?.job?.status !== "running"; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.record.voice_operation?.job?.status, "running");
  const result: any = await f.services.cancel(f.record);
  assert.equal(f.calls.cancel, 1); assert.equal(result.job.status, "cancelled"); assert.equal(result.job.id, f.jobId);
  await assert.rejects(running, /native voice job is cancelled/); assert.equal(f.calls.prepare, 0);
  const uncertain = fixture({ loseFirstSubmitResponse: true });
  await assert.rejects(uncertain.run(), /response was lost/);
  await assert.rejects(Promise.resolve().then(() => uncertain.services.cancel(uncertain.record)), /uncertain/); assert.equal(uncertain.calls.cancel, 0);
});

test("continuing an approved project keeps its current voice without contacting MyVoice", async () => {
  const f = fixture(); f.record.mode = "approved-continuation";
  await f.run({ ...f.project, audio_filename: "audio-upload.wav" });
  assert.deepEqual([f.calls.status, f.calls.plan, f.calls.submit], [0, 0, 0]); assert.equal(f.record.voice_operation, undefined);
});
