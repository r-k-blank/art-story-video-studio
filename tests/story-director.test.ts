import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEvidencePack, validateEvidenceClaims } from "../evidence-pack.js";
import { briefIssues, briefPrompt, briefSchemaFor, narrativeIssues, narrativePrompt, narrativeSchemaFor, provisionalPublishing, publishingPrompt,
  quotableSources, selectStoryHook, sourceQuoteIssues, usableClaims, verificationIssues, verificationPrompt, withEditorFocus } from "../story-director.js";
import { alignNarrativeCamera, narrativePayoffSeconds, narrativeWordSpans, usesNarrativeCamera } from "../narrative-camera.js";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { registerNarrativeApi } from "../story-director.js";

const EXTRACT = "They Did Not Expect Him is a painting made between 1884 and 1888. It depicts the return of a political exile and his family's reaction.";
function setup(subject = "A hand holds a brush.") {
  const p: any = { id: "a".repeat(32), requested_seconds: 30, image_filename: "image.png", analysis: { result: { visible_subjects: [subject],
    regions: [{ id: "detail", label: "Visible detail", x: .2, y: .2, width: .2, height: .3, anchor_x: .3, anchor_y: .35, safe_zoom_vertical: 1.7 }] } },
    research: { sources: [{ title: "Catalogue", url: "https://museum.example/item", summary: "A studio scene painted in 1785." }] } };
  const pack = buildEvidencePack(p), claim = pack.observations[0].claim_id;
  const hooks = [
    { family: "detail_reveal", text: "Follow this painted hand, because it leads to everything else." },
    { family: "relationship", text: "Start with the smallest object on the table, then look up." },
    { family: "contrast", text: "At first the scene looks calm, but the hand is busy." },
  ];
  const brief = { central_question: "What redirects our attention?", insight: "The hand turns out to guide the whole scene.", recommended_id: "a",
    hooks: ["a", "b", "c"].map((id, i) => ({ id, ...hooks[i], opening_region_id: "detail", promise: "See how the detail guides attention.", claim_ids: [claim],
      payoff: "The detail redirects the eye.", payoff_claim_ids: [claim], scores: { specificity: 4, curiosity: 4, evidence: 5, payoff: 4 },
      rationale: "A visible opening with a closed promise." })) };
  return { p, pack, claim, brief };
}
function withSource() {
  const fixture = setup();
  fixture.p.research.sources = [{ title: "Gallery catalogue", url: "https://museum.example/they-did-not-expect-him", summary: EXTRACT }];
  const pack = buildEvidencePack(fixture.p);
  return { ...fixture, pack, source: pack.sources[0] };
}
test("portraits, still life, landscape and abstract need no invented identities", () => {
  for (const description of ["A hand holds a brush.", "A red apple rests on a table.", "A path crosses a distant field.", "A blue rectangle meets a red circle."]) {
    const { pack, brief } = setup(description); assert.deepEqual(briefIssues(brief, pack), []);
    assert.equal(pack.counts.supported_facts, 0); assert.equal(usableClaims(pack)[0].kind, "observation");
  }
});
test("AI output schemas constrain hooks and narration to supplied evidence, visible regions and quotable sources", () => {
  const { pack, claim } = setup();
  const brief = briefSchemaFor(pack).properties.hooks.items.properties;
  const narrative = narrativeSchemaFor(pack).properties.beats.items.properties;
  assert.deepEqual(brief.id.enum, ["hook-1", "hook-2", "hook-3"]);
  assert.ok(brief.opening_region_id.enum.includes("detail"));
  assert.ok(brief.claim_ids.items.enum.includes(claim));
  assert.deepEqual(brief.family.enum, ["historical_context", "detail_reveal", "relationship", "contrast", "viewer_challenge"]);
  assert.deepEqual(Object.keys(brief.scores.properties), ["specificity", "curiosity", "evidence", "payoff"]);
  assert.ok(narrative.region_id.enum.includes("detail"));
  assert.ok(narrative.claim_ids.items.enum.includes(claim)); assert.equal(narrative.claim_ids.minItems, 0);
  assert.deepEqual(brief.source_refs.items.properties.source_id.enum, [pack.sources[0].source_id]);
  const sourceless = setup(); sourceless.p.research.sources = [];
  assert.equal(briefSchemaFor(buildEvidencePack(sourceless.p)).properties.hooks.items.properties.source_refs, undefined, "an empty enum is never sent");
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
  const { brief, pack } = setup(); brief.hooks[1].text = "Start with the smallest object on the table, then look up. 也看";
  assert.ok(briefIssues(brief, pack).some(issue => /English/.test(issue)));
  brief.hooks[1].text = "Start with the smallest object on the table е.";
  assert.ok(briefIssues(brief, pack).some(issue => /Latin letters/.test(issue)));
  brief.hooks[1].text = "Start with the smallest object on the table";
  assert.ok(briefIssues(brief, pack).some(issue => /complete sentence/.test(issue)));
  brief.hooks[1].text = "Look at region-detail first, then follow the hand.";
  assert.ok(briefIssues(brief, pack).some(issue => /production labels/.test(issue)));
});
test("three hooks must come from different families, with honest scores and an insight", () => {
  const { brief, pack } = setup();
  const same = structuredClone(brief); same.hooks[2].family = "detail_reveal";
  assert.ok(briefIssues(same, pack).some(issue => /three different families/.test(issue)));
  const unknown = structuredClone(brief); unknown.hooks[0].family = "mystery";
  assert.ok(briefIssues(unknown, pack).some(issue => /family from/.test(issue)));
  const unscored = structuredClone(brief); unscored.hooks[1].scores = { specificity: 6, curiosity: 4, evidence: 4, payoff: 4 };
  assert.ok(briefIssues(unscored, pack).some(issue => /Score every hook/.test(issue)));
  const noInsight = structuredClone(brief); delete (noInsight as any).insight;
  assert.ok(briefIssues(noInsight, pack).some(issue => /insight/.test(issue)));
  // A brief saved before these fields existed stays usable for drafting.
  const legacy = structuredClone(brief); delete (legacy as any).insight;
  (legacy.hooks as any[]).forEach((hook, index) => { delete hook.family; delete hook.scores; hook.text = ["Look.", "Watch.", "See."][index]; });
  assert.deepEqual(briefIssues(legacy, pack, { strict: false }), []);
  assert.ok(briefIssues(legacy, pack).length, "a new brief must meet the craft rules");
});
test("generic, clickbait or overlong hooks are sent back for correction", () => {
  const { brief, pack } = setup();
  for (const text of ["Did you know this painting has a hidden meaning that changes everything?", "You won't believe what this painted hand is holding.",
    "Look at the hand.", "This painted hand moves from the table toward the window and the curtain and the door and the floor before it stops."]) {
    const candidate = structuredClone(brief); candidate.hooks[0].text = text;
    assert.ok(briefIssues(candidate, pack).length, text);
  }
});
test("unreviewed historical claims cannot support the story", () => {
  const { p, pack, brief } = setup(), source = pack.sources[0];
  p.evidence = { claims: validateEvidenceClaims([{ claim_id: "history", kind: "fact", text: "Painted in 1785.", region_ids: [], editor_verified: false,
    source_refs: [{ source_id: source.source_id, source_version: source.source_version, excerpt: "painted in 1785" }] }], pack) };
  brief.hooks[0].payoff_claim_ids = ["history"]; assert.ok(briefIssues(brief, buildEvidencePack(p)).length);
  p.evidence.claims[0].editor_verified = true; assert.deepEqual(briefIssues(brief, buildEvidencePack(p)), []);
});
test("facts may come from exact quotes of the retrieved sources, never from paraphrases", () => {
  const { pack, source, brief } = withSource();
  assert.deepEqual(quotableSources(pack).map(row => row.source_id), [source.source_id]);
  const exact = [{ source_id: source.source_id, quote: "It depicts the return of a political exile and his family’s reaction." }];
  assert.deepEqual(sourceQuoteIssues(exact, pack), [], "spacing and curly apostrophes are tolerated");
  assert.ok(sourceQuoteIssues([{ source_id: source.source_id, quote: "It shows an exile coming home to his surprised family." }], pack).some(issue => /word for word/.test(issue)));
  assert.ok(sourceQuoteIssues([{ source_id: "source-invented", quote: "It depicts the return of a political exile." }], pack).some(issue => /supplied source IDs/.test(issue)));
  assert.ok(sourceQuoteIssues([{ source_id: source.source_id, quote: "painting" }], pack).length, "a fragment is not a supporting quote");
  // A historical hook needs a supported fact or such a quote.
  const history = structuredClone(brief); history.hooks[0].family = "historical_context";
  assert.ok(briefIssues(history, pack).some(issue => /historical_context hook needs/.test(issue)));
  (history.hooks[0] as any).source_refs = exact; assert.deepEqual(briefIssues(history, pack), []);
  // Conflicting extracts of one source are never offered as support.
  const conflicting = withSource(); conflicting.p.research.sources.push({ title: "Gallery catalogue", url: "https://museum.example/they-did-not-expect-him", summary: "A different extract." });
  assert.deepEqual(quotableSources(buildEvidencePack(conflicting.p)), []);
});
test("a fact the editor's directives ask for stays quotable even when it sits past the extract budget", () => {
  const fixture = setup();
  const late = "In 2025, a singer referenced the painting for her album cover for The Life of a Showgirl.";
  fixture.p.research.sources = [{ title: "Long article", url: "https://encyclopedia.example/article", summary: `${"The painting hangs in a public gallery. ".repeat(120)}${late} It was later exhibited abroad.` }];
  fixture.p.manual_notes = 'Hook: "The Life of a Showgirl borrowed this painting."';
  const plain = buildEvidencePack(fixture.p);
  assert.ok(!quotableSources(plain)[0].extract.includes(late), "the clipped extract alone does not reach it");
  const focused = withEditorFocus(plain, fixture.p.manual_notes);
  assert.equal(focused.version, plain.version, "editing the notes never stales a brief");
  const extract = quotableSources(focused)[0].extract;
  assert.ok(extract.endsWith(`[…] ${late}`));
  assert.deepEqual(sourceQuoteIssues([{ source_id: plain.sources[0].source_id, quote: late }], focused), [], "the editor's fact can be quoted word for word");
  assert.equal(withEditorFocus(plain, "Tone: calm"), plain, "notes without a hook or Include: change nothing");
  // Diacritics are tolerated like spacing; a rejected quote is named for the repair request.
  const accented = setup(); accented.p.research.sources = [{ title: "Article", url: "https://encyclopedia.example/raft", summary: "Géricault brought severed limbs back to his studio to study their decay." }];
  const raft = buildEvidencePack(accented.p);
  assert.deepEqual(sourceQuoteIssues([{ source_id: raft.sources[0].source_id, quote: "Gericault brought severed limbs back to his studio" }], raft), []);
  assert.match(sourceQuoteIssues([{ source_id: raft.sources[0].source_id, quote: "Gericault filled his studio with body parts" }], raft)[0], /Not found in "Article": "Gericault filled his studio/);
});
function narrative() {
  const fixture = setup(), parts = [fixture.brief.hooks[0].text,
    "The brush points across the scene and gives your eye a specific place to begin.",
    "Now follow the line of the hand toward the empty space beside the table, where the light gathers.",
    "Yet the brush never touches the canvas, and that changes how we read the whole scene.",
    "That small gesture joins the figure to the tools, and the detail becomes a way into the whole composition. Look at the hand again."];
  const value: any = { title: "Follow the painted hand", script: parts.join(" "), beats: parts.map((excerpt, i) => ({ excerpt,
    role: ["hook", "reward", "detail", "turn", "payoff"][i], region_id: "detail", claim_ids: [fixture.claim] })) };
  return { ...fixture, value };
}
test("a concise script needs an early reward, evidence on every beat and a payoff", () => {
  const { value, pack, brief } = narrative(); assert.deepEqual(narrativeIssues(value, pack, brief.hooks[0], 30), []);
  value.beats[1].role = "context"; assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).length);
});
test("the story keeps the viewer with one turn in its second half", () => {
  const { value, pack, brief } = narrative();
  const without = structuredClone(value); without.beats[3].role = "detail";
  assert.ok(narrativeIssues(without, pack, brief.hooks[0], 30).some(issue => /exactly one beat with role "turn"/.test(issue)));
  const twice = structuredClone(value); twice.beats[2].role = "turn";
  assert.ok(narrativeIssues(twice, pack, brief.hooks[0], 30).some(issue => /exactly one beat with role "turn"/.test(issue)));
  // A turn spoken in the first 40% of the words is only another detail.
  const early = structuredClone(value);
  early.beats = [value.beats[0], value.beats[1], value.beats[3], value.beats[2], value.beats[4]];
  early.script = early.beats.map((beat: any) => beat.excerpt).join(" ");
  assert.ok(narrativeIssues(early, pack, brief.hooks[0], 30).some(issue => /after at least 40% of the narration/.test(issue)));
});
test("the ending answers instead of disclaiming or repeating an earlier line", () => {
  const { pack, brief } = narrative();
  const ending = (payoff: string) => { const { value } = narrative(); value.beats[4].excerpt = payoff; value.script = value.beats.map((beat: any) => beat.excerpt).join(" "); return narrativeIssues(value, pack, brief.hooks[0], 30); };
  assert.ok(ending("The brush does not prove what the painter intended. Look at the hand again, and decide for yourself what it holds back.").some(issue => /closing disclaimer/.test(issue)));
  assert.ok(ending("The hand points across the scene and gives your eye a specific place to begin. Look at the hand again and see the whole room change.").some(issue => /repeats an earlier line/.test(issue)));
});
test("the word target follows the measured voice pace instead of producing short videos", () => {
  const { value, pack, brief } = narrative();
  // 83 words fit 30 seconds; the same script is far too short for 45 seconds.
  assert.deepEqual(narrativeIssues(value, pack, brief.hooks[0], 30), []);
  assert.ok(narrativeIssues(value, pack, brief.hooks[0], 45).some(issue => /has 83 words; write 90–131 \(about 113\)/.test(issue)));
});
test("narration is checked for production words, voice-unfriendly symbols, long sentences and unrequested calls to action", () => {
  const { pack, brief } = narrative();
  const variant = (payoff: string) => { const { value } = narrative(); value.beats[4].excerpt = payoff; value.script = value.beats.map((beat: any) => beat.excerpt).join(" "); return value; };
  const cases: [string, RegExp][] = [
    ["The reward is a gesture that joins the figure to the tools, and the detail becomes a way into the composition.", /production words/],
    ["That small gesture (painted from 1784–1785) joins the figure to the tools, so the detail opens the whole composition.", /parentheses|ranges/],
    ["That small gesture joins the figure to the tools & the detail becomes a way into the composition. Look again.", /symbols/],
    ["That small gesture joins the figure to the tools and the brush and the table and the window and the curtain and the door and the floor and the light around them all.", /longer than 30 words/],
    ["That small gesture joins the figure to the tools, and the detail becomes a way into the composition. Follow for more art stories.", /call to action/],
  ];
  for (const [payoff, expected] of cases) assert.ok(narrativeIssues(variant(payoff), pack, brief.hooks[0], 30).some(issue => expected.test(issue)), payoff);
  const signOff = variant(cases[4][0]);
  assert.ok(!narrativeIssues(signOff, pack, brief.hooks[0], 30, { allowCallToAction: true }).some(issue => /call to action/.test(issue)), "the editor may ask for a sign-off");
});
test("a beat may rest on an exact source quote instead of a claim, but not on nothing", () => {
  const { value } = narrative(), { pack, source } = withSource();
  const hook = setup().brief.hooks[0];
  value.beats[2].claim_ids = []; value.beats[2].source_refs = [{ source_id: source.source_id, quote: "It depicts the return of a political exile" }];
  assert.deepEqual(narrativeIssues(value, pack, hook, 30), []);
  value.beats[2].source_refs = [];
  assert.ok(narrativeIssues(value, pack, hook, 30).some(issue => /at least one exact usable evidence ID/.test(issue)));
});
test("unmapped narration and overlong text must be edited rather than truncated", () => {
  const { value, pack, brief } = narrative(); value.script += " The king banned this portrait.";
  assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(s => /unreferenced/.test(s)));
  value.script = "x".repeat(2001); assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).length);
});
test("English scripts reject stray Han characters and verifier errors explain invalid fields", () => {
  const { value, pack, brief } = narrative(); value.title += " 也看";
  assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(issue => /English/.test(issue)));
  assert.match(verificationIssues({ wrong: true }, "A valid script.")[0], /issues array/);
  assert.match(verificationIssues({ issues: [{ severity: "review", excerpt: "missing words", reason: "Review" }] }, "A valid script.")[0], /exact/);
  value.script += " region-detail"; assert.ok(narrativeIssues(value, pack, brief.hooks[0], 30).some(issue => /production labels/.test(issue)));
});
test("prompts carry the craft rules, the editor's notes, recent episodes and quotable sources", () => {
  const { p, pack, source, brief } = withSource();
  p.manual_notes = "Keep a warm tone. End with: Follow for more art minds.";
  const recent = [{ title: "Two legs vanish into the sea", opening: "Two legs are disappearing into the sea, and no one looks up." }];
  const hooks = briefPrompt(pack, p, recent);
  for (const expected of [/three different ones/, /historical_context/, /6 to 14 words/, /Keep a warm tone/, /Two legs vanish into the sea/, /word for word/, new RegExp(source.source_id)]) assert.match(hooks, expected);
  assert.doesNotMatch(briefPrompt(pack, { ...p, manual_notes: "" }), /EDITORIAL NOTES|RECENT EPISODES/);
  const script = narrativePrompt(pack, { ...p, story: { brief } }, brief.hooks[0], 30);
  for (const expected of [/about 75 words \(between 60 and 87\)/, /2\.5 words per second/, /sends the eye back to the opening image/, /role "turn"/, /main idea/, /no disclaimer/,
    /no parentheses/, /What redirects our attention/, /Keep a warm tone/]) assert.match(script, expected);
  assert.match(hooks, /never the story itself/); assert.match(hooks, /insight: the painting's main idea/);
  const { value } = narrative();
  assert.match(verificationPrompt(pack, brief.hooks[0], value), /Do not report plain descriptions of what is visible/);
  const copy = publishingPrompt(pack, { ...p, artist: "Ilya Repin", story: { brief } }, brief.hooks[0], value, recent);
  for (const expected of [/first 40 characters/, /Ilya Repin/, /Follow this painted hand/, /Two legs vanish into the sea/]) assert.match(copy, expected);
});
test("the provisional copy used after a failed publishing request is honest and searchable", () => {
  const { value } = narrative();
  const copy = provisionalPublishing({ artist: "Ilya Repin", artwork_title: "They Did Not Expect Him" }, value);
  assert.equal(copy.title, value.title); assert.deepEqual(copy.title_alternatives, []);
  assert.match(copy.description, /^Follow this painted hand, because it leads to everything else\. The brush points across the scene/);
  assert.match(copy.description, /They Did Not Expect Him by Ilya Repin$/);
  assert.deepEqual(copy.hashtags, ["IlyaRepin", "TheyDidNotExpectHim", "ArtHistory", "Painting"]);
});
test("changing a selected hook invalidates a script tied to another hook but preserves it in history", () => {
  const oldPackage = { script: "Old script.", story: { hook_id: "a" } };
  const project: any = { story: { selected_hook_id: "a" }, package: oldPackage, package_history: [], captions: { stale: true }, render: { stale: true } };
  selectStoryHook(project, "b");
  assert.equal(project.story.selected_hook_id, "b"); assert.equal(project.package, null);
  assert.equal(project.package_history[0].package, oldPackage); assert.equal(project.captions, null); assert.equal(project.render, null);
  project.package = oldPackage; selectStoryHook(project, "a"); assert.equal(project.package, oldPackage, "matching script remains current");
});
test("camera follows exact display-word times and keeps every passage's region to the master end", () => {
  const { value, p } = narrative(), tokens = value.script.split(/\s+/), words = tokens.map((word, i) => ({ word, start: 1 + i * .3, end: 1.2 + i * .3 }));
  const duration = words.at(-1)!.end + .5, shots = alignNarrativeCamera(value.beats, words, p.analysis.result.regions, duration, "vertical");
  assert.equal(shots[0].start_seconds, 0); assert.equal(shots.at(-1)!.end_seconds, duration); assert.equal(shots.at(-1)!.narrative_role, "payoff");
  assert.ok(shots.every(s => s.zoom <= 1.7 && s.region_id === "detail"));
  for (let i = 1; i < shots.length; i++) assert.equal(shots[i - 1].end_seconds, shots[i].start_seconds);
  words[4].word = "changed"; assert.throws(() => alignNarrativeCamera(value.beats, words, p.analysis.result.regions, duration, "vertical"), /changed/);
});
test("the first frame shows what the selected hook points at, without travelling to it", () => {
  const { value, p, pack, brief } = narrative(), words = value.script.split(/\s+/).map((word, i) => ({ word, start: 1 + i * .3, end: 1.2 + i * .3 }));
  const shots = alignNarrativeCamera(value.beats, words, p.analysis.result.regions, words.at(-1)!.end + .5, "vertical");
  // An opening push is framed on its region at 0.0 s; a reframe would start on the whole artwork.
  assert.equal(shots[0].edit_instruction, "slow_push"); assert.equal(shots[0].start_seconds, 0); assert.equal(shots[0].region_id, "detail");
  // The hook was chosen with its opening region; a script that opens elsewhere is sent back for correction.
  const elsewhere = { ...brief.hooks[0], opening_region_id: "another-region" };
  assert.ok(narrativeIssues(value, pack, elsewhere, 30).some(issue => /first beat.*another-region/.test(issue)));
  assert.deepEqual(narrativeIssues(value, pack, brief.hooks[0], 30), []);
});
test("story beats drive only the preserved montage; an explicit regeneration or the editor's own shots are kept", () => {
  const { value } = narrative(), pkg = { story: { narrative_beats: value.beats } };
  assert.equal(usesNarrativeCamera("hybrid", pkg), true);
  // A regenerated plan (and the spotlights checked against it) must survive alignment.
  assert.equal(usesNarrativeCamera("regenerate", pkg), false);
  assert.equal(usesNarrativeCamera("keep_original", pkg), false);
  for (const legacy of [{}, { story: {} }, { story: { narrative_beats: [] } }, null]) assert.equal(usesNarrativeCamera("hybrid", legacy), false);
});
test("word spans and the payoff time come from the aligned words, and stale beats yield no time", () => {
  const { value } = narrative(), tokens = value.script.split(/\s+/), words = tokens.map((word, i) => ({ word, start: 1 + i * .3, end: 1.2 + i * .3 }));
  const spans = narrativeWordSpans(value.beats, words);
  assert.equal(spans[0].start, 0); assert.equal(spans.at(-1)!.end, words.length);
  for (let i = 1; i < spans.length; i++) assert.equal(spans[i - 1].end, spans[i].start);
  const payoff = value.beats.findIndex(beat => beat.role === "payoff");
  assert.equal(narrativePayoffSeconds(value.beats, words), words[spans[payoff].start].start);
  assert.equal(narrativePayoffSeconds(value.beats, words.slice(0, -1)), null);
  assert.equal(narrativePayoffSeconds(value.beats, []), null); assert.equal(narrativePayoffSeconds(undefined, words), null);
  assert.throws(() => narrativeWordSpans([{ role: "hook", excerpt: "   " }], words), /changed/);
});

const PUBLISHING = { title: "The hand that guides the whole scene", title_alternatives: ["Why this small gesture matters", "A closer look at a painted hand"],
  description: "A raised hand points across the room and gives the eye somewhere to begin. Follow it, and the empty space by the table starts to matter.\n\nThe detail ties the figure to the tools of the work. What else does that gesture connect?",
  hashtags: ["ArtHistory", "Painting", "VisualStorytelling", "ArtDetails"] };
async function storyServer(generate: (options: any) => Promise<any>) {
  const { value, p, brief } = narrative(), directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-story-api-"));
  fs.writeFileSync(path.join(directory, "image.png"), "Synthetic image bytes; no image inference in this fixture");
  const state = { project: p as any };
  const app = express(); app.use(express.json());
  registerNarrativeApi(app, { loadProject: () => structuredClone(state.project), saveProject: next => { state.project = structuredClone(next); }, publicProject: p => p,
    projectDirectory: () => directory, finalizePackage: (_p, raw) => raw, generate, recentEpisodes: () => [{ title: "An earlier episode", opening: "An earlier opening line." }] });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); const base = `http://127.0.0.1:${(server.address() as any).port}/api/projects/${p.id}/story`;
  const post = async (route: string) => fetch(`${base}/${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  return { value, brief, state, post, close: async () => { await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(directory, { recursive: true, force: true }); } };
}
test("separate bounded semantic verification preserves an approved script on rejection; a verified draft gets its own publishing copy", async () => {
  let queue: any[] = [], calls = 0; const prompts: string[] = [];
  const fixture = await storyServer(async options => {
    calls++; const next = queue.shift(); assert.ok(next, "Unexpected unbounded AI call"); assert.equal(options.validator(next), true); prompts.push(options.prompt);
    return { text: JSON.stringify(next), provider: "synthetic-fixture", model: "fixture" };
  });
  const { value, brief, state, post } = fixture;
  state.project.package = { status: "editor_approved", script: "The previous approved narration.", metadata: { title: "Previous" } };
  queue = [brief];
  try {
    assert.equal((await post("brief")).status, 200); assert.equal(state.project.package, null); assert.equal(calls, 1);
    assert.equal(state.project.package_history[0].package.script, "The previous approved narration.", "replacing a brief archives its stale package");
    assert.match(prompts[0], /An earlier episode/, "recent episodes reach the hook prompt");
    state.project.package = { status: "editor_approved", script: "Current approved narration for the selected hook.", metadata: { title: "Current" } };
    const original = structuredClone(state.project.package);
    const blocked = { issues: [{ severity: "blocking", excerpt: "The brush points across the scene", reason: "Synthetic verifier rejection for this fixture." }] };
    queue = [value, blocked, value, blocked];
    const rejected = await post("script"); const rejectedBody = await rejected.json(); assert.equal(rejected.status, 422, rejectedBody.detail);
    assert.match(rejectedBody.detail, /after one automatic revision/);
    assert.deepEqual(state.project.package, original); assert.equal(calls, 5, "one bounded revision; a rejected draft never pays for publishing copy");
    queue = [value, { issues: [] }, PUBLISHING]; assert.equal((await post("script")).status, 200); assert.equal(calls, 8);
    assert.match(prompts.at(-1)!, /Follow this painted hand, because it leads to everything else/, "publishing copy is written from the verified narration");
    const saved = state.project.package;
    assert.equal(saved.status, "draft_needs_editor_approval"); assert.equal(saved.sources_reviewed, false);
    assert.deepEqual(saved.metadata, PUBLISHING); assert.equal(saved.story.publishing.status, "generated");
    assert.equal(state.project.package_history.at(-1).package.script, original.script); assert.equal(saved.story.verification.editor_approved, false);
    state.project.analysis.result.visible_subjects.push("A changed visual observation.");
    assert.equal((await post("script")).status, 409); assert.equal(calls, 8, "Stale evidence cannot trigger a paid generation");
  } finally { await fixture.close(); }
});
test("a blocked draft is rewritten once with the rejected statements, and the rewrite is checked again", async () => {
  let queue: any[] = []; const prompts: string[] = [];
  const fixture = await storyServer(async options => {
    const next = queue.shift(); assert.ok(next, "Unexpected unbounded AI call"); assert.equal(options.validator(next), true); prompts.push(options.prompt);
    return { text: JSON.stringify(next), provider: "synthetic-fixture", model: "fixture" };
  });
  const { value, brief, state, post } = fixture;
  const revised = structuredClone(value);
  revised.beats[1].excerpt = "The hand points across the scene and gives your eye a specific place to begin.";
  revised.script = revised.beats.map((beat: any) => beat.excerpt).join(" ");
  const rejection = { severity: "blocking", excerpt: "The brush points across the scene", reason: "No supported claim names a brush." };
  try {
    queue = [brief]; assert.equal((await post("brief")).status, 200);
    queue = [value, { issues: [rejection] }, revised, { issues: [] }, PUBLISHING];
    const response = await post("script"); assert.equal(response.status, 200, (await response.json()).detail);
    const [, , rewrite, recheck] = prompts.slice(1);
    assert.match(rewrite, /REVISION REQUIRED/); assert.match(rewrite, /No supported claim names a brush/);
    assert.match(rewrite, /The brush points across the scene and gives your eye/, "the rewrite sees the previous draft");
    assert.match(recheck, /The hand points across the scene/, "the fact check runs on the rewritten draft");
    const saved = state.project.package;
    assert.equal(saved.script, revised.script); assert.deepEqual(saved.story.verification.automatic_revision, { issues: [rejection] });
    assert.deepEqual(saved.story.verification.issues, []); assert.equal(queue.length, 0);
  } finally { await fixture.close(); }
});
test("a quote cited by several beats is saved once for review, with one source entry", async () => {
  let queue: any[] = [];
  const fixture = await storyServer(async options => {
    const next = queue.shift(); assert.ok(next, "Unexpected unbounded AI call"); assert.equal(options.validator(next), true);
    return { text: JSON.stringify(next), provider: "synthetic-fixture", model: "fixture" };
  });
  try {
    const source = quotableSources(buildEvidencePack(fixture.state.project))[0];
    const quoted = structuredClone(fixture.value);
    for (const beat of quoted.beats) beat.source_refs = [{ source_id: source.source_id, quote: "A studio scene painted in 1785" }];
    queue = [fixture.brief]; assert.equal((await fixture.post("brief")).status, 200);
    queue = [quoted, { issues: [] }, PUBLISHING];
    const response = await fixture.post("script"); assert.equal(response.status, 200, (await response.json()).detail);
    const saved = fixture.state.project.package;
    const count = (items: string[], text: string) => items.filter(item => item.includes(text)).length;
    assert.equal(count(saved.claims_used, "A studio scene painted in 1785"), 1, "four beats cite the quote; it is listed once");
    assert.equal(saved.claim_sources.filter((entry: any) => entry.claim === "A studio scene painted in 1785").length, 1);
    assert.equal(count(saved.claims_to_verify, "A studio scene painted in 1785"), 1);
    assert.equal(new Set(saved.claims_used).size, saved.claims_used.length);
  } finally { await fixture.close(); }
});
test("a failed publishing request keeps the verified story with an honest provisional copy", async () => {
  let queue: any[] = [];
  const fixture = await storyServer(async options => {
    const next = queue.shift(); if (next instanceof Error) throw next; assert.ok(next, "Unexpected unbounded AI call");
    return { text: JSON.stringify(next), provider: "synthetic-fixture", model: "fixture" };
  });
  try {
    queue = [fixture.brief]; assert.equal((await fixture.post("brief")).status, 200);
    queue = [fixture.value, { issues: [] }, new Error("Provider unavailable")];
    assert.equal((await fixture.post("script")).status, 200);
    const saved = fixture.state.project.package;
    assert.equal(saved.script, fixture.value.script); assert.equal(saved.story.publishing.status, "provisional");
    assert.equal(saved.metadata.title, fixture.value.title); assert.ok(saved.metadata.hashtags.includes("ArtHistory"));
    assert.match(saved.metadata.description, /^Follow this painted hand/);
  } finally { await fixture.close(); }
});
