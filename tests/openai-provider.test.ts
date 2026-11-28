import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callOpenAI, checkOpenAI, reasoningFor, reasoningOutputBudget, strictSchema } from '../openai-provider.js';
import { creativePackageSchema, visionSchema, visionLimits, visionAnalysisIssues, safeAIError } from '../ai-output.js';

const base = { apiKey: 'sk-proj-fake-secret', model: 'gpt-6-luna', signal: new AbortController().signal };
const reply = (body: any, status = 200) => new Response(JSON.stringify(body), { status });
const message = (text: string) => ({ type: 'message', content: [{ type: 'output_text', text }] });
const completed = (text = '{"ok":true}') => ({ type: 'response.completed', response: { status: 'completed', model: base.model, output: [message(text)] } });
const eventText = (event: any, newline = '\n') => `event: ${event.type}${newline}data: ${JSON.stringify(event)}${newline}${newline}`;
const sse = (text: string, chunkBytes = 1000) => {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (let index = 0; index < bytes.length; index += chunkBytes) controller.enqueue(bytes.slice(index, index + chunkBytes));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
};

test('strict schemas close every nested object without mutating shared schemas', () => {
  for (const schema of [creativePackageSchema, visionSchema]) {
    const strict = strictSchema(schema);
    const visit = (s: any) => {
      if (!s || typeof s !== 'object') return;
      if (s.type === 'object') { assert.equal(s.additionalProperties, false); assert.deepEqual(s.required, Object.keys(s.properties)); }
      for (const value of Object.values(s)) visit(value);
    };
    visit(strict);
    assert.equal((schema as any).additionalProperties, undefined);
  }
});

const visionRegion = () => ({
  label: 'A woman holding a paintbrush', x: 0.1, y: 0.2, width: 0.4, height: 0.6,
  anchor_x: 0.3, anchor_y: 0.5, kind: 'object', keywords: ['woman', 'paintbrush'],
  reason: 'The hand and paintbrush establish the visible action.',
});
const visionAnalysis = () => ({
  visible_subjects: ['A woman holding a paintbrush'],
  composition: 'A seated woman holds a paintbrush beside a wooden easel.',
  palette_and_light: 'Soft light falls across a blue dress.',
  style_observations: ['Clearly visible brushwork'], details_to_verify: [],
  focal_regions: [visionRegion()], action_regions: [],
});

test('vision analysis accepts simple compositions and the maximum useful region counts', () => {
  assert.deepEqual(visionAnalysisIssues(visionAnalysis()), []);
  const value = {
    ...visionAnalysis(),
    visible_subjects: Array(visionLimits.subjects).fill('Visible subject'),
    style_observations: Array(visionLimits.observations).fill('Visible brushwork'),
    details_to_verify: Array(visionLimits.details).fill('Artist attribution'),
    focal_regions: Array.from({ length: visionLimits.focalRegions }, visionRegion),
    action_regions: Array.from({ length: visionLimits.actionRegions }, () => ({
      ...visionRegion(), kind: 'action', action_point_x: 0.3, action_point_y: 0.5,
      required_elements: Array(visionLimits.requiredElements).fill('Visible hand'),
      keywords: Array(visionLimits.keywords).fill('painting'),
    })),
  };
  assert.deepEqual(visionAnalysisIssues(value), []);
});

test('vision analysis rejects excess subjects, observations, regions and nested lists', () => {
  for (const [name, limit] of [
    ['visible_subjects', visionLimits.subjects], ['style_observations', visionLimits.observations],
    ['details_to_verify', visionLimits.details], ['focal_regions', visionLimits.focalRegions],
    ['action_regions', visionLimits.actionRegions],
  ] as const) {
    const value = { ...visionAnalysis(), [name]: Array(limit + 1).fill(name.endsWith('regions') ? visionRegion() : 'Detail') };
    assert.ok(visionAnalysisIssues(value).some(issue => issue.includes(name)), name);
  }
  for (const [name, limit] of [['keywords', visionLimits.keywords], ['required_elements', visionLimits.requiredElements]] as const) {
    const value = { ...visionAnalysis(), focal_regions: [{ ...visionRegion(), [name]: Array(limit + 1).fill('Detail') }] };
    assert.ok(visionAnalysisIssues(value).some(issue => issue.includes(name)), name);
  }
});

test('vision analysis rejects oversized prose without truncating returned observations', () => {
  for (const name of ['composition', 'palette_and_light'] as const) {
    const value = { ...visionAnalysis(), [name]: 'x'.repeat(visionLimits.summaryCharacters + 1) };
    assert.ok(visionAnalysisIssues(value).some(issue => issue.includes(name)), name);
    assert.equal(value[name].length, visionLimits.summaryCharacters + 1);
  }
  for (const [name, limit] of [['label', visionLimits.labelCharacters], ['reason', visionLimits.reasonCharacters]] as const) {
    const value = { ...visionAnalysis(), focal_regions: [{ ...visionRegion(), [name]: 'x'.repeat(limit + 1) }] };
    assert.ok(visionAnalysisIssues(value).some(issue => issue.includes(name)), name);
  }
  const value = { ...visionAnalysis(), visible_subjects: ['x'.repeat(visionLimits.itemCharacters + 1)] };
  assert.ok(visionAnalysisIssues(value).some(issue => issue.includes('visible_subjects[0]')));
});

test('vision analysis rejects malformed types, empty results and invalid normalized boxes', () => {
  for (const value of [null, [], 'not an object', {},
    { ...visionAnalysis(), visible_subjects: 'A woman' },
    { ...visionAnalysis(), visible_subjects: [42] },
    { ...visionAnalysis(), visible_subjects: [] },
    { ...visionAnalysis(), composition: 'Too short' },
    { ...visionAnalysis(), palette_and_light: 42 },
    { ...visionAnalysis(), focal_regions: 'A woman' },
    { ...visionAnalysis(), focal_regions: [] },
    { ...visionAnalysis(), focal_regions: [null] },
  ]) assert.ok(visionAnalysisIssues(value).length, JSON.stringify(value));
  for (const box of [
    { x: '0.1' }, { x: -0.1 }, { y: Number.NaN }, { width: Number.POSITIVE_INFINITY },
    { width: 0 }, { height: 0.01 }, { x: 0.8, width: 0.4 }, { y: 0.9, height: 0.6 },
  ]) {
    const value = { ...visionAnalysis(), focal_regions: [{ ...visionRegion(), ...box }] };
    assert.ok(visionAnalysisIssues(value).some(issue => issue.includes('bounding box')), JSON.stringify(box));
  }
});

test('Responses request includes image, bounded output, private storage and strict schema; ignores reasoning', async () => {
  const result = await callOpenAI({ ...base, prompt: 'Describe this painting', imageBase64: 'YWJj', mimeType: 'image/png', schema: creativePackageSchema, outputTokens: 3000, reasoningEffort: 'low',
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, base.model); assert.equal(body.store, false); assert.equal(body.stream, true); assert.equal(body.max_output_tokens, 3000);
      assert.equal(body.reasoning.effort, 'low');
      assert.equal(body.input[0].content[1].image_url, 'data:image/png;base64,YWJj');
      assert.equal(body.text.format.strict, true);
      return reply({ status: 'completed', output: [{ type: 'reasoning', summary: [] }, message(''), message('{"script":"test"}')] });
    } });
  assert.deepEqual(JSON.parse(result.text), { script: 'test' });
});

test('auth, model access and billing failures do not retry or expose keys', async () => {
  for (const [status, code, pattern] of [[401, '', /key/i], [403, '', /permissions/i], [404, '', /model/i], [429, 'insufficient_quota', /credit/i]] as const) {
    let calls = 0;
    await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async () => { calls++; return reply({ error: { code, message: base.apiKey } }, status); } }), pattern);
    assert.equal(calls, 1);
  }
  assert.equal(safeAIError(`token sk-proj-sensitive-test`), 'token [redacted]');
});

test('one transient retry succeeds, cancellation prevents retry', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => ++calls === 1 ? reply({ error: {} }, 503) : reply({ status: 'completed', output: [message('{"ok":true}')] });
  assert.equal(JSON.parse((await callOpenAI({ ...base, prompt: 'test', fetcher })).text).ok, true);
  assert.equal(calls, 2);
  const controller = new AbortController(); calls = 0;
  const promise = callOpenAI({ ...base, signal: controller.signal, prompt: 'test', fetcher: async () => { calls++; controller.abort(); return reply({}, 503); } });
  await assert.rejects(promise); assert.equal(calls, 1);
});

test('refusals, incomplete and empty output are actionable failures', async () => {
  for (const [body, pattern] of [
    [{ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, /incomplete/],
    [{ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal' }] }] }, /declined/],
    [{ status: 'completed', output: [] }, /no final text/],
  ] as const) await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async () => reply(body) }), pattern);
});

test('connection check uses model metadata and makes no generation request', async () => {
  const result = await checkOpenAI({ ...base, fetcher: async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/models/gpt-6-luna'); assert.equal(init?.method, 'GET'); return reply({ id: base.model });
  } });
  assert.equal(result.ok, true);
});

test('streamed UTF-8 and CRLF events survive arbitrary byte boundaries and report progress', async () => {
  const text = '{"script":"Coroniță 🎨"}';
  const progress: any[] = [];
  const frames = ': keep-alive\r\n\r\n'
    + eventText({ type: 'response.created', response: { status: 'in_progress' } }, '\r\n')
    + eventText({ type: 'response.in_progress' }, '\r\n')
    + eventText({ type: 'response.output_text.delta', delta: text.slice(0, 12) }, '\r\n')
    + eventText({ type: 'response.output_text.delta', delta: text.slice(12) }, '\r\n')
    + eventText(completed(text), '\r\n') + 'data: [DONE]\r\n\r\n';
  const result = await callOpenAI({ ...base, prompt: 'test', onProgress: item => progress.push(item), fetcher: async () => sse(frames, 1) });
  assert.equal(result.text, text);
  assert.deepEqual(progress.map(item => item.phase), ['connecting', 'thinking', 'thinking', 'writing', 'writing', 'complete']);
  assert.equal(progress.at(-1).characters, text.length);
  assert.ok(progress[4].characters > progress[3].characters);
});

test('stream shows writing while a structured response is still generating', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let writing: () => void;
  const sawWriting = new Promise<void>(resolve => writing = resolve);
  const encoder = new TextEncoder();
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }), { headers: { 'content-type': 'text/event-stream' } });
  let finished = false;
  const pending = callOpenAI({ ...base, prompt: 'test', onProgress: progress => {
    if (progress.phase === 'writing') writing();
  }, fetcher: async () => response }).then(value => { finished = true; return value; });
  controller!.enqueue(encoder.encode(eventText({ type: 'response.created' }) + eventText({ type: 'response.output_text.delta', delta: '{"ok":' })));
  await sawWriting;
  assert.equal(finished, false);
  controller!.enqueue(encoder.encode(eventText({ type: 'response.output_text.delta', delta: 'true}' }) + eventText(completed())));
  controller!.close();
  assert.equal(JSON.parse((await pending).text).ok, true);
});

test('valid-looking partial JSON, DONE and unterminated completion are never published or retried', async () => {
  for (const end of ['', 'data: [DONE]\n\n', eventText(completed()).trimEnd()]) {
    let calls = 0;
    const progress: any[] = [];
    await assert.rejects(callOpenAI({ ...base, prompt: 'test', onProgress: item => progress.push(item), fetcher: async () => {
      calls++;
      return sse(eventText({ type: 'response.output_text.delta', delta: '{"ok":true}' }) + end, 3);
    } }), /ended before generation completed.*not retried/i);
    assert.equal(calls, 1);
    assert.equal(progress.some(item => item.phase === 'complete'), false);
  }
});

test('terminal response must contain final text; accumulated deltas are insufficient', async () => {
  await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async () => sse(
    eventText({ type: 'response.output_text.delta', delta: '{"ok":true}' })
    + eventText({ type: 'response.completed', response: { status: 'completed', output: [] } })
  ) }), /no final text/);
});

test('failed, incomplete, refusal and error stream events are actionable and redact secrets', async () => {
  for (const [event, pattern] of [
    [{ type: 'response.failed', response: { error: { message: `bad ${base.apiKey}` } } }, /generation failed.*\[redacted\]/],
    [{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }, /incomplete.*max_output_tokens/],
    [{ type: 'response.refusal.delta', delta: 'Cannot comply' }, /declined/],
    [{ type: 'error', message: `bad ${base.apiKey}` }, /stream failed.*\[redacted\].*not retried/],
  ] as const) {
    let calls = 0; const budgets: number[] = [];
    await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async (_url, init) => { calls++; budgets.push(JSON.parse(String(init?.body)).max_output_tokens); return sse(eventText(event)); } }), (error: any) => {
      assert.match(error.message, pattern); assert.ok(!error.message.includes(base.apiKey)); return true;
    });
    const outputLimited = 'type' in event && event.type === 'response.incomplete';
    assert.equal(calls, outputLimited ? 2 : 1);
    if (outputLimited) assert.deepEqual(budgets, [4096, 8192]);
  }
});

test('cancel interrupts a stalled stream body even when fetch ignores its signal', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const promise = callOpenAI({ ...base, signal: controller.signal, prompt: 'test', fetcher: async () => new Response(new ReadableStream<Uint8Array>({
    start(stream) { stream.enqueue(new TextEncoder().encode(eventText({ type: 'response.created' }))); },
    cancel() { cancelled = true; },
  }), { headers: { 'content-type': 'text/event-stream' } }), onProgress: progress => {
    if (progress.phase === 'thinking') setTimeout(() => controller.abort(), 5);
  } });
  await assert.rejects(promise, (error: any) => error.name === 'AbortError' && /cancelled/.test(error.message));
  assert.equal(cancelled, true);
});

test('timeout interrupts a stalled JSON body and retains an actionable timeout reason', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const promise = callOpenAI({ ...base, signal: controller.signal, prompt: 'test', fetcher: async () => {
    setTimeout(() => controller.abort(new DOMException('deadline reached', 'TimeoutError')), 5);
    return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } });
  } });
  await assert.rejects(promise, (error: any) => error.name === 'TimeoutError' && /timed out before it completed/.test(error.message));
  assert.equal(cancelled, true);
});

test('transport failure after streamed output is not retried', async () => {
  let calls = 0;
  let writing = false;
  await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async () => {
    calls++;
    let sentDelta = false;
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (!sentDelta) {
        sentDelta = true;
        controller.enqueue(new TextEncoder().encode(eventText({ type: 'response.output_text.delta', delta: '{"ok":' })));
      } else controller.error(new Error(`socket failed ${base.apiKey}`));
    } }), { headers: { 'content-type': 'text/event-stream' } });
  }, onProgress: progress => { if (progress.phase === 'writing') writing = true; } }), (error: any) => {
    assert.match(error.message, /connection was interrupted.*\[redacted\].*not retried/);
    assert.ok(!error.message.includes(base.apiKey)); return true;
  });
  assert.equal(writing, true);
  assert.equal(calls, 1);
});

test('SSE and JSON response bodies are bounded and their readers close on overflow', async () => {
  for (const contentType of ['text/event-stream', 'application/json']) {
    let cancelled = false;
    await assert.rejects(callOpenAI({ ...base, prompt: 'test', fetcher: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32 * 1024 * 1024 + 1)); },
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': contentType } }) }), /exceeded the supported size/);
    assert.equal(cancelled, true);
  }
});

test('reasoning effort reaches every GPT-5/GPT-6 tier and never older chat models', async () => {
  for (const model of ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-5.4-mini', 'gpt-5', 'o3']) assert.deepEqual(reasoningFor(model, 'medium'), { effort: 'medium' }, model);
  for (const model of ['gpt-4o', 'gpt-4.1-mini', 'gpt-60x']) assert.equal(reasoningFor(model, 'medium'), undefined, model);
  assert.equal(reasoningFor('gpt-6.2-sol'), undefined, 'no effort, no reasoning field');
  let sent: any;
  await callOpenAI({ ...base, model: 'gpt-6.2-sol', prompt: 'test', reasoningEffort: 'high', fetcher: async (_url, init) => { sent = JSON.parse(String(init?.body)); return reply({ status: 'completed', output: [message('{"ok":true}')] }); } });
  assert.deepEqual(sent.reasoning, { effort: 'high' });
  await callOpenAI({ ...base, model: 'gpt-4o', prompt: 'test', reasoningEffort: 'high', fetcher: async (_url, init) => { sent = JSON.parse(String(init?.body)); return reply({ status: 'completed', output: [message('{"ok":true}')] }); } });
  assert.equal(sent.reasoning, undefined);
});

test('more reasoning gets a larger output allowance, within the limit', () => {
  assert.equal(reasoningOutputBudget(7000, 'low'), 7000);
  assert.equal(reasoningOutputBudget(7000, 'medium'), 14000);
  assert.equal(reasoningOutputBudget(7000, 'high'), 21000);
  assert.equal(reasoningOutputBudget(40000, 'high'), 64000);
  assert.equal(reasoningOutputBudget(0, undefined), 4096);
});
