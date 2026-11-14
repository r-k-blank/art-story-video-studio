import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MyVoiceRuntime, dataRootId, releaseMyVoiceClients } from "../myvoice-runtime.js";

test("verified Node clients register one private lease, share it and release only that lease", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-client-lease-")), data = path.join(root, "data"); fs.mkdirSync(data);
  let record: any; const requests: { route: string; body: any; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ route: req.url!, body, headers: req.headers });
    res.setHeader("Content-Type", "application/json"); res.setHeader("X-MyVoice-Instance", record.instance_id);
    if (req.url === "/api/integration/health") return res.end(JSON.stringify({ ...record, capabilities: Object.fromEntries(["plans", "job_lookup", "idempotent_submission", "integration_session", "voice_lookup", "instance_header", "client_leases"].map(k => [k, true])) }));
    if (req.url?.startsWith("/api/integration/session?")) return res.end(JSON.stringify({ ...record, token: "local_private_session_token_12345" }));
    assert.equal(req.headers["x-myvoice-token"], "local_private_session_token_12345");
    if (req.url === "/api/integration/clients/register") return res.end(JSON.stringify({ client_id: body.client_id, instance_id: record.instance_id, expires_in_seconds: 20 }));
    if (/\/clients\/[a-f0-9-]+\/release$/.test(req.url!)) return res.end(JSON.stringify({ released: true }));
    res.statusCode = 404; res.end("{}");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  record = { application: "myvoice", contract_version: 1, state: "running", instance_id: randomUUID(), data_root_id: dataRootId(fs.realpathSync(data)), pid: process.pid, port: (server.address() as any).port };
  fs.writeFileSync(path.join(data, "service-instance.json"), JSON.stringify(record));
  try {
    const runtime = new MyVoiceRuntime({ root, voiceId: randomUUID() }, { env: {}, timeoutMs: 1000 });
    const sessions = await Promise.all([runtime.connect(), runtime.connect()]);
    assert.equal(sessions[0].record.instance_id, record.instance_id);
    const registration = requests.filter(r => r.route.endsWith("/register")); assert.equal(registration.length, 1);
    assert.equal(registration[0].body.kind, "studio"); assert.equal(registration[0].body.pid, process.pid);
    assert.match(registration[0].body.client_token, /^[A-Za-z0-9_-]{32,}$/);
    await releaseMyVoiceClients();
    const release = requests.filter(r => r.route.endsWith("/release")); assert.equal(release.length, 1);
    assert.equal(release[0].body.client_token, registration[0].body.client_token);
    assert.ok(!requests.some(r => /cancel|runtime\/release|shutdown/.test(r.route)), "Detaching a window never stops another client's synthesis or unloads its model");
    await runtime.connect(); assert.equal(requests.filter(r => r.route.endsWith("/register")).length, 2);
  } finally { await releaseMyVoiceClients(); await new Promise<void>(resolve => server.close(() => resolve())); fs.rmSync(root, { recursive: true, force: true }); }
});
