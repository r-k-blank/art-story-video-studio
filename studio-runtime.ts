import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { inputError } from "./studio-core.js";
import { productionContext } from "./production-context.js";

type Job = { project_id: string; action: string; phase: string; progress: number | null; started_at: number; state: string; controller: AbortController };
export const jobs = new Map<string, Job>();
const context = new AsyncLocalStorage<Job>();
export function operationSignal(timeoutMs = 180000): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = context.getStore()?.controller.signal;
  return AbortSignal.any([timeout, signal, productionContext()?.signal].filter(Boolean) as AbortSignal[]);
}
export function cancelled(): void { if (context.getStore()?.controller.signal.aborted || productionContext()?.signal.aborted) throw inputError("Operation cancelled. The previous valid export has been preserved.", 409); }
export function jobStage(phase: string, progress: number | null = null): void {
  cancelled();
  const job = context.getStore();
  if (job) { job.phase = phase; job.progress = progress; }
}
export function publicJob(id: string): any {
  const job = jobs.get(id);
  if (!job) return null;
  const { controller, ...result } = job;
  return { ...result, elapsed_seconds: Math.round((Date.now() - job.started_at) / 1000) };
}
export function mutationGuard(loadProject: (id: string) => any) {
  return (req: Request, res: Response, next: NextFunction) => {
    const match = req.path === "/api/ai/ollama/pull" ? [req.path, "model-download"] : /^\/api\/projects\/([a-f0-9]{32})(?:\/|$)/.exec(req.path);
    if (!match || !["POST", "PUT", "DELETE"].includes(req.method) || /\/(cancel|draft)$/.test(req.path)) return next();
    const id = match[1];
    if (jobs.get(id)?.state === "running") return res.status(409).json({ detail: "This project is busy. Wait for the current operation or cancel it first." });
    try {
      const revision = req.get("If-Match");
      if (id !== "model-download" && revision && revision !== String(loadProject(id).revision || 0)) return res.status(412).json({ detail: "This project changed in another window. Reload it before saving." });
    } catch (err) { return next(err); }
    const job: Job = { project_id: id, action: req.path.split("/").slice(4).join("/") || req.method.toLowerCase(), phase: "Starting", progress: null, state: "running", started_at: Date.now(), controller: new AbortController() };
    jobs.set(id, job);
    if (jobs.size > 200) for (const [key, previous] of jobs) { if (jobs.size <= 200) break; if (previous.state !== "running") jobs.delete(key); }
    res.once("finish", () => { job.state = job.controller.signal.aborted ? "cancelled" : res.statusCode < 400 ? "complete" : "failed"; });
    res.once("close", () => {
      if (!res.writableFinished) {
        job.controller.abort();
        job.state = "cancelled";
      }
    });
    context.run(job, next);
  };
}

export function execute(file: string, args: readonly string[] = [], options: any = {}): Promise<{ stdout: string; stderr: string }> {
  cancelled();
  if (["ffmpeg", "ffprobe"].includes(file) && process.env.ART_VIDEO_MEDIA_DIR) {
    file = path.join(process.env.ART_VIDEO_MEDIA_DIR, `${file}${process.platform === "win32" ? ".exe" : ""}`);
  }
  const job = context.getStore();
  const externalSignal: AbortSignal | undefined = options.signal;
  const executionSignals = [job?.controller.signal, externalSignal, productionContext()?.signal].filter(Boolean) as AbortSignal[];
  const executionSignal = executionSignals.length ? AbortSignal.any(executionSignals) : undefined;
  const { signal: _signal, ...executionOptions } = options;
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile(file, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...executionOptions, timeout: 0 }, (error, stdout, stderr) => {
      clearTimeout(watchdog);
      executionSignal?.removeEventListener("abort", abort);
      if (executionSignal?.aborted) return reject(inputError("Operation cancelled. The previous valid export has been preserved.", 409));
      if (timedOut) return reject(inputError("The operation timed out. The previous export has been preserved.", 504));
      if (error) return reject(Object.assign(error, { stdout: String(stdout || ""), stderr: String(stderr || "") }));
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
    const abort = () => {
      if (process.platform === "win32" && child.pid) {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.on("error", () => child.kill());
      } else child.kill("SIGTERM");
    };
    const watchdog = setTimeout(() => { timedOut = true; abort(); }, options.timeout || 45 * 60 * 1000);
    executionSignal?.addEventListener("abort", abort, { once: true });
    if (executionSignal?.aborted) abort();
    if (path.basename(file).toLowerCase().startsWith("ffmpeg") && args.includes("-progress")) {
      child.stdout?.on("data", (chunk) => {
        const value = /out_time_us=(\d+)/.exec(String(chunk));
        if (value && job) job.phase = `Encoding video · ${(Number(value[1]) / 1000000).toFixed(1)} seconds processed`;
      });
    }
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.startsWith("STUDIO_PROGRESS ") || !job) continue;
        try { const update = JSON.parse(line.slice(16)); job.phase = update.phase; job.progress = update.progress; } catch {}
      }
    });
  });
}

// Windows DPAPI binds encrypted keys to the current Windows account. Other
// platforms deliberately retain keys in memory instead of writing plaintext.
export async function protectKeys(keys: any, decrypt = false): Promise<any> {
  if (process.platform !== "win32") return decrypt ? {} : null;
  const operation = decrypt ? "Unprotect" : "Protect";
  const script = `Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $data=[Convert]::FromBase64String($raw); $result=[Security.Cryptography.ProtectedData]::${operation}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const input = decrypt ? keys : Buffer.from(JSON.stringify(keys), "utf8").toString("base64");
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let result = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Windows key protection timed out.")); }, 15000);
    child.stdout.on("data", (data) => result += data);
    child.stderr.resume();
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => { clearTimeout(timer); code === 0 ? resolve(result.trim()) : reject(new Error("Windows could not protect or unlock the saved API keys.")); });
    child.stdin.end(input);
  });
  return decrypt ? JSON.parse(Buffer.from(output, "base64").toString("utf8")) : output;
}

export function loadSettings(dataDir: string): any {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")); }
  catch { return {}; }
}
