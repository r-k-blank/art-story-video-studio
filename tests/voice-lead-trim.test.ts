import assert from "node:assert/strict";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { LEAD_TRIM, leadTrimPoint, leadingQuietEnd, registerVoiceLeadTrimApi } from "../voice-lead-trim.js";
import { execute } from "../studio-runtime.js";

test("leading quiet is read only when the file opens quietly", () => {
  const quiet = "[silencedetect @ 0x1] silence_start: 0\n[silencedetect @ 0x1] silence_end: 0.7012 | silence_duration: 0.7012\n";
  assert.equal(leadingQuietEnd(quiet, 1.2), .7012);
  // Quiet for the whole measured window: the window is the bound.
  assert.equal(leadingQuietEnd("[silencedetect @ 0x1] silence_start: 0\n", 1.2), 1.2);
  // A pause later in the file is not an opening silence.
  assert.equal(leadingQuietEnd("[silencedetect @ 0x1] silence_start: 0.4\n[silencedetect @ 0x1] silence_end: 0.9 | silence_duration: 0.5\n", 1.2), null);
  assert.equal(leadingQuietEnd("", 1.2), null);
});

test("the cut keeps a margin before the first word and needs both signals", () => {
  assert.deepEqual(leadTrimPoint(.72, .7), { trim_seconds: .64, first_word_seconds: .72, quiet_until_seconds: .7 });
  // The aligned word is the bound when the quiet stretch measures longer.
  assert.equal((leadTrimPoint(.5, 1.2) as any).trim_seconds, .44);
  assert.match((leadTrimPoint(.2, .5) as any).reason, /already starts/);
  assert.match((leadTrimPoint(.6, null) as any).reason, /not quiet enough/);
  // A breath at 0.12 s leaves too little to remove safely.
  assert.match((leadTrimPoint(.6, .12) as any).reason, /Less than/);
  assert.ok(LEAD_TRIM.marginSeconds >= .05);
});

async function tone(file: string, silence: number, seconds: number) {
  const inputs = silence > 0
    ? ["-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=24000",
      "-filter_complex", `[0]atrim=0:${silence}[s];[1]atrim=0:${seconds},volume=0.5[t];[s][t]concat=n=2:v=0:a=1[out]`, "-map", "[out]"]
    : ["-f", "lavfi", "-i", `sine=frequency=440:sample_rate=24000:duration=${seconds}`];
  await execute("ffmpeg", ["-y", "-v", "error", ...inputs, "-c:a", "pcm_s16le", file]);
}
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test("a trimmed copy is proposed, auditioned and adopted without touching the original", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lead-trim-")), id = "d".repeat(32);
  await tone(path.join(root, "audio-upload-original.wav"), .7, 1.5);
  await tone(path.join(root, "audio-upload-loud.wav"), 0, 2);
  const originalSha = sha(path.join(root, "audio-upload-original.wav"));
  let project: any = { id, revision: 1, audio_filename: "audio-upload-original.wav", audio_duration: 2.2,
    captions: { words: [{ word: "Look", start: .72, end: 1 }], audio_sha256: originalSha }, package: { visual_beats: [{ start_seconds: 0, end_seconds: 2.2 }] } };
  const app = express(); app.use(express.json());
  registerVoiceLeadTrimApi(app, { loadProject: () => structuredClone(project), saveProject: p => { project = structuredClone({ ...p, revision: p.revision + 1 }); },
    publicProject: p => ({ ...p, public: true }), projectDirectory: () => root });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ detail: error.message }));
  const server = await new Promise<any>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${id}/voice/lead-trim`;
  const post = (url: string, body: any = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    let view = await (await fetch(base)).json();
    assert.equal(view.needed, true); assert.equal(view.first_word_seconds, .72); assert.equal(view.proposal, null);

    let response = await post(base);
    assert.equal(response.status, 200);
    const proposal = (await response.json()).lead_trim.proposal;
    assert.match(proposal.filename, /^voice-trimmed-[a-f0-9-]{36}\.wav$/);
    assert.ok(proposal.trim_seconds > .55 && proposal.trim_seconds <= .66, `trim ${proposal.trim_seconds}`);
    assert.equal(proposal.source.sha256, originalSha);
    assert.ok(Math.abs(proposal.duration_seconds - (2.2 - proposal.trim_seconds)) < .05);
    assert.equal(proposal.sample_rate, 24000); assert.equal(proposal.channels, 1); assert.equal(proposal.codec, "pcm_s16le");
    assert.match(proposal.audio_url, new RegExp(`/files/${proposal.filename}\\?v=`));
    // The copy speaks within the margin; nothing of the tone was cut.
    const trimmed = path.join(root, proposal.filename);
    const check = await execute("ffmpeg", ["-hide_banner", "-nostats", "-t", "1", "-i", trimmed, "-af", "silencedetect=noise=-40dB:d=0.02", "-f", "null", "-"]);
    const quietEnd = leadingQuietEnd(check.stderr, 1);
    assert.ok(quietEnd !== null && quietEnd < .12, `quiet until ${quietEnd}`);
    assert.equal(project.audio_filename, "audio-upload-original.wav", "proposing never adopts");
    // Asking again for the same voice returns the same copy.
    assert.equal((await (await post(base)).json()).lead_trim.proposal.filename, proposal.filename);

    assert.equal((await post(`${base}/adopt`, {})).status, 400, "adoption needs an audition");
    response = await post(`${base}/adopt`, { auditioned: true });
    assert.equal(response.status, 200);
    assert.equal(project.audio_filename, proposal.filename);
    assert.equal(project.audio_duration, proposal.duration_seconds);
    assert.equal(project.captions, null, "the trimmed voice is aligned again");
    assert.equal(project.voice_lead_trim, null);
    assert.equal(project.audio_derivation.kind, "lead-trim");
    assert.equal(project.audio_derivation.source.sha256, originalSha);
    assert.equal(project.audio_derivation.auditioned, true);
    assert.equal(sha(path.join(root, "audio-upload-original.wav")), originalSha, "the original voice is unchanged");
    view = await (await fetch(base)).json();
    assert.equal(view.applied.trim_seconds, proposal.trim_seconds); assert.equal(view.needed, false);
    assert.match(view.reason, /Align the current voice/);

    // Captions aligned to another file are not trusted.
    project = { ...project, audio_filename: "audio-upload-original.wav", captions: { words: [{ word: "Look", start: .72, end: 1 }], audio_sha256: "0".repeat(64) } };
    assert.equal((await post(base)).status, 409);
    // A voice that speaks from the first sample is never cut.
    project = { ...project, audio_filename: "audio-upload-loud.wav", captions: { words: [{ word: "Look", start: .5, end: .8 }], audio_sha256: sha(path.join(root, "audio-upload-loud.wav")) } };
    response = await post(base);
    assert.equal(response.status, 409);
    assert.match((await response.json()).detail, /not quiet enough/);

    // A proposal made for one voice cannot be adopted once the voice changed.
    project = { ...project, audio_filename: "audio-upload-original.wav", captions: { words: [{ word: "Look", start: .72, end: 1 }], audio_sha256: originalSha } };
    const second = (await (await post(base)).json()).lead_trim.proposal;
    project = { ...project, audio_filename: "audio-upload-loud.wav" };
    assert.equal((await post(`${base}/adopt`, { auditioned: true })).status, 409);
    assert.ok(fs.existsSync(path.join(root, second.filename)));
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
