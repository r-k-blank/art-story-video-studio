import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { StudioClient, multipart, normaliseRoute, rawRequest } from "../tools/studio/lib/client.mjs";
import { addEntry, entryFromProject, entryIssues, musicRotation, paintingUsed, readLedger, updateEntry } from "../tools/studio/lib/ledger.mjs";
import { renderOptions } from "../tools/studio/lib/render-options.mjs";
import { processAlive, readServerInfo, resolveWorkspace, slugify, startServer, stopServer } from "../tools/studio/lib/workspace.mjs";

const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `studio-cli-${name}-`));

test("routes mangled by Git Bash are recovered, others must start with /api", () => {
  assert.equal(normaliseRoute("C:/Program Files/Git/api/projects/abc/render"), "/api/projects/abc/render");
  assert.equal(normaliseRoute("api/projects"), "/api/projects");
  assert.equal(normaliseRoute("/api/health"), "/api/health");
  assert.throws(() => normaliseRoute("projects"), /must start with \/api/);
});

test("workspace slugs resolve under ARTMINDS_HOME and titles become slugs without accents", () => {
  const home = temp("home");
  assert.equal(resolveWorkspace("2026-12-17-bruegel-census", { ARTMINDS_HOME: home }), path.join(home, "productions", "2026-12-17-bruegel-census"));
  assert.throws(() => resolveWorkspace("Bad Name", { ARTMINDS_HOME: home }), /not a workspace slug/);
  assert.equal(slugify("Jean-Honoré Fragonard: The Swing"), "jean-honore-fragonard-the-swing");
});

test("multipart keeps non-ASCII field values as UTF-8 (Git Bash curl turned them into U+FFFD)", async () => {
  const dir = temp("multipart"), file = path.join(dir, "painting.jpg");
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const received: Buffer[] = [];
  const server = http.createServer((req, res) => { req.on("data", c => received.push(c)); req.on("end", () => res.end("{}")); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const form = await multipart({ file, fields: { title: "Café Terrace on the Rhône" } });
    const port = (server.address() as any).port;
    await rawRequest({ port, method: "POST", route: "/api/x", headers: { "Content-Type": form.contentType }, body: form.body });
    const body = Buffer.concat(received);
    assert.ok(body.includes(Buffer.from("Café Terrace on the Rhône", "utf8")));
    assert.ok(body.includes(Buffer.from('filename="painting.jpg"')));
    assert.match(form.contentType, /^multipart\/form-data; boundary=/);
  } finally { server.close(); }
});

const entry = (slug: string, date: string, music: string | null, extra: any = {}) => ({ slug, date, kind: "short", title: `Title ${slug}`,
  paintings: [{ artist: "Pieter Bruegel the Elder", title: "The Tower of Babel" }], music, ...extra });

test("the ledger validates entries, reports bad lines instead of dropping them and refuses duplicates", () => {
  const file = path.join(temp("ledger"), "ledger.jsonl");
  assert.deepEqual(entryIssues(entry("ok-one", "2026-12-14", "Spooked - Mini Vandals")), []);
  assert.match(entryIssues({ ...entry("x1", "14.12.2026", null), youtube_video_id: "short" }).join(" "), /date: YYYY-MM-DD.*youtube_video_id/);
  addEntry(file, entry("b-later", "2026-12-15", "Sofa - Dyalla"));
  addEntry(file, entry("a-earlier", "2026-12-10", "Spooked - Mini Vandals"));
  assert.deepEqual(readLedger(file).entries.map(e => e.slug), ["a-earlier", "b-later"], "kept in date order");
  assert.throws(() => addEntry(file, entry("a-earlier", "2026-12-11", null)), /already has a-earlier/);
  fs.appendFileSync(file, "{not json\n");
  const read = readLedger(file);
  assert.equal(read.entries.length, 2);
  assert.match(read.problems[0], /line 3: not JSON/);
  assert.throws(() => addEntry(file, entry("c-new", "2026-12-16", null)), /Fix the ledger/);
});

test("ledger set changes one entry and validates the result", () => {
  const file = path.join(temp("ledger-set"), "ledger.jsonl");
  addEntry(file, entry("one", "2026-12-14", null));
  assert.equal(updateEntry(file, "one", { youtube_video_id: "NTluwzBDNmQ" }).youtube_video_id, "NTluwzBDNmQ");
  assert.throws(() => updateEntry(file, "one", { date: "yesterday" }), /date/);
  assert.throws(() => updateEntry(file, "missing", {}), /no missing/);
});

test("music rotation puts unused tracks first, then the oldest last use", () => {
  const music = temp("music");
  for (const name of ["Sofa - Dyalla.mp3", "Spooked - Mini Vandals.mp3", "Lake Jupiter - John Patitucci.mp3", "desktop.ini"]) fs.writeFileSync(path.join(music, name), "");
  const order = musicRotation([entry("a", "2026-12-10", "Sofa - Dyalla"), entry("b", "2026-12-14", "Spooked - Mini Vandals"),
    entry("c", "2026-12-08", "Sofa - Dyalla; Spooked - Mini Vandals")].map(e => ({ ...e })), music);
  assert.deepEqual(order.map(t => [t.track, t.last_used, t.uses]), [
    ["Lake Jupiter - John Patitucci", null, 0], ["Sofa - Dyalla", "2026-12-10", 2], ["Spooked - Mini Vandals", "2026-12-14", 2]]);
});

test("a painting is found again by title and artist surname, ignoring accents and case", () => {
  const entries = [entry("babel", "2026-12-14", null)].map(e => ({ ...e, paintings: [{ artist: "Pieter Bruegel the Elder", title: "The Tower of Babel" }] }));
  assert.equal(paintingUsed(entries as any, { artist: "Bruegel", title: "the tower of babel" }).length, 1);
  assert.equal(paintingUsed(entries as any, { artist: "Bruegel", title: "The Census at Bethlehem" }).length, 0);
});

test("a ledger entry is derived from a rendered project; uploaded music must be named", () => {
  const project = { artist: "Jacques-Louis David", artwork_title: "Napoleon Crossing the Alps", music_filename: "music.mp3",
    package: { script: "This is a lie. Napoleon ordered it himself.", metadata: { title: "This Is a Lie." }, story: { hook_id: "hook-2" } },
    story: { brief: { hooks: [{ id: "hook-1", text: "first" }, { id: "hook-2", text: "This is a lie." }] } },
    story_format: { mode: "fixed", format_id: "story_behind" },
    reel: { paintings: [{ id: "p2", title: "Bonaparte Crossing the Alps", artist: "Paul Delaroche" }] },
    render: { filename: "final.mp4", rendered_at: "2026-12-16T21:11:42.306Z", duration_seconds: 45.2612, resolution: "1080x1920" } };
  assert.throws(() => entryFromProject(project, { slug: "napoleon" }), /pass --music/);
  const derived = entryFromProject({ ...project, music_source_name: "Candy Apple Town - National Sweetheart.mp3" }, { slug: "napoleon" });
  assert.deepEqual({ ...derived }, { slug: "napoleon", date: "2026-12-16", kind: "short", title: "This Is a Lie.",
    paintings: [{ artist: "Jacques-Louis David", title: "Napoleon Crossing the Alps" }, { artist: "Paul Delaroche", title: "Bonaparte Crossing the Alps" }],
    format: "story_behind", series: null, hook: "This is a lie.", music: "Candy Apple Town - National Sweetheart", duration_s: 45.26, words: 8,
    voice_file: null, output_dir: null, youtube_video_id: null, notes: null });
  assert.deepEqual(entryIssues(derived), []);
  assert.throws(() => entryFromProject({ ...project, render: null }, { slug: "x" }), /no validated render/);
});

test("start runs an isolated Studio in the workspace, reuses it, and stop ends only that server", { timeout: 180000 }, async () => {
  const home = temp("server");
  const dir = resolveWorkspace("cli-integration", { ARTMINDS_HOME: home });
  const env = { ...process.env, OLLAMA_URL: "http://127.0.0.1:9", OPENAI_API_KEY: "", GEMINI_API_KEY: "", GROQ_API_KEY: "" };
  const info: any = await startServer(dir, { settingsFrom: null, env });
  try {
    assert.equal(info.reused, false);
    assert.ok(fs.existsSync(path.join(dir, "data")) && fs.existsSync(path.join(dir, "notes.md")));
    const again: any = await startServer(dir, { settingsFrom: null, env });
    assert.equal(again.reused, true); assert.equal(again.pid, info.pid);
    const client = new StudioClient({ port: info.port });
    const created: any = await client.post("/api/projects", { artist: "Vincent van Gogh", artwork_title: "Starry Night Over the Rhône", requested_seconds: 40, image_rights_confirmed: true });
    const loaded: any = await client.get(`/api/projects/${created.id}`);
    assert.equal(loaded.artwork_title, "Starry Night Over the Rhône");
    assert.ok(fs.existsSync(path.join(dir, "data", "projects", created.id, "project.json")), "projects live in the workspace data directory");
    await assert.rejects(client.get("/api/projects/0123"), (error: any) => error.status >= 400);
  } finally {
    const stopped: any = await stopServer(dir);
    assert.equal(stopped.stopped, true, JSON.stringify(stopped));
  }
  assert.equal(processAlive(info.pid), false);
  assert.equal(readServerInfo(dir), null);
  assert.equal((await stopServer(dir)).stopped, false);
});

import { ReferenceError as RefError, resolveBrief, resolveClaims, resolveQuotes, resolveRegion, resolveScript } from "../tools/studio/lib/story-refs.mjs";
const pack = {
  regions: [{ region_id: "region-14", label: "Rider's face under the bicorne hat", box: {} }, { region_id: "region-1", label: "Rock carved with the name BONAPARTE", box: {} },
    { region_id: "region-2", label: "Rock carved with the name HANNIBAL", box: {} }, { region_id: "p2:region-1", label: "Rider's face", box: {} }, { region_id: "region-overview", label: "Full composition", box: null }],
  claims: [{ claim_id: "claim-fact-1", text: "David used a bust for the face." }],
  observations: [{ claim_id: "obs-3", text: "The rider turns his head to stare at the viewer." }],
  sources: [{ source_id: "src-1", title: "Napoleon Crossing the Alps", extract: "In reality the crossing had been made in fine weather.", conflicting: false },
    { source_id: "src-2", title: "Other", extract: "Bonaparte asked David to portray him “calm, mounted on a fiery steed”", conflicting: false }],
};

test("readable references resolve to the exact ids, painting 2 by prefix, and ambiguity is an error", () => {
  assert.equal(resolveRegion(pack, "rider's face under"), "region-14");
  assert.equal(resolveRegion(pack, "p2:Rider's face"), "p2:region-1");
  assert.equal(resolveRegion(pack, "region-1"), "region-1", "an id passes through");
  assert.throws(() => resolveRegion(pack, "Rock carved"), /ambiguous/);
  assert.throws(() => resolveRegion(pack, "Full composition"), /No region/, "regions without a box are not offered");
  assert.deepEqual(resolveClaims(pack, ["The rider turns", "claim-fact-1"]), ["obs-3", "claim-fact-1"]);
  assert.deepEqual(resolveQuotes(pack, ['Bonaparte asked David to portray him "calm, mounted on a fiery steed"']), [{ source_id: "src-2", quote: 'Bonaparte asked David to portray him "calm, mounted on a fiery steed"' }]);
  assert.throws(() => resolveQuotes(pack, ["a sentence no source contains"]), /word for word/);
});

test("a brief and a script are rewritten field by field, and every bad reference is reported at once", () => {
  const brief = resolveBrief(pack, { brief: { central_question: "q", hooks: [{ id: "hook-1", region: "Rider's face under", claims: ["The rider"], payoff_claims: ["David used"], quotes: ["In reality the crossing"] }] } });
  assert.deepEqual(brief.brief.hooks[0], { id: "hook-1", opening_region_id: "region-14", claim_ids: ["obs-3"], payoff_claim_ids: ["claim-fact-1"],
    source_refs: [{ source_id: "src-1", quote: "In reality the crossing" }] });
  const script = resolveScript(pack, { title: "t", beats: [{ role: "hook", excerpt: "x", region: "p2:Rider" }] });
  assert.deepEqual(script.beats[0], { claim_ids: [], role: "hook", excerpt: "x", region_id: "p2:region-1" });
  assert.throws(() => resolveScript(pack, { beats: [{ region: "nothing" }, { claims: ["nobody"] }] }), (error: any) => error instanceof RefError && /beats\[0\][\s\S]*beats\[1\]/.test(error.message));
});

test("kit renders use the app's render-button defaults: captions burned, kinetic for Shorts", () => {
  const shorts = renderOptions({ presentation: { shorts: { enabled: true } } });
  assert.deepEqual([shorts.burn_captions, shorts.caption_style, shorts.fps, shorts.use_music, shorts.render_profile], [true, "kinetic", 60, true, "final"]);
  assert.equal(renderOptions({}).caption_style, "cinematic");
  assert.equal(renderOptions({ caption_settings: { style: "boxed", size: "large" } }).caption_size, "large");
  assert.equal(renderOptions({ presentation: { shorts: { enabled: true } } }, { burn_captions: false }).burn_captions, false, "an explicit option wins");
});
