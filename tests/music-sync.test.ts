import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BEAT_SYNC, snapCutsToBeats } from "../app/static/beat-sync.js";
import { PAYOFF_DIP, buildSoundMix, soundPolicy } from "../sound-director.js";
import { applyShortsDraft, shortsPresetPresentation } from "../shorts-preset.js";
import { ensureMusicAnalysis, previewMusicBeats } from "../music-sync.js";
import { execute } from "../studio-runtime.js";

const beats = [
  { start_seconds: 0, end_seconds: 3, transition: "continuous" },
  { start_seconds: 3, end_seconds: 6, transition: "hard_cut" },
  { start_seconds: 6, end_seconds: 9, transition: "continuous" },
  { start_seconds: 9, end_seconds: 12, transition: "hard_cut" },
];
// "word" spans; a pause runs from 2.7 to 3.0 and another from 8.95 to 9.2.
const words = [{ start: 2.2, end: 2.7 }, { start: 3.0, end: 3.4 }, { start: 8.5, end: 8.95 }, { start: 9.2, end: 9.6 }];

test("a hard cut moves onto a near beat inside the same pause, never across or into a word", () => {
  const snapped = snapCutsToBeats(beats, [2.92, 6.05, 9.1], words);
  assert.deepEqual(snapped.moved, [{ index: 1, from_seconds: 3, to_seconds: 2.92 }, { index: 3, from_seconds: 9, to_seconds: 9.1 }]);
  assert.equal(snapped.beats[0].end_seconds, 2.92); assert.equal(snapped.beats[1].start_seconds, 2.92);
  assert.equal(snapped.beats[2].start_seconds, 6, "continuous transitions are not touched");
  assert.equal(beats[1].start_seconds, 3, "the input is not modified");
  assert.deepEqual(snapCutsToBeats(beats, [3.1], words).moved, [], "3.1 s lies inside a word");
  assert.deepEqual(snapCutsToBeats(beats, [2.65], words).moved, [], "moving to 2.65 s would cross the end of a word");
  assert.equal(snapCutsToBeats(beats, [2.9], words).moved.length, 1);
  assert.deepEqual(snapCutsToBeats(beats, [3 - BEAT_SYNC.windowSeconds - .01], words).moved, [], "at most 120 ms");
  assert.deepEqual(snapCutsToBeats([{ start_seconds: 0, end_seconds: .75 }, { start_seconds: .75, end_seconds: 3, transition: "hard_cut" }], [.66], []).moved, [], "shots stay at least 0.7 s");
  assert.deepEqual(snapCutsToBeats(beats, [], words).beats, beats.map(beat => ({ ...beat })), "no beats, no change");
});

test("music timing is off by default and part of the Shorts preset", () => {
  assert.equal(soundPolicy({}).music_sync, "off");
  assert.equal(soundPolicy({}, { music_sync: "beats" }).music_sync, "beats");
  assert.throws(() => soundPolicy({}, { music_sync: "tempo" }), /beat/);
  assert.equal(shortsPresetPresentation().sound.music_sync, "beats");
  assert.equal(applyShortsDraft({ format: "vertical", presentation: { sound: { music_sync: "off" } } }, "auto-draft").presentation.sound.music_sync, "off");
});

test("the mix dips before the payoff and closes on a beat for a loop; without music or sync nothing changes", () => {
  const input = (sound: any, musicAvailable = true, extra: any = {}) => buildSoundMix({ project: { presentation: { sound } }, narrationDuration: 20, totalDuration: 21.5,
    musicAvailable, musicInputIndex: 2, ...extra });
  const sync = { beats: [17, 18.5, 19.9, 20.4, 21], payoffStart: 15, loop: true, tempo_bpm: 120, confidence: .9, cutsMoved: [{ index: 3, from_seconds: 9, to_seconds: 9.1 }] };
  const plain = input({}), offWithSync = input({}, true, { musicSync: sync });
  assert.deepEqual(offWithSync.filters, plain.filters, "music timing off keeps the old mix");
  assert.deepEqual(input({ music_sync: "beats" }, false, { musicSync: sync }).filters, input({}, false).filters, "without music nothing changes");
  const synced = input({ music_sync: "beats" }, true, { musicSync: sync });
  const music = synced.filters.find(filter => filter.startsWith("[2:a]"))!;
  assert.match(music, new RegExp(`volume='pow\\(10,${PAYOFF_DIP.depth_db / 20}\\*min\\(clip\\(\\(t-14\\.4\\)/0\\.15,0,1\\),clip\\(\\(15\\.5-t\\)/0\\.5,0,1\\)\\)\\)':eval=frame`));
  assert.match(music, /afade=t=out:st=20\.4:d=1\.1/, "fade starts on the beat nearest one second before the end");
  assert.equal(synced.report.music_sync.applied, true);
  assert.deepEqual(synced.report.music_sync.payoff_dip, { start: 14.4, end: 15.5, depth_db: -4 });
  assert.equal(synced.report.music_sync.cuts_moved.length, 1);
  const noBeat = input({ music_sync: "beats" }, true, { musicSync: { ...sync, beats: [] } });
  assert.equal(noBeat.report.music_sync.applied, false);
  assert.deepEqual(noBeat.filters, plain.filters);
});

test("FFmpeg applies the payoff dip: the music is about 4 dB lower just before the payoff", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "music-sync-"));
  try {
    const voice = path.join(root, "voice.wav"), music = path.join(root, "music.wav"), output = path.join(root, "mix.wav");
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "6", voice]);
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", music]);
    const mix = buildSoundMix({ project: { presentation: { sound: { music_sync: "beats", music_gain: .2 } } }, narrationDuration: 6, totalDuration: 6, musicAvailable: true,
      musicInputIndex: 2, musicSync: { beats: [1, 2, 3, 4, 5], payoffStart: 4, loop: false } });
    await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-t", "6", "-i", "anullsrc=r=48000:cl=mono", "-i", voice, "-i", music,
      "-filter_complex", mix.filters.join(";"), "-map", "[aout]", "-c:a", "pcm_s16le", output]);
    const level = async (start: number, length: number) => {
      const { stderr } = await execute("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(start), "-t", String(length), "-i", output, "-af", "volumedetect", "-f", "null", "-"]);
      return Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)![1]);
    };
    const before = await level(2, .8), dip = await level(3.6, .3);
    assert.ok(Math.abs(before - dip - 4) < .6, `before ${before} dB, dip ${dip} dB`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the beat analysis is measured once per music file and shown to the preview only for those bytes", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "music-analysis-"));
  try {
    fs.writeFileSync(path.join(directory, "music.wav"), "first");
    let calls = 0;
    const deps = { projectDirectory: () => directory, engineAvailable: () => true, ffmpegPath: () => "ffmpeg",
      runEngine: async () => { calls++; return { engine: "numpy-onset-v1", tempo_bpm: 120, confidence: .9, reliable: true, beats: [.5, 1, 1.5, 2, 2.5] }; } };
    const project: any = { id: "p", music_filename: "music.wav", presentation: { sound: { music_sync: "beats" } } };
    const first = await ensureMusicAnalysis(project, deps);
    assert.equal(first.tempo_bpm, 120); assert.equal(first.reliable, true);
    await ensureMusicAnalysis(project, deps);
    assert.equal(calls, 1, "the same bytes are not measured twice");
    assert.deepEqual(previewMusicBeats(project, directory), [.5, 1, 1.5, 2, 2.5]);
    fs.writeFileSync(path.join(directory, "music.wav"), "second file");
    assert.equal(previewMusicBeats(project, directory), null, "replaced bytes are not used by the preview");
    await ensureMusicAnalysis(project, deps);
    assert.equal(calls, 2);
    assert.equal(previewMusicBeats({ ...project, presentation: {} }, directory), null, "music timing off");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
