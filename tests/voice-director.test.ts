import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVED_VOICE_PRESETS, compileVoiceDirection, JOSEFF_VOICE_ID } from "../voice-director.js";
import type { VoiceEngine, VoicePlan } from "../voice-provider.js";

const profiles = Object.entries(APPROVED_VOICE_PRESETS).map(([id, engine]) => ({ id, engine, label: id, description: id }));
function fixture(parts = ["Look closely at the hand.", "The studio links the three women.", "The brush reveals the artist's ambition."], engine: VoiceEngine = "indextts") {
  const text = parts.join("\n\n"), canonicalPlan: VoicePlan = { version: 2, mode: "manual", source: "manual", engine, note: "Native canonical fixture",
    paragraphs: parts.map((text, index) => ({ id: `p${index + 1}`, text, voice_id: JOSEFF_VOICE_ID, engine,
      preset: engine === "indextts" ? "index_calm" : "cosy_tense_subtle", seed: 450 + index, speed: 1, reason: "Native canonical fixture" })) };
  const beats = parts.map((excerpt, index) => ({ excerpt, role: index === 0 ? "hook" as const : index === parts.length - 1 ? "payoff" as const : "context" as const }));
  return { text, canonicalPlan, beats, profiles, catalog_sha256: "a".repeat(64) };
}

test("narrative direction preserves native canonical boundaries, text, voice, seeds and default speed", () => {
  const input = fixture(), before = structuredClone(input);
  const result = compileVoiceDirection({ ...input, intensity: "restrained" });
  assert.deepEqual(input, before);
  for (const [index, row] of result.plan.paragraphs.entries()) {
    const original = input.canonicalPlan.paragraphs[index];
    for (const field of ["id", "text", "voice_id", "seed", "speed", "engine"] as const) assert.equal(row[field], original[field]);
  }
  assert.deepEqual(result.plan.paragraphs.map(row => row.preset), ["index_tense_subtle", "index_calm", "index_calm"]);
  assert.equal(result.direction.story_alignment, "exact");
  assert.equal(result.direction.perceptual_approval, "requires-human-comparison");
});

test("without a chosen intensity the saved voice keeps its native calm delivery, pace and pause", () => {
  // The hook passage says "Look closely": any other intensity would add an accent here.
  const result = compileVoiceDirection(fixture());
  assert.equal(result.direction.intensity, "calm"); assert.equal(result.direction.speed, 1); assert.equal(result.direction.pause_ms, 200);
  assert.ok(result.plan.paragraphs.every(row => row.preset === "index_calm" && row.speed === 1));
  assert.ok(result.direction.passages.every(row => row.source === "baseline"));
});

test("a native passage spanning multiple story roles is not split and gives the payoff a calm delivery", () => {
  const input = fixture(["Look at the hand. It holds the brush that proves her role."]);
  input.beats = [{ role: "hook", excerpt: "Look at the hand." }, { role: "payoff", excerpt: "It holds the brush that proves her role." }];
  const result = compileVoiceDirection(input);
  assert.equal(result.plan.paragraphs.length, 1);
  assert.equal(result.plan.paragraphs[0].text, input.text);
  assert.equal(result.plan.paragraphs[0].preset, "index_calm");
  assert.deepEqual(result.direction.passages[0].roles, ["hook", "payoff"]);
});

test("Unicode and blank lines retain explicit UTF-16 offsets without rewriting or injected tags", () => {
  const input = fixture(["🎨 Adélaïde holds a brush.", "The student’s gaze crosses the studio.", "A painter, remembered."]);
  input.text = input.canonicalPlan.paragraphs.map(row => row.text).join("\n\n\n");
  const result = compileVoiceDirection(input);
  assert.equal(result.direction.offset_unit, "utf16");
  for (const passage of result.direction.passages) assert.equal(input.text.slice(passage.start, passage.end), result.plan.paragraphs.find(row => row.id === passage.paragraph_id)!.text);
  assert.equal(result.plan.paragraphs[0].text, "🎨 Adélaïde holds a brush.");
});

test("missing narrative beats produce an honest stable baseline", () => {
  const result = compileVoiceDirection({ ...fixture(), beats: undefined });
  assert.equal(result.direction.story_alignment, "unavailable");
  assert.ok(result.plan.paragraphs.every(row => row.preset === "index_calm"));
  assert.match(result.direction.notes.join(" "), /unavailable/);
});

test("stale, rewritten or out-of-order narrative excerpts cannot direct another approved script", () => {
  const input = { ...fixture(), intensity: "restrained" as const };
  assert.throws(() => compileVoiceDirection({ ...input, beats: [{ role: "hook", excerpt: "Look at a different hand." }] }), /no longer match/);
  assert.throws(() => compileVoiceDirection({ ...input, beats: [...input.beats].reverse() }), /no longer match/);
  assert.throws(() => compileVoiceDirection({ ...input, beats: [input.beats[0]] }), /do not cover/);
  assert.throws(() => compileVoiceDirection({ ...input, intensity: "clear", beats: [input.beats[0]] }), /choose calm intensity/);
});

test("a manually edited script can still use the native calm voice; old story beats are ignored, not applied", () => {
  // After the editor rewrites a sentence, the saved story beats no longer partition the script.
  const input = fixture(), staleBeats = [{ role: "hook" as const, excerpt: "Look closely at the old hand." }, ...input.beats.slice(1)];
  for (const beats of [staleBeats, [...input.beats].reverse(), [input.beats[0]]]) {
    for (const options of [{}, { intensity: "calm" as const }, { intensity: "clear" as const, profile_id: "calm_v1" }]) {
      const result = compileVoiceDirection({ ...input, ...options, beats });
      assert.ok(result.plan.paragraphs.every(row => row.preset === "index_calm"));
      assert.equal(result.direction.story_alignment, "unavailable"); assert.ok(result.direction.passages.every(row => row.roles.length === 0));
      assert.match(result.direction.notes.join(" "), /earlier version of this script/);
    }
  }
  // Malformed beats are still an error at any intensity.
  assert.throws(() => compileVoiceDirection({ ...input, beats: [{ role: "villain", excerpt: "x" }] as any }), /supported role/);
  assert.throws(() => compileVoiceDirection({ ...input, beats: "all" as any }), /beats are invalid/);
});

test("canonical row text changes and arbitrary row payload overrides are rejected", () => {
  const input = fixture();
  const changed = structuredClone(input); changed.canonicalPlan.paragraphs[0].text = changed.canonicalPlan.paragraphs[0].text.replace("closely", "carefully");
  assert.throws(() => compileVoiceDirection(changed), /exact approved text/);
  assert.throws(() => compileVoiceDirection({ ...input, overrides: [{ paragraph_id: "p1", preset: "index_calm", text: "New text." }] as any }), /existing canonical passage/);
  assert.throws(() => compileVoiceDirection({ ...input, overrides: [{ paragraph_id: "p1", preset: "index_calm", paragraphs: [] }] as any }), /existing canonical passage/);
});

test("negated threats and mere historical conflict never select anger or heightened threat", () => {
  for (const opening of ["There is no danger in this scene.", "The woman is not angry.", "The brush was never a threat."]) {
    const result = compileVoiceDirection({ ...fixture([opening, "The studio is quiet.", "Here is the painted detail."]), intensity: "clear" });
    assert.equal(result.plan.paragraphs[0].preset, "index_calm");
  }
  const conflict = compileVoiceDirection({ ...fixture(["The war ended a century before this portrait.", "History supplies the context.", "Her hand holds the brush."]), intensity: "clear" });
  assert.ok(conflict.plan.paragraphs.every(row => row.preset !== "cosy_angry" && row.preset !== "index_tense_clear"));
});

test("clear intensity requires an explicit choice and accents remain limited", () => {
  const parts = Array.from({ length: 12 }, (_, i) => `Look at the hidden detail number ${i + 1}.`), input = fixture(parts);
  input.beats = parts.map(excerpt => ({ role: "hook", excerpt }));
  const normal = compileVoiceDirection({ ...input, intensity: "restrained" }), clear = compileVoiceDirection({ ...input, intensity: "clear" });
  assert.equal(normal.plan.paragraphs.filter(row => row.preset === "index_tense_subtle").length, 4);
  assert.equal(clear.plan.paragraphs.filter(row => row.preset === "index_tense_clear").length, 4);
  assert.equal(compileVoiceDirection({ ...input, intensity: "calm" }).plan.paragraphs.filter(row => row.preset !== "index_calm").length, 0);
});

test("CosyVoice keeps its real available controls and anger requires a separate explicit performance choice", () => {
  const input = fixture(undefined, "cosyvoice"), result = compileVoiceDirection(input);
  assert.ok(result.plan.paragraphs.every(row => row.preset === "cosy_tense_subtle"));
  assert.match(result.direction.notes.join(" "), /no approved calm/);
  assert.throws(() => compileVoiceDirection({ ...input, profile_id: "calm_v1" }), /no native calm/);
  assert.throws(() => compileVoiceDirection({ ...input, overrides: [{ paragraph_id: "p1", preset: "cosy_angry" }] }), /explicit performed-anger/);
  assert.equal(compileVoiceDirection({ ...input, overrides: [{ paragraph_id: "p1", preset: "cosy_angry", performed_anger: true }] }).plan.paragraphs[0].preset, "cosy_angry");
});

test("mixed engines, foreign presets, duplicate overrides and large speed changes are rejected", () => {
  const input = fixture();
  for (const overrides of [
    [{ paragraph_id: "p1", preset: "cosy_tense_subtle" }], [{ paragraph_id: "p1", preset: "warm" }],
    [{ paragraph_id: "p1", preset: "index_calm", speed: 1.2 }],
    [{ paragraph_id: "p1", preset: "index_calm" }, { paragraph_id: "p1", preset: "index_tense_clear" }],
  ]) assert.throws(() => compileVoiceDirection({ ...input, overrides }), /existing canonical passage/);
  assert.equal(compileVoiceDirection({ ...input, overrides: [{ paragraph_id: "p1", preset: "index_calm", speed: 1.05 }] }).plan.paragraphs[0].speed, 1.05);
});

test("catalog changes and Joseff voice substitution fail before synthesis", () => {
  const input = fixture();
  assert.throws(() => compileVoiceDirection({ ...input, catalog_sha256: "unverified" }), /catalog changed/);
  assert.throws(() => compileVoiceDirection({ ...input, profiles: [...profiles.slice(1), { id: "invented", engine: "indextts", label: "Warm", description: "Unavailable" }] }), /catalog changed/);
  assert.throws(() => compileVoiceDirection({ ...input, profile_id: "not-a-version" }), /versioned/);
  const changed = structuredClone(input); changed.canonicalPlan.paragraphs.forEach(row => row.voice_id = "11111111-1111-4111-8111-111111111111");
  assert.throws(() => compileVoiceDirection({ ...changed, profile_id: "joseff_documentary_v1" }), /requires the saved Joseff/);
});

test("Unicode codepoint and passage limits are enforced without truncation", () => {
  assert.doesNotThrow(() => compileVoiceDirection(fixture(["🎨".repeat(2000)])));
  assert.throws(() => compileVoiceDirection(fixture(["🎨".repeat(2001)])), /complete approved text/);
  assert.throws(() => compileVoiceDirection(fixture(Array.from({ length: 25 }, () => "A detail."))), /complete approved text/);
});
