import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidencePack, validateEvidenceClaims } from "../evidence-pack.js";
import { briefIssues, briefSchemaFor, narrativeIssues, narrativeSchemaFor, selectStoryHook, usableClaims, verificationIssues } from "../story-director.js";
import { alignNarrativeCamera } from "../narrative-camera.js";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { registerNarrativeApi } from "../story-director.js";
function setup(subject = "A hand holds a brush.") {
  const p: any = { id: "a".repeat(32), requested_seconds: 30, image_filename: "image.png", analysis: { result: { visible_subjects: [subject],
    regions: [{ id: "detail", label: "Visible detail", x: .2, y: .2, width: .2, height: .3, anchor_x: .3, anchor_y: .35, safe_zoom_vertical: 1.7 }] } },
    research: { sources: [{ title: "Catalogue", url: "https://museum.example/item", summary: "A studio scene painted in 1785." }] } };
  const pack = buildEvidencePack(p), claim = pack.observations[0].claim_id;
  const brief = { central_question: "What redirects our attention?", recommended_id: "a", hooks: ["a", "b", "c"].map((id, i) => ({ id,
    text: ["Follow this painted hand.", "Start with the smallest detail.", "Why look here first?"][i], opening_region_id: "detail", promise: "See how the detail guides attention.", claim_ids: [claim], payoff: "The detail redirects the eye.", payoff_claim_ids: [claim], rationale: "A visible opening with a closed promise." })) };
  return { p, pack, claim, brief };
}
test("portraits, still life, landscape and abstract need no invented identities", () => {
  for (const description of ["A hand holds a brush.", "A red apple rests on a table.", "A path crosses a distant field.", "A blue rectangle meets a red circle."]) {
    const { pack, brief } = setup(description); assert.deepEqual(briefIssues(brief, pack), []);
    assert.equal(pack.counts.supported_facts, 0); assert.equal(usableClaims(pack)[0].kind, "observation");
  }
});
test("AI output schemas constrain hooks and narration to supplied evidence and visible regions", () => {
  const { pack, claim } = setup();
  const brief = briefSchemaFor(pack).properties.hooks.items.properties;
  const narrative = narrativeSchemaFor(pack).properties.beats.items.properties;
  assert.deepEqual(brief.id.enum, ["hook-1", "hook-2", "hook-3"]);
  assert.ok(brief.opening_region_id.enum.includes("detail"));
  assert.ok(brief.claim_ids.items.enum.includes(claim));
  assert.ok(narrative.region_id.enum.includes("detail"));
  assert.ok(narrative.claim_ids.items.enum.includes(claim));
});
test("fabricated references, missing payoff or unseen opening are rejected", () => {
  const { brief, pack } = setup();
  for (const patch of [{ claim_ids: ["invented-history"] }, { payoff_claim_ids: [] }, { opening_region_id: "hidden-restoration" }]) {
    const candidate = structuredClone(brief); Object.assign(candidate.hooks[0], patch); assert.ok(briefIssues(candidate, pack).length);
  }
  const badRecommendation = structuredClone(brief); badRecommendation.recommended_id = "missing-hook";
  assert.match(briefIssues(badRecommendation, pack)[0], /recommended_id.*three hook IDs/);
});
test("English hooks reject non-Latin text and incomplete sentences", () => {
  const { brief, pack } = setup(); brief.hooks[1].text += " \u4e5f\u770b";
  assert.ok(briefIssues(brief, pack).some(issue => /English/.test(issue)));
  brief.hooks[1].text = "Follow this painted hand \u0435";
  assert.ok(briefIssues(brief, pack).some(issue => /Latin letters/.test(issue)));
  brief.hooks[1].text = "Follow this painted hand";
  assert.ok(briefIssues(brief, pack).some(issue => /complete sentence/.test(issue)));
  brief.hooks[1].text = "Look at region-detail first.";
  assert.ok(briefIssues(brief, pack).some(issue => /production labels/.test(issue)));
});
test("unreviewed historical claims cannot support the story", () => {
  const { p, pack, brief } = setup(), source = pack.sources[0];
  p.evidence = { claims: validateEvidenceClaims([{ claim_id: "history", kind: "fact", text: "Painted in 1785.", region_ids: [], editor_verified: false,
    source_refs: [{ source_id: source.source_id, source_version: source.source_version, excerpt: "painted in 1785" }] }], pack) };
  brief.hooks[0].payoff_claim_ids = ["history"]; assert.ok(briefIssues(brief, buildEvidencePack(p)).length);
  p.evidence.claims[0].editor_verified = true; assert.deepEqual(briefIssues(brief, buildEvidencePack(p)), []);
});
function narrative() {
  const fixture = setup(), parts = [fixture.brief.hooks[0].text,
    "The brush points across the scene, giving your eye a specific place to begin.",
    "Now follow the direction of the hand and look at the space around it.",
    "That small gesture joins the figure to the tools, so the detail can become a way into the whole composition."];
  const value = { title: "Follow the painted hand", script: parts.join(" "), beats: parts.map((excerpt, i) => ({ excerpt,
    role: ["hook", "reward", "detail", "payoff"][i], region_id: "detail", claim_ids: [fixture.claim] })) };
  return { ...fixture, value };
}
test("a concise script needs an early reward, evidence on every beat and a payoff", () => {
  const { value, pack, brief } = narrative(); assert.deepEqual(narrativeIssues(value, pack, brief.hooks[0], 30), []);
  value.beats[1].role = "context"; assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).length);
});
test("unmapped narration and overlong text must be edited rather than truncated", () => {
  const { value, pack, brief } = narrative(); value.script += " The king banned this portrait.";
  assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(s => /unreferenced/.test(s)));
  value.script = "x".repeat(2001); assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).length);
});
test("English scripts reject stray Han characters and verifier errors explain invalid fields", () => {
  const { value, pack, brief } = narrative(); value.title += " \u4e5f\u770b";
  assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(issue => /English/.test(issue)));
  assert.match(verificationIssues({ wrong: true }, "A valid script.")[0], /issues array/);
  assert.match(verificationIssues({ issues: [{ severity: "review", excerpt: "missing words", reason: "Review" }] }, "A valid script.")[0], /exact/);
  value.script += " region-detail"; assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(issue => /production labels/.test(issue)));
});
test("changing a selected hook invalidates a script tied to another hook but preserves it in history", () => {
  const oldPackage = { script: "Old script.", story: { hook_id: "a" } };
  const project: any = { story: { selected_hook_id: "a" }, package: oldPackage, package_history: [], captions: { stale: true }, render: { stale: true } };
  selectStoryHook(project, "b");
  assert.equal(project.story.selected_hook_id, "b"); assert.equal(project.package, null);
  assert.equal(project.package_history[0].package, oldPackage); assert.equal(project.captions, null); assert.equal(project.render, null);
  project.package = oldPackage; selectStoryHook(project, "a"); assert.equal(project.package, oldPackage, "matching script remains current");
});
test("camera follows exact display-word times and holds payoff to the master end", () => {
  const { value, p } = narrative(), tokens = value.script.split(/\s+/), words = tokens.map((word, i) => ({ word, start: 1 + i * .3, end: 1.2 + i * .3 }));
  const duration = words.at(-1)!.end + .5, shots = alignNarrativeCamera(value.beats, words, p.analysis.result.regions, duration, "vertical");
  assert.equal(shots[0].start_seconds, 0); assert.equal(shots.at(-1)!.end_seconds, duration); assert.equal(shots.at(-1)!.edit_instruction, "hold"); assert.ok(shots.every(s => s.zoom <= 1.7));
  for (let i = 1; i < shots.length; i++) assert.equal(shots[i - 1].end_seconds, shots[i].start_seconds);
  words[4].word = "changed"; assert.throws(() => alignNarrativeCamera(value.beats, words, p.analysis.result.regions, duration, "vertical"), /changed/);
});
test("separate bounded semantic verification preserves an approved script on rejection and commits only a draft on success", async () => {
  const { value, p, brief } = narrative(), directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-story-api-"));
  fs.writeFileSync(path.join(directory, "image.png"), "Synthetic image bytes; no image inference in this fixture");
  p.package = { status: "editor_approved", script: "The previous approved narration.", metadata: { title: "Previous" } };
  let project = p, queue = [brief], calls = 0;
  const app = express(); app.use(express.json());
  registerNarrativeApi(app, { loadProject: () => structuredClone(project), saveProject: next => { project = structuredClone(next); }, publicProject: p => p,
    projectDirectory: () => directory, finalizePackage: (_p, raw) => raw,
    generate: async options => {
      calls++; const next = queue.shift(); assert.ok(next, "Unexpected unbounded AI call"); assert.equal(options.validator(next), true);
      return { text: JSON.stringify(next), provider: "synthetic-fixture", model: "fixture" };
    } });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); const base = `http://127.0.0.1:${(server.address() as any).port}/api/projects/${p.id}/story`;
  const post = async route => fetch(`${base}/${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  try {
    assert.equal((await post("brief")).status, 200); assert.equal(project.package, null); assert.equal(calls, 1);
    assert.equal(project.package_history[0].package.script, "The previous approved narration.", "replacing a brief archives its stale package");
    project.package = { status: "editor_approved", script: "Current approved narration for the selected hook.", metadata: { title: "Current" } };
    const original = structuredClone(project.package);
    queue = [value, { issues: [{ severity: "blocking", excerpt: "The brush points across the scene,", reason: "Synthetic verifier rejection for this fixture." }] }];
    const rejected = await post("script"); const rejectedBody = await rejected.json(); assert.equal(rejected.status, 422, rejectedBody.detail); assert.deepEqual(project.package, original); assert.equal(calls, 3);
    queue = [value, { issues: [] }]; assert.equal((await post("script")).status, 200); assert.equal(calls, 5);
    assert.equal(project.package.status, "draft_needs_editor_approval"); assert.equal(project.package.sources_reviewed, false);
    assert.equal(project.package_history.at(-1).package.script, original.script); assert.equal(project.package.story.verification.editor_approved, false);
    project.analysis.result.visible_subjects.push("A changed visual observation.");
    assert.equal((await post("script")).status, 409); assert.equal(calls, 5, "Stale evidence cannot trigger a paid generation");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(directory, { recursive: true, force: true }); }
});
