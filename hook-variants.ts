/** Hook variants (SH6-01): from an approved script, draft previews that change
 * only the hook passage, the first frame and (optionally) the on-screen
 * headline. The alternative hooks are the brief's other two hooks, written for
 * the same central question, so no AI request is made. The rest of the voice
 * is reused sample for sample: the new hook alone is either an uploaded
 * recording (for a voice made outside Studio, such as ElevenLabs) or a MyVoice
 * take with the same voice, seed and speed, and Studio splices it onto the
 * approved voice at a measured pause. When a MyVoice splice cannot be clean,
 * the variant is synthesized in full with the same settings; an uploaded hook
 * that cannot be joined cleanly is refused with the reason. A variant is a
 * labelled draft preview; it is never approved automatically.
 */
import type { Express, RequestHandler } from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { inputError } from "./studio-core.js";
import { execute } from "./studio-runtime.js";
import { hookTextIssues, narrationIssues, notesAllowCallToAction } from "./content-prompts.js";
import { headlineIssues } from "./shorts-preset.js";
import { voiceTextSHA256 } from "./voice-manifest.js";
import { preparePronunciation } from "./pronunciation.js";
import { VARIANT_RECORDING_NAME, type HookVariantOption, type WorkflowOptions, type WorkflowStep } from "./workflow-runner.js";

export const HOOK_VARIANT_VERSION = 1;
/** A splice is clean only in a real pause, at a matching level and in the same audio format. */
export const SPLICE = { minimumPauseSeconds: .12, tailLeadSeconds: .12, loudnessToleranceDb: 3, quietDb: -35, maxVariants: 2 } as const;
/** An uploaded hook: one short recording of the alternative hook's text. */
export const RECORDING = { extensions: [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"], minimumSeconds: .8, maximumSeconds: 20, leadMarginSeconds: .05 } as const;
const round = (value: number) => Math.round(value * 1000) / 1000;
const wordsOf = (text: string) => String(text || "").trim().split(/\s+/u).filter(Boolean);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const uuidFrom = (value: string) => { const d = sha(value); return `${d.slice(0, 8)}-${d.slice(8, 12)}-5${d.slice(13, 16)}-8${d.slice(17, 20)}-${d.slice(20, 32)}`; };

function selectedHook(project: any) {
  const hooks = Array.isArray(project?.story?.brief?.hooks) ? project.story.brief.hooks : [];
  return { hooks, selected: hooks.find((hook: any) => hook?.id === project?.story?.selected_hook_id) || null };
}

/** Where the approved take can be cut: inside the pause after the hook's last word. */
export function controlSplice(project: any) {
  const { selected } = selectedHook(project);
  const words = Array.isArray(project?.captions?.words) ? project.captions.words : [];
  const count = wordsOf(selected?.text).length;
  if (!selected || !count || words.length <= count) return null;
  const hookEnd = Number(words[count - 1]?.end), nextStart = Number(words[count]?.start);
  if (!Number.isFinite(hookEnd) || !Number.isFinite(nextStart)) return null;
  const pause = nextStart - hookEnd;
  const firstStart = Number(words[0]?.start);
  return { hook_word_count: count, first_word_start: Number.isFinite(firstStart) ? round(Math.max(0, firstStart)) : 0, hook_end: round(hookEnd), next_start: round(nextStart), pause_seconds: round(pause),
    clean_pause: pause >= SPLICE.minimumPauseSeconds, tail_start: round(Math.max(hookEnd + .02, nextStart - SPLICE.tailLeadSeconds)) };
}

/** The approved script with another hook in place of the selected one. */
export function variantScript(project: any, hook: any): string {
  const { selected } = selectedHook(project);
  return `${hook.text}${String(project.package.script).slice(selected.text.length)}`;
}

/** The editor's uploaded recording of this hook, while the hook's text is unchanged. */
export function hookRecording(project: any, hook: any) {
  const record = project?.hook_variant_recordings?.[hook?.id];
  if (!record || record.text_sha256 !== sha(String(hook?.text ?? "")) || !VARIANT_RECORDING_NAME.test(String(record.filename)) || !/^[a-f0-9]{64}$/.test(String(record.sha256))) return null;
  return record as { filename: string; sha256: string; duration_seconds: number; text_sha256: string; uploaded_at: string };
}

/** What blocks variants, and each alternative hook with its own local checks.
 * A voice made outside Studio (no MyVoice manifest) needs one uploaded
 * recording per alternative hook; a MyVoice voice can use either. */
export function hookVariantCandidates(project: any) {
  const blocking: string[] = [];
  const { hooks, selected } = selectedHook(project);
  const script = String(project?.package?.script || "");
  if (project?.package?.status !== "editor_approved") blocking.push("Approve the script first; variants change only the hook of an approved script.");
  if (!selected || hooks.length < 2) blocking.push("Variants use the brief's other hooks; prepare a story brief first.");
  else if (!script.startsWith(selected.text) || project.package?.story?.hook_id !== selected.id) blocking.push("The script no longer begins with the selected hook; prepare the variants from a script drafted from the brief.");
  if (!project?.captions?.words?.length || !/^[a-f0-9]{64}$/.test(String(project?.captions?.audio_sha256 || ""))) blocking.push("Align the adopted voice first; the splice point comes from the word timing.");
  const splice = blocking.length ? null : controlSplice(project);
  if (!blocking.length && !splice) blocking.push("The word timing does not cover the hook and the next sentence.");
  const payoff = (project?.package?.story?.narrative_beats || []).at?.(-1)?.excerpt;
  // The editor already approved the rest of the script (a channel sign-off, for example):
  // a variant is held only to what its new hook changes.
  const checks = { ending: payoff, allowCallToAction: notesAllowCallToAction(project?.manual_notes) };
  const approved = new Set(script ? narrationIssues(script, checks) : []);
  const candidates = selected ? hooks.filter((hook: any) => hook?.id !== selected.id).map((hook: any) => {
    const full = selected && script.startsWith(selected.text) ? variantScript(project, hook) : "";
    const issues = [...hookTextIssues(String(hook.text || "")), ...narrationIssues(String(hook.text || ""), { allowCallToAction: checks.allowCallToAction }),
      ...(full ? narrationIssues(full, checks).filter(issue => !approved.has(issue)) : [])];
    if (Array.from(full).length > 2000) issues.push("With this hook the script exceeds the 2,000-character voice limit.");
    if (!(project?.analysis?.result?.regions || []).some((region: any) => region.id === hook.opening_region_id)) issues.push("This hook's opening region is no longer in the analysis.");
    const recording = hookRecording(project, hook);
    return { hook_id: hook.id, family: hook.family, text: hook.text, opening_region_id: hook.opening_region_id, script: full, issues: [...new Set(issues)],
      recording: recording ? { filename: recording.filename, duration_seconds: recording.duration_seconds, uploaded_at: recording.uploaded_at } : null };
  }) : [];
  return { blocking, voice_source: project?.voice_manifest ? "myvoice" as const : "uploaded" as const,
    control: selected ? { hook_id: selected.id, text: selected.text, splice } : null, candidates };
}

/** Prepares a production-run snapshot: it first synthesizes the new hook alone. */
export function applyHookVariant(snapshot: any, option: HookVariantOption) {
  const { blocking, control, candidates } = hookVariantCandidates(snapshot);
  if (blocking.length) throw inputError(blocking[0], 409);
  const candidate = candidates.find(item => item.hook_id === option.hook_id);
  if (!candidate || candidate.issues.length) throw inputError(candidate ? `This hook cannot replace the selected one: ${candidate.issues[0]}` : "Choose one of the brief's other hooks.");
  if (option.headline_text) { const issues = headlineIssues(option.headline_text); if (issues.length) throw inputError(issues.join(" ")); }
  const hook = snapshot.story.brief.hooks.find((item: any) => item.id === option.hook_id);
  const beats = (snapshot.package.story?.narrative_beats || []).map((beat: any, index: number) => index === 0
    ? { ...beat, excerpt: `${hook.text}${String(beat.excerpt).slice(control!.text.length)}`, region_id: hook.opening_region_id } : beat);
  const request = snapshot.voice_manifest?.request || {};
  snapshot.hook_variant = { version: HOOK_VARIANT_VERSION, set_id: option.set_id, hook_id: hook.id, family: hook.family, control_hook_id: control!.hook_id,
    script: candidate.script, headline_text: option.headline_text, narrative_beats: beats, recording: option.recording ?? null,
    control: { audio_filename: snapshot.audio_filename, audio_sha256: snapshot.captions.audio_sha256, script_sha256: voiceTextSHA256(snapshot.package.script),
      voice_take_id: snapshot.voice_take_id ?? null, ...control!.splice,
      voice_request: { seed: Number.isInteger(request.seed) ? request.seed : null, speed: typeof request.speed === "number" ? request.speed : null } },
    splice: { state: "pending" } };
  // During the voice phase the snapshot speaks only the new hook.
  snapshot.package = { ...snapshot.package, script: hook.text, status: "draft_needs_editor_approval",
    story: { ...(snapshot.package.story || {}), hook_id: hook.id, narrative_beats: beats.length ? [{ ...beats[0], excerpt: hook.text }] : [] } };
  snapshot.story = { ...snapshot.story, selected_hook_id: hook.id };
  for (const key of ["audio_filename", "audio_duration", "voice_manifest", "voice_take_id", "captions"]) snapshot[key] = null;
  delete snapshot.audio_derivation; delete snapshot.voice_lead_trim; delete snapshot.visual_layers;
  if (option.headline_text && snapshot.presentation?.shorts) snapshot.presentation.shorts = { ...snapshot.presentation.shorts, headline: { ...snapshot.presentation.shorts.headline, text: option.headline_text } };
}

/** The first shot opens on the new hook's region; later shots and accents follow the time shift. */
function retime(project: any, region: any, tailStart: number, delta: number) {
  const shift = (time: number) => time >= tailStart - 1e-6 ? round(time + delta) : time;
  project.package.visual_beats = (project.package.visual_beats || []).map((beat: any, index: number) => {
    const next = { ...beat, start_seconds: index === 0 ? 0 : shift(Number(beat.start_seconds)), end_seconds: shift(Number(beat.end_seconds)) };
    if (index === 0 && region) {
      Object.assign(next, { region_id: region.id, focus_label: region.label, x: region.anchor_x ?? .5, y: region.anchor_y ?? .5 });
      if (next.hook_x !== undefined) Object.assign(next, { hook_x: next.x, hook_y: next.y });
      for (const key of ["path_from_x", "path_from_y", "path_from_zoom"]) delete next[key];
    }
    return next;
  });
  project.package.visual_effects = (project.package.visual_effects || []).filter((effect: any) => Number(effect.start_seconds) >= tailStart)
    .map((effect: any) => ({ ...effect, start_seconds: round(Number(effect.start_seconds) + delta), end_seconds: round(Number(effect.end_seconds) + delta) }));
}

type Run = typeof execute;
const probe = async (run: Run, file: string) => {
  const parsed = JSON.parse((await run("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate,channels:format=duration", "-of", "json", file], { timeout: 30000 })).stdout);
  return { codec: String(parsed.streams?.[0]?.codec_name || ""), sample_rate: Number(parsed.streams?.[0]?.sample_rate), channels: Number(parsed.streams?.[0]?.channels), duration: Number(parsed.format?.duration) };
};
const meanVolume = async (run: Run, file: string, start: number, length: number) => {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-ss", String(start), "-t", String(Math.max(.05, length)), "-i", file, "-af", "volumedetect", "-f", "null", "-"], { timeout: 60000 });
  return { mean: Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)?.[1] ?? -91), max: Number(/max_volume: (-?[\d.]+) dB/.exec(stderr)?.[1] ?? -91) };
};
/** Where speech starts and ends: the end of the leading silence (or 0) and the
 * start of the trailing silence (or the duration). */
async function speechSpan(run: Run, file: string, duration: number) {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "silencedetect=noise=-40dB:d=0.1", "-f", "null", "-"], { timeout: 60000 });
  const starts = [...stderr.matchAll(/silence_start: (-?[\d.]+)/g)].map(match => Number(match[1]));
  const ends = [...stderr.matchAll(/silence_end: (-?[\d.]+)/g)].map(match => Number(match[1]));
  const last = starts.at(-1);
  const end = last !== undefined && last > .01 && (ends.length < starts.length || Math.abs((ends.at(-1) ?? 0) - duration) < .02) ? Math.max(.1, last) : duration;
  const start = starts.length && starts[0] <= .01 && ends.length && ends[0] < end ? ends[0] : 0;
  return { start, end };
}
async function pcmSha256(run: Run, file: string, startSample: number, directory: string) {
  const raw = path.join(directory, `.variant-pcm-${randomUUID()}.raw`);
  try {
    await run("ffmpeg", ["-v", "error", "-y", "-i", file, "-af", `atrim=start_sample=${startSample}`, "-f", "f32le", "-acodec", "pcm_f32le", raw], { timeout: 120000 });
    return createHash("sha256").update(fs.readFileSync(raw)).digest("hex");
  } finally { fs.rmSync(raw, { force: true }); }
}
async function fileSha256(file: string) { const hash = createHash("sha256"); for await (const chunk of fs.createReadStream(file)) hash.update(chunk); return hash.digest("hex"); }

/** Splices the new hook onto the approved voice, or says why that would not be
 * clean. The new hook is converted to the approved voice's sample rate and
 * channels and starts its speech where the approved hook did; everything after
 * the splice point is the approved voice, sample for sample (verified). A
 * compressed approved voice (MP3 from ElevenLabs, for example) is written as
 * 32-bit float WAV so the reused samples stay exact. */
export async function spliceVariant(project: any, directory: string, run: Run = execute, hookFilename: string = project.audio_filename) {
  const variant = project.hook_variant, control = variant.control;
  const controlFile = path.join(directory, control.audio_filename), hookFile = path.join(directory, hookFilename);
  const refuse = (reason: string) => ({ clean: false as const, reason });
  if (!control.clean_pause) return refuse(`The pause after the approved hook is ${control.pause_seconds}s, shorter than ${SPLICE.minimumPauseSeconds}s.`);
  if (!fs.existsSync(controlFile) || await fileSha256(controlFile) !== control.audio_sha256) return refuse("The approved voice file changed after the variant was prepared.");
  const [original, hook] = [await probe(run, controlFile), await probe(run, hookFile)];
  if (!(original.sample_rate > 0) || ![1, 2].includes(original.channels) || !(hook.duration > 0)) return refuse("The approved voice or the new hook could not be read as mono or stereo audio.");
  const quiet = await meanVolume(run, controlFile, Math.max(0, control.tail_start - .03), .06);
  if (quiet.max > SPLICE.quietDb) return refuse("The approved take is not quiet at the splice point.");
  const span = await speechSpan(run, hookFile, hook.duration);
  // The new hook starts speaking where the approved hook did, never later than recorded.
  const offset = round(Math.max(0, span.start - Math.max(0, Number(control.first_word_start) || 0) - RECORDING.leadMarginSeconds));
  if (span.end - offset < .3) return refuse("The new hook has almost no speech.");
  const [before, after] = [await meanVolume(run, controlFile, 0, control.hook_end), await meanVolume(run, hookFile, offset, span.end - offset)];
  const difference = round(after.mean - before.mean);
  if (Math.abs(difference) > SPLICE.loudnessToleranceDb) return refuse(`The new hook is ${Math.abs(difference).toFixed(1)} dB ${difference > 0 ? "louder" : "quieter"} than the approved hook.`);
  const rate = original.sample_rate, pause = control.tail_start - control.hook_end, layout = original.channels === 1 ? "mono" : "stereo";
  const codec = /^pcm_/.test(original.codec) ? original.codec : "pcm_f32le";
  const headSamples = Math.round((span.end - offset + pause) * rate), tailSample = Math.round(control.tail_start * rate);
  const output = path.join(directory, `voice-variant-${randomUUID()}.wav`), temporary = `${output}.tmp.wav`;
  const fadeStart = round(headSamples / rate - .01);
  try {
    await run("ffmpeg", ["-v", "error", "-y", "-i", hookFile, "-i", controlFile, "-filter_complex",
      `[0:a]atrim=start=${offset},asetpts=N/SR/TB,aresample=${rate},aformat=sample_rates=${rate}:channel_layouts=${layout},apad,atrim=end_sample=${headSamples},asetpts=N/SR/TB,afade=t=out:st=${fadeStart}:d=0.01[head];`
      + `[1:a]atrim=start_sample=${tailSample},asetpts=N/SR/TB[tail];[head][tail]concat=n=2:v=0:a=1[out]`,
      "-map", "[out]", "-c:a", codec, "-ar", String(rate), "-ac", String(original.channels), temporary], { timeout: 180000 });
    const [reusedOriginal, reusedVariant] = [await pcmSha256(run, controlFile, tailSample, directory), await pcmSha256(run, temporary, headSamples, directory)];
    if (reusedOriginal !== reusedVariant) return refuse("The reused passages would not be sample-identical.");
    const result = await probe(run, temporary);
    fs.renameSync(temporary, output);
    return { clean: true as const, filename: path.basename(output), duration: result.duration, delta: round(headSamples / rate - control.tail_start),
      report: { method: "passage-splice", reused_from_seconds: control.tail_start, reused_pcm_sha256: reusedVariant, original_reused_pcm_sha256: reusedOriginal,
        hook_speech_seconds: round(span.end - offset), hook_lead_trimmed_seconds: offset, head_samples: headSamples, tail_sample: tailSample,
        loudness_difference_db: difference, sample_rate: rate, channels: original.channels, codec, source_codec: original.codec, hook_codec: hook.codec } };
  } finally { fs.rmSync(temporary, { force: true }); }
}

type VoiceRunner = { run: (context: any, slot: "voice_operation" | "variant_hook_operation") => Promise<void> };
/** The workflow step: the new hook alone (uploaded or MyVoice), then the splice
 * (or, for MyVoice, the full-voice fallback). */
export function hookVariantStep(deps: { voice: VoiceRunner; loadProject: (id: string) => any; saveProject: (p: any) => void;
  projectDirectory: (id: string) => string; execute?: Run }): WorkflowStep {
  return { id: "variant", effect: "idempotent-tts", run: async (context) => {
    const initial = deps.loadProject(context.project.id), variant = initial.hook_variant;
    if (!variant || ["done", "fallback"].includes(variant.splice?.state)) return;
    let outcome: any = null;
    const directory = deps.projectDirectory(initial.id);
    if (variant.control.clean_pause && variant.recording) {
      const file = path.join(directory, variant.recording.filename);
      outcome = !fs.existsSync(file) || await fileSha256(file) !== variant.recording.sha256
        ? { clean: false, reason: "The uploaded hook recording is missing or changed after the variant was queued." }
        : await spliceVariant(initial, directory, deps.execute || execute, variant.recording.filename);
    } else if (variant.control.clean_pause) {
      await deps.voice.run({ ...context, project: initial }, "variant_hook_operation");
      const staged = deps.loadProject(initial.id);
      outcome = await spliceVariant(staged, directory, deps.execute || execute);
    } else outcome = { clean: false, reason: `The pause after the approved hook is ${variant.control.pause_seconds}s, too short for a clean splice.` };
    const project = deps.loadProject(initial.id), current = project.hook_variant;
    const region = (project.analysis?.result?.regions || []).find((item: any) => item.id === project.story?.brief?.hooks?.find((hook: any) => hook.id === current.hook_id)?.opening_region_id);
    const hookTake = project.voice_manifest ? { take_id: project.voice_take_id ?? project.voice_manifest.take_id, sha256: project.voice_manifest.audio?.sha256 ?? null } : null;
    project.package = { ...project.package, script: current.script, story: { ...(project.package.story || {}), narrative_beats: current.narrative_beats } };
    project.captions = null;
    if (!outcome.clean && current.recording) {
      // An uploaded hook cannot be re-spoken here: say why and keep the run's record.
      current.splice = { state: "refused", method: "uploaded-hook", reason: outcome.reason };
      project.hook_variant = current; deps.saveProject(project);
      throw inputError(`The uploaded hook could not be joined to the approved voice cleanly: ${outcome.reason} Record the hook again with the approved voice's settings, upload it and create the variant again.`, 409);
    }
    if (outcome.clean && current.recording) {
      project.voice_manifest = null; project.voice_take_id = null;
      project.audio_derivation = { kind: "hook-variant-splice", filename: outcome.filename,
        source: { filename: current.control.audio_filename, sha256: current.control.audio_sha256 },
        hook_recording: { filename: current.recording.filename, sha256: current.recording.sha256 }, reused_from_seconds: current.control.tail_start,
        note: "The new hook is the editor's uploaded recording; everything after it is the approved voice, sample for sample." };
      project.audio_filename = outcome.filename; project.audio_duration = outcome.duration;
      retime(project, region, current.control.tail_start, outcome.delta);
      current.splice = { state: "done", ...outcome.report, delta_seconds: outcome.delta, hook_recording: current.recording };
    } else if (outcome.clean) {
      const pronunciation = preparePronunciation(current.script, project.pronunciation?.entries ?? []);
      project.voice_manifest = { ...project.voice_manifest, script_sha256: voiceTextSHA256(current.script), pronunciation, spoken_sha256: pronunciation.spoken_sha256,
        audio: { ...(project.voice_manifest?.audio || {}), sha256: await fileSha256(path.join(deps.projectDirectory(project.id), outcome.filename)), duration_seconds: outcome.duration },
        composition: { kind: "hook-variant-splice", hook_take: hookTake, approved_take_id: current.control.voice_take_id, approved_audio_sha256: current.control.audio_sha256,
          reused_from_seconds: current.control.tail_start, note: "The new hook is a fresh MyVoice take; everything after it is the approved take, sample for sample." } };
      project.audio_filename = outcome.filename; project.audio_duration = outcome.duration; project.voice_take_id = null;
      retime(project, region, current.control.tail_start, outcome.delta);
      current.splice = { state: "done", ...outcome.report, delta_seconds: outcome.delta, hook_take: hookTake };
    } else {
      // Not clean: the variant is spoken in full by the next step, with the same voice, seed and speed.
      for (const key of ["audio_filename", "audio_duration", "voice_manifest", "voice_take_id"]) project[key] = null;
      retime(project, region, Infinity, 0);
      current.splice = { state: "fallback", method: "full-resynthesis", reason: outcome.reason, hook_take: hookTake };
    }
    project.hook_variant = current;
    deps.saveProject(project);
  } };
}

type Dependencies = { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any; projectDirectory: (id: string) => string;
  enqueue: (id: string, mode: "approved-continuation", requestId: string, options: WorkflowOptions) => any; runs: (projectId: string) => any[];
  /** Multipart handler for one file field named "file", and the measured audio duration. */
  upload: RequestHandler; audioDuration: (file: string) => Promise<number | null>; execute?: Run };
export function registerHookVariantApi(app: Express, deps: Dependencies) {
  const runsOf = (projectId: string) => deps.runs(projectId).filter(run => run.options?.hook_variant).map(run => ({ id: run.id, state: run.state, created_at: run.created_at,
    set_id: run.options.hook_variant.set_id, hook_id: run.options.hook_variant.hook_id, error: run.error ?? null }));
  // One recording per alternative hook, tied to that hook's exact text.
  app.post("/api/projects/:project_id/hook-variants/:hook_id/recording", deps.upload, async (req, res, next) => {
    const uploaded = (req as any).file as { path: string; originalname?: string } | undefined;
    try {
      if (!uploaded) throw inputError("No recording was uploaded.");
      const extension = path.extname(uploaded.originalname || "").toLowerCase();
      if (!(RECORDING.extensions as readonly string[]).includes(extension)) throw inputError(`Upload the hook as ${RECORDING.extensions.join(", ")}.`, 415);
      const project = deps.loadProject(req.params.project_id), { hooks, selected } = selectedHook(project);
      const hook = hooks.find((item: any) => item?.id === req.params.hook_id);
      if (!hook || hook.id === selected?.id) throw inputError("Choose one of the brief's other hooks.");
      const duration = await deps.audioDuration(uploaded.path);
      if (!duration || duration < RECORDING.minimumSeconds || duration > RECORDING.maximumSeconds)
        throw inputError(`A hook recording lasts between ${RECORDING.minimumSeconds} and ${RECORDING.maximumSeconds} seconds; upload only the hook, not the whole script.`, 415);
      await (deps.execute || execute)("ffmpeg", ["-v", "error", "-xerror", "-i", uploaded.path, "-map", "0:a:0", "-f", "null", "-"], { timeout: 60000 });
      const filename = `variant-hook-${randomUUID()}${extension}`, target = path.join(deps.projectDirectory(project.id), filename);
      fs.renameSync(uploaded.path, target);
      try {
        const current = deps.loadProject(project.id), previous = current.hook_variant_recordings?.[hook.id]?.filename;
        const record = { filename, sha256: await fileSha256(target), duration_seconds: round(duration), text_sha256: sha(String(hook.text)), uploaded_at: new Date().toISOString() };
        current.hook_variant_recordings = { ...(current.hook_variant_recordings || {}), [hook.id]: record };
        deps.saveProject(current);
        // Queued runs copied their recording into their own snapshot; the replaced upload is no longer used.
        if (typeof previous === "string" && VARIANT_RECORDING_NAME.test(previous) && previous !== filename) fs.rmSync(path.join(deps.projectDirectory(project.id), previous), { force: true });
        res.json({ hook_id: hook.id, recording: { filename, duration_seconds: record.duration_seconds, uploaded_at: record.uploaded_at }, project: deps.publicProject(current) });
      } catch (error) { fs.rmSync(target, { force: true }); throw error; }
    } catch (error) { next(error); } finally { if (uploaded?.path && fs.existsSync(uploaded.path)) fs.rmSync(uploaded.path, { force: true }); }
  });
  app.get("/api/projects/:project_id/hook-variants", (req, res, next) => { try {
    const project = deps.loadProject(req.params.project_id);
    res.json({ ...hookVariantCandidates(project), sets: project.hook_variant_sets || [], runs: runsOf(project.id),
      note: "Each variant changes only the hook, its first frame and optionally the headline. Compare variants only with real results imported in Experiments; nothing is approved automatically.",
      recording_rules: { extensions: RECORDING.extensions, minimum_seconds: RECORDING.minimumSeconds, maximum_seconds: RECORDING.maximumSeconds } });
  } catch (error) { next(error); } });
  app.post("/api/projects/:project_id/hook-variants", async (req, res, next) => { try {
    const body = req.body || {};
    if (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["hook_ids", "headlines", "set_id", "shorts"].includes(key))) throw inputError("The variant request has unsupported fields.");
    const ids = body.hook_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > SPLICE.maxVariants || new Set(ids).size !== ids.length) throw inputError("Choose one or two of the brief's other hooks.");
    if (body.set_id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(String(body.set_id))) throw inputError("The variant set identity must be a canonical UUID.");
    const headlines = body.headlines ?? {};
    if (!headlines || typeof headlines !== "object" || Array.isArray(headlines)) throw inputError("Headlines are given per hook.");
    const project = deps.loadProject(req.params.project_id), { blocking, candidates, control, voice_source } = hookVariantCandidates(project);
    if (blocking.length) throw inputError(blocking[0], 409);
    const recordings: Record<string, { filename: string; sha256: string }> = {};
    for (const id of ids) {
      const candidate = candidates.find(item => item.hook_id === id);
      if (!candidate) throw inputError("Choose one of the brief's other hooks.");
      if (candidate.issues.length) throw inputError(`Hook ${id} cannot replace the selected one: ${candidate.issues[0]}`);
      if (headlines[id] && headlineIssues(headlines[id]).length) throw inputError(headlineIssues(headlines[id]).join(" "));
      const recording = hookRecording(project, project.story.brief.hooks.find((hook: any) => hook.id === id));
      if (!recording && voice_source === "uploaded") throw inputError(`Upload the recording of hook ${id} first: speak its text with the approved voice's settings (in ElevenLabs, for example) and upload the file.`, 409);
      if (recording) {
        const file = path.join(deps.projectDirectory(project.id), recording.filename);
        if (!fs.existsSync(file) || await fileSha256(file) !== recording.sha256) throw inputError(`The recording of hook ${id} is missing or changed. Upload it again.`, 409);
        recordings[id] = { filename: recording.filename, sha256: recording.sha256 };
      }
    }
    const audio = path.join(deps.projectDirectory(project.id), project.audio_filename || "");
    if (!project.audio_filename || !fs.existsSync(audio) || await fileSha256(audio) !== project.captions.audio_sha256) throw inputError("The word timing belongs to another voice file. Align the adopted voice again.", 409);
    const setId = body.set_id || randomUUID();
    const runs = ids.map((id: string) => ({ hook_id: id, run: deps.enqueue(project.id, "approved-continuation", uuidFrom(`${setId}:${id}`),
      { hook_variant: { set_id: setId, hook_id: id, headline_text: headlines[id] ? String(headlines[id]).trim() : null, ...(recordings[id] ? { recording: recordings[id] } : {}) },
        ...(body.shorts === true ? { shorts: true } : {}) }) }));
    const current = deps.loadProject(project.id);
    const sets = (current.hook_variant_sets || []).filter((set: any) => set.set_id !== setId);
    current.hook_variant_sets = [...sets, { set_id: setId, created_at: new Date().toISOString(), control_hook_id: control!.hook_id,
      control_script_sha256: voiceTextSHA256(project.package.script), splice_point_seconds: control!.splice?.tail_start ?? null,
      variants: runs.map((item: any) => ({ hook_id: item.hook_id, run_id: item.run.id, hook_source: recordings[item.hook_id] ? "uploaded" : "myvoice" })) }].slice(-10);
    deps.saveProject(current);
    res.status(202).json({ set_id: setId, runs: runs.map((item: any) => ({ hook_id: item.hook_id, run_id: item.run.id, state: item.run.state })), project: deps.publicProject(current) });
  } catch (error) { next(error); } });
}
