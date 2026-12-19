import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { CHANNEL_FORMATS, challengeCamera, namesTarget, formatAvailability, formatBlock, formatIssues, nextRotatedFormat, registerChannelFormatApi, resolveFormat, verifiedDetails } from "../channel-formats.js";
import { episodeBlock, episodeIssues, evidenceContent, registerSeriesApi, seriesIssues } from "../story-series.js";
import { buildEvidencePack } from "../evidence-pack.js";
import { imageContext } from "../story-api.js";
import { briefPrompt } from "../story-director.js";
import { recentEpisodesBlock } from "../content-prompts.js";

const format = (id: string) => CHANNEL_FORMATS.find(item => item.id === id)!;
function pack(options: { facts?: boolean; detail?: boolean; regions?: number } = {}): any {
  const regions = [
    { region_id: "region-1", label: "woman at the window", box: { x: .1, y: .1, width: .3, height: .5 } },
    { region_id: "region-2", label: "letter in her hand", box: options.detail === false ? { x: .4, y: .4, width: .4, height: .4 } : { x: .4, y: .5, width: .1, height: .08 } },
    { region_id: "region-3", label: "map on the wall", box: { x: .6, y: .05, width: .3, height: .25 } },
  ].slice(0, options.regions ?? 3);
  const claim = (claim_id: string, kind: string, region_ids: string[], state = "supported") => ({ claim_id, kind, text: `${claim_id} text`, region_ids, state, source_refs: [] });
  return { version: "v1", regions, sources: [], claims: options.facts === false ? [] : [claim("fact-1", "fact", ["region-3"]), claim("fact-2", "fact", [])],
    observations: [claim("obs-1", "observation", ["region-1"], "observed"), claim("obs-2", "observation", ["region-2"], "observed"), claim("obs-3", "observation", ["region-3"], "observed")] };
}
const brief = (family: string, region = "region-1", families = [family, "contrast", "relationship"]) => ({ central_question: "Who is she writing to?", recommended_id: "hook-1",
  hooks: families.map((value, index) => ({ id: `hook-${index + 1}`, family: value, opening_region_id: index ? "region-1" : region, text: "Find the letter in her hand." })) });

test("a format is available only when the evidence supports it", () => {
  assert.equal(formatAvailability(format("story_behind"), pack()).available, true);
  assert.match(formatAvailability(format("story_behind"), pack({ facts: false })).reason!, /No supported historical fact/);
  assert.equal(formatAvailability(format("moment_before"), pack({ regions: 1 })).available, false);
  assert.deepEqual(verifiedDetails(pack()), ["region-2"], "a small region named by an observation");
  const spot = formatAvailability(format("spot_it"), pack());
  assert.deepEqual([spot.fallback, spot.families[0], spot.detail_regions], [false, "viewer_challenge", ["region-2"]]);
  const fallback = formatAvailability(format("spot_it"), pack({ detail: false }));
  assert.equal(fallback.fallback, true, "without a verified detail Spot it falls back");
  assert.equal(fallback.families[0], "detail_reveal");
  assert.ok(!fallback.families.includes("viewer_challenge"));
});

test("the brief follows the format: recommended family, a verified detail for Spot it, and a prompt block", () => {
  assert.deepEqual(formatIssues(brief("detail_reveal"), format("look_closer"), pack()), []);
  assert.match(formatIssues(brief("contrast", "region-1", ["contrast", "detail_reveal", "relationship"]), format("look_closer"), pack())[0], /detail_reveal hook/);
  assert.match(formatIssues(brief("viewer_challenge", "region-1"), format("spot_it"), pack())[0], /observation confirms/);
  assert.deepEqual(formatIssues(brief("viewer_challenge", "region-2"), format("spot_it"), pack()), []);
  const vague = { ...brief("viewer_challenge", "region-2"), hooks: [{ id: "hook-1", family: "viewer_challenge", opening_region_id: "region-2", text: "Something is hidden here. Can you find it?" }] };
  assert.match(formatIssues(vague, format("spot_it"), pack()).join(" "), /tell the viewer what to look for.*letter in her hand/);
  assert.equal(namesTarget("A man is banging his head against a brick wall. Find him.", { label: "Man banging his head against a brick wall" }), true);
  assert.equal(namesTarget("Find the man in this crowd.", { label: "Man banging his head against a brick wall" }), false, "a person word alone is too vague");
  assert.equal(namesTarget("Mary and Joseph are somewhere in this crowd. Can you find them?", { label: "Mary on the donkey" }), true);
  const fallbackIssues = formatIssues(brief("detail_reveal", "region-1", ["detail_reveal", "viewer_challenge", "contrast"]), format("spot_it"), pack({ detail: false }));
  assert.ok(fallbackIssues.some(issue => /no hook may challenge/.test(issue)));
  const block = formatBlock(format("spot_it"), formatAvailability(format("spot_it"), pack()));
  assert.match(block, /CHANNEL FORMAT: "Spot it"/); assert.match(block, /region-2/); assert.match(block, /never overrides the evidence rules/);
  assert.match(formatBlock(format("spot_it"), formatAvailability(format("spot_it"), pack({ detail: false }))), /do not challenge the viewer/);
  assert.equal(formatBlock(format("story_behind"), formatAvailability(format("story_behind"), pack({ facts: false }))), "");
  const prompt = briefPrompt(pack(), {}, [], block);
  assert.ok(prompt.indexOf("CHANNEL FORMAT") < prompt.indexOf("EVIDENCE DATA:"), "constraints come before the evidence data");
});

test("rotation picks the available format used least recently; recent formats appear in the episode list", () => {
  assert.equal(nextRotatedFormat(pack(), [])!.id, "look_closer");
  assert.equal(nextRotatedFormat(pack(), ["look_closer", "moment_before", "story_behind"])!.id, "spot_it");
  assert.equal(nextRotatedFormat(pack(), ["spot_it", "look_closer", "moment_before", "story_behind"])!.id, "story_behind");
  assert.equal(nextRotatedFormat(pack({ facts: false }), ["look_closer", "moment_before", "spot_it"])!.id, "spot_it", "an unavailable format is skipped");
  assert.equal(resolveFormat({ story_format: { mode: "fixed", format_id: "spot_it" } })!.name, "Spot it");
  assert.equal(resolveFormat({ story_format: { mode: "off", format_id: "spot_it" } }), null);
  assert.match(recentEpisodesBlock([{ title: "A letter", opening: "She hides it.", format: "Look closer" }]), /format: Look closer/);
  assert.doesNotMatch(recentEpisodesBlock([{ title: "A letter", opening: "She hides it." }]), /format/, "older episodes keep the same block");
});

async function serve(register: (app: express.Express) => void) {
  const app = express(); app.use(express.json()); register(app);
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url: string, method = "GET", body?: any) => { const response = await fetch(base + url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() }; };
  return { call, close: () => new Promise(resolve => server.close(resolve)) };
}

test("choosing a format records it, can apply its presentation, and refuses one the evidence cannot support", async () => {
  const projects = new Map<string, any>([["p", { id: "p", presentation: {} }], ["q", { id: "q", presentation: {} }]]);
  const evidence: Record<string, any> = { p: pack(), q: pack({ facts: false }) };
  const http = await serve(app => registerChannelFormatApi(app, { loadProject: id => structuredClone(projects.get(id)), saveProject: p => projects.set(p.id, p),
    publicProject: p => p, evidencePack: async p => evidence[p.id], recentFormats: () => ["look_closer"] }));
  try {
    const list = await http.call("/api/projects/p/story/formats");
    assert.equal(list.body.formats.length, 4);
    const chosen = await http.call("/api/projects/p/story/format", "PUT", { mode: "fixed", format_id: "spot_it", apply_presentation: true });
    assert.equal(chosen.status, 200);
    assert.equal(projects.get("p").story_format.format_id, "spot_it");
    assert.equal(projects.get("p").presentation.visual.indicators, "auto");
    assert.equal(projects.get("p").presentation.ending.mode, "loop");
    assert.equal(projects.get("p").presentation.preferences.caption_style, "kinetic");
    const rotated = await http.call("/api/projects/p/story/format", "PUT", { mode: "rotate" });
    assert.equal(rotated.body.format.id, "moment_before", "rotation skips the format used most recently");
    const refused = await http.call("/api/projects/q/story/format", "PUT", { mode: "fixed", format_id: "story_behind" });
    assert.equal(refused.status, 409); assert.match(refused.body.detail, /not available/);
    assert.equal((await http.call("/api/projects/p/story/format", "PUT", { mode: "fixed", format_id: "viral" })).status, 400);
  } finally { await http.close(); }
});

const episode = (index: number, overrides: any = {}) => ({ working_title: `Episode ${index}`, central_question: [
  "Who is she writing to while the map hangs behind her?", "Why is the letter held so close to the light?", "What does the map tell us about the absent traveller?"][index - 1],
  hook_family: ["relationship", "detail_reveal", "historical_context"][index - 1], opening_region_id: `region-${index}`,
  claim_ids: [["obs-1", "fact-2"], ["obs-2", "obs-1"], ["fact-1", "obs-3"]][index - 1], seconds: 30, rationale: "Distinct.", ...overrides });

test("a series plan needs distinct questions, regions, families and little shared evidence", () => {
  const plan = { episodes: [episode(1), episode(2), episode(3)] };
  assert.deepEqual(seriesIssues(plan, pack(), 3), []);
  assert.match(seriesIssues(plan, pack(), 2)[0], /exactly 2/);
  assert.ok(seriesIssues({ episodes: [episode(1), episode(2, { opening_region_id: "region-1" })] }, pack()).some(issue => /same region/.test(issue)));
  assert.ok(seriesIssues({ episodes: [episode(1), episode(2, { hook_family: "relationship" })] }, pack()).some(issue => /same hook family/.test(issue)));
  assert.ok(seriesIssues({ episodes: [episode(1), episode(2, { central_question: "Who is she writing to while the map hangs?" })] }, pack()).some(issue => /same question/.test(issue)));
  assert.ok(seriesIssues({ episodes: [episode(1, { claim_ids: ["obs-1", "obs-2"] }), episode(2, { claim_ids: ["obs-2", "obs-1"] })] }, pack()).some(issue => /share too many claims/.test(issue)));
  assert.ok(seriesIssues({ episodes: [episode(1), episode(3, { claim_ids: ["obs-3", "obs-1"] })] }, pack()).some(issue => /needs a supported fact/.test(issue)));
  assert.ok(seriesIssues({ episodes: [episode(1, { seconds: 60 }), episode(2)] }, pack()).some(issue => /25–45 seconds/.test(issue)));
  assert.match(seriesIssues({ episodes: [episode(1)] }, pack())[0], /2–4 episodes/);
});

test("an episode's brief keeps its planned question, family and first frame", () => {
  const planned = episode(2);
  assert.match(episodeBlock(planned), /SERIES EPISODE/);
  assert.deepEqual(episodeIssues({ central_question: "Why is the letter held so close to the light here?", recommended_id: "hook-1",
    hooks: [{ id: "hook-1", family: "detail_reveal", opening_region_id: "region-2" }] }, planned, pack()), []);
  const wrong = episodeIssues({ central_question: "Who painted the ceiling?", recommended_id: "hook-1", hooks: [{ id: "hook-1", family: "contrast", opening_region_id: "region-1" }] }, planned, pack());
  assert.equal(wrong.length, 3);
  assert.match(episodeIssues({}, { ...planned, claim_ids: ["obs-9", "obs-1"] }, pack())[0], /evidence changed/);
});

test("planned episodes become linked child projects with the same evidence, and can enter the shared queue", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "series-")), projectsDir = path.join(root, "projects");
  const parentId = "c".repeat(32), parentDir = path.join(projectsDir, parentId);
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(path.join(parentDir, "image.png"), Buffer.from("synthetic painting bytes"));
  const analysis = { image_dimensions: { width: 1200, height: 900 }, regions: [
    { id: "region-1", label: "woman at the window", x: .1, y: .1, width: .3, height: .5 }, { id: "region-2", label: "letter in her hand", x: .4, y: .5, width: .1, height: .08 },
    { id: "region-3", label: "map on the wall", x: .6, y: .05, width: .3, height: .25 }],
    visible_subjects: ["A woman reads a letter by a window.", "A large map hangs on the back wall."], notable_details: ["The letter catches the light.", "Her chair stands empty beside the map."] };
  const parent = { id: parentId, artist: "Synthetic", artwork_title: "Woman with a letter", format: "vertical", image_filename: "image.png", image_rights_confirmed: true,
    analysis: { result: analysis }, research: { sources: [] }, evidence: { claims: [] }, manual_notes: "Calm tone.", presentation: { visual: { indicators: "auto" }, assets: [{ id: "x" }], review: { voice_sha256: "y" } }, music_filename: "music.mp3" };
  fs.writeFileSync(path.join(parentDir, "project.json"), JSON.stringify(parent));
  const load = (id: string) => JSON.parse(fs.readFileSync(path.join(projectsDir, id, "project.json"), "utf8"));
  const save = (p: any) => fs.writeFileSync(path.join(projectsDir, p.id, "project.json"), JSON.stringify(p));
  const evidencePack = async (p: any) => buildEvidencePack(p, await imageContext(p, path.join(projectsDir, p.id)));
  const realPack = await evidencePack(parent);
  const ids = [...realPack.claims, ...realPack.observations].map((claim: any) => claim.claim_id);
  assert.ok(ids.length >= 3, "the analysis provides observations");
  const plan = { episodes: [
    { working_title: "The letter", central_question: "Why does the letter catch the light?", hook_family: "detail_reveal", opening_region_id: "region-2", claim_ids: [ids[2], ids[0]], seconds: 30, rationale: "Detail." },
    { working_title: "The map", central_question: "What does the map on the wall add to her waiting?", hook_family: "contrast", opening_region_id: "region-3", claim_ids: [ids[1], ids[0]], seconds: 35, rationale: "Context." }] };
  const queued: any[] = [];
  let prompt = "";
  const http = await serve(app => registerSeriesApi(app, { loadProject: load, saveProject: save, publicProject: p => p, projectDirectory: id => path.join(projectsDir, id),
    projectsDirectory: projectsDir, evidencePack, now: () => "2026-11-27T00:00:00.000Z",
    generate: async (options: any) => { prompt = options.prompt; assert.equal(options.imageBase64, undefined, "the image is not sent again"); assert.ok(options.validator(plan), JSON.stringify(options.validationIssues(plan))); return { text: JSON.stringify(plan), provider: "test", model: "fixture" }; },
    enqueueBatch: (children, mode, batchId, options) => { queued.push({ children, mode, batchId, options }); return children.map(id => ({ project_id: id })); } }));
  try {
    const planned = await http.call(`/api/projects/${parentId}/series/plan`, "POST", { count: 2 });
    assert.equal(planned.status, 200, JSON.stringify(planned.body));
    assert.match(prompt, /series of 2 short vertical videos/);
    const planId = load(parentId).series_plan.plan_id;
    const created = await http.call(`/api/projects/${parentId}/series/create`, "POST", { plan_id: planId, queue: "auto-draft", shorts: true });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.children.length, 2);
    for (const [index, id] of created.body.children.entries()) {
      const child = load(id);
      assert.equal(child.series.parent_id, parentId); assert.equal(child.series.episode.opening_region_id, plan.episodes[index].opening_region_id);
      assert.equal(child.requested_seconds, plan.episodes[index].seconds);
      assert.equal(child.package, null); assert.equal(child.music_filename, undefined, "media the episode did not choose is not copied");
      assert.equal(child.presentation.assets, undefined); assert.equal(child.presentation.review, undefined);
      assert.equal(evidenceContent(await evidencePack(child)), evidenceContent(realPack), "claims and sources stay traceable to the parent");
      assert.ok(fs.existsSync(path.join(projectsDir, id, "image.png")));
    }
    assert.deepEqual(queued.map(item => [item.mode, item.children.length, item.options?.shorts]), [["auto-draft", 2, true]]);
    const again = await http.call(`/api/projects/${parentId}/series/create`, "POST", { plan_id: planId });
    assert.deepEqual(again.body.children, created.body.children, "a repeated request reuses the same episode projects");
    // A voice recorded outside Studio: the episodes get research, brief and script only.
    const guided = await http.call(`/api/projects/${parentId}/series/create`, "POST", { plan_id: planId, queue: "guided" });
    assert.equal(guided.status, 200, JSON.stringify(guided.body));
    assert.deepEqual(queued.slice(1).map(item => [item.mode, item.children.length, item.options]), [["guided", 2, undefined]]);
    assert.notEqual(queued[1].batchId, queued[0].batchId, "a guided batch is its own request");
    assert.equal((await http.call(`/api/projects/${parentId}/series/create`, "POST", { plan_id: planId, queue: "guided", shorts: true })).status, 400);
    assert.equal((await http.call(`/api/projects/${created.body.children[0]}/series/plan`, "POST", { count: 2 })).status, 409, "a series is planned from the original project");
    assert.equal((await http.call(`/api/projects/${parentId}/series/create`, "POST", { plan_id: "old" })).status, 409);
  } finally { await http.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("the challenge camera is used only for a Spot it hook that asks the viewer to find its opening region", () => {
  const hooks = [{ id: "hook-1", family: "viewer_challenge", opening_region_id: "region-9" }, { id: "hook-2", family: "detail_reveal", opening_region_id: "region-9" }];
  const project = (format: string | null, hookId: string, opening = "region-9"): any => ({
    story_format: format ? { version: 1, mode: "fixed", format_id: format } : undefined, story: { brief: { hooks } },
    package: { story: { hook_id: hookId, narrative_beats: [{ role: "hook", region_id: opening }] } } });
  assert.equal(challengeCamera(project("spot_it", "hook-1")), true);
  assert.equal(challengeCamera(project("spot_it", "hook-2")), false, "an observation hook opens on its subject");
  assert.equal(challengeCamera(project("look_closer", "hook-1")), false);
  assert.equal(challengeCamera(project(null, "hook-1")), false);
  assert.equal(challengeCamera(project("spot_it", "hook-1", "region-3")), false, "the search frame needs the hook's own region");
});
