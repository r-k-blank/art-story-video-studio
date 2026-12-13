/** Editorial craft shared by the content prompts (hooks, narration, publishing)
 * and the local checks that send a weak response back for one correction.
 * Prompts say what good looks like; checks catch only clear, mechanical faults.
 */
import { directiveNarrationIssues, directivesBlock, parseEditorialDirectives, type DirectiveSource, type EditorialDirectives } from "./editorial-directives.js";

/** Median speaking rate of the real voice-overs made in this Studio: 2.52 words
 * per second over 32 projects (the native MyVoice take measured 2.72). Scripts
 * target it so the voice fills the requested duration instead of falling short.
 */
export const NARRATION_WORDS_PER_SECOND = 2.5;
const WORD_RATE_RANGE = { minimum: 2.0, maximum: 2.9 } as const;
export function narrationWordTarget(seconds: number) {
  return { target: Math.round(seconds * NARRATION_WORDS_PER_SECOND),
    minimum: Math.floor(seconds * WORD_RATE_RANGE.minimum), maximum: Math.ceil(seconds * WORD_RATE_RANGE.maximum) };
}

export const HOOK_FAMILIES = ["historical_context", "detail_reveal", "relationship", "contrast", "viewer_challenge"] as const;
export type HookFamily = typeof HOOK_FAMILIES[number];

export const SPOKEN_STYLE = `- Short sentences: mostly 6 to 16 words, never more than 30. Mix lengths; a short sentence after a long one lands harder.
- Present tense, active verbs, concrete nouns. Say what is visible with confidence; keep "seems", "perhaps" and "as if" for genuine interpretation, at most twice in the whole script.
- Talk to the viewer sparingly ("look at", "now follow"), at most three times.
- Plain words instead of art jargon. If a source uses an unfamiliar term, explain it only with what the supplied sources say about it, or let the story show it ("a man back from exile"); never define it from general knowledge.
- Name people and things the way a viewer would see them: "the man in the doorway", not "the arriving figure".
- Written for a voice and for captions: no parentheses, brackets, slashes, ampersands, percent signs or abbreviations such as e.g., etc. or c.; years as four digits and ranges as "from 1884 to 1888"; spell out small numbers.
- Never say production words: hook, reward, payoff, beat, region, evidence, central question.`;

export const HOOK_CRAFT = `WHAT A STRONG HOOK SOUNDS LIKE
- First sentence: 6 to 14 words that work on their own and name something concrete the first frame shows. An optional second short sentence sharpens the question. 6 to 24 words in total.
- Specific to this painting: if the line could open a video about a hundred other paintings, rewrite it.
- It opens one question that the video will answer, and the ending must answer exactly that question.
- Plain spoken English, present tense, active verbs, confident about what is visible.
Weak → strong (the pattern only; never reuse the wording):
- "This painting shows a family in a room." → "Nobody in this room expected the man in the doorway."
- "Notice the interesting details in this portrait." → "Her brush is raised, but the canvas is turned away from us."
- "Did you know this painting has a hidden meaning?" → "Two legs are disappearing into the sea, and no one looks up."
AVOID: greetings; "Did you know", "Have you ever", "In this video", "Let's", "Welcome", "Look closely"; opening with the artist's name or a date; "masterpiece", "stunning", "you won't believe"; "secret", "mystery", "hidden meaning" or "nobody notices" unless a source says so; lists of objects; art jargon; semicolons; hedges such as "seems to" or "perhaps" for things that are plainly visible.`;

export const EVIDENCE_RULES = `EVIDENCE RULES
- Facts, names, dates, identities and events come only from claims with state "supported" or from exact quotes of the source extracts. Copy each quote word for word into source_refs, and never make a quote say more than it does.
- Keep the sources' own wording for who and what: no definitions of terms, no added labels or qualifiers (political, secret, famous, first) and no background from general knowledge that the evidence does not state.
- Visual observations describe what is visible; on their own they never establish who someone is, a date or a motive.
- An interpretation is framed as a reading ("as if", "it feels like").
- Never invent restoration, painting footage, biography, dialogue, thoughts, motives, hidden objects or events beyond the depicted moment.`;

type Episode = { title?: string; opening?: string; format?: string };
/** The editor's own instructions for this project. They shape focus and tone; the
 * directives among them (Hook:, Ending:, Avoid:, Include:) are listed first as checked requirements. */
export function editorialNotesBlock(notes: unknown, options: { directives?: boolean; sources?: DirectiveSource[] } = {}): string {
  const text = typeof notes === "string" ? notes.trim().slice(0, 4000) : "";
  const directives = options.directives === false ? "" : editorDirectivesBlock(notes, options.sources);
  return text ? `${directives}\nEDITORIAL NOTES FROM THE EDITOR (follow them for focus, tone and wording; when they list facts or a story order, cover those facts in that order wherever the evidence supports them, and drop a weaker detail of your own before dropping one of theirs; they never override the evidence rules):\n${text}\n` : "";
}
/** The editor's directives as mandatory requirements; an exact hook that fails the hook checks becomes a direction. */
export function editorDirectivesBlock(notes: unknown, sources?: DirectiveSource[]): string {
  const directives = parseEditorialDirectives(notes);
  return directivesBlock(directives, editorHookUsable(directives), sources);
}
/** An exact editor hook is enforced word for word only when it passes the hook checks itself. */
export function editorHookUsable(directives: EditorialDirectives): boolean {
  return Boolean(directives.hook?.exact && hookTextIssues(directives.hook.text).length === 0);
}
/** The editor's wishes a narration misses (hook, exact ending, included facts): asked for in the one
 * repair request and reported if still missed, never a reason to fail the draft. Avoided words stay in narrationIssues. */
export function narrationPreferences(script: unknown, options: { directives?: EditorialDirectives; requireHook?: boolean; sources?: DirectiveSource[] } = {}): string[] {
  if (!options.directives || typeof script !== "string") return [];
  return directiveNarrationIssues(script, options.directives, { requireHook: options.requireHook, hookIsUsable: editorHookUsable(options.directives), sources: options.sources }).preferred.map(miss => miss.issue);
}
/** Recent openings and titles of other projects, so the channel does not repeat one formula. */
export function recentEpisodesBlock(episodes: unknown): string {
  const rows = (Array.isArray(episodes) ? episodes : []).slice(0, 8).map((row: Episode) => [row?.title, row?.opening, row?.format ? `format: ${row.format}` : null]
    .filter(value => typeof value === "string" && value.trim()).map(value => String(value).trim().slice(0, 200)).join(" — ")).filter(Boolean);
  return rows.length ? `\nRECENT EPISODES ON THIS CHANNEL (do not reuse their openings, sentence patterns or title formulas):\n${rows.map(row => `- ${row}`).join("\n")}\n` : "";
}

/** The editor asked for a sign-off or call to action in the notes. */
export function notesAllowCallToAction(notes: unknown): boolean {
  return typeof notes === "string" && /\b(follow|subscribe|sign[- ]?off|call to action|cta|like and)\b/i.test(notes);
}

const GENERIC_OPENING = /^\W*(did you know|have you ever|ever wondered|in this video|today,? we|welcome|let'?s|this is a painting|this painting (is|was) (painted|created|made))\b/i;
const CLICKBAIT = /\b(you won'?t believe|mind[- ]?blowing|jaw[- ]?dropping|shocking|insane)\b/i;
const CALL_TO_ACTION = /\b(follow (us|me|for more)|subscribe|like and (share|subscribe)|smash (that|the)|hit the bell|comment below|let (me|us) know in the comments)\b/i;
const PRODUCTION_WORDS = /\bthe (hook|reward|payoff|central question)\b|\b(beat|region)[\s_-]?\d+\b|\bregion[-_][a-z0-9_-]+\b/i;
// Spoken text tells the story; it never talks about the research behind it.
const SOURCE_TALK = /\b(supplied|provided|available|given|my|our) (sources?|evidence|extracts?)\b|\b(the|these) (sources?|evidence|extracts?) (do|does|did|don't|doesn't|didn't|say|says|show|shows|mention|mentions|support|supports)\b|\bnot (connected|mentioned|supported|documented) (in|by) (the )?(sources?|evidence)\b/i;
const SOURCE_TALK_ISSUE = "Spoken text must never talk about the sources or the evidence; tell the story itself, and leave out what the evidence does not support.";
const HEDGES = /\b(seems?|seemingly|perhaps|maybe|possibly|appears? to|as if)\b/gi;
/** Text that a voice cannot read cleanly, or that captions would show as symbols. */
function speechIssues(text: string): string[] {
  const issues: string[] = [];
  if (/[()[\]{}]/.test(text)) issues.push("remove parentheses and brackets; say it as a sentence");
  if (/[&/\\|%#@]/.test(text)) issues.push("write out symbols such as &, /, % or # in words");
  if (/\d\s*[-–—]\s*\d/.test(text)) issues.push("write number ranges as words, for example \"from 1884 to 1888\"");
  if (/\b(e\.g|i\.e|etc|vs|approx)\.|\bc\.\s?\d{3,4}\b/i.test(text)) issues.push("replace abbreviations such as e.g., etc. or c. with full words");
  if (/\p{Extended_Pictographic}/u.test(text)) issues.push("remove emoji");
  return issues;
}
export function sentences(text: string): string[] {
  return String(text || "").split(/(?<=[.!?]["'”’)]*)\s+/).map(sentence => sentence.trim()).filter(Boolean);
}
const wordCount = (text: string) => String(text || "").trim().split(/\s+/).filter(Boolean).length;

// A closing disclaimer leaves the viewer without an answer.
const ENDING_DISCLAIMER = /\b(does not prove|doesn'?t prove|cannot (tell|say|prove)|can'?t (tell|say|prove)|we (may|will|can) never know|no one (really )?knows|nobody knows|it is (still )?unclear|remains? (a )?mystery|is left to (our|your) imagination)\b/i;
const FUNCTION_WORDS = new Set(["the", "and", "but", "his", "her", "its", "their", "this", "that", "these", "those", "with", "from", "into", "onto",
  "for", "are", "was", "were", "has", "had", "have", "not", "who", "what", "when", "where", "which", "while", "still", "just", "now", "here", "there", "they", "she", "him", "them"]);
/** Content words, lightly stemmed so "returning" matches "return" and "reacts" matches "reaction". */
function contentWords(text: string): Set<string> {
  const raw = String(text || "").toLowerCase().replace(/[’']s\b/g, "").match(/[a-z]{3,}/g) || [];
  return new Set(raw.filter(word => !FUNCTION_WORDS.has(word)).map(word => word.length > 4 ? word.replace(/(ions?|ing|ed|s)$/, "") : word));
}
/** The ending must say something: no closing disclaimer and no restated earlier
 * line. `ending` is the payoff passage when known; otherwise the last three sentences. */
export function endingIssues(script: string, ending?: string): string[] {
  const all = sentences(script);
  if (all.length < 4) return [];
  const closing = ending?.trim() ? sentences(ending) : all.slice(-3);
  const closingStart = ending?.trim() ? Math.max(0, script.lastIndexOf(ending.trim())) : script.length - all.slice(-3).join(" ").length;
  const earlier = sentences(script.slice(0, closingStart));
  const issues: string[] = [];
  if (closing.some(sentence => ENDING_DISCLAIMER.test(sentence))) issues.push("End on what the evidence shows and what the painting means; a closing disclaimer such as \"does not prove\" or \"we may never know\" is not an ending.");
  for (const sentence of closing) {
    const words = contentWords(sentence);
    if (words.size < 4) continue;
    const repeated = earlier.find(previous => { const prior = contentWords(previous); return [...words].filter(word => prior.has(word)).length / words.size >= .7; });
    if (repeated) { issues.push(`The ending repeats an earlier line ("${sentence.slice(0, 90)}"). Replace it with the painting's main idea or a short line that sends the eye back to the opening image.`); break; }
  }
  return issues;
}

/** Mechanical faults in spoken narration. Each message is phrased for the model's correction. */
export function narrationIssues(script: string, options: { allowCallToAction?: boolean; ending?: string; directives?: EditorialDirectives; requireHook?: boolean; sources?: DirectiveSource[] } = {}): string[] {
  const issues: string[] = [...endingIssues(script, options.ending)];
  if (SOURCE_TALK.test(script)) issues.push(SOURCE_TALK_ISSUE);
  if (options.directives) issues.push(...directiveNarrationIssues(script, options.directives, { requireHook: options.requireHook, hookIsUsable: editorHookUsable(options.directives), sources: options.sources }).required.map(miss => miss.issue));
  if (GENERIC_OPENING.test(script)) issues.push("Open with the concrete hook, not a generic phrase such as \"Did you know\", \"Have you ever\", \"In this video\" or \"Let's\".");
  if (CLICKBAIT.test(script)) issues.push("Remove clickbait wording such as \"you won't believe\" or \"shocking\".");
  if (!options.allowCallToAction && CALL_TO_ACTION.test(script)) issues.push("Remove the call to action (follow, subscribe, like, comment); the editorial notes do not ask for one.");
  if (PRODUCTION_WORDS.test(script)) issues.push("Remove production words from the spoken text (the hook, the reward, the payoff, beat or region labels).");
  for (const issue of speechIssues(script)) issues.push(`For the voice and captions, ${issue}.`);
  const long = sentences(script).filter(sentence => wordCount(sentence) > 30);
  if (long.length) issues.push(`Split ${long.length === 1 ? "a sentence" : `${long.length} sentences`} longer than 30 words into shorter spoken sentences.`);
  if ((script.match(HEDGES) || []).length > 4) issues.push("State what is visible with confidence: use \"seems\", \"perhaps\" or \"as if\" at most twice.");
  return issues;
}

/** Faults in one spoken hook. */
export function hookTextIssues(text: string): string[] {
  const issues: string[] = [];
  const total = wordCount(text), first = wordCount(sentences(text)[0] || "");
  if (total < 6 || total > 24) issues.push("Each hook needs 6 to 24 spoken words.");
  if (first > 16) issues.push("Each hook's first sentence must work on its own in about three seconds (at most 16 words).");
  if (GENERIC_OPENING.test(text)) issues.push("A hook cannot open with a generic phrase such as \"Did you know\", \"Have you ever\" or \"In this video\".");
  if (CLICKBAIT.test(text)) issues.push("Remove clickbait wording from the hooks.");
  if (SOURCE_TALK.test(text)) issues.push(SOURCE_TALK_ISSUE);
  if (PRODUCTION_WORDS.test(text)) issues.push("Spoken hook text must not contain production words or labels such as region IDs; keep the region in opening_region_id.");
  for (const issue of speechIssues(text)) issues.push(`In the hooks, ${issue}.`);
  return issues;
}

// Words that introduce a person ("the painter Rossetti", "his wife Lizzie").
const ROLE_WORDS = new Set(["painter", "artist", "poet", "writer", "wife", "husband", "widow", "fiancee", "fiancée", "lover", "mistress", "muse", "model",
  "sister", "brother", "daughter", "son", "mother", "father", "niece", "nephew", "aunt", "uncle", "cousin", "friend", "rival", "patron", "king", "queen",
  "prince", "princess", "emperor", "empress", "duke", "duchess", "lord", "lady", "saint", "critic", "historian", "scholar", "doctor", "priest", "pope",
  "general", "admiral", "student", "teacher", "pupil", "servant", "maid", "goddess", "god", "hero", "heroine", "dealer", "collector", "merchant",
  "monk", "nun", "friar", "abbot", "bishop", "cardinal", "canon", "governor", "commander", "chamberlain", "infanta", "infante", "count", "countess",
  "baron", "baroness", "marquis", "archduke", "archduchess", "regent"]);
// Common nouns that turn the capitalised word before them into an adjective ("Hieronymite monks", "Brussels' Nassau palace").
const GROUP_NOUNS = new Set(["monks", "nuns", "friars", "priests", "knights", "soldiers", "troops", "painters", "artists", "merchants", "sailors",
  "rulers", "family", "dynasty", "court", "order", "monastery", "convent", "church", "chapel", "cathedral", "palace", "castle", "collection",
  "school", "workshop", "style", "army", "navy", "fleet", "empire", "kingdom", "republic", "museum", "gallery"]);
// Articles that open foreign place names ("El Escorial", "Los Angeles").
const FOREIGN_ARTICLES = /^(?:de|van|von|da|di|del|la|le|el|los|las|les|il|lo)$/i;
// "a young woman, perhaps Anna Landolt" still does not say who she is to the story.
const PLACE_WORDS = new Set(["in", "at", "from", "to", "near", "into", "across", "through", "toward", "towards", "outside", "inside"]);
// After these, a longer name is a place too ("in New York City"); "to", "from" and "through" also lead to people ("sold to Adolf Hitler").
const STATIC_PLACE_WORDS = new Set(["in", "at", "near", "across", "outside", "inside"]);
// A capitalised word after an amount is a currency or a unit ("1.82 million Reichsmark"), not a person. A bare year is not an amount.
const AMOUNT_BEFORE = /(?:\b(?:hundred|thousand|million|billion)|\d+\.\d+|\d{1,3}(?:,\d{3})+)\s+$/i;
// Sentence openers that are capitalised only because they start the sentence.
const LEADING_WORDS = new Set(["then", "but", "and", "so", "later", "here", "there", "when", "while", "after", "before", "now", "perhaps", "maybe",
  "his", "her", "their", "the", "a", "an", "in", "on", "at", "yet", "still", "only", "even", "soon", "once", "today", "years", "decades"]);
// Capitalised words that are not people.
const NOT_NAMES = new Set(["I", "God", "Christ", "Bible", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday", "January", "February",
  "March", "April", "May", "June", "July", "August", "September", "October", "November", "December", "Royal", "Academy", "Museum", "Gallery", "Church",
  "English", "French", "German", "Italian", "Spanish", "Dutch", "Swiss", "Roman", "Greek", "Victorian", "Renaissance", "Baroque", "Gothic",
  "British", "American", "African", "Haitian", "Russian", "European", "Asian", "Arab", "Black", "White", "Catholic", "Protestant", "Christian", "Jewish",
  "Muslim", "Romantic", "Romanticism", "Neoclassical", "Impressionist"]);

/** Names a first-time viewer cannot place: a person named in the given passage
 * (other than the artist or words of the title), not introduced earlier in the
 * script, with no "who they are" next to it ("Anna Landolt, the woman Fuseli
 * wanted to marry"; "the painter Rossetti"). Returns the names, in order. */
export function unintroducedNames(script: string, passage: string, known: { artist?: string; title?: string } = {}): string[] {
  // A possessive is the same name: "Dadd's father" names the artist Dadd, and "Siddal's" someone already introduced.
  const bare = (word: string) => word.replace(/['’]s$/iu, "").replace(/(?<=s)['’]$/u, "");
  const knownWords = new Set(`${known.artist || ""} ${known.title || ""}`.split(/[^\p{L}'’-]+/u).filter(Boolean).map(word => bare(word).toLowerCase()));
  const start = Math.max(0, script.indexOf(passage)), before = script.slice(0, start);
  const found: string[] = [];
  const pattern = /\p{Lu}[\p{Ll}'’-]+(?:\s+(?:de|van|von|da|di|del|la|le)?\s*\p{Lu}[\p{Ll}'’-]+){0,2}/gu;
  for (const match of passage.matchAll(pattern)) {
    let name = match[0].trim(), index = match.index ?? 0, words = name.split(/\s+/);
    let sentenceStart = /(^|[.!?:]["'”’)]*\s+)$/.test(passage.slice(0, index));
    // "Then Anna Landolt married…": the capitalised opener is not part of the name.
    if (sentenceStart && words.length > 1 && LEADING_WORDS.has(words[0].toLowerCase())) {
      index += words[0].length + (name.slice(words[0].length).length - name.slice(words[0].length).trimStart().length);
      words = words.slice(1); name = words.join(" "); sentenceStart = false;
    }
    const preceding = passage.slice(0, index), following = passage.slice(index + name.length);
    // A single capitalised word at the start of a sentence is ordinary capitalisation.
    if (sentenceStart && words.length < 2) continue;
    const meaningful = words.filter(word => !NOT_NAMES.has(bare(word)) && !knownWords.has(bare(word).toLowerCase()) && !FOREIGN_ARTICLES.test(word));
    if (!meaningful.length || (sentenceStart && meaningful.length < 2)) continue;
    // A title is a role: "King Philip", "Spain's King" (the name after it is introduced by the title).
    if (words.some(word => ROLE_WORDS.has(bare(word).toLowerCase()))) continue;
    // Before a common noun the capitalised words are an adjective or a place, not a person ("Hieronymite monks", "Brussels' Nassau palace").
    if (GROUP_NOUNS.has(/^\s+(\p{Ll}+)/u.exec(following)?.[1] || "")) continue;
    // One word after "of" in a capitalised title belongs to the title ("the Order of Santiago", "the Duke of Alba").
    if (meaningful.length === 1 && /\p{Lu}[\p{L}'’-]*\s+of\s+$/u.test(preceding)) continue;
    // One word after a preposition of place is a place ("in London"), not a person.
    if (meaningful.length === 1 && PLACE_WORDS.has(String(preceding.trim().split(/\s+/).at(-1) || "").toLowerCase())) continue;
    // A longer name after a preposition of place is a place ("in New York City"), unless it owns something ("in Anna Landolt's diary").
    if (STATIC_PLACE_WORDS.has(String(preceding.trim().split(/\s+/).at(-1) || "").toLowerCase()) && !/['’]s?$/u.test(words.at(-1) || "")) continue;
    // One word after an article is a thing or an adjective ("the Argus", "the approaching Argus", "an African crew member"), not a person.
    if (meaningful.length === 1 && /(?:^|\s)(?:a|an|the)\s+(?:\p{Ll}[\p{L}-]*\s+)?$/iu.test(preceding)) continue;
    // A longer name right after "the" is an institution or a place ("the Kunsthalle Bremen"), not a person.
    if (/(?:^|\s)the\s+$/iu.test(preceding)) continue;
    if (AMOUNT_BEFORE.test(preceding)) continue;
    // Introduced earlier in the script: any of its words already spoken as a word.
    const earlierWords = new Set(before.split(/[^\p{L}'’-]+/u).filter(Boolean).map(bare));
    if (meaningful.some(word => earlierWords.has(bare(word)))) continue;
    const introducedAfter = /^\s*[,—–-]\s*(?:the|a|an|his|her|their|its|who|whom|whose|once|then|later|now|aged|a\s+young)\b/i.test(following);
    const introducedBefore = preceding.split(/\s+/).slice(-4).some(word => ROLE_WORDS.has(word.toLowerCase().replace(/[^a-zà-ÿ]/g, "")));
    if (!introducedAfter && !introducedBefore) found.push(name);
  }
  return [...new Set(found)];
}
