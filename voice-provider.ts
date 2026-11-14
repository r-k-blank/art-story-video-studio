export type VoiceEngine = "indextts" | "cosyvoice";
export type VoiceProfile = { id: string; engine: VoiceEngine; label: string; description: string };
export type VoiceIdentity = { contract_version: 1; instance_id: string; data_root_id: string; pid: number; port: number };
export type SavedVoice = { id: string; name: string; duration_seconds: number; reference_sha256: string };
export type VoiceServiceStatus = {
  provider: "myvoice"; connected: true; ready: boolean; identity: VoiceIdentity; voice: SavedVoice;
  limits: { text_characters: number; passages: number; generation_timeout_seconds: number };
  engines: { id: VoiceEngine; ready: boolean; languages: string[]; devices: string[] }[];
  profiles: VoiceProfile[]; capabilities: Record<string, boolean>;
  catalog_sha256: string;
};
export type VoiceParagraph = {
  id: string; text: string; preset: string; engine: VoiceEngine; voice_id: string;
  seed: number; speed: number; reason: string;
};
export type VoicePlan = {
  version: 2; mode: "manual" | "suggested"; engine: VoiceEngine;
  source: "manual" | "rules"; note: string; paragraphs: VoiceParagraph[];
};
export type VoiceSubmission = {
  external_request_id: string; text: string; voice_id: string; engine: VoiceEngine;
  direction_mode: "direct" | "manual" | "suggested";
  paragraphs?: VoiceParagraph[]; plan_source?: string; preset?: string;
  seed?: number; speed?: number; pause_ms?: number; cleanup?: boolean; accent?: "en-gb" | "en-us";
  style?: "narrator" | "conversational"; expression?: number;
};
export type VoicePerformanceRevision = {
  external_request_id: string; source_external_request_id: string | null; paragraph_id: string;
  settings: { preset?: string; speed?: number; voice_id?: string; seed?: number };
};
export type VoiceTextRevision = {
  external_request_id: string; source_external_request_id: string | null;
  text: string; paragraphs: VoiceParagraph[];
};
export type VoiceRevisionIntent = {
  kind: "performance" | "text_rebase"; source_job: string; source_operation_id: string;
  candidate_sha256: string; request: VoicePerformanceRevision | VoiceTextRevision;
};
export type VoiceJob = {
  id: string; status: "queued" | "running" | "completed" | "failed" | "cancel_requested" | "cancelled";
  text: string; voice_id: string; engine: VoiceEngine;
  external_request_id?: string; request_payload_sha256?: string; idempotency_version?: 1;
  seed?: number; pause_ms?: number; preset?: string; direction_mode?: string; paragraphs?: VoiceParagraph[];
  created_at?: string; started_at?: string; completed_at?: string;
  duration_seconds?: number; error?: string;
  source_job?: string; revision_kind?: "performance" | "text_rebase";
  regenerate_paragraph_id?: string; reuse_candidates?: { paragraph_id: string; source_paragraph_id: string }[];
  rendered_passages?: number; reused_passages?: number;
  event_sequence?: number;
  events?: { seq: number; job_id: string; instance_id: string; phase: string; progress: null; created_at: string;
    paragraph_id?: string; completed_passages?: number; total_passages?: number; warm_start?: boolean }[];
};
export type VoiceProviderCode = "invalid_request" | "service_absent" | "incompatible_service" | "session_changed"
  | "voice_missing" | "engine_unavailable" | "queue_full" | "request_conflict" | "job_missing" | "job_deleted"
  | "timed_out" | "cancelled" | "transport_error" | "provider_error" | "gpu_unavailable";
const messages: Record<VoiceProviderCode, string> = {
  invalid_request: "The local voice request is invalid.",
  service_absent: "No verified MyVoice service is available for the configured data directory. Open or restart MyVoice, then check the connection.",
  incompatible_service: "The local service does not provide the required MyVoice contract. Restart the updated MyVoice application.",
  session_changed: "The MyVoice instance or session changed. Check the saved operation before trying again.",
  voice_missing: "The selected saved MyVoice voice or its reference is unavailable.",
  engine_unavailable: "The selected MyVoice engine is unavailable.",
  queue_full: "The MyVoice queue is full. Wait for an existing job to finish.",
  request_conflict: "This voice operation is already associated with a different request.",
  job_missing: "The requested MyVoice job was not found.",
  job_deleted: "This MyVoice job was deleted. Start a new operation to generate again.",
  timed_out: "The local MyVoice request timed out. An accepted job may still be running.",
  cancelled: "Stopped waiting for MyVoice. An accepted synthesis has not been cancelled.",
  transport_error: "The connection to MyVoice was interrupted. An accepted job may still be running.",
  provider_error: "MyVoice could not complete the request. The previous Studio result was preserved.",
  gpu_unavailable: "The NVIDIA GPU or enough free video memory is unavailable. Check the driver and other GPU tasks before trying local speech generation.",
};
export class VoiceProviderError extends Error {
  constructor(public readonly code: VoiceProviderCode, public readonly statusCode = 503) {
    super(messages[code]); this.name = "VoiceProviderError";
  }
}
export interface VoiceProvider {
  status(signal?: AbortSignal): Promise<VoiceServiceStatus>;
  plan(request: { text: string; engine?: VoiceEngine; mode?: "manual" | "suggested" }, signal?: AbortSignal): Promise<VoicePlan>;
  submit(request: VoiceSubmission, signal?: AbortSignal): Promise<VoiceJob>;
  job(id: string, signal?: AbortSignal): Promise<VoiceJob>;
}
