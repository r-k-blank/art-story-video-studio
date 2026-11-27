import { createHash } from "node:crypto";
import path from "node:path";
import { invalidate } from "./studio-core.js";
import type { VoiceRevisionIntent } from "./voice-provider.js";
import type { PronunciationMap } from "./pronunciation.js";

export const voiceTextSHA256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const voiceConfigurationSHA256 = (configuration: { root: string; voiceId: string }) => {
  const root = path.resolve(configuration.root);
  return voiceTextSHA256(`${process.platform === "win32" ? root.toLowerCase() : root}\n${configuration.voiceId}`);
};
export type VoiceSourceSnapshot = {
  voice_id: string;
  reference_sha256: string;
  data_root_id: string;
  source_sha256?: { config?: string | null; performance?: string | null; runtime?: string | null };
  catalog_sha256?: string | null;
  runtime_versions?: Record<string, string | null>;
};
export type VoiceTake = {
  take_id: string; operation_id: string; job_id: string; project_id: string;
  duration_seconds: number; sha256: string; audio_url: string; voice_name: string;
  created_at: string; sample_rate: number; channels: number; adopted: boolean;
  stale: boolean; cache_reused?: boolean;
  revision_kind?: "performance" | "text_rebase"; source_operation_id?: string;
};
export type VoiceTakeManifest = {
  version: 1; take_id: string; project_id: string; operation_id: string; job_id: string;
  plan_id: string; created_at: string; filename: string; script_sha256: string;
  configuration_sha256: string; data_root_id: string;
  voice: { id: string; name: string; reference_sha256: string };
  request_payload_sha256: string; request: Record<string, any>;
  revision?: VoiceRevisionIntent;
  pronunciation?: PronunciationMap; spoken_sha256?: string;
  audio: { sha256: string; bytes: number; duration_seconds: number; sample_rate: number; channels: number; codec: string };
  processing: { policy: "unaltered-myvoice-master"; full_decode_verified: true; reference_preparation: "myvoice-owned" };
  provenance: {
    provider: "myvoice"; contract_version: 1;
    generation_source_sha256: { config: string | null; performance: string | null; runtime: string | null };
    validation_source_sha256: { config: string | null; performance: string | null; runtime: string | null };
    catalog_sha256: string | null; generation_runtime_versions: Record<string, string | null> | null;
    validation_runtime_versions: Record<string, string | null> | null;
    runtime_note: string;
  };
  cache: { key: string; scope: "same-completed-job-and-actual-master"; deterministic_resynthesis_claimed: false };
};

/** Shared audio adoption policy for validated uploads and synthesized takes.
 * The caller supplies a freshly loaded project and commits it atomically.
 * Media files, old captions and prior takes remain untouched on disk.
 */
export function applyProjectAudio(project: any, source: {
  filename: string; duration_seconds: number; voice_take_id?: string; manifest?: any;
  /** How the file was derived from an earlier voice (e.g. a lead trim), or none. */
  derivation?: any;
}): any {
  if (!Number.isFinite(source.duration_seconds) || source.duration_seconds <= 0) throw new Error("Validated audio duration is required.");
  invalidate(project, "captions");
  project.audio_filename = source.filename;
  project.audio_duration = source.duration_seconds;
  project.audio_loudness = null;
  project.voice_take_id = source.voice_take_id ?? null;
  project.voice_manifest = source.manifest ?? null;
  project.audio_derivation = source.derivation ?? null;
  project.voice_pronunciation_stale = false;
  if (Array.isArray(project.package?.visual_beats) && project.package.visual_beats.length) {
    const beats = project.package.visual_beats;
    const previousEnd = Number(beats.at(-1).end_seconds || project.requested_seconds || 30);
    if (Number.isFinite(previousEnd) && previousEnd > 0 && Math.abs(previousEnd - source.duration_seconds) > .1) {
      const ratio = source.duration_seconds / previousEnd;
      for (const beat of beats) {
        beat.start_seconds = Math.round(Number(beat.start_seconds || 0) * ratio * 10) / 10;
        beat.end_seconds = Math.round(Number(beat.end_seconds || 0) * ratio * 10) / 10;
      }
      beats[0].start_seconds = 0;
      beats.at(-1).end_seconds = source.duration_seconds;
    }
  }
  return project;
}
