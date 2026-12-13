import assert from "node:assert/strict";
import { test } from "node:test";
import { EVIDENCE_RULES, SPOKEN_STYLE, editorialNotesBlock, endingIssues, hookTextIssues, narrationIssues, narrationWordTarget, notesAllowCallToAction, recentEpisodesBlock, sentences, unintroducedNames } from "../content-prompts.js";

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

test("a name in the turn must say who the person is to the story", () => {
  const known = { artist: "Henry Fuseli", title: "The Nightmare" };
  // Both drafts from the model test named her without context.
  const terra = "But the canvas has another face: on its back, a portrait, possibly Anna Landolt.";
  assert.deepEqual(unintroducedNames(`Look at the horse. ${terra} Its stare meets ours.`, terra, known), ["Anna Landolt"]);
  const sol = "On the back is a portrait of a young woman, perhaps Anna Landolt.";
  assert.deepEqual(unintroducedNames(`Look at the horse. ${sol}`, sol, known), ["Anna Landolt"], "a young woman is not who she is to the story");
  const edited = "She may be Anna Landolt, the woman Fuseli wanted to marry. Her father said no.";
  assert.deepEqual(unintroducedNames(`On the back is a portrait. ${edited}`, edited, known), []);
  const ophelia = "Her husband, the painter Rossetti, buried a book of his poems with her.";
  assert.deepEqual(unintroducedNames(ophelia, ophelia, { artist: "John Everett Millais", title: "Ophelia" }), [], "a role word before the name introduces it");
  assert.deepEqual(unintroducedNames("One historian thinks the demon is Fuseli himself.", "One historian thinks the demon is Fuseli himself.", known), [], "the artist needs no introduction");
  assert.deepEqual(unintroducedNames("Anna Landolt, the woman he loved, sat for it. Later Landolt married.", "Later Landolt married.", known), [], "introduced earlier in the script");
  assert.deepEqual(unintroducedNames("It was shown at the Royal Academy in London in 1782.", "It was shown at the Royal Academy in London in 1782.", known), [], "places are not people");
  assert.deepEqual(unintroducedNames("Then Anna Landolt married someone else.", "Then Anna Landolt married someone else.", known), ["Anna Landolt"]);
  // Found with The Raft of the Medusa (30 November 2026): an adjective or a ship after an article is not a person.
  const medusa = "On the barrel, an African crew member waves his cloth. Days later the Argus finally saw them, and Black survivors stood among the living.";
  assert.deepEqual(unintroducedNames(medusa, medusa, { artist: "Théodore Géricault", title: "The Raft of the Medusa" }), []);
  assert.deepEqual(unintroducedNames("Then Jean Charles waves his cloth.", "Then Jean Charles waves his cloth.", known), ["Jean Charles"], "a person still needs an introduction");
  // Found with The Fairy Feller's Master-Stroke (2 December 2026): a possessive is the same name.
  const dadd = { artist: "Richard Dadd", title: "The Fairy Feller's Master-Stroke" };
  const turn = "But at the top right stands Dadd’s murdered father, a chemist.";
  assert.deepEqual(unintroducedNames(turn, turn, dadd), [], "the artist's possessive needs no introduction");
  assert.deepEqual(unintroducedNames("Anna Landolt, the woman he loved, sat for it. Later Landolt's letters stopped.", "Later Landolt's letters stopped.", known), [], "a possessive of a name introduced earlier");
  assert.deepEqual(unintroducedNames("Then Anna Landolt's husband left.", "Then Anna Landolt's husband left.", known), ["Anna Landolt's"], "a new person's possessive still needs an introduction");
});

test("titles, places and group adjectives are not unintroduced people", () => {
  // Found with The Garden of Earthly Delights and Las Meninas (10 December 2026): five drafts failed on these.
  const bosch = { artist: "Hieronymus Bosch", title: "The Garden of Earthly Delights" };
  const check = (text: string, who = bosch) => unintroducedNames(`Look at the harp. ${text}`, text, who);
  assert.deepEqual(check("Then Spain's King Philip gave it away."), [], "a title inside the name says who he is");
  assert.deepEqual(check("King Philip the Second gave it away."), [], "a title opening the sentence says who he is");
  assert.deepEqual(check("He gave it to a monastery of Hieronymite monks."), [], "an adjective before a common noun is not a person");
  assert.deepEqual(check("In 1517 it hung in Brussels' Nassau palace."), [], "a place's possessive before a common noun is not a person");
  assert.deepEqual(check("Then it went to El Escorial."), [], "a foreign article starts a place name");
  assert.deepEqual(check("He wears the cross of the Order of Santiago.", { artist: "Diego Velázquez", title: "Las Meninas" }), [], "a word after 'of' in a capitalised title is part of the title");
  assert.deepEqual(check("Then the dealer Ambroise Vollard sold it.", { artist: "Edgar Degas", title: "Monsieur and Madame Manet" }), [], "a dealer is a role");
  // Still caught: a person with no role, and one after a lowercase 'of'.
  assert.deepEqual(check("He painted a portrait of Lizzie."), ["Lizzie"]);
  assert.deepEqual(check("Then Anna Landolt bought it."), ["Anna Landolt"]);
  assert.deepEqual(check("Then Philip gave it away."), ["Philip"]);
});

test("longer places, institutions and currencies are not unintroduced people", () => {
  // Found with The Art of Painting (12 December 2026): the model's turn failed on "1.82 million Reichsmark".
  const vermeer = { artist: "Johannes Vermeer", title: "The Art of Painting" };
  const check = (text: string) => unintroducedNames(`Look at the map. ${text}`, text, vermeer);
  assert.deepEqual(check("In 1940 Hitler paid 1.82 million Reichsmark for it."), ["Hitler"], "the currency is not a person, the buyer still is");
  assert.deepEqual(check("It sold for 1,500 Guilders."), [], "a unit after an amount with a thousands comma");
  assert.deepEqual(check("Later it hung in New York City."), [], "a longer place after 'in'");
  assert.deepEqual(check("It was shown at Hampton Court for a year."), [], "a longer place after 'at'");
  assert.deepEqual(check("It now hangs in the Kunsthalle Bremen."), [], "a longer name right after 'the' is an institution");
  // Still caught: people after "to", a possessive after "in", and a person after an adjective.
  assert.deepEqual(check("In 1940, it went to Adolf Hitler."), ["Adolf Hitler"]);
  assert.deepEqual(check("It is described in Anna Landolt's diary."), ["Anna Landolt's"]);
  assert.deepEqual(check("It was sold through Joseph Duveen."), ["Joseph Duveen"]);
  assert.deepEqual(check("Then the young Anna Landolt bought it."), ["Anna Landolt"]);
});
