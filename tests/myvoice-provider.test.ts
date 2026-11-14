import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { MyVoiceProvider, myVoiceRequestPayloadSHA256 } from "../myvoice-provider.js";
import { myVoiceRevisionRequestPayloadSHA256 } from "../voice-revision-intent.js";
import { dataRootId, releaseMyVoiceClients } from "../myvoice-runtime.js";
import { VoiceProviderError, type VoiceSubmission } from "../voice-provider.js";

const voiceId = "664d5833-ce69-44d0-bbab-35e0771f2987";
const presetEngines = { index_calm: "indextts", index_tense_subtle: "indextts", index_tense_clear: "indextts", cosy_tense_subtle: "cosyvoice", cosy_angry: "cosyvoice" };
async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "myvoice-client-"));
  await fs.mkdir(path.join(root, "data"));
  const dataPath = await fs.realpath(path.join(root, "data"));
  const registryFile = path.join(dataPath, "service-instance.json");
  const requests: { route: string; body: string; token?: string; instance?: string }[] = [];
  const state = {
    instanceId: randomUUID(), token: "a-safe-memory-only-session-token", voiceMissing: false, referenceHash: "a".repeat(64),
    engineReady: true, contractVersion: 1,
    intercept: null as null | ((request: http.IncomingMessage, response: http.ServerResponse, body: string) => boolean | Promise<boolean>),
  };
  const jobs = new Map<string, any>();
  const identity = () => ({ application: "myvoice", contract_version: state.contractVersion, instance_id: state.instanceId,
    data_root_id: dataRootId(dataPath), pid: process.pid, port: (server.address() as any).port });
  const health = () => ({ ...identity(), limits: { text_characters: 2000, passages: 24, generation_timeout_seconds: 900 },
    capabilities: { local_synthesis: true, plans: true, job_lookup: true, idempotent_submission: true,
      integration_session: true, voice_lookup: true, instance_header: true, job_cancel: false },
    engines: Object.fromEntries(["indextts", "cosyvoice"].map(id => [id, { ready: state.engineReady, languages: ["en"], devices: ["cuda"], private_path: "D:/private/models" }])),
    performance: { presets: Object.entries(presetEngines).map(([id, engine]) => ({ id, engine, label: id, description: "Approved fixture", emo_vector: [0, 1], instruction: "native private instruction" })) },
    private_history: "never-forward-this", runtime: { token: state.token },
  });
  const reply = (response: http.ServerResponse, body: any, status = 200) => {
    response.writeHead(status, { "Content-Type": "application/json", "X-MyVoice-Instance": state.instanceId });
    response.end(JSON.stringify(body));
  };
  const server = http.createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    const route = request.url!;
    requests.push({ route, body, token: request.headers["x-myvoice-token"] as string, instance: request.headers["x-myvoice-instance"] as string });
    if (await state.intercept?.(request, response, body)) return;
    if (request.headers["x-myvoice-instance"] !== state.instanceId) return reply(response, { error: "instance changed" }, 409);
    if (route === "/api/integration/health") return reply(response, health());
    if (route.startsWith("/api/integration/session?")) return reply(response, { ...identity(), token: state.token, private_history: "not forwarded" });
    if (route.startsWith(`/api/integration/voices/${voiceId}`)) return state.voiceMissing
      ? reply(response, { error: "private path not found" }, 404)
      : reply(response, { id: voiceId, name: "Saved Joseff", duration_seconds: 36.96, reference_sha256: state.referenceHash, secret: state.token });
    if (request.method === "POST" && request.headers["x-myvoice-token"] !== state.token) return reply(response, { error: "token=" + state.token }, 403);
    if (route === "/api/plans") {
      const value = JSON.parse(body);
      return reply(response, { version: 2, mode: value.mode, engine: value.engine, source: value.mode === "manual" ? "manual" : "rules", note: "Local rules",
        paragraphs: [{ id: "p1", text: value.text.trim(), preset: value.engine === "indextts" ? "index_calm" : "cosy_tense_subtle",
          engine: value.engine, voice_id: value.voice_id, seed: 42, speed: 1, reason: "Fixture" }], ignored: state.token });
    }
    if (route === "/api/jobs" && request.method === "POST") {
      const value = JSON.parse(body);
      let job = jobs.get(value.external_request_id);
      if (!job) {
        job = { ...value, id: randomUUID(), status: "queued", seed: value.seed ?? 42,
          request_payload_sha256: myVoiceRequestPayloadSHA256(body), idempotency_version: 1, private_path: "D:/secret/audio.wav", token: state.token };
        jobs.set(value.external_request_id, job);
      }
      return reply(response, job, 202);
    }
    if (route.startsWith("/api/jobs/")) {
      const job = [...jobs.values()].find(job => job.id === route.split("/").at(-1));
      return reply(response, job ?? { error: "private path missing" }, job ? 200 : 404);
    }
    reply(response, { error: "not found" }, 404);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const saveRegistry = () => fs.writeFile(registryFile, JSON.stringify({ ...identity(), state: "running" }));
  await saveRegistry();
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }); });
  const config = { root, voiceId };
  const provider = (extra = {}, timeoutMs = 1000) => new MyVoiceProvider({ ...config, ...extra }, { env: {}, timeoutMs });
  const submission = (): VoiceSubmission => ({ external_request_id: "studio:operation:test-1", voice_id: voiceId, text: "Follow the painted hand.", engine: "indextts", direction_mode: "direct", preset: "index_calm", cleanup: false, speed: 1 });
  return { root, dataPath, registryFile, state, server, requests, jobs, identity, health, reply, saveRegistry, provider, submission };
}
const code = (expected: string) => (error: any) => error instanceof VoiceProviderError && error.code === expected;

test("attach status is bounded, identifies only the configured DATA and never forwards token or native controls", async t => {
  const f = await fixture(t);
  const result = await f.provider().status();
  assert.equal(result.ready, true); assert.equal(result.voice.id, voiceId);
  assert.equal(result.identity.data_root_id, dataRootId(f.dataPath));
  assert.equal(result.profiles.length, 5);
  const serialized = JSON.stringify(result);
  for (const secret of [f.state.token, "private_history", "private_path", "emo_vector", "native private instruction"]) assert.ok(!serialized.includes(secret));
  assert.ok(f.requests.every(request => !request.route.includes("/api/state")));
  assert.ok(f.requests.every(request => request.instance === f.state.instanceId));
});

test("shared-service attachment registers one private client lease and releases only that lease", async t => {
  const f = await fixture(t); let client: any;
  f.state.intercept = (request, response, body) => {
    if (request.url === "/api/integration/health") {
      const health = f.health(); Object.assign(health.capabilities, { client_leases: true }); f.reply(response, health); return true;
    }
    if (request.url === "/api/integration/clients/register") {
      assert.equal(request.headers["x-myvoice-token"], f.state.token);
      client = JSON.parse(body); assert.equal(client.kind, "studio"); assert.equal(client.pid, process.pid);
      assert.match(client.client_id, /^[a-f0-9-]{36}$/); assert.match(client.client_token, /^[A-Za-z0-9_-]{32,}$/);
      f.reply(response, { client_id: client.client_id, instance_id: f.state.instanceId, expires_in_seconds: 20,
        heartbeat_interval_seconds: 5, managed: true, shutdown_policy: "remain-idle" }, 201); return true;
    }
    if (request.url === `/api/integration/clients/${client?.client_id}/release`) {
      assert.deepEqual(JSON.parse(body), { client_token: client.client_token }); f.reply(response, { released: true }); return true;
    }
    return false;
  };
  try {
    const first = await f.provider().status(), second = await f.provider().status();
    assert.equal(first.identity.instance_id, second.identity.instance_id);
    assert.equal(f.requests.filter(row => row.route.endsWith("/clients/register")).length, 1);
    assert.ok(!JSON.stringify(first).includes(client.client_token));
    await releaseMyVoiceClients();
    assert.equal(f.requests.filter(row => row.route.endsWith("/release")).length, 1);
    assert.ok(f.requests.every(row => !/\/shutdown$|\/cancel$|\/api\/state/.test(row.route)));
    assert.equal(f.jobs.size, 0, "Client lifecycle never synthesizes, cancels or owns the shared server.");
  } finally { await releaseMyVoiceClients(); }
});

test("missing/stopped registry, wrong DATA, oversized registry and incompatible health cannot attach", async t => {
  const f = await fixture(t);
  await fs.rm(f.registryFile);
  await assert.rejects(f.provider().status(), code("service_absent"));
  await fs.writeFile(f.registryFile, JSON.stringify({ ...f.identity(), state: "stopped" }));
  await assert.rejects(f.provider().status(), code("service_absent"));
  await fs.writeFile(f.registryFile, JSON.stringify({ ...f.identity(), state: "running", data_root_id: "0".repeat(64) }));
  await assert.rejects(f.provider().status(), code("incompatible_service"));
  await fs.writeFile(f.registryFile, " ".repeat(17000));
  await assert.rejects(f.provider().status(), code("incompatible_service"));
  await f.saveRegistry(); f.state.contractVersion = 2;
  await assert.rejects(f.provider().status(), code("incompatible_service"));
});

test("a stale running registry whose owned port is closed reports an unavailable service without submission", async t => {
  const f = await fixture(t);
  const registryBefore = await fs.readFile(f.registryFile, "utf8");
  assert.equal(JSON.parse(registryBefore).state, "running");
  f.server.closeAllConnections();
  await new Promise<void>(resolve => f.server.close(() => resolve()));
  await assert.rejects(f.provider().status(), error => error instanceof VoiceProviderError && error.code === "service_absent"
    && error.message.includes("No verified MyVoice service is available"));
  await assert.rejects(f.provider().submit(f.submission()), code("service_absent"));
  assert.equal(f.requests.length, 0);
  assert.equal(await fs.readFile(f.registryFile, "utf8"), registryBefore);
});

test("foreign service, redirects and oversized JSON are rejected without following another address", async t => {
  const f = await fixture(t);
  for (const variant of ["foreign", "redirect", "oversized"]) {
    f.state.intercept = (_request, response) => {
      if (variant === "foreign") { response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"token":"foreign"}'); }
      if (variant === "redirect") { response.writeHead(302, { Location: "http://example.invalid/" }); response.end(); }
      if (variant === "oversized") { response.writeHead(200, { "Content-Type": "application/json", "X-MyVoice-Instance": f.state.instanceId }); response.end(JSON.stringify({ oversized: "x".repeat(70000) })); }
      return true;
    };
    await assert.rejects(f.provider().status(), error => error instanceof VoiceProviderError && ["session_changed", "incompatible_service"].includes(error.code));
  }
  assert.equal(f.requests.length, 3);
});

test("timeouts and cancellation interrupt a stalled body, including cancellation before any HTTP call", async t => {
  const f = await fixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.provider().status(controller.signal), code("cancelled")); assert.equal(f.requests.length, 0);
  f.state.intercept = (_request, response) => { response.writeHead(200, { "Content-Type": "application/json", "X-MyVoice-Instance": f.state.instanceId }); response.write('{'); return true; };
  await assert.rejects(f.provider({}, 20).status(), code("timed_out"));
  const active = new AbortController();
  const pending = f.provider().status(active.signal); setTimeout(() => active.abort(), 20);
  await assert.rejects(pending, code("cancelled"));
});

test("session/registry restart race and expected DATA/reference mismatches stop before submission", async t => {
  const f = await fixture(t);
  await assert.rejects(f.provider({ expectedDataRootId: "f".repeat(64) }).status(), code("session_changed"));
  await assert.rejects(f.provider({ expectedReferenceSha256: "f".repeat(64) }).submit(f.submission()), code("session_changed"));
  f.state.intercept = async (request, response) => {
    if (!request.url!.startsWith("/api/integration/session")) return false;
    const old = { ...f.identity(), token: f.state.token };
    f.state.instanceId = randomUUID(); await f.saveRegistry();
    response.writeHead(200, { "Content-Type": "application/json", "X-MyVoice-Instance": old.instance_id }); response.end(JSON.stringify(old));
    return true;
  };
  await assert.rejects(f.provider().submit(f.submission()), code("session_changed"));
  assert.ok(!f.requests.some(request => request.route === "/api/jobs"));
});

test("missing selected voice and unavailable engine never substitute a different voice", async t => {
  const f = await fixture(t);
  f.state.voiceMissing = true;
  await assert.rejects(f.provider().status(), code("voice_missing"));
  await assert.rejects(f.provider().submit(f.submission()), code("voice_missing"));
  f.state.voiceMissing = false; f.state.engineReady = false;
  assert.equal((await f.provider().status()).ready, false);
  await assert.rejects(f.provider().plan({ text: "Look closely." }), code("engine_unavailable"));
  assert.equal(f.jobs.size, 0);
});

test("planning uses local rules and returns exact text with approved native presets only", async t => {
  const f = await fixture(t);
  const plan = await f.provider().plan({ text: "Look at the painted hand.", mode: "suggested" });
  assert.equal(plan.paragraphs[0].text, "Look at the painted hand.");
  assert.equal(plan.paragraphs[0].voice_id, voiceId);
  assert.ok(!JSON.stringify(plan).includes(f.state.token));
  const request = f.requests.find(request => request.route === "/api/plans")!;
  assert.equal(JSON.parse(request.body).planner, "rules");
  f.state.intercept = (request, response) => {
    if (request.url !== "/api/plans") return false;
    f.reply(response, { ...plan, paragraphs: [{ ...plan.paragraphs[0], text: "Rewritten text." }] }); return true;
  };
  await assert.rejects(f.provider().plan({ text: "Original text." }), code("incompatible_service"));
});

test("submitted JSON is frozen once and token rotation retries without a new identity or payload", async t => {
  const f = await fixture(t); let submissions = 0;
  f.state.intercept = (request, response) => {
    if (request.url !== "/api/jobs" || submissions++ > 0) return false;
    f.state.token = "rotated-memory-only-session-token";
    f.reply(response, { error: "X-MyVoice-Token=" + f.state.token }, 403); return true;
  };
  const request = f.submission(); const pending = f.provider().submit(request); request.text = "Caller edited this after starting.";
  const job = await pending;
  assert.equal(job.text, "Follow the painted hand.");
  const submitted = f.requests.filter(request => request.route === "/api/jobs");
  assert.equal(submitted.length, 2); assert.equal(submitted[0].body, submitted[1].body);
  assert.notEqual(submitted[0].token, submitted[1].token);
  assert.ok(!JSON.stringify(job).includes(f.state.token));
});

test("ambiguous HTTP submit is retried once with the same operation and returns the accepted job", async t => {
  const f = await fixture(t); let failed = false;
  f.state.intercept = (request, _response, serialized) => {
    if (request.url !== "/api/jobs" || failed) return false;
    failed = true; const body = JSON.parse(serialized);
    f.jobs.set(body.external_request_id, { ...body, id: randomUUID(), status: "queued", seed: 123,
      request_payload_sha256: myVoiceRequestPayloadSHA256(serialized), idempotency_version: 1 });
    request.socket.destroy(); return true;
  };
  const job = await f.provider().submit(f.submission());
  assert.equal(f.jobs.size, 1); assert.equal(job.seed, 123);
  const submitted = f.requests.filter(request => request.route === "/api/jobs");
  assert.equal(submitted.length, 2); assert.equal(submitted[0].body, submitted[1].body);
});

test("a restarted instance during an ambiguous submit is not silently resubmitted", async t => {
  const f = await fixture(t);
  f.state.intercept = async (request) => {
    if (request.url !== "/api/jobs") return false;
    f.state.instanceId = randomUUID(); await f.saveRegistry(); request.socket.destroy(); return true;
  };
  await assert.rejects(f.provider().submit(f.submission()), code("session_changed"));
  assert.equal(f.requests.filter(request => request.route === "/api/jobs").length, 1);
});

test("queue/conflict/deleted/provider errors remain actionable without leaking diagnostics", async t => {
  const f = await fixture(t);
  for (const [status, expected, diagnostic] of [[400, "queue_full", "Coada este plină. token=private"], [409, "request_conflict", "private"], [410, "job_deleted", "private"], [500, "provider_error", "private"]] as const) {
    f.state.intercept = (request, response) => { if (request.url !== "/api/jobs") return false; f.reply(response, { error: diagnostic }, status); return true; };
    await assert.rejects(f.provider().submit(f.submission()), error => code(expected)(error) && !String(error).includes("private"));
  }
});

test("single-job lookup preserves useful state after voice deletion and strips personal diagnostics/paths", async t => {
  const f = await fixture(t);
  const job = await f.provider().submit(f.submission());
  const stored = f.jobs.get(job.external_request_id)!;
  stored.status = "failed"; stored.error = "token=secret D:/private/work.wav"; stored.metrics = { duration: 12.5 };
  f.state.voiceMissing = true;
  const result = await f.provider().job(job.id);
  assert.equal(result.status, "failed"); assert.equal(result.duration_seconds, 12.5);
  for (const secret of ["token=secret", "D:/private", "private_path", f.state.token]) assert.ok(!JSON.stringify(result).includes(secret));
  await assert.rejects(f.provider().job(randomUUID()), code("job_missing"));
});

test("invalid and oversized Unicode requests fail before local HTTP and preserve the caller's text", async t => {
  const f = await fixture(t);
  for (const text of ["", " ", "x".repeat(2001), "broken\ud800"]) await assert.rejects(f.provider().plan({ text }), code("invalid_request"));
  await assert.rejects(f.provider().submit({ ...f.submission(), external_request_id: undefined } as any), code("invalid_request"));
  await assert.rejects(f.provider().submit({ ...f.submission(), voice_id: randomUUID() }), code("invalid_request"));
  assert.equal(f.requests.length, 0);
  const text = "😀".repeat(1100);
  const result = await f.provider().plan({ text }); assert.equal(result.paragraphs[0].text, text);
});

test("submission fingerprints agree with Python canonical JSON for Unicode and small float controls", () => {
  // Generated using Python 3.11 json.dumps(...ensure_ascii=False,sort_keys=True,
  // separators=(',',':'),allow_nan=False), independently of this adapter.
  const vectors: [number, string][] = [
    [1e-7, "4b18be7d71625c6608ee4a5f46d6f4abe5ea1df4832c4ebc2766925764443bc4"],
    [1e-6, "f0839117e2d96c9f71690fb6d0e0ed9b3a35f47096919e2f8c7d273234dda4f6"],
    [.0001, "acf941f8d5975380e6d37740bbe3d4541e92b3c8587cd4b3ab541e4fc4e1cbe2"],
    [5e-324, "480f704e64a49f49f6eeea723989acf0cd6e85f6fe8debb42d62d5b4ef699ece"],
    [.35, "d7118f5053745aa04b552e1cc0b8fa5438254acb8495553039e7f2678bd26cd5"],
    [1.0000000000000002, "27d45d82f58a6d4b00e782726a52ced5fdb1bd37751f76816346192b4000b56b"],
  ];
  for (const [expression, expected] of vectors) {
    assert.equal(myVoiceRequestPayloadSHA256(JSON.stringify({ external_request_id: "ignored", expression, speed: 1, text: 'Adélaïde 😀\n"paint"' })), expected);
  }
});

test("a successful-looking job with a different request fingerprint is rejected", async t => {
  const f = await fixture(t);
  f.state.intercept = (request, response, body) => {
    if (request.url !== "/api/jobs") return false;
    f.reply(response, { ...JSON.parse(body), id: randomUUID(), status: "queued", request_payload_sha256: "0".repeat(64), idempotency_version: 1 }, 202);
    return true;
  };
  await assert.rejects(f.provider().submit(f.submission()), code("incompatible_service"));
});

test("performance revision freezes its command and retries one accepted child with the original native fingerprint", async t => {
  const f = await fixture(t), source = randomUUID(), childId = randomUUID();
  const plan = await f.provider().plan({ text: "Look closely at the hand.", mode: "manual" });
  const candidate: any = { ...f.submission(), text: plan.paragraphs[0].text, direction_mode: "manual", paragraphs: plan.paragraphs,
    external_request_id: "studio:revision:test-1" };
  delete candidate.preset;
  Object.assign(candidate.paragraphs[0], { preset: "index_tense_subtle", seed: 921 });
  const request: any = { external_request_id: candidate.external_request_id, source_external_request_id: "studio:source:test-1",
    paragraph_id: "p1", settings: { preset: "index_tense_subtle", seed: 921 } };
  let accepted = false;
  f.state.intercept = (incoming, response, body) => {
    if (incoming.url === "/api/integration/health") {
      const value = f.health(); Object.assign(value.capabilities, { idempotent_regeneration: true }); f.reply(response, value); return true;
    }
    if (!incoming.url?.endsWith("/regenerate")) return false;
    if (!accepted) { accepted = true; incoming.socket.destroy(); return true; }
    f.reply(response, { ...candidate, id: childId, status: "queued", source_job: source, revision_kind: "performance",
      regenerate_paragraph_id: "p1", request_payload_sha256: myVoiceRevisionRequestPayloadSHA256(source, "performance", JSON.parse(body)),
      idempotency_version: 1, private_reference: "D:/private/reference.wav" }, 202); return true;
  };
  const pending = f.provider().regenerate(source, request, candidate);
  request.settings.preset = "cosy_angry";
  const result = await pending;
  assert.equal(result.id, childId); assert.equal(result.source_job, source); assert.equal(result.revision_kind, "performance");
  assert.equal(result.paragraphs![0].preset, "index_tense_subtle");
  const submitted = f.requests.filter(row => row.route.endsWith("/regenerate"));
  assert.equal(submitted.length, 2); assert.equal(submitted[0].body, submitted[1].body);
  assert.equal(JSON.parse(submitted[0].body).settings.preset, "index_tense_subtle");
  assert.ok(!JSON.stringify(result).includes("D:/private"));
});

test("revision rejects extra spoken text before HTTP and rejects a changed unselected delivery returned by the native service", async t => {
  const f = await fixture(t), source = randomUUID();
  const plan = await f.provider().plan({ text: "The light reveals a hand.", mode: "manual" });
  const candidate: any = { ...f.submission(), text: plan.paragraphs[0].text, direction_mode: "manual", paragraphs: plan.paragraphs };
  delete candidate.preset;
  const request: any = { external_request_id: candidate.external_request_id, source_external_request_id: null,
    paragraph_id: "p1", settings: { seed: candidate.paragraphs[0].seed } };
  const before = f.requests.length;
  await assert.rejects(f.provider().regenerate(source, { ...request, text: "Hidden replacement." } as any, candidate), code("invalid_request"));
  assert.equal(f.requests.length, before);
  f.state.intercept = (incoming, response, serialized) => {
    if (incoming.url === "/api/integration/health") { const value = f.health(); Object.assign(value.capabilities, { idempotent_regeneration: true }); f.reply(response, value); return true; }
    if (!incoming.url?.endsWith("/regenerate")) return false;
    f.reply(response, { ...candidate, paragraphs: [{ ...candidate.paragraphs[0], speed: .9 }], id: randomUUID(), status: "queued",
      source_job: source, revision_kind: "performance", idempotency_version: 1,
      request_payload_sha256: myVoiceRevisionRequestPayloadSHA256(source, "performance", JSON.parse(serialized)) }, 202); return true;
  };
  await assert.rejects(f.provider().regenerate(source, request, candidate), code("incompatible_service"));
});

test("rebase requires its native capability and validates lineage, exact plan and candidate-only reuse metadata", async t => {
  const f = await fixture(t), source = randomUUID();
  const plan = await f.provider().plan({ text: "The revised portrait tells another story.", mode: "manual" });
  const candidate: any = { ...f.submission(), text: plan.paragraphs[0].text, direction_mode: "manual", paragraphs: plan.paragraphs };
  delete candidate.preset;
  const request = { external_request_id: candidate.external_request_id, source_external_request_id: "studio:original:test",
    text: candidate.text, paragraphs: candidate.paragraphs };
  await assert.rejects(f.provider().rebase(source, request, candidate), code("incompatible_service"));
  f.state.intercept = (incoming, response, serialized) => {
    if (incoming.url === "/api/integration/health") { const value = f.health(); Object.assign(value.capabilities, { idempotent_rebase: true }); f.reply(response, value); return true; }
    if (!incoming.url?.endsWith("/rebase")) return false;
    f.reply(response, { ...candidate, id: randomUUID(), status: "queued", source_job: source, revision_kind: "text_rebase",
      reuse_candidates: [{ paragraph_id: "p1", source_paragraph_id: "p2", raw_path: "D:/private.wav" }], idempotency_version: 1,
      request_payload_sha256: myVoiceRevisionRequestPayloadSHA256(source, "text_rebase", JSON.parse(serialized)) }, 202); return true;
  };
  const result = await f.provider().rebase(source, request, candidate);
  assert.deepEqual(result.reuse_candidates, [{ paragraph_id: "p1", source_paragraph_id: "p2" }]);
  const submitted = JSON.parse(f.requests.findLast(row => row.route.endsWith("/rebase"))!.body);
  assert.deepEqual(Object.keys(submitted).sort(), ["external_request_id", "source_external_request_id", "text", "paragraphs"].sort());
});
