import { createHash, randomUUID } from "node:crypto";
import type { Express } from "express";
import { inputError, invalidate } from "./studio-core.js";
export type PronunciationEntry = { id: string; display: string; spoken: string; enabled: boolean; auditioned: boolean };
export type PronunciationMap = { version: 1; display_text: string; spoken_text: string; display_sha256: string; spoken_sha256: string;
  signature: string; offset_unit: "unicode-code-points"; spans: { display_start: number; display_end: number; spoken_start: number; spoken_end: number; entry_id: string | null }[] };
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const validUnicode = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
export function validatePronunciationEntries(value: any): PronunciationEntry[] {
  if (!Array.isArray(value) || value.length > 24) throw inputError("Use up to 24 project pronunciation entries.");
  const seen = new Set<string>(), ids = new Set<string>();
  return value.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => !["id", "display", "spoken", "enabled", "auditioned"].includes(k))) throw inputError("A pronunciation entry is invalid.");
    for (const [key, limit] of [["display", 100], ["spoken", 180]] as const) {
      if (typeof raw[key] !== "string" || !raw[key].trim() || raw[key] !== raw[key].trim() || Array.from(raw[key]).length > limit || !validUnicode(raw[key]) || /[<>\[\]\r\n\x00-\x1f]/u.test(raw[key])) throw inputError("Use a literal name and a short spoken spelling, without voice tags or markup.");
    }
    if (seen.has(raw.display)) throw inputError("A name can have only one pronunciation in this project."); seen.add(raw.display);
    const id = raw.id ?? randomUUID(); if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) || ids.has(id)) throw inputError("Pronunciation entry IDs must be distinct UUIDs."); ids.add(id);
    if (typeof raw.enabled !== "boolean" || typeof raw.auditioned !== "boolean") throw inputError("Choose whether to enable the entry and whether you have auditioned it.");
    return { id, display: raw.display, spoken: raw.spoken, enabled: raw.enabled, auditioned: raw.auditioned };
  });
}
export function codePointToUtf16(text: string, offset: number): number {
  const points = Array.from(text); if (!Number.isSafeInteger(offset) || offset < 0 || offset > points.length) throw inputError("The Unicode text offset is invalid.");
  return points.slice(0, offset).join("").length;
}
export function utf16ToCodePoint(text: string, offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || !validUnicode(text.slice(0, offset))) throw inputError("The UTF-16 offset splits a Unicode character.");
  return Array.from(text.slice(0, offset)).length;
}
const letter = (s: string | undefined) => !!s && /[\p{L}\p{N}\p{M}_]/u.test(s);
export function preparePronunciation(displayText: string, rawEntries: PronunciationEntry[] = []): PronunciationMap {
  if (typeof displayText !== "string" || !displayText.trim() || !validUnicode(displayText) || Array.from(displayText).length > 2000) throw inputError("Edit the complete display script to fit 1–2,000 Unicode characters.");
  const entries = validatePronunciationEntries(rawEntries).filter(e => e.enabled).map(e => ({ ...e, points: Array.from(e.display) })).sort((a, b) => b.points.length - a.points.length);
  const points = Array.from(displayText), spans: PronunciationMap["spans"] = [], output: string[] = [];
  let spokenOffset = 0, at = 0;
  const emit = (end: number, text: string, id: string | null) => {
    const length = Array.from(text).length; output.push(text); spans.push({ display_start: at, display_end: end, spoken_start: spokenOffset, spoken_end: spokenOffset + length, entry_id: id }); spokenOffset += length; at = end;
  };
  while (at < points.length) {
    const entry = entries.find(e => e.points.every((c, i) => points[at + i] === c)
      && !(letter(e.points[0]) && letter(points[at - 1])) && !(letter(e.points.at(-1)) && letter(points[at + e.points.length])));
    if (entry) emit(at + entry.points.length, entry.spoken, entry.id);
    else { const start = at; let end = at + 1; while (end < points.length && !entries.some(e => e.points[0] === points[end])) end++; emit(end, points.slice(start, end).join(""), null); }
  }
  const spoken = output.join(""); if (Array.from(spoken).length > 2000) throw inputError("Pronunciation substitutions exceed 2,000 spoken Unicode characters. Edit the script or glossary; text will not be truncated.");
  const display_sha256 = hash(displayText), spoken_sha256 = hash(spoken);
  return { version: 1, display_text: displayText, spoken_text: spoken, display_sha256, spoken_sha256,
    signature: hash(JSON.stringify({ display_sha256, spoken_sha256, replacements: spans.filter(s => s.entry_id) })), offset_unit: "unicode-code-points", spans };
}
export function displayRangeForSpoken(map: PronunciationMap, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > Array.from(map.spoken_text).length) throw inputError("The spoken Unicode range is invalid.");
  const spans = map.spans.filter(s => s.spoken_end > start && s.spoken_start < end);
  if (!spans.length) return { start: 0, end: 0, text: "" };
  const first = spans[0], last = spans.at(-1)!;
  const left = first.entry_id ? first.display_start : first.display_start + Math.max(0, start - first.spoken_start);
  const right = last.entry_id ? last.display_end : last.display_start + Math.min(last.spoken_end - last.spoken_start, end - last.spoken_start);
  return { start: left, end: right, text: Array.from(map.display_text).slice(left, right).join("") };
}
export function registerPronunciationApi(app: Express, deps: { loadProject: (id: string) => any; saveProject: (p: any) => void; publicProject: (p: any) => any }) {
  app.get("/api/projects/:project_id/pronunciation", (req, res, next) => { try { const p = deps.loadProject(req.params.project_id); res.json({ entries: p.pronunciation?.entries || [], preview: p.package?.script ? preparePronunciation(p.package.script, p.pronunciation?.entries || []) : null }); } catch (e) { next(e); } });
  app.put("/api/projects/:project_id/pronunciation", (req, res, next) => { try {
    if (!req.body || Object.keys(req.body).some(k => k !== "entries")) throw inputError("Supply only pronunciation entries.");
    const p = deps.loadProject(req.params.project_id), entries = validatePronunciationEntries(req.body.entries);
    const before = p.package?.script ? preparePronunciation(p.package.script, p.pronunciation?.entries || []) : null;
    const after = p.package?.script ? preparePronunciation(p.package.script, entries) : null;
    p.pronunciation = { version: 1, entries, updated_at: new Date().toISOString() };
    if (before?.signature !== after?.signature) {
      invalidate(p, "captions");
      const manifest = p.voice_manifest;
      p.voice_pronunciation_stale = Boolean(manifest && (!after || manifest.script_sha256 !== after.display_sha256
        || (manifest.pronunciation ? manifest.pronunciation.signature !== after.signature : after.spoken_text !== after.display_text)));
    }
    deps.saveProject(p); res.json({ project: deps.publicProject(p), preview: after });
  } catch (e) { next(e); } });
}
