const text = { type: "string" };
export const publishingSchema = {
  type: "object", properties: {
    title: text,
    title_alternatives: { type: "array", minItems: 2, maxItems: 2, items: text },
    description: text,
    hashtags: { type: "array", minItems: 4, maxItems: 6, items: text },
  }, required: ["title", "title_alternatives", "description", "hashtags"],
};

export function publishingInstructions(): string {
  return `PUBLISHING COPY — English, plain text without Markdown, for a short art documentary. Write for a curious viewer who does not yet know the painting.
TITLE: Choose one strong, natural title and two genuinely different alternatives (title_alternatives). Lead with a specific human tension, gesture, contrast or visual detail that the narration actually explores. The strongest title should make the viewer want to understand that tension, not merely list what is in the picture. One clear idea per title; aim for 35–65 characters, never exceed 90. The three angles should differ: emotional/story-led, detail-led, and artwork-led/searchable. Assign the strongest to title. Use sentence case, everyday words and clean, natural English. Avoid stiff catalogue phrasing, ambiguous spatial descriptions and poetic filler. Include the artwork or artist in at least one option when it fits; never force both into every title. No emoji, hashtags, ALL CAPS, vague 'A timeless masterpiece', fake secrets, invented drama or 'You won't believe' bait. A question must have a meaningful answer in this video.
DESCRIPTION: 45–90 words in 2–3 short paragraphs. The first sentence must earn attention with a concrete observation or tension from THIS narration, rather than repeat the title or say 'Discover/Explore/Dive into'. Develop that idea with one or two visible details and a reason to look closer. Identify the supplied artwork and artist naturally or on a short separate line. End with one specific, thoughtful question only if it adds something; no generic requests to like, subscribe or comment. Keep an elegant, warm documentary voice. Do not invent dates, identities, intentions, interpretations presented as fact, quotations, sources, links, credits or ownership claims. Never rename an object or invent its purpose to strengthen a hook. Preserve genuine uncertainty by describing the broader visible action, rather than awkward lists of guesses; do not hedge the supplied artwork title or artist name. Do not append hashtags to the description.
HASHTAGS: 4–6 distinct, directly relevant tags, supplied without '#', spaces or punctuation. Prefer one artist tag, one artwork/subject tag, one supported movement/period or theme, and one or two art discovery tags. Use readable CamelCase where helpful; preserve letters in names. Do not guess a movement. Avoid redundant variants and irrelevant reach tags such as FYP, Viral, Trending or ForYou.
Write the lead title as a thought with tension, not a static museum caption. Prefer a strong verb or a meaningful question over a string of nouns or the formula 'X beside Y'.
Before returning, check: would this title still fit hundreds of other paintings? If yes, make it more specific. Does the video deliver the promise? Is every factual claim supported by the supplied narration and context? Make the copy inviting without exaggerating.`;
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

// These are format checks, not a claim that a title is artistically effective.
export function publishingIssues(value: any): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["Publishing copy must be an object"];
  const issues: string[] = [];
  if (typeof value.title !== "string" || !value.title.trim() || value.title.trim().length > 90) issues.push("title must contain 1–90 characters");
  if (typeof value.description !== "string" || !value.description.trim() || value.description.length > 1200) issues.push("description must contain 1–1200 characters");
  if (!Array.isArray(value.title_alternatives) || value.title_alternatives.length !== 2 || value.title_alternatives.some((title: any) => typeof title !== "string" || !title.trim() || title.trim().length > 90)
    || normalizePublishingCopy(value).title_alternatives.length !== 2) issues.push("title_alternatives must contain two distinct titles different from title, each at most 90 characters");
  if (!Array.isArray(value.hashtags) || value.hashtags.some((tag: any) => typeof tag !== "string") || normalizeHashtags(value.hashtags).length < 4 || normalizeHashtags(value.hashtags).length > 6) issues.push("hashtags must contain 4–6 distinct relevant tags");
  if (normalizeHashtags(value.hashtags).some((tag) => /^(fyp|viral|trending|foryou|foryoupage|explorepage)$/i.test(tag))) issues.push("hashtags must not include generic reach bait");
  return issues;
}
