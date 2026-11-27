import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inputError } from "./studio-core.js";
import { narrativePayoffSeconds } from "./narrative-camera.js";

export const experimentSchemaVersion = 1 as const;
export const measurementWindows = { "24h": 24, "72h": 72, "7d": 168 } as const;
export const experimentMetrics = {
  raw_views: { label: "Raw views", unit: "count" }, engaged_views: { label: "Engaged views", unit: "count" },
  stayed_to_watch_rate: { label: "Stayed to watch", unit: "percent" },
  average_view_duration_seconds: { label: "Average view duration", unit: "seconds" },
  average_percentage_viewed: { label: "Average percentage viewed", unit: "percent" },
  completion_rate: { label: "Completion rate", unit: "percent" }, replay_rate: { label: "Replay rate", unit: "percent" },
  shares: { label: "Shares", unit: "count" }, saves: { label: "Saves", unit: "count" },
  likes: { label: "Likes", unit: "count" }, comments: { label: "Comments", unit: "count" },
  retention_curve: { label: "Reported retention curve", unit: "percent" },
  // Platform-specific signals (SH0-02). Instagram reports reach, sends and a skip
  // rate; each row still carries its own definition and source.
  reach: { label: "Accounts reached", unit: "count" },
  non_follower_reach_share: { label: "Reach from non-followers", unit: "percent" },
  sends: { label: "Sends (shared in messages)", unit: "count" },
  shares_per_reach: { label: "Shares per reach", unit: "percent" },
  skip_rate: { label: "Skip rate", unit: "percent" },
} as const;
/** Rates that may be derived from an explicit numerator and denominator. */
const DERIVABLE = ["stayed_to_watch_rate", "completion_rate", "replay_rate", "shares_per_reach", "non_follower_reach_share", "skip_rate"];
const AT_MOST_100 = ["completion_rate", "stayed_to_watch_rate", "non_follower_reach_share", "skip_rate"];
export const VARIANT_ROLES = ["control", "variant"] as const;
export type MetricName = keyof typeof experimentMetrics;
export type MeasurementWindow = keyof typeof measurementWindows;
export type ExperimentVariable = "hook" | "reveal" | "duration" | "voice" | "captions" | "mix" | "ending" | "headline";
export const experimentVariables: ExperimentVariable[] = ["hook", "reveal", "duration", "voice", "captions", "mix", "ending", "headline"];
/** Factors that exports made before they existed did not record; their absence is not a missing control. */
const OPTIONAL_FACTORS = new Set<ExperimentVariable>(["reveal", "headline"]);
export const experimentHeuristics = {
  label: "Internal comparison heuristics; these are not platform rules or statistical proof.",
  minimum_matched_pairs: 3, minimum_denominator_per_publication: 100,
  maximum_age_difference_fraction: .1, maximum_duration_difference_fraction: .05,
};
const SHA = /^[a-f0-9]{64}$/;
const stable = (value: any): any => Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const experimentHash = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value)), "utf8").digest("hex");
const text = (value: unknown, limit = 1000): string | null => typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : null;
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const bool = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;
const sha = (value: unknown): string | null => typeof value === "string" && SHA.test(value) ? value : null;
const snapshot = (value: any) => value == null ? null : JSON.parse(JSON.stringify(value));

export type ExperimentManifest = {
  schema_version: 1; variant_id: string; manifest_sha256: string; project_id: string; project_revision: number | null;
  created_at: string; title: string | null; artwork: { artist: string | null; title: string | null };
  assets: { image: string | null; audio: string | null; music: string | null; video: string | null; captions: string | null };
  render: { validated: boolean; profile: string | null; duration_seconds: number | null; narration_duration_seconds: number | null;
    resolution: string | null; fps: number | null; metadata_sha256: string };
  story: { script_sha256: string | null; hook_text: string | null; hook_origin: "stored" | "first-sentence" | "unavailable";
    first_frame: any; reveal_seconds: number | null; reveal_origin: "stored" | "narrative-payoff-alignment" | "unavailable"; evidence_version: string | null };
  voice: { take_id: string | null; reference_sha256: string | null; master_sha256: string | null; controls: any; manifest_sha256: string | null;
    /** Present only when the exported voice was derived from another file (a lead trim). */
    derivation?: { kind: string | null; trim_seconds: number | null; source_sha256: string | null } };
  camera: { plan_sha256: string | null; beat_count: number; beats: { start: number; end: number; region: string | null }[] };
  captions: { burned: boolean | null; settings: any; alignment: string | null };
  mix: { music_used: boolean | null; music_sha256: string | null; settings: any };
  ending: { enabled: boolean | null; duration_seconds: number | null; settings: any };
  factors: Record<Exclude<ExperimentVariable, "headline">, string | null> & { headline?: string | null };
  controls: { image: string | null; camera_body: string | null; script_body: string | null; publishing: string | null; render_format: string | null };
  notes: string[];
};

export function buildExportManifest(project: any, options: { artifactHashes?: Partial<ExperimentManifest["assets"]>;
  createdAt?: string; voiceManifest?: any } = {}): ExperimentManifest {
  if (!project || typeof project.id !== "string" || !/^[a-f0-9]{32}$/.test(project.id)) throw inputError("A valid project is required for an experiment manifest.");
  const script = text(project.package?.script, 50000), beats = Array.isArray(project.package?.visual_beats) ? project.package.visual_beats : [];
  // The narrative flow keeps its three hooks in story.brief.hooks and records on
  // the package which hook and brief the script was drafted from. The script must
  // still begin with that hook; otherwise only its first sentence is known.
  const drafted = project.package?.story, hooks = project.story?.brief?.hooks;
  const briefHook = Array.isArray(hooks) && typeof drafted?.hook_id === "string" && drafted.hook_id === project.story?.selected_hook_id
    && (drafted.brief_id == null || drafted.brief_id === project.story?.brief_id) ? hooks.find((item: any) => item?.id === drafted.hook_id)?.text : undefined;
  const storedHook = text(briefHook ?? project.story?.selected_hook?.text ?? project.story?.hook?.text ?? project.story_brief?.hook_text ?? project.package?.hook);
  const hook = storedHook && script?.startsWith(storedHook) ? storedHook : script?.match(/^[\s\S]*?[.!?](?:["”’']|$|\s)/)?.[0]?.trim() ?? script?.slice(0, 240) ?? null;
  const hookOrigin = !hook ? "unavailable" : hook === storedHook ? "stored" : "first-sentence";
  const explicitReveal = number(project.story?.reveal_seconds ?? project.story_brief?.reveal_seconds ?? project.package?.reveal_seconds);
  // Otherwise the reveal is where the payoff passage really starts in the aligned
  // voice. Estimated timing or beats from an earlier script leave it unknown.
  const alignedReveal = explicitReveal == null ? narrativePayoffSeconds(drafted?.narrative_beats, project.captions?.words) : null;
  const reveal = explicitReveal ?? alignedReveal;
  const first = beats[0] ? Object.fromEntries(["region_id", "x", "y", "zoom", "hook_region_id", "hook_x", "hook_y", "hook_zoom", "edit_instruction", "transition"]
    .map(key => [key, beats[0][key] ?? null])) : null;
  const controls = options.voiceManifest?.request ?? project.voice_controls ?? null;
  const voiceControls = controls ? {
    engine: text(controls.engine, 40), preset: text(controls.preset, 80), speed: number(controls.speed), cleanup: bool(controls.cleanup),
    direction_mode: text(controls.direction_mode, 40), seed: number(controls.seed),
    passages: Array.isArray(controls.paragraphs) ? controls.paragraphs.map((row: any) => ({ preset: text(row.preset, 80), engine: text(row.engine, 40), speed: number(row.speed), seed: number(row.seed) })) : null,
  } : null;
  const assets = Object.fromEntries(["image", "audio", "music", "video", "captions"].map(key => [key, sha(options.artifactHashes?.[key])])) as ExperimentManifest["assets"];
  const rendered = project.render ?? {};
  const burned = bool(rendered.captions_burned), musicUsed = bool(rendered.music_used);
  const captionSettings = burned === false ? null : snapshot(project.caption_settings ?? null);
  // Record the sound that was actually mixed into this export. Listening
  // attestations are not audio, and a music level is irrelevant without music.
  const report = rendered.sound_mix_report;
  const mixSettings = report && typeof report === "object" && !Array.isArray(report) ? {
    voice_policy: text(report.policy?.voice_policy, 40), target_lufs: number(report.policy?.target_lufs),
    music_gain: musicUsed === false ? null : number(report.policy?.music_gain),
    music_during_ending: musicUsed === false ? null : bool(report.policy?.music_during_ending),
    applied_voice_gain_db: number(report.voice?.applied_gain_db),
    accents: (Array.isArray(report.accents) ? report.accents : []).slice(0, 8).map((accent: any) => ({ asset_id: text(accent?.asset_id, 80),
      start_seconds: number(accent?.start_seconds), duration_seconds: number(accent?.duration_seconds), gain_db: number(accent?.gain_db), kind: text(accent?.kind, 40) })),
  } : snapshot(project.mix_settings ?? project.sound_policy ?? null);
  const mix = { music_used: musicUsed, music_sha256: musicUsed === false ? null : assets.music, settings: mixSettings };
  const ending = { enabled: number(rendered.outro_seconds) != null ? rendered.outro_seconds > 0 : bool(project.outro_settings?.enabled),
    duration_seconds: number(rendered.outro_seconds ?? project.outro_settings?.duration_seconds), settings: snapshot(project.outro_settings ?? null) };
  const duration = number(rendered.duration_seconds);
  const result: Omit<ExperimentManifest, "variant_id" | "manifest_sha256"> = {
    schema_version: 1, project_id: project.id, project_revision: number(project.revision), created_at: options.createdAt ?? new Date().toISOString(),
    title: text(project.package?.metadata?.title, 300), artwork: { artist: text(project.artist, 300), title: text(project.artwork_title, 300) }, assets,
    render: { validated: rendered.validated === true, profile: text(rendered.profile, 40), duration_seconds: duration,
      narration_duration_seconds: number(rendered.narration_duration_seconds ?? project.audio_duration), resolution: text(rendered.resolution, 40), fps: number(rendered.fps),
      metadata_sha256: experimentHash(Object.fromEntries(["duration_seconds", "narration_duration_seconds", "outro_seconds", "resolution", "fps", "profile", "validated", "captions_burned", "music_used", "camera_engine"].map(key => [key, rendered[key] ?? null]))) },
    story: { script_sha256: script ? experimentHash(script) : null, hook_text: hook, hook_origin: hookOrigin,
      first_frame: first, reveal_seconds: reveal, reveal_origin: reveal == null ? "unavailable" : explicitReveal != null ? "stored" : "narrative-payoff-alignment",
      evidence_version: text(project.evidence_pack?.version ?? project.story?.evidence_version, 80),
      // Only a hook variant records this, so other manifests keep their hashes.
      ...(project.hook_variant ? { hook_variant: { set_id: text(project.hook_variant.set_id, 40), hook_id: text(project.hook_variant.hook_id, 24),
        control_hook_id: text(project.hook_variant.control_hook_id, 24), voice: text(project.hook_variant.splice?.method, 40) } } : {}) },
    voice: { take_id: text(project.voice_take_id, 80), reference_sha256: sha(project.voice_manifest?.reference_sha256 ?? options.voiceManifest?.voice?.reference_sha256),
      master_sha256: assets.audio, controls: voiceControls, manifest_sha256: options.voiceManifest ? experimentHash(options.voiceManifest) : null,
      ...(project.audio_derivation ? { derivation: { kind: text(project.audio_derivation.kind, 40), trim_seconds: number(project.audio_derivation.trim_seconds),
        source_sha256: sha(project.audio_derivation.source?.sha256) } } : {}) },
    camera: { plan_sha256: beats.length ? experimentHash(beats) : null, beat_count: beats.length,
      beats: beats.map((beat: any) => ({ start: Number(beat.start_seconds) || 0, end: Number(beat.end_seconds) || 0, region: text(beat.region_id, 100) })) },
    captions: { burned, settings: captionSettings, alignment: text(project.captions?.method ?? project.captions?.alignment_method, 80) }, mix, ending,
    factors: { hook: hook && first ? experimentHash({ hook, first }) : null,
      reveal: reveal == null ? null : experimentHash(reveal), duration: duration == null ? null : experimentHash(duration),
      voice: voiceControls ? experimentHash({ reference: project.voice_manifest?.reference_sha256 ?? options.voiceManifest?.voice?.reference_sha256 ?? null, controls: voiceControls }) : null,
      captions: burned == null ? null : experimentHash({ burned, settings: captionSettings }),
      mix: musicUsed == null ? null : experimentHash(mix), ending: ending.enabled == null ? null : experimentHash(ending),
      // The on-screen headline as burned into this export; null when the render did not record it.
      headline: rendered.headline === undefined ? null : experimentHash(rendered.headline ? { text: text(rendered.headline.text, 120), start: number(rendered.headline.start_seconds), end: number(rendered.headline.end_seconds) } : null) },
    controls: { image: assets.image, camera_body: beats.length ? experimentHash(beats.slice(1)) : null,
      script_body: script && hook ? experimentHash(script.slice(hook.length).trim()) : null,
      publishing: project.package?.metadata ? experimentHash(project.package.metadata) : null,
      render_format: experimentHash({ profile: rendered.profile ?? null, resolution: rendered.resolution ?? null, fps: rendered.fps ?? null }) },
    notes: ["A saved export describes production choices; it does not predict retention or establish causation.",
      ...(!assets.video ? ["The actual video file hash is unknown until this export is captured from disk."] : []),
      ...(reveal == null ? ["No explicit reveal timestamp was recorded; no reveal time was inferred."]
        : explicitReveal == null ? ["The reveal time is the first aligned word of the narrative payoff passage in this voice master."] : []),
      ...(!voiceControls ? ["Voice performance controls were not recorded; comparisons cannot assume an unchanged delivery."] : ["Matching voice controls or seeds do not guarantee identical neural delivery."])],
  };
  const identity = { ...result, created_at: undefined, project_revision: undefined };
  const manifestHash = experimentHash(identity);
  return { ...result, variant_id: `variant-${manifestHash.slice(0, 24)}`, manifest_sha256: manifestHash };
}

export async function captureExportManifest(project: any, projectDirectory: string, options: { signal?: AbortSignal; createdAt?: string } = {}): Promise<ExperimentManifest> {
  if (project.render?.validated !== true || !project.render?.filename) throw inputError("Render and validate a video before capturing an experiment variant.", 409);
  const directory = fs.realpathSync(projectDirectory);
  const checkedFiles: { file: string; size: number; mtime: number; ino: number }[] = [];
  const hashes: Partial<ExperimentManifest["assets"]> = {};
  const candidates = { image: project.image_filename, audio: project.audio_filename,
    music: project.render.music_used ? project.music_filename : null, video: project.render.filename,
    captions: project.render.captions_burned && project.captions ? project.captions.filename ?? "captions.srt" : null };
  for (const [key, filename] of Object.entries(candidates)) {
    if (!filename) continue;
    if (typeof filename !== "string" || path.basename(filename) !== filename) throw inputError("An export asset has an invalid filename.", 409);
    const file = path.join(directory, filename), info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 ** 3 || path.dirname(fs.realpathSync(file)) !== directory) throw inputError("An export asset is unsafe or exceeds the capture limit.", 409);
    const result = createHash("sha256"); let bytes = 0;
    for await (const chunk of fs.createReadStream(file, { signal: options.signal })) {
      bytes += chunk.length; if (bytes > 2 * 1024 ** 3) throw inputError("An export asset exceeds the capture limit.", 413);
      result.update(chunk);
    }
    const after = fs.statSync(file);
    if (bytes !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw inputError("An export asset changed during capture. Try again.", 409);
    checkedFiles.push({ file, size: after.size, mtime: after.mtimeMs, ino: after.ino });
    hashes[key] = result.digest("hex");
  }
  let voiceManifest: any = null;
  if (typeof project.voice_take_id === "string" && /^[a-f0-9-]{36}$/.test(project.voice_take_id)) {
    try {
      const file = path.join(directory, "voice", "takes", `${project.voice_take_id}.json`);
      const actual = fs.realpathSync(file), info = fs.statSync(actual);
      const relative = path.relative(directory, actual);
      if (!relative.startsWith("..") && !path.isAbsolute(relative) && info.size < 256 * 1024) voiceManifest = JSON.parse(fs.readFileSync(actual, "utf8"));
    } catch { /* Imported/manual audio may have no generation manifest. Unknown remains explicit. */ }
  }
  for (const checked of checkedFiles) {
    const info = fs.lstatSync(checked.file);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== checked.size || info.mtimeMs !== checked.mtime || info.ino !== checked.ino) throw inputError("An export asset changed during capture. Try again.", 409);
  }
  return buildExportManifest(project, { artifactHashes: hashes, createdAt: options.createdAt, voiceManifest });
}

export type Observation = {
  observation_id: string; variant_id: string; platform: string; publication_id: string; pair_id: string | null;
  published_at: string; observed_at: string; age_hours: number; window: MeasurementWindow; metric: MetricName;
  unit: "count" | "seconds" | "percent"; value: number | null; definition: string;
  numerator: number | null; denominator: number | null; denominator_definition: string | null;
  measurement: "reported" | "derived"; formula: "numerator / denominator * 100" | null;
  series: { seconds: number; percent: number }[] | null;
  trial_reel?: boolean | null; variant_role?: (typeof VARIANT_ROLES)[number] | null;
  provenance: { kind: "manual_json" | "manual_csv"; source: string; imported_at: string };
};
export type ImportMapping = { columns?: Record<string, string>; defaults?: Record<string, string | null> };
const observationFields = ["variant_id", "platform", "publication_id", "pair_id", "published_at", "observed_at", "window", "metric", "value", "unit", "definition",
  "numerator", "denominator", "denominator_definition", "measurement", "source", "series", "trial_reel", "variant_role"];
export const observationCsvTemplate = observationFields.join(",") + "\n";
function csvRows(data: string): Record<string, string>[] {
  const records: string[][] = []; let row: string[] = [], cell = "", quoted = false, closed = false;
  for (let index = 0; index <= data.length; index++) {
    const character = data[index] ?? "\n";
    if (quoted) {
      if (character === '"' && data[index + 1] === '"') { cell += '"'; index++; }
      else if (character === '"') { quoted = false; closed = true; }
      else if (index === data.length) throw inputError("The CSV contains an unterminated quoted cell.");
      else cell += character;
    } else if (character === '"' && !cell && !closed) quoted = true;
    else if (character === "," || character === "\n" || character === "\r") {
      row.push(cell); cell = ""; closed = false;
      if (character !== ",") { if (row.some(value => value.trim())) records.push(row); row = []; if (character === "\r" && data[index + 1] === "\n") index++; }
    } else if (closed) { if (!/\s/.test(character)) throw inputError("Unexpected text follows a quoted CSV cell."); }
    else cell += character;
    if (cell.length > 4000 || row.length > 30 || records.length > 1001) throw inputError("The CSV exceeds its row, column or cell limit.", 413);
  }
  const headers = records.shift()?.map(value => value.replace(/^\uFEFF/, "").trim()) ?? [];
  if (!headers.length || new Set(headers).size !== headers.length || headers.some(value => !value)) throw inputError("The CSV must have distinct named columns.");
  return records.map(values => { if (values.length !== headers.length) throw inputError("A CSV row does not match the header columns."); return Object.fromEntries(headers.map((name, index) => [name, values[index]])); });
}
function numeric(value: any, name: string): number | null {
  if (value === "" || value == null) return null;
  if (typeof value === "boolean" || (typeof value !== "number" && (typeof value !== "string" || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)))) throw inputError(`${name} must be a nonnegative finite number or null.`);
  const result = Number(value); if (!Number.isFinite(result) || result < 0 || result > 1e12) throw inputError(`${name} is outside the import limit.`);
  return result;
}
function iso(value: any, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw inputError(`${field} must be an ISO timestamp in UTC, including Z.`);
  const canonical = new Date(value).toISOString();
  const supplied = value.replace(/(?:\.(\d{1,3}))?Z$/, (_all: string, milliseconds?: string) => `.${(milliseconds ?? "").padEnd(3, "0")}Z`);
  if (canonical !== supplied) throw inputError(`${field} is not a valid calendar timestamp.`);
  return canonical;
}
export function parseObservationImport(input: { format: "json" | "csv"; data: string; mapping?: ImportMapping }, manifests: ExperimentManifest[], now = new Date()): Observation[] {
  if (!input || !["json", "csv"].includes(input.format) || typeof input.data !== "string" || Buffer.byteLength(input.data) > 1024 * 1024) throw inputError("Import a JSON or CSV file no larger than 1 MB.", 413);
  let rows: any[];
  if (input.format === "csv") rows = csvRows(input.data);
  else {
    let value: any; try { value = JSON.parse(input.data.replace(/^\uFEFF/, "")); } catch { throw inputError("The observation file is not valid JSON."); }
    rows = Array.isArray(value) ? value : value?.schema_version === 1 && Array.isArray(value.observations) ? value.observations : null;
  }
  if (!rows || !rows.length || rows.length > 1000) throw inputError("Supply 1–1,000 observation rows.");
  const variants = new Map(manifests.map(manifest => [manifest.variant_id, manifest]));
  const mapping = input.mapping ?? {};
  if (!isRecord(mapping) || Object.keys(mapping).some(key => !["columns", "defaults"].includes(key))) throw inputError("The column mapping is invalid.");
  for (const [key, value] of Object.entries(mapping.columns ?? {})) if (!observationFields.includes(key) || typeof value !== "string" || value.length > 100) throw inputError("A mapped column is invalid.");
  for (const [key, value] of Object.entries(mapping.defaults ?? {})) if (!observationFields.includes(key) || (value !== null && (typeof value !== "string" || value.length > 1000))) throw inputError("An import default is invalid.");
  return rows.map((raw, index) => {
    if (!isRecord(raw)) throw inputError(`Observation row ${index + 1} is not an object.`);
    const row: any = {};
    for (const field of observationFields) {
      const original = mapping.columns?.[field] ?? field;
      const supplied = field === "source" && raw[original] == null ? raw.provenance?.source : raw[original];
      const selected = supplied === "" || supplied == null ? mapping.defaults?.[field] ?? null : supplied;
      row[field] = selected === "" ? null : selected;
    }
    const variant = variants.get(row.variant_id);
    if (!variant || !variant.assets.video || !variant.render.validated) throw Object.assign(inputError(`Row ${index + 1} needs a known captured variant_id. Map the file to the exact exported video before importing.`), { code: "mapping_required" });
    if (typeof row.platform !== "string" || !/^[a-z][a-z0-9_-]{1,49}$/.test(row.platform) || !text(row.publication_id, 200)
      || !Object.hasOwn(experimentMetrics, row.metric) || !Object.hasOwn(measurementWindows, row.window) || !text(row.definition, 1000) || !text(row.source, 1000)) {
      throw Object.assign(inputError(`Row ${index + 1} needs platform, publication_id, metric, window, definition and source. Supply an explicit column mapping or defaults.`), { code: "mapping_required" });
    }
    for (const [field, maximum] of [["publication_id", 200], ["pair_id", 100], ["definition", 1000], ["denominator_definition", 1000], ["source", 1000]] as const) {
      if (row[field] != null && (typeof row[field] !== "string" || row[field].length > maximum)) throw inputError(`Row ${index + 1}: ${field} exceeds its text limit.`);
    }
    const metric = row.metric as MetricName, unit = experimentMetrics[metric].unit;
    if (row.unit != null && row.unit !== unit) throw inputError(`Row ${index + 1} uses an incompatible metric unit.`);
    const published = iso(row.published_at, "published_at"), observed = iso(row.observed_at, "observed_at");
    const age = (Date.parse(observed) - Date.parse(published)) / 3600000, target = measurementWindows[row.window as MeasurementWindow];
    if (age < target * .8 || age > target * 1.25 || Date.parse(observed) > now.getTime() + 300000) throw inputError(`Row ${index + 1} has observation times inconsistent with its window. 24h, 72h and 7d observations stay separate.`);
    let value = numeric(row.value, "value"), numerator = numeric(row.numerator, "numerator"), denominator = numeric(row.denominator, "denominator");
    const measurement = row.measurement ?? "reported";
    if (!["reported", "derived"].includes(measurement)) throw inputError("measurement must be reported or derived.");
    let formula: Observation["formula"] = null;
    if (measurement === "derived") {
      if (!DERIVABLE.includes(metric) || numerator == null || denominator == null || denominator <= 0 || !text(row.denominator_definition)) throw inputError("Derived rates require explicit numerator, positive denominator and its definition; APV cannot be converted into completion or replay.");
      const derived = numerator / denominator * 100;
      if (value != null && Math.abs(value - derived) > .01) throw inputError("The derived value disagrees with its numerator and denominator.");
      value = derived; formula = "numerator / denominator * 100";
    }
    if (unit === "count" && value != null && !Number.isSafeInteger(value)) throw inputError("Count metrics must be whole numbers.");
    if (AT_MOST_100.includes(metric) && value != null && value > 100) throw inputError("This percentage cannot exceed 100.");
    const trialReel = row.trial_reel == null ? null : row.trial_reel === true || row.trial_reel === "true" ? true : row.trial_reel === false || row.trial_reel === "false" ? false : undefined;
    if (trialReel === undefined) throw inputError(`Row ${index + 1}: trial_reel must be true, false or empty.`);
    if (row.variant_role != null && !VARIANT_ROLES.includes(row.variant_role)) throw inputError(`Row ${index + 1}: variant_role must be control, variant or empty.`);
    if (unit === "percent" && value != null && value > 1000) throw inputError("The reported percentage exceeds the inspection limit.");
    if (metric === "average_view_duration_seconds" && value != null && value > 7200) throw inputError("The reported average duration exceeds the inspection limit.");
    if (denominator === 0 && value != null && unit !== "count") throw inputError("A rate cannot have a zero denominator.");
    if ((numerator != null || denominator != null) && !text(row.denominator_definition)) throw inputError("Recorded numerator/denominator counts require an explicit denominator definition.");
    let series: Observation["series"] = null;
    if (row.series != null && row.series !== "") {
      if (typeof row.series === "string") { try { row.series = JSON.parse(row.series); } catch { throw inputError("The retention series is not valid JSON."); } }
      if (metric !== "retention_curve" || !Array.isArray(row.series) || !row.series.length || row.series.length > 400) throw inputError("Only reported retention curves can include 1–400 series points.");
      let previous = -1;
      series = row.series.map((point: any) => {
        if (!isRecord(point) || Object.keys(point).some(key => !["seconds", "percent"].includes(key))) throw inputError("A retention point is invalid.");
        const seconds = numeric(point.seconds, "retention seconds"), percent = numeric(point.percent, "retention percent");
        if (seconds == null || percent == null || seconds <= previous || percent > 1000 || seconds > Number(variant.render.duration_seconds ?? 7200) + .25) throw inputError("Retention points must be ordered and inside the actual video duration.");
        previous = seconds; return { seconds, percent };
      });
      if (measurement !== "reported") throw inputError("Retention curves must be reported observations.");
    }
    if (metric === "retention_curve" && (value != null || !series)) throw inputError("A retention curve needs series points and a null scalar value.");
    const observation: Omit<Observation, "observation_id"> = {
      variant_id: variant.variant_id, platform: row.platform, publication_id: text(row.publication_id, 200)!, pair_id: text(row.pair_id, 100),
      published_at: published, observed_at: observed, age_hours: age, window: row.window, metric, unit, value,
      definition: text(row.definition, 1000)!, numerator, denominator, denominator_definition: text(row.denominator_definition, 1000),
      measurement, formula, series,
      ...(trialReel !== null ? { trial_reel: trialReel } : {}), ...(row.variant_role != null ? { variant_role: row.variant_role } : {}),
      provenance: { kind: input.format === "csv" ? "manual_csv" : "manual_json", source: text(row.source, 1000)!, imported_at: now.toISOString() },
    };
    const identity = [observation.variant_id, observation.platform, observation.publication_id, observation.window,
      observation.metric, observation.definition.toLowerCase().replace(/\s+/g, " "), observation.observed_at];
    return { ...observation, observation_id: experimentHash(identity) };
  });
}
function isRecord(value: unknown): value is Record<string, any> { return !!value && typeof value === "object" && !Array.isArray(value); }

export function mergeObservations(previous: Observation[], incoming: Observation[]): { observations: Observation[]; added: number; duplicates: number } {
  if (previous.length + incoming.length > 20000) throw inputError("The observation history exceeds its storage limit.", 413);
  const records = new Map(previous.map(row => [row.observation_id, row])); let added = 0, duplicates = 0;
  const content = (row: Observation) => ({ ...row, provenance: { ...row.provenance, imported_at: undefined, kind: undefined } });
  for (const row of incoming) {
    const saved = records.get(row.observation_id);
    if (saved) {
      if (experimentHash(content(saved)) !== experimentHash(content(row))) throw inputError("This observation timestamp already has a different value or provenance. Existing results were preserved.", 409);
      duplicates++; continue;
    }
    for (const candidate of records.values()) {
      if (candidate.variant_id === row.variant_id && candidate.platform === row.platform && candidate.publication_id === row.publication_id
        && candidate.window === row.window && candidate.pair_id !== row.pair_id) throw inputError("One publication/window cannot belong to different matched-pair groups.", 409);
    }
    records.set(row.observation_id, row); added++;
  }
  return { observations: [...records.values()].sort((a, b) => a.observed_at.localeCompare(b.observed_at) || a.observation_id.localeCompare(b.observation_id)), added, duplicates };
}

export function compareVariants(manifests: ExperimentManifest[], observations: Observation[], request: {
  left_variant_id: string; right_variant_id: string; variable: ExperimentVariable; metric: MetricName; window: MeasurementWindow;
  platform: string; confounds?: string[]; notes?: string;
}): any {
  const left = manifests.find(row => row.variant_id === request.left_variant_id), right = manifests.find(row => row.variant_id === request.right_variant_id);
  if (!left || !right || left.variant_id === right.variant_id || !experimentVariables.includes(request.variable)
    || !Object.hasOwn(experimentMetrics, request.metric) || request.metric === "retention_curve" || !Object.hasOwn(measurementWindows, request.window)
    || typeof request.platform !== "string" || !/^[a-z][a-z0-9_-]{1,49}$/.test(request.platform)) throw inputError("Choose two captured variants and one supported variable, metric, window and platform.");
  if (request.confounds != null && (!Array.isArray(request.confounds) || request.confounds.length > 20 || request.confounds.some(value => typeof value !== "string" || value.length > 500))) throw inputError("Comparison confounds must contain at most 20 short notes.");
  const reasons: string[] = [], confounds = [...(request.confounds ?? [])], missing: string[] = [];
  for (const field of ["image", "camera_body", "script_body", "publishing", "render_format"] as const) {
    if (left.controls[field] == null || right.controls[field] == null) missing.push(`Unrecorded control: ${field}.`);
    else if (left.controls[field] !== right.controls[field]) confounds.push(`The ${field.replace(/_/g, " ")} also differs.`);
  }
  for (const field of experimentVariables) {
    if (field === "duration") continue;
    if (field === request.variable) {
      if (left.factors[field] == null || right.factors[field] == null) missing.push(`The changed ${field} was not recorded.`);
      else if (left.factors[field] === right.factors[field]) confounds.push(`The selected ${field} did not change.`);
    } else if (left.factors[field as keyof typeof left.factors] == null || right.factors[field as keyof typeof right.factors] == null) {
      if (!OPTIONAL_FACTORS.has(field)) missing.push(`Unrecorded control: ${field}.`);
    } else if (left.factors[field] !== right.factors[field]) confounds.push(`The ${field} also differs.`);
  }
  const leftDuration = left.render.duration_seconds, rightDuration = right.render.duration_seconds;
  if (leftDuration == null || rightDuration == null) missing.push("The actual video duration is missing.");
  else if (request.variable !== "duration" && Math.abs(leftDuration - rightDuration) > Math.max(1, Math.min(leftDuration, rightDuration) * .05)) confounds.push("The video durations are not similar.");
  else if (request.variable === "duration" && leftDuration === rightDuration) confounds.push("The selected duration did not change.");
  const relevant = observations.filter(row => [left.variant_id, right.variant_id].includes(row.variant_id) && row.metric === request.metric
    && row.window === request.window && row.platform === request.platform && row.value != null && row.pair_id);
  const latest = new Map<string, Observation>();
  for (const row of relevant) {
    const key = `${row.variant_id}\n${row.publication_id}`;
    if (!latest.has(key) || latest.get(key)!.observed_at < row.observed_at) latest.set(key, row);
  }
  const groups = new Map<string, Observation[]>();
  for (const row of latest.values()) groups.set(row.pair_id!, [...(groups.get(row.pair_id!) ?? []), row]);
  const pairs: { pair_id: string; left: number; right: number; difference: number; left_sample: number; right_sample: number }[] = [];
  for (const [pairId, group] of groups) {
    const a = group.filter(row => row.variant_id === left.variant_id), b = group.filter(row => row.variant_id === right.variant_id);
    if (a.length !== 1 || b.length !== 1) { reasons.push(`Pair ${pairId} does not have exactly one publication for each variant.`); continue; }
    const one = a[0], two = b[0];
    if (one.definition.toLowerCase().replace(/\s+/g, " ") !== two.definition.toLowerCase().replace(/\s+/g, " ")
      || one.denominator_definition?.toLowerCase() !== two.denominator_definition?.toLowerCase() || one.measurement !== two.measurement) {
      confounds.push(`Pair ${pairId} uses incompatible metric or denominator definitions.`); continue;
    }
    if (Math.abs(one.age_hours - two.age_hours) > measurementWindows[request.window] * .1) { reasons.push(`Pair ${pairId} was observed at different ages.`); continue; }
    const sample = (row: Observation) => row.denominator ?? (row.metric === "engaged_views" ? row.value : null);
    const n1 = sample(one), n2 = sample(two);
    if (n1 == null || n2 == null || n1 < experimentHeuristics.minimum_denominator_per_publication || n2 < experimentHeuristics.minimum_denominator_per_publication) {
      reasons.push(`Pair ${pairId} lacks a known denominator of at least ${experimentHeuristics.minimum_denominator_per_publication}. Raw views are not substituted for engaged views.`); continue;
    }
    pairs.push({ pair_id: pairId, left: one.value!, right: two.value!, difference: one.value! - two.value!, left_sample: n1, right_sample: n2 });
  }
  if (pairs.length < experimentHeuristics.minimum_matched_pairs) reasons.push(`At least ${experimentHeuristics.minimum_matched_pairs} matched publication pairs are required by this internal heuristic.`);
  reasons.push(...missing);
  const eligible = !confounds.length && !reasons.length;
  const mean = (key: "left" | "right" | "difference") => pairs.length ? pairs.reduce((sum, pair) => sum + pair[key], 0) / pairs.length : null;
  const consistentLeft = pairs.length > 0 && pairs.every(pair => pair.difference > 0), consistentRight = pairs.length > 0 && pairs.every(pair => pair.difference < 0);
  return { schema_version: 1, status: confounds.length ? "confounded" : eligible ? "comparable" : "insufficient_data",
    winner: null, observed_leader: eligible && (consistentLeft || consistentRight) ? (consistentLeft ? left.variant_id : right.variant_id) : null,
    causal_claim: false, variable: request.variable, metric: request.metric, window: request.window, platform: request.platform,
    left_variant_id: left.variant_id, right_variant_id: right.variant_id, matched_pairs: pairs,
    summary: { left_mean: mean("left"), right_mean: mean("right"), mean_difference: mean("difference"), unit: experimentMetrics[request.metric].unit },
    reasons, confounds, notes: text(request.notes, 2000), heuristics: experimentHeuristics,
    suggestions: ["Compare one production choice at a time and preserve the other controls.",
      "Observed differences are descriptive; publication conditions and audience distribution can explain them.",
      ...(!eligible ? ["Collect comparable observations before selecting a preferred variant."] : []),
      ...(!consistentLeft && !consistentRight && eligible ? ["The direction varies between pairs; do not select a preferred variant from this comparison."] : [])] };
}

export function retentionDiagnostics(manifest: ExperimentManifest, observation: Observation): any {
  if (observation.variant_id !== manifest.variant_id || observation.metric !== "retention_curve" || !observation.series) throw inputError("Choose a reported curve for this exact variant.");
  return { variant_id: manifest.variant_id, observation_id: observation.observation_id, window: observation.window,
    interpretation: "Reported points are linked to saved beats. A rise may reflect revisiting or confusion; it is not proof of satisfaction or causation.",
    beats: manifest.camera.beats.map((beat, index) => {
      const points = observation.series!.filter(point => point.seconds >= beat.start && point.seconds <= beat.end);
      return { beat_index: index, ...beat, points: points.length,
        first_percent: points[0]?.percent ?? null, last_percent: points.at(-1)?.percent ?? null,
        change_percentage_points: points.length > 1 ? points.at(-1)!.percent - points[0].percent : null };
    }) };
}
