import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerExperimentApi } from "../experiment-api.js";
import { inputError } from "../studio-core.js";

async function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "experiment-http-"));
  const ids = ["a".repeat(32), "b".repeat(32)];
  for (const [index, id] of ids.entries()) {
    const folder = path.join(root, id); fs.mkdirSync(folder);
    const project = { id, revision: 1, artist: "Synthetic artist", artwork_title: "A synthetic scene", image_filename: "image.png", audio_filename: "audio.wav",
      package: { status: "editor_approved", script: `${index ? "Look at the brush." : "Follow the hand."} The same factual body follows.`,
        metadata: { title: "A gesture connects the scene" }, visual_beats: [{ start_seconds: 0, end_seconds: 30, x: .5, y: .5, zoom: 1 }] },
      render: { filename: "final.mp4", validated: true, duration_seconds: 30, narration_duration_seconds: 30, resolution: "1080x1920", fps: 30,
        profile: "final", captions_burned: false, music_used: false, outro_seconds: 0 }, outro_settings: { enabled: false, duration_seconds: 0 } };
    fs.writeFileSync(path.join(folder, "project.json"), JSON.stringify(project));
    fs.writeFileSync(path.join(folder, "image.png"), "same artwork fixture");
    fs.writeFileSync(path.join(folder, "audio.wav"), `audio fixture ${index}`);
    fs.writeFileSync(path.join(folder, "final.mp4"), `validated export fixture ${index}`);
  }
  const directory = (id: string) => { if (!ids.includes(id)) throw inputError("Project not found.", 404); return path.join(root, id); };
  const app = express(); app.use(express.json({ limit: "2mb" }));
  registerExperimentApi(app, { loadProject: id => JSON.parse(fs.readFileSync(path.join(directory(id), "project.json"), "utf8")), projectDirectory: directory, projectIds: () => ids });
  const server = await new Promise<any>(resolve => { const result = app.listen(0, "127.0.0.1", () => resolve(result)); });
  const base = `http://127.0.0.1:${server.address().port}`, prefix = (id = ids[0]) => `/api/projects/${id}/experiments`;
  const call = async (route: string, body?: any) => {
    const response = await fetch(base + route, { method: body === undefined ? "GET" : "POST", headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const capture = async (id = ids[0]) => { const result = await call(prefix(id) + "/capture", {}); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.manifest; };
  const row = (variantId: string, fields: any = {}) => ({ variant_id: variantId, platform: "youtube_shorts", publication_id: "publication-A", pair_id: "pair-A",
    published_at: "2026-11-01T00:00:00Z", observed_at: "2026-11-02T00:00:00Z", window: "24h", metric: "average_percentage_viewed", value: 125,
    unit: "percent", definition: "Reported average percentage viewed", numerator: null, denominator: null, denominator_definition: null,
    measurement: "reported", source: "Manual local fixture", ...fields });
  return { root, ids, base, prefix, directory, call, capture, row, close: async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true });
  } };
}

test("empty experiment state has no observations or invented metrics and captures actual export hashes", async () => {
  const item = await fixture();
  try {
    const before = await item.call(item.prefix());
    assert.equal(before.status, 200); assert.deepEqual(before.body.observations, []); assert.deepEqual(before.body.variants, []);
    assert.match(before.body.note, /No platform observations/);
    const first = await item.capture();
    assert.equal(first.assets.video, createHash("sha256").update("validated export fixture 0").digest("hex"));
    assert.deepEqual(first.assets.music, null);
    const current = await item.call(item.prefix()); assert.equal(current.body.variants.length, 1);
    const metadata = fs.readFileSync(path.join(item.directory(item.ids[0]), "project.json"));
    await item.capture(); assert.equal((await item.call(item.prefix())).body.variants.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(item.directory(item.ids[0]), "project.json")), metadata);
  } finally { await item.close(); }
});

test("manual imports retain nulls, preserve history on conflicts and export a round-trippable record", async () => {
  const item = await fixture();
  try {
    const variant = await item.capture();
    const rows = [item.row(variant.variant_id), item.row(variant.variant_id, { metric: "completion_rate", value: null })];
    const request = { format: "json", data: JSON.stringify(rows) };
    const first = await item.call(item.prefix() + "/import", request);
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.added, 2);
    assert.equal(first.body.observations.find((row: any) => row.metric === "completion_rate").value, null);
    const again = await item.call(item.prefix() + "/import", request);
    assert.equal(again.body.added, 0); assert.equal(again.body.duplicates, 2);
    const file = path.join(item.directory(item.ids[0]), "experiments", "observations.json"), before = fs.readFileSync(file);
    const conflict = await item.call(item.prefix() + "/import", { format: "json", data: JSON.stringify([item.row(variant.variant_id, { value: 150 })]) });
    assert.equal(conflict.status, 409); assert.deepEqual(fs.readFileSync(file), before);
    const exported = await item.call(item.prefix() + "/export");
    assert.equal(exported.body.observations.length, 2);
    const roundTrip = await item.call(item.prefix() + "/import", { format: "json", data: JSON.stringify(exported.body) });
    assert.equal(roundTrip.status, 200, JSON.stringify(roundTrip.body)); assert.equal(roundTrip.body.added, 0);
    assert.equal((await item.call(item.prefix())).body.observations.filter((row: any) => row.metric === "replay_rate").length, 0);
  } finally { await item.close(); }
});

test("unknown export identities and incomplete platform CSV require explicit mapping without overwriting results", async () => {
  const item = await fixture();
  try {
    const variant = await item.capture();
    const unknown = await item.call(item.prefix() + "/import", { format: "json", data: JSON.stringify([item.row("variant-" + "f".repeat(24))]) });
    assert.equal(unknown.status, 400); assert.equal(unknown.body.code, "mapping_required");
    const csv = await item.call(item.prefix() + "/import", { format: "csv", data: "Views\n9000\n" });
    assert.equal(csv.status, 400); assert.equal(csv.body.code, "mapping_required");
    const mapped = await item.call(item.prefix() + "/import", { format: "csv", data: "Views\n9000\n", mapping: { columns: { value: "Views" }, defaults: {
      variant_id: variant.variant_id, platform: "youtube_shorts", publication_id: "publication-raw", published_at: "2026-11-01T00:00:00Z",
      observed_at: "2026-11-02T00:00:00Z", window: "24h", metric: "raw_views", definition: "Raw plays", source: "Explicitly mapped fixture" } } });
    assert.equal(mapped.status, 200, JSON.stringify(mapped.body)); assert.equal(mapped.body.observations[0].metric, "raw_views");
    assert.equal(mapped.body.observations[0].denominator, null);
  } finally { await item.close(); }
});

test("cross-project captured variants can be compared while insufficient or confounded data selects no leader", async () => {
  const item = await fixture();
  try {
    const left = await item.capture(item.ids[0]), right = await item.capture(item.ids[1]);
    const state = await item.call(item.prefix()); assert.equal(state.body.variants.length, 2);
    const request = { left_variant_id: left.variant_id, right_variant_id: right.variant_id, variable: "hook", metric: "completion_rate", window: "24h", platform: "youtube_shorts" };
    const empty = await item.call(item.prefix() + "/compare", request);
    assert.equal(empty.status, 200); assert.equal(empty.body.status, "insufficient_data"); assert.equal(empty.body.winner, null); assert.equal(empty.body.observed_leader, null);
    const confounded = await item.call(item.prefix() + "/compare", { ...request, confounds: ["The audience differed."] });
    assert.equal(confounded.body.status, "confounded"); assert.equal(confounded.body.observed_leader, null);
    assert.equal(confounded.body.causal_claim, false);
    assert.match(confounded.body.heuristics.label, /Internal/);
  } finally { await item.close(); }
});

test("retention imports map real points to saved beat boundaries without inferring satisfaction", async () => {
  const item = await fixture();
  try {
    const variant = await item.capture();
    const curve = item.row(variant.variant_id, { metric: "retention_curve", value: null, series: [{ seconds: 0, percent: 100 }, { seconds: 10, percent: 80 }, { seconds: 20, percent: 90 }, { seconds: 30, percent: 60 }] });
    const imported = await item.call(item.prefix() + "/import", { format: "json", data: JSON.stringify([curve]) });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    const state = await item.call(item.prefix());
    assert.equal(state.body.diagnostics.length, 1); assert.equal(state.body.diagnostics[0].beats[0].change_percentage_points, -40);
    assert.match(state.body.diagnostics[0].interpretation, /confusion/);
  } finally { await item.close(); }
});

test("capture and import bounds reject stale exports and invalid routes without recreating missing projects", async () => {
  const item = await fixture();
  try {
    const file = path.join(item.directory(item.ids[0]), "project.json"), project = JSON.parse(fs.readFileSync(file, "utf8"));
    project.render = null; fs.writeFileSync(file, JSON.stringify(project));
    const rejected = await item.call(item.prefix() + "/capture", {}); assert.equal(rejected.status, 409);
    const oversized = await item.call(item.prefix() + "/import", { format: "json", data: "x".repeat(1024 * 1024 + 1) });
    assert.equal(oversized.status, 413);
    const unknown = await item.call("/api/projects/" + "f".repeat(32) + "/experiments"); assert.equal(unknown.status, 404);
    assert.ok(!fs.existsSync(path.join(item.root, "f".repeat(32))));
  } finally { await item.close(); }
});
