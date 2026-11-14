import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { jobs, mutationGuard } from "../studio-runtime.js";

test("a client disconnect cancels the operation and releases the project", () => {
  const id = "a".repeat(32);
  const req: any = new EventEmitter();
  req.path = `/api/projects/${id}/story/brief`;
  req.method = "POST";
  req.get = () => undefined;
  const res: any = new EventEmitter();
  res.statusCode = 200;
  res.writableFinished = false;
  let passedToRoute = false;

  mutationGuard(() => ({ revision: 0 }))(req, res, () => { passedToRoute = true; });
  const job = jobs.get(id)!;
  assert.equal(passedToRoute, true);
  assert.equal(job.state, "running");

  res.emit("close");

  assert.equal(job.controller.signal.aborted, true);
  assert.equal(job.state, "cancelled");
  jobs.delete(id);
});
