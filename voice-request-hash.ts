import { createHash } from "node:crypto";
import { VoiceProviderError } from "./voice-provider.js";

/** Match Python's parsed-JSON request identity for the bounded native fields. */
export function myVoiceRequestPayloadSHA256(serialized: string): string {
  const payload = JSON.parse(serialized);
  delete payload.external_request_id;
  const canonical = (value: any): string => {
    if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new VoiceProviderError("invalid_request", 400);
      if (value !== 0 && Math.abs(value) < .0001) return value.toExponential().replace(/e([+-])(\d+)$/, (_all, sign, digits) => `e${sign}${digits.padStart(2, "0")}`);
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
    throw new VoiceProviderError("invalid_request", 400);
  };
  return createHash("sha256").update(canonical(payload), "utf8").digest("hex");
}
