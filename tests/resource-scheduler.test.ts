import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { ResourceScheduler, coordinatedOllama } from "../resource-scheduler.js";

const root = path.resolve(".");
function fixture(t: any) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "studio-gpu-lease-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { root, engineDirectory: path.join(root, "engine"),
    python: process.env.ART_VIDEO_PYTHON || path.join(root, process.platform === "win32" ? ".venv311/Scripts/python.exe" : ".venv311/bin/python"),
    env: { ...process.env, ART_VIDEO_GPU_LOCK_DIR: directory } };
  return { scheduler: new ResourceScheduler(config), second: new ResourceScheduler(config), directory };
}

test("the kernel lease serializes separate helpers and becomes available after release", async t => {
  const { scheduler, second } = fixture(t);
  const first = await scheduler.acquire();
  try { await assert.rejects(second.acquire({ timeoutMs: 100 }), /busy/); }
  finally { await first.release(); }
  const next = await second.acquire();
  assert.equal(next.signal.aborted, false);
  await next.release();
});

test("Studio and installed MyVoice honor the same cross-process GPU lease", async t => {
  const myvoice = path.resolve(process.env.ART_VIDEO_MYVOICE_DIR || "D:/MyVoice");
  const python = path.join(myvoice, ".venv-chatterbox", "Scripts", "python.exe");
  if (process.platform !== "win32" || !fs.existsSync(python) || !fs.existsSync(path.join(myvoice, "myvoice", "gpu_resources.py"))) {
    t.skip("The configured Windows MyVoice source/venv is unavailable; no model or GPU is required by this probe."); return;
  }
  const { scheduler, second, directory } = fixture(t);
  const env = { ...process.env, ART_VIDEO_GPU_LOCK_DIR: directory, PYTHONPATH: myvoice, PYTHONDONTWRITEBYTECODE: "1" };
  const studio = await scheduler.acquire();
  try {
    const blocked = spawnSync(python, ["-B", "-m", "myvoice.gpu_resources", "hold", "--resource", "cuda", "--timeout-seconds", "0.15"],
      { cwd: myvoice, env, encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(blocked.status, 2, blocked.stderr || blocked.stdout);
    assert.deepEqual(JSON.parse(blocked.stdout.trim()), { event: "error", code: "resource_busy", resource: "cuda" });
  } finally { await studio.release(); }

  const owner = spawn(python, ["-B", "-m", "myvoice.gpu_resources", "hold", "--resource", "cuda", "--timeout-seconds", "5"],
    { cwd: myvoice, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise<number>(resolve => owner.once("close", code => resolve(code ?? -1)));
  let output = "";
  const acquired = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MyVoice lease helper did not answer: ${output}`)), 5000);
    owner.once("error", error => { clearTimeout(timer); reject(error); });
    owner.stdout.on("data", chunk => {
      output += chunk.toString("utf8");
      const line = output.split("\n")[0];
      if (!line) return;
      clearTimeout(timer); resolve(line);
    });
  });
  try {
    assert.deepEqual(JSON.parse(await acquired), { event: "acquired", contract_version: 1, resource: "cuda" });
    await assert.rejects(second.acquire({ timeoutMs: 150 }), /busy/);
  } finally {
    owner.stdin.end();
    assert.equal(await closed, 0, owner.stderr.read()?.toString("utf8"));
  }
  const after = await second.acquire({ timeoutMs: 1000 }); await after.release();
});

test("cancelling a waiting helper releases it and does not interrupt the current owner", async t => {
  const { scheduler, second } = fixture(t);
  const owner = await scheduler.acquire();
  const controller = new AbortController();
  const pending = second.acquire({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /Stopped waiting/);
  assert.equal(owner.signal.aborted, false);
  await owner.release();
  const next = await second.acquire(); await next.release();
});

test("callback failure releases the GPU slot before another operation starts", async t => {
  const { scheduler, second } = fixture(t);
  await assert.rejects(scheduler.run(async () => { throw new Error("synthetic failure"); }), /synthetic failure/);
  const next = await second.acquire(); await next.release();
});

test("an acquired GPU lease survives cancellation until its active operation has finished draining", async t => {
  const { scheduler, second } = fixture(t);
  const controller = new AbortController();
  let started!: () => void, observedAbort!: () => void, finishDrain!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  const aborted = new Promise<void>(resolve => { observedAbort = resolve; });
  const draining = new Promise<void>(resolve => { finishDrain = resolve; });
  const operation = scheduler.run(async signal => {
    started();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => {
      observedAbort(); resolve();
    }, { once: true }));
    // A child GPU process may still be terminating after the signal fires.
    await draining;
    throw new Error("synthetic operation drained after abort");
  }, { signal: controller.signal });
  const settled = operation.then(() => null, error => error);
  try {
    await active;
    controller.abort();
    await aborted;
    await assert.rejects(second.acquire({ timeoutMs: 100 }), /busy/);
  } finally {
    finishDrain();
    const error = await settled;
    assert.match(error?.message || "", /operation drained after abort/);
  }
  const next = await second.acquire();
  await next.release();
});

async function ollama(t: any, loaded: any[], fail = false) {
  const calls: any[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    calls.push({ path: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/ps") res.end(JSON.stringify({ models: loaded }));
    else if (req.url === "/api/chat" && fail) { res.statusCode = 503; res.end('{"error":"synthetic failure"}'); }
    else res.end('{"message":{"content":"{}"},"done":true}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { baseURL: `http://127.0.0.1:${(server.address() as any).port}`, calls };
}

test("a model loaded by this request uses immediate expiry while a preexisting alias is preserved", async t => {
  const { scheduler } = fixture(t), own = await ollama(t, []);
  await coordinatedOllama({ ...own, model: "art-model", body: { model: "art-model", keep_alive: "15m" }, scheduler, signal: AbortSignal.timeout(5000) });
  assert.equal(own.calls.find(call => call.path === "/api/chat").body.keep_alive, 0);
  assert.equal(own.calls.filter(call => call.path === "/api/generate").length, 0);
  const foreign = await ollama(t, [{ name: "art-model:latest" }]);
  await coordinatedOllama({ ...foreign, model: "art-model", body: { model: "art-model", keep_alive: "15m" }, scheduler, signal: AbortSignal.timeout(5000) });
  assert.equal("keep_alive" in foreign.calls.find(call => call.path === "/api/chat").body, false);
  assert.equal(foreign.calls.filter(call => call.path === "/api/generate").length, 0);
});

test("failed owned inference unloads only its exact model and preserves the previous resource owner", async t => {
  const { scheduler, second } = fixture(t), fake = await ollama(t, [], true);
  await assert.rejects(coordinatedOllama({ ...fake, model: "art-model", body: { model: "art-model" }, scheduler, signal: AbortSignal.timeout(5000) }), /Ollama/);
  assert.deepEqual(fake.calls.find(call => call.path === "/api/generate").body, { model: "art-model", keep_alive: 0, stream: false });
  const next = await second.acquire(); await next.release();
});
