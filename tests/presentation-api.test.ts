import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerPresentationApi, inspectPresentationAssets } from "../presentation-api.js";
import { buildSoundMix } from "../sound-director.js";
import { execute } from "../studio-runtime.js";
function wav(seconds = 2, frequency = 180) {
  const rate = 16000, frames = rate * seconds, data = Buffer.alloc(44 + frames * 2);
  data.write("RIFF"); data.writeUInt32LE(36 + frames * 2, 4); data.write("WAVEfmt ", 8); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) data.writeInt16LE(Math.round(1500 * Math.sin(i * 2 * Math.PI * frequency / rate)), 44 + i * 2);
  return data;
}
async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-presentation-")), id = "a".repeat(32);
  let project: any = { id, revision: 1, requested_seconds: 30, audio_duration: 30, artist: "Synthetic artist", image_filename: "image.png", audio_filename: "audio.wav", music_filename: "music.wav",
    package: { status: "editor_approved", script: "Look at the brush.", visual_beats: [] }, render: { validated: true }, captions: { words: [] } };
  fs.writeFileSync(path.join(root, "image.png"), "synthetic image bytes"); fs.writeFileSync(path.join(root, "audio.wav"), wav(3)); fs.writeFileSync(path.join(root, "music.wav"), wav(2, 440));
  fs.writeFileSync(path.join(root, "final.mp4"), "previous export sentinel");
  const originalVoice = fs.readFileSync(path.join(root, "audio.wav")), app = express(); app.use(express.json());
  registerPresentationApi(app, { loadProject: request => { assert.equal(request, id); return structuredClone(project); }, saveProject: p => { project = structuredClone(p); project.revision++; }, publicProject: p => p, projectDirectory: () => root });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const server = app.listen(0, "127.0.0.1", () => resolve(server)); });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${id}/presentation`;
  const call = async (suffix = "", body?: any, method?: string) => {
    const response = await fetch(base + suffix, { method: method || (body === undefined ? "GET" : "PUT"),
      headers: body === undefined || body instanceof FormData ? undefined : { "Content-Type": "application/json" }, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const upload = async (rights = true) => { const form = new FormData(); form.append("file", new Blob([wav()]), "Neutral musical tone.wav"); form.append("rights_confirmed", String(rights)); form.append("license", "Synthetic fixture permission"); return call("/assets", form, "POST"); };
  return { root, id, call, upload, get project() { return structuredClone(project); }, originalVoice, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); } };
}
test("presentation defaults preserve old endings and settings edits retain voice, script and old exports", async () => {
  const f = await fixture(); try {
    const initial = await f.call(); assert.equal(initial.status, 200); assert.equal(initial.body.ending.duration_seconds, 3); assert.deepEqual(initial.body.assets, []);
    const result = await f.call("", { ending: { mode: "loop", duration_seconds: 1.5, channel: "ART MINDS" }, captions: { safe_zone: { preset: "custom", top: .18, bottom: .25, sides: .12 }, keywords: ["brush"] } });
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.equal(result.body.render, null); assert.equal(result.body.package.status, "editor_approved");
    assert.equal(result.body.audio_filename, "audio.wav"); assert.deepEqual(fs.readFileSync(path.join(f.root, "audio.wav")), f.originalVoice);
    assert.equal(fs.readFileSync(path.join(f.root, "final.mp4"), "utf8"), "previous export sentinel");
  } finally { await f.close(); }
});
test("music provenance records real file bytes, stays unknown when absent and expires after file changes", async () => {
  const f = await fixture(); try {
    const unknown = await inspectPresentationAssets(f.project, f.root, { useMusic: true }); assert.equal(unknown.music.provenance.rights_confirmed, null); assert.ok(unknown.warnings.length);
    const saved = await f.call("", { music_provenance: { rights_confirmed: true, source_url: "https://example.org/own-permission", license: "Original fixture", attribution: null } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const checked = await inspectPresentationAssets(f.project, f.root, { useMusic: true }); assert.equal(checked.music.provenance.rights_confirmed, true);
    assert.equal(checked.music.sha256, createHash("sha256").update(fs.readFileSync(path.join(f.root, "music.wav"))).digest("hex"));
    fs.writeFileSync(path.join(f.root, "music.wav"), wav(2, 600)); await assert.rejects(inspectPresentationAssets(f.project, f.root, { useMusic: true }), /changed after/);
    fs.unlinkSync(path.join(f.root, "music.wav")); const missing = await inspectPresentationAssets(f.project, f.root, { useMusic: true }); assert.equal(missing.music, null); assert.match(missing.warnings[0], /unavailable/);
  } finally { await f.close(); }
});
test("sound assets require permission and full decode, then immutable hash checks protect scheduled accents", async () => {
  const f = await fixture(); try {
    const no = await f.upload(false); assert.equal(no.status, 400); assert.equal(fs.readdirSync(f.root).filter(file => file.startsWith("sound-asset-")).length, 0);
    const yes = await f.upload(); assert.equal(yes.status, 200, JSON.stringify(yes.body)); const asset = yes.body.asset;
    assert.equal(asset.duration_seconds, 2); assert.equal(asset.rights_confirmed, true);
    const accent = { id: randomUUID(), asset_id: asset.id, start_seconds: 25, source_start_seconds: 0, duration_seconds: 1, gain_db: -18, kind: "musical-tone", enabled: true };
    const saved = await f.call("", { accents: [accent] }); assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const checked = await inspectPresentationAssets(f.project, f.root); assert.equal(checked.accents.length, 1);
    fs.writeFileSync(path.join(f.root, asset.filename), wav(2, 700)); await assert.rejects(inspectPresentationAssets(f.project, f.root), /changed after approval/);
    assert.deepEqual(fs.readFileSync(path.join(f.root, "audio.wav")), f.originalVoice); assert.ok(!fs.readdirSync(f.root).some(name => name.startsWith(".sound-upload-")));
  } finally { await f.close(); }
});
test("invalid safe zones, unsupported Foley and unknown asset identities never alter saved choices", async () => {
  const f = await fixture(); try {
    const before = f.project;
    for (const value of [{ ending: { mode: "truncate" } }, { captions: { safe_zone: { preset: "custom", top: 2, bottom: .2, sides: .1 } } },
      { sound: { music_gain: .8 } }, { accents: [{ id: randomUUID(), asset_id: randomUUID(), start_seconds: 25, duration_seconds: 1, gain_db: -18, kind: "paintbrush-foley", enabled: true }] }]) {
      const response = await f.call("", value); assert.equal(response.status, 400, JSON.stringify(response.body)); assert.deepEqual(f.project, before);
    }
  } finally { await f.close(); }
});
test("real FFmpeg mix preserves the master and includes a silent added ending when chosen", async () => {
  const f = await fixture(); try {
    const asset = (await f.upload()).body.asset;
    const accent = { id: randomUUID(), asset_id: asset.id, start_seconds: 2, source_start_seconds: 0, duration_seconds: .6, gain_db: -18, kind: "musical-tone", enabled: true };
    const p = f.project; p.audio_duration = 3; p.voice_manifest = { sha256: "fixture" }; p.presentation = { assets: [asset], sound: { voice_policy: "preserve-master", music_during_ending: false }, accents: [accent] };
    const checked = await inspectPresentationAssets(p, f.root, { useMusic: true });
    const mix = buildSoundMix({ project: p, narrationDuration: 3, totalDuration: 4.5, musicAvailable: true, accents: [{ ...accent, input_index: 3 }] });
    const output = path.join(f.root, "mix.wav");
    await execute("ffmpeg", ["-y", "-v", "error", "-i", path.join(f.root, "audio.wav"), "-i", path.join(f.root, "audio.wav"), "-stream_loop", "-1", "-i", checked.music.path,
      "-i", checked.accents[0].path, "-filter_complex", mix.filters.join(";"), "-map", "[aout]", "-c:a", "pcm_s16le", output]);
    const probe = await execute("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", output]);
    assert.ok(Math.abs(Number(JSON.parse(probe.stdout).format.duration) - 4.5) < .01);
    assert.ok(fs.readFileSync(output).subarray(-1600).every(value => value === 0));
    assert.deepEqual(fs.readFileSync(path.join(f.root, "audio.wav")), f.originalVoice);
    assert.equal(mix.report.voice.dynamic_loudness_passes, 0); assert.equal(mix.report.accent_count, 1);
  } finally { await f.close(); }
});
