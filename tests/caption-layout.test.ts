import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCaptionTimeline, captionAt, captionEvents, captionMetrics, estimateTextWidth } from '../app/static/caption-layout.js';

const timedWords = (text: string, spacing = 0.32) => text.split(/\s+/).map((word, index) => ({ word, start: index * spacing, end: (index + 1) * spacing - 0.02 }));

test('vertical phrases remain compact, complete and within two safe lines at every size', () => {
  const text = "On this marble terrace three women share a moment above the Mediterranean. One bends over the parapet, flower-crowned dark hair lowered toward a galley rowing across turquoise water.";
  const words = timedWords(text);
  for (const size of ['small', 'medium', 'large', 'xlarge']) {
    for (const [width, height] of [[1080, 1920], [540, 960], [1920, 1080]]) {
      const timeline = buildCaptionTimeline({ words, width, height, size });
      const metrics = captionMetrics(width, height, size);
      assert.equal(timeline.flatMap((phrase) => phrase.words).map((word) => word.word).join(' '), text);
      assert.ok(timeline.every((phrase) => phrase.words.length <= (height > width ? 3 : 4)));
      assert.ok(timeline.every((phrase) => phrase.lines.length <= 2));
      assert.ok(timeline.every((phrase) => phrase.lines.every((line) => estimateTextWidth(line.text, phrase.fontSize) <= metrics.maxWidth + 0.01)));
      assert.deepEqual(timeline.flatMap((phrase) => phrase.words).map(({ word, start, end }) => ({ word, start, end })), words);
    }
  }
});

test('balanced grouping avoids one-word final flashes without merging over the word limit', () => {
  const timeline = buildCaptionTimeline({ words: timedWords('A hidden symbol tells another story') });
  assert.deepEqual(timeline.map((phrase) => phrase.words.length), [3, 3]);
  const four = buildCaptionTimeline({ words: timedWords('Three women watch silently') });
  assert.deepEqual(four.map((phrase) => phrase.words.length), [2, 2]);
});

test('preview and ASS events use exactly the same phrase and highlight boundaries', () => {
  const timeline = buildCaptionTimeline({ words: timedWords('One hand reaches toward the small golden flower.') });
  const events = captionEvents(timeline);
  for (const event of events) {
    const preview = captionAt(timeline, (event.start + event.end) / 2);
    assert.ok(preview);
    assert.equal(preview.activeIndex, event.activeIndex);
    assert.deepEqual(preview.lines, event.phrase.lines);
    assert.equal(preview.start, event.phrase.start);
    assert.equal(preview.end, event.phrase.end);
  }
  assert.ok(events.every((event, index) => !index || event.start >= events[index - 1].end));
});

test('a breath clears captions and punctuation keeps sentences separate', () => {
  const words = [...timedWords('Look below.'), ...timedWords('A tiny bird.').map((word) => ({ ...word, start: word.start + 3, end: word.end + 3 }))];
  const timeline = buildCaptionTimeline({ words });
  assert.equal(captionAt(timeline, 2), null);
  assert.equal(timeline[0].words.map((word) => word.word).join(' '), 'Look below.');
  assert.equal(timeline[1].start, 3);
});

test('manual subtitle display is compact and complete without pretending word alignment', () => {
  const text = 'A manually edited subtitle contains words the recognizer never heard.';
  const cues = [{ start: 1.4, end: 5.9, text }, { start: 7, end: 8, text: 'Next sentence.' }];
  const original = structuredClone(cues);
  const timeline = buildCaptionTimeline({ cues, width: 1080, height: 1920, size: 'xlarge' });
  assert.equal(timeline.flatMap((phrase) => phrase.words).map((word) => word.word).join(' '), text + ' Next sentence.');
  assert.ok(timeline.every((phrase) => phrase.estimatedTiming && phrase.words.length <= 3));
  assert.equal(timeline[0].start, 1.4);
  assert.equal(timeline.at(-2).end, 5.9);
  assert.equal(timeline.at(-1).end, 8);
  assert.equal(captionAt(timeline, 6), null);
  assert.ok(captionEvents(timeline).every((event) => event.activeIndex === -1));
  assert.equal(captionAt(timeline, 2)?.activeIndex, -1);
  assert.deepEqual(cues, original);
});

test('an indivisible long name shrinks rather than overflowing or losing letters', () => {
  const word = 'Pneumonoultramicroscopicsilicovolcanoconiosis';
  const timeline = buildCaptionTimeline({ words: timedWords(word), width: 540, height: 960, size: 'xlarge' });
  assert.equal(timeline[0].lines[0].text, word);
  assert.ok(timeline[0].fontSize < captionMetrics(540, 960, 'xlarge').fontSize);
  assert.ok(estimateTextWidth(word, timeline[0].fontSize) <= captionMetrics(540, 960, 'xlarge').maxWidth);
});

test('empty or invalid timing does not create blank caption events', () => {
  assert.deepEqual(buildCaptionTimeline({ words: [{ word: '', start: 0, end: 1 }, { word: 'x', start: NaN, end: 2 }], cues: [] }), []);
  assert.deepEqual(buildCaptionTimeline({ cues: [{ start: 3, end: 2, text: 'Invalid range' }] }), []);
});
