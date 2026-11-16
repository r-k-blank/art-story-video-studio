import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_RULES, SPOKEN_STYLE, editorialNotesBlock, endingIssues, hookTextIssues, narrationIssues, narrationWordTarget, notesAllowCallToAction, recentEpisodesBlock, sentences } from "../content-prompts.js";

test("the word target matches the measured voice pace", () => {
  assert.deepEqual(narrationWordTarget(60), { target: 150, minimum: 120, maximum: 174 });
  assert.deepEqual(narrationWordTarget(30), { target: 75, minimum: 60, maximum: 87 });
});

test("a sign-off is allowed only when the editor's notes ask for one", () => {
  assert.equal(notesAllowCallToAction("End every video with: Follow for more art minds."), true);
  assert.equal(notesAllowCallToAction("Keep a warm, curious tone."), false);
  assert.equal(notesAllowCallToAction(undefined), false);
  assert.ok(narrationIssues("The children turn first. Follow for more art minds.").some(issue => /call to action/.test(issue)));
  assert.deepEqual(narrationIssues("The children turn first. Follow for more art minds.", { allowCallToAction: true }), []);
});

test("notes and recent episodes become bounded prompt blocks, and empty input adds nothing", () => {
  assert.equal(editorialNotesBlock("  "), ""); assert.equal(recentEpisodesBlock([]), ""); assert.equal(recentEpisodesBlock(null), "");
  assert.match(editorialNotesBlock("Focus on the mother."), /never override the evidence rules/);
  const block = recentEpisodesBlock(Array.from({ length: 12 }, (_, index) => ({ title: `Title ${index}`, opening: `Opening ${index}.` })));
  assert.equal(block.match(/^- /gm)?.length, 8, "at most eight recent episodes");
});

test("plain, confident narration passes; hedging and generic openings do not", () => {
  assert.deepEqual(narrationIssues("Nobody in this room expected him. The boy turns first, and the mother rises from her chair."), []);
  assert.ok(narrationIssues("Did you know this painting has a story? It seems calm. Perhaps it is. Maybe not. It appears to change, as if possibly alive.").length >= 2);
  assert.deepEqual(sentences("He is home. She rises! Who knows?"), ["He is home.", "She rises!", "Who knows?"]);
});

test("the writer may not gloss source terms from general knowledge, which the fact check would reject", () => {
  assert.doesNotMatch(SPOKEN_STYLE, /explain it in the same sentence/);
  assert.match(SPOKEN_STYLE, /never define it from general knowledge/);
  assert.match(EVIDENCE_RULES, /no definitions of terms, no added labels or qualifiers/);
});

test("real weak endings are caught: a repeated line and a closing disclaimer", () => {
  // The Repin draft restated its context line as the answer.
  const repin = "The man at the doorway has returned from exile. Why does his family react around him? His dark coat stands out against the doorway. "
    + "The painting depicts the return of a narodnik from exile and his family's reaction. That makes the doorway more than a passage into the room. "
    + "The man is a narodnik returning from exile; his family reacts to his arrival. Their attention leads back to his hand, still holding the cap.";
  assert.ok(endingIssues(repin).some(issue => /repeats an earlier line/.test(issue)));
  // The Fedotov draft ended on what the lace does not prove.
  const fedotov = "A scrap of lace lies at the hem of the white gown. What does it tell us about this fitting? The woman gathers the gown at the waist. Watchers fill the room.";
  const payoff = "The lace does not prove what happened. But beside the gathered fabric, it changes the scene into something still underway.";
  assert.ok(endingIssues(`${fedotov} ${payoff}`, payoff).some(issue => /closing disclaimer/.test(issue)));
  // A plain answer, the idea and a loop line pass.
  const strong = "The man at the doorway has returned from exile. His family has not decided how to receive him. The maid still holds the door. The mother rises first. "
    + "Repin paints a homecoming as a question the whole room must answer. Look at the doorway again.";
  assert.deepEqual(endingIssues(strong), []);
  assert.deepEqual(endingIssues("Too short. To judge."), [], "very short texts are left to other checks");
});

test("a hook must work as one short spoken line", () => {
  assert.deepEqual(hookTextIssues("Nobody in this room expected the man in the doorway."), []);
  assert.ok(hookTextIssues("Look closer.").some(issue => /6 to 24/.test(issue)));
  assert.ok(hookTextIssues("Have you ever wondered what happens when a man comes home after years away?").some(issue => /generic phrase/.test(issue)));
});
