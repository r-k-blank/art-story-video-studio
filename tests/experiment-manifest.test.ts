import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildExportManifest, captureExportManifest, compareVariants, experimentHash, mergeObservations,
  observationCsvTemplate, parseObservationImport, retentionDiagnostics, type ExperimentManifest } from "../experiment-manifest.js";
import { recordExperimentExport, readExperimentVariants, validateExperimentManifest } from "../experiment-api.js";

const NOW = new Date("2026-11-11T12:00:00.000Z");
const id = "a".repeat(32);
function project(hook = "Follow the hand.") {
  return { id, revision: 1, artist: "Synthetic artist", artwork_title: "Synthetic portrait", image_filename: "image.png", audio_filename: "voice.wav",
    audio_duration: 30, voice_take_id: "a194cd8c-5fd6-47e3-889d-cb7fd1176604", voice_manifest: { reference_sha256: "f".repeat(64) },
    package: { script: `${hook} The brush links the people.`, metadata: { title: "A gesture connects the scene", description: "Synthetic fixture" }, visual_beats: [
      { start_seconds: 0, end_seconds: 5, x: hook.startsWith("Follow") ? .25 : .35, y: .5, zoom: 2, region_id: "hand", edit_instruction: "slow_push" },
      { start_seconds: 5, end_seconds: 30, x: .5, y: .5, zoom: 1, region_id: "people", edit_instruction: "pull_back" },
    ] }, caption_settings: { size: "medium", position: "bottom" }, outro_settings: { enabled: false, duration_seconds: 0 },
    render: { filename: "final.mp4", validated: true, profile: "final", duration_seconds: 30, narration_duration_seconds: 30,
      resolution: "1080x1920", fps: 30, outro_seconds: 0, music_used: false, captions_burned: false } };
}
function manifest(hook = "Follow the hand."): ExperimentManifest {
  const value = project(hook);
  return buildExportManifest(value, { createdAt: "2026-11-01T00:00:00Z", artifactHashes: { image: "a".repeat(64), audio: experimentHash(hook), video: experimentHash([hook]) },
    voiceManifest: { request: { engine: "indextts", direction_mode: "manual", speed: 1, cleanup: false, seed: 123,
      paragraphs: [{ text: value.package.script, engine: "indextts", preset: "index_calm", seed: 7, speed: 1 }] } } });
}
function row(variant: ExperimentManifest, fields: any = {}): any {
  return { variant_id: variant.variant_id, platform: "youtube_shorts", publication_id: "publication-1", pair_id: "pair-1",
    published_at: "2026-11-01T00:00:00Z", observed_at: "2026-11-02T00:00:00Z", window: "24h", metric: "completion_rate", value: 60,
    definition: "The platform-reported share of started sessions that reached the end.", numerator: 600, denominator: 1000,
    denominator_definition: "Started sessions reported by the platform", measurement: "reported", source: "Manual platform export fixture", ...fields };
}
function importRows(rows: any[], variants: ExperimentManifest[]) {
  return parseObservationImport({ format: "json", data: JSON.stringify(rows) }, variants, NOW);
}
function observations(left: ExperimentManifest, right: ExperimentManifest) {
  return importRows(Array.from({ length: 3 }, (_, index) => [
    row(left, { publication_id: `left-${index}`, pair_id: `pair-${index}`, value: 70 + index, numerator: 700 + index * 10 }),
    row(right, { publication_id: `right-${index}`, pair_id: `pair-${index}`, value: 55 + index, numerator: 550 + index * 10 }),
  ]).flat(), [left, right]);
}
const compare = (left: ExperimentManifest, right: ExperimentManifest, rows: any[], fields: any = {}) => compareVariants([left, right], rows,
  { left_variant_id: left.variant_id, right_variant_id: right.variant_id, variable: "hook", metric: "completion_rate", window: "24h", platform: "youtube_shorts", ...fields });

test("manifest identities track production choices and actual bytes; unknowns remain explicit null", () => {
  const unknown = buildExportManifest(project());
  assert.equal(unknown.assets.video, null); assert.equal(unknown.story.reveal_seconds, null);
  assert.equal(unknown.voice.controls, null); assert.equal(unknown.story.hook_origin, "first-sentence");
  assert.match(unknown.notes.join(" "), /unknown/);
  const first = manifest(), changed = manifest("Look at the brush.");
  validateExperimentManifest(first);
  assert.notEqual(first.variant_id, changed.variant_id); assert.equal(first.controls.script_body, changed.controls.script_body);
  assert.equal(first.factors.voice, changed.factors.voice); assert.notEqual(first.factors.hook, changed.factors.hook);
  const again = buildExportManifest(project(), { createdAt: "2026-11-11T00:00:00Z", artifactHashes: first.assets,
    voiceManifest: { request: { engine: "indextts", direction_mode: "manual", speed: 1, cleanup: false, seed: 123,
      paragraphs: [{ text: project().package.script, engine: "indextts", preset: "index_calm", seed: 7, speed: 1 }] } } });
  assert.equal(first.variant_id, again.variant_id);
  const tampered = structuredClone(first); tampered.assets.video = "b".repeat(64);
  assert.throws(() => validateExperimentManifest(tampered), /changed/);
});

test("capturing an export hashes real local assets and preserves immutable variant history", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "experiment-capture-"));
  try {
    const value = project();
    for (const [filename, bytes] of [["image.png", "synthetic image"], ["voice.wav", "synthetic audio"], ["final.mp4", "validated video fixture bytes"]]) fs.writeFileSync(path.join(folder, filename), bytes);
    const first = await recordExperimentExport(value, folder);
    assert.equal(first.assets.video, createHash("sha256").update("validated video fixture bytes").digest("hex"));
    const captured = await captureExportManifest(value, folder);
    assert.equal(captured.variant_id, first.variant_id);
    const stored = fs.readFileSync(path.join(folder, "experiments", "variants", `${first.variant_id}.json`));
    await recordExperimentExport({ ...value, revision: 9 }, folder);
    assert.deepEqual(fs.readFileSync(path.join(folder, "experiments", "variants", `${first.variant_id}.json`)), stored);
    assert.equal(readExperimentVariants(folder).length, 1);
    fs.writeFileSync(path.join(folder, "final.mp4"), "a different validated video fixture");
    const second = await recordExperimentExport(value, folder);
    assert.notEqual(second.variant_id, first.variant_id); assert.equal(readExperimentVariants(folder).length, 2);
    await assert.rejects(captureExportManifest({ ...value, render: null }, folder), /Render and validate/);
    await assert.rejects(captureExportManifest({ ...value, audio_filename: "../escape.wav" }, folder), /invalid filename/);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test("missing metric values remain null and APV never manufactures completion or replay", () => {
  const value = manifest();
  const imported = importRows([row(value, { metric: "average_percentage_viewed", value: 135, numerator: null, denominator: null, denominator_definition: null }),
    row(value, { metric: "completion_rate", value: null, numerator: null, denominator: null, denominator_definition: null })], [value]);
  assert.equal(imported[0].value, 135); assert.equal(imported[1].value, null);
  assert.equal(imported[0].denominator, null); assert.equal(imported[0].formula, null);
  assert.equal(imported.length, 2); assert.ok(!imported.some(item => item.metric === "replay_rate"));
  assert.throws(() => importRows([row(value, { metric: "completion_rate", measurement: "derived", value: 135, numerator: null, denominator: null })], [value]), /numerator/);
});

test("derived rates require actual counts, an explicit denominator definition and a matching formula", () => {
  const value = manifest();
  const imported = importRows([row(value, { measurement: "derived", value: null, numerator: 27, denominator: 50 })], [value]);
  assert.equal(imported[0].value, 54); assert.equal(imported[0].formula, "numerator / denominator * 100");
  for (const fields of [{ denominator: 0 }, { denominator_definition: null }, { value: 52 }]) {
    assert.throws(() => importRows([row(value, { measurement: "derived", numerator: 27, denominator: 50, value: null, ...fields })], [value]));
  }
});

test("CSV mapping is explicit, preserves quoted definitions and cannot infer a missing export identity", () => {
  const value = manifest(), observation = row(value);
  const headers = observationCsvTemplate.trim().split(",");
  observation.definition = 'Reported rate, with a "quoted" definition\nand a second line';
  const cell = (item: any) => item == null ? "" : /[",\r\n]/.test(String(item)) ? `"${String(item).replace(/"/g, '""')}"` : String(item);
  const csv = "\uFEFF" + headers.join(",") + "\r\n" + headers.map(key => cell(observation[key])).join(",") + "\r\n";
  const imported = parseObservationImport({ format: "csv", data: csv }, [value], NOW);
  assert.equal(imported[0].definition, observation.definition);
  assert.throws(() => parseObservationImport({ format: "csv", data: 'Video,Views\nclip,12\n' }, [value], NOW), /variant_id/);
  const mapped = parseObservationImport({ format: "csv", data: 'Video,Views\nclip,12\n', mapping: { columns: { publication_id: "Video", value: "Views" },
    defaults: { variant_id: value.variant_id, platform: "youtube_shorts", published_at: observation.published_at, observed_at: observation.observed_at,
      window: "24h", metric: "raw_views", definition: "Raw plays as reported", source: "A manually checked CSV" } } }, [value], NOW);
  assert.equal(mapped[0].metric, "raw_views"); assert.equal(mapped[0].value, 12); assert.equal(mapped[0].denominator, null);
  assert.throws(() => parseObservationImport({ format: "csv", data: 'a,a\n1,2\n' }, [value], NOW), /distinct/);
  assert.throws(() => parseObservationImport({ format: "csv", data: 'a\n"unterminated' }, [value], NOW), /unterminated/);
});

test("JSON round trips preserve observations and duplicate imports never overwrite conflicting values", () => {
  const value = manifest(), first = importRows([row(value)], [value]);
  const again = parseObservationImport({ format: "json", data: JSON.stringify({ schema_version: 1, observations: first }) }, [value], new Date(NOW.getTime() + 1000));
  assert.equal(again[0].observation_id, first[0].observation_id);
  assert.deepEqual(mergeObservations(first, again).duplicates, 1);
  const before = JSON.stringify(first);
  const conflict = importRows([row(value, { value: 65 })], [value]);
  assert.throws(() => mergeObservations(first, conflict), /different value/);
  assert.equal(JSON.stringify(first), before);
});

test("24h, 72h and 7d snapshots remain separate and older imports do not replace later observations", () => {
  const value = manifest();
  const windows = importRows([row(value), row(value, { window: "72h", observed_at: "2026-11-04T00:00:00Z" }),
    row(value, { window: "7d", published_at: "2026-10-31T00:00:00Z", observed_at: "2026-11-07T00:00:00Z" })], [value]);
  assert.equal(new Set(windows.map(item => item.observation_id)).size, 3);
  const newer = importRows([row(value, { observed_at: "2026-11-02T03:00:00Z", value: 70 })], [value]);
  const older = importRows([row(value, { observed_at: "2026-11-02T01:00:00Z", value: 65 })], [value]);
  const merged = mergeObservations(newer, older).observations;
  assert.equal(merged.length, 2); assert.equal(merged.at(-1)!.value, 70);
  assert.throws(() => importRows([row(value, { observed_at: "1970-01-01T00:00:00Z" })], [value]), /times inconsistent/);
  assert.throws(() => importRows([row(value, { observed_at: "2026-11-20T00:00:00Z" })], [value]), /times inconsistent/);
  assert.throws(() => importRows([row(value, { published_at: "2026-02-31T00:00:00Z" })], [value]), /calendar/);
});

test("empty or insufficient observations cannot select a leader or causal winner", () => {
  const left = manifest(), right = manifest("Look at the brush.");
  for (const rows of [[], observations(left, right).slice(0, 2)]) {
    const result = compare(left, right, rows);
    assert.equal(result.status, "insufficient_data"); assert.equal(result.winner, null); assert.equal(result.observed_leader, null);
    assert.equal(result.causal_claim, false); assert.match(result.heuristics.label, /not platform rules/);
  }
});

test("controlled matched pairs produce only a descriptive leader, never a causal verdict", () => {
  const left = manifest(), right = manifest("Look at the brush."), rows = observations(left, right);
  const result = compare(left, right, rows);
  assert.equal(result.status, "comparable"); assert.equal(result.observed_leader, left.variant_id);
  assert.equal(result.winner, null); assert.equal(result.causal_claim, false); assert.equal(result.matched_pairs.length, 3);
  assert.equal(result.summary.mean_difference, 15);
  const inconsistent = structuredClone(rows); inconsistent[1].value = 90;
  assert.equal(compare(left, right, inconsistent).observed_leader, null);
});

test("multiple changed factors, incompatible definitions or reported confounds prevent preferred variants", () => {
  const left = manifest(), right = manifest("Look at the brush."), rows = observations(left, right);
  const changed = structuredClone(right); changed.factors.mix = experimentHash("different music");
  assert.equal(compare(left, changed, rows).status, "confounded");
  const incompatible = structuredClone(rows); incompatible[1].definition = "A different denominator meaning";
  assert.equal(compare(left, right, incompatible).status, "confounded");
  const reported = compare(left, right, rows, { confounds: ["Different publication audience"] });
  assert.equal(reported.status, "confounded"); assert.equal(reported.observed_leader, null);
});

test("raw views are not substituted for engaged exposure or missing rate denominators", () => {
  const left = manifest(), right = manifest("Look at the brush.");
  const raw = importRows(Array.from({ length: 3 }, (_, index) => [row(left, { metric: "raw_views", publication_id: `l${index}`, pair_id: `p${index}`, value: 10000, numerator: null, denominator: null, denominator_definition: null }),
    row(right, { metric: "raw_views", publication_id: `r${index}`, pair_id: `p${index}`, value: 5000, numerator: null, denominator: null, denominator_definition: null })]).flat(), [left, right]);
  const result = compare(left, right, raw, { metric: "raw_views" });
  assert.equal(result.status, "insufficient_data"); assert.equal(result.observed_leader, null);
  assert.match(result.reasons.join(" "), /not substituted/);
});

test("retention curves map reported points to beats without interpreting a spike as satisfaction", () => {
  const value = manifest();
  const [curve] = importRows([row(value, { metric: "retention_curve", value: null, numerator: null, denominator: null, denominator_definition: null,
    series: [{ seconds: 0, percent: 100 }, { seconds: 3, percent: 85 }, { seconds: 10, percent: 95 }, { seconds: 30, percent: 60 }] })], [value]);
  const result = retentionDiagnostics(value, curve);
  assert.equal(result.beats[0].change_percentage_points, -15); assert.match(result.interpretation, /confusion/);
  assert.match(result.interpretation, /not proof/);
  assert.throws(() => importRows([row(value, { metric: "retention_curve", value: null, series: [{ seconds: 31, percent: 50 }] })], [value]), /inside/);
});

test("import bounds and inherited property names cannot masquerade as supported metrics", () => {
  const value = manifest();
  for (const fields of [{ metric: "toString" }, { window: "constructor" }, { value: -1 }, { value: "NaN" }, { unit: "seconds" }, { publication_id: "x".repeat(201) }]) {
    assert.throws(() => importRows([row(value, fields)], [value]));
  }
  assert.throws(() => parseObservationImport({ format: "json", data: "x".repeat(1024 * 1024 + 1) }, [value]), /no larger/);
  assert.throws(() => importRows(Array(1001).fill(row(value)), [value]), /1–1,000/);
});

// The fixtures below use the structure the Studio really saves: hooks under
// story.brief.hooks, narrative beats in package.story and the mix report in render.
function narrativeProject() {
  const hookText = "Follow the hand. It never rests.";
  const beats = [
    { role: "hook", excerpt: hookText, region_id: "hand", claim_ids: ["claim-1"] },
    { role: "reward", excerpt: "The brush links the people.", region_id: "hand", claim_ids: ["claim-1"] },
    { role: "payoff", excerpt: "In the end the studio answers the question.", region_id: "people", claim_ids: ["claim-1"] },
  ];
  const script = beats.map(beat => beat.excerpt).join(" ");
  const words = script.split(/\s+/).map((word, index) => ({ word, start: 1 + index * .5, end: 1.4 + index * .5 }));
  const value: any = project();
  value.package.script = script;
  value.package.story = { brief_id: "b".repeat(64), hook_id: "hook-2", evidence_version: "e".repeat(64), narrative_beats: beats };
  value.story = { brief_id: "b".repeat(64), selected_hook_id: "hook-2", evidence_version: "e".repeat(64),
    brief: { hooks: [{ id: "hook-1", text: "Another opening." }, { id: "hook-2", text: hookText }, { id: "hook-3", text: "A third opening." }] } };
  value.captions = { method: "faster-whisper-script-align-v1", words };
  return { value, hookText, words };
}
function mixedProject(policy: any = {}, report: any = {}) {
  const { value } = narrativeProject();
  value.music_filename = "music.mp3"; value.render.music_used = true;
  value.render.sound_mix_report = { version: 1, policy: { voice_policy: "preserve-master", target_lufs: -16, music_gain: .12, music_during_ending: true,
    voice_auditioned: false, silent_video_reviewed: false, ...policy }, voice: { applied_gain_db: 0 }, music_used: true, accents: [], ...report };
  return value;
}

test("the selected story hook is recorded whole from the saved brief, not cut at its first sentence", () => {
  const { value, hookText } = narrativeProject();
  const saved = buildExportManifest(value);
  assert.equal(saved.story.hook_origin, "stored"); assert.equal(saved.story.hook_text, hookText);
  assert.equal(saved.controls.script_body, experimentHash(value.package.script.slice(hookText.length).trim()));
  // A hook from another brief, or one the script no longer starts with, is not trusted.
  const otherBrief = structuredClone(value); otherBrief.story.brief_id = "c".repeat(64);
  assert.equal(buildExportManifest(otherBrief).story.hook_origin, "first-sentence");
  const rewritten = structuredClone(value); rewritten.package.script = `A new opening. ${value.package.script}`;
  assert.equal(buildExportManifest(rewritten).story.hook_text, "A new opening.");
});

test("the reveal time is the aligned start of the payoff passage and stays unknown when the alignment is stale", () => {
  const { value, words } = narrativeProject();
  const saved = buildExportManifest(value);
  // Six hook words and five reward words precede the payoff.
  assert.equal(saved.story.reveal_seconds, words[11].start); assert.equal(saved.story.reveal_origin, "narrative-payoff-alignment");
  assert.notEqual(saved.factors.reveal, null);
  assert.doesNotMatch(saved.notes.join(" "), /No explicit reveal timestamp/);
  const manualCaptions = structuredClone(value); manualCaptions.captions.words = [];
  const editedScript = structuredClone(value); editedScript.captions.words[3].word = "Somebody";
  const noPayoff = structuredClone(value); noPayoff.package.story.narrative_beats.at(-1).role = "detail";
  for (const stale of [manualCaptions, editedScript, noPayoff]) {
    const result = buildExportManifest(stale);
    assert.equal(result.story.reveal_seconds, null); assert.equal(result.story.reveal_origin, "unavailable"); assert.equal(result.factors.reveal, null);
  }
});

test("the mix factor follows the sound actually rendered, not review flags or unused music settings", () => {
  const hashes = { music: "c".repeat(64) };
  const base = buildExportManifest(mixedProject(), { artifactHashes: hashes });
  assert.deepEqual(base.mix.settings, { voice_policy: "preserve-master", target_lufs: -16, music_gain: .12, music_during_ending: true, applied_voice_gain_db: 0, accents: [] });
  const louder = buildExportManifest(mixedProject({ music_gain: .2 }), { artifactHashes: hashes });
  const gained = buildExportManifest(mixedProject({ voice_policy: "measured-gain" }, { voice: { applied_gain_db: 2.5 } }), { artifactHashes: hashes });
  const accented = buildExportManifest(mixedProject({}, { accents: [{ id: "x", asset_id: "y", start_seconds: 20, duration_seconds: 1, gain_db: -18, kind: "musical-tone" }] }), { artifactHashes: hashes });
  for (const changed of [louder, gained, accented]) assert.notEqual(changed.factors.mix, base.factors.mix);
  const reviewed = buildExportManifest(mixedProject({ voice_auditioned: true, silent_video_reviewed: true }), { artifactHashes: hashes });
  assert.equal(reviewed.factors.mix, base.factors.mix, "listening attestations do not change the audio");
  // Without music in the export, a saved music level cannot distinguish two identical mixes.
  const silent = (gain: number) => { const value = mixedProject({ music_gain: gain }, { music_used: false }); value.render.music_used = false; return buildExportManifest(value); };
  assert.equal(silent(.12).factors.mix, silent(.2).factors.mix);
  // A mix-only comparison is recognised as a changed mix instead of "did not change".
  const left = buildExportManifest(mixedProject(), { artifactHashes: { ...hashes, video: "1".repeat(64) } });
  const right = buildExportManifest(mixedProject({ music_gain: .2 }), { artifactHashes: { ...hashes, video: "2".repeat(64) } });
  const result = compareVariants([left, right], [], { left_variant_id: left.variant_id, right_variant_id: right.variant_id, variable: "mix",
    metric: "completion_rate", window: "24h", platform: "youtube_shorts" });
  assert.doesNotMatch(result.confounds.join(" "), /mix did not change/);
});

test("platform metrics, Trial Reels and variant roles import without changing older rows", () => {
  const value = manifest();
  const imported = importRows([
    row(value, { metric: "reach", value: 1200, numerator: null, denominator: null, denominator_definition: null, trial_reel: true, variant_role: "variant", platform: "instagram_reels" }),
    row(value, { metric: "shares_per_reach", measurement: "derived", value: null, numerator: 36, denominator: 1200, denominator_definition: "Accounts reached", publication_id: "p2" }),
    row(value, { metric: "skip_rate", value: 41, numerator: null, denominator: null, denominator_definition: null, trial_reel: "false", publication_id: "p3" }),
    row(value, { publication_id: "p4" }),
  ], [value]);
  assert.equal(imported[0].trial_reel, true); assert.equal(imported[0].variant_role, "variant");
  assert.equal(imported[1].value, 3); assert.equal(imported[1].formula, "numerator / denominator * 100");
  assert.equal(imported[2].trial_reel, false);
  assert.ok(!("trial_reel" in imported[3]) && !("variant_role" in imported[3]), "rows without the new fields stay as before");
  assert.equal(imported[3].observation_id, importRows([row(value, { publication_id: "p4" })], [value])[0].observation_id, "observation identity is unchanged");
  assert.throws(() => importRows([row(value, { metric: "non_follower_reach_share", value: 140, numerator: null, denominator: null, denominator_definition: null })], [value]), /cannot exceed 100/);
  assert.throws(() => importRows([row(value, { trial_reel: "maybe" })], [value]), /trial_reel/);
  assert.throws(() => importRows([row(value, { variant_role: "winner" })], [value]), /variant_role/);
  assert.ok(observationCsvTemplate.trim().endsWith("trial_reel,variant_role"));
});

test("the on-screen headline is a recorded factor, and older exports without it stay comparable", () => {
  const base = project(), withHeadline = structuredClone(base), plain = structuredClone(base);
  (withHeadline.render as any).headline = { text: "Why is the hand raised?", start_seconds: 0, end_seconds: 3.2, source: "editor" };
  (plain.render as any).headline = null;
  const a = buildExportManifest(withHeadline, { createdAt: "2026-11-01T00:00:00Z" }), b = buildExportManifest(plain, { createdAt: "2026-11-01T00:00:00Z" });
  assert.notEqual(a.factors.headline, null); assert.notEqual(b.factors.headline, null); assert.notEqual(a.factors.headline, b.factors.headline);
  assert.equal(buildExportManifest(base, { createdAt: "2026-11-01T00:00:00Z" }).factors.headline, null, "a render that did not record a headline leaves it unknown");
  // Older manifests have no headline factor at all; that is not a missing control.
  const left = manifest(), right = manifest("Look at the brush.");
  delete (left.factors as any).headline; delete (right.factors as any).headline;
  const result = compareVariants([left, right], observations(left, right), { left_variant_id: left.variant_id, right_variant_id: right.variant_id,
    variable: "hook", metric: "completion_rate", window: "24h", platform: "youtube_shorts" });
  assert.ok(!(result.missing || []).some((item: string) => /headline/.test(item)));
});
