import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";

// story.js is a plain browser script; its one-step drafting decision needs no DOM.
const context: any = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(import.meta.dirname, "..", "app", "static", "story.js"), "utf8"), context);
const draft = context.window.StoryDirector.draft;
const id = "a".repeat(32), route = `/api/projects/${id}`;

function run(story: any, evidenceVersion = "current") {
  const calls: string[] = [], bodies: any[] = [];
  const api = async (url: string, options?: any) => {
    calls.push(`${options?.method ?? "GET"} ${url.slice(route.length)}`);
    if (options) bodies.push(options);
    return url.endsWith("/evidence") ? { version: evidenceVersion } : { id, drafted: url.endsWith("/story/script") };
  };
  const request = () => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: '{"ai_provider":"local"}' });
  return draft({ project: { id, story }, api, request }).then((result: any) => ({ calls, bodies, result }));
}

test("a first draft prepares hooks, then writes the script from the recommended one", async () => {
  const { calls, result } = await run(undefined);
  assert.deepEqual(calls, ["POST /story/brief", "POST /story/script"]); assert.equal(result.drafted, true);
});

test("current hooks are kept: no second paid brief when the evidence is unchanged", async () => {
  const { calls } = await run({ evidence_version: "current", selected_hook_id: "hook-2" });
  assert.deepEqual(calls, ["GET /evidence", "POST /story/script"]);
});

test("after sources, claims or analysis change, current hooks are prepared before drafting", async () => {
  // Previously the saved (stale) hooks were sent straight to drafting, which the server refuses.
  const { calls, bodies } = await run({ evidence_version: "before-the-sources-were-edited", selected_hook_id: "hook-2" });
  assert.deepEqual(calls, ["GET /evidence", "POST /story/brief", "POST /story/script"]);
  assert.notEqual(bodies[0], bodies[1], "each request gets its own options object for the revision header");
  assert.equal((await run({ selected_hook_id: "hook-1" })).calls[0], "POST /story/brief", "a brief without an evidence version is not trusted");
});

test("a failed brief stops before drafting and reports its own error", async () => {
  const calls: string[] = [];
  const api = async (url: string) => { calls.push(url.slice(route.length)); if (url.endsWith("/story/brief")) throw new Error("Analyze the artwork first."); return {}; };
  await assert.rejects(draft({ project: { id }, api, request: () => ({}) }), /Analyze the artwork/);
  assert.deepEqual(calls, ["/story/brief"]);
});
