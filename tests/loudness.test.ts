import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MOBILE_LOUDNESS, buildSoundMix, exportLoudness, peakCeiling, soundPolicy } from "../sound-director.js";
import { applyShortsDraft, shortsPresetPresentation } from "../shorts-preset.js";
import { execute } from "../studio-runtime.js";

test("the custom level stays the default; the mobile preset fixes a measured gain towards −14 LUFS", () => {
  assert.equal(soundPolicy({}).loudness_preset, "custom");
  assert.equal(soundPolicy({ voice_manifest: {} }).voice_policy, "preserve-master", "older projects keep their policy");
  const mobile = soundPolicy({ voice_manifest: {} }, { loudness_preset: "mobile", voice_policy: "preserve-master", target_lufs: -18 });
  assert.equal(mobile.voice_policy, "measured-gain"); assert.equal(mobile.target_lufs, -14);
  assert.equal(peakCeiling(mobile), -1); assert.equal(peakCeiling(soundPolicy({})), -1.5);
  assert.throws(() => soundPolicy({}, { loudness_preset: "broadcast" }), /mobile loudness preset/);
  // The Shorts preset opts in; an explicit choice in a run snapshot is kept.
  assert.equal(shortsPresetPresentation().sound.loudness_preset, "mobile");
  assert.equal(applyShortsDraft({ format: "vertical", presentation: {} }, "auto-draft").presentation.sound.loudness_preset, "mobile");
  assert.equal(applyShortsDraft({ format: "vertical", presentation: { sound: { loudness_preset: "custom" } } }, "auto-draft").presentation.sound.loudness_preset, "custom");
});

test("the static voice gain respects the preset's peak ceiling and the mix limit", () => {
  const mobile = { presentation: { sound: { loudness_preset: "mobile" } } };
  const custom = { presentation: { sound: { voice_policy: "measured-gain" } } };
  const measurement = { input_i: "-18", input_tp: "-4" };
  const gain = (project: any, value = measurement) => buildSoundMix({ project, measurement: value, narrationDuration: 10, totalDuration: 10, musicAvailable: false }).report.voice.applied_gain_db;
  assert.equal(gain(mobile), 3, "bounded by the −1 dBTP ceiling");
  assert.equal(gain(custom), 2, "custom target −16 LUFS");
  assert.equal(gain(mobile, { input_i: "-30", input_tp: "-20" }), 6, "never more than +6 dB");
  const voiceOnly = buildSoundMix({ project: mobile, measurement, narrationDuration: 10, totalDuration: 10, musicAvailable: false });
  assert.match(voiceOnly.filters.at(-1)!, /^\[voice\]alimiter=limit=0\.841:level=false\[aout\]$/);
  assert.equal(voiceOnly.report.voice.true_peak_ceiling_db, -1);
  assert.equal(buildSoundMix({ project: custom, measurement, narrationDuration: 10, totalDuration: 10, musicAvailable: false }).filters.at(-1), "[voice]anull[aout]");
  assert.match(buildSoundMix({ project: custom, measurement, narrationDuration: 10, totalDuration: 10, musicAvailable: true }).filters.at(-1)!, /alimiter=limit=0\.95:/);
  assert.match(buildSoundMix({ project: mobile, measurement, narrationDuration: 10, totalDuration: 10, musicAvailable: true }).filters.at(-1)!, /alimiter=limit=0\.841:/);
});

test("the measured export is reported and a missed mobile target is a warning, never a claim", () => {
  const mobile = soundPolicy({}, { loudness_preset: "mobile" }), custom = soundPolicy({});
  const reached = exportLoudness(mobile, { input_i: "-14.4", input_tp: "-1.3", input_lra: "3.1" });
  assert.equal(reached.report.within_mobile_target, true); assert.equal(reached.warning, null);
  assert.equal(reached.report.integrated_lufs, -14.4); assert.equal(reached.report.loudness_range_lu, 3.1);
  const quiet = exportLoudness(mobile, { input_i: "-17.2", input_tp: "-6" });
  assert.equal(quiet.report.within_mobile_target, false); assert.match(quiet.warning!, /−17\.2 LUFS|-17\.2 LUFS/);
  assert.equal(exportLoudness(mobile, { input_i: "-14", input_tp: "-0.4" }).report.within_mobile_target, false, "a peak over the ceiling misses the target");
  assert.equal(exportLoudness(custom, { input_i: "-19", input_tp: "-3" }).warning, null, "a custom level is only reported");
  assert.equal(exportLoudness(mobile, null).report.measured, false);
});

test("a quiet voice mixed with the mobile preset measures about −14 LUFS under −1 dBTP", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loudness-")), voice = path.join(root, "voice.wav"), output = path.join(root, "mix.wav");
  const json = (stderr: string) => JSON.parse(stderr.slice(stderr.lastIndexOf("{"), stderr.lastIndexOf("}") + 1));
  const measure = async (file: string) => json((await execute("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "loudnorm=I=-14:TP=-1:LRA=11:print_format=json", "-f", "null", "-"])).stderr);
  try {
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=6", "-af", "volume=4dB", "-c:a", "pcm_s16le", voice]);
    // FFmpeg's sine peaks at −18 dBFS; +4 dB gives about −17 LUFS with a −14 dBTP peak.
    const before = await measure(voice);
    const project = { presentation: { sound: { loudness_preset: "mobile" } } };
    const mix = buildSoundMix({ project, measurement: before, narrationDuration: 6, totalDuration: 6, musicAvailable: false });
    assert.ok(mix.report.voice.applied_gain_db > 1);
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-t", "6", "-i", "anullsrc=r=48000:cl=mono", "-i", voice,
      "-filter_complex", mix.filters.join(";"), "-map", "[aout]", "-c:a", "pcm_s16le", output]);
    const after = exportLoudness(soundPolicy(project), await measure(output));
    assert.ok(Math.abs(after.report.integrated_lufs - MOBILE_LOUDNESS.target_lufs) <= 1, `measured ${after.report.integrated_lufs} LUFS`);
    assert.ok(after.report.true_peak_dbtp <= MOBILE_LOUDNESS.true_peak_db, `peak ${after.report.true_peak_dbtp} dBTP`);
    assert.equal(after.warning, null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
