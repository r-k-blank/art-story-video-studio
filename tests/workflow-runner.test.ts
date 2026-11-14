import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { WorkflowRunner } from "../workflow-runner.js";
import { isDraftPreview, productionContext } from "../production-context.js";
const until = async (check: () => boolean) => { const end = Date.now() + 5000; while (!check()) { if (Date.now() > end) throw Error("Workflow did not settle."); await new Promise(r => setTimeout(r, 10)); } };
function fixture(steps: any[], overrides: any = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-workflow-")), original = path.join(root, "project"); fs.mkdirSync(original);
  const p: any = { id: "a".repeat(32), artist: "Synthetic fixture", revision: 2, image_rights_confirmed: true, image_filename: "image.png",
    package: { status: "editor_approved", script: "The approved text.", visual_beats: [] }, captions: { preserved: true }, render: { validated: true } };
  fs.writeFileSync(path.join(original, "image.png"), "synthetic test image bytes");
  const accepted = new Map<string, any>();
  const dependencies = { directory: path.join(root, "runs"), loadProject: id => { if (accepted.has(id)) return structuredClone(accepted.get(id)); assert.equal(id, p.id); return structuredClone(p); },
    projectDirectory: () => original, steps, accept: async (record, snapshot) => { const result = { ...snapshot, id: record.acceptance.project_id }; accepted.set(result.id, result); return result; }, ...overrides };
  const runner = new WorkflowRunner(dependencies);
  return { root, original, p, runner, dependencies, accepted, close: () => { runner.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
test("AutoDraft uses an isolated unapproved snapshot and reaches one consolidated review", async () => {
  let calls = 0;
  const f = fixture([{ id: "script", effect: "cloud", run: async ({ project, directory }) => {
    calls++; assert.equal(project.package, null); assert.ok(isDraftPreview(project)); assert.ok(productionContext());
    project.package = { script: "A complete proposed script.", status: "draft_needs_editor_approval" }; fs.writeFileSync(path.join(directory, "project.json"), JSON.stringify(project));
  } }]);
  try {
    const before = structuredClone(f.p), run = f.runner.enqueue(f.p.id, "auto-draft"); await until(() => f.runner.get(run.id).state === "waiting_for_review");
    const saved = f.runner.get(run.id); assert.equal(calls, 1); assert.equal(saved.steps[0].state, "completed"); assert.equal(saved.usage.cloud_reported, null);
    assert.deepEqual(f.p, before); assert.equal(isDraftPreview(f.runner.snapshot(run.id).project), false, "File flags cannot grant preview privileges outside internal context");
    assert.equal(f.runner.snapshot(run.id).project.package.status, "draft_needs_editor_approval");
  } finally { f.close(); }
});
test("failed local output resumes from checkpoints without repeating a paid stage or TTS intent", async () => {
  let story = 0, voice = 0, render = 0; const intent = randomUUID();
  const f = fixture([{ id: "script", effect: "cloud", run: async () => { story++; } },
    { id: "voice", effect: "idempotent-tts", run: async ({ record, checkpoint }) => { voice++; record.saved_intent = intent; checkpoint(); } },
    { id: "preview", effect: "local", run: async () => { if (++render === 1) throw Error("Encoder fixture failure"); } }]);
  try {
    const run = f.runner.enqueue(f.p.id, "auto-draft"); await until(() => f.runner.get(run.id).state === "failed");
    f.runner.resume(run.id); await until(() => f.runner.get(run.id).state === "waiting_for_review");
    assert.equal(story, 1); assert.equal(voice, 1); assert.equal(render, 2); assert.equal(f.runner.get(run.id).saved_intent, intent);
  } finally { f.close(); }
});
test("uncertain cloud requests require explicit retry and never silently generate a second request", async () => {
  let calls = 0; const f = fixture([{ id: "script", effect: "cloud", run: async () => { calls++; throw Error("Connection lost after submission"); } }]);
  try {
    const run = f.runner.enqueue(f.p.id, "auto-draft"); await until(() => f.runner.get(run.id).state === "failed");
    assert.equal(calls, 1); assert.equal(f.runner.get(run.id).steps[0].state, "uncertain"); assert.throws(() => f.runner.resume(run.id), /incurred cloud usage/);
  } finally { f.close(); }
});
test("the common queue serializes projects and refuses deletion of active previews", async () => {
  let release!: () => void, concurrent = 0, peak = 0; const gate = new Promise<void>(r => { release = r; });
  const f = fixture([{ id: "preview", effect: "local", run: async () => { peak = Math.max(peak, ++concurrent); await gate; concurrent--; } }]);
  try {
    const first = f.runner.enqueue(f.p.id, "auto-draft"), second = f.runner.enqueue(f.p.id, "auto-draft");
    await until(() => f.runner.get(first.id).state === "running"); assert.equal(f.runner.get(second.id).state, "queued");
    assert.deepEqual(f.runner.archiveCandidates().map(run => run.id), [], "Active and queued runs are never cleanup candidates");
    assert.throws(() => f.runner.prune([first.id]), /active runs/); release();
    await until(() => f.runner.get(second.id).state === "waiting_for_review"); assert.equal(peak, 1);
    assert.ok(f.runner.archiveCandidates().find(run => run.id === first.id)?.bytes > 0, "Archive candidates show measurable storage use");
    assert.deepEqual(f.runner.prune([first.id]), { removed: 1 }); assert.ok(fs.existsSync(path.join(f.original, "image.png")));
  } finally { f.close(); }
});
test("a lost start response reuses the same snapshot even after the source was edited", async () => {
  let calls = 0; const f = fixture([{ id: "script", effect: "cloud", run: async () => { calls++; } }]);
  try {
    const requestId = randomUUID(), initial = f.runner.enqueue(f.p.id, "auto-draft", requestId);
    await until(() => f.runner.get(initial.id).state === "waiting_for_review"); f.p.package.script = "A later source edit.";
    const repeated = f.runner.enqueue(f.p.id, "auto-draft", requestId); assert.equal(repeated.id, initial.id); assert.equal(repeated.snapshot_id, initial.snapshot_id); assert.equal(calls, 1);
    assert.throws(() => f.runner.enqueue(f.p.id, "guided", requestId), /different run/);
    f.runner.prune([initial.id]); assert.throws(() => f.runner.enqueue(f.p.id, "auto-draft", requestId), error => error.status === 410);
  } finally { f.close(); }
});
test("batch retries keep their project ordering and reuse run identities", async () => {
  const f = fixture([]); try {
    const batchId = randomUUID(), first = f.runner.enqueueBatch([f.p.id], "guided", batchId);
    const second = f.runner.enqueueBatch([f.p.id], "guided", batchId); assert.equal(second[0].run.id, first[0].run.id); assert.equal(f.runner.all().length, 1);
    assert.throws(() => f.runner.enqueueBatch([f.p.id], "auto-draft", batchId), /different project list/);
    await until(() => f.runner.get(first[0].run.id).state === "waiting_for_review");
  } finally { f.close(); }
});
test("acceptance reserves a durable destination and concurrent or lost responses cannot publish duplicate projects", async () => {
  let calls = 0, first = true; const f = fixture([]);
  f.dependencies.accept = async (record, snapshot) => {
    calls++; const id = record.acceptance.project_id;
    const existing = f.accepted.get(id); if (existing) return existing;
    const result = { ...snapshot, id }; f.accepted.set(id, result);
    if (first) { first = false; throw Error("Lost response after publishing the new project"); }
    return result;
  };
  try {
    const run = f.runner.enqueue(f.p.id, "guided"); await until(() => f.runner.get(run.id).state === "waiting_for_review");
    const review = { script_reviewed: true, sources_reviewed: true, audio_auditioned: false };
    await assert.rejects(f.runner.accept(run.id, review), /Lost response/); const intent = f.runner.get(run.id).acceptance;
    assert.equal(intent.state, "pending"); assert.throws(() => f.runner.prune([run.id]), /pending acceptance/);
    const [left, right] = await Promise.all([f.runner.accept(run.id, review), f.runner.accept(run.id, review)]);
    assert.equal(left.id, intent.project_id); assert.equal(right.id, left.id); assert.equal(f.accepted.size, 1); assert.equal(calls, 2);
    assert.equal(f.runner.get(run.id).state, "completed"); assert.equal((await f.runner.accept(run.id, review)).id, left.id); assert.equal(calls, 2);
    assert.equal(f.runner.archiveCandidates().find(candidate => candidate.id === run.id)?.accepted_project_id, left.id);
    assert.deepEqual(f.runner.prune([run.id]), { removed: 1 }); assert.equal(f.dependencies.loadProject(left.id).id, left.id);
  } finally { f.close(); }
});
test("restart preserves uncertain cloud intent and requires an explicit new retry epoch", async () => {
  const contexts: any[] = []; const f = fixture([{ id: "script", effect: "cloud", run: async () => { contexts.push({ ...productionContext()!.step }); } }]);
  let restarted: WorkflowRunner;
  try {
    const run = f.runner.enqueue(f.p.id, "guided"); await until(() => f.runner.get(run.id).state === "waiting_for_review"); f.runner.close();
    const saved = f.runner.get(run.id), originalIntent = saved.steps[0].intent_id; saved.state = "running"; saved.steps[0].state = "running";
    fs.writeFileSync(path.join(f.dependencies.directory, run.id, "run.json"), JSON.stringify(saved));
    restarted = new WorkflowRunner(f.dependencies); assert.equal(restarted.get(run.id).state, "failed"); assert.equal(contexts.length, 1);
    assert.throws(() => restarted.resume(run.id), /cloud usage/); restarted.resume(run.id, true);
    await until(() => restarted.get(run.id).state === "waiting_for_review");
    assert.equal(contexts.length, 2); assert.equal(contexts[1].intent_id, originalIntent); assert.equal(contexts[1].ai_call_index, 0); assert.equal(contexts[1].retry_epoch, 1);
  } finally { restarted?.close(); f.close(); }
});
test("restart reconciles an interrupted local step without replaying completed cloud or TTS steps", async () => {
  const counts = { script: 0, voice: 0, preview: 0 }, f = fixture(Object.keys(counts).map(id => ({ id, effect: id === "script" ? "cloud" : id === "voice" ? "idempotent-tts" : "local", run: async () => { counts[id]++; } })));
  let restarted: WorkflowRunner;
  try {
    const run = f.runner.enqueue(f.p.id, "auto-draft"); await until(() => f.runner.get(run.id).state === "waiting_for_review"); f.runner.close();
    const saved = f.runner.get(run.id); saved.state = "running"; saved.steps[2].state = "running"; fs.writeFileSync(path.join(f.dependencies.directory, run.id, "run.json"), JSON.stringify(saved));
    restarted = new WorkflowRunner(f.dependencies); await until(() => restarted.get(run.id).state === "waiting_for_review");
    assert.deepEqual(counts, { script: 1, voice: 1, preview: 2 });
  } finally { restarted?.close(); f.close(); }
});
test("corrupt checkpoints and linked snapshot directories fail closed without deleting original media", async () => {
  const f = fixture([]); let restarted: WorkflowRunner;
  try {
    const run = f.runner.enqueue(f.p.id, "guided"); await until(() => f.runner.get(run.id).state === "waiting_for_review"); f.runner.close();
    const saved = f.runner.get(run.id); saved.state = "invented-state"; fs.writeFileSync(path.join(f.dependencies.directory, run.id, "run.json"), JSON.stringify(saved));
    restarted = new WorkflowRunner(f.dependencies); assert.ok(restarted.error); assert.throws(() => restarted.enqueue(f.p.id, "guided"), /saved production queue/);
    saved.state = "waiting_for_review"; fs.writeFileSync(path.join(f.dependencies.directory, run.id, "run.json"), JSON.stringify(saved));
    const folder = path.join(f.dependencies.directory, run.id, "snapshot"); fs.rmSync(folder, { recursive: true }); fs.symlinkSync(f.original, folder, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => f.runner.snapshot(run.id), /unsafe/); assert.equal(fs.readFileSync(path.join(f.original, "image.png"), "utf8"), "synthetic test image bytes");
  } finally { restarted?.close(); f.close(); }
});
test("storage budget, rights, batch bounds and real approval guard work before queueing", () => {
  const f = fixture([]); try {
    f.p.image_rights_confirmed = false; assert.throws(() => f.runner.enqueue(f.p.id, "auto-draft"), /image rights/); f.p.image_rights_confirmed = true;
    f.p.package.status = "draft_needs_editor_approval"; assert.throws(() => f.runner.enqueue(f.p.id, "approved-continuation"), /Approve/);
    assert.throws(() => f.runner.enqueueBatch(Array(11).fill(f.p.id), "auto-draft"), /one to ten/);
    f.runner.storageLimitBytes = 1; assert.throws(() => f.runner.enqueue(f.p.id, "auto-draft"), /storage budget/);
  } finally { f.close(); }
});
