import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { inputError } from "./studio-core.js";

export type ResourceLease = { signal: AbortSignal; release: () => Promise<void> };
type Configuration = { root: string; engineDirectory: string; python: string; executable?: string; env?: NodeJS.ProcessEnv };

/** One kernel-owned CUDA slot shared with every cooperating MyVoice runtime. */
export class ResourceScheduler {
  constructor(private configuration: Configuration) {}
  async acquire(options: { signal?: AbortSignal; timeoutMs?: number; onWait?: () => Promise<void> } = {}): Promise<ResourceLease> {
    if (options.signal?.aborted) throw inputError("Stopped waiting for the local GPU.", 409);
    const config = this.configuration, env = config.env || process.env;
    const timeoutMs = Math.max(1, Math.min(900000, options.timeoutMs ?? 30000));
    const source = fs.existsSync(config.python) && fs.existsSync(path.join(config.engineDirectory, "art_engine", "gpu_resources.py"));
    const command = source ? config.python : config.executable;
    if (!command || !fs.existsSync(command)) throw inputError("The shared local GPU scheduler is unavailable. Check the local media engine.", 503);
    const args = [...(source ? ["-B", "-u", "-m", "art_engine.gpu_resources"] : ["resource-lease"]),
      "hold", "--resource", "cuda", "--timeout-seconds", String(timeoutMs / 1000)];
    const child = spawn(command, args, { cwd: config.root, env: { ...env, PYTHONPATH: config.engineDirectory, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const lost = new AbortController();
    let releasing = false, acquired = false, settled = false, output = "", preparing = false;
    const stopped = new Promise<void>(resolve => child.once("close", () => resolve()));
    const stop = async () => {
      if (releasing) return stopped;
      releasing = true;
      child.stdin.end();
      const timer = setTimeout(() => {
        if (process.platform === "win32" && child.pid) {
          const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.on("error", () => child.kill()); killer.on("exit", code => { if (code) child.kill(); });
        } else child.kill("SIGKILL");
      }, 2000);
      try { await stopped; } finally { clearTimeout(timer); }
    };
    const prepare = async () => {
      if (!options.onWait || preparing || acquired || releasing) return;
      preparing = true;
      try { await options.onWait(); } catch { /* The kernel lock remains authoritative. */ }
      finally { preparing = false; }
    };
    void prepare();
    const checking = setInterval(() => { void prepare(); }, 750);
    try {
      await new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          if (error) reject(error); else resolve();
        };
        const abort = () => {
          lost.abort();
          if (!acquired) {
            done(inputError("Stopped waiting for the local GPU.", 409));
            void stop();
          }
          // Once acquired, the action must drain its actual GPU process or
          // finish its owned-model cleanup before run() releases the lease.
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => done(inputError("The local GPU is busy. Wait for the other task to finish.", 409)), timeoutMs + 3000);
        child.stdout.on("data", chunk => {
          output += chunk.toString("utf8");
          if (output.length > 4096) {
            lost.abort();
            if (!acquired) { done(inputError("The local GPU scheduler returned an invalid response.", 503)); void stop(); }
            return;
          }
          if (!output.includes("\n") || acquired) return;
          try {
            const event = JSON.parse(output.split("\n")[0]);
            if (event.event === "acquired" && event.contract_version === 1 && event.resource === "cuda") { acquired = true; done(); }
            else if (event.code === "resource_busy") done(inputError("The local GPU is busy. Wait for the other task to finish.", 409));
            else done(inputError("The local GPU scheduler could not reserve the resource.", 503));
          } catch { done(inputError("The local GPU scheduler returned an invalid response.", 503)); }
        });
        child.stderr.resume();
        child.stdin.on("error", () => {});
        child.on("error", () => { lost.abort(); done(inputError("The local GPU scheduler could not start.", 503)); });
        child.on("close", () => {
          options.signal?.removeEventListener("abort", abort);
          if (!releasing) lost.abort();
          if (!acquired) done(inputError("The local GPU scheduler closed before reserving the resource.", 503));
        });
        if (options.signal?.aborted) abort();
      });
    } catch (error) { await stop(); throw error; }
    finally { clearInterval(checking); }
    return { signal: options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal, release: stop };
  }
  async run<T>(action: (signal: AbortSignal) => Promise<T>, options: { signal?: AbortSignal; timeoutMs?: number; onWait?: () => Promise<void> } = {}): Promise<T> {
    const lease = await this.acquire(options);
    try { return await action(lease.signal); } finally { await lease.release(); }
  }
}

async function jsonRequest(url: string, init: RequestInit, signal: AbortSignal, maximum = 4 * 1024 * 1024): Promise<any> {
  const response = await fetch(url, { ...init, signal, redirect: "error" });
  const reader = response.body?.getReader();
  if (!reader) throw inputError("Ollama returned an empty response.", 502);
  let bytes = 0; const buffers: Buffer[] = [];
  try {
    while (true) {
      const item = await reader.read(); if (item.done) break;
      bytes += item.value.length;
      if (bytes > maximum) throw inputError("The local AI response exceeded its size limit.", 502);
      buffers.push(Buffer.from(item.value));
    }
    const body = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    if (!response.ok) throw inputError("Ollama could not complete the local AI request.", response.status >= 500 ? 503 : 400);
    return body;
  } finally { await reader.cancel().catch(() => {}); }
}

/** Only a model confirmed absent before our request is ours to unload. */
export async function coordinatedOllama(options: {
  baseURL: string; model: string; body: Record<string, any>; scheduler: ResourceScheduler;
  signal: AbortSignal; onWait?: () => Promise<void>;
}): Promise<any> {
  return options.scheduler.run(async signal => {
    let owned = false, completed = false;
    try {
      const status = await jsonRequest(`${options.baseURL}/api/ps`, { method: "GET" }, AbortSignal.any([signal, AbortSignal.timeout(3000)]), 65536);
      const valid = Array.isArray(status.models) && status.models.every((row: any) => row && typeof (row.name || row.model) === "string");
      const modelKey = (name: string) => name.lastIndexOf(":") > name.lastIndexOf("/") ? name : `${name}:latest`;
      owned = valid && !status.models.some((row: any) => [row.name, row.model].filter((name: any) => typeof name === "string")
        .some((name: string) => modelKey(name) === modelKey(options.model)));
    } catch { /* Unknown ownership must never authorize unloading a model. */ }
    const request = { ...options.body };
    delete request.keep_alive;
    if (owned) request.keep_alive = 0;
    try {
      const body = await jsonRequest(`${options.baseURL}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) }, signal);
      completed = true;
      return body;
    } finally {
      if (owned && !completed) {
        // Abort may arrive after Ollama accepted inference. Ask only our own
        // model to unload; never stop the service or enumerate global kills.
        try {
          await jsonRequest(`${options.baseURL}/api/generate`, { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: options.model, keep_alive: 0, stream: false }) }, AbortSignal.timeout(5000), 65536);
        } catch { /* The native TTS preflight still checks actual free VRAM. */ }
      }
    }
  }, { signal: options.signal, onWait: options.onWait });
}
