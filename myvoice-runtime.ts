import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { isMyVoiceInstallationPath } from "./myvoice-installation.js";
import { VoiceProviderError, type VoiceIdentity } from "./voice-provider.js";

export const canonicalUUID = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
export const dataRootId = (value: string) => createHash("sha256")
  .update(process.platform === "win32" ? value.replace(/\//g, "\\").toLowerCase() : value).digest("hex");
export type RuntimeConfig = { root: string; voiceId: string; expectedDataRootId?: string; expectedReferenceSha256?: string };
export type RuntimeDependencies = { env?: NodeJS.ProcessEnv; timeoutMs?: number };
export type ServiceRecord = VoiceIdentity & { application: "myvoice"; state: "running" };
export type VerifiedSession = { record: ServiceRecord; health: Record<string, any>; token: string; dataPath: string };
type ClientLease = { runtime: MyVoiceRuntime; record: ServiceRecord; token: string; id: string; secret: string;
  registration: Promise<void>; timer?: ReturnType<typeof setInterval>; checking: boolean };
const clients = new Map<string, ClientLease>();

export async function releaseMyVoiceClients(): Promise<void> {
  const active = [...clients.values()]; clients.clear();
  await Promise.allSettled(active.map(async lease => {
    if (lease.timer) clearInterval(lease.timer);
    try {
      await lease.registration;
      await lease.runtime.json(lease.record, `/api/integration/clients/${lease.id}/release`, { method: "POST", token: lease.token,
        body: JSON.stringify({ client_token: lease.secret }), signal: AbortSignal.timeout(1000) });
    } catch { /* Leases also expire after a crashed/force-closed Node process. */ }
  }));
}

export function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new VoiceProviderError("cancelled", 499);
}
function incompatible(): never { throw new VoiceProviderError("incompatible_service"); }
function validRecord(record: any, dataHash: string): record is ServiceRecord {
  return object(record) && record.application === "myvoice" && record.contract_version === 1
    && record.state === "running" && canonicalUUID(record.instance_id) && record.data_root_id === dataHash
    && Number.isSafeInteger(record.pid) && record.pid > 0
    && Number.isInteger(record.port) && record.port >= 1 && record.port <= 65535;
}
export function sameIdentity(value: any, expected: VoiceIdentity) {
  return object(value) && value.application === "myvoice" && value.contract_version === 1
    && ["instance_id", "data_root_id", "pid", "port"].every(key => value[key] === expected[key]);
}
async function readBoundedJSON(file: string, maximum: number) {
  const handle = await fs.open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maximum) incompatible();
    const buffer = Buffer.alloc(maximum + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maximum) incompatible();
    try { return JSON.parse(buffer.subarray(0, size).toString("utf8")); } catch { incompatible(); }
  } finally { await handle.close(); }
}

/** Only the configured data registry can choose the loopback port. No process is started or stopped. */
export class MyVoiceRuntime {
  readonly timeoutMs: number;
  private env: NodeJS.ProcessEnv;
  constructor(readonly config: RuntimeConfig, dependencies: RuntimeDependencies = {}) {
    this.env = dependencies.env ?? process.env;
    this.timeoutMs = Math.max(1, Math.min(35000, dependencies.timeoutMs ?? 10000));
  }
  async registry(signal?: AbortSignal): Promise<{ record: ServiceRecord; dataPath: string }> {
    checkAbort(signal);
    if (!isMyVoiceInstallationPath(this.config.root) || !canonicalUUID(this.config.voiceId)) throw new VoiceProviderError("invalid_request", 400);
    let root: string, dataPath: string;
    try {
      root = await fs.realpath(this.config.root);
      const configured = this.env.MYVOICE_DATA === undefined ? "data" : this.env.MYVOICE_DATA;
      if (configured.length > 1024 || configured.includes("\0") || (process.platform === "win32" && /^[a-z]:(?:$|[^\\/])/i.test(configured))) incompatible();
      const resolved = path.resolve(root, configured);
      if (!isMyVoiceInstallationPath(root) || !isMyVoiceInstallationPath(resolved)) incompatible();
      dataPath = await fs.realpath(resolved);
      if (!isMyVoiceInstallationPath(dataPath) || !(await fs.stat(dataPath)).isDirectory()) incompatible();
    } catch (error) {
      if (error instanceof VoiceProviderError) throw error;
      throw new VoiceProviderError("service_absent");
    }
    checkAbort(signal);
    let record: any;
    try {
      const registryPath = path.join(dataPath, "service-instance.json");
      const actual = await fs.realpath(registryPath);
      if (path.dirname(actual) !== dataPath) incompatible();
      record = await readBoundedJSON(actual, 16384);
    } catch (error) {
      if (error instanceof VoiceProviderError) throw error;
      throw new VoiceProviderError("service_absent");
    }
    if (record?.state === "stopped" || record?.state === "starting") throw new VoiceProviderError("service_absent");
    if (!validRecord(record, dataRootId(dataPath))) incompatible();
    if (this.config.expectedDataRootId !== undefined && this.config.expectedDataRootId !== record.data_root_id) {
      throw new VoiceProviderError("session_changed", 409);
    }
    checkAbort(signal);
    return { record, dataPath };
  }

  async json(record: ServiceRecord, route: string, options: {
    method?: "GET" | "POST"; body?: string; token?: string; signal?: AbortSignal; maximum?: number;
  } = {}): Promise<{ status: number; body: any }> {
    checkAbort(options.signal);
    if (!route.startsWith("/api/") || route.includes("\r") || route.includes("\n")) incompatible();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, result?: { status: number; body: any }) => {
        if (settled) return;
        settled = true; clearTimeout(timer); options.signal?.removeEventListener("abort", cancelled);
        if (error) reject(error); else resolve(result!);
      };
      const request = http.request({ hostname: "127.0.0.1", port: record.port, path: route,
        method: options.method ?? "GET", agent: false,
        headers: { Accept: "application/json", "X-MyVoice-Instance": record.instance_id,
          ...(options.token ? { "X-MyVoice-Token": options.token } : {}),
          ...(options.body !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(options.body) } : {}) },
      }, response => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) { response.destroy(); finish(new VoiceProviderError("incompatible_service")); return; }
        if (response.headers["x-myvoice-instance"] !== record.instance_id) {
          response.destroy(); finish(new VoiceProviderError("session_changed", 409)); return;
        }
        if (!(response.headers["content-type"] ?? "").includes("application/json")) {
          response.destroy(); finish(new VoiceProviderError("incompatible_service")); return;
        }
        const chunks: Buffer[] = []; let bytes = 0;
        const maximum = options.maximum ?? 65536;
        response.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > maximum) { response.destroy(); finish(new VoiceProviderError("incompatible_service")); }
          else chunks.push(chunk);
        });
        response.on("end", () => {
          if (settled) return;
          try { finish(undefined, { status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
          catch { finish(new VoiceProviderError("incompatible_service")); }
        });
        response.on("error", () => finish(new VoiceProviderError("transport_error")));
      });
      const cancelled = () => { finish(new VoiceProviderError("cancelled", 499)); request.destroy(); };
      const timer = setTimeout(() => { finish(new VoiceProviderError("timed_out", 504)); request.destroy(); }, this.timeoutMs);
      request.on("error", (error: NodeJS.ErrnoException) => finish(new VoiceProviderError(error.code === "ECONNREFUSED" ? "service_absent" : "transport_error")));
      options.signal?.addEventListener("abort", cancelled, { once: true });
      if (options.signal?.aborted) cancelled();
      if (options.body !== undefined) request.end(options.body); else request.end();
    });
  }

  async connect(signal?: AbortSignal): Promise<VerifiedSession> {
    const { record, dataPath } = await this.registry(signal);
    const health = await this.json(record, "/api/integration/health", { signal });
    if (health.status !== 200 || !sameIdentity(health.body, record)) incompatible();
    const required = ["plans", "job_lookup", "idempotent_submission", "integration_session", "voice_lookup", "instance_header"];
    if (!object(health.body.capabilities) || !required.every(key => health.body.capabilities[key] === true)) incompatible();
    const session = await this.json(record, `/api/integration/session?instance_id=${record.instance_id}`, { signal, maximum: 16384 });
    if (session.status === 409 || session.status === 503) throw new VoiceProviderError("session_changed", 409);
    if (session.status !== 200 || !sameIdentity(session.body, record)
      || typeof session.body.token !== "string" || !/^[A-Za-z0-9_-]{20,128}$/.test(session.body.token)) incompatible();
    const after = await this.registry(signal);
    if (!sameIdentity(after.record, record)) throw new VoiceProviderError("session_changed", 409);
    const verified = { record, health: health.body, token: session.body.token, dataPath };
    if (health.body.capabilities.client_leases === true) await this.clientLease(verified, signal);
    return verified;
  }

  private async clientLease(session: VerifiedSession, signal?: AbortSignal): Promise<void> {
    const key = session.record.data_root_id;
    let lease = clients.get(key);
    if (lease && !sameIdentity(lease.record, session.record)) {
      if (lease.timer) clearInterval(lease.timer);
      clients.delete(key); lease = undefined;
    }
    if (lease) { lease.token = session.token; await lease.registration; return; }
    const current: ClientLease = { runtime: this, record: session.record, token: session.token,
      id: randomUUID(), secret: randomBytes(32).toString("base64url"), registration: Promise.resolve(), checking: false };
    const register = async (requestSignal?: AbortSignal) => {
      const response = await this.json(current.record, "/api/integration/clients/register", { method: "POST", token: current.token,
        body: JSON.stringify({ client_id: current.id, kind: "studio", pid: process.pid, client_token: current.secret }), signal: requestSignal });
      if (![200, 201].includes(response.status) || response.body?.client_id !== current.id || response.body?.instance_id !== current.record.instance_id) incompatible();
    };
    current.registration = register(signal);
    clients.set(key, current);
    try { await current.registration; } catch (error) { clients.delete(key); throw error; }
    if (clients.get(key) !== current) return;
    current.timer = setInterval(async () => {
      if (current.checking || clients.get(key) !== current) return;
      current.checking = true;
      try {
        const response = await this.json(current.record, `/api/integration/clients/${current.id}/heartbeat`, {
          method: "POST", token: current.token, body: JSON.stringify({ client_token: current.secret }), signal: AbortSignal.timeout(4000) });
        if (response.status === 404) await register(AbortSignal.timeout(4000));
        else if (response.status !== 200) throw new Error();
      } catch {
        if (current.timer) clearInterval(current.timer);
        if (clients.get(key) === current) clients.delete(key);
      } finally { current.checking = false; }
    }, 5000);
    current.timer.unref();
  }

  async audio(record: ServiceRecord, route: string, signal?: AbortSignal): Promise<Buffer> {
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: Buffer) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener("abort", cancelled);
        if (error) reject(error); else resolve(value!);
      };
      const request = http.request({ hostname: "127.0.0.1", port: record.port, path: route, method: "GET", agent: false,
        headers: { "X-MyVoice-Instance": record.instance_id, Accept: "audio/wav" } }, response => {
        if (response.headers["x-myvoice-instance"] !== record.instance_id) { response.destroy(); finish(new VoiceProviderError("session_changed", 409)); return; }
        if (response.statusCode !== 200) { response.destroy(); finish(new VoiceProviderError(response.statusCode === 404 ? "job_missing" : "provider_error", response.statusCode === 404 ? 404 : 502)); return; }
        if (!/^(?:audio\/(?:wav|wave|x-wav)|application\/octet-stream)(?:;|$)/i.test(response.headers["content-type"] || "")) {
          response.destroy(); finish(new VoiceProviderError("incompatible_service")); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        response.on("data", chunk => {
          size += chunk.length;
          if (size > 100 * 1024 * 1024) { response.destroy(); finish(new VoiceProviderError("provider_error", 413)); }
          else chunks.push(chunk);
        });
        response.on("end", () => {
          const buffer = Buffer.concat(chunks);
          if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") finish(new VoiceProviderError("provider_error", 415));
          else finish(undefined, buffer);
        });
        response.on("error", () => finish(new VoiceProviderError("transport_error")));
      });
      const cancelled = () => { finish(new VoiceProviderError("cancelled", 499)); request.destroy(); };
      const timer = setTimeout(() => { finish(new VoiceProviderError("timed_out", 504)); request.destroy(); }, 60000);
      signal?.addEventListener("abort", cancelled, { once: true });
      request.on("error", (error: NodeJS.ErrnoException) => finish(new VoiceProviderError(error.code === "ECONNREFUSED" ? "service_absent" : "transport_error")));
      if (signal?.aborted) cancelled();
      request.end();
    });
  }
}
