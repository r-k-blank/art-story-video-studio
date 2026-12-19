import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { coverTextIssues, crc32, defaultCoverText, keywordCoherence, packSlug, pinnedComment, platformCopy, publishChecklist, renderKey, writeZip } from "../publish-pack.js";
import { registerPublishApi } from "../publish-api.js";
import { loopLine, retentionLint } from "../retention-lint.js";
import { fingerprint } from "../studio-core.js";

const metadata = { title: "Why does Vermeer's milkmaid pour so slowly?", title_alternatives: ["A kitchen held still", "Vermeer's quiet kitchen"],
  description: "A thin stream of milk is the only thing moving in this room.\n\nLook at the bread, the light and the nail on the wall.\n\nThe Milkmaid by Johannes Vermeer.",
  hashtags: ["JohannesVermeer", "TheMilkmaid", "DutchGoldenAge", "ArtHistory"] };

/** Minimal ZIP reader: checks the end record, the central directory and every CRC. */
function readZip(file: string) {
  const data = fs.readFileSync(file), end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end > 0, "end of central directory");
  const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), offset = data.readUInt32LE(end + 16);
  assert.equal(offset + size, end);
  const entries: Record<string, Buffer> = {};
  let cursor = offset;
  for (let index = 0; index < count; index++) {
    assert.equal(data.readUInt32LE(cursor), 0x02014b50);
    const crc = data.readUInt32LE(cursor + 16), length = data.readUInt32LE(cursor + 24), nameLength = data.readUInt16LE(cursor + 28), local = data.readUInt32LE(cursor + 42);
    const name = data.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    assert.equal(data.readUInt32LE(local), 0x04034b50);
    assert.equal(data.readUInt16LE(local + 8), 0, "stored");
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28), body = data.subarray(start, start + length);
    assert.equal(crc32(body), crc, `CRC of ${name}`);
    entries[name] = body;
    cursor += 46 + nameLength;
  }
  return entries;
}

test("cover text is one to five plain words", () => {
  assert.deepEqual(coverTextIssues("The door"), []);
  assert.deepEqual(coverTextIssues("Look"), []);
  assert.ok(coverTextIssues("Who is waiting behind the door now").some(issue => /1–5 words/.test(issue)));
  assert.ok(coverTextIssues("You won't believe this").some(issue => /clickbait/.test(issue)));
  assert.ok(coverTextIssues("#art door").some(issue => /hashtags/.test(issue)));
  assert.ok(coverTextIssues("Extraordinary unbelievable architecture").some(issue => /32 characters/.test(issue)));
});

test("the default cover text is the headline, else the shortest title that fits", () => {
  assert.equal(defaultCoverText({ package: { metadata } }, { text: "Why so slow?" }), "Why so slow?");
  assert.equal(defaultCoverText({ package: { metadata } }, null), "A kitchen held still");
  assert.equal(defaultCoverText({ package: { metadata: { title: "A very long title that cannot fit on a cover at all" } } }, null), null);
});

test("each platform gets its own text and its own verdict", () => {
  const copy = platformCopy(metadata);
  assert.deepEqual(copy.map(entry => entry.platform), ["youtube_shorts", "instagram_reels", "tiktok"]);
  assert.ok(copy.every(entry => entry.ready));
  const [youtube, instagram, tiktok] = copy;
  assert.equal(youtube.fields.title, metadata.title);
  assert.match(youtube.fields.description, /#JohannesVermeer #TheMilkmaid #DutchGoldenAge #ArtHistory$/);
  assert.ok(instagram.fields.caption.startsWith("A thin stream of milk"));
  assert.ok(tiktok.fields.caption.startsWith(metadata.title));
  assert.ok(!tiktok.fields.caption.includes("Look at the bread"), "TikTok keeps the short first paragraph");
  // Too many tags and a long first line affect only the platforms they concern.
  const crowded = platformCopy({ ...metadata, description: `${"word ".repeat(30)}\n\nmore`, hashtags: ["A1", "B2", "C3", "D4", "E5", "F6"] });
  assert.equal(crowded[0].ready, true);
  assert.ok(crowded[1].issues.some(issue => /at most 5 hashtags/.test(issue)) && crowded[1].issues.some(issue => /first line/.test(issue)));
  assert.ok(crowded[2].issues.some(issue => /at most 5 hashtags/.test(issue)));
  assert.ok(platformCopy({}).every(entry => !entry.ready));
});

test("keyword coherence names the channels where the artist is missing", () => {
  const project = { artist: "Johannes Vermeer", artwork_title: "The Milkmaid", captions: { words: [{ word: "Vermeer's" }, { word: "kitchen" }] } };
  const full = keywordCoherence(project, metadata, { headline: "Why so slow?" });
  assert.equal(full.keyword, "vermeer"); assert.equal(full.consistent, true);
  const silent = keywordCoherence({ ...project, captions: { words: [{ word: "kitchen" }] } }, { ...metadata, hashtags: ["ArtHistory"] }, { burnCaptions: false });
  assert.equal(silent.consistent, false);
  assert.equal(silent.channels!.spoken, false); assert.equal(silent.channels!.hashtags, false);
  assert.match(silent.note, /spoken.*on screen.*hashtags/);
});

test("covers and packs belong to one render", () => {
  assert.equal(renderKey({}), null);
  assert.equal(renderKey({ render: { validated: true, render_id: "abc" } }), "abc");
  const legacy = { render: { validated: true, duration_seconds: 12, resolution: "1080x1920", camera_quality: { plan_hash: "p" } } };
  assert.equal(renderKey(legacy), renderKey(structuredClone(legacy)));
  assert.notEqual(renderKey(legacy), renderKey({ render: { ...legacy.render, duration_seconds: 13 } }));
  assert.equal(packSlug({ artist: "Johannes Vermeer", artwork_title: "The Milkmaid" }), "johannes-vermeer-the-milkmaid");
  assert.equal(packSlug({}), "art-story");
});

test("the checklist flags previews, Content ID, synthesized narration and missing rights", () => {
  const items = publishChecklist({ image_rights_confirmed: false, voice_manifest: {}, render: { profile: "preview", duration_seconds: 75, music_used: true } },
    { lintWarnings: 2, copyReady: { tiktok: false } });
  const ids = Object.fromEntries(items.map(item => [item.id, item.status]));
  assert.equal(ids.rights, "warning"); assert.equal(ids.final_quality, "warning"); assert.equal(ids.content_id, "warning");
  assert.equal(ids.ai_disclosure, "todo"); assert.equal(ids.copy_tiktok, "warning"); assert.equal(ids.retention, "info");
  assert.equal(ids.manual_publish, "info");
  const clean = publishChecklist({ image_rights_confirmed: true, render: { profile: "final", duration_seconds: 40, music_used: true, sound_mix_report: { review: { voice_auditioned: true, silent_video_reviewed: true } } } }, { coversCurrent: true });
  assert.ok(!clean.some(item => item.status === "warning"));
  assert.ok(!clean.some(item => item.id === "ai_disclosure" || item.id === "content_id"));
});

test("the ZIP writer stores files with valid CRCs and builds the manifest from them", async () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  const native = (zlib as any).crc32;
  try { (zlib as any).crc32 = undefined; assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926); assert.equal(crc32(Buffer.from("6789"), crc32(Buffer.from("12345"))), 0xcbf43926); }
  finally { (zlib as any).crc32 = native; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-zip-"));
  try {
    const video = path.join(root, "video.bin"); fs.writeFileSync(video, Buffer.alloc(300000, 7));
    const output = path.join(root, "pack.zip");
    const result = await writeZip(output, [{ name: "clip.mp4", file: video }, { name: "copy/tiktok.txt", data: Buffer.from("Caption") },
      { name: "pack.json", build: written => Buffer.from(JSON.stringify({ files: written })) }]);
    const entries = readZip(output);
    assert.deepEqual(Object.keys(entries), ["clip.mp4", "copy/tiktok.txt", "pack.json"]);
    assert.equal(entries["copy/tiktok.txt"].toString(), "Caption");
    assert.equal(entries["clip.mp4"].length, 300000);
    const manifest = JSON.parse(entries["pack.json"].toString());
    assert.equal(manifest.files[0].sha256, createHash("sha256").update(fs.readFileSync(video)).digest("hex"));
    assert.equal(result.bytes, fs.statSync(output).size);
    await assert.rejects(writeZip(path.join(root, "bad.zip"), [{ name: "../escape.txt", data: Buffer.from("x") }]), /Invalid pack entry/);
    await assert.rejects(writeZip(path.join(root, "bad.zip"), [{ name: "a.txt", data: Buffer.from("x") }, { name: "a.txt", data: Buffer.from("y") }]), /Invalid pack entry/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a Spot it challenge gets a pinned comment derived from its hook, every other project none", () => {
  const project: any = { story_format: { mode: "fixed", format_id: "spot_it" },
    story: { brief: { hooks: [{ id: "h1", family: "viewer_challenge", text: "Find the only fox these hunters caught. It is there.", opening_region_id: "region-9" },
      { id: "h2", family: "detail_reveal", text: "Look at the snow.", opening_region_id: "region-15" }] } },
    package: { story: { hook_id: "h1" } }, analysis: { result: { regions: [{ id: "region-9", label: "Fox on the first hunter's back" }] } } };
  assert.equal(pinnedComment(project), "How fast did you find the only fox these hunters caught? Reply with your time in seconds.");
  project.story.brief.hooks[0].text = "Somewhere here, one man is banging his head against a wall.";
  assert.equal(pinnedComment(project), "How fast did you spot the fox on the first hunter's back? Reply with your time in seconds.");
  assert.equal(pinnedComment({ ...project, package: { story: { hook_id: "h2" } } }), null, "not a challenge");
  assert.equal(pinnedComment({ ...project, story_format: { mode: "off" } }), null, "not the Spot it format");
  assert.equal(pinnedComment({}), null);
});

test("in a loop, the closing line should point back to the opening subject", () => {
  const base = { audio_duration: 10, presentation: { ending: { mode: "loop", duration_seconds: 1.5, channel: "ART MINDS" } },
    analysis: { result: { regions: [{ id: "door", label: "the open door", x: .1, y: .2, width: .2, height: .5 }] } } };
  const project = (script: string) => ({ ...base, package: { script, visual_beats: [{ start_seconds: 0, end_seconds: 5, region_id: "door", x: .2, y: .4, zoom: 1.6 }, { start_seconds: 5, end_seconds: 10, x: .6, y: .5, zoom: 1.4 }] } });
  assert.deepEqual(loopLine(project("Nobody looks at the door. A woman reads a letter. Now look at the door again.")).missing, false);
  const missing = retentionLint(project("Nobody looks at the door. A woman reads a letter. The letter changes everything."));
  assert.ok(missing.findings.some(f => f.id === "loop_line_missing" && /open door/.test(f.message)));
  const repeat = retentionLint(project("Nobody looks at the door. A woman reads a letter. Nobody looks at the door."));
  assert.ok(repeat.findings.some(f => f.id === "loop_line_repeats_hook" && f.severity === "warning"));
  const card = retentionLint({ ...project("Nobody looks at the door. The letter changes everything."), presentation: {} });
  assert.ok(!card.findings.some(f => f.id.startsWith("loop_line")), "only loop endings are checked");
});

test("publishing API makes covers for the current export and packs it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-publish-")), id = "c".repeat(32);
  const plan = JSON.stringify({ version: 5, beats: [] });
  fs.writeFileSync(path.join(root, "camera-plan.json"), plan);
  fs.writeFileSync(path.join(root, "final.mp4"), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(root, "captions.srt"), "1\n00:00:00,000 --> 00:00:01,000\nHello\n");
  fs.writeFileSync(path.join(root, "image.png"), Buffer.alloc(16));
  let project: any = { id, revision: 1, artist: "Johannes Vermeer", artwork_title: "The Milkmaid", image_filename: "image.png", image_rights_confirmed: true,
    audio_duration: 12, captions: { words: [{ word: "Vermeer", start: .1, end: .4 }] },
    package: { script: "Look at the milk. Vermeer keeps it moving.", metadata },
    render: { validated: true, render_id: "r1", filename: "final.mp4", resolution: "540x960", duration_seconds: 13.5, profile: "final", camera_quality: { plan_hash: fingerprint(plan) } } };
  const calls: string[][] = [];
  const runEngine = async (args: string[]) => {
    calls.push(args);
    const request = JSON.parse(fs.readFileSync(args[args.indexOf("--request") + 1], "utf8")), out = args[args.indexOf("--output-dir") + 1];
    for (const name of ["cover-hook.jpg", "cover-hook-text.jpg"]) fs.writeFileSync(path.join(out, name), Buffer.from([0xff, 0xd8, 0xff]));
    return { version: 1, engine: "cover-frames-v1", width: request.width, height: request.height, text: request.text, skipped: [{ id: "whole", reason: "No whole shot." }],
      candidates: [{ id: "hook", time_seconds: .6, filename: "cover-hook.jpg", text_filename: "cover-hook-text.jpg", legibility: { passed: true } }], note: "" };
  };
  const app = express(); app.use(express.json());
  registerPublishApi(app, { loadProject: () => structuredClone(project), saveProject: p => { project = structuredClone({ ...p, revision: p.revision + 1 }); }, projectDirectory: () => root, runEngine });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${id}`;
  const post = (url: string, body: any) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    let view = await (await fetch(`${base}/publishing`)).json();
    assert.equal(view.can_make_covers, true); assert.equal(view.covers, null); assert.equal(view.can_pack, true);
    assert.equal(view.cover_text, "A kitchen held still");
    assert.equal(view.copy.length, 3);
    assert.equal((await post(`${base}/covers`, { text: "Shocking secret revealed here" })).status, 400);
    const made = await post(`${base}/covers`, { text: "The milk" });
    assert.equal(made.status, 200, await made.clone().text());
    const request = calls[0];
    assert.equal(request[0], "cover-frames");
    assert.ok(fs.existsSync(path.join(root, "cover-hook-text.jpg")));
    assert.ok(!fs.readdirSync(root).some(name => name.startsWith("covers-")), "the scratch folder is removed");
    view = await (await fetch(`${base}/publishing`)).json();
    assert.equal(view.covers.text, "The milk"); assert.equal(view.covers.width, 1080); assert.equal(view.covers.height, 1920);
    assert.equal((await fetch(view.covers.candidates[0].text_url.replace(/^\/api\/projects\/c+/, base))).status, 200);
    const packed = await post(`${base}/publish-pack`, {});
    assert.equal(packed.status, 200, await packed.clone().text());
    const { pack } = await packed.json();
    const entries = readZip(path.join(root, "publish-pack.zip"));
    assert.deepEqual(Object.keys(entries).sort(), ["CHECKLIST.txt", "copy/instagram-reels.txt", "copy/tiktok.txt", "copy/youtube-shorts.txt",
      "covers/cover-hook-text.jpg", "covers/cover-hook.jpg", "johannes-vermeer-the-milkmaid.mp4", "johannes-vermeer-the-milkmaid.srt", "pack.json"]);
    const manifest = JSON.parse(entries["pack.json"].toString());
    assert.equal(manifest.files.length, 8);
    assert.ok(!JSON.stringify(manifest).includes(root.replace(/\\/g, "\\\\")) && !JSON.stringify(manifest).includes(root), "no local paths in the manifest");
    assert.match(entries["CHECKLIST.txt"].toString(), /Studio uploads nothing/);
    const download = await fetch(pack.url.replace(/^\/api\/projects\/c+/, base));
    assert.equal(download.status, 200);
    assert.match(download.headers.get("content-disposition") || "", /johannes-vermeer-the-milkmaid-publish-pack\.zip/);
    // A new export makes the covers and the pack stale.
    project.render = { ...project.render, render_id: "r2" };
    view = await (await fetch(`${base}/publishing`)).json();
    assert.equal(view.covers, null); assert.equal(view.pack, null);
    assert.equal((await fetch(pack.url.replace(/^\/api\/projects\/c+/, base))).status, 404);
    // A camera plan that changed after the export is refused.
    fs.writeFileSync(path.join(root, "camera-plan.json"), "{}");
    view = await (await fetch(`${base}/publishing`)).json();
    assert.equal(view.can_make_covers, false); assert.match(view.covers_reason, /no longer matches/);
    assert.equal((await post(`${base}/covers`, {})).status, 409);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(root, { recursive: true, force: true }); }
});
