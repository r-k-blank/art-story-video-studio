import { safeAIError } from "./ai-output.js";

const API = "https://api.openai.com/v1";
type Options = { apiKey: string; model: string; signal: AbortSignal; fetcher?: typeof fetch };
export type OpenAIProgress = { phase: "connecting" | "thinking" | "writing" | "complete"; characters: number };
type ProgressHandler = (progress: OpenAIProgress) => void;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function abortError(signal: AbortSignal): Error {
  const timedOut = signal.reason?.name === "TimeoutError";
  const error = new Error(timedOut
    ? "OpenAI generation timed out before it completed. The previous draft is preserved; try again or choose a faster model."
    : "OpenAI generation was cancelled. The previous draft is preserved.");
  error.name = timedOut ? "TimeoutError" : "AbortError";
  return error;
}

// Some fetch adapters do not abort response-body reads when fetch's signal fires.
// Race each operation explicitly, then cancel the reader in the caller's finally.
async function withAbort<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(abortError(signal)); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(operation).then((value) => { cleanup(); resolve(value); }, (error) => {
      cleanup(); reject(signal.aborted ? abortError(signal) : error);
    });
    if (signal.aborted) abort();
  });
}

function notify(handler: ProgressHandler | undefined, phase: OpenAIProgress["phase"], characters: number) {
  // Progress reporting must not interrupt a paid generation if a UI listener fails.
  try { handler?.({ phase, characters }); } catch { /* keep reading the response */ }
}

async function readJson(response: Response, signal: AbortSignal): Promise<any> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  try {
    while (true) {
      const { value, done } = await withAbort(signal, () => reader.read());
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("OpenAI response exceeded the supported size. Try a shorter request.");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    try { return JSON.parse(text); } catch { return {}; }
  } finally {
    // Do not await cancel: a stalled stream source may also stall its cancel hook.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// OpenAI strict schemas require closed objects and every property in required.
export function strictSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!schema || typeof schema !== "object") return schema;
  const result = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, strictSchema(value)]));
  if (result.type === "object") {
    result.additionalProperties = false;
    result.required = Object.keys(result.properties || {});
  }
  return result;
}

async function request(options: Options, endpoint: string, init: RequestInit): Promise<Response> {
  if (!options.apiKey) throw new Error("OpenAI API key is not configured. Enter it in AI settings and save.");
  for (let attempt = 0; ; attempt++) {
    const response = await withAbort(options.signal, () => (options.fetcher || fetch)(`${API}${endpoint}`, {
      ...init, signal: options.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.apiKey}` },
    }));
    if (response.ok) return response;
    const body = await readJson(response, options.signal);
    const code = body?.error?.code || "";
    if (response.status === 401) throw new Error("OpenAI rejected the API key. It may be invalid, revoked or expired. Replace it in AI settings.");
    if (response.status === 403) throw new Error("OpenAI denied access. Check project permissions and model access in your API account.");
    if (response.status === 404) throw new Error(`OpenAI model ${options.model} is unavailable to this project. Check the model name and your account access.`);
    if (["insufficient_quota", "billing_hard_limit_reached", "credit_balance_exhausted"].includes(code)) throw new Error("OpenAI API credit or spending limit is exhausted. Check API Billing and project limits; a ChatGPT subscription does not fund the API.");
    if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
      const seconds = Number(response.headers.get("retry-after"));
      // Do not retry earlier than requested or wait indefinitely inside the UI.
      if (seconds > 5) throw new Error("OpenAI is rate limited. Wait a little and try again.");
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(abortError(options.signal)); };
        const timer = setTimeout(() => { options.signal.removeEventListener("abort", abort); resolve(); }, Math.max(500, seconds * 1000 || 500));
        options.signal.addEventListener("abort", abort, { once: true });
        if (options.signal.aborted) abort();
      });
      continue;
    }
    throw new Error(`OpenAI HTTP ${response.status}: ${safeAIError(body?.error?.message || response.statusText, [options.apiKey])}`);
  }
}

export type ReasoningEffort = "low" | "medium" | "high";
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];
/** The reasoning setting a model accepts: the GPT-5/GPT-6 and o-series models
 * take reasoning.effort; older chat models (gpt-4o, gpt-4.1) reject it. */
export function reasoningFor(model: string, effort?: ReasoningEffort) {
  return effort && /^(gpt-5|gpt-6|o[1-9])(?:[.-]|$)/.test(String(model)) ? { effort } : undefined;
}
/** Reasoning tokens count against max_output_tokens, so more effort needs a
 * larger allowance for the same visible answer. */
export function reasoningOutputBudget(tokens: number, effort?: ReasoningEffort) {
  const base = Math.max(1, Math.round(Number(tokens) || 4096));
  return Math.min(64000, effort === "high" ? base * 3 : effort === "medium" ? base * 2 : base);
}

export async function checkOpenAI(options: Options) {
  const response = await request(options, `/models/${encodeURIComponent(options.model)}`, { method: "GET" });
  await readJson(response, options.signal);
  return { ok: true, model: options.model, message: "Key and model access verified. Generation and available credit are checked when you generate." };
}

export async function callOpenAI(options: Options & { prompt: string; imageBase64?: string; mimeType?: string; schema?: any; outputTokens?: number; reasoningEffort?: ReasoningEffort;
  /** Largest allowance for the one retry after a response stopped at its output limit. */
  maxRetryTokens?: number; onProgress?: ProgressHandler }) {
  const initialBudget = Math.max(1, Number(options.outputTokens) || 4096), retryCap = Math.max(16384, Number(options.maxRetryTokens) || 16384);
  try { return await callOpenAIAttempt({ ...options, outputTokens: initialBudget }); }
  catch (error: any) {
    if (error?.incompleteReason !== "max_output_tokens" || initialBudget >= retryCap) throw error;
    const retryBudget = Math.min(retryCap, initialBudget * 2);
    notify(options.onProgress, "thinking", 0);
    return callOpenAIAttempt({ ...options, outputTokens: retryBudget });
  }
}

async function callOpenAIAttempt(options: Options & { prompt: string; imageBase64?: string; mimeType?: string; schema?: any; outputTokens?: number; reasoningEffort?: ReasoningEffort; onProgress?: ProgressHandler }) {
  const content: any[] = [{ type: "input_text", text: `${options.prompt}\nReturn JSON only.` }];
  if (options.imageBase64) content.push({ type: "input_image", image_url: `data:${options.mimeType || "image/jpeg"};base64,${options.imageBase64}`, detail: "high" });
  notify(options.onProgress, "connecting", 0);
  const response = await request(options, "/responses", {
    method: "POST",
    body: JSON.stringify({
      model: options.model, store: false, stream: true,
      ...(reasoningFor(options.model, options.reasoningEffort) ? { reasoning: reasoningFor(options.model, options.reasoningEffort) } : {}),
      input: [{ role: "user", content }],
      max_output_tokens: options.outputTokens || 4096,
      text: { format: options.schema
        ? { type: "json_schema", name: "art_story_result", strict: true, schema: strictSchema(options.schema) }
        : { type: "json_object" } },
    }),
  });
  const body = /text\/event-stream/i.test(response.headers.get("content-type") || "")
    ? await readResponseStream(response, options)
    : await readJson(response, options.signal);
  validateCompletion(body, options.apiKey);
  const parts = (body.output || []).filter((item: any) => item.type === "message").flatMap((item: any) => item.content || []);
  if (parts.some((part: any) => part.type === "refusal")) throw new Error("OpenAI declined this request. Review the image and instructions before trying again.");
  const texts = parts.filter((part: any) => part.type === "output_text" && part.text?.trim()).map((part: any) => part.text);
  // Parse individual messages: reasoning and empty message items are not JSON.
  const candidates = texts.filter((value: string) => { try { return typeof JSON.parse(value) === "object"; } catch { return false; } });
  const text = candidates.length === 1 ? candidates[0] : texts.join("");
  if (!text) throw new Error("OpenAI returned no final text.");
  if (options.signal.aborted) throw abortError(options.signal);
  notify(options.onProgress, "complete", text.length);
  return { text, provider: "openai" as const, model: body.model || options.model };
}

function validateCompletion(body: any, apiKey: string) {
  if (body.status === "incomplete") {
    const reason = String(body.incomplete_details?.reason || "output_limit");
    const error = new Error(`OpenAI response was incomplete (${safeAIError(reason, [apiKey])}). Studio retries max_output_tokens once with a larger bounded allowance. If that attempt is also incomplete, shorten the request or choose a model/provider with a larger output allowance.`) as Error & { incompleteReason?: string };
    error.incompleteReason = reason;
    throw error;
  }
  if (body.status === "failed" || body.error) throw new Error(`OpenAI generation failed: ${safeAIError(body.error?.message || body.error?.code || "provider failure", [apiKey])}. The previous draft is preserved.`);
  if (body.status !== "completed") throw new Error("OpenAI did not complete the response. Try again.");
}

async function readResponseStream(response: Response, options: Options & { onProgress?: ProgressHandler }): Promise<any> {
  if (!response.body) throw new Error("OpenAI returned an empty stream. The previous draft is preserved.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", eventName = "", data: string[] = [], bytes = 0, characters = 0;
  let completed: any;
  const dispatch = () => {
    const payload = data.join("\n");
    const name = eventName;
    data = []; eventName = "";
    if (!payload || payload.trim() === "[DONE]") return;
    let event: any;
    try { event = JSON.parse(payload); } catch {
      throw new Error("OpenAI sent an invalid stream event. The previous draft is preserved; the request was not retried automatically.");
    }
    const type = event.type || name;
    if (type === "response.created" || type === "response.in_progress") notify(options.onProgress, "thinking", characters);
    else if (type === "response.output_text.delta") {
      if (typeof event.delta === "string") {
        characters += event.delta.length;
        notify(options.onProgress, "writing", characters);
      }
    } else if (type === "response.completed") {
      // Only a provider-confirmed terminal response is publishable. Deltas may
      // already look like valid JSON even when generation was interrupted.
      if (!event.response || event.response.status !== "completed") throw new Error("OpenAI sent an invalid completion event. The previous draft is preserved.");
      completed = event.response;
    } else if (type === "response.failed" || type === "response.incomplete") {
      const body = { ...event.response, status: type === "response.failed" ? "failed" : "incomplete" };
      validateCompletion(body, options.apiKey);
    } else if (type === "error") {
      throw new Error(`OpenAI stream failed: ${safeAIError(event.message || event.error?.message || event.code || "provider failure", [options.apiKey])}. The previous draft is preserved; the request was not retried automatically.`);
    } else if (type === "response.refusal.delta" || type === "response.refusal.done") {
      throw new Error("OpenAI declined this request. Review the image and instructions before trying again.");
    }
  };
  const consume = (atEnd: boolean) => {
    while (!completed) {
      const index = pending.search(/[\r\n]/);
      if (index < 0 || (!atEnd && pending[index] === "\r" && index === pending.length - 1)) break;
      const line = pending.slice(0, index);
      const width = pending[index] === "\r" && pending[index + 1] === "\n" ? 2 : 1;
      pending = pending.slice(index + width);
      if (!line) dispatch();
      else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
        else if (field === "event") eventName = value;
      }
    }
  };
  try {
    while (!completed) {
      const { value, done } = await withAbort(options.signal, () => reader.read());
      if (done) {
        pending += decoder.decode();
        consume(true);
        // An event needs its terminating blank line. A truncated final frame is
        // deliberately not accepted, even if its JSON happens to parse.
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("OpenAI response exceeded the supported size. Try a shorter request.");
      pending += decoder.decode(value, { stream: true });
      consume(false);
    }
    if (!completed) throw new Error("OpenAI connection ended before generation completed. The previous draft is preserved; the request was not retried automatically. Try again.");
    return completed;
  } catch (error) {
    if (options.signal.aborted) throw abortError(options.signal);
    // Socket errors are intentionally not retried: the provider may have
    // generated the whole response already, which could duplicate usage.
    if (error instanceof Error && error.message.startsWith("OpenAI")) throw error;
    throw new Error(`OpenAI connection was interrupted before generation completed: ${safeAIError(error, [options.apiKey])}. The previous draft is preserved; the request was not retried automatically.`);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
