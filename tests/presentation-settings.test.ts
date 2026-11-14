import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { resolveEnding, validateEndingSettings } from "../ending-configuration.js";
import { buildSoundMix, soundPolicy, validateSoundAccents, visualReviewSignature } from "../sound-director.js";
import { captionSafeZone, captionMetrics, buildCaptionTimeline, captionEvents, captionAt, keywordEvents } from "../app/static/caption-layout.js";

test("existing projects keep Art Minds three seconds or their explicit disabled ending", () => {
  assert.equal(resolveEnding({}).mode, "art_minds"); assert.equal(resolveEnding({}).duration_seconds, 3);
  assert.equal(resolveEnding({ outro_settings: { enabled: false } }).mode, "none");
  assert.equal(resolveEnding({}, { add_outro: false }).duration_seconds, 0);
  const saved = { presentation: { ending: { mode: "loop", duration_seconds: 1.5, channel: "ART MINDS" } } };
  assert.equal(resolveEnding(saved, { add_outro: true }).renderer.mode, "loop");
});
test("new endings append time after the narration and reject unsupported or unbounded values", () => {
  for (const mode of ["signature", "loop", "none"] as const) {
    const ending = resolveEnding({}, { ending: { mode, duration_seconds: 1.5 } });
    assert.equal(ending.duration_seconds, mode === "none" ? 0 : 1.5); assert.equal(ending.renderer.enabled, mode !== "none");
  }
  for (const value of [{ mode: "cut-voice" }, { mode: "loop", duration_seconds: .2 }, { mode: "signature", duration_seconds: Infinity }, { mode: "loop", duration_seconds: 4 }]) assert.throws(() => validateEndingSettings(value));
});
test("caption safe zones preserve legacy layout and shared preview/export phrase boundaries", () => {
  assert.deepEqual(captionMetrics(1080, 1920, "medium"), captionMetrics(1080, 1920, "medium", { preset: "legacy" }));
  const safe = { preset: "custom", top: .18, bottom: .24, sides: .16 }, metrics = captionMetrics(1080, 1920, "medium", safe);
  assert.equal(metrics.topMargin, 1920 * .18); assert.equal(metrics.marginH, 1080 * .16);
  const words = "Look closely at the small brush beside the figure.".split(/\s+/).map((word, i) => ({ word, start: i * .4, end: i * .4 + .3 }));
  const phrases = buildCaptionTimeline({ words, width: 1080, height: 1920, safeZone: safe });
  assert.deepEqual(phrases.flatMap(p => p.words).map(w => w.word), words.map(w => w.word));
  for (const event of captionEvents(phrases)) assert.deepEqual(captionAt(phrases, (event.start + event.end) / 2)?.lines, event.phrase.lines);
  assert.throws(() => captionSafeZone({ preset: "custom", top: .5, bottom: .2, sides: .1 }));
});
test("keyword overlays use sparse exact display words without changing captions or inventing missing words", () => {
  const words = [{ word: "Adélaïde", start: 1, end: 1.8 }, { word: "paints.", start: 2, end: 2.7 }, { word: "Brush", start: 12, end: 12.5 }];
  assert.deepEqual(keywordEvents({ keywords: ["Adélaïde", "Brush", "invented crown"], words, duration: 60 }).map(k => k.text), ["Adélaïde", "Brush"]);
  assert.equal(keywordEvents({ keywords: ["Adélaïde", "Brush"], words, duration: 30 }).length, 1);
  assert.deepEqual(keywordEvents({ keywords: ["aye day layd"], words, duration: 60 }), []);
});
test("MyVoice levels are preserved by default while explicit measured gain is bounded by peak headroom", () => {
  const project = { voice_manifest: { sha256: "x" } }, measurement = { input_i: "-20", input_tp: "-2" };
  const preserved = buildSoundMix({ project, measurement, narrationDuration: 30, totalDuration: 33, musicAvailable: false });
  assert.equal(preserved.report.voice.applied_gain_db, 0); assert.equal(preserved.report.voice.dynamic_loudness_passes, 0);
  assert.ok(!preserved.filters.join(";").includes("loudnorm=")); assert.ok(preserved.filters.join(";").includes("apad=whole_dur=33"));
  const adjusted = buildSoundMix({ project: { presentation: { sound: { voice_policy: "measured-gain" } } }, measurement,
    narrationDuration: 30, totalDuration: 30, musicAvailable: false });
  assert.equal(adjusted.report.voice.applied_gain_db, .5); assert.equal(adjusted.report.voice.target_reached_claimed, false);
  const silent = buildSoundMix({ project: {}, measurement: { input_i: "-inf", input_tp: "-inf" }, narrationDuration: 30, totalDuration: 30, musicAvailable: false });
  assert.equal(silent.report.voice.measured_input_lufs, null); assert.equal(silent.report.voice.applied_gain_db, 0);
});
test("sound review flags expire with different voice bytes or a changed visual script", () => {
  const p: any = { package: { script: "Look at the brush." }, presentation: { sound: { voice_auditioned: true, silent_video_reviewed: true } } };
  p.presentation.review = { voice_sha256: "same", visual_signature: visualReviewSignature(p, "image") };
  const current = () => buildSoundMix({ project: p, narrationDuration: 30, totalDuration: 30, musicAvailable: false, voiceSha256: "same", imageSha256: "image" }).report.review;
  assert.deepEqual(current(), { voice_auditioned: true, silent_video_reviewed: true }); p.package.script += " A changed sentence.";
  assert.equal(current().silent_video_reviewed, false);
  assert.equal(buildSoundMix({ project: p, narrationDuration: 30, totalDuration: 30, musicAvailable: false, voiceSha256: "other" }).report.review.voice_auditioned, false);
});
test("musical accents require permission, real source duration and a short quiet payoff excerpt", () => {
  const asset = { id: randomUUID(), role: "accent", rights_confirmed: true, duration_seconds: 2 };
  const p: any = { audio_duration: 30, presentation: { assets: [asset] } };
  const accent = { id: randomUUID(), asset_id: asset.id, start_seconds: 26, source_start_seconds: 0, duration_seconds: 1, gain_db: -18, kind: "musical-tone", enabled: true };
  assert.equal(validateSoundAccents([accent], p).length, 1);
  for (const change of [{ kind: "paintbrush-foley" }, { start_seconds: 5 }, { duration_seconds: 4 }, { gain_db: -2 }]) assert.throws(() => validateSoundAccents([{ ...accent, ...change }], p));
  asset.rights_confirmed = false; assert.throws(() => validateSoundAccents([accent], p), /permitted asset/);
  assert.throws(() => soundPolicy({}, { music_gain: .8 }));
});
