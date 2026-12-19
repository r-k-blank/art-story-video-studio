// HTTP client for a local Studio server, used by the operator CLI.
// Uses node:http instead of fetch: fetch (undici) drops a request after 300 s
// without response headers, which cancelled long renders on the server.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

export class StudioError extends Error {
  /** @param {string} message @param {number} status @param {unknown} data */
  constructor(message, status, data) { super(message); this.name = "StudioError"; this.status = status; this.data = data; }
}

/**
 * Git Bash rewrites a leading "/api/..." argument into "C:/Program Files/Git/api/..."
 * before node.exe sees it. Recover the route instead of sending a broken path.
 * @param {string} route
 */
export function normaliseRoute(route) {
  const text = String(route || "").trim().replace(/\\/g, "/");
  const mangled = text.match(/^[A-Za-z]:\/.*?\/((?:api|desktop-ready)(?:\/.*)?)$/);
  if (mangled && !/^\/(api|desktop-ready)/.test(text)) return "/" + mangled[1];
  if (/^(api|desktop-ready)(\/|$)/.test(text)) return "/" + text;
  if (!text.startsWith("/")) throw new Error(`A route must start with /api: ${route}`);
  return text;
}

/**
 * @param {{ port: number, host?: string, method?: string, route: string, headers?: Record<string,string>, body?: Buffer | string, timeoutMs?: number }} options
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: Buffer }>}
 */
export function rawRequest({ port, host = "127.0.0.1", method = "GET", route, headers = {}, body, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    const request = http.request({ host, port, method, path: route, agent: false,
      headers: { ...headers, ...(payload ? { "Content-Length": String(payload.length) } : {}) } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode || 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    // 0 = no client-side limit: a final render can legitimately take over an hour.
    if (timeoutMs > 0) request.setTimeout(timeoutMs, () => request.destroy(new Error(`${method} ${route} timed out after ${timeoutMs} ms`)));
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

/** Multipart body built by the platform encoder, so non-ASCII field values stay UTF-8. */
export async function multipart(/** @type {{ file?: string, fileField?: string, fields?: Record<string,string> }} */ { file, fileField = "file", fields = {} }) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  if (file) form.append(fileField, new Blob([fs.readFileSync(file)]), path.basename(file));
  const response = new Response(form);
  return { body: Buffer.from(await response.arrayBuffer()), contentType: String(response.headers.get("content-type")) };
}

export class StudioClient {
  /** @param {{ port: number, host?: string }} options */
  constructor({ port, host = "127.0.0.1" }) { this.port = port; this.host = host; this.token = ""; }

  get origin() { return `http://${this.host}:${this.port}`; }

  async session() {
    if (this.token) return this.token;
    const page = await rawRequest({ port: this.port, host: this.host, route: "/", timeoutMs: 15000 });
    const match = page.body.toString("utf8").match(/<meta name="studio-token" content="([a-f0-9]+)"/);
    if (page.status !== 200 || !match) throw new StudioError(`No Studio session token on ${this.origin} (HTTP ${page.status}).`, page.status, null);
    return (this.token = match[1]);
  }

  /**
   * @param {string} method @param {string} route
   * @param {{ json?: unknown, file?: string, fileField?: string, fields?: Record<string,string>, headers?: Record<string,string>, timeoutMs?: number, raw?: boolean }} [options]
   */
  async request(method, route, options = {}) {
    const headers = { "X-Studio-Token": await this.session(), Origin: this.origin, ...(options.headers || {}) };
    let body;
    if (options.file || options.fields) {
      const form = await multipart(options);
      body = form.body; headers["Content-Type"] = form.contentType;
    } else if (options.json !== undefined) {
      body = typeof options.json === "string" ? options.json : JSON.stringify(options.json);
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    const response = await rawRequest({ port: this.port, host: this.host, method, route: normaliseRoute(route), headers, body, timeoutMs: options.timeoutMs ?? 0 });
    if (options.raw) {
      if (response.status >= 400) throw new StudioError(`${method} ${route} -> HTTP ${response.status}`, response.status, response.body.toString("utf8"));
      return response;
    }
    const text = response.body.toString("utf8");
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch { /* plain text answer */ }
    if (response.status >= 400) {
      const detail = data && typeof data === "object" && "detail" in data ? data.detail : text.slice(0, 2000);
      throw new StudioError(`${method} ${route} -> HTTP ${response.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`, response.status, data);
    }
    return data;
  }

  get(route, options) { return this.request("GET", route, options); }
  post(route, json, options = {}) { return this.request("POST", route, { ...options, json }); }
  put(route, json, options = {}) { return this.request("PUT", route, { ...options, json }); }

  /** Waits until the project has no running job; returns the last job seen. */
  async waitForProject(projectId, { pollMs = 3000, onProgress } = {}) {
    let last = null;
    for (;;) {
      // publicJob(): null when the project never ran a job, otherwise { state, stage, ... }.
      const job = await this.get(`/api/projects/${projectId}/job`);
      if (!job || job.state !== "running") return job ?? last;
      last = job;
      onProgress?.(job);
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
}
