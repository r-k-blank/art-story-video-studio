import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_MYVOICE_ROOT, DEFAULT_MYVOICE_VOICE_ID, inspectMyVoiceInstallation, isMyVoiceInstallationPath, runMyVoiceInspectionCommand } from '../myvoice-installation.js';

const voiceId = DEFAULT_MYVOICE_VOICE_ID;
const python = process.platform === 'win32' ? '.venv-desktop/Scripts/python.exe' : '.venv-desktop/bin/python';
const ffmpeg = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const hash = (value: Buffer) => createHash('sha256').update(value).digest('hex');
async function fixture(t: any) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myvoice-inventory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file: string, text: string | Buffer = 'synthetic installation file') => {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text); return target;
  };
  for (const file of [python, 'setup_approved_engines.py', 'myvoice/config.py', 'myvoice/performance.py', 'myvoice/neural_engines.py', 'myvoice/server.py']) await write(file);
  const env = { PATH: '', ART_VIDEO_MEDIA_DIR: path.join(root, 'media') };
  await write(`media/${ffmpeg}`);
  const reference = Buffer.from('RIFF synthetic reference bytes preserved by the read-only inventory');
  const referencePath = await write(`data/voices/${voiceId}/reference.wav`, reference);
  const voiceMetadata = { id: voiceId, name: 'Saved narrator', duration: 36.96, api_key: 'sk-proj-never-return-this', unrelated: { private: 'not returned' } };
  await write(`data/voices/${voiceId}/metadata.json`, JSON.stringify(voiceMetadata));
  const initial = await inspectMyVoiceInstallation({ root }, { env });
  // Synthetic one-byte files stand in for checkpoint presence; no model is
  // downloaded/imported or treated as a successful synthesis in these tests.
  for (const file of new Set(initial.engines.flatMap(engine => engine.missing_files))) await write(file);
  return { root, env, write, reference, referencePath, voiceMetadata };
}
const goodReport = () => ({
  ready: true, system_issues: [], checks: ['indextts', 'cosyvoice'].map(engine => ({
    engine, ready: true, issues: [], versions: { python: '3.11.9', torch: '2.6.0', transformers: '4.46.3', cuda_loaded: false },
  })),
});
const reply = (report: any = goodReport(), exitCode = 0) => ({ stdout: JSON.stringify(report), stderr: '', exitCode });

test('fast inventory pins only the requested saved voice and never invokes Python', async t => {
  assert.equal(DEFAULT_MYVOICE_ROOT, 'D:/MyVoice');
  const f = await fixture(t);
  const result = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env, runCommand: async () => { throw new Error('must not execute'); } });
  assert.equal(result.ready, true, JSON.stringify(result.issues));
  assert.equal(result.voice_id, voiceId);
  assert.deepEqual(result.voice, { id: voiceId, name: 'Saved narrator', duration_seconds: 36.96, reference_sha256: hash(f.reference) });
  assert.equal(result.identity?.scope, 'files');
  assert.equal(result.identity?.data_path, path.join(f.root, 'data'));
  assert.equal(result.identity?.ffmpeg_path, path.join(f.root, 'media', ffmpeg));
  assert.deepEqual(result.identity?.expected_capabilities.approved_presets.map(p => p.id), ['index_calm', 'index_tense_subtle', 'index_tense_clear', 'cosy_tense_subtle', 'cosy_angry']);
  assert.ok(result.warnings.some(w => /not been tested/.test(w)));
  assert.equal(JSON.stringify(result).includes('never-return-this'), false);
  assert.equal(JSON.stringify(result).includes('unrelated'), false);
  assert.deepEqual(await fs.readFile(f.referencePath), f.reference);
});

test('shared installation-path validation rejects relative, oversized and unsafe paths', () => {
  assert.equal(isMyVoiceInstallationPath(path.resolve(os.tmpdir())), true);
  for (const value of [undefined, null, {}, 42, '', 'relative/path', 'x'.repeat(1025), `${path.resolve(os.tmpdir())}\0suffix`]) {
    assert.equal(isMyVoiceInstallationPath(value), false);
  }
  if (process.platform === 'win32') {
    assert.equal(isMyVoiceInstallationPath('D:/MyVoice'), true);
    assert.equal(isMyVoiceInstallationPath('D:MyVoice'), false);
    assert.equal(isMyVoiceInstallationPath('\\\\server\\share\\MyVoice'), false);
  }
});

test('voice UUID input is trimmed and canonicalized before selecting the saved reference', async t => {
  const f = await fixture(t);
  const result = await inspectMyVoiceInstallation({ root: f.root, voiceId: `  ${voiceId.toUpperCase()}  ` }, { env: f.env });
  assert.equal(result.ready, true);
  assert.equal(result.voice_id, voiceId);
  assert.equal(result.voice?.id, voiceId);
  assert.equal(result.voice?.reference_sha256, hash(f.reference));
});

test('MYVOICE_DATA can select an external directory and is passed identically to CPU checks', async t => {
  const f = await fixture(t);
  const custom = await fs.mkdtemp(path.join(os.tmpdir(), 'myvoice-custom-data-'));
  t.after(() => fs.rm(custom, { recursive: true, force: true }));
  const folder = path.join(custom, 'voices', voiceId);
  await fs.mkdir(folder, { recursive: true });
  const customReference = Buffer.from('RIFF independently configured data reference');
  await fs.writeFile(path.join(folder, 'reference.wav'), customReference);
  await fs.writeFile(path.join(folder, 'metadata.json'), JSON.stringify({ ...f.voiceMetadata, name: 'External saved narrator' }));
  for (const setting of [custom, path.relative(f.root, custom)]) {
    const result = await inspectMyVoiceInstallation({ root: f.root, checkEngines: true }, {
      env: { ...f.env, MYVOICE_DATA: setting }, runCommand: async request => {
        assert.equal(request.env.MYVOICE_DATA, custom); return reply();
      },
    });
    assert.equal(result.ready, true, JSON.stringify(result.issues));
    assert.equal(result.identity?.data_path, custom);
    assert.equal(result.voice?.name, 'External saved narrator');
    assert.equal(result.voice?.reference_sha256, hash(customReference));
  }
  assert.deepEqual(await fs.readFile(f.referencePath), f.reference);
  assert.deepEqual(await fs.readFile(path.join(folder, 'reference.wav')), customReference);
  const missing = await inspectMyVoiceInstallation({ root: f.root }, { env: { ...f.env, MYVOICE_DATA: path.join(custom, 'missing') } });
  assert.equal(missing.ready, false); assert.equal(missing.voice, undefined);
  assert.match(missing.issues.join(' '), /data directory is unavailable/);
});

test('relative MYVOICE_DATA resolves against the installation and voice files cannot escape that data root', async t => {
  const f = await fixture(t);
  const setting = 'alternate data';
  await f.write(`${setting}/voices/${voiceId}/metadata.json`, JSON.stringify(f.voiceMetadata));
  await f.write(`${setting}/voices/${voiceId}/reference.wav`, f.reference);
  const env = { ...f.env, MYVOICE_DATA: setting };
  const result = await inspectMyVoiceInstallation({ root: f.root }, { env });
  assert.equal(result.ready, true);
  assert.equal(result.identity?.data_path, path.join(f.root, setting));
  const folder = path.join(f.root, setting, 'voices', voiceId);
  await fs.rename(folder, `${folder}-original`);
  await fs.symlink(path.join(f.root, 'data', 'voices', voiceId), folder, process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = await inspectMyVoiceInstallation({ root: f.root }, { env });
  assert.equal(escaped.ready, false); assert.equal(escaped.voice, undefined);
  assert.match(escaped.issues.join(' '), /outside the configured data directory/);
  let calls = 0;
  const invalid = await inspectMyVoiceInstallation({ root: f.root, checkEngines: true }, {
    env: { ...f.env, MYVOICE_DATA: 'bad\0data' }, runCommand: async () => { calls++; throw new Error('must not execute'); },
  });
  assert.equal(invalid.ready, false); assert.equal(invalid.voice, undefined);
  assert.equal(calls, 0);
  assert.match(invalid.issues.join(' '), /MYVOICE_DATA/);
  // Python Path('') resolves to cwd, so an explicit empty override must not
  // silently select the installation's default data/voices directory.
  const empty = await inspectMyVoiceInstallation({ root: f.root }, { env: { ...f.env, MYVOICE_DATA: '' } });
  assert.equal(empty.identity?.data_path, f.root);
  assert.equal(empty.ready, false); assert.equal(empty.voice, undefined);
});

test('reference changes update the fingerprint without modifying or choosing another voice', async t => {
  const f = await fixture(t);
  const first = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
  const next = Buffer.from('RIFF a different approved reference');
  await fs.writeFile(f.referencePath, next);
  const second = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
  assert.notEqual(second.voice?.reference_sha256, first.voice?.reference_sha256);
  assert.equal(second.voice?.reference_sha256, hash(next));
  assert.deepEqual(await fs.readFile(f.referencePath), next);
  const missing = await inspectMyVoiceInstallation({ root: f.root, voiceId: '00000000-0000-0000-0000-000000000001' }, { env: f.env });
  assert.equal(missing.ready, false); assert.equal(missing.voice, undefined);
  assert.match(missing.issues.join(' '), /requested saved voice/);
});

test('missing checkpoints are reported per engine and FFmpeg supports the packaged media directory', async t => {
  const f = await fixture(t);
  await fs.unlink(path.join(f.root, 'models/indextts25-trial/gpt.pth'));
  const result = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
  assert.equal(result.ready, false);
  assert.equal(result.engines.find(e => e.id === 'cosyvoice')?.ready, true);
  assert.ok(result.engines.find(e => e.id === 'indextts')?.missing_files.includes('models/indextts25-trial/gpt.pth'));
  const noMedia = await inspectMyVoiceInstallation({ root: f.root }, { env: { PATH: '' } });
  assert.match(noMedia.issues.join(' '), /FFmpeg/);
});

test('configuration, metadata size/types and escaped voice paths fail without executing a helper', async t => {
  const f = await fixture(t);
  for (const options of [{ root: 'relative/path' }, { root: f.root, voiceId: '../other' }, { root: path.join(f.root, 'missing') }]) {
    const result = await inspectMyVoiceInstallation(options, { env: f.env });
    assert.equal(result.ready, false); assert.ok(result.issues.length);
  }
  for (const value of ['x'.repeat(64 * 1024 + 1), '{broken', JSON.stringify({ ...f.voiceMetadata, duration: '36.96' }), JSON.stringify({ ...f.voiceMetadata, id: 'different' })]) {
    await f.write(`data/voices/${voiceId}/metadata.json`, value);
    const result = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
    assert.equal(result.ready, false); assert.equal(result.voice, undefined);
  }
  await f.write(`data/voices/${voiceId}/metadata.json`, JSON.stringify(f.voiceMetadata));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'myvoice-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'reference.wav'), f.reference);
  await fs.unlink(f.referencePath);
  // A symlinked reference directory must not make the selected sample escape
  // the configured installation, even when the target happens to be readable.
  const voiceFolder = path.join(f.root, 'data', 'voices', voiceId);
  await fs.rename(voiceFolder, `${voiceFolder}-original`);
  await fs.copyFile(path.join(`${voiceFolder}-original`, 'metadata.json'), path.join(outside, 'metadata.json'));
  await fs.symlink(outside, voiceFolder, process.platform === 'win32' ? 'junction' : 'dir');
  const escaped = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
  assert.equal(escaped.ready, false); assert.equal(escaped.voice, undefined);
});

test('oversized reference files are rejected before hashing and remain intact', async t => {
  const f = await fixture(t);
  const file = await fs.open(f.referencePath, 'r+');
  try { await file.truncate(25 * 1024 * 1024 + 1); } finally { await file.close(); }
  const result = await inspectMyVoiceInstallation({ root: f.root }, { env: f.env });
  assert.equal(result.ready, false); assert.equal(result.voice, undefined);
  assert.match(result.issues.join(' '), /size limit/);
  assert.equal((await fs.stat(f.referencePath)).size, 25 * 1024 * 1024 + 1);
});

test('explicit CPU verification uses the installed interpreter, offline environment and bundled FFmpeg', async t => {
  const f = await fixture(t);
  let calls = 0;
  const result = await inspectMyVoiceInstallation({ root: f.root, checkEngines: true }, { env: f.env, runCommand: async request => {
    calls++;
    assert.equal(request.file, path.join(f.root, python));
    assert.deepEqual(request.args, ['-B', path.join(f.root, 'setup_approved_engines.py'), '--check', '--json']);
    assert.equal(request.cwd, f.root);
    for (const key of ['HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'PYTHONDONTWRITEBYTECODE']) assert.equal(request.env[key], '1');
    assert.equal(request.env.CUDA_VISIBLE_DEVICES, '');
    assert.equal(request.env.MYVOICE_DATA, path.join(f.root, 'data'));
    assert.equal(request.env.PATH?.split(path.delimiter)[0], path.join(f.root, 'media'));
    return reply();
  } });
  assert.equal(calls, 1); assert.equal(result.ready, true);
  assert.equal(result.identity?.scope, 'cpu-imports');
  assert.equal(result.engines[0].versions?.cuda_loaded, false);
});

test('checker failures, unsupported results and oversized output never claim readiness', async t => {
  const f = await fixture(t);
  const failed = goodReport(); failed.ready = false; failed.checks[0].ready = false;
  failed.checks[0].issues = ['Import failure sk-proj-hidden-checker-key'];
  const cases = [reply(failed, 1), { stdout: 'not JSON', stderr: '', exitCode: 0 }, reply({}, 0),
    { stdout: 'x'.repeat(256 * 1024 + 1), stderr: '', exitCode: 0 },
    reply({ ...goodReport(), checks: [{ ...goodReport().checks[0], versions: { ...goodReport().checks[0].versions, cuda_loaded: true } }] }),
    reply(goodReport(), 9)];
  for (const output of cases) {
    const result = await inspectMyVoiceInstallation({ root: f.root, checkEngines: true }, { env: f.env, runCommand: async () => output });
    assert.equal(result.ready, false);
    assert.equal(JSON.stringify(result).includes('hidden-checker-key'), false);
  }
});

test('pre-cancellation, cancellation during a check and a stalled checker are bounded', async t => {
  const f = await fixture(t);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(inspectMyVoiceInstallation({ root: f.root, signal: cancelled.signal }), { name: 'AbortError' });
  const controller = new AbortController();
  await assert.rejects(inspectMyVoiceInstallation({ root: f.root, checkEngines: true, signal: controller.signal }, {
    env: f.env, runCommand: async () => { controller.abort(); return new Promise(() => {}); },
  }), { name: 'AbortError' });
  let sawAbort = false;
  const timed = await inspectMyVoiceInstallation({ root: f.root, checkEngines: true }, {
    env: f.env, checkTimeoutMs: 10, runCommand: async request => {
      request.signal.addEventListener('abort', () => { sawAbort = true; });
      return new Promise(() => {});
    },
  });
  assert.equal(sawAbort, true); assert.equal(timed.ready, false); assert.match(timed.issues.join(' '), /timed out/);
});

test('real child output is bounded and a live child is cancelled without waiting for its natural exit', async () => {
  const request = { file: process.execPath, cwd: os.tmpdir(), env: process.env, maxOutputBytes: 1024, signal: new AbortController().signal };
  const success = await runMyVoiceInspectionCommand({ ...request, args: ['-e', 'process.stdout.write(JSON.stringify({ok:true}));'] });
  assert.equal(JSON.parse(success.stdout).ok, true);
  await assert.rejects(runMyVoiceInspectionCommand({ ...request, args: ['-e', 'process.stdout.write("x".repeat(2048)); setInterval(()=>{},1000);'] }), /output size limit/);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80);
  try {
    await assert.rejects(runMyVoiceInspectionCommand({ ...request, signal: controller.signal, args: ['-e', 'setInterval(()=>{},1000);'] }), { name: 'AbortError' });
  } finally { clearTimeout(timer); }
  await assert.rejects(runMyVoiceInspectionCommand({ ...request, file: path.join(os.tmpdir(), 'missing-myvoice-interpreter.exe'), args: [] }), /could not be started/);
});
