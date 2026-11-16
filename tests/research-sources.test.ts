import assert from "node:assert/strict";
import { test } from "node:test";
import { collectWikipediaResearch, scoreArtworkCandidate, storyExtract, type WikiQuery } from "../research-sources.js";

// Shapes recorded from the English Wikipedia API (16 November 2026), shortened.
const INTROS: Record<string, string> = {
  "Pavel Fedotov": "Pavel Andreyevich Fedotov (4 July 1815 – 26 November 1852) was an amateur Russian painter.",
  "Fedotov": "Fedotov may refer to:",
  "Valentina Shevchenko": "Valentina Shevchenko is a Kyrgyzstani professional mixed martial artist.",
  "1851 in Russia": "Events from the year 1851 in Russia.",
  "Major's marriage proposal": "Major's marriage proposal is a painting by the Russian artist Pavel Fedotov (1815–1852), painted in 1848. It is owned by the State Tretyakov Gallery.",
  "The Fresh Cavalier": "The Fresh Cavalier is an 1846 painting by Pavel Fedotov.",
  "Ivan the Terrible and His Son Ivan": "Ivan the Terrible and His Son Ivan is a painting by Russian realist artist Ilya Repin made between 1883 and 1885.",
  "Ilya Repin": "Ilya Yefimovich Repin was a Russian painter.",
};
const MAJOR_FULL = `${INTROS["Major's marriage proposal"]} A variant is kept in the State Russian Museum.


== History ==
In 1848 Pavel Fedotov began to work on the painting.


== Description ==


=== Plot and composition ===
In the mid-19th century, unequal marriages between impoverished nobles and wealthy merchants' daughters were common. On the right, in the doorway, stands the Major, brought by the matchmaker to ask for the hand of the merchant's daughter. The daughter, frightened and confused, rushes away. To prevent her from running away, she is held by her dress by her mother.


=== Characters ===
The cat washing itself was a folk sign that guests were coming.


== Studies, sketches and reproductions ==
Sketch text that is not about the scene.


== References ==
Reference list.`;

function recorded(searches: Record<string, string[]>, full: Record<string, string> = {}, calls: Record<string, string>[] = []): WikiQuery {
  return async (params) => {
    calls.push(params);
    if (params.list === "search") return { query: { search: (searches[params.srsearch] || []).map(title => ({ title })) } };
    const titles = String(params.titles).split("|");
    const pages = Object.fromEntries(titles.map((title, index) => [String(index), { title, extract: params.exintro ? (INTROS[title] || "") : (full[title] || INTROS[title] || "") }]));
    return { query: { pages } };
  };
}

test("the article about the painting is chosen by its content, not by search rank, and leads with the depicted story", async () => {
  const calls: Record<string, string>[] = [];
  const query = recorded({
    "Pavel Fedotov": ["Pavel Fedotov", "Fedotov", "Valentina Shevchenko"],
    "\"Inspecting a Bride in a Merchant's House\" Pavel Fedotov": ["1851 in Russia", "Major's marriage proposal"],
  }, { "Major's marriage proposal": MAJOR_FULL }, calls);
  const research = await collectWikipediaResearch("Pavel Fedotov", "Inspecting a Bride in a Merchant's House", query);
  assert.deepEqual(research.sources.map(source => [source.role, source.title]), [["artwork", "Major's marriage proposal"], ["artist", "Pavel Fedotov"]]);
  assert.deepEqual(research.warnings, []);
  const story = research.sources[0].summary;
  assert.match(story, /^Major's marriage proposal is a painting by the Russian artist Pavel Fedotov/, "identification comes first");
  assert.ok(story.indexOf("stands the Major") < story.indexOf("began to work on the painting"), "the scene comes before the history");
  assert.match(story, /held by her dress by her mother/); assert.match(story, /folk sign that guests were coming/);
  assert.doesNotMatch(story, /Sketch text|Reference list/, "studies and references are left out");
  assert.doesNotMatch(story, /\n/, "the stored extract is one clean paragraph");
  assert.equal(calls.filter(call => call.exintro).length, 1, "one request reads every candidate introduction");
  assert.ok(!research.sources.some(source => source.title === "1851 in Russia"));
});

test("an artwork article also returned by the artist search keeps its exact-title match", async () => {
  // Live results on 16 November 2026: the artist search lists the article before the title search does.
  const query = recorded({
    "Pavel Fedotov": ["Pavel Fedotov", "Fedotov", "Major's marriage proposal", "Valentina Shevchenko", "List of 19th-century Russian painters"],
    "\"Inspecting a Bride in a Merchant's House\" Pavel Fedotov": ["1851 in Russia", "Major's marriage proposal"],
  }, { "Major's marriage proposal": MAJOR_FULL });
  const research = await collectWikipediaResearch("Pavel Fedotov", "Inspecting a Bride in a Merchant's House", query);
  assert.equal(research.sources[0]?.title, "Major's marriage proposal");
  assert.deepEqual(research.warnings, []);
});

test("a title that matches no article never borrows another painting by the same artist", async () => {
  const query = recorded({
    "Ilya Repin": ["Ilya Repin", "Ivan the Terrible and His Son Ivan"],
    "A painting title that does not exist Ilya Repin painting": ["Ivan the Terrible and His Son Ivan"],
  });
  const research = await collectWikipediaResearch("Ilya Repin", "A painting title that does not exist", query);
  assert.deepEqual(research.sources.map(source => source.role), ["artist"]);
  assert.match(research.warnings[0], /No Wikipedia article about this specific artwork/);
  assert.ok(research.errors.some(error => /No English Wikipedia result/.test(error)), "the exact title search found nothing, so the looser one ran");
});

test("an unavailable Wikipedia is reported without inventing sources", async () => {
  const research = await collectWikipediaResearch("Pavel Fedotov", "Major's marriage proposal", async () => { throw new Error("HTTP 429"); });
  assert.deepEqual(research.sources, []);
  assert.ok(research.errors.every(error => /HTTP 429/.test(error)) && research.errors.length >= 2);
  assert.equal(research.warnings.length, 1);
  const withoutTitle = await collectWikipediaResearch("Pavel Fedotov", "", recorded({ "Pavel Fedotov": ["Pavel Fedotov"] }));
  assert.deepEqual(withoutTitle.sources.map(source => source.role), ["artist"]);
  assert.deepEqual(withoutTitle.warnings, [], "without a title no artwork article is expected");
});

test("candidate scoring rejects year pages, disambiguation, other artists and unrelated paintings", () => {
  const titleQuery = "\"The Fresh Cavalier\" Pavel Fedotov";
  const score = (title: string, query = titleQuery, intro = INTROS[title]) => scoreArtworkCandidate({ title, query, rank: 0, intro }, "Pavel Fedotov", "The Fresh Cavalier", titleQuery);
  assert.equal(score("1851 in Russia"), null);
  assert.equal(score("Fedotov"), null);
  assert.equal(score("Ivan the Terrible and His Son Ivan"), null, "another artist's painting");
  assert.equal(score("Major's marriage proposal", "Pavel Fedotov"), null, "another painting found through the artist search");
  assert.ok((score("The Fresh Cavalier", "Pavel Fedotov") ?? 0) > 0, "title words identify it even from the artist search");
  assert.ok((score("The Fresh Cavalier") ?? 0) > (score("Major's marriage proposal") ?? 0));
});

test("the story extract keeps whole sentences within its limit", () => {
  const extract = storyExtract(MAJOR_FULL, 300);
  assert.ok(extract.length <= 300);
  assert.match(extract, /[.!?]$/);
  assert.equal(storyExtract(""), "");
});
