import { shotsSchema } from './ai-output.js';

const text = { type: 'string' };
const number = { type: 'number' };
const object = (properties: Record<string, any>) => ({ type: 'object', properties, required: Object.keys(properties) });
const point = object({ x: number, y: number });

/** The same direction travels with camera shots or can be requested separately. */
export const effectDirectionSchema = object({ visual_effects: { type: 'array', items: object({
  region_id: text,
  object_label: text,
  start_seconds: number,
  end_seconds: number,
  narration_excerpt: text,
  reason: text,
  look: { type: 'string', enum: ['gentle', 'balanced'] },
  selection_box: object({ x: number, y: number, width: number, height: number }),
  positive_points: { type: 'array', items: point },
  negative_points: { type: 'array', items: point },
}) } });

export const montageSchema = object({
  shots: shotsSchema.properties.shots,
  visual_effects: effectDirectionSchema.properties.visual_effects,
});

export const effectReviewSchema = object({ reviews: { type: 'array', items: object({
  index: number,
  acceptable: { type: 'boolean' },
  reason: text,
  repair: { anyOf: [
    { type: 'null' },
    object({
      coordinate_space: { type: 'string', enum: ['detail_crop', 'source'] },
      selection_box: object({ x: number, y: number, width: number, height: number }),
      positive_points: { type: 'array', items: point },
      negative_points: { type: 'array', items: point },
    }),
  ] },
}) } });

export function effectBudget(duration: number) {
  const seconds = Number.isFinite(duration) ? Math.max(0, duration) : 0;
  return {
    maximum: seconds > 0 ? Math.min(4, Math.ceil(seconds / 15)) : 0,
    totalSeconds: seconds * .25,
    minimumSeconds: Math.min(2, seconds * .2),
    maximumSeconds: Math.min(4, seconds * .25),
    maximumBoxArea: .25,
  };
}

export function effectDirectionInstructions(duration: number): string {
  const b = effectBudget(duration);
  return `Use selective color as an occasional storytelling accent: keep one clearly separable detail in its original color while its surroundings gently lose saturation. Zero effects is a good choice when none improves understanding. Usually choose 0-3 for a minute; at most ${b.maximum} here, together no longer than ${b.totalSeconds.toFixed(2)}s (25% of the voice). Each moment is normally 2-4s; for this voice allow ${b.minimumSeconds.toFixed(2)}-${b.maximumSeconds.toFixed(2)}s.
Choose a small visible object whose color or identity matters to the spoken idea: a flower, jewel, hand-held object or other distinct detail. Avoid entire people, scenery, faces without a clear need, already gray objects and ambiguous overlapping shapes. Do not repeat a target or overlap moments. Most of the painting must retain its natural appearance throughout the story.
Combine the accent with the camera passage: let the camera arrive, gently reveal the color isolation as the object is named, hold long enough to read, then restore the painting before attention moves away. An effect is independent of camera shot boundaries and may span them. Preserve the camera's planned movement; never add a cut, snap the camera, or replace a pan with an effect. Choose gentle unless balanced separation clearly helps; never invent glow or recolor the object.
For each effect choose a supplied region_id and name the exact object in object_label. Quote its actual spoken phrase in narration_excerpt and place start_seconds/end_seconds at its real word or cue timestamps. Explain the editorial benefit in reason. selection_box is a tight top-left x,y,width,height rectangle enclosing the complete object, at most 25% of the SOURCE image. Every coordinate is 0-1 in the original uncropped painting, never the video crop. Place 1-4 positive_points on the actual object, including separated parts when needed; add 1-4 negative_points on nearby background or an overlapping distractor, never on the object. Prefer no effect to an uncertain selection. Return visual_effects: [] when appropriate.`;
}

export function effectReviewInstructions(): string {
  return `Inspect the selection proof sheet against each exact object_label. Each row has its 1-based index and FOUR panels: full painting with selection box; original contextual crop; the SAME crop with a GREEN mask overlay; actual camera framing with selective color at the effect midpoint. Green marks EVERY pixel that will retain color. Judge the entire green silhouette against the original, not merely whether the target is visible or the final desaturation looks subtle.
Accept only the named object, substantially complete and cleanly separated. For a flower wreath, retained face, neck, skin or a bulk of hair is wrong. For a garland, retained sculpture or a broad blue/background patch is wrong. Unless explicitly part of object_label, unrelated objects and broad surrounding areas must NOT be green. Reject a rectangular crop used as a mask, any broad irrelevant patch, large stray islands, significant holes or missing/cropped-away target. Tolerate only tiny boundary softness consistent with painted edges. The selected object must also be visible and pleasing in the camera panel. Uncertain identification or unreadable proof means acceptable=false.
Return exactly one review per supplied 1-based index, explaining the actual selected pixels. Use repair=null for accepted selections or when a reliable correction is unclear. For a rejected but clearly repairable mask, provide ONE conservative repair: a tight selection_box around the complete named object, positive_points firmly inside it, and negative_points on wrongly retained skin, hair, sculpture or background. Prefer coordinate_space="detail_crop": every repair coordinate is 0-1 within the ORIGINAL DETAIL crop and identical GREEN overlay, with (0,0) at that crop's top-left and (1,1) at its bottom-right. Point directly in that crop; the application maps it back to the painting. Alternatively coordinate_space="source" uses 0-1 in the ORIGINAL full painting. Never use coordinates relative to the entire proof sheet, guess coordinates or use a rectangle as the object silhouette. Replace the old seed arrays with corrected points. If this is a repaired selection's final review, return repair=null. Do not revise camera movement or add effects.`;
}

type TimedToken = { token: string; start?: number; end?: number };
const isNumber = (value: any): value is number => typeof value === 'number' && Number.isFinite(value);
const isUnit = (value: any): value is number => isNumber(value) && value >= 0 && value <= 1;
const tokens = (value: any): string[] => typeof value === 'string'
  ? value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [] : [];

function narrationTokens(narration: any): TimedToken[] {
  if (typeof narration === 'string') return tokens(narration).map(token => ({ token }));
  const words = Array.isArray(narration?.words) ? narration.words : [];
  const cues = Array.isArray(narration?.cues) ? narration.cues : [];
  const units = words.length ? words : cues;
  if (!units.length) return tokens(narration?.script).map(token => ({ token }));
  return units.flatMap((unit: any) => tokens(unit.word ?? unit.text).map(token => ({
    token,
    start: isNumber(unit.start) ? unit.start : undefined,
    end: isNumber(unit.end) ? unit.end : undefined,
  })));
}

function excerptMatches(haystack: TimedToken[], excerpt: string): TimedToken[][] {
  const phrase = tokens(excerpt);
  if (!phrase.length) return [];
  const matches: TimedToken[][] = [];
  for (let index = 0; index + phrase.length <= haystack.length; index++) {
    if (phrase.every((token, offset) => haystack[index + offset].token === token)) matches.push(haystack.slice(index, index + phrase.length));
  }
  return matches;
}

function validBox(box: any): boolean {
  return box && isUnit(box.x) && isUnit(box.y) && isUnit(box.width) && isUnit(box.height)
    && box.width > 0 && box.height > 0 && box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001;
}

function intersection(a: any, b: any): number {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

/** Reject fabricated or excessive directions before any local masks are built. */
export function effectDirectionIssues(value: any, duration: number, regions: any[], narration?: any): string[] {
  const effects = value?.visual_effects;
  if (!Array.isArray(effects)) return ['visual_effects must be an array; [] is a valid editorial choice'];
  if (!isNumber(duration) || duration <= 0) return effects.length ? ['effects require a positive narration duration'] : [];
  const budget = effectBudget(duration);
  const issues: string[] = [];
  const regionMap = new Map((Array.isArray(regions) ? regions : []).map(region => typeof region === 'string' ? [region, { id: region }] : [String(region?.id), region]));
  const spoken = narrationTokens(narration);
  if (effects.length > budget.maximum) issues.push(`use at most ${budget.maximum} optional effects, preferably fewer`);
  let total = 0;
  for (const [index, effect] of effects.entries()) {
    const prefix = `effect ${index + 1}: `;
    if (!effect || typeof effect !== 'object' || Array.isArray(effect)) { issues.push(prefix + 'must be an object'); continue; }
    const region = regionMap.get(effect.region_id);
    if (!region || effect.region_id === 'region-overview') issues.push(prefix + 'choose a supplied detail region_id, not the full composition');
    if (typeof effect.object_label !== 'string' || !tokens(effect.object_label).length) issues.push(prefix + 'name the exact visible object');
    if (typeof effect.reason !== 'string' || !effect.reason.trim()) issues.push(prefix + 'explain why the accent helps the spoken idea');
    if (!['gentle', 'balanced'].includes(effect.look)) issues.push(prefix + 'choose gentle or balanced');
    const timed = isNumber(effect.start_seconds) && isNumber(effect.end_seconds) && effect.end_seconds > effect.start_seconds;
    if (!timed) issues.push(prefix + 'use increasing numeric timestamps');
    else {
      const length = effect.end_seconds - effect.start_seconds;
      total += length;
      if (effect.start_seconds < 0 || effect.end_seconds > duration + .01) issues.push(prefix + 'keep the whole moment within the narration');
      if (length < budget.minimumSeconds - .01 || length > budget.maximumSeconds + .01) issues.push(prefix + `hold for ${budget.minimumSeconds.toFixed(2)}-${budget.maximumSeconds.toFixed(2)}s`);
    }
    const boxOK = validBox(effect.selection_box);
    if (!boxOK) issues.push(prefix + 'use a positive normalized selection_box fully inside the source image');
    else {
      const box = effect.selection_box;
      if (box.width * box.height > budget.maximumBoxArea + .000001) issues.push(prefix + 'tighten the object box to at most 25% of the painting');
      if (validBox(region) && intersection(box, region) / (box.width * box.height) < .35) issues.push(prefix + 'the object box must correspond to its supplied region');
    }
    const positives = effect.positive_points;
    const negatives = effect.negative_points;
    if (!Array.isArray(positives) || !positives.length || positives.length > 8) issues.push(prefix + 'supply 1-8 foreground points on the object');
    if (!Array.isArray(negatives) || negatives.length > 8) issues.push(prefix + 'supply an array of at most 8 background points');
    for (const [name, points] of [['foreground', positives], ['background', negatives]] as const) {
      if (!Array.isArray(points)) continue;
      for (const point of points) {
        if (!isUnit(point?.x) || !isUnit(point?.y)) { issues.push(prefix + `${name} points must have numeric source coordinates in 0-1`); break; }
        if (name === 'foreground' && boxOK && (point.x < effect.selection_box.x || point.x > effect.selection_box.x + effect.selection_box.width || point.y < effect.selection_box.y || point.y > effect.selection_box.y + effect.selection_box.height)) {
          issues.push(prefix + 'put foreground points inside the object selection box'); break;
        }
      }
    }
    if (Array.isArray(positives) && Array.isArray(negatives) && positives.some((a: any) => negatives.some((b: any) => isNumber(a?.x) && isNumber(a?.y) && isNumber(b?.x) && isNumber(b?.y) && Math.hypot(a.x - b.x, a.y - b.y) < .002))) issues.push(prefix + 'foreground and background points must not mark the same pixel');
    const excerpt = effect.narration_excerpt;
    if (typeof excerpt !== 'string' || !tokens(excerpt).length) issues.push(prefix + 'quote the actual spoken phrase');
    else if (spoken.length) {
      const matches = excerptMatches(spoken, excerpt);
      if (!matches.length) issues.push(prefix + 'narration_excerpt must quote words actually spoken');
      else if (timed && matches.every(match => isNumber(match[0].start) && isNumber(match.at(-1)?.end)
        && (effect.end_seconds < match[0].start! - .3 || effect.start_seconds > match.at(-1)!.end! + .3))) issues.push(prefix + 'time the effect to the quoted spoken phrase');
    }
    for (const previous of effects.slice(0, index)) {
      if (!previous || typeof previous !== 'object') continue;
      if (timed && isNumber(previous.start_seconds) && isNumber(previous.end_seconds)
        && Math.min(effect.end_seconds, previous.end_seconds) - Math.max(effect.start_seconds, previous.start_seconds) > .01) issues.push(prefix + 'do not overlap optional accent moments');
      const label = tokens(effect.object_label).join(' ');
      if (label && label === tokens(previous.object_label).join(' ')) issues.push(prefix + 'do not repeat the same object');
      else if (effect.region_id === previous.region_id && boxOK && validBox(previous.selection_box)
        && intersection(effect.selection_box, previous.selection_box) / Math.min(effect.selection_box.width * effect.selection_box.height, previous.selection_box.width * previous.selection_box.height) > .5) issues.push(prefix + 'do not repeat the same target under a different label');
    }
  }
  if (total > budget.totalSeconds + .01) issues.push('keep the total effect duration within 25% of the narration');
  return [...new Set(issues)].slice(0, 10);
}
