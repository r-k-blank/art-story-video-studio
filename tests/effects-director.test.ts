import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shotsSchema } from '../ai-output.js';
import { effectBudget, effectDirectionInstructions, effectDirectionIssues, effectDirectionSchema, montageSchema, effectReviewInstructions, effectReviewSchema } from '../effects-director.js';

const regions = [
  { id: 'flowers', label: 'Flower crown', x: .12, y: .3, width: .25, height: .2 },
  { id: 'boat', label: 'Small boat', x: .1, y: .6, width: .3, height: .15 },
  { id: 'region-overview', x: 0, y: 0, width: 1, height: 1 },
];
const narration = { cues: [
  { start: 0, end: 5, text: 'A flower crown catches the sunlight.' },
  { start: 15, end: 20, text: 'Below them a small boat crosses the sea.' },
] };
const flower = () => ({
  region_id: 'flowers', object_label: 'Flower crown', start_seconds: 1, end_seconds: 4,
  narration_excerpt: 'flower crown', reason: 'Reveal the warm floral detail as it is named.', look: 'gentle',
  selection_box: { x: .15, y: .32, width: .15, height: .13 },
  positive_points: [{ x: .22, y: .38 }], negative_points: [{ x: .31, y: .38 }],
});
const boat = () => ({
  ...flower(), region_id: 'boat', object_label: 'Small boat', start_seconds: 16, end_seconds: 19,
  narration_excerpt: 'small boat', selection_box: { x: .12, y: .62, width: .22, height: .1 },
  positive_points: [{ x: .2, y: .68 }], negative_points: [{ x: .35, y: .68 }],
});
const issues = (effects: any[], duration = 60, spoken: any = narration) => effectDirectionIssues({ visual_effects: effects }, duration, regions, spoken).join('; ');

test('a restrained empty direction and two grounded accents are valid', () => {
  assert.deepEqual(effectDirectionIssues({ visual_effects: [] }, 60, regions, narration), []);
  assert.deepEqual(effectDirectionIssues({ visual_effects: [flower(), boat()] }, 60, regions, narration), []);
  assert.deepEqual(effectBudget(60), { maximum: 4, totalSeconds: 15, minimumSeconds: 2, maximumSeconds: 4, maximumBoxArea: .25 });
  assert.equal(effectBudget(4).minimumSeconds, .8);
  assert.equal(effectBudget(4).maximumSeconds, 1);
  assert.equal(effectBudget(0).maximum, 0);
});

test('montage schema adds effects without altering the existing camera contract', () => {
  assert.equal(montageSchema.properties.shots, shotsSchema.properties.shots);
  assert.equal(montageSchema.properties.visual_effects, effectDirectionSchema.properties.visual_effects);
  assert.deepEqual(montageSchema.required, ['shots', 'visual_effects']);
  assert.ok(!('maxItems' in effectDirectionSchema.properties.visual_effects));
});

test('effect prompt explains selective use and preserves connected camera movement', () => {
  const prompt = effectDirectionInstructions(60);
  assert.ok(prompt.split(/\s+/).length < 420);
  assert.match(prompt, /Zero effects is a good choice/);
  assert.match(prompt, /never add a cut, snap the camera/);
  assert.match(prompt, /may span them/);
  assert.match(prompt, /SOURCE image/);
  assert.match(prompt, /actual spoken phrase/);
  assert.match(effectReviewInstructions(), /1-based/);
  assert.match(effectReviewInstructions(), /Reject a rectangular crop/);
  assert.match(effectReviewInstructions(), /GREEN mask overlay/);
  assert.match(effectReviewInstructions(), /EVERY pixel/);
  assert.match(effectReviewInstructions(), /retained face, neck, skin/);
  assert.match(effectReviewInstructions(), /sculpture or a broad blue/);
  assert.match(effectReviewInstructions(), /ORIGINAL full painting/);
  assert.match(effectReviewInstructions(), /final review, return repair=null/);
  const review = effectReviewSchema.properties.reviews.items;
  assert.ok(review.required.includes('repair'));
  assert.equal(review.properties.repair.anyOf[0].type, 'null');
  assert.deepEqual(review.properties.repair.anyOf[1].required, ['coordinate_space', 'selection_box', 'positive_points', 'negative_points']);
  assert.deepEqual(review.properties.repair.anyOf[1].properties.coordinate_space.enum, ['detail_crop', 'source']);
  assert.match(effectReviewInstructions(), /Prefer coordinate_space="detail_crop"/);
  assert.match(effectReviewInstructions(), /application maps it back to the painting/);
});

test('validation rejects unknown and full-composition targets and unsafe source coordinates', () => {
  assert.match(issues([{ ...flower(), region_id: 'invented' }]), /supplied detail/);
  assert.match(issues([{ ...flower(), region_id: 'region-overview' }]), /full composition/);
  assert.match(issues([{ ...flower(), selection_box: { x: 0, y: 0, width: 1, height: 1 } }]), /25%/);
  assert.match(issues([{ ...flower(), selection_box: { x: .9, y: .9, width: .2, height: .2 } }]), /inside the source image/);
  assert.match(issues([{ ...flower(), selection_box: { x: .7, y: .7, width: .1, height: .1 }, positive_points: [{ x: .75, y: .75 }] }]), /correspond to its supplied region/);
  assert.match(issues([{ ...flower(), positive_points: [{ x: '0.2', y: .4 }] }]), /numeric source coordinates/);
  assert.match(issues([{ ...flower(), positive_points: [{ x: .9, y: .9 }] }]), /inside the object selection box/);
  assert.match(issues([{ ...flower(), negative_points: flower().positive_points }]), /same pixel/);
});

test('automatic effects respect the voice, duration budget and nonoverlapping original targets', () => {
  assert.match(issues([{ ...flower(), start_seconds: -1, end_seconds: 2 }]), /within the narration/);
  assert.match(issues([{ ...flower(), start_seconds: 58, end_seconds: 61 }]), /within the narration/);
  assert.match(issues([{ ...flower(), start_seconds: 1, end_seconds: 9 }]), /hold for/);
  assert.match(issues([{ ...flower(), start_seconds: '1' }]), /numeric timestamps/);
  assert.match(issues([{ ...flower(), start_seconds: Number.NaN }]), /numeric timestamps/);
  assert.match(issues([flower(), { ...boat(), start_seconds: 2, end_seconds: 5 }], 60, undefined), /do not overlap/);
  assert.match(issues([flower(), { ...flower(), start_seconds: 16, end_seconds: 19 }]), /repeat the same object/);
  assert.match(issues([flower(), { ...flower(), object_label: 'Flowers in her hair', start_seconds: 16, end_seconds: 19 }]), /repeat the same target/);
  assert.match(issues([flower(), boat()], 15), /at most 1/);
  assert.match(issues([flower()], 10), /25%/);
});

test('narration excerpts must quote real words and occur during the accent', () => {
  assert.match(issues([{ ...flower(), narration_excerpt: 'a scarlet butterfly' }]), /actually spoken/);
  assert.match(issues([{ ...flower(), start_seconds: 30, end_seconds: 33 }]), /time the effect/);
  assert.equal(issues([{ ...flower(), narration_excerpt: 'FLOWER, crown' }]), '');
  assert.equal(issues([{ ...flower(), narration_excerpt: 'flower crown' }], 60, 'A flower crown catches the sunlight.'), '');
  const words = { words: [
    { word: 'Flower', start: 1.2, end: 1.6 },
    { word: 'crown', start: 1.6, end: 2.1 },
    { word: 'and', start: 4, end: 4.2 },
    { word: 'flower', start: 20, end: 20.4 },
    { word: 'crown', start: 20.4, end: 21 },
  ] };
  assert.equal(issues([{ ...flower(), start_seconds: 19.5, end_seconds: 22.5 }], 60, words), '');
  assert.match(issues([{ ...flower(), start_seconds: 9, end_seconds: 12 }], 60, words), /time the effect/);
});

test('malformed objects produce useful issues without throwing', () => {
  assert.match(effectDirectionIssues(null, 60, regions).join(), /must be an array/);
  assert.match(issues([null, [], 1]), /must be an object/);
  assert.match(issues([{ ...flower(), selection_box: null, positive_points: null, negative_points: {} }]), /selection_box/);
  assert.match(issues([{ ...flower(), look: 'dramatic', object_label: '', reason: '', narration_excerpt: '' }]), /exact visible object/);
  assert.match(issues([{ ...flower(), positive_points: [null], negative_points: [null] }]), /numeric source coordinates/);
});
