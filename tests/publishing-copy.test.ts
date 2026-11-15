import assert from "node:assert/strict";
import { test } from "node:test";
import { publishingInstructions, publishingIssues, publishingSchema } from "../publishing-copy.js";

const context = { artist: "Ilya Repin", artwork_title: "They Did Not Expect Him" };
const good = {
  title: "Nobody in this room expected him home",
  title_alternatives: ["The children turn, the mother rises", "Repin's They Did Not Expect Him, explained"],
  description: "A man in a travel coat stands in the doorway, and the whole room stops. The children turn first; the woman in black rises to meet him.\n\nRepin painted this return from exile from 1884 to 1888. Who in this room recognises him first?\n\nThey Did Not Expect Him by Ilya Repin.",
  hashtags: ["IlyaRepin", "TheyDidNotExpectHim", "RussianRealism", "ArtHistory"],
};

test("strong, searchable copy passes and the schema asks for three to five hashtags", () => {
  assert.deepEqual(publishingIssues(good, context), []);
  assert.equal(publishingSchema.properties.hashtags.minItems, 3); assert.equal(publishingSchema.properties.hashtags.maxItems, 5);
});

test("the artist tag and one searchable title are required when the artwork is known", () => {
  assert.ok(publishingIssues({ ...good, hashtags: ["RussianRealism", "ArtHistory", "Painting"] }, context).some(issue => /artist's name/.test(issue)));
  const anonymousTitles = { ...good, title_alternatives: ["The children turn, the mother rises", "A doorway that changes a family"] };
  assert.deepEqual(publishingIssues({ ...anonymousTitles, title: "Repin paints a homecoming" }, context), [], "the artist's surname is enough");
  assert.ok(publishingIssues({ ...anonymousTitles, title: "A man at the door" }, context).some(issue => /name the artwork or the artist/.test(issue)));
  // Diacritics and compound names still match their CamelCase tag.
  assert.deepEqual(publishingIssues({ ...good, title: "Adélaïde Labille-Guiard paints her pupils", hashtags: ["AdelaideLabilleGuiard", "WomenArtists", "ArtHistory"] },
    { artist: "Adélaïde Labille-Guiard", artwork_title: "Self-Portrait with Two Pupils" }), []);
  // Without context, only the format is checked.
  assert.deepEqual(publishingIssues({ ...good, hashtags: ["RussianRealism", "ArtHistory", "Painting"] }), []);
});

test("weak descriptions, clickbait titles and tag spam are sent back for correction", () => {
  const cases: [any, RegExp][] = [
    [{ description: "Discover the story behind this famous painting by Ilya Repin and see how a family reacts when a man returns home after years away from them all." }, /concrete observation/],
    [{ description: "They Did Not Expect Him\nIlya Repin" }, /45–90 words/],
    [{ description: `${good.description} #ArtHistory` }, /hashtags, links or emoji/],
    [{ description: `${good.description} Like and subscribe for more art.` }, /like, follow, subscribe/],
    [{ title: "You won't believe who is at the door" }, /clickbait/],
    [{ title: "THE EXILE RETURNS HOME" }, /sentence case/],
    [{ hashtags: ["IlyaRepin", "ArtHistory"] }, /3–5/],
    [{ hashtags: ["IlyaRepin", "ArtHistory", "Painting", "Art", "Museum", "Realism"] }, /3–5/],
    [{ hashtags: ["IlyaRepin", "ArtHistory", "Viral"] }, /reach bait/],
  ];
  for (const [patch, expected] of cases) assert.ok(publishingIssues({ ...good, ...patch }, context).some(issue => expected.test(issue)), JSON.stringify(patch));
});

test("the instructions teach the hook-first title, a second hook in the description and focused tags", () => {
  const text = publishingInstructions();
  for (const expected of [/first 40 characters/, /under 125 characters/, /three genuinely different angles/, /3–5/, /artist's name/, /hundred other paintings/, /No requests to like, follow, subscribe or comment/]) assert.match(text, expected);
});
