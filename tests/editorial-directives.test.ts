import assert from "node:assert/strict";
import { test } from "node:test";
import { applyTitleDirective, carries, directiveBriefIssues, directiveNarrationIssues, directivesReport, editorHookStatus, evidenceSentences, keyWords, parseEditorialDirectives, preferredHookId, supported, titleNamesMissing, unsupportedDirectives } from "../editorial-directives.js";
import { editorDirectivesBlock, editorHookUsable, editorialNotesBlock, hookTextIssues, narrationIssues, narrationPreferences } from "../content-prompts.js";

const preferred = (check: { preferred: { issue: string }[] }) => check.preferred.map(miss => miss.issue);
const required = (check: { required: { issue: string }[] }) => check.required.map(miss => miss.issue);

const NOTES = `Tone: calm and eerie, for people who love dark history.
Hook: "Taylor Swift put this painting on her album cover."
- Ending: "And here she is, still singing."
Title: The dark story behind Taylor Swift's painting
Avoid: masterpiece, secret
Include: Elizabeth Siddal; the bathtub
Focus on the model rather than the painter.`;

test("directive lines are recognised; everything else stays free guidance", () => {
  const d = parseEditorialDirectives(NOTES);
  assert.deepEqual(d.hook, { text: "Taylor Swift put this painting on her album cover.", exact: true });
  assert.deepEqual(d.ending, { text: "And here she is, still singing.", exact: true }, "a bullet may start the line");
  assert.equal(d.title, "The dark story behind Taylor Swift's painting");
  assert.deepEqual(d.avoid, ["masterpiece", "secret"]);
  assert.deepEqual(d.include, ["Elizabeth Siddal", "the bathtub"]);
  // Without quotes a hook is an idea, not exact words; Romanian labels work too.
  const idea = parseEditorialDirectives("Hook: start with Taylor Swift's album cover\nFinal: întoarce-te la chipul ei\nEvită: capodoperă");
  assert.deepEqual(idea.hook, { text: "start with Taylor Swift's album cover", exact: false });
  assert.deepEqual(idea.ending, { text: "întoarce-te la chipul ei", exact: false });
  assert.deepEqual(idea.avoid, ["capodoperă"]);
  // A described section such as "Hook (first frame): ..." is guidance, not a directive.
  assert.equal(parseEditorialDirectives("- Hook (first frame on her face): connect it to the album").hook, null);
  assert.equal(parseEditorialDirectives("").hook, null);
});

test("the editor's exact hook is asked for among the three hooks, and is then selected", () => {
  const d = parseEditorialDirectives(NOTES);
  const hooks = (texts: string[]) => ({ hooks: texts.map((text, index) => ({ id: `hook-${index + 1}`, text })) });
  const without = hooks(["This woman nearly froze posing for this.", "She floats in a river, but posed in a bath.", "Her hand rests above the water."]);
  // Asked for, never required: a brief without it is still valid and the hook is reported as not used.
  assert.match(preferred(directiveBriefIssues(without, d, true))[0], /word for word/);
  assert.deepEqual(required(directiveBriefIssues(without, d, true)), []);
  assert.deepEqual(editorHookStatus(without, d), { text: d.hook!.text, status: "not_used", hook_id: null });
  const withIt = hooks(["This woman nearly froze posing for this.", "Taylor Swift put this painting on her album cover.", "Her hand rests above the water."]);
  assert.deepEqual(directiveBriefIssues(withIt, d, true), { required: [], preferred: [] });
  assert.equal(preferredHookId(withIt, d), "hook-2");
  assert.equal(editorHookStatus(withIt, d)?.status, "used");
  // Where the evidence supports the editor's hook only in part, a hook keeping its names counts and is selected.
  const adjusted = hooks(["This woman nearly froze posing for this.", "Her hand rests above the water.", "Taylor Swift referenced this painting for her album cover."]);
  assert.deepEqual(preferred(directiveBriefIssues(adjusted, d, true)), []);
  assert.equal(preferredHookId(adjusted, d), "hook-3");
  assert.deepEqual(editorHookStatus(adjusted, d), { text: d.hook!.text, status: "adjusted", hook_id: "hook-3" });
  // Curly quotes and spacing do not matter.
  assert.deepEqual(preferred(directiveBriefIssues(hooks(["Taylor  Swift put this painting on her album cover.", "b.", "c."]), d, true)), []);
  // An idea must carry its names; avoided words are refused in hooks.
  const idea = parseEditorialDirectives("Hook: start with Taylor Swift's album cover\nAvoid: secret");
  assert.match(preferred(directiveBriefIssues(without, idea, false))[0], /taylor, swift/i);
  assert.equal(preferredHookId(hooks(["a.", "Taylor Swift chose this painting for an album.", "c."]), idea), "hook-2");
  assert.equal(editorHookStatus(hooks(["a.", "Taylor Swift chose this painting for an album.", "c."]), idea)?.status, "built_on");
  // Avoided words stay required: removing a word is always possible.
  assert.match(required(directiveBriefIssues(hooks(["The secret of this room.", "Taylor Swift chose it.", "c."]), idea, false))[0], /avoid "secret"/);
});

test("narration: avoided words are required; the hook, exact ending and included facts are asked for and reported", () => {
  const d = parseEditorialDirectives(NOTES);
  const good = "Taylor Swift put this painting on her album cover. Elizabeth Siddal lay in a bathtub for it. And here she is, still singing.";
  assert.deepEqual(directiveNarrationIssues(good, d, { requireHook: true }), { required: [], preferred: [] });
  const bad = "This masterpiece hides a secret. The model lay in cold water. She is gone.";
  const check = directiveNarrationIssues(bad, d, { requireHook: true });
  const wishes = preferred(check).join(" | ");
  assert.match(wishes, /Begin the narration with the editor's hook/);
  assert.match(wishes, /End the narration with the editor's last line/);
  assert.match(wishes, /include "Elizabeth Siddal"/);
  assert.deepEqual(check.preferred.map(miss => miss.directive), [`Hook: "${d.hook!.text}"`, `Ending: "${d.ending!.text}"`, "Include: Elizabeth Siddal", "Include: the bathtub"]);
  assert.match(required(check).join(" | "), /avoid "masterpiece".*avoid "secret"/);
  // Both writing flows: narrationIssues blocks only the avoided words, narrationPreferences carries the wishes.
  const blocking = narrationIssues(bad, { directives: d, requireHook: true });
  assert.ok(blocking.some(issue => /avoid "masterpiece"/.test(issue)));
  assert.ok(!blocking.some(issue => /editor's hook|last line|include "/.test(issue)), "a wish never fails the draft");
  assert.equal(narrationPreferences(bad, { directives: d, requireHook: true }).length, 4);
  assert.deepEqual(narrationPreferences(good, { directives: d, requireHook: true }), []);
  assert.deepEqual(keyWords("Elizabeth Siddal"), ["elizabeth", "siddal"]);
  assert.ok(carries("Siddal, whose name was Elizabeth, posed.", "Elizabeth Siddal"));
  assert.ok(!carries("Elizabeth posed.", "Elizabeth Siddal"), "every name must be spoken");
});

test("the editor's title is used as written and the generated one becomes an alternative", () => {
  const d = parseEditorialDirectives(NOTES);
  const copy = applyTitleDirective({ title: "A model in a cold bath", title_alternatives: ["One", "Two"], description: "x" }, d);
  assert.equal(copy.title, "The dark story behind Taylor Swift's painting");
  assert.deepEqual(copy.title_alternatives, ["A model in a cold bath", "One"]);
  assert.equal(applyTitleDirective({ title: "Kept" }, parseEditorialDirectives("Tone: calm")).title, "Kept");
});

test("directives are checked against the sources: supported ones get their quote, missing ones are never forced", () => {
  const d = parseEditorialDirectives(NOTES);
  const sources = [{ title: "Ophelia (Millais) — Wikipedia", extract: "The painting is in Tate Britain. In 2025, Taylor Swift referenced the painting for her album cover for The Life of a Showgirl. It was modelled by Elizabeth Siddal." }];
  assert.deepEqual(evidenceSentences(d.hook!.text, sources).map(item => item.sentence), ["In 2025, Taylor Swift referenced the painting for her album cover for The Life of a Showgirl."]);
  const block = editorialNotesBlock(NOTES, { sources });
  assert.match(block, /Where the evidence says it: "In 2025, Taylor Swift referenced the painting/);
  assert.match(block, /never talks about the sources/);
  // Without any source naming Taylor Swift, the hook is reported and not demanded.
  const plain = [{ title: "Tate", extract: "Elizabeth Siddal posed in a bathtub warmed by oil lamps." }];
  assert.deepEqual(unsupportedDirectives(d, plain), ["hook (taylor, swift)"]);
  assert.match(editorialNotesBlock(NOTES, { sources: plain }), /names something no supplied source mentions: do not use it/);
  const hooks = { hooks: [{ id: "hook-1", text: "She posed in a freezing bath." }, { id: "hook-2", text: "b." }, { id: "hook-3", text: "c." }] };
  assert.deepEqual(directiveBriefIssues(hooks, d, true, plain), { required: [], preferred: [] });
  assert.equal(editorHookStatus(hooks, d, plain)?.status, "unsupported");
  assert.equal(directiveBriefIssues(hooks, d, true, sources).preferred.length, 1, "with the source, the hook is asked for");
  assert.equal(editorHookStatus(hooks, d, sources)?.status, "not_used");
});

test("a hook idea without names finds the source sentence that supports it, rare words first", () => {
  const idea = parseEditorialDirectives("Hook: To paint this raft, he filled his studio with body parts.");
  // "To" opens the sentence: it is not a name, so the idea is matched by its words.
  assert.deepEqual(keyWords(idea.hook!.text), ["paint", "raft", "filled", "studio", "body", "parts"]);
  const article = [{ title: "The Raft of the Medusa", extract: [
    "The Raft of the Medusa is an oil painting by Géricault.", "Géricault painted the raft in a large studio.",
    "The raft was built by the crew from the frigate's masts.", "Survivors on the raft painted signals on cloth.",
    "He made sketches of bodies in the morgue and brought severed limbs back to his studio to study their decay.",
    "The painting was exhibited in London in 1820."].join(" ") }];
  assert.match(evidenceSentences(idea.hook!.text, article, 1)[0].sentence, /severed limbs back to his studio/, "rare words outweigh the words every sentence repeats");
  assert.ok(carries("To paint this raft, Géricault brought severed limbs back to his studio.", idea.hook!.text), "a hook keeping half of the idea's words counts");
  assert.ok(!carries("Look at the raft.", idea.hook!.text));
  // Beata Beatrix (2 December 2026): "buried" and "poems" sit in different source sentences, and the source says "burial";
  // one key word is enough to count as support, so the editor's hook is asked for instead of being refused.
  const grave = parseEditorialDirectives('Hook: "He buried his poems with her. Seven years later, he had her dug up."');
  const siddal = [{ title: "Elizabeth Siddal", extract: "Siddal was buried with her father-in-law in Highgate Cemetery. In August 1869, Rossetti authorized Charles Howell to disinter her coffin to retrieve a handwritten book of Rossetti's poems, which he had laid beside her head before burial." }];
  assert.ok(supported(grave.hook!.text, siddal));
  // A capitalised first word followed by another name is still a name.
  assert.deepEqual(keyWords("Taylor Swift put this painting on her album cover."), ["taylor", "swift"]);
  assert.deepEqual(keyWords("A portrait of Jean-Louis Géricault"), ["jean", "louis", "gericault"]);
});

test("spoken text never talks about the sources", () => {
  const meta = "Taylor Swift and this painting are not connected in the supplied sources.";
  assert.ok(hookTextIssues(meta).some(issue => /never talk about the sources/.test(issue)));
  assert.ok(narrationIssues(`${meta} The rest of the story follows here.`).some(issue => /never talk about the sources/.test(issue)));
  assert.ok(!narrationIssues("She lay in a bath. The lamps went out. Her father demanded payment. The painter paid the doctor.").some(issue => /sources/.test(issue)));
});

test("prompts list the directives first; an exact hook that breaks the hook rules becomes an idea", () => {
  const block = editorialNotesBlock(NOTES);
  assert.ok(block.indexOf("EDITOR'S REQUIREMENTS") < block.indexOf("EDITORIAL NOTES FROM THE EDITOR"));
  assert.match(block, /must be exactly "Taylor Swift put this painting on her album cover\."/);
  assert.doesNotMatch(editorialNotesBlock(NOTES, { directives: false }), /EDITOR'S REQUIREMENTS/);
  const tooLong = parseEditorialDirectives(`Hook: "${"word ".repeat(30).trim()}."`);
  assert.equal(editorHookUsable(tooLong), false);
  assert.match(editorDirectivesBlock(`Hook: "${"word ".repeat(30).trim()}."`), /Hook direction/);
  assert.equal(editorDirectivesBlock("Just make it calm."), "");
});

test("the report follows the saved brief and script, so a hand edit updates it", () => {
  const d = parseEditorialDirectives(NOTES);
  const brief = { hooks: [{ id: "hook-1", text: "She posed in a freezing bath." }, { id: "hook-2", text: "Taylor Swift referenced this painting for her album cover." }, { id: "hook-3", text: "c." }] };
  const before = directivesReport(d, { brief, script: "She posed in a freezing bath. The masterpiece shows it.", hookIsUsable: true });
  assert.deepEqual(before.hook, { text: d.hook!.text, status: "adjusted", hook_id: "hook-2" });
  assert.deepEqual(before.script_unmet, ["Avoid: masterpiece", `Ending: "${d.ending!.text}"`, "Include: Elizabeth Siddal", "Include: the bathtub",
    "Title: names Taylor, Swift, which the script never says"]);
  const edited = directivesReport(d, { brief, script: "Taylor Swift referenced this painting for her album cover. Elizabeth Siddal lay in the bathtub for months. And here she is, still singing.", hookIsUsable: true });
  assert.deepEqual(edited.script_unmet, []);
  assert.deepEqual(directivesReport(d, {}), { hook: null, script_unmet: [] });
  // The editor's title is used as written, so a name it promises must be spoken.
  const titled = parseEditorialDirectives("Title: The dark story behind the painting on Taylor Swift's album cover");
  assert.deepEqual(directivesReport(titled, { script: "Elizabeth Siddal posed in a bath." }).script_unmet, ["Title: names Taylor, Swift, which the script never says"]);
  assert.deepEqual(directivesReport(titled, { script: "Taylor Swift referenced it. Siddal posed in a bath." }).script_unmet, []);
  assert.deepEqual(titleNamesMissing("Why Ophelia Still Floats", "She lay in a bath."), [], "Title Case is not read as names");
});
