import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compositeEffectPixels, effectStrength, suggestEffectTiming } from '../app/static/visual-effects.js';

test('spotlight envelope eases in and out symmetrically and fits short moments', () => {
  const effect = { start_seconds: 2, end_seconds: 5, fade_seconds: .5 };
  assert.equal(effectStrength(effect, 2), 0);
  assert.equal(effectStrength(effect, 5), 0);
  assert.equal(effectStrength(effect, 2.25), .5);
  assert.equal(effectStrength(effect, 4.75), .5);
  assert.equal(effectStrength(effect, 3), 1);
  assert.ok(effectStrength(effect, 2.01) < .0001);
  assert.equal(effectStrength({ start_seconds: 0, end_seconds: .2, fade_seconds: .45 }, .1), 1);
  assert.equal(effectStrength({ start_seconds: 1, end_seconds: 1 }, 1), 0);
});

test('adding a spotlight avoids compact-caption flashes and stays inside the video', () => {
  assert.deepEqual(suggestEffectTiming(5, 20, { start: 5, end: 5.35 }), { start_seconds: 4.94, end_seconds: 7.34 });
  assert.deepEqual(suggestEffectTiming(19.9, 20), { start_seconds: 17, end_seconds: 20 });
  const tinyVideo = suggestEffectTiming(0, 1.3);
  assert.deepEqual(tinyVideo, { start_seconds: 0, end_seconds: 1.3 });
  const longCue = suggestEffectTiming(3, 20, { start: 3, end: 12 });
  assert.equal(longCue.end_seconds - longCue.start_seconds, 4);
});

const pixels = () => new Uint8ClampedArray([200, 80, 20, 255, 50, 180, 230, 255, 180, 30, 90, 255]);
const mask = (...alphas: number[]) => new Uint8ClampedArray(alphas.flatMap((alpha) => [255, 255, 255, alpha]));
const effect = { background_saturation: 0, background_darkness: .2 };

test('the selected subject retains its exact color throughout the fade', () => {
  for (const strength of [.01, .25, .5, 1]) {
    const original = pixels();
    const result = compositeEffectPixels(pixels(), [{ effect, mask: mask(255, 0, 0), strength }]);
    assert.deepEqual([...result.slice(0, 4)], [...original.slice(0, 4)]);
    assert.notDeepEqual([...result.slice(4, 7)], [...original.slice(4, 7)]);
    assert.equal(result[7], 255);
  }
});

test('overlapping spotlights preserve both subjects and compose independently of row order', () => {
  const layers = [
    { effect, mask: mask(255, 0, 0), strength: 1 },
    { effect: { background_saturation: .25, background_darkness: .08 }, mask: mask(0, 255, 0), strength: 1 },
  ];
  const result = compositeEffectPixels(pixels(), layers);
  assert.deepEqual(result, compositeEffectPixels(pixels(), [...layers].reverse()));
  assert.deepEqual([...result.slice(0, 8)], [...pixels().slice(0, 8)]);
  assert.equal(result[8], result[9]);
  assert.equal(result[9], result[10]);
});

test('zero-strength and absent effects leave the artwork unchanged', () => {
  assert.deepEqual(compositeEffectPixels(pixels(), []), pixels());
  assert.deepEqual(compositeEffectPixels(pixels(), [{ effect, mask: mask(0, 0, 0), strength: 0 }]), pixels());
});
