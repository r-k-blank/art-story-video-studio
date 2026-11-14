import { preparePronunciation, displayRangeForSpoken, utf16ToCodePoint, type PronunciationMap } from "./pronunciation.js";
import { inputError } from "./studio-core.js";

/** Validate a persisted display/spoken map independently of today's glossary. */
export function verifiedPronunciation(value: any): PronunciationMap {
  const invalid = () => inputError("The saved pronunciation map is invalid. Prepare a new voice plan.", 409);
  if (!value || value.version !== 1 || value.offset_unit !== "unicode-code-points" || typeof value.display_text !== "string"
    || typeof value.spoken_text !== "string" || !Array.isArray(value.spans) || !value.spans.length || value.spans.length > 4001
    || Object.keys(value).some(key => !["version", "offset_unit", "display_text", "spoken_text", "display_sha256", "spoken_sha256", "signature", "spans"].includes(key))) throw invalid();
  const display = Array.from(value.display_text), spoken = Array.from(value.spoken_text), entries = new Map<string, any>();
  let d = 0, s = 0;
  for (const span of value.spans) {
    if (!span || ![span.display_start, span.display_end, span.spoken_start, span.spoken_end].every(Number.isSafeInteger)
      || Object.keys(span).some(key => !["display_start", "display_end", "spoken_start", "spoken_end", "entry_id"].includes(key))
      || span.display_start !== d || span.spoken_start !== s || span.display_end <= d || span.spoken_end <= s
      || span.display_end > display.length || span.spoken_end > spoken.length) throw invalid();
    const original = display.slice(d, span.display_end).join(""), replacement = spoken.slice(s, span.spoken_end).join("");
    if (span.entry_id === null) { if (original !== replacement) throw invalid(); }
    else {
      if (typeof span.entry_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(span.entry_id)) throw invalid();
      const entry = { id: span.entry_id, display: original, spoken: replacement, enabled: true, auditioned: false };
      const previous = entries.get(span.entry_id);
      if (previous && (previous.display !== original || previous.spoken !== replacement)) throw invalid();
      entries.set(span.entry_id, entry);
    }
    d = span.display_end; s = span.spoken_end;
  }
  if (d !== display.length || s !== spoken.length) throw invalid();
  let reconstructed: PronunciationMap;
  try { reconstructed = preparePronunciation(value.display_text, [...entries.values()]); } catch { throw invalid(); }
  if (reconstructed.spoken_text !== value.spoken_text || reconstructed.signature !== value.signature
    || reconstructed.display_sha256 !== value.display_sha256 || reconstructed.spoken_sha256 !== value.spoken_sha256) throw invalid();
  return value;
}

export function pronunciationCurrent(project: any, recorded?: PronunciationMap): boolean {
  try {
    const current = preparePronunciation(project.package?.script, project.pronunciation?.entries ?? []);
    return recorded ? verifiedPronunciation(recorded).signature === current.signature : current.spoken_text === current.display_text;
  } catch { return false; }
}

export function publicVoicePlan(plan: any, map?: PronunciationMap): any {
  if (!map) return plan;
  const verified = verifiedPronunciation(map);
  let cursor = 0;
  const paragraphs = plan.paragraphs.map((row: any) => {
    const start = verified.spoken_text.indexOf(row.text, cursor);
    if (start < cursor || !/^\s*$/.test(verified.spoken_text.slice(cursor, start))) throw inputError("The saved voice passages do not match their pronunciation map.", 409);
    const display = displayRangeForSpoken(verified, utf16ToCodePoint(verified.spoken_text, start), utf16ToCodePoint(verified.spoken_text, start + row.text.length));
    cursor = start + row.text.length;
    return { ...row, display_text: display.text, display_start: display.start, display_end: display.end };
  });
  if (!/^\s*$/.test(verified.spoken_text.slice(cursor))) throw inputError("The saved voice passages do not cover their complete pronunciation map.", 409);
  return { ...plan, paragraphs };
}
