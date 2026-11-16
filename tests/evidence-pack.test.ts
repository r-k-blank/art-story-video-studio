import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildEvidencePack, validateEvidenceClaims, stableEvidenceHash, evidenceClaimsChanged } from "../evidence-pack.js";
import { registerStoryApi } from "../story-api.js";
import type { EvidencePack } from "../story-schemas.js";

const fixture = () => ({ id: "a".repeat(32), artist: "Unverified project artist", artwork_title: "Project label", image_filename: "image.png",
  analysis: { result: { visible_subjects: ["A seated figure holding a brush."], composition: "A second figure stands behind the chair.",
    style_observations: ["Dark background and pale clothing."], details_to_verify: ["Is the figure a student?"],
    image_dimensions: { width: 480, height: 720 }, regions: [{ id: "working-hand", label: "Hand and brush", x: .3, y: .4, width: .2, height: .2 }] } },
  research: { reviewed: true, sources: [{ title: "Collection catalogue", url: "https://museum.example/catalogue/one",
    summary: "The catalogue describes a studio portrait with a brush and a palette. It does not establish the identities of the students.", reviewed: true, method: "editor-supplied excerpt" }] },
  package: { status: "editor_approved", script: "Look at the brush before the face. The small detail redirects attention toward the tools.", metadata: { title: "An existing title" } },
  captions: { filename: "captions.srt" }, render: { validated: true }, music_filename: "music.wav", revision: 2,
});
const image = { available: true, sha256: "a".repeat(64) };
function claim(pack: EvidencePack, fields: Record<string, any> = {}) {
  const source = pack.sources[0];
  return { claim_id: "claim-tools", kind: "fact", text: "The catalogue describes the figure with painting tools.", region_ids: ["working-hand"],
    source_refs: [{ source_id: source.source_id, source_version: source.source_version, excerpt: "a brush and a palette" }], editor_verified: false, ...fields };
}
function withClaims(project: any, inputs: any[], pack = buildEvidencePack(project, image)) {
  return { ...project, evidence: { schema_version: 1, claims: validateEvidenceClaims(inputs, pack) } };
}

test("evidence identities are deterministic and reviewed sources never create approved factual claims", () => {
  const project = fixture(), before = structuredClone(project);
  const first = buildEvidencePack(project, image), second = buildEvidencePack(structuredClone(project), image);
  assert.deepEqual(first, second); assert.deepEqual(project, before);
  assert.equal(first.claims.length, 0); assert.equal(first.identity.verified, false);
  assert.ok(first.observations.length >= 2);
  assert.ok(first.observations.every(item => item.kind === "observation" && !item.editor_verified && item.state === "unverified"));
  assert.ok(first.questions_to_verify.includes("Is the figure a student?"));
  assert.equal(stableEvidenceHash({ b: 2, a: 1 }), stableEvidenceHash({ a: 1, b: 2 }));
});
test("a missing artwork article is a warning for the writer until the editor adds a source", () => {
  const wikipediaOnly: any = fixture();
  wikipediaOnly.research = { sources: [{ title: "Pavel Fedotov", url: "https://en.wikipedia.org/wiki/Pavel_Fedotov", summary: "Pavel Fedotov was an amateur Russian painter.", role: "artist" }],
    warnings: ["No Wikipedia article about this specific artwork was found, so its story is not sourced."] };
  assert.match(buildEvidencePack(wikipediaOnly, image).warnings.join(" "), /No Wikipedia article about this specific artwork/);
  wikipediaOnly.research.sources.push({ title: "Museum label", url: "https://museum.example/label", summary: "The bride turns away as the suitor enters.", method: "editor-supplied excerpt" });
  assert.doesNotMatch(buildEvidencePack(wikipediaOnly, image).warnings.join(" "), /No Wikipedia article/, "the editor's own source resolves it");
  assert.equal(buildEvidencePack(fixture(), image).version, buildEvidencePack(fixture(), image).version, "projects without research warnings keep their version");
});
test("a supported fact needs explicit editor review and an exact current source excerpt", () => {
  const project = fixture(), pack = buildEvidencePack(project, image);
  assert.equal(buildEvidencePack(withClaims(project, [claim(pack)]), image).claims[0].state, "unverified");
  const reviewed = buildEvidencePack(withClaims(project, [claim(pack, { editor_verified: true })]), image);
  assert.equal(reviewed.claims[0].state, "supported"); assert.equal(reviewed.counts.supported_facts, 1);
  assert.match(reviewed.claims[0].support_note, /not automatic certification/);
  const wrong = claim(pack, { editor_verified: true, source_refs: [{ ...claim(pack).source_refs[0], excerpt: "This painting was forbidden by the king." }] });
  assert.equal(buildEvidencePack(withClaims(project, [wrong]), image).claims[0].state, "insufficient");
});
test("source edits keep identity, change its version and invalidate dependent editor review", () => {
  const project: any = fixture(), pack = buildEvidencePack(project, image);
  project.evidence = { claims: validateEvidenceClaims([claim(pack, { editor_verified: true })], pack) };
  const before = buildEvidencePack(project, image);
  project.research.sources[0].summary += " A new checked sentence was added.";
  const after = buildEvidencePack(project, image);
  assert.equal(after.sources[0].source_id, before.sources[0].source_id);
  assert.notEqual(after.sources[0].source_version, before.sources[0].source_version);
  assert.notEqual(after.version, before.version); assert.equal(after.claims[0].state, "stale");
  assert.equal(after.claims[0].editor_verified, true, "The recorded review is preserved but no longer valid for the new source");
});
test("image and visual-analysis versions invalidate their observations without guessing identity", () => {
  const project: any = fixture(), pack = buildEvidencePack(project, image);
  project.evidence = { claims: validateEvidenceClaims([claim(pack, { kind: "observation", editor_verified: true, source_refs: [] })], pack) };
  assert.equal(buildEvidencePack(project, image).claims[0].state, "reviewed");
  assert.equal(buildEvidencePack(project, { ...image, sha256: "b".repeat(64) }).claims[0].state, "stale");
  project.analysis.result.regions[0].x = .4;
  assert.equal(buildEvidencePack(project, image).claims[0].state, "stale");
  assert.equal(buildEvidencePack(project, image).identity.verified, false);
});
test("interpretations remain interpretations and disputed evidence is not promoted to a fact", () => {
  const project = fixture(), pack = buildEvidencePack(project, image);
  const interpretation = buildEvidencePack(withClaims(project, [claim(pack, { kind: "interpretation", editor_verified: true, source_refs: [] })]), image);
  assert.equal(interpretation.claims[0].kind, "interpretation"); assert.equal(interpretation.claims[0].state, "reviewed");
  assert.equal(interpretation.counts.supported_facts, 0); assert.match(interpretation.claims[0].support_note, /not an established historical fact/);
  const disputed = buildEvidencePack(withClaims(project, [claim(pack, { editor_verified: true, state: "disputed" })]), image);
  assert.equal(disputed.claims[0].state, "disputed"); assert.equal(disputed.counts.supported_facts, 0);
});
test("duplicate source identities with conflicting extracts are explicit and never supported", () => {
  const project: any = fixture(), initial = buildEvidencePack(project, image);
  project.evidence = { claims: validateEvidenceClaims([claim(initial, { editor_verified: true })], initial) };
  project.research.sources.push({ ...project.research.sources[0], summary: "An incompatible extract is attached to the same record." });
  const pack = buildEvidencePack(project, image);
  assert.equal(pack.sources.length, 1); assert.equal(pack.sources[0].conflicting, true);
  assert.equal(pack.claims[0].state, "disputed"); assert.match(pack.warnings.join(" "), /Conflicting/);
});
test("missing sources or images produce cautious states without inventing historical records", () => {
  const project: any = fixture(), initial = buildEvidencePack(project, image);
  project.evidence = { claims: validateEvidenceClaims([claim(initial, { editor_verified: true })], initial) };
  project.research.sources = [];
  assert.equal(buildEvidencePack(project, image).claims[0].state, "stale");
  assert.match(buildEvidencePack(project, image).warnings.join(" "), /visual reading/);
  const missing = buildEvidencePack({ id: project.id, analysis: project.analysis }, { available: false });
  assert.equal(missing.identity.artist_label, null); assert.equal(missing.identity.verified, false);
  assert.ok(missing.observations.every(item => item.state === "insufficient"));
});
test("invalid types, unknown regions, unsafe sources and oversized requests are rejected or excluded", () => {
  const project = fixture(), pack = buildEvidencePack(project, image);
  for (const bad of [null, {}, [claim(pack, { editor_verified: "true" })], [claim(pack, { kind: "biography" })],
    [claim(pack, { region_ids: ["invented-crown"] })], [claim(pack, { text: "x".repeat(1001) })],
    [claim(pack, { source_refs: [{ ...claim(pack).source_refs[0], excerpt: "x".repeat(1201) }] })],
    [claim(pack, { approved: true })], [claim(pack), claim(pack)], Array.from({ length: 25 }, (_, index) => claim(pack, { claim_id: `c${index}` }))]) {
    assert.throws(() => validateEvidenceClaims(bad, pack), (error: any) => error.status === 400);
  }
  const unsafe: any = fixture(); unsafe.research.sources[0].url = "javascript:alert(1)";
  assert.equal(buildEvidencePack(unsafe, image).sources.length, 0);
});
test("identical claim content does not cause an approval write, while meaningful edits do", () => {
  const project = fixture(), pack = buildEvidencePack(project, image);
  const a = validateEvidenceClaims([claim(pack)], pack);
  assert.equal(evidenceClaimsChanged(a, structuredClone(a)), false);
  assert.equal(evidenceClaimsChanged(a, validateEvidenceClaims([claim(pack, { editor_verified: true })], pack)), true);
});

test("HTTP evidence GET is read-only and PUT preserves script/media while requiring fresh approval", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-evidence-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectFile = path.join(directory, "project.json");
  fs.writeFileSync(projectFile, JSON.stringify(fixture())); fs.writeFileSync(path.join(directory, "image.png"), "synthetic image bytes for hashing only");
  fs.writeFileSync(path.join(directory, "captions.srt"), "previous captions"); fs.writeFileSync(path.join(directory, "final.mp4"), "previous valid video");
  let saves = 0;
  const loadProject = () => JSON.parse(fs.readFileSync(projectFile, "utf8"));
  const app = express(); app.use(express.json());
  registerStoryApi(app, { loadProject, projectDirectory: () => directory, publicProject: value => value,
    saveProject: value => { saves++; value.revision++; fs.writeFileSync(projectFile + ".tmp", JSON.stringify(value)); fs.renameSync(projectFile + ".tmp", projectFile); } });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/projects/${fixture().id}/evidence`;
  const before = fs.readFileSync(projectFile);
  const initial = await (await fetch(url)).json() as EvidencePack;
  assert.deepEqual(fs.readFileSync(projectFile), before); assert.equal(saves, 0);
  const response = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claims: [claim(initial)] }) });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.changed, true); assert.equal(body.project.package.status, "needs_review");
  assert.equal(body.project.package.script, fixture().package.script); assert.equal(body.project.package.metadata.title, fixture().package.metadata.title);
  assert.equal(body.project.music_filename, "music.wav"); assert.equal(body.project.captions, null); assert.equal(body.project.render, null);
  assert.equal(fs.readFileSync(path.join(directory, "captions.srt"), "utf8"), "previous captions");
  assert.equal(fs.readFileSync(path.join(directory, "final.mp4"), "utf8"), "previous valid video");
  const current = loadProject(); current.package.status = "editor_approved"; fs.writeFileSync(projectFile, JSON.stringify(current));
  const unchanged = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claims: [claim(initial)] }) });
  const same: any = await unchanged.json(); assert.equal(same.changed, false); assert.equal(same.project.package.status, "editor_approved"); assert.equal(saves, 1);
  const invalid = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ claims: [claim(initial, { region_ids: ["missing"] })] }) });
  assert.equal(invalid.status, 400); assert.equal(saves, 1);
  const changedSource = loadProject(); changedSource.research.sources[0].summary += " Updated."; fs.writeFileSync(projectFile, JSON.stringify(changedSource));
  const stale: any = await (await fetch(url)).json(); assert.equal(stale.claims[0].state, "stale"); assert.equal(saves, 1);
});

test("easily missed details from the visual analysis become story observations; older analyses keep their exact pack", () => {
  const project: any = { id: "b".repeat(32), image_filename: "image.png",
    analysis: { result: { visible_subjects: ["A man stands in the doorway."], composition: "A crowded room opens toward the left doorway." } } };
  const before = buildEvidencePack(project, { available: true, sha256: "f".repeat(64) });
  project.analysis.result.notable_details = ["A boy at the table has already turned toward the door."];
  const after = buildEvidencePack(project, { available: true, sha256: "f".repeat(64) });
  assert.deepEqual(after.observations.map(row => row.text), ["A man stands in the doorway.", "A boy at the table has already turned toward the door.", "A crowded room opens toward the left doorway."]);
  delete project.analysis.result.notable_details;
  assert.equal(buildEvidencePack(project, { available: true, sha256: "f".repeat(64) }).version, before.version);
});
