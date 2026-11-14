import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { renderSyntheticPng, resolveScene, type Scene } from './fixtures/voice/render-synthetic-scene.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/voice/${name}`, import.meta.url), 'utf8'));
const catalog = fixture('catalog.json');
const sources = fixture('sources.json');
const scenePack = fixture('scenes.json');
const cases: any[] = catalog.cases;
const scenes: Scene[] = scenePack.scenes;
const words = (script: string) => script.trim().split(/\s+/).length;

test('voice fixture catalog is versioned, local and explicitly not listened or approved', () => {
  for (const value of [catalog, sources, scenePack]) assert.equal(value.schema_version, 1);
  assert.equal(catalog.language, 'en');
  assert.equal(catalog.voice.provider, 'myvoice-local');
  assert.equal(catalog.voice.voice_id, '664d5833-ce69-44d0-bbab-35e0771f2987');
  assert.equal(catalog.voice.reference_mutation_allowed, false);
  assert.deepEqual(catalog.review_status, { editorial_fixture_only: true, human_approved: false, audio_generated: false, listening_status: 'not_listened' });
  assert.equal(new Set(cases.map(item => item.id)).size, cases.length);
  assert.match(catalog.duration_note, /Actual duration must be measured/);
});

test('every voice script fits current MyVoice character limits and preserves canonical text intent', () => {
  assert.deepEqual(catalog.limits, { max_characters: 2000, length_unit: 'unicode_code_points', max_passages: 24 });
  assert.deepEqual(catalog.text_preservation, {
    expected_source: 'script', mode: 'exact', normalization_allowed: false,
    splitter: 'myvoice.performance.split_passages', arbitrary_semantic_splits_allowed: false,
  });
  for (const item of cases) {
    assert.equal(typeof item.script, 'string', item.id);
    assert.ok(item.script.trim().length, item.id);
    assert.ok(Array.from(item.script).length <= catalog.limits.max_characters, item.id);
    assert.ok(item.script.split(/\n\s*\n/).length <= catalog.limits.max_passages, item.id);
    assert.ok(!/\[(?:sad|angry|whisper|curious|excited)|<break\b|<phoneme\b/i.test(item.script), item.id);
    assert.ok(item.qa_focus.includes('exact_text') || item.kind === 'negative', item.id);
  }
  // Paragraph count is only a conservative fixture check, not a copy of split_passages.
  // Integration must call the real MyVoice splitter/validator before synthesis.
});

test('30/60/90 second positive scripts have useful editorial budgets and closed visual payoffs', () => {
  const positive = cases.filter(item => item.kind === 'positive');
  assert.deepEqual(positive.map(item => item.target_seconds), [30, 60, 90]);
  for (const item of positive) {
    const count = words(item.script);
    assert.ok(count >= item.editorial_word_range[0] && count <= item.editorial_word_range[1], `${item.id}: ${count} words`);
    const roles = item.expected_roles;
    assert.ok(roles.some((role: any) => role.role === 'hook'), item.id);
    assert.ok(roles.some((role: any) => role.role === 'evidence'), item.id);
    assert.ok(roles.some((role: any) => role.role === 'payoff'), item.id);
    assert.equal(item.factualsource_status, 'synthetic_supported');
  }
});

test('all narrative anchors, region references and supported claims resolve in their fixture', () => {
  for (const item of cases) {
    const regions = item.scene_id ? resolveScene(item.scene_id, scenes).regions.map(region => region.id) : [];
    const records = item.source_ids.map((id: string) => {
      const source = sources.records.find((record: any) => record.id === id);
      assert.ok(source, `${item.id}: missing source ${id}`);
      return source;
    });
    for (const region of item.expected_visual_regions) assert.ok(regions.includes(region), `${item.id}: ${region}`);
    for (const role of item.expected_roles) {
      assert.ok(item.script.includes(role.text_anchor), `${item.id}: ${role.text_anchor}`);
      for (const id of role.region_ids) assert.ok(regions.includes(id), `${item.id}: ${id}`);
      for (const id of role.claim_ids || []) assert.ok(records.some((record: any) => record.supported_claims.some((claim: any) => claim.id === id)), `${item.id}: claim ${id}`);
    }
  }
});

test('weak sources and missing identity cannot masquerade as verified historical records', () => {
  for (const record of sources.records) {
    assert.equal(record.kind, 'synthetic_fixture');
    assert.match(record.uri, /^fixture:/);
    assert.ok(!record.url, 'No real museum URL or claim of documentary verification belongs in this fixture');
  }
  const weak = cases.find(item => item.id === 'weak-source-no-dramatic-claim');
  const weakSource = sources.records.find((item: any) => item.id === 'weak-unattributed-note');
  assert.deepEqual(weakSource.supported_claims, []);
  assert.deepEqual(weak.forbidden_claims, weakSource.rejected_claims);
  for (const claim of weak.forbidden_claims) assert.ok(!weak.script.includes(claim));
  assert.ok(weak.expected_behavior.includes('do_not_promote_weak_source'));
  const unknown = cases.find(item => item.id === 'unknown-identity-no-attribution');
  assert.equal(unknown.factualsource_status, 'unknown_identity');
  assert.ok(unknown.expected_behavior.includes('do_not_infer_date_or_intention'));
});

test('pronunciation challenge preserves foreign spellings and supplies no unaudited phonetic answer', () => {
  const item = cases.find(item => item.kind === 'pronunciation_challenge');
  assert.equal(item.target_seconds, null);
  assert.equal(item.factualsource_status, 'lexical_test_only');
  assert.equal(item.pronunciation_reference_status, 'human_audition_required_no_phonetic_answer_supplied');
  assert.ok(item.pronunciation_targets.includes('trompe-l\'œil'));
  for (const name of item.pronunciation_targets) assert.ok(item.script.includes(name), name);
  assert.ok(item.qa_focus.includes('manual_pronunciation_review'));
});

test('synthetic scenes have normalized geometry and a low-resolution case that rejects invented macro detail', () => {
  for (const declared of scenes) {
    const scene = resolveScene(declared.id, scenes);
    assert.equal(new Set(scene.regions.map(region => region.id)).size, scene.regions.length);
    for (const region of scene.regions) {
      const [x, y, width, height] = region.box;
      assert.ok([x, y, width, height].every(value => Number.isFinite(value) && value >= 0 && value <= 1));
      assert.ok(width > 0 && height > 0 && x + width <= 1 && y + height <= 1, region.id);
      assert.ok(region.rgb.length === 3 && region.rgb.every(value => Number.isInteger(value) && value >= 0 && value <= 255));
    }
  }
  const item = cases.find(item => item.id === 'small-image-no-invented-macro');
  const scene = resolveScene(item.scene_id, scenes);
  assert.deepEqual([scene.width, scene.height], [48, 72]);
  assert.ok(item.prohibited_requests.includes('macro_brushwork'));
  assert.ok(item.prohibited_requests.includes('invent_texture'));
  assert.deepEqual(item.expected_visual_regions, ['seated-figure', 'rear-figure']);
});

test('small synthetic PNG is reproducible and contains the declared geometry without external assets', () => {
  const scene = resolveScene('synthetic-portrait-low-resolution', scenes);
  const png = renderSyntheticPng(scene);
  assert.deepEqual(png, renderSyntheticPng(scene));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const chunks = new Map<string, Buffer>();
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    chunks.set(type, png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
    assert.ok(offset <= png.length);
  }
  const header = chunks.get('IHDR')!;
  assert.deepEqual([header.readUInt32BE(0), header.readUInt32BE(4), header[8], header[9]], [48, 72, 8, 2]);
  assert.ok(chunks.has('IEND'));
  const rows = inflateSync(chunks.get('IDAT')!);
  assert.equal(rows.length, 72 * (48 * 3 + 1));
  const pixel = (x: number, y: number) => Array.from(rows.subarray(y * 145 + 1 + x * 3, y * 145 + 4 + x * 3));
  assert.deepEqual(pixel(0, 0), [34, 38, 42]);
  assert.deepEqual(pixel(19, 57), [66, 108, 146]);
  assert.deepEqual(pixel(5, 28), [134, 85, 47]);
});
