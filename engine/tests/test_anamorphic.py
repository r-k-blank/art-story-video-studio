import unittest

import numpy as np

from art_engine.camera_renderer import ANAMORPHIC, anamorphic_affine, anamorphic_at, anamorphic_camera, anamorphic_scale, camera_frame_drawer, normalize_anamorphic

# The same literals as tests/anamorphic.test.ts (app/static/anamorphic.js).
BEAT = {"start_seconds": 2, "end_seconds": 7, "x": .5, "y": .8, "anamorphic": {"angle_deg": 153, "factor": .25}}


class AnamorphicViewTests(unittest.TestCase):
    def test_settings_are_folded_and_bounded_like_the_preview(self):
        self.assertEqual(normalize_anamorphic({"angle_deg": 153, "factor": .25}), {"angle_deg": -27.0, "factor": .25})
        self.assertEqual(normalize_anamorphic({"angle_deg": 90, "factor": .5}), {"angle_deg": -90.0, "factor": .5})
        for value in ({"angle_deg": 0, "factor": .1}, {"angle_deg": 0, "factor": .95}, {"angle_deg": "x", "factor": .5}, None, [1]):
            self.assertIsNone(normalize_anamorphic(value))
        self.assertEqual(ANAMORPHIC["wall_rgb"], (20, 22, 24))

    def test_the_painting_turns_away_holds_and_turns_back_within_its_beat(self):
        for time, expected in ((2, 1.0), (3.5, .625), (5.5, .25), (6.75, .625)):
            self.assertAlmostEqual(anamorphic_scale(BEAT, time), expected, places=9)
        self.assertIsNone(anamorphic_scale(BEAT, 7))
        self.assertIsNone(anamorphic_scale(BEAT, 1.99))
        self.assertIsNone(anamorphic_scale({**BEAT, "end_seconds": 3.2}, 2.5), "a beat under 1.5 s never turns")
        view = anamorphic_at([{"start_seconds": 0, "end_seconds": 2, "x": .5, "y": .5}, BEAT], 5.5)
        self.assertEqual(view["pivot"], (.5, .8))
        self.assertEqual(view["angle_deg"], -27.0)
        self.assertAlmostEqual(view["scale"], .25)

    def test_the_affine_expands_the_camera_view_about_the_pivot(self):
        camera = np.array([[1., 0., 0.], [0., 1., 0.]])
        turned = anamorphic_affine(camera, 100, 100, {"pivot": (.5, .5), "angle_deg": 0, "scale": .5})
        self.assertTrue(np.allclose(turned @ np.array([60., 50., 1.]), [70., 50.]))
        vertical = anamorphic_affine(camera, 100, 100, {"pivot": (.5, .5), "angle_deg": 90, "scale": .5})
        self.assertTrue(np.allclose(vertical @ np.array([50., 60., 1.]), [50., 70.]))

    def test_a_turned_frame_shows_the_painting_narrowed_on_the_wall(self):
        image = np.full((300, 400, 3), 200, dtype=np.uint8)
        draw, _ = camera_frame_drawer(image, {"beats": []}, 400, 300)
        facing, _, coverage = draw(.5, .5, 1.0)
        self.assertIsNone(coverage)
        turned, matrix, coverage = draw(.5, .5, 1.0, {"pivot": (.5, .5), "angle_deg": 0, "scale": .25, "turn": 1.0, "zoom": None})
        self.assertEqual(tuple(int(v) for v in turned[150, 5]), ANAMORPHIC["wall_rgb"][::-1], "the wall shows beside the turned painting")
        self.assertEqual(tuple(int(v) for v in turned[150, 200]), (200, 200, 200), "the pivot stays painted")
        painted = np.where(coverage[150] > .5)[0]
        self.assertAlmostEqual((painted[-1] - painted[0] + 1) / 400, .25, delta=.01)
        self.assertTrue(np.array_equal(facing, image))

    def test_while_the_painting_turns_the_camera_moves_onto_the_pivot(self):
        self.assertEqual(normalize_anamorphic({"angle_deg": -24, "factor": .2, "zoom": 2.9}), {"angle_deg": -24.0, "factor": .2, "zoom": 2.9})
        self.assertIsNone(normalize_anamorphic({"angle_deg": -24, "factor": .2, "zoom": 5}))
        self.assertIsNone(normalize_anamorphic({"angle_deg": -24, "factor": .2, "zoom": .8}))
        view = anamorphic_at([{**BEAT, "anamorphic": {"angle_deg": -24, "factor": .2, "zoom": 2.9}}], 3.5)
        self.assertAlmostEqual(view["turn"], .5)
        x, y, zoom = anamorphic_camera(view, (.5, .6), 1.45)
        self.assertAlmostEqual(x, .5)
        self.assertAlmostEqual(y, .7)
        self.assertAlmostEqual(zoom, (1.45 * 2.9) ** .5, places=9)
        self.assertIsNone(anamorphic_at([BEAT], 3.5)["zoom"])


if __name__ == "__main__":
    unittest.main()
