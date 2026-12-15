/** Wikipedia research for one artwork: choose the article about the painting by
 * its content and keep the parts that tell its story. The HTTP transport is
 * injected (server.ts supplies it; tests supply recorded responses). */

/** `fromArtist` stays true for a page the artist search returned, even when the exact-title search also returned it. */
export type WikiCandidate = { title: string; query: string; rank: number; intro?: string; fromArtist?: boolean };

// Lists, year pages and portals never describe one painting.
const NON_ARTICLE = /^(list of |lists of |category:|portal:|template:|timeline of )|\bin \d{3,4}$|^\d{3,4}s? in /i;
// Plurals and hyphens count: "three 1851 oil-on-canvas paintings" is an artwork article. Prints are
// artworks too: "is a woodblock print by … Hokusai" (without them, a print series that only mentions
// "preparatory drawings" won over The Great Wave off Kanagawa).
const ARTWORK_CUE = /\b(paintings?|painted|oil[- ]on[- ]canvas|on[- ]canvas|on[- ]panel|tempera|fresco(?:e?s)?|watercolou?rs?|gouache|triptychs?|diptychs?|altarpieces?|murals?|engravings?|etchings?|drawings?|sculptures?|prints?|woodblocks?|woodcuts?|lithographs?|linocuts?|mezzotints?|aquatints?|ukiyo-e)\b/i;
// An article about a work in another medium names the painting it is about ("is a sonnet … the 1851
// painting", "is a color photograph … a rework of the woodcut"), so its defining noun decides. The words
// before that noun are adjectives, never "painting", "by" or "of": "is a painting based on the poem" is
// still an artwork.
const OTHER_WORK_LEAD = /^[^.]{0,300}?\b(?:is|was) an? (?:(?!(?:paintings?|portrait|work|by|of|on|after|from|based|inspired|about|depicting|in|with|and)\b)[\p{L}\p{N}'-]+ ){0,4}?(?:sonnet|poem|ballad|novel|novella|short story|play|opera|ballet|film|song|album|musical|symphony|television|video game|photograph)\b/iu;
// A biography opens by saying who the person was ("was a French painter and lithographer"). The words
// between "was a" and "painter" are adjectives, never "painting", "by" or "of": "is a painting by the
// French painter" is an artwork.
const BIOGRAPHY_LEAD = /^[^.]{0,400}?\b(?:was|is) an? (?:(?!(?:painting|portrait|work|by|of)\b)[\p{L}'-]+ ){0,6}?(?:painter|artist|sculptor|printmaker|lithographer|engraver|illustrator|draughtsman)\b/iu;
const STOP = new Set(["the", "a", "an", "of", "in", "on", "at", "and", "with", "for", "to", "from", "by", "his", "her", "its"]);

const fold = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const words = (value: unknown): string[] => fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];

/** The artist's surname: the last word of at least three letters. */
export function artistSurname(artist: string): string {
  const parts = words(artist).filter(word => word.length >= 3);
  return parts.at(-1) || "";
}

export function isNonArticle(title: string, intro = ""): boolean {
  return NON_ARTICLE.test(title.trim()) || /\bmay (also )?refer to\b/i.test(intro.slice(0, 300));
}

/** Score a candidate as the article about this artwork, or null when it is not one.
 * It must read as an artwork in its opening and name the artist. Candidates from
 * the title search (which matched the supplied title in the article text) and
 * title-word overlap rank higher; search rank breaks ties. */
export function scoreArtworkCandidate(candidate: WikiCandidate, artist: string, artworkTitle: string, titleQuery: string, artistArticle = ""): number | null {
  const intro = candidate.intro || "";
  if (!intro || isNonArticle(candidate.title, intro) || fold(candidate.title) === fold(artistArticle)) return null;
  // The artist's own article names the painting ("His best-known painting is …") but is not about it.
  if (words(candidate.title).join(" ") === words(artist).join(" ") || BIOGRAPHY_LEAD.test(intro) || OTHER_WORK_LEAD.test(intro)) return null;
  const lead = intro.slice(0, 450);
  if (!ARTWORK_CUE.test(lead)) return null;
  const surname = artistSurname(artist);
  if (surname && !words(intro).includes(surname)) return null;
  const titleWords = new Set(words(artworkTitle).filter(word => word.length > 2 && !STOP.has(word)));
  const seen = new Set([...words(candidate.title), ...words(lead)]);
  const overlap = [...titleWords].filter(word => seen.has(word)).length;
  // The exact-title search only returns articles containing the supplied title.
  // Any other candidate (another painting by the same artist) must share at
  // least half of the title's meaningful words.
  if (candidate.query !== titleQuery && overlap < Math.max(1, Math.ceil(titleWords.size / 2))) return null;
  // An article titled exactly like the artwork outranks pages that only mention it. A disambiguation in
  // brackets must name the painting or its artist ("Ophelia (Millais)"), never a film or a novel.
  const bracket = /\s*\(([^)]*)\)\s*$/.exec(candidate.title)?.[1];
  const titled = words(artworkTitle).length > 0 && words(candidate.title.replace(/\s*\([^)]*\)\s*$/, "")).join(" ") === words(artworkTitle).join(" ")
    && (bracket === undefined || /painting/i.test(bracket) || (!!surname && words(bracket).includes(surname)));
  return (candidate.query === titleQuery ? 6 : 0) + Math.min(4, overlap) * 2 + Math.max(0, 5 - candidate.rank)
    + (fold(intro).includes(fold(artworkTitle).trim()) && artworkTitle.trim() ? 4 : 0) + (titled ? 8 : 0);
}

export function pickArtworkArticle(candidates: WikiCandidate[], artist: string, artworkTitle: string, titleQuery: string, artistArticle = ""): WikiCandidate | null {
  let best: WikiCandidate | null = null, bestScore = -Infinity;
  for (const candidate of candidates) {
    const score = scoreArtworkCandidate(candidate, artist, artworkTitle, titleQuery, artistArticle);
    if (score !== null && score > bestScore) { best = candidate; bestScore = score; }
  }
  return best;
}

/** The artist's own article: the first search result titled like the artist, else the first real article. */
export function pickArtistArticle(candidates: WikiCandidate[], artist: string): WikiCandidate | null {
  const usable = candidates.filter(candidate => !isNonArticle(candidate.title, candidate.intro || ""));
  const target = words(artist).join(" ");
  return usable.find(candidate => words(candidate.title).join(" ") === target)
    || usable.find(candidate => words(candidate.title).includes(artistSurname(artist)))
    || usable[0] || null;
}

const STORY_HEADING = /description|plot|composition|subject|scene|character|iconograph|interpretation|analysis|symbol|meaning|content|narrative|depiction/i;
const CONTEXT_HEADING = /history|background|creation|context|origin/i;
const SKIP_HEADING = /reference|bibliograph|external|notes?$|see also|further|source|provenance|reproduction|stud(y|ies)|sketch|gallery|exhibition|copies|version|legacy|in popular culture/i;

/** Cut at the last sentence end before the limit. */
export function clipToSentence(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const end = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "), slice.lastIndexOf(".\n"));
  return (end > max * .5 ? slice.slice(0, end + 1) : slice).trim();
}

/** A source extract that leads with the story. Identification first (what and
 * by whom), then the sections that describe the scene and its meaning, then the
 * rest of the introduction and the history, up to `max` characters. A reader
 * capped at the first few thousand characters still gets the story. */
export function storyExtract(fullText: string, max = 6000): string {
  const blocks = String(fullText || "").split(/\n(?=={2,}\s*[^=\n]+?\s*={2,}\s*\n?)/);
  const intro = (blocks.shift() || "").trim();
  const sections = blocks.map(block => {
    const heading = block.match(/^={2,}\s*([^=\n]+?)\s*={2,}/)?.[1] || "";
    return { heading, body: block.replace(/^={2,}[^\n]*\n?/, "").replace(/^={2,}[^\n]*$/gm, "").trim() };
  }).filter(section => section.body && !SKIP_HEADING.test(section.heading));
  const identification = clipToSentence(intro, 600);
  const restOfIntro = intro.slice(identification.length).trim();
  const story = sections.filter(section => STORY_HEADING.test(section.heading)).map(section => section.body);
  const context = sections.filter(section => !STORY_HEADING.test(section.heading) && CONTEXT_HEADING.test(section.heading)).map(section => section.body);
  // Sections with other headings ("Painting" in a short article) follow while the budget lasts, so an article
  // whose story sits under an unusual heading is not reduced to its first sentence.
  const other = sections.filter(section => !STORY_HEADING.test(section.heading) && !CONTEXT_HEADING.test(section.heading)).map(section => section.body);
  return clipToSentence([identification, ...story, restOfIntro, ...context, ...other].filter(Boolean).join("\n\n"), max);
}

export type WikiQuery = (params: Record<string, string>) => Promise<any>;
/** `full_text` is the whole artwork article: never sent to a model as a whole, only searched for the
 * sentences the editor's directives point at (see `withEditorFocus` in story-director.ts). */
export type ResearchSource = { title: string; url: string; summary: string; query: string; role: "artwork" | "artist"; full_text?: string };
export const FULL_TEXT_CHARACTERS = 100000;
export const wikipediaUrl = (title: string) => `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
export function cleanWikipediaText(text: string): string {
  if (!text) return "";
  return text.replace(/\[(?:\d+(?:[?, -]\d+)*|citation needed|note [^\]]+)\]/gi, "").replace(/\s+/g, " ").trim();
}

/** Wikipedia research for one artwork. `query` performs one API request (the
 * transport stays outside, so tests can supply recorded responses). */
export async function collectWikipediaResearch(artist: string, artworkTitle: string, query: WikiQuery) {
  const title = (artworkTitle || "").trim();
  const titleQuery = title ? `"${title}" ${artist}` : "";
  const queries = [artist, ...(titleQuery ? [titleQuery] : [])];
  const errors: string[] = [];
  const warnings: string[] = [];
  const candidates: WikiCandidate[] = [];

  const search = async (term: string) => {
    try {
      const results: any[] = (await query({ action: "query", list: "search", srsearch: term, srlimit: "5" }))?.query?.search || [];
      if (!results.length) errors.push(`No English Wikipedia result for: ${term}`);
      for (const [rank, result] of results.entries()) {
        const existing = candidates.find(candidate => candidate.title === result.title);
        if (!existing) candidates.push({ title: String(result.title), query: term, rank, fromArtist: term === artist });
        // A page the exact-title search also returns keeps that stronger provenance,
        // and stays a candidate for the artist's own article.
        else if (term === titleQuery) { existing.query = term; existing.rank = rank; }
      }
      return results.length;
    } catch (err: any) {
      errors.push(`Could not search Wikipedia for '${term}': ${err.message}`);
      return 0;
    }
  };
  await search(artist);
  if (titleQuery && !(await search(titleQuery))) {
    // Translated titles rarely match exactly; a looser search still finds the article.
    const looseQuery = `${title} ${artist} painting`;
    queries.push(looseQuery);
    await search(looseQuery);
  }

  // One request returns the introductions of every candidate (at most 20).
  if (candidates.length) {
    try {
      const data = await query({ action: "query", prop: "extracts", exintro: "1", explaintext: "1", exlimit: "max", redirects: "1",
        titles: candidates.slice(0, 20).map(candidate => candidate.title).join("|") });
      const renamed = new Map<string, string>([...(data?.query?.normalized || []), ...(data?.query?.redirects || [])].map((entry: any) => [entry.from, entry.to]));
      const intros = new Map<string, string>(Object.values(data?.query?.pages || {}).map((page: any) => [page.title, String(page.extract || "")]));
      for (const candidate of candidates) {
        const resolved = renamed.get(candidate.title) || candidate.title;
        candidate.intro = intros.get(resolved) ?? intros.get(renamed.get(resolved) || "") ?? "";
        candidate.title = resolved;
      }
    } catch (err: any) {
      errors.push(`Could not read Wikipedia introductions: ${err.message}`);
    }
  }

  const sources: ResearchSource[] = [];
  const artistArticle = pickArtistArticle(candidates.filter(candidate => candidate.fromArtist), artist);
  const artwork = title ? pickArtworkArticle(candidates, artist, title, titleQuery, artistArticle?.title) : null;
  if (artwork) {
    try {
      const page = Object.values((await query({ action: "query", prop: "extracts", explaintext: "1", redirects: "1", titles: artwork.title }))?.query?.pages || {})[0] as any;
      const article = String(page?.extract || artwork.intro || "");
      const summary = cleanWikipediaText(storyExtract(article, 6000));
      const full = cleanWikipediaText(article.replace(/\n={2,}[^=\n]*?(references|notes|citations|bibliography|external links|further reading|see also)[^=\n]*={2,}[\s\S]*$/i, "")).slice(0, FULL_TEXT_CHARACTERS);
      if (summary) sources.push({ title: page?.title || artwork.title, url: wikipediaUrl(page?.title || artwork.title), summary, query: artwork.query, role: "artwork",
        ...(full.length > summary.length ? { full_text: full } : {}) });
    } catch (err: any) {
      errors.push(`Could not read the Wikipedia article '${artwork.title}': ${err.message}`);
    }
  }
  if (artistArticle?.intro) {
    const summary = cleanWikipediaText(artistArticle.intro).slice(0, 5000);
    if (summary) sources.push({ title: artistArticle.title, url: wikipediaUrl(artistArticle.title), summary, query: artist, role: "artist" });
  }
  if (title && !sources.some(source => source.role === "artwork")) {
    warnings.push("No Wikipedia article about this specific artwork was found, so its story is not sourced. Add a museum or catalogue extract under “Review and edit research sources” before writing the script.");
  }

  return {
    provider: "English Wikipedia / Wikimedia",
    method: "Search, then the article whose opening describes this artwork and names the artist; its description sections come first. Review every claim before publishing.",
    sources,
    errors,
    warnings,
    candidates: candidates.map(({ title: candidateTitle, query }) => ({ title: candidateTitle, url: wikipediaUrl(candidateTitle), query })),
    search_urls: queries.map((q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`),
  };
}
