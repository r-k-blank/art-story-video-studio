import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { planMotionSfx, motionSfxTrack, synthesizeMotionSfx, motionSfxMode, MOTION_SFX_LEVELS } from "../motion-sfx.js";
import { buildSoundMix, soundPolicy } from "../sound-director.js";
import { badgeIssues, headlineIssues, resolveHeadline, resolveShorts, shortsPresetPresentation, validateShortsSettings } from "../shorts-preset.js";
import { applyWholeReveal } from "../shorts-camera.js";
import { retentionLint } from "../retention-lint.js";
import { containZoom } from "../camera-director.js";
import { registerPresentationApi } from "../presentation-api.js";
import { captionSafeZone, emphasisTerms, phraseEmphasis, buildCaptionTimeline, kineticScale, KINETIC_POP, headlineLayout, headlineAt, estimateTextWidth, captionMetrics, HEADLINE_STYLE, KICKER_STYLE } from "../app/static/caption-layout.js";

const words = (text: string, start = 0, step = .4) => text.split(/\s+/).map((word, i) => ({ word, start: start + i * step, end: start + i * step + .3 }));
const beat = (start: number, end: number, extra: any = {}) => ({ start_seconds: start, end_seconds: end, x: .5, y: .5, zoom: 1.6, edit_instruction: "slow_push", ...extra });

test("camera sound effects are off by default and validated as a sound policy field", () => {
  assert.equal(soundPolicy({}).motion_sfx, "off");
  assert.equal(soundPolicy({}, { motion_sfx: "subtle" }).motion_sfx, "subtle");
  assert.throws(() => soundPolicy({}, { motion_sfx: "brush-foley" }), /camera sound effects/);
  assert.throws(() => motionSfxMode("loud"));
  assert.deepEqual(planMotionSfx({ beats: [beat(0, 4), beat(4, 8, { transition: "hard_cut" })], duration: 8, mode: "off" }), []);
});

test("sound effects follow cuts, long travels, the turn and the whole-painting reveal within a sparse budget", () => {
  const beats = [beat(0, 5), beat(5, 10, { transition: "hard_cut", x: .8 }), beat(10, 16, { edit_instruction: "guided_pan", x: .15, y: .3 }),
    beat(16, 22), beat(22, 26, { edit_instruction: "micro_push", transition: "hard_cut" }), beat(26, 30, { framing: "whole" })];
  const passages = [{ role: "hook", start: 0, end: 4 }, { role: "turn", start: 18, end: 24 }, { role: "payoff", start: 24, end: 30 }];
  const events = planMotionSfx({ beats, duration: 30, mode: "subtle", passages, loopEnding: true });
  const kinds = events.map(event => event.kind);
  assert.ok(kinds.includes("riser"), "the turn receives a riser");
  assert.ok(kinds.includes("shimmer"), "the whole-painting reveal receives a shimmer");
  assert.ok(events.length <= Math.round(30 / 60 * MOTION_SFX_LEVELS.subtle.per_minute) || events.length === 1);
  for (let i = 1; i < events.length; i++) assert.ok(events[i].peak_seconds - events[i - 1].peak_seconds >= MOTION_SFX_LEVELS.subtle.min_gap_seconds - 1e-9);
  for (const event of events) { assert.ok(event.gain_db <= MOTION_SFX_LEVELS.subtle.peak_db); assert.ok(event.reason.length > 3); }
  const turn = events.find(event => event.kind === "riser")!;
  assert.ok(Math.abs(turn.peak_seconds - 18) < 1e-6 && turn.start_seconds < 18, "the riser lands on the turn");
  const expressive = planMotionSfx({ beats, duration: 30, mode: "expressive", passages, loopEnding: true });
  assert.ok(expressive.length >= events.length);
});

test("synthesized sound effects are deterministic, stereo, timed and never louder than their level", () => {
  const events = planMotionSfx({ beats: [beat(0, 3), beat(3, 6, { transition: "hard_cut" }), beat(6, 10, { framing: "whole" })], duration: 10, mode: "expressive" });
  const first = motionSfxTrack(events, 11.5), second = motionSfxTrack(events, 11.5);
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.wav.toString("ascii", 0, 4), "RIFF"); assert.equal(first.wav.readUInt16LE(22), 2); assert.equal(first.wav.readUInt32LE(24), 48000);
  assert.equal(first.wav.readUInt32LE(40), Math.round(11.5 * 48000) * 4);
  const [left, right] = synthesizeMotionSfx(events, 11.5);
  const peak = Math.max(...events.map(event => 10 ** (event.gain_db / 20))) * Math.SQRT2 + 1e-3;
  let max = 0; for (let i = 0; i < left.length; i++) max = Math.max(max, Math.abs(left[i]), Math.abs(right[i]));
  assert.ok(max > 0 && max <= peak, `peak ${max} within ${peak}`);
  const firstStart = Math.round(events[0].start_seconds * 48000);
  assert.ok(firstStart > 0 && left.slice(0, firstStart).every(value => value === 0), "no sound before the first event");
  assert.ok(left.slice(firstStart, firstStart + 4800).some(value => value !== 0), "the first event sounds at its time");
});

test("a Spot it search window ticks every second from 1 s and the answer lands on an impact", () => {
  const beats = [beat(0, 4.6, { challenge: "search", zoom: 1, edit_instruction: "ambient_drift" }), beat(4.6, 9, { transition: "hard_cut", x: .3 }), beat(9, 14)];
  const events = planMotionSfx({ beats, duration: 14, mode: "subtle" });
  const ticks = events.filter(event => event.kind === "tick");
  assert.deepEqual(ticks.map(event => event.start_seconds), [1, 2, 3, 4]);
  assert.deepEqual(ticks.map(event => Math.sign(event.pan_from)), [1, -1, 1, -1], "tick and tock alternate");
  for (const tick of ticks) assert.equal(tick.gain_db, MOTION_SFX_LEVELS.subtle.peak_db - 5);
  const answer = events.find(event => event.reason === "Lands on the answer")!;
  assert.equal(answer.kind, "impact"); assert.equal(answer.start_seconds, 4.6);
  assert.ok(!events.some(event => event.kind === "whoosh" && Math.abs(event.peak_seconds - 4.6) < 1), "the answer impact replaces the cut's whoosh");
  // A window ending 0.2 s after a whole second does not tick on top of the answer.
  assert.deepEqual(planMotionSfx({ beats: [beat(0, 3.2, { challenge: "search" }), beat(3.2, 8)], duration: 8, mode: "subtle" })
    .filter(event => event.kind === "tick").map(event => event.start_seconds), [1, 2]);
  // Without a search window nothing ticks, and the plan is the same as before.
  const plain = planMotionSfx({ beats: beats.map(({ challenge, ...rest }: any) => rest), duration: 14, mode: "subtle" });
  assert.ok(!plain.some(event => event.kind === "tick" || event.reason === "Lands on the answer"));
  assert.equal(planMotionSfx({ beats, duration: 14, mode: "off" }).length, 0);
  const [left] = synthesizeMotionSfx(ticks, 5);
  const at = (seconds: number) => left.slice(Math.round(seconds * 48000), Math.round((seconds + .07) * 48000)).some(value => value !== 0);
  assert.ok(at(1) && at(2) && !at(1.5), "ticks sound only at their seconds");
});

test("the mix adds the synthesized track only when effects exist and records its provenance", () => {
  const project = { presentation: { sound: { motion_sfx: "subtle" } } };
  const report = { mode: "subtle", event_count: 2, sha256: "a".repeat(64), events: [] };
  const mix = buildSoundMix({ project, narrationDuration: 20, totalDuration: 21.5, musicAvailable: false, motionSfx: { input_index: 2, report } });
  assert.ok(mix.filters.join(";").includes("[2:a]aresample=48000,apad=whole_dur=21.5,atrim=0:21.5[motionsfx]"));
  assert.ok(mix.filters.at(-1)!.includes("[voice][motionsfx]amix=inputs=2"));
  assert.equal(mix.report.motion_sfx.event_count, 2);
  const off = buildSoundMix({ project: {}, narrationDuration: 20, totalDuration: 20, musicAvailable: false, motionSfx: { input_index: 2, report } });
  assert.ok(!off.filters.join(";").includes("motionsfx")); assert.equal(off.report.motion_sfx.event_count, 0);
  assert.throws(() => buildSoundMix({ project, narrationDuration: 20, totalDuration: 20, musicAvailable: false, motionSfx: { input_index: 9, report } }));
});

test("the on-screen headline is short, literal and free of clickbait", () => {
  assert.deepEqual(headlineIssues("Who is the man in the doorway?"), []);
  assert.ok(headlineIssues("Wow").length);
  assert.ok(headlineIssues("You won't believe this hidden painting detail").length);
  assert.ok(headlineIssues("The secret of the room").length);
  assert.ok(headlineIssues("WHO IS THE MAN").length);
  assert.ok(headlineIssues("Look at {\\pos(1,1)} this").length);
  assert.ok(headlineIssues("A headline that is much too long to read while scrolling on a phone").length);
});

test("Shorts settings are explicit and versioned; projects without them keep the old presentation", () => {
  assert.equal(resolveShorts({}).enabled, false);
  assert.equal(resolveHeadline({ audio_duration: 20 }), null);
  const preset = shortsPresetPresentation();
  assert.equal(preset.ending.mode, "loop"); assert.equal(preset.sound.motion_sfx, "subtle"); assert.equal(preset.captions.safe_zone.preset, "universal_vertical");
  assert.deepEqual(validateShortsSettings(preset.shorts), preset.shorts);
  for (const value of [{ enabled: "yes" }, { enabled: true, headline: { mode: "always" } }, { enabled: true, extra: 1 },
    { enabled: true, headline: { mode: "intro", text: "Shocking!!! You won't believe it" } }, { enabled: true, whole_painting: { reveal: true, backdrop: "neon" } }])
    assert.throws(() => validateShortsSettings(value));
});

test("the headline uses the editor's text or a short publishing title and ends after the hook sentence", () => {
  const project: any = { audio_duration: 30, presentation: shortsPresetPresentation(), package: { metadata: { title: "Nobody in this room expected him" } },
    captions: { words: words("Nobody in this room expected the man. Then the door opens slowly.") } };
  const fromTitle = resolveHeadline(project)!;
  assert.equal(fromTitle.text, "Nobody in this room expected him"); assert.equal(fromTitle.source, "publishing-title");
  assert.ok(Math.abs(fromTitle.end - (words("a b c d e f g")[6].end + .3)) < .011);
  project.presentation.shorts.headline = { mode: "until_turn", text: "Who is the man?" };
  const untilTurn = resolveHeadline(project, [{ role: "turn", start: 14 }])!;
  assert.equal(untilTurn.text, "Who is the man?"); assert.equal(untilTurn.end, 14);
  project.presentation.shorts.headline = { mode: "intro", text: null }; project.package.metadata.title = "A title that is far too long to be shown as a phone headline at all";
  assert.equal(resolveHeadline(project), null);
});

test("platform safe zones extend the presets without changing legacy layout", () => {
  for (const preset of ["universal_vertical", "youtube_shorts", "instagram_reels", "tiktok"]) {
    const zone = captionSafeZone({ preset }); assert.equal(zone.preset, preset); assert.ok(zone.bottom > zone.top);
  }
  assert.deepEqual(captionSafeZone(null), { preset: "legacy" });
  assert.throws(() => captionSafeZone({ preset: "facebook" }));
});

test("kinetic emphasis marks the artist, title and region nouns at most once per phrase and never function words", () => {
  const terms = emphasisTerms({ artist: "Pavel Fedotov", title: "The Major's Marriage Proposal", labels: ["bride in pink dress", "background figure"] });
  assert.ok(terms.has("fedotov") && terms.has("proposal") && terms.has("bride"));
  assert.ok(!terms.has("the") && !terms.has("figure") && !terms.has("background"));
  const timeline = buildCaptionTimeline({ words: words("Fedotov paints a bride. The bride turns away. Fedotov waits here.", 0, .7), width: 1080, height: 1920 });
  const marks = phraseEmphasis(timeline, terms);
  assert.equal(marks.length, timeline.length);
  const marked = marks.map((index, i) => index >= 0 ? timeline[i] : null).filter(Boolean) as any[];
  assert.ok(marked.length >= 1);
  for (let i = 1; i < marked.length; i++) assert.ok(marked[i].start - marked[i - 1].start >= 2.5);
  assert.equal(kineticScale(0), KINETIC_POP.fromScale); assert.equal(kineticScale(1), 1);
});

test("the headline layout fits the safe width on at most two lines and fades in and out", () => {
  const metrics = captionMetrics(1080, 1920, "medium", { preset: "universal_vertical" });
  const layout = headlineLayout("Who is the man in the doorway?", 1080, 1920, "medium", { preset: "universal_vertical" });
  assert.ok(layout.lines.length >= 1 && layout.lines.length <= 2);
  for (const line of layout.lines) assert.ok(estimateTextWidth(line.text, layout.fontSize) <= metrics.maxWidth + 1);
  assert.ok(layout.top >= 1920 * .15 - 1e-6);
  const headline = { start: 0, end: 3 };
  assert.equal(headlineAt(headline, 3.1), null); assert.ok(headlineAt(headline, 0)!.opacity === 0); assert.equal(headlineAt(headline, 1.5)!.opacity, 1);
});

test("a series badge rides above the headline as a kicker and changes nothing when absent", () => {
  assert.deepEqual(badgeIssues("Find it"), []); assert.deepEqual(badgeIssues("Under the Paint"), []);
  assert.ok(badgeIssues("A very long series name here").length); assert.ok(badgeIssues("Find it 🔍").length); assert.ok(badgeIssues("").length);
  const preset = shortsPresetPresentation();
  assert.ok(!("badge" in validateShortsSettings(preset.shorts)), "no badge unless the editor sets one");
  assert.deepEqual(validateShortsSettings({ ...preset.shorts, badge: { text: " Find it ", episode: 4 } }).badge, { text: "Find it", episode: 4 });
  for (const badge of [{ text: "Find it", episode: 0 }, { text: "Find it", episode: 2.5 }, { text: "Find it", extra: 1 }, { text: "#findit", episode: 1 }])
    assert.throws(() => validateShortsSettings({ ...preset.shorts, badge }));
  const project: any = { audio_duration: 30, presentation: preset, captions: { words: words("Find the fox. It is there.") } };
  project.presentation.shorts.headline = { mode: "intro", text: "Find the hunters' only fox" };
  assert.ok(!("kicker" in resolveHeadline(project)!));
  project.presentation.shorts.badge = { text: "Find it", episode: 4 };
  const headline = resolveHeadline(project)!;
  assert.equal(headline.kicker, "FIND IT · #4");
  project.presentation.shorts.badge = { text: "Find it", episode: null };
  assert.equal(resolveHeadline(project)!.kicker, "FIND IT");
  const zone = { preset: "universal_vertical" };
  const plain = headlineLayout(headline.text, 1080, 1920, "medium", zone), badged = headlineLayout(headline.text, 1080, 1920, "medium", zone, undefined, headline.kicker);
  assert.equal(plain.kicker, null);
  const metrics = captionMetrics(1080, 1920, "medium", zone), size = metrics.fontSize * HEADLINE_STYLE.sizeRatio * KICKER_STYLE.sizeRatio;
  assert.equal(badged.kicker!.top, plain.top); assert.equal(badged.kicker!.fontSize, size);
  assert.ok(Math.abs(badged.top - (plain.top + size * (1 + KICKER_STYLE.gapRatio))) < 1e-9, "the headline moves down by the kicker line");
  assert.deepEqual(badged.lines, plain.lines);
});

test("the whole-painting reveal is opt-in, never the opening and limited to the end of the clip", () => {
  const project: any = { format: "vertical", analysis: { result: { image_dimensions: { width: 1600, height: 1200 } } }, presentation: shortsPresetPresentation() };
  assert.equal(containZoom({ width: 1600, height: 1200 }, "vertical"), .421875);
  const beats = [beat(0, 6), beat(6, 14), beat(14, 30)];
  const result = applyWholeReveal(beats, project);
  assert.ok(result.applied);
  assert.equal(result.beats.filter(item => item.framing === "whole").length, 1);
  assert.notEqual(result.beats[0].framing, "whole");
  const whole = result.beats.at(-1);
  assert.ok(whole.end_seconds - whole.start_seconds <= 30 * .2 + 1e-6 && whole.end_seconds === 30);
  assert.equal(result.beats.at(-2).end_seconds, whole.start_seconds, "a long final shot is split without a gap");
  assert.equal(applyWholeReveal(beats, { ...project, presentation: {} }).applied, false);
  assert.equal(applyWholeReveal(beats, { ...project, analysis: { result: { image_dimensions: { width: 1080, height: 1920 } } } }).applied, false);
  assert.equal(applyWholeReveal([beat(0, 30)], project).applied, false);
  assert.ok(!applyWholeReveal(result.beats, { ...project, presentation: {} }).beats.some(item => item.framing === "whole"), "re-planning without the preset clears it");
});

test("retention checks flag a late start, a long hook, a silent tail, a long Short with music and missing captions", () => {
  const project: any = { artist: "Ilya Repin", artwork_title: "Unexpected", audio_duration: 75, music_filename: "music.wav",
    captions: { words: [...words("After a long and winding introduction about the many people in this crowded room.", .8, .45), ...words("The end.", 60, .4)] },
    package: { visual_beats: [beat(0, 40), beat(40, 75)] } };
  const report = retentionLint(project, { burnCaptions: false });
  const ids = report.findings.map(finding => finding.id);
  for (const id of ["first_word_late", "hook_sentence_long", "silent_tail", "content_id_risk", "captions_off", "ending_card", "static_stretch", "identity_not_spoken"]) assert.ok(ids.includes(id), id);
  assert.ok(report.findings.findIndex(f => f.severity === "info") > report.findings.findLastIndex(f => f.severity === "warning"), "warnings come first");
  assert.match(report.heuristic, /not platform rules/);
  const empty = retentionLint({});
  assert.ok(empty.insufficient.length >= 2); assert.equal(empty.summary.warnings, 0);
});

test("presentation API saves the Shorts preset and serves the lint and the camera sound preview", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-shorts-")), id = "b".repeat(32);
  let project: any = { id, revision: 1, audio_duration: 12, requested_seconds: 12, artist: "Synthetic artist", format: "vertical",
    package: { status: "editor_approved", script: "Look at the brush.", metadata: { title: "Why is the brush raised?" }, visual_beats: [beat(0, 4), beat(4, 8, { transition: "hard_cut" }), beat(8, 12)] },
    captions: { words: words("Look at the brush. It is raised.") } };
  const app = express(); app.use(express.json());
  registerPresentationApi(app, { loadProject: () => structuredClone(project), saveProject: p => { project = structuredClone(p); }, publicProject: p => p, projectDirectory: () => root });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${id}`;
  try {
    const preset = shortsPresetPresentation();
    const saved = await fetch(`${base}/presentation`, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shorts: preset.shorts, sound: { motion_sfx: "expressive" }, captions: preset.captions }) });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal(project.presentation.shorts.enabled, true); assert.equal(project.presentation.sound.motion_sfx, "expressive");
    const bad = await fetch(`${base}/presentation`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ shorts: { enabled: true, headline: { mode: "intro", text: "#viral" } } }) });
    assert.equal(bad.status, 400);
    const lint = await (await fetch(`${base}/retention-lint`)).json();
    assert.equal(lint.version, 1); assert.ok(Array.isArray(lint.findings));
    const plan = await (await fetch(`${base}/motion-sfx`)).json();
    assert.equal(plan.mode, "expressive"); assert.ok(plan.events.some((event: any) => event.kind === "whoosh"));
    const audio = await fetch(`${base}/motion-sfx/audio`);
    assert.equal(audio.status, 200); assert.equal(audio.headers.get("content-type"), "audio/wav");
    assert.equal(Buffer.from(await audio.arrayBuffer()).toString("ascii", 0, 4), "RIFF");
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(root, { recursive: true, force: true }); }
});
