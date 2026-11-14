import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cameraBudget, directorIssues, directorInstructions, normalizeDirectorTiming } from '../camera-director.js';

test('detailed pacing permits a larger purposeful shot budget', () => {
  assert.equal(cameraBudget(53.27, 'detailed').targetCount, 18);
  assert.ok(cameraBudget(53.27, 'detailed').maximum > cameraBudget(53.27, 'calm').maximum);
  assert.match(directorInstructions(53.27, 'detailed'), /word timestamps/);
});
test('director validation rejects sparse, unknown, overlapping and incomplete plans', () => {
  assert.ok(directorIssues({ shots: [{ start_seconds: 0, end_seconds: 53, region_id: 'unknown' }] }, 53, ['figure'], 'detailed').length);
  const shots = Array.from({ length: 6 }, (_, index) => ({ start_seconds: index * 3, end_seconds: (index + 1) * 3, region_id: 'figure' }));
  assert.deepEqual(directorIssues({ shots }, 18, ['figure'], 'detailed'), []);
  const invalid = structuredClone(shots); invalid[2].start_seconds = 7;
  assert.match(directorIssues({ shots: invalid }, 18, ['figure'], 'detailed').join(), /gap or overlap/);
});
test('repairable timing deviations do not discard a useful camera plan', () => {
  const boundaries = [0, 3, 6, 7.6, 12, 15, 18];
  const shots = boundaries.slice(0, -1).map((start, i) => ({ start_seconds: start, end_seconds: boundaries[i + 1], region_id: 'figure' }));
  assert.deepEqual(directorIssues({ shots }, 18, ['figure'], 'detailed'), []);
});
test('prompt guides connected movement without forcing a cut for distance', () => {
  const prompt = directorInstructions(53.27, 'detailed');
  assert.ok(prompt.split(/\s+/).length < 350);
  assert.match(prompt, /Movement and transition are separate/);
  assert.match(prompt, /follow her gaze to the boat/);
  assert.match(prompt, /cut when the story turns/);
  assert.match(prompt, /distance alone does not require a cut/);
  assert.match(prompt, /guided_pan/);
  assert.match(prompt, /first start_seconds=0/);
  assert.match(prompt, /every end_seconds equals the next start_seconds/);
  assert.match(prompt, /final end_seconds=53\.27/);
  assert.match(prompt, /audio tail/);
});

function plan(boundaries: number[]) {
  return {
    shots: boundaries.slice(0, -1).map((start, index) => ({
      start_seconds: start, end_seconds: boundaries[index + 1], region_id: 'figure',
      motion: index ? 'guided_pan' : 'hook_reveal', from_region_id: 'context',
      transition: index === 2 ? 'hard_cut' : 'continuous', reason: `Spoken idea ${index}`,
    })),
    visual_effects: [{ id: 'preserved-accent', start_seconds: 4, end_seconds: 6 }],
  };
}
const regions = ['figure', 'context'];

test('a final spoken word before the audio tail preserves the AI plan and exact media coverage', () => {
  // The affected Poor Poet project: media41.38s, last aligned word40.96s.
  const original = plan(Array.from({ length: 15 }, (_, index) => index * 40.96 / 14));
  const snapshot = structuredClone(original);
  const repaired = normalizeDirectorTiming(original, 41.38, { words: [{ start: 0, end: 40.96 }] });
  assert.deepEqual(directorIssues(repaired, 41.38, regions, 'detailed'), []);
  assert.equal(repaired.shots.at(-1).end_seconds, 41.38);
  assert.equal(repaired.shots.length, 14);
  assert.deepEqual(repaired.shots.slice(0, -1), original.shots.slice(0, -1));
  assert.deepEqual(repaired.shots.at(-1), { ...original.shots.at(-1), end_seconds: 41.38 });
  assert.deepEqual(repaired.visual_effects, original.visual_effects);
  assert.deepEqual(original, snapshot);
});

test('short aligned pauses join at the next chosen shot start without shifting later ideas', () => {
  const original = plan([0, 3.2, 6, 9, 12, 15, 18]);
  original.shots[0].end_seconds = 2.8;
  const repaired = normalizeDirectorTiming(original, 18, { words: [{ start: 0, end: 2.8 }, { start: 3.2, end: 18 }] });
  assert.equal(repaired.shots[0].end_seconds, 3.2);
  assert.deepEqual(repaired.shots.slice(1), original.shots.slice(1));
  assert.deepEqual(directorIssues(repaired, 18, regions, 'detailed'), []);
});

test('leading silence and rounding receive exact boundaries, with cue-only alignment supported', () => {
  const original = plan([0.4, 3, 6, 9, 12, 15, 18.1]);
  original.shots[1].start_seconds = 3.1;
  const repaired = normalizeDirectorTiming(original, 18, { cues: [{ start: .4, end: 18 }] });
  assert.equal(repaired.shots[0].start_seconds, 0);
  assert.equal(repaired.shots[0].end_seconds, 3.1);
  assert.equal(repaired.shots.at(-1).end_seconds, 18);
  assert.deepEqual(directorIssues(repaired, 18, regions, 'detailed'), []);
});

test('a speech-containing gap or a missing narrated ending still requires AI correction', () => {
  const original = plan([0, 3.2, 6, 9, 12, 15, 17.5]);
  original.shots[0].end_seconds = 2.8;
  const repaired = normalizeDirectorTiming(original, 18, { words: [{ start: 0, end: 18 }] });
  assert.deepEqual(repaired, original);
  const issues = directorIssues(repaired, 18, regions, 'detailed').join();
  assert.match(issues, /gap or overlap/);
  assert.match(issues, /full narration duration/);
});

test('unknown, malformed or suspiciously long silence is never treated as proof of coverage', () => {
  const original = plan([0, 3, 6, 9, 12, 15, 17.5]);
  for (const narration of [{}, { words: [{ start: 0, end: NaN }] }, { words: [{ start: 0, end: 17.5 }, { start: -1, end: 0 }] }]) {
    const repaired = normalizeDirectorTiming(original, 18, narration);
    assert.equal(repaired.shots.at(-1).end_seconds, 17.5);
    assert.match(directorIssues(repaired, 18, regions, 'detailed').join(), /full narration duration/);
  }
  const tooLong = normalizeDirectorTiming(original, 20, { words: [{ start: 0, end: 17.5 }] });
  assert.equal(tooLong.shots.at(-1).end_seconds, 17.5);
});

test('meaningful overlaps, reversed shots and invalid numeric timings are preserved for rejection', () => {
  const overlapping = plan([0, 3, 6, 9, 12, 15, 18]);
  overlapping.shots[0].end_seconds = 3.4;
  const repaired = normalizeDirectorTiming(overlapping, 18, { words: [{ start: 0, end: 18 }] });
  assert.deepEqual(repaired, overlapping);
  assert.match(directorIssues(repaired, 18, regions, 'detailed').join(), /gap or overlap/);
  for (const timestamps of [
    { start_seconds: -.1, end_seconds: 3 }, { start_seconds: 0, end_seconds: Infinity },
    { start_seconds: 3, end_seconds: 2 }, { start_seconds: '0', end_seconds: 3 },
  ]) {
    const invalid = plan([0, 3, 6, 9, 12, 15, 18]);
    Object.assign(invalid.shots[0], timestamps);
    assert.ok(directorIssues(normalizeDirectorTiming(invalid, 18), 18, regions, 'detailed').length);
  }
  assert.match(directorIssues({ shots: [null] }, 18, regions, 'detailed').join(), /shot object/);
  assert.match(directorIssues({ shots: [{ start_seconds: 0, end_seconds: NaN, region_id: 'figure' }] }, 3, regions, 'detailed').join(), /full narration duration/);
});
