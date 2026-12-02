/** Editorial directives: lines in the editor's notes that Studio checks and
 * enforces instead of leaving them as suggestions a model may skip.
 *
 *   Hook: "Exact words."     → one of the three hooks uses them word for word and is selected
 *   Hook: an idea            → a hook must carry the idea's names (or most of its words)
 *   Ending: "Exact words."   → the narration ends with them
 *   Ending: an idea          → passed to the model as a requirement
 *   Title: Words             → the publishing title, used as written
 *   Avoid: word, phrase      → never in hooks or narration
 *   Include: fact, name      → its names and numbers must be spoken
 *
 * Labels also work in Romanian (Final, Titlu, Evită, Include) and may start a
 * bullet. Everything else in the notes stays free guidance for tone and focus.
 */
export type EditorialDirectives = {
  hook: { text: string; exact: boolean } | null;
  ending: { text: string; exact: boolean } | null;
  title: string | null;
  avoid: string[];
  include: string[];
};

const LABELS: [RegExp, "hook" | "ending" | "title" | "avoid" | "include"][] = [
  [/^hook$/i, "hook"],
  [/^(ending|final|finalul|payoff|last line|ultima fraz[aă])$/i, "ending"],
  [/^(title|titlu|titlul)$/i, "title"],
  [/^(avoid|ev[iî]t[aă]|evita|do not say|nu spune)$/i, "avoid"],
  [/^(include|must include|include obligatoriu|mention|men[tț]ioneaz[aă])$/i, "include"],
];
const QUOTED = /^\s*["“„«'‘]([\s\S]+?)["”»'’]\s*$/u;
const LIMITS = { hook: 200, ending: 300, title: 100, item: 80, items: 12 } as const;

const clean = (value: string) => value.replace(/\s+/g, " ").trim();
function textValue(raw: string, limit: number): { text: string; exact: boolean } | null {
  const quoted = QUOTED.exec(raw);
  const text = clean(quoted ? quoted[1] : raw);
  if (!text || Array.from(text).length > limit) return null;
  return { text, exact: Boolean(quoted) };
}
function listValue(raw: string): string[] {
  return raw.split(/[;,]/).map(item => clean(item.replace(/^["“„«'‘]|["”»'’]$/gu, ""))).filter(item => item.length >= 2 && item.length <= LIMITS.item);
}

export function parseEditorialDirectives(notes: unknown): EditorialDirectives {
  const result: EditorialDirectives = { hook: null, ending: null, title: null, avoid: [], include: [] };
  for (const line of String(typeof notes === "string" ? notes : "").split(/\r?\n/)) {
    const match = /^\s*(?:[-*•]\s*)?([\p{L} ]{3,22}?)\s*[:：]\s*(.+)$/u.exec(line);
    if (!match) continue;
    const kind = LABELS.find(([pattern]) => pattern.test(clean(match[1])))?.[1];
    if (!kind) continue;
    if (kind === "hook" && !result.hook) result.hook = textValue(match[2], LIMITS.hook);
    else if (kind === "ending" && !result.ending) result.ending = textValue(match[2], LIMITS.ending);
    else if (kind === "title" && !result.title) result.title = textValue(match[2], LIMITS.title)?.text ?? null;
    else if (kind === "avoid") result.avoid.push(...listValue(match[2]));
    else if (kind === "include") result.include.push(...listValue(match[2]));
  }
  result.avoid = [...new Set(result.avoid)].slice(0, LIMITS.items);
  result.include = [...new Set(result.include)].slice(0, LIMITS.items);
  return result;
}

export const hasDirectives = (d: EditorialDirectives) => Boolean(d.hook || d.ending || d.title || d.avoid.length || d.include.length);

// Words that carry no identity, so a direction is matched by what it names.
const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "for", "with", "about", "from", "by", "as", "is", "are", "was", "were",
  "this", "that", "these", "those", "it", "its", "his", "her", "their", "start", "open", "begin", "use", "make", "mention", "talk", "say", "tell", "show",
  "connect", "link", "hook", "first", "line", "sentence", "video", "painting", "viewer", "viewers", "then", "than", "into", "how", "why", "what", "who"]);
const fold = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’']/g, "'");
const words = (value: string) => (fold(value).match(/[\p{L}\p{N}']+/gu) || []).map(word => word.replace(/'s$/, ""));
/** A light English stem, so "bodies" matches "body" and "filled" matches "fill"; both sides are stemmed alike. */
export function stem(word: string): string {
  if (word.length <= 4 || /\d/.test(word)) return word;
  if (/(ies|ied)$/.test(word)) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length > 5) return word.slice(0, -2);
  if (/(ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}
/** The words that identify what a direction or fact is about. Names and numbers come first; a capital at the
 * start of a sentence is a name only when another capitalised word follows ("Taylor Swift", not "To paint"). */
function keyInfo(value: string): { key: string[]; names: boolean } {
  const tokens = value.match(/[\p{L}\p{N}'’-]+|[.!?:;]/gu) || [];
  const names: string[] = [];
  tokens.forEach((token, index) => {
    if (!/^\p{Lu}/u.test(token)) return;
    const initial = index === 0 || /^[.!?:;]$/.test(tokens[index - 1]);
    if (initial && !/^\p{Lu}/u.test(tokens[index + 1] || "")) return;
    for (const part of fold(token).replace(/'s$/, "").split("-")) if (part && !STOP.has(part)) names.push(part);
  });
  const numbers = value.match(/\b\d{2,4}\b/g) || [];
  if (names.length || numbers.length) return { key: [...new Set([...names, ...numbers])], names: true };
  return { key: [...new Set(words(value).filter(word => word.length > 3 && !STOP.has(word)))], names: false };
}
export const keyWords = (value: string): string[] => keyInfo(value).key;
/** True when text carries the key words: all names and numbers, or at least half of the plain words. */
export function carries(text: string, value: string): boolean {
  const { key, names } = keyInfo(value);
  if (!key.length) return true;
  const spoken = new Set(words(text).map(stem));
  const found = key.filter(word => spoken.has(stem(word))).length;
  return names ? found === key.length : found >= Math.ceil(key.length / 2);
}
const same = (a: string, b: string) => clean(fold(a).replace(/[“”„«»]/g, '"')) === clean(fold(b).replace(/[“”„«»]/g, '"'));
const containsPhrase = (text: string, phrase: string) => {
  const pattern = phrase.trim().split(/\s+/).map(part => fold(part).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  return new RegExp(`(^|[^\\p{L}\\p{N}])${pattern}($|[^\\p{L}\\p{N}])`, "u").test(fold(text));
};

export type DirectiveSource = { title: string; extract: string };
/** Source sentences that support a directive. With names: every name, in source order. Without names
 * (an idea such as "he filled his studio with body parts"): any of its words, ranked so that
 * rare words count more than words the whole article repeats ("raft", "painted"). */
export function evidenceSentences(value: string, sources: DirectiveSource[] = [], limit = 2): { title: string; sentence: string }[] {
  const { key, names } = keyInfo(value);
  if (!key.length) return [];
  const all = sources.flatMap(source => String(source.extract || "").split(/(?<=[.!?])\s+|\n+/)
    .filter(sentence => sentence.trim().length > 20).map(sentence => ({ title: source.title, sentence: clean(sentence) })));
  if (names) return all.filter(item => carries(item.sentence, value)).slice(0, limit);
  const stems = [...new Set(key.map(stem))];
  const bags = all.map(item => new Set(words(item.sentence).map(stem)));
  const rarity = new Map(stems.map(word => [word, Math.log((bags.length + 1) / (bags.filter(bag => bag.has(word)).length + 1))]));
  // One word is enough to count as support: calling a nameless idea unsupported tells the model not to use it,
  // which costs the editor far more than asking for it once. The ranking still puts the best sentence first.
  return all.map((item, index) => ({ item, index, hits: stems.filter(word => bags[index].has(word)) }))
    .filter(row => row.hits.length >= 1)
    .map(row => ({ ...row, score: row.hits.reduce((sum, word) => sum + rarity.get(word)!, 0) }))
    .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, limit).map(row => row.item);
}
/** True when there is nothing to check against (no sources, or a directive without key words) or a source supports it. */
export function supported(value: string, sources?: DirectiveSource[]): boolean {
  return !sources || !keyWords(value).length || evidenceSentences(value, sources, 1).length > 0;
}
function evidenceNote(value: string, sources?: DirectiveSource[]): string {
  if (!sources) return "";
  const quotes = evidenceSentences(value, sources);
  if (!quotes.length) return " No supplied source mentions it, so do not use it; Studio tells the editor.";
  return ` Where the evidence says it: ${quotes.map(quote => `${JSON.stringify(quote.sentence)} (${quote.title})`).join("; ")}.`;
}
/** What the editor asked for that no current source mentions. */
export function unsupportedDirectives(d: EditorialDirectives, sources: DirectiveSource[]): string[] {
  const missing: string[] = [];
  if (d.hook && !supported(d.hook.text, sources)) missing.push(`hook (${keyWords(d.hook.text).join(", ")})`);
  for (const item of d.include) if (!supported(item, sources)) missing.push(item);
  return missing;
}

/** The block that opens every writing prompt when the notes carry directives. */
export function directivesBlock(d: EditorialDirectives, hookIsUsable = true, sources?: DirectiveSource[]): string {
  if (!hasDirectives(d)) return "";
  const lines: string[] = [];
  if (d.hook && !supported(d.hook.text, sources)) lines.push(`- The editor's hook ${JSON.stringify(d.hook.text)} names something no supplied source mentions: do not use it.`);
  else if (d.hook?.exact && hookIsUsable) lines.push(`- Hook: one of the hooks must be exactly ${JSON.stringify(d.hook.text)}, word for word, supported with evidence like any hook. If the evidence supports it only in part, keep its names and change only the words the evidence cannot support, and explain the change in that hook's rationale.${evidenceNote(d.hook.text, sources)}`);
  else if (d.hook) lines.push(`- Hook direction: at least one hook must be built on this idea and name what it names: ${JSON.stringify(d.hook.text)}.${evidenceNote(d.hook.text, sources)}`);
  if (d.ending?.exact) lines.push(`- Ending: the narration must end with exactly ${JSON.stringify(d.ending.text)}.`);
  else if (d.ending) lines.push(`- Ending direction: ${JSON.stringify(d.ending.text)}.`);
  const includable = d.include.filter(item => supported(item, sources));
  if (includable.length) lines.push(`- Include, in your own words but naming them: ${includable.map(item => `${JSON.stringify(item)}.${evidenceNote(item, sources)}`).join(" ")}`);
  lines.push("- Spoken text never talks about the sources, the evidence or these requirements.");
  if (d.avoid.length) lines.push(`- Never use these words or phrases: ${d.avoid.map(item => JSON.stringify(item)).join(", ")}.`);
  return `\nEDITOR'S REQUIREMENTS (mandatory and checked automatically; they never override the evidence rules — if the evidence cannot support one, say so in the rationale instead of inventing):\n${lines.join("\n")}\n`;
}

/** A directive an AI result does not meet: `issue` is phrased for the model's repair request, `directive` for the editor. */
export type DirectiveMiss = { directive: string; issue: string };
/** `required` misses block a result like any other check. `preferred` misses are asked for in the one
 * repair request and, when the model still cannot meet them within the evidence, reported to the editor
 * instead of failing the request: an editor's wish never costs them the whole draft. */
export type DirectiveCheck = { required: DirectiveMiss[]; preferred: DirectiveMiss[] };
const hookTexts = (brief: any): { id: string; text: string }[] => (Array.isArray(brief?.hooks) ? brief.hooks : [])
  .filter((hook: any) => typeof hook?.text === "string").map((hook: any) => ({ id: String(hook.id), text: hook.text }));
const avoided = (texts: string[], d: EditorialDirectives, where: string): DirectiveMiss[] => d.avoid
  .filter(phrase => texts.some(text => containsPhrase(text, phrase)))
  .map(phrase => ({ directive: `Avoid: ${phrase}`, issue: `The editor asked to avoid "${phrase}"; remove it from the ${where}.` }));

/** A story brief against the directives: avoided phrases are required; the editor's hook is preferred. */
export function directiveBriefIssues(brief: any, d: EditorialDirectives, hookIsUsable: boolean, sources?: DirectiveSource[]): DirectiveCheck {
  const required = avoided(hookTexts(brief).map(hook => hook.text), d, "hooks");
  // A hook naming what no source mentions cannot be supported: it is reported to the editor, never asked for.
  if (!d.hook || !supported(d.hook.text, sources) || preferredHookId(brief, d)) return { required, preferred: [] };
  const directive = `Hook: ${d.hook.exact ? JSON.stringify(d.hook.text) : d.hook.text}`;
  // Word for word where the evidence allows; a hook that keeps its names and changes only
  // what the evidence requires also counts.
  const issue = d.hook.exact && hookIsUsable
    ? `The editor wrote this hook: ${JSON.stringify(d.hook.text)}. Use it word for word as one of the three hooks; if the evidence supports it only in part, keep its names (${keyWords(d.hook.text).join(", ")}) and change only what the evidence requires, and say why in that hook's rationale.`
    : `The editor's hook direction is ${JSON.stringify(d.hook.text)}. At least one hook must be built on it and name ${keyWords(d.hook.text).join(", ")}.`;
  return { required, preferred: [{ directive, issue }] };
}

/** The hook to select after a brief: the editor's own hook, or the one built on the editor's direction. */
export function preferredHookId(brief: any, d: EditorialDirectives): string | null {
  if (!d.hook) return null;
  const hooks = hookTexts(brief);
  return (hooks.find(hook => same(hook.text, d.hook!.text)) ?? hooks.find(hook => carries(hook.text, d.hook!.text)))?.id ?? null;
}

/** What became of the editor's hook in a brief, shown beside the hooks. */
export type EditorHookStatus = { text: string; status: "used" | "adjusted" | "built_on" | "not_used" | "unsupported"; hook_id: string | null };
export function editorHookStatus(brief: any, d: EditorialDirectives, sources?: DirectiveSource[]): EditorHookStatus | null {
  if (!d.hook || !brief) return null;
  const text = d.hook.text;
  if (!supported(text, sources)) return { text, status: "unsupported", hook_id: null };
  const id = preferredHookId(brief, d);
  const hook = hookTexts(brief).find(item => item.id === id);
  if (!hook) return { text, status: "not_used", hook_id: null };
  return { text, status: same(hook.text, text) ? "used" : d.hook.exact ? "adjusted" : "built_on", hook_id: hook.id };
}

/** A narration against the directives: avoided phrases are required; the hook, exact ending and included facts are preferred. */
export function directiveNarrationIssues(script: string, d: EditorialDirectives, options: { requireHook?: boolean; hookIsUsable?: boolean; sources?: DirectiveSource[] } = {}): DirectiveCheck {
  const preferred: DirectiveMiss[] = [];
  const text = clean(script);
  const firstSentence = text.split(/(?<=[.!?])\s+/)[0] || "";
  if (options.requireHook && d.hook?.exact && options.hookIsUsable !== false && supported(d.hook.text, options.sources) && !fold(text).startsWith(clean(fold(d.hook.text))) && !carries(firstSentence, d.hook.text))
    preferred.push({ directive: `Hook: ${JSON.stringify(d.hook.text)}`,
      issue: `Begin the narration with the editor's hook, word for word: ${JSON.stringify(d.hook.text)} (or, where the evidence supports it only in part, keep its names and change only what the evidence requires).` });
  if (d.ending?.exact && !clean(fold(text)).endsWith(clean(fold(d.ending.text))))
    preferred.push({ directive: `Ending: ${JSON.stringify(d.ending.text)}`, issue: `End the narration with the editor's last line, word for word: ${JSON.stringify(d.ending.text)}.` });
  for (const item of d.include) if (supported(item, options.sources) && !carries(text, item))
    preferred.push({ directive: `Include: ${item}`, issue: `The editor asked to include "${item}"; say it in the narration (naming ${keyWords(item).join(", ")}) if the evidence supports it.` });
  return { required: avoided([text], d, "narration"), preferred };
}

/** The publishing copy with the editor's title, keeping the generated one as an alternative. */
export function applyTitleDirective<T extends { title?: string; title_alternatives?: string[] }>(copy: T, d: EditorialDirectives): T {
  if (!d.title || !copy) return copy;
  const generated = typeof copy.title === "string" && copy.title.trim() && !same(copy.title, d.title) ? [copy.title.trim()] : [];
  const alternatives = [...generated, ...(copy.title_alternatives || [])].filter(item => !same(item, d.title!)).slice(0, 2);
  return { ...copy, title: d.title, title_alternatives: alternatives };
}

/** What the current brief and script do with the directives: computed from the saved results, so a hand edit updates it. */
export function directivesReport(d: EditorialDirectives, current: { brief?: any; script?: unknown; requireHook?: boolean; hookIsUsable?: boolean; sources?: DirectiveSource[] }) {
  const narration = typeof current.script === "string" && current.script.trim()
    ? directiveNarrationIssues(current.script, d, { requireHook: current.requireHook, hookIsUsable: current.hookIsUsable, sources: current.sources }) : null;
  const unmet = narration ? [...narration.required, ...narration.preferred].map(miss => miss.directive) : [];
  // The editor's title is used as written, so it must not promise a name the video never says.
  const promised = d.title && narration ? titleNamesMissing(d.title, String(current.script)) : [];
  if (promised.length) unmet.push(`Title: names ${promised.join(", ")}, which the script never says`);
  return { hook: editorHookStatus(current.brief, d, current.sources), script_unmet: unmet };
}
/** Names in a sentence-case title (capitalised words after the first) that the script never says; Title Case titles are not checked. */
export function titleNamesMissing(title: string, script: string): string[] {
  const parts = title.split(/\s+/).filter(Boolean);
  if (parts.filter(word => /^\p{L}{4,}/u.test(word)).every(word => /^\p{Lu}/u.test(word))) return [];
  const spoken = new Set(words(script));
  const names = parts.slice(1).filter(word => /^\p{Lu}/u.test(word)).map(word => word.replace(/['’]s$/u, "").replace(/[^\p{L}\p{N}'’-]/gu, ""))
    .filter(word => word && !STOP.has(fold(word)) && !spoken.has(words(word)[0]));
  return [...new Set(names)];
}

/** A summary the editor sees under the notes field and beside the hooks. */
export function directivesSummary(d: EditorialDirectives, sources?: DirectiveSource[], report?: ReturnType<typeof directivesReport>) {
  return { unsupported: sources ? unsupportedDirectives(d, sources) : [], hook: d.hook ? { text: d.hook.text, exact: d.hook.exact } : null, ending: d.ending ? { text: d.ending.text, exact: d.ending.exact } : null,
    title: d.title, avoid: d.avoid, include: d.include, report: report ?? null };
}
