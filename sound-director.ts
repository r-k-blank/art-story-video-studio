import { createHash } from "node:crypto";
import { inputError } from "./studio-core.js";
import { motionSfxMode, type MotionSfxMode } from "./motion-sfx.js";
export const LOUDNESS_PRESETS = ["custom", "mobile"] as const;
export type LoudnessPreset = typeof LOUDNESS_PRESETS[number];
/** Shorts/Reels mobile level: a common practice for phone playback, not a
 * published rule of every platform. The export is measured, never certified. */
export const MOBILE_LOUDNESS = { target_lufs: -14, true_peak_db: -1, tolerance_lu: 1 } as const;
const CUSTOM_PEAK_DB = -1.5;
/** Music timing: "beats" lets hard cuts land on the beat, dips the music before
 * the payoff and closes it on a beat for the loop. "off" keeps the old mix. */
export const MUSIC_SYNC_MODES = ["off", "beats"] as const;
export type MusicSyncMode = typeof MUSIC_SYNC_MODES[number];
export const PAYOFF_DIP = { depth_db: -4, lead_seconds: .6, ramp_seconds: .15, release_seconds: .5 } as const;
export type SoundPolicy = { voice_policy: "preserve-master" | "measured-gain"; target_lufs: number; music_gain: number;
  music_during_ending: boolean; voice_auditioned: boolean; silent_video_reviewed: boolean; motion_sfx: MotionSfxMode; loudness_preset: LoudnessPreset;
  music_sync: MusicSyncMode };
/** What the beat analysis contributes to one export's music. */
export type MusicSyncInput = { beats: number[]; payoffStart: number | null; loop: boolean; tempo_bpm?: number | null; confidence?: number | null;
  cutsMoved?: { index: number; from_seconds: number; to_seconds: number }[] };
/** The true-peak ceiling the static voice gain respects. */
export const peakCeiling = (policy: Pick<SoundPolicy, "loudness_preset">) => policy.loudness_preset === "mobile" ? MOBILE_LOUDNESS.true_peak_db : CUSTOM_PEAK_DB;
/** Sample-peak limit of the combined mix: unchanged for the custom level; the
 * mobile preset keeps 0.5 dB under its ceiling for inter-sample peaks and AAC. */
const mixLimit = (policy: SoundPolicy) => policy.loudness_preset === "mobile" ? round(10 ** ((MOBILE_LOUDNESS.true_peak_db - .5) / 20)) : .95;
export type SoundAccent = { id: string; asset_id: string; start_seconds: number; source_start_seconds: number; duration_seconds: number;
  gain_db: number; kind: "musical-tone" | "soft-transition"; enabled: boolean };
const round = (value: number) => Math.round(value * 1000) / 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function visualReviewSignature(project: any, imageSha256: string | null) {
  return createHash("sha256").update(JSON.stringify({ image_sha256: imageSha256, script: project.package?.script ?? null,
    beats: project.package?.visual_beats || [], effects: project.package?.visual_effects || [], captions: project.captions?.words || project.captions?.cues || null })).digest("hex");
}
export function soundPolicy(project: any, value: any = project.presentation?.sound || {}): SoundPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["voice_policy", "target_lufs", "music_gain", "music_during_ending", "voice_auditioned", "silent_video_reviewed", "motion_sfx", "loudness_preset", "music_sync"].includes(k))) throw inputError("The sound policy has unsupported fields.");
  const preset = value.loudness_preset ?? "custom";
  if (!LOUDNESS_PRESETS.includes(preset)) throw inputError("Choose the custom voice level or the Shorts/Reels mobile loudness preset.");
  const musicSync = value.music_sync ?? "off";
  if (!MUSIC_SYNC_MODES.includes(musicSync)) throw inputError("Choose whether the music follows its beat or keeps the plain mix.");
  // The mobile preset fixes the level; a custom level keeps the editor's choices.
  const mobile = preset === "mobile";
  const policy = { voice_policy: mobile ? "measured-gain" : value.voice_policy ?? (project.voice_manifest ? "preserve-master" : "measured-gain"),
    target_lufs: mobile ? MOBILE_LOUDNESS.target_lufs : value.target_lufs ?? -16,
    music_gain: value.music_gain ?? .12, music_during_ending: value.music_during_ending ?? true,
    voice_auditioned: value.voice_auditioned ?? false, silent_video_reviewed: value.silent_video_reviewed ?? false,
    motion_sfx: motionSfxMode(value.motion_sfx), loudness_preset: preset, music_sync: musicSync };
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
  musicAvailable: boolean; musicInputIndex?: number; accents?: (SoundAccent & { input_index: number })[];
  motionSfx?: { input_index: number; report: any } | null; musicSync?: MusicSyncInput | null }) {
  const policy = soundPolicy(input.project), duration = input.narrationDuration, total = input.totalDuration;
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(total) || total < duration) throw inputError("Sound mixing requires the complete voice duration.");
  const loudness = Number(input.measurement?.input_i), peak = Number(input.measurement?.input_tp);
  const measured = Number.isFinite(loudness) && Number.isFinite(peak) && input.measurement?.input_i != null && input.measurement?.input_tp != null;
  const ceiling = peakCeiling(policy);
  const gain = policy.voice_policy === "measured-gain" && measured ? Math.max(-6, Math.min(6, policy.target_lufs - loudness, ceiling - peak)) : 0;
  const voice = Math.abs(gain) < .001 ? "anull" : `volume=${round(gain)}dB`;
  const filters = [`[1:a]${voice},aresample=48000,apad=whole_dur=${round(total)},atrim=0:${round(total)},asplit=2[voice][duckkey]`];
  const mixed = ["[voice]"];
  let musicSyncReport: any = { mode: policy.music_sync, applied: false };
  if (input.musicAvailable && policy.music_gain > 0) {
    const ending = policy.music_during_ending ? total : duration;
    let fade = Math.min(1, ending / 2), fadeStart = Math.max(0, ending - fade), dip = "";
    const sync = policy.music_sync === "beats" && input.musicSync && input.musicSync.beats.length ? input.musicSync : null;
    if (sync) {
      // A short dip before the payoff leaves room for the answer.
      const payoff = sync.payoffStart;
      const dipWindow = Number.isFinite(payoff) && payoff! >= 1 && payoff! < ending - .2 ? { start: round(payoff! - PAYOFF_DIP.lead_seconds), end: round(payoff! + PAYOFF_DIP.release_seconds) } : null;
      if (dipWindow) dip = `,volume='pow(10,${PAYOFF_DIP.depth_db / 20}*min(clip((t-${dipWindow.start})/${PAYOFF_DIP.ramp_seconds},0,1),clip((${dipWindow.end}-t)/${PAYOFF_DIP.release_seconds},0,1)))':eval=frame`;
      // For a loop the music closes on a beat, so the restart does not cut a phrase mid-bar.
      const closing = sync.loop ? sync.beats.filter(time => time >= ending - 2 && time <= ending - .5).sort((a, b) => Math.abs(a - (ending - 1)) - Math.abs(b - (ending - 1)))[0] : undefined;
      if (closing !== undefined) { fadeStart = closing; fade = ending - closing; }
      musicSyncReport = { mode: policy.music_sync, applied: true, tempo_bpm: sync.tempo_bpm ?? null, confidence: sync.confidence ?? null,
        payoff_dip: dipWindow ? { ...dipWindow, depth_db: PAYOFF_DIP.depth_db } : null, fade_start_seconds: round(fadeStart), fade_on_beat: closing !== undefined,
        cuts_moved: sync.cutsMoved || [], note: "Beats measured locally; cuts move by at most 120 ms and never across a spoken word." };
    } else if (policy.music_sync === "beats") musicSyncReport = { mode: policy.music_sync, applied: false, note: "The music has no reliable beat, so the plain mix was used." };
    filters.push(`[${input.musicInputIndex ?? 2}:a]volume=${round(policy.music_gain)}${dip},atrim=0:${round(ending)},afade=t=in:st=0:d=${round(Math.min(.5, fade))},afade=t=out:st=${round(fadeStart)}:d=${round(fade)},apad=whole_dur=${round(total)},atrim=0:${round(total)}[music];[music][duckkey]sidechaincompress=threshold=0.025:ratio=8:attack=15:release=350[ducked]`);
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
  const motion = input.motionSfx && policy.motion_sfx !== "off" && input.motionSfx.report?.event_count > 0 ? input.motionSfx : null;
  if (motion) {
    if (!Number.isSafeInteger(motion.input_index) || motion.input_index < 2 || motion.input_index > 7) throw inputError("The camera sound-effect input is invalid.");
    // The track is already level-scaled and timed for the whole export.
    filters.push(`[${motion.input_index}:a]aresample=48000,apad=whole_dur=${round(total)},atrim=0:${round(total)}[motionsfx]`);
    mixed.push("[motionsfx]");
  }
  if (mixed.length === 1 && policy.loudness_preset !== "mobile") filters.push("[voice]anull[aout]");
  else if (mixed.length > 1) filters.push(`${mixed.join("")}amix=inputs=${mixed.length}:duration=first:normalize=0,alimiter=limit=${mixLimit(policy)}:level=false[aout]`);
  else if (policy.loudness_preset === "mobile") filters.push(`[voice]alimiter=limit=${mixLimit(policy)}:level=false[aout]`);
  return { filters, report: { version: 1, policy, voice: { source: input.project.voice_manifest ? "adopted-MyVoice-master" : "uploaded-master",
    processing: policy.voice_policy === "preserve-master" ? "preserved-level" : measured ? "bounded-static-gain" : "unchanged-unmeasurable",
    measured_input_lufs: measured ? loudness : null, measured_input_true_peak: measured ? peak : null, applied_gain_db: round(gain), true_peak_ceiling_db: ceiling,
    target_reached_claimed: false, dynamic_loudness_passes: 0, master_file_overwritten: false },
    music_used: input.musicAvailable && policy.music_gain > 0, music_during_ending: policy.music_during_ending, music_sync: musicSyncReport,
    accent_count: accents.length, accents: accents.map(a => ({ id: a.id, asset_id: a.asset_id, start_seconds: a.start_seconds, duration_seconds: a.duration_seconds, gain_db: a.gain_db, kind: a.kind })),
    motion_sfx: motion ? motion.report : { mode: policy.motion_sfx, event_count: 0 },
    review: { voice_auditioned: policy.voice_auditioned && !!input.voiceSha256 && input.project.presentation?.review?.voice_sha256 === input.voiceSha256,
      silent_video_reviewed: policy.silent_video_reviewed && !!input.imageSha256 && input.project.presentation?.review?.visual_signature === visualReviewSignature(input.project, input.imageSha256) },
    note: "Static gain preserves dynamics. Output codec conversion and a limiter on combined tracks do not certify perceived loudness or sound quality; listen before publication." } };
}

/** The measured loudness of the exported file, and a warning when the mobile
 * preset's level was not reached. Static gain can stop short of the target
 * (peaks, the ±6 dB bound); Studio reports that instead of compressing. */
export function exportLoudness(policy: SoundPolicy, measurement: any): { report: any; warning: string | null } {
  const integrated = Number(measurement?.input_i), peak = Number(measurement?.input_tp), range = Number(measurement?.input_lra);
  if (measurement?.input_i == null || measurement?.input_tp == null || !Number.isFinite(integrated) || !Number.isFinite(peak))
    return { report: { measured: false, note: "The exported audio could not be measured." }, warning: null };
  const mobile = policy.loudness_preset === "mobile";
  const within = mobile ? Math.abs(integrated - MOBILE_LOUDNESS.target_lufs) <= MOBILE_LOUDNESS.tolerance_lu && peak <= MOBILE_LOUDNESS.true_peak_db + .05 : null;
  const report = { measured: true, integrated_lufs: round(integrated), true_peak_dbtp: round(peak), loudness_range_lu: Number.isFinite(range) ? round(range) : null,
    preset: policy.loudness_preset, within_mobile_target: within,
    note: "Measured on the exported file with the EBU R128 meter in FFmpeg. A measurement, not a platform certification." };
  const warning = mobile && !within ? `The export measures ${integrated.toFixed(1)} LUFS and ${peak.toFixed(1)} dBTP; the mobile preset aims for ${MOBILE_LOUDNESS.target_lufs} LUFS and ${MOBILE_LOUDNESS.true_peak_db} dBTP. The static voice gain stops at ±6 dB and below the peak ceiling, so a quiet or peaky voice can stay under the target. Listen on a phone before publishing.` : null;
  return { report, warning };
}
