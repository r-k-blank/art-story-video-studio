import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DIM_STYLE, activeLayers, dimAmount, indicatorEnvelope, labelBox, loupeGeometry, polylinePrefix, ringGeometry, splitState, timerGeometry, timerState } from "../app/static/visual-layers.js";
import { ensureVisualLayers, labelIssues, normalizeVisualLayers, rendererLayers, resolveVisual, validateVisualSettings, visualLayersDocument } from "../visual-language.js";
import { applyShortsDraft, shortsPresetPresentation } from "../shorts-preset.js";
import { retentionLint } from "../retention-lint.js";

const close = (actual: number, expected: number, digits = 2) => assert.ok(Math.abs(actual - expected) < 10 ** -digits / 2, `${actual} ≠ ${expected}`);

test("indicator and split timing and geometry match the engine (same literals as test_visual_layers.py)", () => {
  const envelope = indicatorEnvelope({ start_seconds: 1, end_seconds: 3 }, 1.2)!;
  close(envelope.draw, .5, 6); close(envelope.alpha, 1, 6);
  close(indicatorEnvelope({ start_seconds: 1, end_seconds: 3 }, 2.9)!.alpha, .4, 6);
  assert.equal(indicatorEnvelope({ start_seconds: 1, end_seconds: 3 }, 3), null);
  const ring = ringGeometry({ x: 100, y: 200, w: 50, h: 80 }, 1080);
  close(ring.rx, 41.71); close(ring.ry, 58.96); assert.equal(ring.thickness, 5);
  const box = labelBox({ x: 100, y: 200, w: 50, h: 80 }, "above", 120, 37, 1080);
  close(box.x, 48.35); close(box.y, 121.36);
  const loupe = loupeGeometry("upper-right", 1080, 1920, .11);
  close(loupe.cx, 777.6); close(loupe.cy, 614.4); assert.equal(loupe.border, 6);
  const split = splitState({ start_seconds: 10, end_seconds: 14 }, 10.175)!;
  close(split.offset, .5, 6); close(split.push, 1.00175, 6);
  assert.deepEqual(polylinePrefix([[0, 0], [10, 0], [10, 10]], .75), [[0, 0], [10, 0], [10, 5]]);
  // A split hides indicators; a turned-off indicator is never drawn.
  const layers = { indicators: [{ start_seconds: 0, end_seconds: 2 }, { start_seconds: 5, end_seconds: 7, enabled: false }], splits: [{ start_seconds: 1, end_seconds: 4 }] };
  assert.equal(activeLayers(layers, 1.5).indicators.length, 0);
  assert.ok(activeLayers(layers, 1.5).split);
  assert.equal(activeLayers(layers, .5).indicators.length, 1);
  assert.equal(activeLayers(layers, 6).indicators.length, 0);
});

test("visual settings are off by default, validated, and switched on by the Shorts preset", () => {
  assert.deepEqual(resolveVisual({}), { version: 1, indicators: "off", split_screen: "off", parallax: "off", disabled: [] });
  assert.throws(() => validateVisualSettings({ indicators: "always" }), /visual indicators/);
  assert.throws(() => validateVisualSettings({ parallax: "on" }), /parallax/);
  assert.throws(() => validateVisualSettings({ disabled: ["../x"] }), /turned-off/);
  assert.throws(() => validateVisualSettings({ colour: "red" }), /unsupported/);
  assert.equal(validateVisualSettings({ indicators: "auto", disabled: ["ind-0123456789ab", "ind-0123456789ab"] }).disabled.length, 1);
  const preset = shortsPresetPresentation().visual;
  assert.deepEqual([preset.indicators, preset.split_screen, preset.parallax], ["auto", "auto", "off"], "parallax stays an explicit experiment");
  const kept = applyShortsDraft({ format: "vertical", presentation: { visual: { version: 1, indicators: "off", split_screen: "off", parallax: "off", disabled: [] } } }, "auto-draft");
  assert.equal(kept.presentation.visual.indicators, "off", "an explicit choice in the snapshot is kept");
});

test("a label needs words from its region or a claim the script uses", () => {
  const region = { label: "letter on the floor", keywords: ["envelope"] };
  assert.deepEqual(labelIssues("The letter", region), []);
  assert.deepEqual(labelIssues("Envelope", region), []);
  assert.match(labelIssues("Golden crown", region)[0], /neither its region nor a sourced claim/);
  assert.deepEqual(labelIssues("Golden crown", region, ["A golden crown lies on the table."]), []);
  assert.match(labelIssues("one two three four", region)[0], /three short words/);
});

function project(extra: any = {}) {
  return { id: "a".repeat(32), format: "vertical", audio_duration: 20,
    analysis: { result: { image_dimensions: { width: 2400, height: 1800 }, regions: [
      { id: "region-1", label: "door", x: .1, y: .2, width: .1, height: .3 }, { id: "region-2", label: "letter on the floor", x: .5, y: .6, width: .05, height: .05 },
      { id: "region-3", label: "window", x: .7, y: .2, width: .1, height: .3 }] } },
    package: { visual_beats: [{ start_seconds: 0, end_seconds: 20, x: .5, y: .5, zoom: 1, edit_instruction: "ambient_drift" }], claims_used: [] },
    captions: { words: [{ word: "Look", start: .1, end: .3 }, { word: "here.", start: .4, end: .6 }], audio_sha256: "b".repeat(64) },
    presentation: { visual: { version: 1, indicators: "auto", split_screen: "auto", parallax: "off", disabled: [] } }, ...extra };
}

test("engine results are checked before use", () => {
  const good = { id: "ind-0123456789ab", kind: "label", region_id: "region-2", start_seconds: 2, end_seconds: 4, text: "Letter", placement: "above" };
  const split = { id: "split-0123456789ab", start_seconds: 8, end_seconds: 11, zoom_limit: 2.75,
    top: { region_id: "region-1", x: .15, y: .35, zoom: 1.5 }, bottom: { region_id: "region-3", x: .75, y: .35, zoom: 1.5 } };
  const result = normalizeVisualLayers({ indicators: [good, { ...good, id: "ind-1123456789ab", text: "Golden crown", start_seconds: 12, end_seconds: 14 },
    { ...good, id: "ind-2123456789ab", start_seconds: 19, end_seconds: 25 }, { ...good, id: "bad id" }], splits: [split, { ...split, id: "split-1123456789ab", top: { ...split.top, zoom: 2.7 } }] }, project());
  assert.deepEqual(result.indicators.map((item: any) => item.id), ["ind-0123456789ab"]);
  assert.deepEqual(result.splits.map((item: any) => item.id), ["split-0123456789ab"], "a half beyond the resolution limit is dropped");
  assert.equal(result.dropped.length, 4);
  const overlapping = normalizeVisualLayers({ indicators: [good], splits: [{ ...split, start_seconds: 3, end_seconds: 6 }] }, project());
  assert.deepEqual([overlapping.indicators, overlapping.splits], [[], []]);
});

test("the Spot it search timer drains like the engine's and stays inside the search window", () => {
  // Same literals as test_timer_state_and_geometry_match_the_preview.
  const timer = { start_seconds: 1, end_seconds: 3 };
  assert.equal(timerState(timer, .99), null);
  assert.equal(timerState(timer, 3), null);
  const early = timerState(timer, 1.1)!;
  assert.ok(Math.abs(early.remaining - .95) < 1e-9 && Math.abs(early.alpha - .5) < 1e-9);
  assert.deepEqual([timerState(timer, 2)!.remaining, timerState(timer, 2)!.alpha], [.5, 1]);
  const bar = timerGeometry(1080, 1920, .26);
  assert.equal(bar.thickness, 10);
  assert.ok(Math.abs(bar.x0 - 242.6) < 1e-9 && Math.abs(bar.x1 - 837.4) < 1e-9 && Math.abs(bar.y - 504.2) < 1e-9);
  assert.deepEqual(activeLayers({ timers: [{ ...timer, top: .26 }] }, 2).timers.length, 1);
  const searching = project({ package: { visual_beats: [{ start_seconds: 0, end_seconds: 3, x: .5, y: .5, zoom: 1, challenge: "search" }], claims_used: [] } });
  const kept = normalizeVisualLayers({ timers: [{ id: "timer-0123456789ab", start_seconds: 1, end_seconds: 3, top: .26 },
    { id: "timer-1123456789ab", start_seconds: 4, end_seconds: 6, top: .26 }] }, searching);
  assert.deepEqual(kept.timers.map((item: any) => item.id), ["timer-0123456789ab"], "a timer outside the search window is dropped");
  assert.deepEqual(normalizeVisualLayers({ timers: [{ id: "timer-0123456789ab", start_seconds: 1, end_seconds: 3, top: .26 }] }, project()).timers, []);
  const layers = { indicators: [], splits: [], timers: kept.timers };
  assert.deepEqual((rendererLayers(searching, layers) as any).visual_timers, kept.timers);
  assert.deepEqual((rendererLayers({ ...searching, presentation: { visual: { version: 1, indicators: "off", split_screen: "auto", parallax: "off", disabled: [] } } }, layers) as any).visual_timers, []);
});

test("layers are planned once for the current camera and voice and planned again after a change", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "layers-"));
  try {
    const calls: any[] = [];
    const deps: any = { projectDirectory: () => directory, engineAvailable: () => true, headline: () => null,
      runEngine: async (args: string[]) => { calls.push(JSON.parse(fs.readFileSync(args[2], "utf8"))); return { indicators: [{ id: "ind-0123456789ab", kind: "ring", region_id: "region-2", start_seconds: 1, end_seconds: 3 }], splits: [], rejected: [], report: { engine: "visual-layers-v1" } }; } };
    const p: any = project();
    const first = await ensureVisualLayers(p, deps);
    assert.equal(first.changed, true); assert.equal(first.layers.indicators.length, 1);
    assert.equal(calls[0].width, 1080); assert.equal(calls[0].modes.indicators, "auto");
    assert.ok(!JSON.stringify(calls[0]).includes(directory) || Object.keys(calls[0].masks).length === 0, "no local paths unless a verified mask is traced");
    assert.equal((await ensureVisualLayers(p, deps)).changed, false, "unchanged inputs reuse the saved layers");
    p.package.visual_beats = [{ ...p.package.visual_beats[0], zoom: 1.2 }];
    assert.equal((await ensureVisualLayers(p, deps)).changed, true, "a new camera plan is verified again");
    p.presentation.visual = { ...p.presentation.visual, disabled: ["ind-0123456789ab"] };
    assert.equal((await ensureVisualLayers(p, deps)).changed, true, "turning one off plans again");
    assert.equal(calls.length, 3);
    const off: any = project({ presentation: {} });
    assert.equal((await ensureVisualLayers(off, deps)).layers, null);
    assert.equal(calls.length, 3, "nothing is planned while the feature is off");
    const renderer = rendererLayers(p, p.visual_layers);
    assert.equal(renderer.visual_indicators.length, 1);
    assert.deepEqual(renderer.visual_regions.map((region: any) => region.id), ["region-2"]);
    assert.ok(visualLayersDocument(p, directory, { start: 0, end: 3, text: "Who waits at the door?" }).document.headline.bottom > .1);
    // A Spot it search window reaches the planner only when there is one, so other projects hash as before.
    assert.equal("challenge" in visualLayersDocument(p, directory, null).document, false);
    const searching: any = { ...p, package: { ...p.package, visual_beats: [{ ...p.package.visual_beats[0], start_seconds: 0, end_seconds: 2.6, challenge: "search" }] } };
    assert.deepEqual(visualLayersDocument(searching, directory, null).document.challenge, [[0, 2.6]]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the readiness check counts indicators and split screens as visual events", () => {
  const base: any = project({ editing_settings: { camera_pacing: "detailed" } });
  base.captions.words = [{ word: "Look.", start: .1, end: .4 }];
  const without = retentionLint(base);
  assert.ok(without.findings.some((finding: any) => finding.id === "static_stretch"));
  base.visual_layers = { indicators: [{ start_seconds: 5 }], splits: [{ start_seconds: 10 }] };
  base.package.visual_beats = [{ start_seconds: 0, end_seconds: 20, x: .5, y: .5, zoom: 1 }];
  const gaps = retentionLint({ ...base, package: { ...base.package, visual_effects: [{ start_seconds: 15 }] } });
  assert.equal(gaps.metrics.longest_visual_gap_seconds, 5);
});

test("parallax moves only wide, quiet shots and uses the pinned Apache-2.0 depth model", async () => {
  const { DEPTH_MODEL, ensureDepthMap, parallaxBeats } = await import("../visual-language.js");
  const shots = [
    { start_seconds: 0, end_seconds: 3, zoom: 1, edit_instruction: "ambient_drift" },
    { start_seconds: 3, end_seconds: 6, zoom: 1.2, edit_instruction: "ambient_drift" },
    { start_seconds: 6, end_seconds: 9, zoom: 2.2, edit_instruction: "slow_push" },
    { start_seconds: 9, end_seconds: 10, zoom: 1, edit_instruction: "slow_pullback" },
    { start_seconds: 10, end_seconds: 14, zoom: .6, edit_instruction: "slow_pullback", framing: "whole" },
    { start_seconds: 14, end_seconds: 17, zoom: 1.1, edit_instruction: "guided_pan" },
    { start_seconds: 17, end_seconds: 20, zoom: 1.3, edit_instruction: "slow_pullback" },
  ];
  assert.deepEqual(parallaxBeats(shots), [1, 6], "not the opening, a close-up, a short shot, a whole-painting frame or a pan");
  const python = fs.readFileSync(path.join(import.meta.dirname, "../engine/art_engine/depth_estimation.py"), "utf8");
  assert.ok(python.includes(`"revision": "${DEPTH_MODEL.revision}"`), "TS and Python pin the same model revision");
  assert.ok(python.includes('"license": "Apache-2.0"') && python.includes("depth-anything-v2-small"));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "depth-"));
  try {
    let calls = 0;
    const deps = { projectDirectory: () => directory, engineAvailable: () => true, modelsDirectory: () => path.join(directory, "models"),
      runEngine: async (args: string[]) => { calls++; fs.writeFileSync(args[args.indexOf("--output") + 1], "png"); return { model: { revision: DEPTH_MODEL.revision }, seconds: 2 }; } };
    const p: any = { id: "p", image_filename: "image.png" };
    fs.writeFileSync(path.join(directory, "depth-map-0000000000000000-4472b736.png"), "old");
    const first = await ensureDepthMap(p, "a".repeat(64), deps);
    assert.match(path.basename(first), /^depth-map-a{16}-4472b736\.png$/);
    assert.equal(fs.existsSync(path.join(directory, "depth-map-0000000000000000-4472b736.png")), false, "the old image's map is removed");
    await ensureDepthMap(p, "a".repeat(64), deps);
    assert.equal(calls, 1, "measured once per image");
    await ensureDepthMap(p, "b".repeat(64), deps);
    assert.equal(calls, 2, "a new image gets a new map");
    await assert.rejects(ensureDepthMap({ id: "p", image_filename: "image.png" }, "c".repeat(64), { ...deps, runEngine: async () => ({ model: { revision: "other" } }) }), /pinned revision/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the lantern is opt-in, mirrors the renderer's falloff and reaches the renderer only with indicators", () => {
  // The same literals as engine/tests/test_visual_layers.py (DIM_STRENGTH, DIM_FEATHER, dim_amount).
  assert.equal(DIM_STYLE.strength, .55); assert.equal(DIM_STYLE.feather, .6);
  for (const [distance, expected] of [[.5, 0], [1, 0], [1.15, .15625], [1.3, .5], [1.6, 1], [3, 1]])
    assert.ok(Math.abs(dimAmount(distance) - expected) < 1e-12, `${distance}`);
  const base = { version: 1, indicators: "auto", split_screen: "off", parallax: "off", disabled: [] };
  assert.ok(!("dim" in validateVisualSettings(base)), "absent stays absent");
  assert.equal(validateVisualSettings({ ...base, dim: "auto" }).dim, "auto");
  assert.throws(() => validateVisualSettings({ ...base, dim: "always" }), /lantern/);
  const layers = { indicators: [{ id: "ind-0123456789ab", kind: "ring", region_id: "region-1", start_seconds: 2, end_seconds: 4 }], splits: [], timers: [] };
  const project = (visual: any) => ({ presentation: { visual }, analysis: { result: { regions: [{ id: "region-1", x: .1, y: .1, width: .2, height: .2 }] } } });
  assert.equal(rendererLayers(project({ ...base, dim: "auto" }), layers).visual_dim, .55);
  assert.ok(!("visual_dim" in rendererLayers(project(base), layers)));
  assert.ok(!("visual_dim" in rendererLayers(project({ ...base, indicators: "off", dim: "auto" }), layers)));
});
