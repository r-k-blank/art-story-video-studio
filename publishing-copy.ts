const text = { type: "string" };
export const publishingSchema = {
  type: "object", properties: {
    title: text,
    title_alternatives: { type: "array", minItems: 2, maxItems: 2, items: text },
    description: text,
    hashtags: { type: "array", minItems: 3, maxItems: 5, items: text },
  }, required: ["title", "title_alternatives", "description", "hashtags"],
};

export function publishingInstructions(): string {
  return `PUBLISHING COPY — English, plain text without Markdown, for a short vertical art video (YouTube Shorts, Instagram Reels, TikTok). Write for a curious viewer scrolling past who does not know the painting yet.
TITLE (title plus two title_alternatives, three genuinely different angles):
- Lead with the most intriguing concrete idea of THIS video, a tension, gesture, reversal or true surprising circumstance, inside the first 40 characters, which is what a phone shows.
- One clear idea in natural sentence case, 30–70 characters (never over 90). A strong verb beats a string of nouns or the formula "X beside Y".
- The three angles: the story or tension; the visual detail; a searchable one naming the artwork or the artist together with the idea. Put the strongest in title. At least one of the three names the artwork or the artist.
- A question is allowed only if the video answers it.
- Never: clickbait ("you won't believe", "shocking", "insane"), fake secrets or mysteries, ALL CAPS, emoji, hashtags, quotation marks around the whole title, empty praise ("a timeless masterpiece", "stunning").
- Test: would this title fit a hundred other paintings? Then make it more specific.
DESCRIPTION (45–90 words in 2–3 short paragraphs):
- The first line, under 125 characters, is a second hook: a concrete observation or tension from the narration, not a repeat of the title. Never open with "Discover", "Explore", "Dive into", "Join us", "In this video", "Did you know" or "Have you ever".
- Then one or two visible details and the reason to look closer, in a warm documentary voice.
- A short final line identifies the work: artwork title and artist, plus the year or the museum only when the narration or supplied facts state them.
- Optionally one specific question that invites a real answer about the painting. No requests to like, follow, subscribe or comment.
- No hashtags, links, emoji, invented dates, identities, intentions, quotations, sources, credits or ownership claims. Never rename an object or invent its purpose to sharpen the hook; describe genuine uncertainty as the broader visible action, without hedging the supplied artwork title or artist.
HASHTAGS (3–5, supplied without #, spaces or punctuation; readable CamelCase, letters in names preserved):
- One for the artist's name (for example ClaudeMonet), one for the artwork or its main subject, one for a movement, period or theme only when it is supported, and at most two broad discovery tags such as ArtHistory or Painting.
- No reach bait (FYP, Viral, Trending, ForYou) and no near-duplicates.
Before returning, check: every claim is supported by the supplied narration and context; the title, the first line of the description and the video promise the same story.`;
}

export function normalizeHashtags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()
    .replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, ""))
    .filter((tag) => {
      const key = tag.toLocaleLowerCase("en-US");
      if (!tag || seen.has(key)) return false;
      seen.add(key); return true;
    });
}

export function normalizePublishingCopy(value: any): any {
  const title = typeof value?.title === "string" ? value.title.trim() : "";
  const alternatives = Array.isArray(value?.title_alternatives) ? value.title_alternatives : [];
  const seen = new Set([title.toLocaleLowerCase("en-US")]);
  return {
    title,
    title_alternatives: alternatives.filter((item: any) => typeof item === "string").map((item: string) => item.trim()).filter((item: string) => {
      const key = item.toLocaleLowerCase("en-US");
      if (!item || seen.has(key)) return false;
      seen.add(key); return true;
    }).slice(0, 2),
    description: typeof value?.description === "string" ? value.description.trim() : "",
    hashtags: normalizeHashtags(value?.hashtags),
  };
}

const fold = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase("en-US");
// Words that do not identify an artist or an artwork on their own.
const NAME_FILLER = new Set(["sir", "the", "elder", "younger", "de", "da", "di", "del", "della", "van", "von", "der", "den", "la", "le", "du", "of", "and",
  "ii", "iii", "jr", "sr", "attributed", "workshop", "school", "circle", "follower", "unknown", "anonymous", "artist", "master", "studio",
  "with", "from", "for", "his", "her", "its", "not", "did", "him", "untitled", "portrait", "painting", "study",
  "they", "them", "their", "there", "this", "that", "what", "when", "where", "who", "why", "how", "was", "were", "are", "has", "had", "have",
  "one", "two", "all", "into", "onto", "upon", "over", "under", "after", "before", "our", "your"]);
const nameTokens = (value: unknown) => (fold(value).match(/\p{L}+/gu) || []).filter(word => word.length >= 3 && !NAME_FILLER.has(word));
const CLICKBAIT = /\b(you won'?t believe|shocking|insane|mind[- ]?blowing|jaw[- ]?dropping)\b/i;
const WEAK_OPENING = /^\W*(discover|explore|dive into|join us|in this video|did you know|have you ever|welcome)\b/i;
const CALL_TO_ACTION = /\b(like and (share|subscribe)|subscribe|follow (us|me|for more)|hit the bell|comment below|let (me|us) know in the comments)\b/i;
const EMOJI = /\p{Extended_Pictographic}/u;

/** Format and honesty checks, not a claim that a title is artistically effective.
 * With the artwork context they also require a searchable title and an artist tag.
 */
export function publishingIssues(value: any, context: { artist?: unknown; artwork_title?: unknown } = {}): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["Publishing copy must be an object"];
  const issues: string[] = [];
  if (typeof value.title !== "string" || !value.title.trim() || value.title.trim().length > 90) issues.push("title must contain 1–90 characters");
  if (typeof value.description !== "string" || !value.description.trim() || value.description.length > 1200) issues.push("description must contain 1–1200 characters");
  if (!Array.isArray(value.title_alternatives) || value.title_alternatives.length !== 2 || value.title_alternatives.some((title: any) => typeof title !== "string" || !title.trim() || title.trim().length > 90)
    || normalizePublishingCopy(value).title_alternatives.length !== 2) issues.push("title_alternatives must contain two distinct titles different from title, each at most 90 characters");
  const tags = normalizeHashtags(value.hashtags);
  if (!Array.isArray(value.hashtags) || value.hashtags.some((tag: any) => typeof tag !== "string") || tags.length < 3 || tags.length > 5) issues.push("hashtags must contain 3–5 distinct relevant tags");
  if (tags.some((tag) => /^(fyp|viral|trending|foryou|foryoupage|explorepage)$/i.test(tag))) issues.push("hashtags must not include generic reach bait");
  const titles = [value.title, ...(Array.isArray(value.title_alternatives) ? value.title_alternatives : [])].filter((title): title is string => typeof title === "string");
  if (titles.some(title => title.includes("#") || EMOJI.test(title))) issues.push("titles must not contain hashtags or emoji");
  if (titles.some(title => CLICKBAIT.test(title))) issues.push("titles must not use clickbait wording such as \"you won't believe\" or \"shocking\"");
  if (titles.some(title => /\p{Lu}{3,}(\s+\p{Lu}{3,}){2,}/u.test(title))) issues.push("titles must use sentence case, not ALL CAPS");
  if (typeof value.description === "string" && value.description.trim()) {
    const description = value.description.trim(), words = description.split(/\s+/).length;
    if (words < 25 || words > 130) issues.push(`description must contain about 45–90 words (it has ${words})`);
    if (WEAK_OPENING.test(description)) issues.push("description must open with a concrete observation, not \"Discover\", \"Explore\", \"Dive into\" or \"In this video\"");
    if (/#\p{L}/u.test(description) || /\bhttps?:\/\/|\bwww\./i.test(description) || EMOJI.test(description)) issues.push("description must not contain hashtags, links or emoji");
    if (CALL_TO_ACTION.test(description)) issues.push("description must not ask viewers to like, follow, subscribe or comment");
  }
  const artist = nameTokens(context.artist), artwork = nameTokens(context.artwork_title);
  if (artist.length && tags.length && !tags.some(tag => artist.some(name => fold(tag).includes(name)))) issues.push("hashtags must include one tag for the artist's name");
  if ((artist.length || artwork.length) && titles.length && !titles.some(title => [...artist, ...artwork].some(name => fold(title).includes(name)))) issues.push("one of the three titles must name the artwork or the artist");
  return issues;
}
