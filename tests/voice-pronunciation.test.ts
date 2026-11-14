import assert from "node:assert/strict";
import { test } from "node:test";
import { codePointToUtf16, displayRangeForSpoken, preparePronunciation, utf16ToCodePoint,
  validatePronunciationEntries, type PronunciationEntry } from "../pronunciation.js";
import { pronunciationCurrent, publicVoicePlan, verifiedPronunciation } from "../voice-pronunciation.js";

const entry: PronunciationEntry = { id: "664d5833-ce69-44d0-bbab-35e0771f2987", display: "Adélaïde",
  spoken: "Ah day la eed", enabled: true, auditioned: true };
const display = "🎨 Adélaïde holds a brush.\n\nThe student looks on.";
const spoken = "🎨 Ah day la eed holds a brush.\n\nThe student looks on.";
const map = () => preparePronunciation(display, [entry]);

test("voice plans retain exact spoken passages while displaying original names at code point offsets", () => {
  const pronunciation = map(), parts = spoken.split("\n\n");
  const canonical = { paragraphs: parts.map((text, index) => ({ id: `p${index + 1}`, text, preset: "index_calm" })) };
  const before = structuredClone(canonical);
  const result = publicVoicePlan(canonical, pronunciation);
  assert.deepEqual(canonical, before, "public mapping cannot rewrite the native plan");
  assert.equal(pronunciation.spoken_text, spoken);
  assert.equal(pronunciation.offset_unit, "unicode-code-points");
  assert.equal(result.paragraphs[0].text, parts[0]);
  assert.equal(result.paragraphs[0].display_text, display.split("\n\n")[0]);
  for (const row of result.paragraphs) {
    assert.equal(Array.from(display).slice(row.display_start, row.display_end).join(""), row.display_text);
  }
  const replacement = pronunciation.spans.find(span => span.entry_id === entry.id)!;
  assert.equal(replacement.display_start, 2, "the emoji occupies one code point");
  assert.equal(codePointToUtf16(display, replacement.display_start), 3, "JavaScript indexes include the emoji's surrogate pair");
});

test("offset conversion round trips every Unicode boundary and rejects split surrogate pairs", () => {
  for (const [index] of [...Array.from(display), ""].entries()) {
    const utf16 = codePointToUtf16(display, index);
    assert.equal(utf16ToCodePoint(display, utf16), index);
  }
  assert.throws(() => utf16ToCodePoint(display, 1), /splits a Unicode character/);
  for (const bad of [-1, .5, NaN, 10000]) {
    assert.throws(() => codePointToUtf16(display, bad), /offset/);
    assert.throws(() => utf16ToCodePoint(display, bad), /offset/);
  }
});

test("a spoken word inside a phonetic substitution maps to the complete original name", () => {
  const pronunciation = map();
  const start = Array.from(spoken.slice(0, spoken.indexOf("day"))).length;
  assert.deepEqual(displayRangeForSpoken(pronunciation, start, start + 3),
    { start: 2, end: 2 + Array.from(entry.display).length, text: entry.display });
  const last = "The student looks on.";
  const from = Array.from(spoken).length - Array.from(last).length;
  const range = displayRangeForSpoken(pronunciation, from, Array.from(spoken).length);
  assert.equal(range.text, last);
  assert.equal(Array.from(display).slice(range.start, range.end).join(""), last);
});

test("persisted pronunciation maps verify text, hashes, spans, identity and coordinate units", () => {
  const pronunciation = map();
  assert.deepEqual(verifiedPronunciation(structuredClone(pronunciation)), pronunciation);
  const changes = [
    (value: any) => { value.spoken_text += " changed"; },
    (value: any) => { value.signature = "a".repeat(64); },
    (value: any) => { value.display_sha256 = "b".repeat(64); },
    (value: any) => { value.spoken_sha256 = "c".repeat(64); },
    (value: any) => { value.offset_unit = "utf16"; },
    (value: any) => { value.spans[0].display_start = 1; },
    (value: any) => { value.spans[1].entry_id = "foreign-path"; },
    (value: any) => { value.spans.pop(); },
  ];
  for (const change of changes) {
    const altered = structuredClone(pronunciation); change(altered);
    assert.throws(() => verifiedPronunciation(altered), (error: any) => error.status === 409);
  }
});

test("unused glossary edits and audition bookkeeping retain takes while effective pronunciation edits invalidate them", () => {
  const pronunciation = map(), project = { package: { script: display }, pronunciation: { entries: [entry] } };
  assert.equal(pronunciationCurrent(project, pronunciation), true);
  const unused = { ...entry, id: "550e8400-e29b-41d4-a716-446655440000", display: "Leonardo", spoken: "Lay oh nar doh" };
  assert.equal(pronunciationCurrent({ ...project, pronunciation: { entries: [entry, unused] } }, pronunciation), true);
  assert.equal(pronunciationCurrent({ ...project, pronunciation: { entries: [{ ...entry, auditioned: false }] } }, pronunciation), true);
  assert.equal(pronunciationCurrent({ ...project, pronunciation: { entries: [{ ...entry, spoken: "Another pronunciation" }] } }, pronunciation), false);
  assert.equal(pronunciationCurrent({ ...project, pronunciation: { entries: [{ ...entry, enabled: false }] } }, pronunciation), false);
  assert.equal(pronunciationCurrent({ ...project, package: { script: display + " New text." } }, pronunciation), false);
  assert.equal(pronunciationCurrent({ package: { script: display }, pronunciation: { entries: [unused] } }), true,
    "legacy unmodified speech remains valid when no replacement applies");
  assert.equal(pronunciationCurrent(project), false, "legacy audio cannot claim an active substitution");
});

test("substitution limits count spoken Unicode characters and never truncate the approved text", () => {
  const replacement = { ...entry, display: "A", spoken: "B".repeat(180) };
  const expanded = Array.from({ length: 12 }, () => "A").join(" ");
  assert.ok(Array.from(expanded).length < 2000);
  assert.throws(() => preparePronunciation(expanded, [replacement]), /exceed 2,000 spoken Unicode characters/);
  const points = "🎨".repeat(2000);
  assert.equal(Array.from(preparePronunciation(points).spoken_text).length, 2000);
  assert.throws(() => preparePronunciation(points + "🎨"), /1–2,000 Unicode characters/);
});

test("literal whole-name matching prefers the longest entry and leaves embedded words unchanged", () => {
  const full = { ...entry, id: "550e8400-e29b-41d4-a716-446655440000", display: "Adélaïde Labille-Guiard", spoken: "The full spoken name" };
  const value = preparePronunciation("Adélaïde Labille-Guiard, Adélaïde, and XAdélaïdeY.", [entry, full]);
  assert.equal(value.spoken_text, "The full spoken name, Ah day la eed, and XAdélaïdeY.");
  assert.equal(preparePronunciation(display, [{ ...entry, enabled: false }]).spoken_text, display);
  for (const invalid of [
    { ...entry, spoken: "[laughs] a name" }, { ...entry, spoken: "<voice>name</voice>" },
    { ...entry, spoken: "line\nbreak" }, { ...entry, display: "\uD800" },
    { ...entry, display: " Adélaïde" }, { ...entry, extra: true },
  ]) assert.throws(() => validatePronunciationEntries([invalid]));
});

test("repeated spoken passages map in source order and missing or reversed passages are refused", () => {
  const value = preparePronunciation("Adélaïde.\n\nAdélaïde.", [entry]);
  const text = entry.spoken + ".";
  const result = publicVoicePlan({ paragraphs: [{ id: "p1", text }, { id: "p2", text }] }, value);
  assert.equal(result.paragraphs[0].display_start, 0);
  assert.equal(result.paragraphs[1].display_start, Array.from("Adélaïde.\n\n").length);
  assert.throws(() => publicVoicePlan({ paragraphs: [{ id: "p1", text: "A different sentence." }] }, value), /do not match/);
  const distinct = preparePronunciation("The first phrase.\n\nAdélaïde.", [entry]);
  assert.throws(() => publicVoicePlan({ paragraphs: [{ id: "p1", text }] }, distinct), /do not match/);
  assert.throws(() => publicVoicePlan({ paragraphs: [{ id: "p1", text: "The first phrase." }] }, distinct), /complete pronunciation map/);
});
