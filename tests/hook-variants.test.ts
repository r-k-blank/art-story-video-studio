import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import express from "express";
import multer from "multer";
import { applyHookVariant, controlSplice, hookVariantCandidates, hookVariantStep, registerHookVariantApi, spliceVariant } from "../hook-variants.js";
import { WorkflowRunner } from "../workflow-runner.js";
import { voiceTextSHA256 } from "../voice-manifest.js";
import { execute } from "../studio-runtime.js";

const HOOK = "Nobody in this room looks at the door.";
const OTHER = "A second figure waits behind the open door.";
const REST = " The woman reads her letter by the window. Her husband has been away for months. Now look again at the door.";
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function project(directory: string, overrides: any = {}) {
  const words = [...HOOK.split(" ").map((word, index) => ({ word, start: .05 + index * .12, end: .05 + index * .12 + .1 })),
    ...REST.trim().split(" ").map((word, index) => ({ word, start: 1.45 + index * .08, end: 1.45 + index * .08 + .06 }))];
  words[7].end = 1.0;
  return { id: "d".repeat(32), image_filename: "image.png", image_rights_confirmed: true, audio_filename: "voice-take-control.wav", audio_duration: 3,
    voice_take_id: "take-1", voice_manifest: { take_id: "take-1", script_sha256: voiceTextSHA256(HOOK + REST), request: { seed: 1234, speed: 1 }, audio: { sha256: "x" } },
    captions: { words, audio_sha256: fs.existsSync(path.join(directory, "voice-take-control.wav")) ? sha(path.join(directory, "voice-take-control.wav")) : "f".repeat(64) },
    analysis: { result: { regions: [{ id: "region-1", label: "door", anchor_x: .2, anchor_y: .5 }, { id: "region-2", label: "second figure", anchor_x: .7, anchor_y: .4 }] } },
    story: { selected_hook_id: "hook-1", brief: { hooks: [{ id: "hook-1", family: "detail_reveal", text: HOOK, opening_region_id: "region-1" },
      { id: "hook-2", family: "relationship", text: OTHER, opening_region_id: "region-2" }, { id: "hook-3", family: "contrast", text: "Look at the door.", opening_region_id: "region-1" }] } },
    package: { status: "editor_approved", script: HOOK + REST, story: { hook_id: "hook-1", narrative_beats: [{ role: "hook", excerpt: HOOK, region_id: "region-1" }, { role: "payoff", excerpt: REST.trim(), region_id: "region-1" }] },
      visual_beats: [{ start_seconds: 0, end_seconds: 1.45, region_id: "region-1", x: .2, y: .5, zoom: 1.6, edit_instruction: "slow_push" },
        { start_seconds: 1.45, end_seconds: 3, region_id: "region-2", x: .7, y: .4, zoom: 1.4, edit_instruction: "ambient_drift" }],
      visual_effects: [{ start_seconds: .2, end_seconds: 1 }, { start_seconds: 2, end_seconds: 2.8 }] },
    presentation: { shorts: { version: 1, enabled: true, headline: { mode: "intro", text: null } } }, ...overrides };
}
async function tone(file: string, segments: [number, number][], total: number, options: { rate?: number; gain?: string } = {}) {
  const rate = options.rate ?? 24000;
  const parts = segments.map(([start, end], index) => `sine=frequency=${300 + index * 200}:sample_rate=${rate}:duration=${end - start},volume=${options.gain ?? "0dB"},adelay=${Math.round(start * 1000)}:all=1,apad=whole_dur=${total}[s${index}]`);
  await execute("ffmpeg", ["-y", "-v", "error", "-filter_complex", `${parts.join(";")};${segments.map((_, index) => `[s${index}]`).join("")}amix=inputs=${segments.length}:normalize=0,atrim=0:${total}[out]`,
    "-map", "[out]", "-ac", "1", "-ar", String(rate), "-c:a", "pcm_s16le", file]);
}
const decode = async (file: string, directory: string) => {
  const raw = path.join(directory, `${randomUUID()}.raw`);
  await execute("ffmpeg", ["-v", "error", "-y", "-i", file, "-f", "s16le", "-acodec", "pcm_s16le", raw]);
  const data = fs.readFileSync(raw); fs.rmSync(raw); return data;
};

test("variants come from the brief's other hooks and need an approved, aligned voice", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    const base = project(directory);
    const result = hookVariantCandidates(base);
    assert.deepEqual(result.blocking, []);
    assert.deepEqual(result.candidates.map(item => item.hook_id), ["hook-2", "hook-3"]);
    assert.equal(result.candidates[0].script, OTHER + REST, "only the hook changes");
    assert.ok(result.candidates[1].issues.some(issue => /6 to 24/.test(issue)), "a hook that fails its own checks is offered with the reason");
    assert.deepEqual(controlSplice(base), { hook_word_count: 8, first_word_start: .05, hook_end: 1, next_start: 1.45, pause_seconds: .45, clean_pause: true, tail_start: 1.33 });
    assert.equal(result.voice_source, "myvoice");
    assert.match(hookVariantCandidates(project(directory, { package: { ...base.package, status: "draft_needs_editor_approval" } })).blocking[0], /Approve the script/);
    const uploaded = hookVariantCandidates(project(directory, { voice_manifest: null }));
    assert.deepEqual(uploaded.blocking, [], "an uploaded voice (ElevenLabs, for example) can have variants");
    assert.equal(uploaded.voice_source, "uploaded");
    assert.equal(uploaded.candidates[0].recording, null, "each alternative hook then needs its own recording");
    assert.ok(hookVariantCandidates(project(directory, { captions: null })).blocking.some(issue => /Align/.test(issue)));
    // The editor approved a channel sign-off: a variant is held only to what its new hook changes.
    const signed = project(directory, { package: { ...base.package, script: `${HOOK + REST} Follow for more art minds.` } });
    assert.deepEqual(hookVariantCandidates(signed).candidates[0].issues, [], "an approved sign-off does not block variants");
    signed.story.brief.hooks[1].text = "Subscribe now, a second figure waits behind the door.";
    assert.ok(hookVariantCandidates(signed).candidates[0].issues.some(issue => /call to action/.test(issue)), "a call to action in the new hook is flagged");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the run's snapshot speaks only the new hook first and is never an approved script", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    const snapshot: any = project(directory), setId = randomUUID();
    applyHookVariant(snapshot, { set_id: setId, hook_id: "hook-2", headline_text: "Who waits behind the door?" });
    assert.equal(snapshot.package.script, OTHER);
    assert.equal(snapshot.package.status, "draft_needs_editor_approval");
    assert.deepEqual(snapshot.package.story.narrative_beats.map((beat: any) => beat.excerpt), [OTHER]);
    assert.equal(snapshot.hook_variant.script, OTHER + REST);
    assert.equal(snapshot.hook_variant.narrative_beats[0].region_id, "region-2");
    assert.deepEqual(snapshot.hook_variant.control.voice_request, { seed: 1234, speed: 1 }, "the same seed and speed");
    assert.equal(snapshot.audio_filename, null); assert.equal(snapshot.captions, null);
    assert.equal(snapshot.presentation.shorts.headline.text, "Who waits behind the door?");
    assert.throws(() => applyHookVariant(project(directory), { set_id: setId, hook_id: "hook-3", headline_text: null }), /cannot replace/);
    assert.throws(() => applyHookVariant(project(directory), { set_id: setId, hook_id: "hook-1", headline_text: null }), /other hooks/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the new hook is spliced onto the approved take at the pause; the reused passage is sample-identical", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    await tone(path.join(directory, "voice-take-control.wav"), [[0, 1], [1.45, 3]], 3);
    await tone(path.join(directory, "voice-take-hook.wav"), [[0, 1.3]], 1.7);
    const snapshot: any = project(directory);
    applyHookVariant(snapshot, { set_id: randomUUID(), hook_id: "hook-2", headline_text: null });
    snapshot.audio_filename = "voice-take-hook.wav";
    const result: any = await spliceVariant(snapshot, directory);
    assert.equal(result.clean, true, result.reason);
    assert.ok(Math.abs(result.delta - .3) < .03, `shift ${result.delta}`);
    assert.equal(result.report.reused_pcm_sha256, result.report.original_reused_pcm_sha256);
    const original = await decode(path.join(directory, "voice-take-control.wav"), directory), variant = await decode(path.join(directory, result.filename), directory);
    const tail = original.subarray(result.report.tail_sample * 2), head = result.report.head_samples * 2;
    assert.equal(result.report.tail_sample, Math.round(1.33 * 24000));
    assert.ok(variant.subarray(head).equals(tail), "every sample after the splice is the approved take's");
    assert.ok(Math.abs(result.duration - (head / 2 / 24000 + 3 - 1.33)) < .01);

    await tone(path.join(directory, "voice-take-loud.wav"), [[0, 1.3]], 1.7, { gain: "12dB" });
    assert.match((await spliceVariant({ ...snapshot, audio_filename: "voice-take-loud.wav" }, directory) as any).reason, /louder/);
    // Another sample rate only changes the new hook, which is converted; the reused passage stays exact.
    await tone(path.join(directory, "voice-take-48k.wav"), [[0, 1.3]], 1.7, { rate: 48000 });
    const converted: any = await spliceVariant({ ...snapshot, audio_filename: "voice-take-48k.wav" }, directory);
    assert.equal(converted.clean, true, converted.reason);
    assert.equal(converted.report.sample_rate, 24000);
    const resampled = await decode(path.join(directory, converted.filename), directory);
    assert.ok(resampled.subarray(converted.report.head_samples * 2).equals(tail));
    const tight = structuredClone(snapshot); tight.hook_variant.control.clean_pause = false; tight.hook_variant.control.pause_seconds = .05;
    assert.match((await spliceVariant(tight, directory) as any).reason, /pause/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the variant step splices and retimes the edit, or hands a full resynthesis to the voice step", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    await tone(path.join(directory, "voice-take-control.wav"), [[0, 1], [1.45, 3]], 3);
    const file = path.join(directory, "project.json");
    const load = () => JSON.parse(fs.readFileSync(file, "utf8")), save = (value: any) => fs.writeFileSync(file, JSON.stringify(value));
    const prepare = () => { const snapshot: any = project(directory); applyHookVariant(snapshot, { set_id: randomUUID(), hook_id: "hook-2", headline_text: null }); save(snapshot); return snapshot; };
    let calls = 0, gain = "0dB";
    const voice = { run: async (context: any, slot: string) => {
      calls++; assert.equal(slot, "variant_hook_operation"); assert.equal(context.project.package.script, OTHER);
      await tone(path.join(directory, "voice-take-hook.wav"), [[0, 1.3]], 1.7, { gain });
      const staged = load(); staged.audio_filename = "voice-take-hook.wav"; staged.voice_take_id = "take-hook"; staged.voice_manifest = { take_id: "take-hook", audio: { sha256: "h" }, request: {} }; save(staged);
    } };
    const step = hookVariantStep({ voice, loadProject: load, saveProject: save, projectDirectory: () => directory });
    prepare();
    await step.run({ project: load() } as any);
    const done = load();
    assert.equal(done.hook_variant.splice.state, "done");
    assert.equal(done.package.script, OTHER + REST);
    assert.match(done.audio_filename, /^voice-variant-[a-f0-9-]{36}\.wav$/);
    assert.equal(done.voice_manifest.script_sha256, voiceTextSHA256(OTHER + REST), "the full voice step recognises the spliced take");
    assert.equal(done.voice_manifest.composition.hook_take.take_id, "take-hook");
    assert.equal(done.captions, null, "the variant is aligned again");
    assert.equal(done.package.visual_beats[0].region_id, "region-2", "the first frame shows the new hook's subject");
    const delta = done.hook_variant.splice.delta_seconds;
    assert.ok(Math.abs(done.package.visual_beats[1].start_seconds - (1.45 + delta)) < 1e-6, "later shots follow the reused voice");
    assert.deepEqual(done.package.visual_effects.map((effect: any) => effect.start_seconds), [Math.round((2 + delta) * 1000) / 1000], "accents of the old hook are dropped");
    await step.run({ project: load() } as any);
    assert.equal(calls, 1, "a completed splice is not repeated on resume");

    gain = "12dB"; prepare();
    await step.run({ project: load() } as any);
    const fallback = load();
    assert.equal(fallback.hook_variant.splice.state, "fallback");
    assert.match(fallback.hook_variant.splice.reason, /louder/);
    assert.equal(fallback.audio_filename, null, "the voice step synthesizes the whole variant");
    assert.equal(fallback.package.script, OTHER + REST);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a hook-variant run is a labelled draft preview with a fixed identity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "variant-runs-")), original = path.join(root, "project");
  fs.mkdirSync(original); fs.writeFileSync(path.join(original, "image.png"), "image"); fs.writeFileSync(path.join(original, "voice-take-control.wav"), "audio");
  const source = project(original);
  let purpose = "";
  const runner = new WorkflowRunner({ directory: path.join(root, "runs"), loadProject: () => structuredClone(source), projectDirectory: () => original, applyHookVariant,
    steps: [{ id: "variant", effect: "local", run: async ({ project }) => { purpose = project.production_purpose; } }], accept: async () => ({}) });
  try {
    const option = { set_id: randomUUID(), hook_id: "hook-2", headline_text: null }, requestId = randomUUID();
    const run = runner.enqueue(source.id, "approved-continuation", requestId, { hook_variant: option });
    const end = Date.now() + 5000; while (runner.get(run.id).state !== "waiting_for_review") { if (Date.now() > end) throw Error("run did not finish"); await new Promise(r => setTimeout(r, 10)); }
    assert.equal(purpose, "draft-preview");
    const { project: snapshot } = runner.snapshot(run.id);
    assert.equal(snapshot.package.status, "draft_needs_editor_approval");
    assert.equal(snapshot.hook_variant.hook_id, "hook-2");
    assert.deepEqual(runner.get(run.id).options.hook_variant, option);
    assert.equal(runner.enqueue(source.id, "approved-continuation", requestId, { hook_variant: option }).id, run.id, "the same request returns the same run");
    assert.throws(() => runner.enqueue(source.id, "approved-continuation", requestId, { hook_variant: { ...option, hook_id: "hook-3" } }), /different run/);
    assert.throws(() => runner.enqueue(source.id, "auto-draft", undefined, { hook_variant: option }), /approved script/);
    assert.throws(() => runner.enqueue(source.id, "approved-continuation", undefined, { hook_variant: { ...option, set_id: "x" } } as any), /invalid/);
  } finally { runner.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

/** ElevenLabs-like files: MP3 at 44.1 kHz with a little silence before the first word. */
async function mp3(file: string, segments: [number, number][], total: number, gain = "0dB") {
  const amplitude = .1 * 10 ** (parseFloat(gain) / 20), on = segments.map(([start, end]) => `between(t,${start},${end})`).join("+");
  await execute("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `aevalsrc='${amplitude}*sin(2*PI*300*t)*(${on})':s=44100:d=${total}`,
    "-ac", "1", "-c:a", "libmp3lame", "-b:a", "128k", file]);
}
const decodeFloat = async (file: string, directory: string, startSample: number) => {
  const raw = path.join(directory, `${randomUUID()}.raw`);
  await execute("ffmpeg", ["-v", "error", "-y", "-i", file, "-af", `atrim=start_sample=${startSample}`, "-f", "f32le", "-acodec", "pcm_f32le", raw]);
  const data = fs.readFileSync(raw); fs.rmSync(raw); return data;
};
const RECORDING = "variant-hook-11111111-2222-4333-8444-555555555555.mp3";

test("an uploaded MP3 hook joins an uploaded MP3 voice: lead matched, the rest sample-identical", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    await mp3(path.join(directory, "audio-upload-control.mp3"), [[.05, 1], [1.45, 3]], 3);
    await mp3(path.join(directory, RECORDING), [[.4, 1.7]], 2.1);
    const snapshot: any = project(directory, { voice_manifest: null, voice_take_id: null, audio_filename: "audio-upload-control.mp3" });
    snapshot.captions.audio_sha256 = sha(path.join(directory, "audio-upload-control.mp3"));
    applyHookVariant(snapshot, { set_id: randomUUID(), hook_id: "hook-2", headline_text: null, recording: { filename: RECORDING, sha256: sha(path.join(directory, RECORDING)) } });
    assert.equal(snapshot.hook_variant.recording.filename, RECORDING);
    const result: any = await spliceVariant(snapshot, directory, execute, RECORDING);
    assert.equal(result.clean, true, result.reason);
    assert.equal(result.report.codec, "pcm_f32le", "a compressed voice is written as float WAV so reused samples stay exact");
    assert.equal(result.report.source_codec, "mp3");
    assert.ok(result.report.hook_lead_trimmed_seconds > .2 && result.report.hook_lead_trimmed_seconds < .35, `the new hook starts where the approved one did (${result.report.hook_lead_trimmed_seconds})`);
    const original = await decodeFloat(path.join(directory, "audio-upload-control.mp3"), directory, result.report.tail_sample);
    const variant = await decodeFloat(path.join(directory, result.filename), directory, result.report.head_samples);
    assert.ok(original.length > 44100 * 4 && variant.equals(original), "every sample after the splice is the approved voice's");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("with an uploaded hook the step needs no voice engine; a hook that cannot join cleanly is refused", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "variants-"));
  try {
    await mp3(path.join(directory, "audio-upload-control.mp3"), [[.05, 1], [1.45, 3]], 3);
    const file = path.join(directory, "project.json");
    const load = () => JSON.parse(fs.readFileSync(file, "utf8")), save = (value: any) => fs.writeFileSync(file, JSON.stringify(value));
    const prepare = async (gain: string) => {
      await mp3(path.join(directory, RECORDING), [[.3, 1.6]], 2, gain);
      const snapshot: any = project(directory, { voice_manifest: null, voice_take_id: null, audio_filename: "audio-upload-control.mp3" });
      snapshot.captions.audio_sha256 = sha(path.join(directory, "audio-upload-control.mp3"));
      applyHookVariant(snapshot, { set_id: randomUUID(), hook_id: "hook-2", headline_text: null, recording: { filename: RECORDING, sha256: sha(path.join(directory, RECORDING)) } });
      save(snapshot);
    };
    const voice = { run: async () => { throw new Error("no voice engine is used for an uploaded hook"); } };
    const step = hookVariantStep({ voice, loadProject: load, saveProject: save, projectDirectory: () => directory });
    await prepare("0dB");
    await step.run({ project: load() } as any);
    const done = load();
    assert.equal(done.hook_variant.splice.state, "done");
    assert.equal(done.voice_manifest, null, "an uploaded voice gets no MyVoice manifest");
    assert.equal(done.audio_derivation.kind, "hook-variant-splice");
    assert.equal(done.audio_derivation.hook_recording.filename, RECORDING);
    assert.match(done.audio_filename, /^voice-variant-[a-f0-9-]{36}\.wav$/);
    assert.equal(done.package.script, OTHER + REST);

    await prepare("14dB");
    await assert.rejects(step.run({ project: load() } as any), /louder/);
    assert.equal(load().hook_variant.splice.state, "refused");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("the recording upload checks the hook and the duration and replaces the previous upload", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "variant-api-")), directory = path.join(root, "project"), uploads = path.join(root, "uploads");
  fs.mkdirSync(directory); fs.mkdirSync(uploads);
  let stored: any = project(directory, { voice_manifest: null });
  const app = express(); app.use(express.json());
  registerHookVariantApi(app, { loadProject: () => structuredClone(stored), saveProject: (value) => { stored = structuredClone(value); }, publicProject: (value) => value,
    projectDirectory: () => directory, enqueue: () => { throw new Error("not used"); }, runs: () => [],
    upload: multer({ dest: uploads }).single("file"),
    audioDuration: async (file) => Number((await execute("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file])).stdout) });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (hook: string, file: string, name: string) => {
    const form = new FormData(); form.append("file", new Blob([fs.readFileSync(file)]), name);
    const response = await fetch(`${base}/api/projects/${stored.id}/hook-variants/${hook}/recording`, { method: "POST", body: form });
    return { status: response.status, body: await response.json() };
  };
  try {
    const short = path.join(root, "short.mp3"), good = path.join(root, "good.mp3");
    await mp3(short, [[0, .3]], .4); await mp3(good, [[.2, 1.6]], 2);
    assert.equal((await send("hook-1", good, "hook.mp3")).status, 400, "the selected hook needs no recording");
    assert.equal((await send("hook-2", short, "hook.mp3")).status, 415, "a click is not a hook");
    assert.equal((await send("hook-2", good, "hook.exe")).status, 415);
    const first = await send("hook-2", good, "hook.mp3");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.match(first.body.recording.filename, /^variant-hook-[a-f0-9-]{36}\.mp3$/);
    assert.ok(fs.existsSync(path.join(directory, first.body.recording.filename)));
    assert.ok(hookVariantCandidates(stored).candidates[0].recording, "the recording belongs to this hook's text");
    const second = await send("hook-2", good, "again.mp3");
    assert.ok(!fs.existsSync(path.join(directory, first.body.recording.filename)), "the replaced upload is removed");
    assert.ok(fs.existsSync(path.join(directory, second.body.recording.filename)));
    stored.story.brief.hooks[1].text = "A different hook with other words entirely here.";
    assert.equal(hookVariantCandidates(stored).candidates[0].recording, null, "a recording of older text is not offered");
    assert.deepEqual(fs.readdirSync(uploads), [], "no temporary upload is left behind");
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("a run with an uploaded hook copies that recording into its own snapshot", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "variant-runs-")), original = path.join(root, "project");
  fs.mkdirSync(original); fs.writeFileSync(path.join(original, "image.png"), "image"); fs.writeFileSync(path.join(original, "voice-take-control.wav"), "audio");
  fs.writeFileSync(path.join(original, RECORDING), "hook");
  const source = project(original, { voice_manifest: null });
  const runner = new WorkflowRunner({ directory: path.join(root, "runs"), loadProject: () => structuredClone(source), projectDirectory: () => original, applyHookVariant,
    steps: [{ id: "variant", effect: "local", run: async () => {} }], accept: async () => ({}) });
  try {
    const recording = { filename: RECORDING, sha256: sha(path.join(original, RECORDING)) };
    const run = runner.enqueue(source.id, "approved-continuation", randomUUID(), { hook_variant: { set_id: randomUUID(), hook_id: "hook-2", headline_text: null, recording } });
    const end = Date.now() + 5000; while (runner.get(run.id).state !== "waiting_for_review") { if (Date.now() > end) throw Error("run did not finish"); await new Promise(r => setTimeout(r, 10)); }
    const { project: snapshot, directory } = runner.snapshot(run.id);
    assert.deepEqual(snapshot.hook_variant.recording, recording);
    assert.equal(fs.readFileSync(path.join(directory, RECORDING), "utf8"), "hook");
    assert.throws(() => runner.enqueue(source.id, "approved-continuation", undefined, { hook_variant: { set_id: randomUUID(), hook_id: "hook-2", headline_text: null,
      recording: { filename: "../project.json", sha256: recording.sha256 } } } as any), /recording is invalid/);
  } finally { runner.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
