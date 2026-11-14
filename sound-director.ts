import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
export type SoundPolicy = { voice_policy: "preserve-master" | "measured-gain"; target_lufs: number; music_gain: number;
  music_during_ending: boolean; voice_auditioned: boolean; silent_video_reviewed: boolean };
export type SoundAccent = { id: string; asset_id: string; start_seconds: number; source_start_seconds: number; duration_seconds: number;
  gain_db: number; kind: "musical-tone" | "soft-transition"; enabled: boolean };
const round = (value: number) => Math.round(value * 1000) / 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function visualReviewSignature(project: any, imageSha256: string | null) {
  return createHash("sha256").update(JSON.stringify({ image_sha256: imageSha256, script: project.package?.script ?? null,
    beats: project.package?.visual_beats || [], effects: project.package?.visual_effects || [], captions: project.captions?.words || project.captions?.cues || null })).digest("hex");
}
export function soundPolicy(project: any, value: any = project.presentation?.sound || {}): SoundPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["voice_policy", "target_lufs", "music_gain", "music_during_ending", "voice_auditioned", "silent_video_reviewed"].includes(k))) throw inputError("The sound policy has unsupported fields.");
  const policy = { voice_policy: value.voice_policy ?? (project.voice_manifest ? "preserve-master" : "measured-gain"), target_lufs: value.target_lufs ?? -16,
    music_gain: value.music_gain ?? .12, music_during_ending: value.music_during_ending ?? true,
    voice_auditioned: value.voice_auditioned ?? false, silent_video_reviewed: value.silent_video_reviewed ?? false };
  if (!["preserve-master", "measured-gain"].includes(policy.voice_policy) || typeof policy.target_lufs !== "number" || !Number.isFinite(policy.target_lufs) || policy.target_lufs < -20 || policy.target_lufs > -14
    || typeof policy.music_gain !== "number" || !Number.isFinite(policy.music_gain) || policy.music_gain < 0 || policy.music_gain > .2
    || [policy.music_during_ending, policy.voice_auditioned, policy.silent_video_reviewed].some(v => typeof v !== "boolean")) throw inputError("Choose a supported sound policy, target from −20 to −14 LUFS and quiet music gain from 0 to 0.2.");
  return policy as SoundPolicy;
}
export function validateSoundAccents(value: any, project: any): SoundAccent[] {
  if (!Array.isArray(value) || value.length > 2) throw inputError("Use at most two optional musical accents in a short clip.");
  const ids = new Set<string>();
  const duration = Number(project.audio_duration || project.requested_seconds || 60);
  return value.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(k => !["id", "asset_id", "start_seconds", "source_start_seconds", "duration_seconds", "gain_db", "kind", "enabled"].includes(k))
      || typeof row.id !== "string" || !UUID.test(row.id) || ids.has(row.id) || typeof row.asset_id !== "string" || !UUID.test(row.asset_id)
      || !["musical-tone", "soft-transition"].includes(row.kind) || typeof row.enabled !== "boolean") throw inputError("Choose a saved local musical accent with a distinct ID.");
    ids.add(row.id);
    const normalized = { ...row, source_start_seconds: row.source_start_seconds ?? 0, duration_seconds: row.duration_seconds ?? 1, gain_db: row.gain_db ?? -18 };
    for (const key of ["start_seconds", "source_start_seconds", "duration_seconds", "gain_db"]) if (typeof normalized[key] !== "number" || !Number.isFinite(normalized[key])) throw inputError("Accent timing and gain must be finite numbers.");
    if (normalized.start_seconds < Math.max(0, duration * .65) || normalized.start_seconds >= duration || normalized.source_start_seconds < 0
      || normalized.duration_seconds < .15 || normalized.duration_seconds > 1.5 || normalized.start_seconds + normalized.duration_seconds > duration + .001
      || normalized.gain_db < -30 || normalized.gain_db > -9) throw inputError("Keep an accent quiet, 0.15–1.5 seconds long and in the final payoff portion of the narration.");
    const asset = project.presentation?.assets?.find(a => a.id === row.asset_id && a.role === "accent");
    if (!asset || asset.rights_confirmed !== true || typeof asset.duration_seconds !== "number" || !Number.isFinite(asset.duration_seconds) || asset.duration_seconds <= 0 || asset.duration_seconds > 30
      || normalized.source_start_seconds + normalized.duration_seconds > asset.duration_seconds + .001) throw inputError("An accent needs a saved permitted asset with enough audio for the selected excerpt.");
    return normalized;
  });
}
export function buildSoundMix(input: { project: any; measurement?: any; narrationDuration: number; totalDuration: number; voiceSha256?: string | null; imageSha256?: string | null;
  musicAvailable: boolean; musicInputIndex?: number; accents?: (SoundAccent & { input_index: number })[] }) {
  const policy = soundPolicy(input.project), duration = input.narrationDuration, total = input.totalDuration;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(total) || total < duration) throw inputError("Sound mixing requires the complete voice duration.");
  const loudness = Number(input.measurement?.input_i), peak = Number(input.measurement?.input_tp);
  const measured = Number.isFinite(loudness) && Number.isFinite(peak) && input.measurement?.input_i != null && input.measurement?.input_tp != null;
  const gain = policy.voice_policy === "measured-gain" && measured ? Math.max(-6, Math.min(6, policy.target_lufs - loudness, -1.5 - peak)) : 0;
  const voice = Math.abs(gain) < .001 ? "anull" : `volume=${round(gain)}dB`;
  const filters = [`[1:a]${voice},aresample=48000,apad=whole_dur=${round(total)},atrim=0:${round(total)},asplit=2[voice][duckkey]`];
  const mixed = ["[voice]"];
  if (input.musicAvailable && policy.music_gain > 0) {
    const ending = policy.music_during_ending ? total : duration;
    const fade = Math.min(1, ending / 2), fadeStart = Math.max(0, ending - fade);
    filters.push(`[${input.musicInputIndex ?? 2}:a]volume=${round(policy.music_gain)},atrim=0:${round(ending)},afade=t=in:st=0:d=${round(Math.min(.5, fade))},afade=t=out:st=${round(fadeStart)}:d=${round(fade)},apad=whole_dur=${round(total)},atrim=0:${round(total)}[music];[music][duckkey]sidechaincompress=threshold=0.025:ratio=8:attack=15:release=350[ducked]`);
    mixed.push("[ducked]");
  } else filters.push("[duckkey]anullsink");
  const supplied = input.accents || [];
  const verified = validateSoundAccents(supplied.map(({ input_index, ...rest }) => rest), input.project);
  const accents = verified.map((accent, index) => ({ ...accent, input_index: supplied[index].input_index })).filter(accent => accent.enabled);
  if (accents.length > 2) throw inputError("Too many optional sound accents.");
  for (const [index, accent] of accents.entries()) {
    const id = `accent${index}`, ms = Math.round(accent.start_seconds * 1000), fade = Math.min(.15, accent.duration_seconds / 3);
    if (!Number.isSafeInteger(accent.input_index) || accent.input_index < 2 || accent.input_index > 5) throw inputError("The accent input is invalid.");
    filters.push(`[${accent.input_index}:a]atrim=start=${round(accent.source_start_seconds)}:duration=${round(accent.duration_seconds)},asetpts=PTS-STARTPTS,volume=${round(accent.gain_db)}dB,afade=t=in:st=0:d=0.03,afade=t=out:st=${round(accent.duration_seconds - fade)}:d=${round(fade)},adelay=${ms}:all=1[${id}]`);
    mixed.push(`[${id}]`);
  }
  if (mixed.length === 1) filters.push("[voice]anull[aout]");
  else filters.push(`${mixed.join("")}amix=inputs=${mixed.length}:duration=first:normalize=0,alimiter=limit=0.95:level=false[aout]`);
  return { filters, report: { version: 1, policy, voice: { source: input.project.voice_manifest ? "adopted-MyVoice-master" : "uploaded-master",
    processing: policy.voice_policy === "preserve-master" ? "preserved-level" : measured ? "bounded-static-gain" : "unchanged-unmeasurable",
    measured_input_lufs: measured ? loudness : null, measured_input_true_peak: measured ? peak : null, applied_gain_db: round(gain),
    target_reached_claimed: false, dynamic_loudness_passes: 0, master_file_overwritten: false },
    music_used: input.musicAvailable && policy.music_gain > 0, music_during_ending: policy.music_during_ending,
    accent_count: accents.length, accents: accents.map(a => ({ id: a.id, asset_id: a.asset_id, start_seconds: a.start_seconds, duration_seconds: a.duration_seconds, gain_db: a.gain_db, kind: a.kind })),
    review: { voice_auditioned: policy.voice_auditioned && !!input.voiceSha256 && input.project.presentation?.review?.voice_sha256 === input.voiceSha256,
      silent_video_reviewed: policy.silent_video_reviewed && !!input.imageSha256 && input.project.presentation?.review?.visual_signature === visualReviewSignature(input.project, input.imageSha256) },
    note: "Static gain preserves dynamics. Output codec conversion and a limiter on combined tracks do not certify perceived loudness or sound quality; listen before publication." } };
}
