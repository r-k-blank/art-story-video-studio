import { myVoiceRequestPayloadSHA256 } from "./voice-request-hash.js";
import { VoiceProviderError, type VoiceJob, type VoiceRevisionIntent, type VoiceSubmission } from "./voice-provider.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const key = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const bad = (): never => { throw new VoiceProviderError("invalid_request", 409); };
const object = (value: any): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const controls = ["id", "text", "preset", "engine", "voice_id", "seed", "speed"] as const;
export function sameVoiceParagraphs(a: any, b: any): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((row, i) => object(row) && object(b[i]) && controls.every(field => row[field] === b[i][field]));
}
export function myVoiceRevisionRequestPayloadSHA256(source: string, kind: "performance" | "text_rebase", request: Record<string, any>): string {
  const { external_request_id: _requestId, ...payload } = request;
  return myVoiceRequestPayloadSHA256(JSON.stringify({ operation: kind, source_job: source, payload }));
}
/** A revised operation keeps the complete production request for provenance,
 * plus its distinct native command. Both representations must agree. */
export function voiceIntentPayloadSHA256(payload: VoiceSubmission, revision?: VoiceRevisionIntent): string {
  const production = myVoiceRequestPayloadSHA256(JSON.stringify(payload));
  if (revision === undefined) return production;
  if (!object(revision) || !["performance", "text_rebase"].includes(revision.kind) || !uuid.test(revision.source_job)
    || !uuid.test(revision.source_operation_id) || revision.candidate_sha256 !== production || !object(revision.request)) bad();
  const request = revision.request as Record<string, any>;
  if (request.external_request_id !== payload.external_request_id || !key.test(request.external_request_id)
    || !(request.source_external_request_id === null || (typeof request.source_external_request_id === "string" && key.test(request.source_external_request_id)))) bad();
  const allowed = revision.kind === "performance"
    ? ["external_request_id", "source_external_request_id", "paragraph_id", "settings"]
    : ["external_request_id", "source_external_request_id", "text", "paragraphs"];
  if (Object.keys(request).length !== allowed.length || Object.keys(request).some(field => !allowed.includes(field))) bad();
  if (revision.kind === "text_rebase") {
    if (request.text !== payload.text || !sameVoiceParagraphs(request.paragraphs, payload.paragraphs)) bad();
  } else {
    if (!/^p(?:[1-9]|1[0-9]|2[0-4])$/.test(request.paragraph_id) || !object(request.settings)
      || Object.keys(request.settings).some(field => !["preset", "speed", "voice_id", "seed"].includes(field))) bad();
    const row = payload.paragraphs?.find(row => row.id === request.paragraph_id);
    if (!row || !Object.entries(request.settings).every(([field, value]) => row[field as keyof typeof row] === value)
      || !Number.isInteger(request.settings.seed)) bad();
  }
  return myVoiceRevisionRequestPayloadSHA256(revision.source_job, revision.kind, request);
}
export function voiceJobMatchesIntent(job: VoiceJob, record: any): boolean {
  return job.external_request_id === record.payload.external_request_id && job.request_payload_sha256 === record.payload_sha256
    && job.text === record.payload.text && job.voice_id === record.payload.voice_id && job.engine === record.payload.engine
    && (record.payload.pause_ms === undefined || job.pause_ms === record.payload.pause_ms)
    && (!record.revision || (job.source_job === record.revision.source_job && job.revision_kind === record.revision.kind
      && sameVoiceParagraphs(job.paragraphs, record.payload.paragraphs)));
}
