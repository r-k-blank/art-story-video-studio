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

test("the artist's biography is never taken for the artwork, even when the title search also returns it", async () => {
  // Live results on 30 November 2026, shortened: both searches list the artist's page first.
  const intros: Record<string, string> = {
    "Théodore Géricault": "Jean-Louis André Théodore Géricault (French: [ʒɑ̃lwi ɑ̃dʁe teɔdɔʁ ʒeʁiko]; 26 September 1791 – 26 January 1824) was a French painter and lithographer. His best-known painting is The Raft of the Medusa.",
    "Portrait of Théodore Géricault": "Portrait of Théodore Géricault is an 1823 portrait painting by the French artist Horace Vernet depicting his friend and fellow painter Théodore Géricault. Best known for his 1819 painting The Raft of the Medusa, Géricault was a prominent figure in the rising movement of Romanticism.",
    "The Raft of the Medusa": "The Raft of the Medusa (French: Le Radeau de la Méduse)—originally titled Scène de Naufrage (Shipwreck Scene)—is an oil painting of 1818–1819 by the French Romantic painter and lithographer Théodore Géricault (1791–1824).",
    "Le Radeau de la Méduse (film)": "Le Radeau de la Méduse (English: The Raft of the Medusa) is a French film by Iranian film director Iradj Azimi. It is based on the 1816 wreck and the 1819 painting by Théodore Géricault.",
    "Monomaniac of Envy": "Monomaniac of Envy is an oil-on-canvas painting by the French Romantic artist Théodore Géricault.",
  };
  const article = `${intros["The Raft of the Medusa"]}\n\n\n== Execution ==\n\n\n=== Research and preparatory studies ===\nHe made sketches of bodies in the morgue of the Hospital Beaujon and brought severed limbs back to his studio to study their decay.\n\n\n== Citations ==\nReference list.`;
  const query: WikiQuery = async (params) => {
    if (params.list === "search") return { query: { search: (params.srsearch === "Théodore Géricault"
      ? ["Théodore Géricault", "Portrait of Théodore Géricault", "The Raft of the Medusa", "Monomaniac of Envy"]
      : ["Théodore Géricault", "The Raft of the Medusa", "Portrait of Théodore Géricault", "Le Radeau de la Méduse (film)"]).map(title => ({ title })) } };
    const titles = String(params.titles).split("|");
    return { query: { pages: Object.fromEntries(titles.map((title, index) => [String(index), { title, extract: params.exintro ? intros[title] || "" : title === "The Raft of the Medusa" ? article : intros[title] || "" }])) } };
  };
  const research = await collectWikipediaResearch("Théodore Géricault", "The Raft of the Medusa", query);
  assert.deepEqual(research.sources.map(source => [source.role, source.title]), [["artwork", "The Raft of the Medusa"], ["artist", "Théodore Géricault"]]);
  // The whole article is kept beside the extract (without its references), for the editor's directives.
  const artwork = research.sources[0];
  assert.doesNotMatch(artwork.summary, /severed limbs/, "the extract leaves out the preparatory studies");
  assert.match(artwork.full_text!, /severed limbs back to his studio/);
  assert.doesNotMatch(artwork.full_text!, /Reference list/);
  const titleQuery = "\"The Raft of the Medusa\" Théodore Géricault";
  const score = (title: string) => scoreArtworkCandidate({ title, query: titleQuery, rank: 0, intro: intros[title] }, "Théodore Géricault", "The Raft of the Medusa", titleQuery);
  assert.equal(score("Théodore Géricault"), null, "a biography that names the painting is not about it");
  assert.ok((score("The Raft of the Medusa") ?? 0) >= (score("Portrait of Théodore Géricault") ?? 0) + 8, "the article titled like the artwork wins clearly, not by search rank");
  assert.ok((score("The Raft of the Medusa") ?? 0) > (score("Le Radeau de la Méduse (film)") ?? 0));
});

test("a plural, hyphenated artwork lead wins over a poem about the same painting", async () => {
  // Live results on 11 December 2026, shortened: research chose the sonnet, because "oil-on-canvas
  // paintings" did not read as an artwork while the sonnet's lead mentions "the 1851 painting".
  const intros: Record<string, string> = {
    "Emanuel Leutze": "Emanuel Gottlieb Leutze (May 24, 1816 – July 18, 1868) was a German-born American history painter, best known for his 1851 painting Washington Crossing the Delaware.",
    "Leutze": "Leutze is the surname of the following notable people:",
    "Washington Crossing the Delaware": "Washington Crossing the Delaware may refer to:",
    "Washington Crossing the Delaware (1851 paintings)": "Washington Crossing the Delaware is the title of three 1851 oil-on-canvas paintings by the German-American artist Emanuel Leutze depicting  General George Washington's crossing of the Delaware River with the Continental Army on the night of December 25–26, 1776, during the American Revolutionary War.",
    "Washington Crossing the Delaware (sonnet)": "\"Washington Crossing the Delaware\" is a sonnet that was written in 1936 by David Shulman. The title and subject of the poem refer to the scene in the 1851 painting Washington Crossing the Delaware by Emanuel Gottlieb Leutze.",
    "Signing of the Alaska Treaty": "Signing of the Alaska Treaty is an 1867 painting by Emanuel Leutze.",
  };
  const titleQuery = "\"Washington Crossing the Delaware\" Emanuel Leutze";
  const query: WikiQuery = async (params) => {
    if (params.list === "search") return { query: { search: (params.srsearch === titleQuery
      ? ["Emanuel Leutze", "Washington Crossing the Delaware (sonnet)", "Washington Crossing the Delaware", "Washington Crossing the Delaware (1851 paintings)"]
      : ["Emanuel Leutze", "Leutze", "Signing of the Alaska Treaty"]).map(title => ({ title })) } };
    const titles = String(params.titles).split("|");
    return { query: { pages: Object.fromEntries(titles.map((title, index) => [String(index), { title, extract: intros[title] || "" }])) } };
  };
  const research = await collectWikipediaResearch("Emanuel Leutze", "Washington Crossing the Delaware", query);
  assert.deepEqual(research.sources.map(source => [source.role, source.title]), [["artwork", "Washington Crossing the Delaware (1851 paintings)"], ["artist", "Emanuel Leutze"]]);
  const score = (title: string) => scoreArtworkCandidate({ title, query: titleQuery, rank: 0, intro: intros[title] }, "Emanuel Leutze", "Washington Crossing the Delaware", titleQuery);
  assert.equal(score("Washington Crossing the Delaware (sonnet)"), null, "a sonnet about the painting is not the painting");
  // A painting of a poem is still a painting.
  const ophelia = scoreArtworkCandidate({ title: "The Lady of Shalott (painting)", query: "q", rank: 0,
    intro: "The Lady of Shalott is a painting based on the poem by Alfred, Lord Tennyson, by the English painter John William Waterhouse." }, "John William Waterhouse", "The Lady of Shalott", "q");
  assert.ok((ophelia ?? 0) > 0);
  assert.equal(scoreArtworkCandidate({ title: "The Lady of Shalott", query: "q", rank: 0,
    intro: "\"The Lady of Shalott\" is a lyrical ballad by Alfred, Lord Tennyson. It inspired many paintings, among them several by John William Waterhouse." }, "John William Waterhouse", "The Lady of Shalott", "q"), null,
  "the poem's article names the paintings but is about a poem");
});

test("a woodblock print is an artwork, and wins over a print series that only mentions drawings", async () => {
  // Live results on 13 December 2026, shortened: research chose "Oceans of Wisdom", because "a woodblock
  // print" did not read as an artwork while the series' lead mentions "preparatory drawings".
  const intros: Record<string, string> = {
    "Hokusai": "Katsushika Hokusai (c. 31 October 1760 – 10 May 1849) was a Japanese ukiyo-e artist of the Edo period, active as a painter and printmaker. His woodblock print series Thirty-Six Views of Mount Fuji includes the iconic print The Great Wave off Kanagawa.",
    "Katsushika Ōi": "Katsushika Ōi (c. 1800 – c. 1866) was a Japanese ukiyo-e artist of the early 19th century Edo period. She was a daughter of Hokusai from his second wife.",
    "The Great Wave off Kanagawa": "The Great Wave off Kanagawa (Japanese: 神奈川沖浪裏, Hepburn: Kanagawa-oki Nami Ura) is a woodblock print by the Japanese ukiyo-e artist Hokusai (1760–1849), created in late 1831 during the Edo period of Japanese history. The print depicts three boats moving through a storm-tossed sea, with a large, cresting wave forming a spiral in the centre over the boats and Mount Fuji in the background.",
    "A Sudden Gust of Wind (after Hokusai)": "A Sudden Gust of Wind (after Hokusai) is a color photograph made by Jeff Wall in 1993. The large photograph is a rework version of the woodcut Yejiri Station, Province of Suruga (c. 1832) by Japanese artist Katsushika Hokusai.",
    "Miss Hokusai": "Miss Hokusai is a Japanese historical manga series written and illustrated by Hinako Sugiura, telling the story of Katsushika Ōi who worked in the shadow of her father Hokusai.",
    "Oceans of Wisdom": "Oceans of Wisdom (Japanese: Chie no umi) is a chūban yoko-e (19 × 25.4 cm) sized woodblock print series by the Japanese artist Hokusai. The ten fishing-themed prints comprise one of Hokusai's rarest sets. Published by Moriya Jihei, it seems to have been issued around 1832–1834 and publication of the prints ceased abruptly. Some preparatory drawings are extant for prints that were never made.",
    "Thirty-six Views of Mount Fuji": "Thirty-six Views of Mount Fuji is a series of landscape prints by the Japanese ukiyo-e artist Hokusai (1760–1849). The series depicts Mount Fuji from different locations and in various seasons and weather conditions.",
    "Our Huge Adventure": "Little Einsteins: Our Huge Adventure is a 2005 American live action/animated musical science fantasy adventure film produced by The Baby Einstein Company and Curious Pictures.",
  };
  const titleQuery = "\"The Great Wave off Kanagawa\" Katsushika Hokusai";
  const query: WikiQuery = async (params) => {
    if (params.list === "search") return { query: { search: (params.srsearch === titleQuery
      ? ["The Great Wave off Kanagawa", "Hokusai", "Oceans of Wisdom", "Thirty-six Views of Mount Fuji", "Our Huge Adventure"]
      : ["Hokusai", "Katsushika Ōi", "The Great Wave off Kanagawa", "A Sudden Gust of Wind (after Hokusai)", "Miss Hokusai"]).map(title => ({ title })) } };
    const titles = String(params.titles).split("|");
    return { query: { pages: Object.fromEntries(titles.map((title, index) => [String(index), { title, extract: intros[title] || "" }])) } };
  };
  const research = await collectWikipediaResearch("Katsushika Hokusai", "The Great Wave off Kanagawa", query);
  assert.deepEqual(research.sources.map(source => [source.role, source.title]), [["artwork", "The Great Wave off Kanagawa"], ["artist", "Hokusai"]]);
  // The print media are artwork cues in their own right.
  const print = (lead: string) => scoreArtworkCandidate({ title: "Fine Wind, Clear Morning", query: "q", rank: 0, intro: lead }, "Katsushika Hokusai", "Fine Wind, Clear Morning", "q");
  for (const lead of ["Fine Wind, Clear Morning is a woodcut by Hokusai.", "Fine Wind, Clear Morning is an ukiyo-e by Hokusai.", "Fine Wind, Clear Morning is a colour lithograph after Hokusai."]) {
    assert.ok((print(lead) ?? 0) > 0, lead);
  }
  // A photograph that reworks a woodcut names the woodcut, but is a work in another medium.
  const yejiriQuery = "\"Yejiri Station, Province of Suruga\" Katsushika Hokusai";
  assert.equal(scoreArtworkCandidate({ title: "A Sudden Gust of Wind (after Hokusai)", query: yejiriQuery, rank: 0, intro: intros["A Sudden Gust of Wind (after Hokusai)"] },
    "Katsushika Hokusai", "Yejiri Station, Province of Suruga", yejiriQuery), null);
});

test("a short article whose story sits under an unusual heading keeps it", () => {
  // Beata Beatrix on Wikipedia (2 December 2026), shortened: its story is under "Painting".
  const article = "Beata Beatrix is a painting by Dante Gabriel Rossetti.\n\n\n== Painting ==\nRossetti modelled Beatrice after his deceased wife, Elizabeth Siddal. The white poppy represents laudanum, the means of her death.\n\n\n== References ==\nReference list.";
  const extract = storyExtract(article);
  assert.match(extract, /white poppy represents laudanum/);
  assert.doesNotMatch(extract, /Reference list/);
});

test("the story extract keeps whole sentences within its limit", () => {
  const extract = storyExtract(MAJOR_FULL, 300);
  assert.ok(extract.length <= 300);
  assert.match(extract, /[.!?]$/);
  assert.equal(storyExtract(""), "");
});
