// Shared by the canvas preview and the ASS exporter. Timing and line breaks
// must be decided once: CSS/canvas wrapping and libass wrapping differ.
const JOIN_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'and', 'or', 'but', 'with', 'for',
  'at', 'by', 'as', 'from', 'into', 'his', 'her', 'its', 'our', 'your', 'their',
  'this', 'that', 'is', 'was', 'were', 'are', 'be', 'he', 'she', 'they', 'we',
  'you', 'it', 'i', 'no', 'not', 'so',
]);

const plainText = (value) => String(value ?? '').replace(/\s+/gu, ' ').trim();
const token = (value) => plainText(value).toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
const sentenceEnd = (value) => /[.!?;:]["'\u2019\u201d)]*$/u.test(value);
const clauseEnd = (value) => /[,;:]["'\u2019\u201d)]*$/u.test(value);

/** Conservative Segoe UI Semibold glyph widths, in ems, without a font dependency. */
export function estimateTextWidth(text, fontSize) {
  let units = 0;
  for (const glyph of String(text)) {
    if (/\p{M}/u.test(glyph)) continue;
    if (/\s/u.test(glyph)) units += 0.3;
    else if (/[ilI!|.,:;'`]/u.test(glyph)) units += 0.31;
    else if (/[mwMW@%&]/u.test(glyph)) units += 1.04;
    else if (/[A-Z]/u.test(glyph)) units += 0.78;
    else if (/[a-z]/u.test(glyph)) units += 0.64;
    else if (/[0-9]/u.test(glyph)) units += 0.61;
    else if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(glyph)) units += 1.05;
    else units += 1.05;
  }
  return units * Number(fontSize);
}

// Approximate starting points for each app's overlaid controls; editable and
// not guarantees. `universal_vertical` is the union of the three platforms.
export const SAFE_ZONE_PRESETS = Object.freeze({
  legacy: { preset: 'legacy' },
  shorts: { preset: 'shorts', top: .14, bottom: .20, sides: .10 },
  clean: { preset: 'clean', top: .08, bottom: .10, sides: .08 },
  universal_vertical: { preset: 'universal_vertical', top: .15, bottom: .25, sides: .11 },
  youtube_shorts: { preset: 'youtube_shorts', top: .12, bottom: .22, sides: .10 },
  instagram_reels: { preset: 'instagram_reels', top: .14, bottom: .25, sides: .10 },
  tiktok: { preset: 'tiktok', top: .13, bottom: .25, sides: .11 },
});

export function captionSafeZone(value) {
  const presets = SAFE_ZONE_PRESETS;
  if (value == null) return presets.legacy;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !(Object.hasOwn(presets, value.preset) || value.preset === 'custom')
    || Object.keys(value).some(key => !['preset', 'top', 'bottom', 'sides'].includes(key))) throw new Error('Choose a supported caption safe zone.');
  if (value.preset !== 'custom') return { ...presets[value.preset] };
  const { top, bottom, sides } = value;
  if (![top, bottom, sides].every(number => typeof number === 'number' && Number.isFinite(number))
    || top < .04 || top > .30 || bottom < .04 || bottom > .35 || sides < .02 || sides > .20) throw new Error('Use caption insets of 4–30% at the top, 4–35% at the bottom and 2–20% at the sides.');
  return { preset: 'custom', top, bottom, sides };
}

export function captionMetrics(width = 1080, height = 1920, size = 'medium', safeZone = undefined) {
  width = Math.max(1, Number(width) || 1080);
  height = Math.max(1, Number(height) || 1920);
  const vertical = height > width;
  const scale = vertical ? Math.min(width / 1080, height / 1920) : Math.min(width / 1920, height / 1080);
  const sizes = vertical ? { small: 60, medium: 72, large: 84, xlarge: 96 } : { small: 42, medium: 50, large: 60, xlarge: 70 };
  const fontSize = (sizes[size] || sizes.medium) * scale;
  const safe = captionSafeZone(safeZone);
  const marginH = safe.preset === 'legacy' ? (vertical ? 88 : 120) * scale : width * safe.sides;
  return {
    vertical, scale, fontSize, marginH,
    topMargin: safe.preset === 'legacy' ? (vertical ? 250 : 105) * scale : height * safe.top,
    bottomMargin: safe.preset === 'legacy' ? (vertical ? 330 : 115) * scale : height * safe.bottom,
    maxWidth: Math.max(1, width - marginH * 2 - fontSize * 0.18),
  };
}

function balancedLines(words, fontSize, maxWidth, measureText) {
  const measure = (text) => measureText ? Number(measureText(text, fontSize)) : estimateTextWidth(text, fontSize);
  const text = words.map((word) => word.word).join(' ');
  if (measure(text) <= maxWidth) return [{ text, startWord: 0, endWord: words.length }];
  let best = null;
  let bestScore = Infinity;
  for (let index = 1; index < words.length; index++) {
    const left = words.slice(0, index).map((word) => word.word).join(' ');
    const right = words.slice(index).map((word) => word.word).join(' ');
    const leftWidth = measure(left);
    const rightWidth = measure(right);
    if (Math.max(leftWidth, rightWidth) > maxWidth) continue;
    const dangling = JOIN_WORDS.has(token(words[index - 1].word)) ? maxWidth * 0.35 : 0;
    const score = Math.abs(leftWidth - rightWidth) + dangling;
    if (score < bestScore) {
      bestScore = score;
      best = [{ text: left, startWord: 0, endWord: index }, { text: right, startWord: index, endWord: words.length }];
    }
  }
  return best;
}

function phraseLayout(words, baseSize, maxWidth, measureText) {
  let fontSize = baseSize;
  let lines = balancedLines(words, fontSize, maxWidth, measureText);
  // An indivisible long name still has to fit. Never truncate the text.
  if (!lines) {
    const widest = Math.max(...words.map((word) => measureText ? Number(measureText(word.word, fontSize)) : estimateTextWidth(word.word, fontSize)));
    fontSize *= Math.min(1, maxWidth / Math.max(1, widest)) * 0.98;
    lines = balancedLines(words, fontSize, maxWidth, measureText);
  }
  return { fontSize, lines: lines || [{ text: words.map((word) => word.word).join(' '), startWord: 0, endWord: words.length }] };
}

function splitRun(words, metrics, measureText) {
  const maxWords = metrics.vertical ? 3 : 4;
  const maxCharacters = metrics.vertical ? 30 : 42;
  const best = Array(words.length + 1).fill(Infinity);
  const ends = Array(words.length).fill(0);
  best[words.length] = 0;
  for (let start = words.length - 1; start >= 0; start--) {
    for (let end = start + 1; end <= Math.min(words.length, start + maxWords); end++) {
      const candidate = words.slice(start, end);
      const text = candidate.map((word) => word.word).join(' ');
      const duration = candidate.at(-1).end - candidate[0].start;
      if (candidate.length > 1 && (text.length > maxCharacters || duration > 2.6 || !balancedLines(candidate, metrics.fontSize, metrics.maxWidth, measureText))) break;
      const count = candidate.length;
      let cost = count === 1 ? 3.4 : count === 2 ? 0.7 : 0.1;
      if (duration < 0.5 && end < words.length) cost += 1;
      if (end < words.length && JOIN_WORDS.has(token(candidate.at(-1).word))) cost += 2.8;
      if (clauseEnd(candidate.at(-1).word)) cost -= 0.35;
      cost += candidate.slice(0, -1).filter((word) => clauseEnd(word.word)).length * 0.45;
      if (cost + best[end] < best[start]) {
        best[start] = cost + best[end];
        ends[start] = end;
      }
    }
  }
  const chunks = [];
  for (let start = 0; start < words.length;) {
    const end = ends[start] || start + 1;
    chunks.push(words.slice(start, end));
    start = end;
  }
  return chunks;
}

function normaliseWords(inputWords) {
  return inputWords.map((word) => ({ ...word, word: plainText(word.word ?? word.text), start: Number(word.start), end: Number(word.end) }))
    .filter((word) => word.word && Number.isFinite(word.start) && Number.isFinite(word.end) && word.end >= word.start)
    .sort((a, b) => a.start - b.start);
}

function cueWords(cue) {
  const start = Number(cue.start ?? cue.startSec);
  const end = Number(cue.end ?? cue.endSec);
  const text = plainText(cue.text);
  if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
  const tokens = text.split(/\s+/u);
  const weights = tokens.map((word) => Math.max(1, Array.from(word).length));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = start;
  return tokens.map((word, index) => {
    const wordStart = cursor;
    cursor = index === tokens.length - 1 ? end : cursor + (end - start) * weights[index] / total;
    return { word, start: wordStart, end: cursor, estimatedTiming: true };
  });
}

/**
 * Compact, ordered display phrases. Original words and timings are retained.
 * Cues with no aligned words receive estimates confined to each saved cue.
 */
export function buildCaptionTimeline(options = {}) {
  const metrics = { ...captionMetrics(options.width, options.height, options.size, options.safeZone) };
  if (Number(options.fontSize) > 0) metrics.fontSize = Number(options.fontSize);
  if (Number(options.maxWidth) > 0) metrics.maxWidth = Number(options.maxWidth);
  const timedWords = normaliseWords(Array.isArray(options.words) ? options.words : []);
  const sources = timedWords.length
    ? [{ words: timedWords, estimatedTiming: false }]
    : (Array.isArray(options.cues) ? options.cues : []).map((cue) => ({ words: cueWords(cue), estimatedTiming: true }));
  const phrases = [];
  for (const source of sources) {
    let run = [];
    const flush = () => {
      if (!run.length) return;
      for (const words of splitRun(run, metrics, options.measureText)) {
        const layout = phraseLayout(words, metrics.fontSize, metrics.maxWidth, options.measureText);
        phrases.push({ start: words[0].start, end: words.at(-1).end, words, ...layout, estimatedTiming: source.estimatedTiming });
      }
      run = [];
    };
    for (const word of source.words) {
      if (run.length && word.start - run.at(-1).end > 0.55) flush();
      run.push(word);
      if (sentenceEnd(word.word)) flush();
    }
    flush();
  }
  for (let index = 0; index < phrases.length; index++) {
    const phrase = phrases[index];
    const next = phrases[index + 1];
    // Hold through a small inter-word gap; never carry a phrase over the next
    // phrase or a long breath. Manual cues keep their exact saved boundary.
    if (!phrase.estimatedTiming) {
      const nextStart = next?.start ?? Infinity;
      phrase.end = Math.min(nextStart, nextStart - phrase.end <= 0.55 ? nextStart : phrase.end + 0.12);
    }
  }
  return phrases;
}

export function captionAt(timeline, time) {
  const phrase = timeline.find((item) => time >= item.start && time < item.end);
  if (!phrase) return null;
  let activeIndex = 0;
  phrase.words.forEach((word, index) => { if (time >= word.start) activeIndex = index; });
  return { ...phrase, activeIndex: phrase.estimatedTiming ? -1 : activeIndex };
}

/** Exact highlight boundaries used by both the canvas and ASS output. */
export function captionEvents(timeline) {
  const events = [];
  for (const phrase of timeline) {
    if (phrase.estimatedTiming) {
      events.push({ start: phrase.start, end: phrase.end, phrase, activeIndex: -1 });
      continue;
    }
    for (let index = 0; index < phrase.words.length; index++) {
      const start = index === 0 ? phrase.start : Math.max(phrase.start, phrase.words[index].start);
      const end = index + 1 < phrase.words.length ? Math.min(phrase.end, phrase.words[index + 1].start) : phrase.end;
      if (end > start) events.push({ start, end, phrase, activeIndex: index });
    }
  }
  return events;
}

// Kinetic captions: each phrase enters with a short scale-in. Shared numbers
// keep the canvas preview and the ASS transform identical.
export const KINETIC_POP = Object.freeze({ durationMs: 90, fromScale: .88 });
export const EMPHASIS_STYLE = Object.freeze({ color: '#ffd75b', assColor: '&H005BD7FF&', scale: 1.08, minGapSeconds: 2.5 });
/** Series badge drawn as a kicker line above the headline, in the accent colour. */
export const KICKER_STYLE = Object.freeze({ sizeRatio: .56, gapRatio: .32, color: '#FFD75B', assColor: '&H005BD7FF&', spacingRatio: .08 });
export const HEADLINE_STYLE = Object.freeze({ fadeInMs: 120, fadeOutMs: 220, popMs: 140, fromScale: .92, sizeRatio: .82, gapRatio: .35 });

/** Scale of a kinetic phrase `elapsed` seconds after it appeared. */
export function kineticScale(elapsed) {
  const t = Math.max(0, Math.min(1, Number(elapsed) * 1000 / KINETIC_POP.durationMs));
  const eased = 1 - (1 - t) ** 3;
  return KINETIC_POP.fromScale + (1 - KINETIC_POP.fromScale) * eased;
}

const GENERIC_LABEL_WORDS = new Set(['figure', 'figures', 'detail', 'details', 'background', 'foreground', 'area', 'part', 'left', 'right', 'upper', 'lower',
  'center', 'centre', 'middle', 'side', 'small', 'large', 'scene', 'painting', 'image', 'overview', 'whole', 'composition', 'group', 'region', 'object',
  'person', 'people', 'there', 'their', 'with', 'from', 'into', 'over', 'under', 'near', 'behind', 'front', 'other', 'another']);
const stem = (value) => { const word = token(value).replace(/'s$/u, ''); return word.length > 4 ? word.replace(/(es|s)$/u, '') : word; };

/**
 * Words worth emphasising in captions: the artist, the artwork title, years
 * and nouns from verified region labels. Lower priority numbers win.
 */
export function emphasisTerms({ artist = '', title = '', labels = [] } = {}) {
  const terms = new Map();
  const add = (text, priority, minimum) => {
    for (const raw of plainText(text).split(/\s+/u)) {
      const word = stem(raw);
      if (word.length < minimum || JOIN_WORDS.has(word) || GENERIC_LABEL_WORDS.has(word)) continue;
      if (!terms.has(word) || terms.get(word) > priority) terms.set(word, priority);
    }
  };
  add(artist, 1, 3); add(title, 1, 4);
  for (const label of Array.isArray(labels) ? labels.slice(0, 40) : []) add(label, 3, 4);
  return terms;
}

/** One emphasised word per phrase at most, spaced at least EMPHASIS_STYLE.minGapSeconds apart. */
export function phraseEmphasis(timeline, terms) {
  const result = new Array(timeline.length).fill(-1);
  if (!(terms instanceof Map) || !terms.size) return result;
  let last = -Infinity;
  timeline.forEach((phrase, phraseIndex) => {
    if (phrase.start - last < EMPHASIS_STYLE.minGapSeconds) return;
    let best = -1, bestPriority = Infinity;
    phrase.words.forEach((word, index) => {
      const plain = token(word.word), key = stem(word.word);
      const priority = /^\d{4}$/u.test(plain) ? 2 : terms.get(key);
      if (priority === undefined) return;
      if (priority < bestPriority || (priority === bestPriority && plain.length > token(phrase.words[best].word).length)) { best = index; bestPriority = priority; }
    });
    if (best >= 0) { result[phraseIndex] = best; last = phrase.start; }
  });
  return result;
}

/** Headline lines, size and top edge inside the safe zone (output pixels). */
export function headlineLayout(text, width = 1080, height = 1920, captionSize = 'medium', safeZone = undefined, measureText = undefined, kicker = undefined) {
  const metrics = captionMetrics(width, height, captionSize, safeZone ?? SAFE_ZONE_PRESETS.universal_vertical);
  const words = plainText(text).split(/\s+/u).filter(Boolean).map((word) => ({ word }));
  let top = metrics.vertical ? Math.max(metrics.topMargin, height * .08) : Math.max(metrics.topMargin * .6, height * .06);
  const layout = words.length ? phraseLayout(words, metrics.fontSize * HEADLINE_STYLE.sizeRatio, metrics.maxWidth, measureText) : { fontSize: 0, lines: [] };
  // A series badge takes the headline's top edge; the headline moves down below it.
  let kickerLayout = null;
  if (kicker && String(kicker).trim() && words.length) {
    const fontSize = metrics.fontSize * HEADLINE_STYLE.sizeRatio * KICKER_STYLE.sizeRatio;
    kickerLayout = { text: String(kicker).trim(), fontSize, top, spacing: fontSize * KICKER_STYLE.spacingRatio };
    top += fontSize * (1 + KICKER_STYLE.gapRatio);
  }
  return { ...layout, top, centerX: width / 2, lineHeight: layout.fontSize * 1.18, kicker: kickerLayout };
}

/** Opacity and scale of the headline at `time`, or null when it is not visible. */
export function headlineAt(headline, time) {
  if (!headline || !(time >= headline.start) || !(time < headline.end)) return null;
  const elapsed = (time - headline.start) * 1000, remaining = (headline.end - time) * 1000;
  const opacity = Math.max(0, Math.min(1, elapsed / HEADLINE_STYLE.fadeInMs, remaining / HEADLINE_STYLE.fadeOutMs));
  const pop = Math.max(0, Math.min(1, elapsed / HEADLINE_STYLE.popMs));
  return { opacity, scale: HEADLINE_STYLE.fromScale + (1 - HEADLINE_STYLE.fromScale) * (1 - (1 - pop) ** 3) };
}

/** Explicit, sparse display-word overlays. Never infer a keyword from phonetic text. */
export function keywordEvents({ keywords = [], words = [], duration = 0 } = {}) {
  if (!Array.isArray(keywords) || keywords.length > 3 || keywords.some(word => typeof word !== 'string' || !word.trim() || Array.from(word).length > 24 || word.trim().split(/\s+/u).length > 3)) throw new Error('Choose at most three short, literal keyword phrases.');
  const budget = Math.max(0, Math.min(3, Math.floor(Number(duration) / 20)));
  const source = normaliseWords(words), result = [];
  for (const phrase of keywords.slice(0, budget)) {
    const expected = phrase.trim().split(/\s+/u).map(token);
    const at = source.findIndex((_, index) => expected.every((word, offset) => token(source[index + offset]?.word) === word));
    if (at < 0) continue;
    const start = source[at].start, end = Math.min(Number(duration), source[at + expected.length - 1].end + .45, start + 1.8);
    if (end <= start || result.some(event => start < event.end + 6 && end > event.start - 6)) continue;
    result.push({ start, end, text: source.slice(at, at + expected.length).map(word => word.word).join(' ') });
  }
  return result;
}
