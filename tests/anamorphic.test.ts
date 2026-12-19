import assert from "node:assert/strict";
import { test } from "node:test";
import { ANAMORPHIC, anamorphicAt, anamorphicCamera, anamorphicScale, normalizeAnamorphic } from "../app/static/anamorphic.js";

// The same literals as engine/tests/test_anamorphic.py (camera_renderer.py).
const BEAT = { start_seconds: 2, end_seconds: 7, x: .5, y: .8, anamorphic: { angle_deg: 153, factor: .25 } };

test("anamorphic settings are folded and bounded like the renderer", () => {
  assert.deepEqual(normalizeAnamorphic({ angle_deg: 153, factor: .25 }), { angle_deg: -27, factor: .25 });
  assert.deepEqual(normalizeAnamorphic({ angle_deg: 90, factor: .5 }), { angle_deg: -90, factor: .5 });
  for (const value of [{ angle_deg: 0, factor: .1 }, { angle_deg: 0, factor: .95 }, { angle_deg: "x", factor: .5 }, null, [1]])
    assert.equal(normalizeAnamorphic(value), null);
  assert.deepEqual(ANAMORPHIC.wall, [20, 22, 24]);
});

test("the painting turns away, holds and turns back within its beat", () => {
  for (const [time, expected] of [[2, 1], [3.5, .625], [5.5, .25], [6.75, .625]] as const)
    assert.ok(Math.abs(anamorphicScale(BEAT, time)! - expected) < 1e-9, `${time}`);
  assert.equal(anamorphicScale(BEAT, 7), null);
  assert.equal(anamorphicScale(BEAT, 1.99), null);
  assert.equal(anamorphicScale({ ...BEAT, end_seconds: 3.2 }, 2.5), null, "a beat under 1.5 s never turns");
  const view = anamorphicAt([{ start_seconds: 0, end_seconds: 2, x: .5, y: .5 }, BEAT], 5.5)!;
  assert.deepEqual(view.pivot, [.5, .8]); assert.equal(view.angle_deg, -27); assert.ok(Math.abs(view.scale - .25) < 1e-12);
});

test("while the painting turns, the camera moves onto the pivot and closes in to the setting's zoom", () => {
  assert.deepEqual(normalizeAnamorphic({ angle_deg: -24, factor: .2, zoom: 2.9 }), { angle_deg: -24, factor: .2, zoom: 2.9 });
  assert.equal(normalizeAnamorphic({ angle_deg: -24, factor: .2, zoom: 5 }), null);
  assert.equal(normalizeAnamorphic({ angle_deg: -24, factor: .2, zoom: .8 }), null);
  const view = anamorphicAt([{ ...BEAT, anamorphic: { angle_deg: -24, factor: .2, zoom: 2.9 } }], 3.5)!;
  assert.ok(Math.abs(view.turn - .5) < 1e-12); assert.equal(view.zoom, 2.9);
  const camera = anamorphicCamera(view, [.5, .6], 1.45);
  assert.ok(Math.abs(camera.x - .5) < 1e-12 && Math.abs(camera.y - .7) < 1e-12);
  assert.ok(Math.abs(camera.zoom - Math.sqrt(1.45 * 2.9)) < 1e-9);
  assert.equal(anamorphicAt([BEAT], 3.5)!.zoom, null, "without a zoom the camera keeps its own");
});
