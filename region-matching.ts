/** Pure helpers that tie camera beats to analysed image regions. */

export function clampCoordinate(value: any, fallback: number): number {
  const num = parseFloat(value);
  if (isNaN(num)) return fallback;
  return Math.max(0.05, Math.min(0.95, num));
}

export function clampZoom(value: any, fallback: number = 1.8): number {
  const num = parseFloat(value);
  if (isNaN(num)) return fallback;
  return Math.max(1.0, Math.min(5.0, num));
}

const IRREGULAR_PLURALS: Record<string, string> = {
  children: "child", men: "man", women: "woman", people: "people", feet: "foot", teeth: "tooth", mice: "mouse",
  geese: "goose", oxen: "ox", knives: "knife", wives: "wife", leaves: "leaf", lives: "life", wolves: "wolf",
  halves: "half", shelves: "shelf", loaves: "loaf", scarves: "scarf", calves: "calf",
};
// Descriptive and relational words name no subject on their own: "small" must
// not send the camera to a "small picture" during "these small turns".
// Mirrored by STOP_WORDS in editorial_planner.py; keep both in step.
const DESCRIPTIVE_WORDS = [
  "small", "large", "big", "little", "tall", "dark", "pale", "bright", "brighter", "light", "open", "closed",
  "right", "left", "lower", "upper", "behind", "beside", "above", "below", "near", "toward", "towards",
  "two", "three", "four", "more", "one", "first", "second", "last", "other", "another", "same", "own", "still",
  "just", "back", "front", "side", "part", "partly", "whole", "these", "those", "him", "them", "who", "what",
  "which", "has", "have", "had", "does", "did", "can", "will", "would", "about", "after", "before", "under",
  "through", "around", "across", "between", "against", "along", "off", "out", "down",
];
// Generic narration words only: subject words such as "drawing" or "ritual"
// must stay matchable, because another painting may be about exactly that.
const STOP_WORDS = new Set([
  "the", "and", "with", "from", "this", "that", "into", "full", "visual", "detail", "focus",
  "composition", "her", "his", "its", "over", "element", "elements", "active", "scene", "hint", "hints", "hinting",
  "witness", "witnesses", "show", "shows", "showing", "establish", "establishes", ...DESCRIPTIVE_WORDS,
]);

/** Normalised content words. `stem: false` keeps verb endings, so that
 * "turns" does not count as the subject "woman turning". */
export function meaningfulTokens(value: any, options: { stem?: boolean } = {}): Set<string> {
  const stop = STOP_WORDS;
  const aliases: Record<string, string> = {
    sorceress: "person", witch: "person", figure: "person", woman: "person", man: "person", people: "person",
    gaze: "eye", eye: "eye", crow: "bird", raven: "bird", bird: "bird", ember: "fire",
    cloak: "garment", clothed: "garment", clothing: "garment", gown: "garment", robe: "garment",
    fabric: "garment", textile: "garment", dress: "garment", dressed: "garment",
  };
  // A stop word is dropped as written, before "his" or "its" can lose its "s"
  // and pass as the content word "hi" or "it".
  const words = (String(value || "").toLowerCase().match(/[a-z0-9']{3,}/g) || [])
    .map((word) => word.replace(/'s$/, "")).filter((word) => !stop.has(word));
  return new Set(words.map((possessiveFree) => {
    const singular = IRREGULAR_PLURALS[possessiveFree] ?? (possessiveFree.endsWith("ss") ? possessiveFree : possessiveFree.replace(/s$/, ""));
    const base = options.stem === false || singular.length <= 5 ? singular : singular.replace(/(ing|ed)$/, "");
    return aliases[base] || base;
  }).filter((word) => !stop.has(word)));
}

/** Words exactly as written, only lower-cased and without a possessive: no
 * singular, stem or alias, so "heads" is not "head" and "woman" is not "man".
 * Mirrors _exact_words in Python. */
function exactWords(value: any): Set<string> {
  const words = String(value || "").toLowerCase().match(/[a-z0-9']{3,}/g) || [];
  return new Set(words.map((word) => word.replace(/'s$/, "")).filter((word) => !STOP_WORDS.has(word)));
}

/** The curated words that identify a region: its label and keywords, never its
 * free-text reason, which may mention neighbouring subjects. */
function subjectTokens(region: any): Set<string> {
  return meaningfulTokens(`${region?.label || ""} ${(Array.isArray(region?.keywords) ? region.keywords : []).join(" ")}`);
}

/** The region the spoken words clearly name, or null. Clear means at least two
 * of the region's subject words, or one word of its label, spoken exactly as
 * written, that no other region uses, and a score margin over the current
 * region. A single shared or descriptive word never moves the camera, and a
 * single word in another form never does either: "Its head steward" does not
 * name "Oversized seed heads", nor "a nut" the "Scattered nuts".
 * Mirrors _named_region in Python.
 */
export function namedRegion(text: string, regions: any[], currentId: string | undefined): any | null {
  const spoken = meaningfulTokens(text), spokenExact = exactWords(text);
  if (!spoken.size || !Array.isArray(regions)) return null;
  const exactCounts = new Map<string, number>();
  for (const region of regions) {
    for (const token of exactWords(`${region?.label || ""} ${(Array.isArray(region?.keywords) ? region.keywords : []).join(" ")}`)) {
      exactCounts.set(token, (exactCounts.get(token) || 0) + 1);
    }
  }
  const current = regions.find((region) => region?.id === currentId);
  const currentScore = current ? regionMatchScore(text, current) : 0;
  let best: any = null, bestScore = -Infinity;
  for (const region of regions) {
    if (!region || region.id === currentId || region.id === "region-overview") continue;
    const overlap = [...subjectTokens(region)].filter((token) => spoken.has(token));
    const unique = [...exactWords(region.label)].some((token) => spokenExact.has(token) && exactCounts.get(token) === 1);
    if (overlap.length < 2 && !unique) continue;
    const score = regionMatchScore(text, region);
    if (score > currentScore + 2 && score > bestScore) { best = region; bestScore = score; }
  }
  return best;
}

/** Share of the inner region's box inside the outer region's box (0-1). An
 * inner region without a box counts by its anchor; an outer region without a
 * box cannot vouch for anything and returns 0. A proxy for visibility where the
 * exact viewport is unknown; the Python planner checks real framings. */
export function boxShareInside(inner: any, outer: any): number {
  const outerWidth = Number(outer?.width), outerHeight = Number(outer?.height);
  if (!(outerWidth > 0) || !(outerHeight > 0)) return 0;
  const left = Number(outer.x) || 0, top = Number(outer.y) || 0;
  const innerWidth = Number(inner?.width), innerHeight = Number(inner?.height);
  if (!(innerWidth > 0) || !(innerHeight > 0)) {
    const x = Number(inner?.anchor_x), y = Number(inner?.anchor_y);
    return x >= left && x <= left + outerWidth && y >= top && y <= top + outerHeight ? 1 : 0;
  }
  const x = Number(inner.x) || 0, y = Number(inner.y) || 0;
  const overlapWidth = Math.max(0, Math.min(x + innerWidth, left + outerWidth) - Math.max(x, left));
  const overlapHeight = Math.max(0, Math.min(y + innerHeight, top + outerHeight) - Math.max(y, top));
  return overlapWidth * overlapHeight / (innerWidth * innerHeight);
}

export function regionMatchScore(text: string, region: any): number {
  const textTokens = meaningfulTokens(text);
  const regionTokens = meaningfulTokens(`${region?.label || ""} ${region?.reason || ""} ${(region?.keywords || []).join(" ")}`);
  let overlap = 0;
  for (const token of regionTokens) if (textTokens.has(token)) overlap += 1;
  const relationBonus = ["action", "relation", "path"].includes(String(region?.kind)) && overlap >= 2 ? 2.4 : 0;
  return overlap * 3 + relationBonus + Number(region?.confidence || 0) + Number(region?.quality_score || 0) * 0.4
    - (region?.id === "region-overview" ? 0.4 : 0);
}

/** Frame each beat on an analysed region. A beat that already names an existing
 * region (the evidence-linked choice of the story flow) keeps it; only beats
 * without one are matched to a region by the words of their focus label.
 */
export function enrichBeatsWithRegions(beats: any[], regions: any[], format: string): any[] {
  if (!Array.isArray(regions) || regions.length === 0) return beats;
  return beats.map((beat, index) => {
    const explicit = typeof beat.region_id === "string" && beat.region_id
      ? regions.find((candidate) => candidate?.id === beat.region_id) : undefined;
    const ranked = explicit ? [] : regions
      .map((region) => ({ region, score: regionMatchScore(beat.focus_label, region) }))
      .sort((a, b) => b.score - a.score);
    const region = explicit
      || (ranked[0]?.score > 0.7 ? ranked[0].region : regions[(index % Math.max(1, regions.length - 1)) + (regions.length > 1 ? 1 : 0)]);
    if (!region) return beat;
    const safeZoom = Number(format === "horizontal" ? region.safe_zoom_horizontal : region.safe_zoom_vertical) || 1.8;
    const recommendedZoom = Number(format === "horizontal" ? region.recommended_zoom_horizontal : region.recommended_zoom_vertical) || safeZoom;
    return {
      ...beat,
      focus_label: beat.focus_label || region.label,
      x: clampCoordinate(region.action_point_x ?? region.anchor_x, beat.x),
      y: clampCoordinate(region.action_point_y ?? region.anchor_y, beat.y),
      zoom: Math.min(clampZoom(recommendedZoom, safeZoom), safeZoom),
      region_id: region.id,
      region_confidence: region.confidence,
      region_kind: region.kind,
      framing_quality: region.quality_score,
    };
  });
}

/** The local engine numbers regions by confidence each time it runs, so a refresh
 * can give a region another region's id and leave a story beat pointing at the
 * wrong detail or at none. Keeps the earlier id of every region whose label is
 * unambiguous on both sides; a new region gets an id no earlier region used.
 * Renames the ids in focal_points and first_frame to match. */
export function keepRegionIds<T extends { regions?: any[]; focal_points?: any[]; first_frame?: any }>(previous: any[], fresh: T): T {
  if (!previous?.length || !fresh?.regions?.length) return fresh;
  const OVERVIEW = "region-overview";
  const counts = (list: any[]) => list.reduce((map, region) => map.set(region.label, (map.get(region.label) || 0) + 1), new Map<string, number>());
  const before = counts(previous), after = counts(fresh.regions);
  const previousIds = new Map(previous.map(region => [String(region.id), region.label]));
  const reserved = new Map<any, string>();
  for (const region of fresh.regions) {
    const earlier = previous.find(old => old.label === region.label);
    if (region.id !== OVERVIEW && earlier && earlier.id !== OVERVIEW && before.get(region.label) === 1 && after.get(region.label) === 1) reserved.set(region, String(earlier.id));
  }
  const used = new Set<string>([OVERVIEW, ...reserved.values()]);
  const rename = new Map<string, string>();
  for (const region of fresh.regions) {
    let id = region.id === OVERVIEW ? OVERVIEW : reserved.get(region);
    if (!id) {
      const own = String(region.id);
      if (!used.has(own) && (!previousIds.has(own) || previousIds.get(own) === region.label)) id = own;
      else for (let n = 1; !id; n++) if (!used.has(`region-${n}`) && !previousIds.has(`region-${n}`)) id = `region-${n}`;
    }
    used.add(id);
    rename.set(String(region.id), id);
  }
  const renamed = (id: any) => rename.get(String(id)) ?? id;
  const result: any = { ...fresh, regions: fresh.regions.map(region => ({ ...region, id: renamed(region.id) })) };
  if (Array.isArray(fresh.focal_points)) result.focal_points = fresh.focal_points.map(point => point?.region_id ? { ...point, region_id: renamed(point.region_id) } : point);
  if (fresh.first_frame?.regions) result.first_frame = { ...fresh.first_frame,
    regions: Object.fromEntries(Object.entries(fresh.first_frame.regions).map(([id, metrics]) => [renamed(id), metrics])) };
  return result;
}

// Frequent narration words that survive the stop-word list (as tokens: "was" becomes "wa").
const COMMON_SPOKEN_TOKENS = new Set(["wa", "are", "were", "ha", "have", "had", "been", "one", "two", "from", "into", "there", "then", "than", "which", "what", "who", "when", "now", "look", "see"]);
/** Mirrors the path_language terms of _infer_path_endpoint's caller in image_analysis.py. */
export const PATH_ENDPOINT_TERMS = ["point of contact", "wand", "staff", "brush", "pointer", "rod", "spear"] as const;
/** Label words that are known to mislead the camera or the anchor (see the engine and region matching). */
export function regionLabelWarnings(semantic: any): string[] {
  const warnings: string[] = [];
  const regions = [...(semantic?.focal_regions || []), ...(semantic?.action_regions || [])];
  const labels = new Map<string, number>();
  for (const region of regions) {
    const label = String(region?.label || "");
    labels.set(label.toLowerCase(), (labels.get(label.toLowerCase()) || 0) + 1);
    const common = label.split(/[^\p{L}']+/u).filter(word => [...meaningfulTokens(word)].some(token => COMMON_SPOKEN_TOKENS.has(token)));
    if (common.length) warnings.push(`"${label}": "${common.join('", "')}" is not a stop word, so any sentence saying it can name this region; describe the thing instead.`);
    // Mirrors image_analysis.py: these substrings in label or reason, without an action point, move the anchor to a path's tip.
    const pathLanguage = `${label} ${region?.reason || ""}`.toLowerCase();
    const term = PATH_ENDPOINT_TERMS.find(word => pathLanguage.includes(word));
    if (term && (region?.action_point_x == null || region?.action_point_y == null))
      warnings.push(`"${label}": "${term}" in its label or reason makes the engine move the anchor to a path's tip; check it on the region sheet or reword.`);
  }
  for (const [label, count] of labels) if (count > 1) warnings.push(`${count} regions share the label "${label}": their ids cannot be kept across analyses.`);
  return warnings;
}
