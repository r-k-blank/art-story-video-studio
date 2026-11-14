import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { stableEvidenceHash } from "./evidence-pack.js";
import { inputError } from "./studio-core.js";
import { productionContext } from "./production-context.js";
/** Persist complete model responses between editorial substeps. No credentials are stored. */
export async function cachedWorkflowAI<T>(identity: unknown, action: () => Promise<T>): Promise<T> {
  const context = productionContext(), step = (context as any)?.step;
  if (!context || !step) return action();
  if (!/^[a-f0-9-]{36}$/.test(step.intent_id)) throw inputError("The production stage has an invalid request identity.", 409);
  const index = step.ai_call_index ?? 0; step.ai_call_index = index + 1;
  if (!Number.isInteger(index) || index < 0 || index > 64) throw inputError("The production stage exceeded its bounded AI request count.", 409);
  const directory = path.join(context.directory, "workflow-ai"); if (!fs.existsSync(directory)) fs.mkdirSync(directory);
  if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink() || path.dirname(fs.realpathSync(directory)) !== fs.realpathSync(context.directory)) throw inputError("The production response archive is unsafe.", 409);
  const file = path.join(directory, `${step.intent_id}-${index}.json`), request_sha256 = stableEvidenceHash(identity);
  let previous: any = null;
  if (fs.existsSync(file)) {
    const info = fs.lstatSync(file); if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw inputError("The saved AI response is unreadable.", 409);
    try { previous = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw inputError("The saved AI response is unreadable.", 409); }
    if (previous.version !== 1 || previous.request_sha256 !== request_sha256) throw inputError("The editorial request changed after its response was saved. Start a fresh production run.", 409);
    if (previous.state === "ready") return previous.result;
    if (previous.state !== "started" || Number(previous.retry_epoch || 0) >= Number(step.retry_epoch || 0)) throw inputError("An AI request was interrupted after its intent was saved. Its result and billing are uncertain; explicitly acknowledge a retry before sending another request.", 409);
  }
  const record: any = { version: 1, request_sha256, state: "started", retry_epoch: Number(step.retry_epoch || 0), created_at: new Date().toISOString() };
  const write = () => {
    const content = JSON.stringify(record); if (Buffer.byteLength(content) > 4 * 1024 * 1024) throw inputError("The model response exceeds the production archive limit.", 413);
    const temp = `${file}.${randomUUID()}.tmp`;
    try { const fd = fs.openSync(temp, "wx"); try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(temp, file); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  };
  write(); const result = await action(); record.state = "ready"; record.result = result; write(); return result;
}
