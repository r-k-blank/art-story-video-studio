import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { alignReelCamera, findReelRegion, reelBlock, reelEvidence, reelHookIssues, reelPlanIssues, reelSegmentPlans, reelStoryIssues,
  renderReelCamera, publicReel, splitReelRegionId } from "../artist-reel.js";
import { isReelPlan, reelSegmentAt, reelSegments } from "../app/static/reel-segments.js";
import { buildEvidencePack } from "../evidence-pack.js";
import { shortsPresetPresentation } from "../shorts-preset.js";

const execFileAsync = promisify(execFile);
const region = (id: string, label: string, x: number, y: number, width: number, height: number, zoom = 1.8) => ({ id, label, x, y, width, height,
  anchor_x: x + width / 2, anchor_y: y + height / 2, safe_zoom_vertical: zoom + .6, recommended_zoom_vertical: zoom, kind: "object", confidence: .9 });
const overview = { id: "region-overview", label: "Full composition", x: 0, y: 0, width: 1, height: 1, anchor_x: .5, anchor_y: .5, safe_zoom_vertical: 1, recommended_zoom_vertical: 1 };
const reelProject = (extra: any = {}) => ({ id: "a".repeat(32), artist: "Giuseppe Arcimboldo", artwork_title: "Vertumnus", artwork_year: "1591", format: "vertical",
  image_filename: "image.png",
  analysis: { result: { image_dimensions: { width: 600, height: 800 }, visible_subjects: ["A face built from fruit."],
    regions: [overview, region("region-1", "Pear nose", .4, .3, .2, .2), region("region-2", "Apple cheeks", .2, .35, .6, .25, 1.5)] } },
  reel: { version: 1, paintings: [{ id: "p2", title: "The Librarian", year: "1566", image_filename: "reel-p2-0123456789abcdef.png", image_sha256: "b".repeat(64),
    added_at: "2026-12-13T10:00:00Z", source: null, analysis: { provider: "openai", model: "test", result: { image_dimensions: { width: 900, height: 900 },
      visible_subjects: ["A bust built from books."], notable_details: ["A feather duster forms the beard."],
      regions: [overview, region("region-1", "Books forming the head", .3, .1, .4, .35), region("region-2", "Feather duster beard", .35, .45, .3, .25, 2)] } } }] },
  ...extra });

test("reel segments start on the frame grid, add up to the frames of one render and carry their shots in their own time", () => {
  const fps = 60, duration = 9.5;
  const beats = [{ start_seconds: 0, end_seconds: 2.01, region_id: "region-1" }, { start_seconds: 2.01, end_seconds: 4.013, region_id: "region-2" },
    { start_seconds: 4.013, end_seconds: 7, region_id: "p2:region-1", painting_id: "p2" }, { start_seconds: 7, end_seconds: 9.5, region_id: "p2:region-2", painting_id: "p2" }];
  assert.equal(isReelPlan(beats), true); assert.equal(isReelPlan(beats.slice(0, 2)), false);
  const segments = reelSegments(beats, duration, fps);
  assert.deepEqual(segments.map(segment => [segment.painting_id, segment.first_beat, segment.start, segment.frames]), [["p1", 0, 0, 241], ["p2", 2, 4.016667, 329]]);
  assert.equal(segments.reduce((sum, segment) => sum + segment.frames, 0), Math.round(duration * fps));
  assert.equal(segments[1].beats[0].start_seconds, 0); assert.equal(segments[1].beats.at(-1).end_seconds, segments[1].duration);
  assert.equal(segments[1].beats[1].start_seconds, Math.round((7 - 241 / 60) * 1e6) / 1e6);
  assert.equal(reelSegmentAt(segments, 4.0)?.painting_id, "p1"); assert.equal(reelSegmentAt(segments, 4.02)?.painting_id, "p2");
  assert.equal(reelSegmentAt(segments, 30)?.painting_id, "p2");
});

test("a single-painting project keeps exactly its evidence pack and prompts; a reel adds its paintings", () => {
  const single = { id: "a".repeat(32), artist: "Giuseppe Arcimboldo", artwork_title: "Vertumnus", image_filename: "image.png",
    analysis: { result: { visible_subjects: ["A face built from fruit."], notable_details: ["A pea pod for an eyelid."], composition: "A bust against a dark ground.",
      image_dimensions: { width: 600, height: 800 }, regions: [{ id: "region-1", label: "Pear nose", x: .4, y: .3, width: .2, height: .2 }] } },
    research: { sources: [{ title: "Vertumnus", url: "https://en.wikipedia.org/wiki/Vertumnus_(painting)", summary: "Vertumnus is a portrait of Rudolf II made of fruit, vegetables and flowers.", reviewed: true }] } };
  const image = { available: true, sha256: "c".repeat(64) };
  // Computed with the code before artist reels existed.
  assert.equal(buildEvidencePack(single, image).version, "42da252e5c516a267bdb252c46d731fb081a5eb5964b2796d86ca7bf2b5cbc71");
  assert.equal(buildEvidencePack(single, image).reel, undefined);
  assert.equal(reelEvidence(single), null); assert.equal(reelBlock(undefined, "Arcimboldo"), "");

  const pack = buildEvidencePack(reelProject(), image);
  assert.deepEqual(pack.reel, { paintings: [{ id: "p1", title: "Vertumnus", year: "1591" }, { id: "p2", title: "The Librarian", year: "1566" }] });
  assert.ok(pack.regions.some(item => item.region_id === "p2:region-2" && item.label === "Feather duster beard"));
  assert.ok(pack.regions.some(item => item.region_id === "region-1" && item.label === "Pear nose"));
  assert.ok(pack.observations.some(item => item.text === "In The Librarian: A feather duster forms the beard."));
  assert.notEqual(buildEvidencePack(reelProject(), image).version, buildEvidencePack({ ...reelProject(), reel: undefined }, image).version);
  assert.match(reelBlock(pack.reel, "Giuseppe Arcimboldo"), /2 paintings by Giuseppe Arcimboldo[\s\S]*2\. The Librarian \(1566\) — region ids start with "p2:"/);
  assert.equal(findReelRegion(reelProject(), "p2:region-2")?.label, "Feather duster beard");
  assert.equal(findReelRegion(reelProject(), "p3:region-2"), null);
  assert.deepEqual(splitReelRegionId("region-2"), { painting_id: "p1", region_id: "region-2" });
});

test("a reel story opens on painting 1 and shows every painting", () => {
  const reel = { paintings: [{ id: "p1", title: "Vertumnus", year: null }, { id: "p2", title: "The Librarian", year: null }] };
  assert.deepEqual(reelStoryIssues([{ region_id: "region-1" }, { region_id: "p2:region-1" }], reel), []);
  assert.match(reelStoryIssues([{ region_id: "p2:region-1" }, { region_id: "region-1" }], reel)[0], /Open the first beat on painting 1/);
  assert.match(reelStoryIssues([{ region_id: "region-1" }, { region_id: "region-2" }], reel)[0], /no beat shows p2, The Librarian/);
  assert.deepEqual(reelStoryIssues([{ region_id: "p2:region-1" }], undefined), []);
  assert.deepEqual(reelHookIssues("region-1", reel), []);
  assert.equal(reelHookIssues("p2:region-1", reel).length, 1);
});

/** Words spoken every 0.4 s. */
function timeline(passages: { role: string; region_id: string; text: string }[]) {
  const words: any[] = []; let time = .2;
  for (const passage of passages) for (const word of passage.text.split(" ")) { words.push({ word, start: Math.round(time * 1000) / 1000, end: Math.round((time + .3) * 1000) / 1000 }); time += .4; }
  return { beats: passages.map(({ role, region_id, text }) => ({ role, region_id, excerpt: text, claim_ids: ["claim-1"] })), words, duration: Math.round((time + .6) * 1000) / 1000 };
}
const story = timeline([
  { role: "hook", region_id: "region-1", text: "This emperor has a pear for a nose and apples for cheeks." },
  { role: "turn", region_id: "p2:region-1", text: "Then the same painter built a librarian out of his own books, stacked into a head." },
  { role: "payoff", region_id: "p2:region-2", text: "Even the beard is a feather duster, so the man who keeps the books is made of them, and the joke turns into a portrait of a whole profession." },
]);

test("the reel camera plans each painting on its own regions and cuts when the painting changes", () => {
  const project = reelProject({ presentation: shortsPresetPresentation() });
  const shots = alignReelCamera(story.beats, story.words, project, story.duration);
  assert.equal(shots[0].start_seconds, 0); assert.equal(shots.at(-1).end_seconds, story.duration);
  for (let index = 1; index < shots.length; index++) assert.equal(shots[index - 1].end_seconds, shots[index].start_seconds);
  const change = shots.findIndex(shot => shot.painting_id === "p2");
  // The painting changes on the first word of the passage that shows it, with a cut.
  assert.equal(shots[change].start_seconds, story.words[12].start); assert.equal(story.words[12].word, "Then");
  assert.equal(shots[change].transition, "hard_cut"); assert.equal(shots[change].painting_cut, true);
  assert.ok(shots.slice(0, change).every(shot => shot.painting_id === "p1" && !String(shot.region_id).includes(":")));
  assert.ok(shots.slice(change).every(shot => shot.painting_id === "p2" && String(shot.region_id).startsWith("p2:")));
  // The Shorts reveal opens the last painting, never the first.
  assert.equal(shots.at(-1).framing, "whole"); assert.equal(shots.filter(shot => shot.framing === "whole").length, 1);
  assert.deepEqual(reelPlanIssues(project, shots), []);
  // A planner that knows only painting 1 would put its regions on painting 2.
  const wrong = shots.map(shot => shot.painting_id === "p2" ? { ...shot, region_id: "region-1" } : shot);
  assert.match(reelPlanIssues(project, wrong)[0], /is not a region of The Librarian/);
  assert.match(reelPlanIssues(project, shots.filter(shot => shot.painting_id === "p1"))[0], /never shows The Librarian/);
  assert.deepEqual(reelPlanIssues({ ...project, reel: undefined }, shots.slice(0, change)), []);
  // A painting that left the reel stops the plan instead of showing something else.
  assert.throws(() => alignReelCamera(story.beats, story.words, { ...project, reel: { version: 1, paintings: [] } }, story.duration), /no longer in this reel/);
});

test("a reel story may return to a painting it already showed: each return is a new segment that starts with a cut", () => {
  const project = reelProject({ presentation: shortsPresetPresentation() });
  const returning = timeline([
    { role: "hook", region_id: "region-1", text: "This emperor has a pear for a nose." },
    { role: "reward", region_id: "p2:region-1", text: "The same painter built a librarian out of his own books." },
    { role: "turn", region_id: "region-2", text: "But the emperor's apples come from every season of the year." },
    { role: "payoff", region_id: "p2:region-2", text: "And the librarian's beard is a feather duster, the joke of a whole profession." },
  ]);
  const shots = alignReelCamera(returning.beats, returning.words, project, returning.duration);
  assert.deepEqual(reelPlanIssues(project, shots), []);
  const segments = reelSegments(shots, returning.duration, 60);
  assert.deepEqual(segments.map(segment => segment.painting_id), ["p1", "p2", "p1", "p2"]);
  assert.equal(segments.reduce((sum, segment) => sum + segment.frames, 0), Math.round(returning.duration * 60));
  for (const segment of segments.slice(1)) assert.equal(shots[segment.first_beat].painting_cut, true);
  // Painting 1 keeps its own regions when it returns; the reveal stays on the final segment.
  assert.ok(segments[2].beats.every((shot: any) => !String(shot.region_id).includes(":")));
  assert.equal(shots.filter(shot => shot.framing === "whole").length, 1); assert.equal(shots.at(-1).framing, "whole");
});

test("reel segment plans render each painting in the single-render format; only the last segment carries a closing outro", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reel-plan-"));
  try {
    const project = reelProject();
    fs.writeFileSync(path.join(directory, "image.png"), "main"); fs.writeFileSync(path.join(directory, project.reel.paintings[0].image_filename), "second");
    const beats = [{ start_seconds: 0, end_seconds: 3, region_id: "region-1", x: .5, y: .4, zoom: 1.6 },
      { start_seconds: 3, end_seconds: 6, region_id: "p2:region-1", painting_id: "p2", x: .5, y: .3, zoom: 1.4, transition: "hard_cut" }];
    const outro = { enabled: true, mode: "art_minds", duration_seconds: 3, renderer: { enabled: true, mode: "art_minds", duration: 3 } };
    const plans = reelSegmentPlans(project, { directory, beats, duration: 6, fps: 30, width: 540, height: 960, ending: outro, wholeBackdrop: "blurred" });
    const parsed = plans.map(plan => JSON.parse(plan.content));
    assert.deepEqual(parsed.map(plan => [plan.duration, plan.beats.length, plan.outro.enabled]), [[3, 1, false], [3, 1, true]]);
    assert.ok(plans[1].image_path.endsWith(project.reel.paintings[0].image_filename));
    assert.ok(parsed.every(plan => plan.version === 5 && plan.visual_effects.length === 0 && plan.width === 540 && plan.fps === 30));
    const loop = reelSegmentPlans(project, { directory, beats, duration: 6, fps: 30, width: 540, height: 960, wholeBackdrop: "blurred",
      ending: { enabled: true, mode: "loop", duration_seconds: 1.5, renderer: { enabled: true, mode: "loop", duration: 1.5 } } });
    assert.ok(loop.every(plan => JSON.parse(plan.content).outro.enabled === false), "the loop is made from the opening frames instead");
    fs.rmSync(path.join(directory, project.reel.paintings[0].image_filename));
    assert.throws(() => reelSegmentPlans(project, { directory, beats, duration: 6, fps: 30, width: 540, height: 960, ending: outro, wholeBackdrop: "blurred" }), /image of The Librarian is missing/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the reel camera track joins the painting segments and loops back through the opening frames", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reel-render-"));
  try {
    const project = reelProject();
    fs.writeFileSync(path.join(directory, "image.png"), "main"); fs.writeFileSync(path.join(directory, project.reel.paintings[0].image_filename), "second");
    const fps = 10, width = 64, height = 112;
    const beats = [{ start_seconds: 0, end_seconds: 1.04, region_id: "region-1" }, { start_seconds: 1.04, end_seconds: 2.5, region_id: "p2:region-1", painting_id: "p2" }];
    const ending = { enabled: true, mode: "loop", duration_seconds: 1.5, renderer: { enabled: true, mode: "loop", duration: 1.5 } };
    const rendered: string[] = [];
    // Stands in for render-camera: painting 1 brightens frame by frame, painting 2 is blue; as many frames as the plan asks for.
    const runEngine = async (args: string[]) => {
      const plan = JSON.parse(fs.readFileSync(args[args.indexOf("--plan") + 1], "utf8")), output = args[args.indexOf("--output") + 1];
      const colour = args[args.indexOf("--input") + 1].endsWith("image.png") ? "red" : "blue";
      rendered.push(colour);
      await execFileAsync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${colour}:s=${width}x${height}:r=${fps}`, "-frames:v", String(Math.round(plan.duration * fps)),
        ...(colour === "red" ? ["-vf", "format=rgb24,geq=r='40+N*20':g=0:b=0"] : []), "-c:v", "libx264", "-crf", "1", "-pix_fmt", "yuv420p", output]);
      return { quality_passed: true, engine: "fake-camera", stable_frame_ratio: .5, border_exposure_frames: 0 };
    };
    const deps = { runEngine, engineFfmpeg: "ffmpeg", execFile: (file: string, args: string[], options?: any) => execFileAsync(file, args, options) as any,
      cancelled: () => {}, jobStage: () => {} };
    const input = { directory, beats, duration: 2.5, fps, width, height, ending, wholeBackdrop: "blurred" };
    const report = await renderReelCamera(project, input, deps);
    assert.deepEqual(rendered, ["red", "blue"]);
    assert.equal(report.quality_passed, true); assert.equal(report.frames, 25 + 15); assert.equal(report.ending, "reversed-opening");
    assert.deepEqual(report.segments.map((segment: any) => [segment.painting_id, segment.frames]), [["p1", 10], ["p2", 15]]);
    const output = path.join(directory, "camera-source.mp4");
    const { stdout } = await execFileAsync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", output]);
    assert.equal(Number(stdout.trim()), 40);
    // The opening (red) closes the clip, so it loops without a jump.
    const pixels = (await execFileAsync("ffmpeg", ["-v", "error", "-i", output, "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { encoding: "buffer" } as any)).stdout as unknown as Buffer;
    const reds = Array.from({ length: pixels.length / 3 }, (_, index) => pixels[index * 3]), blues = Array.from({ length: pixels.length / 3 }, (_, index) => pixels[index * 3 + 2]);
    assert.equal(reds.length, 40);
    assert.ok(blues.slice(10, 25).every(value => value > 150) && blues.slice(0, 10).concat(blues.slice(25)).every(value => value < 60), "painting 2 fills its own frames");
    // The ending plays the opening backwards, then holds its first frame: the clip ends where it began.
    const opening = reds.slice(0, 10), closing = reds.slice(25);
    assert.ok(opening.every((value, index) => index === 0 || value > opening[index - 1] + 10), `the opening brightens: ${opening}`);
    assert.ok(closing.every((value, index) => Math.abs(value - opening[Math.max(0, 9 - index)]) <= 6), `the ending is the opening reversed: ${closing}`);
    // Covers read the opening painting's plan, which the report names.
    assert.equal(fs.readFileSync(path.join(directory, "camera-plan.json"), "utf8"), reelSegmentPlans(project, input)[0].content);
    assert.equal((await renderReelCamera(project, input, deps)).reused_for_caption_render, true);
    assert.equal(rendered.length, 2, "an unchanged reel is not rendered again");
    assert.equal(fs.readdirSync(directory).some(name => name.startsWith("reel-render-")), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the public reel names images and regions without the analysis payloads", () => {
  const view = publicReel(reelProject());
  assert.deepEqual(view.main, { id: "p1", title: "Vertumnus", region_count: 3 });
  assert.equal(view.paintings[0].image_url, `/api/projects/${"a".repeat(32)}/reel/paintings/p2/image?v=bbbbbbbbbbbb`);
  assert.deepEqual(view.paintings[0].regions.map((item: any) => item.id), ["p2:region-1", "p2:region-2"]);
  assert.equal(JSON.stringify(view).includes("visible_subjects"), false);
});
