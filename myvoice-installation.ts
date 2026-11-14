import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

export const DEFAULT_MYVOICE_ROOT = "D:/MyVoice";
export const DEFAULT_MYVOICE_VOICE_ID = "664d5833-ce69-44d0-bbab-35e0771f2987";
const MAX_JSON_BYTES = 64 * 1024;
const MAX_CHECK_BYTES = 256 * 1024;
const MAX_REFERENCE_BYTES = 25 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 150000;
type EngineId = "indextts" | "cosyvoice";
export type MyVoiceEngineInspection = {
  id: EngineId; name: string; ready: boolean; checked: "files" | "cpu-imports";
  missing_files: string[]; issues: string[];
  versions?: { python: string; torch: string; transformers: string; cuda_loaded: false };
};
export type MyVoiceInstallationStatus = {
  installation_path: string; voice_id: string; ready: boolean; issues: string[]; warnings: string[]; checked_at: string;
  identity?: {
    kind: "myvoice-local-installation"; real_path: string; data_path: string; desktop_python: string; check_script: string;
    ffmpeg_path: string | null; scope: "files" | "cpu-imports";
    source_sha256: { config: string; performance: string; runtime: string };
    expected_capabilities: {
      max_text_characters: number; max_passages: number; native_speed: number; reference_seconds: number;
      approved_presets: { id: string; engine: EngineId }[];
    };
  };
  voice?: { id: string; name: string; duration_seconds: number; reference_sha256: string };
  engines: MyVoiceEngineInspection[];
};
export type InspectionCommand = {
  file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  maxOutputBytes: number;
};
type CommandResult = { stdout: string; stderr: string; exitCode: number };
type Dependencies = {
  env?: NodeJS.ProcessEnv;
  runCommand?: (request: InspectionCommand) => Promise<CommandResult>;
  checkTimeoutMs?: number;
};
const interpreter = (folder: string) => `${folder}/${process.platform === "win32" ? "Scripts/python.exe" : "bin/python"}`;
const shared = [interpreter(".venv-chatterbox"), ".venv-chatterbox/Lib/site-packages/torch/__init__.py", "myvoice/neural_engines.py"];
const required: Record<EngineId, string[]> = {
  indextts: [interpreter(".venv-indextts-trial"), ...shared,
    "vendor/IndexTTS-trial/indextts/infer_v2_5.py", "vendor/IndexTTS-trial/indextts/gpt/model_v2.py",
    "vendor/IndexTTS-trial/indextts/gpt/transformers_generation_utils.py",
    ...["trial-download-manifest.json", "config.yaml", "gpt.pth", "codec.pth", "s2mel.pth", "feat1.pt", "feat2.pt",
      "wav2vec2bert_stats.pt", "multilingual_zh_ja_yue_char_del.tiktoken", "hf_cache/w2v-bert-2.0/config.json",
      "hf_cache/w2v-bert-2.0/preprocessor_config.json", "hf_cache/w2v-bert-2.0/model.safetensors",
      "hf_cache/campplus_cn_common.bin", "hf_cache/bigvgan/config.json", "hf_cache/bigvgan/bigvgan_generator.pt"]
      .map(file => `models/indextts25-trial/${file}`)],
  cosyvoice: [interpreter(".venv-cosyvoice-trial"), ...shared,
    "vendor/CosyVoice-trial/cosyvoice/cli/cosyvoice.py", "vendor/CosyVoice-trial/third_party/Matcha-TTS/matcha/utils/audio.py",
    ...["trial-provenance.json", "cosyvoice3.yaml", "campplus.onnx", "speech_tokenizer_v3.onnx", "llm.pt", "flow.pt", "hift.pt",
      "CosyVoice-BlankEN/config.json", "CosyVoice-BlankEN/tokenizer_config.json", "CosyVoice-BlankEN/merges.txt", "CosyVoice-BlankEN/vocab.json"]
      .map(file => `models/cosyvoice3-trial/${file}`)],
};
const capabilities = {
  max_text_characters: 2000, max_passages: 24, native_speed: 1, reference_seconds: 12,
  approved_presets: [
    { id: "index_calm", engine: "indextts" as const }, { id: "index_tense_subtle", engine: "indextts" as const },
    { id: "index_tense_clear", engine: "indextts" as const }, { id: "cosy_tense_subtle", engine: "cosyvoice" as const },
    { id: "cosy_angry", engine: "cosyvoice" as const },
  ],
};

function abort(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("MyVoice inspection was cancelled.", "AbortError");
}
export function isMyVoiceInstallationPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && !value.includes("\0") && path.isAbsolute(value)
    && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value));
}
function diagnostic(value: unknown): string {
  return String(value).replace(/(?:sk-[\w-]+|gsk_[\w-]+|AIza[\w-]+|Bearer\s+\S+)/gi, "[redacted]")
    .replace(/((?:api[_-]?key|password|token)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]").slice(0, 400);
}
function within(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
async function regularFile(root: string, relative: string): Promise<string | null> {
  try {
    const candidate = await fs.realpath(path.join(root, relative));
    const info = await fs.stat(candidate);
    return within(root, candidate) && info.isFile() && info.size > 0 ? candidate : null;
  } catch { return null; }
}
async function hashFile(file: string, limit: number, signal?: AbortSignal) {
  const before = await fs.stat(file);
  if (before.size > limit) throw new Error("File exceeds the inspection size limit.");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 64 * 1024 })) {
    abort(signal);
    bytes += chunk.length;
    if (bytes > limit) throw new Error("File exceeds the inspection size limit.");
    hash.update(chunk);
  }
  const after = await fs.stat(file);
  if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error("File changed during inspection; inspect it again.");
  return hash.digest("hex");
}
async function metadata(file: string, signal?: AbortSignal) {
  abort(signal);
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(MAX_JSON_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      abort(signal);
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_JSON_BYTES) throw new Error("Voice metadata exceeds 64 KiB.");
    try { return JSON.parse(buffer.subarray(0, length).toString("utf8")); }
    catch { throw new Error("Voice metadata is not valid JSON."); }
  } finally { await handle.close(); }
}
async function findFFmpeg(env: NodeJS.ProcessEnv) {
  const dirs = [env.ART_VIDEO_MEDIA_DIR, ...(env.PATH || env.Path || "").split(path.delimiter)].filter(Boolean);
  for (const directory of dirs) {
    try {
      const file = path.resolve(directory!.replace(/^"|"$/g, ""), process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
      const info = await fs.stat(file);
      if (info.isFile() && info.size > 0) return file;
    } catch { /* continue through the executable search path */ }
  }
  return null;
}

// A checker can spawn engine interpreters. On Windows stop the owned tree, not
// just the venv launcher, and never leave its output readers waiting on a child.
export async function runMyVoiceInspectionCommand(request: InspectionCommand): Promise<CommandResult> {
  abort(request.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(request.file, request.args, { cwd: request.cwd, env: request.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let bytes = 0, settled = false;
    const finish = (error?: Error, exitCode = 0) => {
      if (settled) return;
      settled = true;
      request.signal.removeEventListener("abort", cancelled);
      if (error) reject(error); else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode });
    };
    const stop = () => {
      if (child.pid && process.platform === "win32") {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => child.kill());
        killer.on("exit", code => { if (code) child.kill(); });
        killer.unref();
      } else child.kill("SIGKILL");
      child.stdout.destroy(); child.stderr.destroy();
    };
    const cancelled = () => { stop(); finish(new DOMException("MyVoice inspection was cancelled.", "AbortError")); };
    const receive = (kind: "stdout" | "stderr", chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > request.maxOutputBytes) { stop(); finish(new Error("MyVoice checker exceeded the output size limit.")); return; }
      if (kind === "stdout") stdout.push(chunk); else stderr.push(chunk);
    };
    child.stdout.on("data", chunk => receive("stdout", chunk));
    child.stderr.on("data", chunk => receive("stderr", chunk));
    child.on("error", () => finish(new Error("MyVoice checker could not be started.")));
    child.on("close", code => finish(undefined, code ?? -1));
    request.signal.addEventListener("abort", cancelled, { once: true });
    if (request.signal.aborted) cancelled();
  });
}

export async function inspectMyVoiceInstallation(options: {
  root?: string; voiceId?: string; signal?: AbortSignal; checkEngines?: boolean;
} = {}, dependencies: Dependencies = {}): Promise<MyVoiceInstallationStatus> {
  abort(options.signal);
  const root = options.root ?? DEFAULT_MYVOICE_ROOT;
  const selectedVoice = options.voiceId ?? DEFAULT_MYVOICE_VOICE_ID;
  const voiceId = typeof selectedVoice === "string" ? selectedVoice.trim().toLowerCase() : selectedVoice;
  const result: MyVoiceInstallationStatus = {
    installation_path: root, voice_id: voiceId, ready: false, issues: [], warnings: [], checked_at: new Date().toISOString(), engines: [],
  };
  if (!isMyVoiceInstallationPath(root)) {
    result.issues.push("Choose an absolute local MyVoice installation directory."); return result;
  }
  if (typeof voiceId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(voiceId)) {
    result.issues.push("The requested MyVoice voice must have a valid UUID."); return result;
  }
  let realRoot: string;
  try { realRoot = await fs.realpath(root); if (!isMyVoiceInstallationPath(realRoot) || !(await fs.stat(realRoot)).isDirectory()) throw new Error(); }
  catch { result.issues.push("The MyVoice installation directory is unavailable."); return result; }
  const env = dependencies.env ?? process.env;
  let dataPath = "", dataRoot: string | undefined;
  // config.DATA resolves MYVOICE_DATA against the checker/server's cwd. An
  // explicit external data directory is legitimate; selected voice files must
  // stay inside that directory rather than falling back to installation/data.
  const configuredData = env.MYVOICE_DATA === undefined ? "data" : env.MYVOICE_DATA;
  if (typeof configuredData !== "string" || configuredData.length > 1024 || configuredData.includes("\0")
    || (process.platform === "win32" && /^[a-z]:(?:$|[^\\/])/i.test(configuredData))) {
    result.issues.push("MYVOICE_DATA must resolve to a valid local data directory.");
  } else {
    const resolved = path.resolve(realRoot, configuredData);
    if (!isMyVoiceInstallationPath(resolved)) result.issues.push("MYVOICE_DATA must resolve to a valid local data directory.");
    else {
      dataPath = resolved;
      try {
        const candidate = await fs.realpath(resolved);
        if (!isMyVoiceInstallationPath(candidate) || !(await fs.stat(candidate)).isDirectory()) throw new Error();
        dataPath = dataRoot = candidate;
      } catch { result.issues.push("The configured MyVoice data directory is unavailable."); }
    }
  }
  const desktop = interpreter(".venv-desktop");
  const commonFiles = [desktop, "setup_approved_engines.py", "myvoice/config.py", "myvoice/performance.py", "myvoice/neural_engines.py", "myvoice/server.py"];
  const common = await Promise.all(commonFiles.map(async file => [file, await regularFile(realRoot, file)] as const));
  abort(options.signal);
  for (const [file, present] of common) if (!present) result.issues.push(`Missing or unsafe installation file: ${file}`);
  const ffmpeg = await findFFmpeg(env);
  if (!ffmpeg) result.issues.push("FFmpeg is unavailable in the bundled media directory and PATH.");
  const source = Object.fromEntries(common);
  const hashes = { config: "", performance: "", runtime: "" };
  for (const [name, file] of [["config", "myvoice/config.py"], ["performance", "myvoice/performance.py"], ["runtime", "myvoice/neural_engines.py"]] as const) {
    if (source[file]) try { hashes[name] = await hashFile(source[file]!, 512 * 1024, options.signal); }
    catch (error) { abort(options.signal); result.issues.push(`Cannot fingerprint ${file}: ${diagnostic((error as Error).message)}`); }
  }
  result.identity = {
    kind: "myvoice-local-installation", real_path: realRoot, data_path: dataPath, desktop_python: path.join(realRoot, desktop),
    check_script: path.join(realRoot, "setup_approved_engines.py"), ffmpeg_path: ffmpeg, scope: "files",
    source_sha256: hashes, expected_capabilities: structuredClone(capabilities),
  };
  if (dataRoot) try {
    const folder = `voices/${voiceId}`;
    const file = await regularFile(dataRoot, `${folder}/metadata.json`);
    const reference = await regularFile(dataRoot, `${folder}/reference.wav`);
    if (!file || !reference) throw new Error("The requested saved voice or its reference.wav is missing or outside the configured data directory.");
    const voice = await metadata(file, options.signal);
    if (!voice || voice.id !== voiceId || typeof voice.name !== "string" || !voice.name.trim() || voice.name.length > 200
      || typeof voice.duration !== "number" || !Number.isFinite(voice.duration) || voice.duration < 5 || voice.duration > 60) throw new Error("The requested voice metadata has invalid identity, name or duration.");
    result.voice = { id: voiceId, name: voice.name, duration_seconds: voice.duration, reference_sha256: await hashFile(reference, MAX_REFERENCE_BYTES, options.signal) };
  } catch (error) { abort(options.signal); result.issues.push(diagnostic((error as Error).message)); }
  result.engines = await Promise.all((Object.keys(required) as EngineId[]).map(async id => {
    const files = await Promise.all(required[id].map(async file => await regularFile(realRoot, file) ? null : file));
    const missing = files.filter((file): file is string => file !== null);
    return { id, name: id === "indextts" ? "IndexTTS 2.5" : "CosyVoice 3", ready: !missing.length,
      checked: "files" as const, missing_files: missing, issues: missing.map(file => `Missing or unsafe file: ${file}`) };
  }));
  abort(options.signal);
  if (options.checkEngines && source[desktop] && source["setup_approved_engines.py"] && dataPath) {
    const controller = new AbortController();
    const timeoutMs = Math.min(CHECK_TIMEOUT_MS, Math.max(1, dependencies.checkTimeoutMs ?? CHECK_TIMEOUT_MS));
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let onAbort: () => void;
    try {
      const mediaPath = ffmpeg ? path.dirname(ffmpeg) : null;
      const checkEnv = { ...env, CUDA_VISIBLE_DEVICES: "", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HF_DATASETS_OFFLINE: "1",
        PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", MYVOICE_DATA: dataPath,
        PATH: [mediaPath, env.PATH || env.Path].filter(Boolean).join(path.delimiter) };
      const pending = (dependencies.runCommand ?? runMyVoiceInspectionCommand)({
        file: source[desktop]!, args: ["-B", result.identity.check_script, "--check", "--json"], cwd: realRoot,
        env: checkEnv, signal, maxOutputBytes: MAX_CHECK_BYTES,
      });
      const interrupted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("MyVoice CPU import check timed out or was cancelled."));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      const output = await Promise.race([pending, interrupted]);
      if (Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > MAX_CHECK_BYTES) throw new Error("MyVoice checker exceeded the output size limit.");
      let report: any;
      try { report = JSON.parse(output.stdout); } catch { throw new Error("MyVoice checker returned invalid JSON."); }
      if (!report || !Array.isArray(report.checks) || !Array.isArray(report.system_issues)
        || typeof report.ready !== "boolean" || ![0, 1].includes(output.exitCode)) throw new Error("MyVoice checker returned an unsupported result.");
      for (const engine of result.engines) {
        const checks = report.checks.filter((item: any) => item?.engine === engine.id);
        const check = checks[0];
        if (checks.length !== 1 || typeof check.ready !== "boolean" || !Array.isArray(check.issues)
          || check.issues.some((issue: any) => typeof issue !== "string")) throw new Error("MyVoice checker omitted a valid engine result.");
        engine.checked = "cpu-imports";
        engine.issues.push(...check.issues.slice(0, 8).map(diagnostic));
        if (!check.ready && !check.issues.length) engine.issues.push("The engine CPU import check did not pass.");
        engine.ready = engine.ready && check.ready && !engine.issues.length;
        if (check.ready && !check.versions) throw new Error("MyVoice checker omitted engine versions.");
        if (check.versions) {
          const versions = check.versions;
          if (versions.cuda_loaded !== false || [versions.python, versions.torch, versions.transformers].some(v => typeof v !== "string" || v.length > 100)) throw new Error("MyVoice checker did not confirm a CPU-only version check.");
          engine.versions = { python: versions.python, torch: versions.torch, transformers: versions.transformers, cuda_loaded: false };
        }
      }
      if (report.system_issues.some((issue: any) => typeof issue !== "string")) throw new Error("MyVoice checker returned invalid system diagnostics.");
      result.issues.push(...report.system_issues.slice(0, 8).map(diagnostic));
      if (!report.ready && !result.issues.length && result.engines.every(engine => engine.ready)) result.issues.push("MyVoice CPU import checks did not pass.");
      if (output.exitCode !== 0 && report.ready) result.issues.push("MyVoice checker exit status disagrees with its result.");
      result.identity.scope = "cpu-imports";
    } catch (error) { abort(options.signal); result.issues.push(controller.signal.aborted ? "MyVoice CPU import check timed out." : diagnostic((error as Error).message)); }
    finally { clearTimeout(timeout); if (onAbort!) signal.removeEventListener("abort", onAbort); }
  }
  result.warnings.push(options.checkEngines ? "Inspection does not load models, test GPU availability or synthesize speech."
    : "File inventory only: CPU imports, manifest sizes, GPU availability and synthesis have not been tested.");
  result.ready = !result.issues.length && !!result.voice && result.engines.length === 2 && result.engines.every(engine => engine.ready);
  abort(options.signal);
  return result;
}
