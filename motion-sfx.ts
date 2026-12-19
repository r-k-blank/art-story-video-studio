/** Camera-motion sound effects, synthesized locally from the approved edit.
 *
 * The sounds are abstract transition textures (whoosh, swish, riser, soft
 * impact, air shimmer): never brush, studio or other Foley that would imply the
 * painting was filmed being made. They are generated deterministically from
 * the camera plan, so no third-party audio, licence or download is involved and
 * the same plan always produces the same bytes.
 *
 * A "Spot it" search window (`challenge: "search"`) also gets a soft clock
 * tick on every whole second from 1 s until just before the answer, and the
 * answer lands on a low impact. The ticks are a separate layer: they neither use
 * the accent budget nor push other accents away.
 */
import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";

export const MOTION_SFX_MODES = ["off", "subtle", "expressive"] as const;
export type MotionSfxMode = typeof MOTION_SFX_MODES[number];
export type MotionSfxKind = "impact" | "whoosh" | "swish" | "riser" | "shimmer" | "tick";
export type MotionSfxEvent = {
  kind: MotionSfxKind; start_seconds: number; duration_seconds: number; peak_seconds: number;
  gain_db: number; pan_from: number; pan_to: number; beat_index: number | null; reason: string;
};
type Beat = { start_seconds?: unknown; end_seconds?: unknown; x?: unknown; y?: unknown; zoom?: unknown;
  edit_instruction?: unknown; transition?: unknown; framing?: unknown; challenge?: unknown };
type Passage = { role: string; start: number; end: number };

export const MOTION_SFX_VERSION = 1;
export const SAMPLE_RATE = 48000;
/** Peak level of the loudest event, and how dense the accents may be. */
export const MOTION_SFX_LEVELS = {
  subtle: { peak_db: -27, per_minute: 7, min_gap_seconds: 4.5 },
  expressive: { peak_db: -21, per_minute: 11, min_gap_seconds: 2.8 },
} as const;
const KIND_OFFSET_DB: Record<MotionSfxKind, number> = { impact: -1, whoosh: 0, swish: -3, riser: 0, shimmer: -4, tick: -5 };
/** Search-window ticks: none before 1 s (the opening stays clear, like the
 * visual timer), none in the last 0.3 s before the answer. */
export const SEARCH_TICKS = { first_seconds: 1, clear_before_answer_seconds: .3, duration_seconds: .07 } as const;
const round = (value: number) => Math.round(value * 1000) / 1000;
const finite = (value: unknown, fallback: number) => { const number = Number(value); return Number.isFinite(number) ? number : fallback; };

export function motionSfxMode(value: unknown): MotionSfxMode {
  if (value === undefined || value === null) return "off";
  if (!MOTION_SFX_MODES.includes(value as MotionSfxMode)) throw inputError("Choose no camera sound effects, subtle effects or expressive effects.");
  return value as MotionSfxMode;
}

const isCut = (beat: Beat) => beat.transition === "hard_cut" || /cut/.test(String(beat.edit_instruction || "").toLowerCase());
const travel = (from: Beat, to: Beat) => Math.abs(finite(to.x, .5) - finite(from.x, .5)) + Math.abs(finite(to.y, .5) - finite(from.y, .5));
const zoomRatio = (from: Beat, to: Beat) => {
  const a = Math.max(.2, finite(from.zoom, 1)), b = Math.max(.2, finite(to.zoom, 1));
  return Math.max(a, b) / Math.min(a, b);
};

/** Candidate accents with an editorial reason; lower priority numbers win the budget. */
function candidates(beats: Beat[], duration: number, passages: Passage[], loopEnding: boolean) {
  const result: (MotionSfxEvent & { priority: number })[] = [];
  const add = (priority: number, event: MotionSfxEvent) => {
    const start = Math.max(0, event.start_seconds), end = start + event.duration_seconds;
    if (event.duration_seconds <= 0 || end > duration + (loopEnding ? 3 : 0) + 1e-6) return;
    result.push({ ...event, start_seconds: round(start), peak_seconds: round(Math.max(start, Math.min(end, event.peak_seconds))), priority });
  };
  // The first frame is already the hook: a soft low impact makes the opening
  // start with sound without covering the first spoken word.
  if (beats.length) add(3, { kind: "impact", start_seconds: 0, duration_seconds: .55, peak_seconds: .02, gain_db: 0, pan_from: 0, pan_to: 0, beat_index: 0, reason: "Opening frame" });
  const turn = passages.find(passage => passage.role === "turn");
  if (turn && turn.start > 1.2) add(1, { kind: "riser", start_seconds: turn.start - .9, duration_seconds: .9, peak_seconds: turn.start, gain_db: 0, pan_from: 0, pan_to: 0, beat_index: null, reason: "Rises into the story's turn" });
  beats.forEach((beat, index) => {
    const start = finite(beat.start_seconds, 0), end = finite(beat.end_seconds, start), previous = beats[index - 1];
    if (previous?.challenge === "search")
      add(1, { kind: "impact", start_seconds: start, duration_seconds: .55, peak_seconds: start + .02, gain_db: 0, pan_from: 0, pan_to: 0, beat_index: index, reason: "Lands on the answer" });
    if (!index || end <= start) return;
    if (beat.framing === "whole") {
      add(2, { kind: "shimmer", start_seconds: start, duration_seconds: Math.min(1.2, end - start), peak_seconds: start + .45, gain_db: 0, pan_from: 0, pan_to: 0, beat_index: index, reason: "Reveals the whole painting" });
      return;
    }
    if (isCut(beat)) {
      const side = finite(beat.x, .5) >= finite(previous?.x, .5) ? 1 : -1;
      add(2, { kind: "whoosh", start_seconds: start - .24, duration_seconds: .4, peak_seconds: start, gain_db: 0, pan_from: -.25 * side, pan_to: .25 * side, beat_index: index, reason: "Marks an editorial cut" });
      return;
    }
    const mode = String(beat.edit_instruction || "").toLowerCase();
    const moving = /guided_pan|action_track|continuous_reframe|pan/.test(mode);
    if (previous && moving && (travel(previous, beat) >= .16 || zoomRatio(previous, beat) >= 1.35)) {
      const dx = finite(beat.x, .5) - finite(previous.x, .5), pan = Math.max(-.6, Math.min(.6, dx * 2));
      add(4, { kind: "swish", start_seconds: start, duration_seconds: Math.min(.6, end - start), peak_seconds: start + .28, gain_db: 0, pan_from: -pan, pan_to: pan, beat_index: index, reason: "Follows a long camera travel" });
    }
  });
  if (loopEnding) add(3, { kind: "swish", start_seconds: duration + .05, duration_seconds: .6, peak_seconds: duration + .35, gain_db: 0, pan_from: .2, pan_to: -.2, beat_index: null, reason: "Carries the return to the opening frame" });
  return result;
}

/** Sparse, budgeted accents. Zero events is a valid plan. */
export function planMotionSfx(input: { beats: Beat[]; duration: number; mode: MotionSfxMode; passages?: Passage[]; loopEnding?: boolean }): MotionSfxEvent[] {
  if (input.mode === "off" || !Array.isArray(input.beats) || !Number.isFinite(input.duration) || input.duration <= 0) return [];
  const level = MOTION_SFX_LEVELS[input.mode];
  const budget = Math.max(1, Math.round(input.duration / 60 * level.per_minute));
  const accepted: (MotionSfxEvent & { priority: number })[] = [];
  const ordered = candidates(input.beats, input.duration, input.passages || [], Boolean(input.loopEnding))
    .sort((a, b) => a.priority - b.priority || a.peak_seconds - b.peak_seconds);
  for (const event of ordered) {
    if (accepted.length >= budget) break;
    if (accepted.some(other => Math.abs(other.peak_seconds - event.peak_seconds) < level.min_gap_seconds)) continue;
    accepted.push(event);
  }
  return [...accepted, ...searchTicks(input.beats)].sort((a, b) => a.start_seconds - b.start_seconds)
    .map(({ priority, ...event }) => ({ ...event, gain_db: round(level.peak_db + KIND_OFFSET_DB[event.kind]) }));
}

/** One tick per whole second of each search window, alternating tick and tock. */
function searchTicks(beats: Beat[]) {
  const ticks: (MotionSfxEvent & { priority: number })[] = [];
  beats.forEach((beat, index) => {
    if (beat.challenge !== "search") return;
    const start = finite(beat.start_seconds, 0), end = finite(beat.end_seconds, start);
    let count = 0;
    for (let t = Math.max(SEARCH_TICKS.first_seconds, Math.ceil(start - 1e-9)); t <= end - SEARCH_TICKS.clear_before_answer_seconds + 1e-9; t++) {
      const side = count++ % 2 ? -.12 : .12;
      ticks.push({ kind: "tick", start_seconds: round(t), duration_seconds: SEARCH_TICKS.duration_seconds, peak_seconds: round(t), gain_db: 0,
        pan_from: side, pan_to: side, beat_index: index, reason: "Counts the viewer's search", priority: 0 });
    }
  });
  return ticks;
}

/** Deterministic noise, so the same plan always produces the same audio. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}
/** Chamberlin state-variable band-pass with a time-varying centre frequency. */
function bandPass(source: Float32Array, centre: (t: number) => number, q: number, rate: number) {
  const out = new Float32Array(source.length);
  let low = 0, band = 0;
  for (let i = 0; i < source.length; i++) {
    const f = 2 * Math.sin(Math.PI * Math.min(rate / 6.5, Math.max(40, centre(i / rate))) / rate);
    low += f * band;
    const high = source[i] - low - band / q;
    band += f * high;
    out[i] = band;
  }
  return out;
}
function noise(length: number, seed: number) {
  const next = random(seed), out = new Float32Array(length);
  for (let i = 0; i < length; i++) out[i] = next();
  return out;
}
const smooth = (t: number) => { const x = Math.max(0, Math.min(1, t)); return x * x * (3 - 2 * x); };
/** Peak at `peak` (0..1), quadratic swell before it, exponential release after. */
const swell = (t: number, peak: number, release: number) => t < peak ? (t / Math.max(1e-6, peak)) ** 2 : Math.exp(-(t - peak) / Math.max(1e-6, release));

function synthesizeEvent(event: MotionSfxEvent, seed: number, rate = SAMPLE_RATE): Float32Array {
  const length = Math.max(1, Math.round(event.duration_seconds * rate)), d = event.duration_seconds;
  const peak = Math.max(0, Math.min(1, (event.peak_seconds - event.start_seconds) / d));
  const out = new Float32Array(length);
  if (event.kind === "tick") {
    // A short wooden-clock tick (higher) or tock (lower): a timing cue, not an object in the painting.
    const frequency = event.pan_from >= 0 ? 2200 : 1750, click = bandPass(noise(length, seed), () => 3200, .9, rate);
    for (let i = 0; i < length; i++) {
      const t = i / rate;
      out[i] = Math.sin(2 * Math.PI * frequency * t) * Math.exp(-t / .012) + click[i] * .6 * Math.exp(-t / .004);
    }
  } else if (event.kind === "impact") {
    const click = bandPass(noise(length, seed), () => 900, .7, rate);
    let phase = 0;
    for (let i = 0; i < length; i++) {
      const t = i / rate, frequency = 48 + 42 * Math.exp(-t / .06);
      phase += 2 * Math.PI * frequency / rate;
      out[i] = Math.sin(phase) * Math.exp(-t / .13) + click[i] * .5 * Math.exp(-t / .012);
    }
  } else if (event.kind === "riser") {
    const filtered = bandPass(noise(length, seed), t => 260 * (3800 / 260) ** smooth(t / d), 1.6, rate);
    for (let i = 0; i < length; i++) { const t = i / length; out[i] = filtered[i] * t ** 1.6; }
  } else if (event.kind === "shimmer") {
    const air = noise(length, seed);
    let previous = 0, previousOut = 0;
    for (let i = 0; i < length; i++) {
      // One-pole high-pass near 3 kHz leaves only "air", never a recognisable object.
      const value = .7 * (previousOut + air[i] - previous); previous = air[i]; previousOut = value;
      const t = i / length, envelope = Math.sin(Math.PI * Math.min(1, t)) ** 2;
      const tone = .18 * (Math.sin(2 * Math.PI * 1318.5 * i / rate) + .6 * Math.sin(2 * Math.PI * 1975.5 * i / rate)) * (1 + .3 * Math.sin(2 * Math.PI * 5 * i / rate));
      out[i] = (value + tone) * envelope;
    }
  } else {
    const sharp = event.kind === "swish";
    const release = sharp ? .22 : .28, low = sharp ? 700 : 320, high = sharp ? 4200 : 2800;
    const envelope = (t: number) => swell(t, peak, release);
    const filtered = bandPass(noise(length, seed), time => low + (high - low) * envelope(time / d), sharp ? 1.4 : 1.1, rate);
    for (let i = 0; i < length; i++) out[i] = filtered[i] * envelope(i / length);
  }
  let max = 0;
  for (const value of out) max = Math.max(max, Math.abs(value));
  const gain = max > 0 ? 10 ** (event.gain_db / 20) / max : 0, edge = Math.min(length / 2, Math.round(.005 * rate));
  for (let i = 0; i < length; i++) {
    const fade = Math.min(1, i / Math.max(1, edge), (length - 1 - i) / Math.max(1, edge));
    out[i] *= gain * fade;
  }
  return out;
}

/** Stereo track covering the whole export, with every event mixed at its time. */
export function synthesizeMotionSfx(events: MotionSfxEvent[], totalDuration: number, rate = SAMPLE_RATE): [Float32Array, Float32Array] {
  if (!Number.isFinite(totalDuration) || totalDuration <= 0 || totalDuration > 3600) throw inputError("Camera sound effects need the complete export duration.");
  const length = Math.round(totalDuration * rate), left = new Float32Array(length), right = new Float32Array(length);
  events.forEach((event, index) => {
    const mono = synthesizeEvent(event, 0x5f3759df ^ (index * 2654435761) ^ Math.round(event.start_seconds * 1000), rate);
    const offset = Math.round(event.start_seconds * rate);
    for (let i = 0; i < mono.length && offset + i < length; i++) {
      const t = i / Math.max(1, mono.length - 1), pan = event.pan_from + (event.pan_to - event.pan_from) * t;
      const angle = (pan + 1) * Math.PI / 4;
      left[offset + i] += mono[i] * Math.cos(angle) * Math.SQRT2;
      right[offset + i] += mono[i] * Math.sin(angle) * Math.SQRT2;
    }
  });
  return [left, right];
}

export function encodeWav(channels: Float32Array[], rate = SAMPLE_RATE): Buffer {
  const frames = channels[0]?.length || 0, count = channels.length, bytes = frames * count * 2;
  const buffer = Buffer.alloc(44 + bytes);
  buffer.write("RIFF", 0); buffer.writeUInt32LE(36 + bytes, 4); buffer.write("WAVE", 8); buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(count, 22); buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * count * 2, 28); buffer.writeUInt16LE(count * 2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36); buffer.writeUInt32LE(bytes, 40);
  let offset = 44;
  for (let i = 0; i < frames; i++) for (let c = 0; c < count; c++) {
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, channels[c][i])) * 32767), offset); offset += 2;
  }
  return buffer;
}

export function motionSfxTrack(events: MotionSfxEvent[], totalDuration: number) {
  const wav = encodeWav(synthesizeMotionSfx(events, totalDuration));
  return { wav, sha256: createHash("sha256").update(wav).digest("hex") };
}

/** What the mix report records about the generated track. */
export function motionSfxReport(mode: MotionSfxMode, events: MotionSfxEvent[], sha256: string | null) {
  return { version: MOTION_SFX_VERSION, mode, event_count: events.length, sha256,
    provenance: "Synthesized locally by Studio from the camera plan; no third-party audio.",
    events: events.map(({ kind, start_seconds, duration_seconds, gain_db, beat_index, reason }) => ({ kind, start_seconds, duration_seconds, gain_db, beat_index, reason })) };
}
