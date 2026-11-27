"""SH1-02: the first frame shows the hook's subject, already moving, and every
region gets an informative opening-frame score in the real vertical crop."""
import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_framing import visible_fraction
from art_engine.camera_renderer import build_camera_path
from art_engine.editorial_planner import _open_on_the_hook
from art_engine.image_analysis import analyze_image


def _painting(path: Path) -> None:
    # A quiet, flat field on the right; a bright, high-contrast detail on the left.
    image = np.full((900, 1200, 3), (70, 80, 90), np.uint8)
    rng = np.random.default_rng(7)
    image[250:650, 120:480] = rng.integers(0, 255, (400, 360, 3), dtype=np.uint8)
    cv2.circle(image, (300, 450), 90, (250, 250, 250), -1)
    image[250:650, 760:1120] = (80, 88, 96)
    cv2.imwrite(str(path), image)


class FirstFrameScoreTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.image = Path(self.folder.name) / "painting.png"
        _painting(self.image)
        semantic = {"focal_regions": [
            {"label": "Bright detail", "x": 120 / 1200, "y": 250 / 900, "width": 360 / 1200, "height": 400 / 900, "reason": "A lit object."},
            {"label": "Quiet wall", "x": 760 / 1200, "y": 250 / 900, "width": 360 / 1200, "height": 400 / 900, "reason": "Plain plaster."},
            {"label": "Her face", "x": 540 / 1200, "y": 40 / 900, "width": 160 / 1200, "height": 170 / 900, "reason": "The sitter's gaze."},
        ]}
        self.result = analyze_image(str(self.image), semantic)

    def tearDown(self):
        self.folder.cleanup()

    def test_scores_sit_beside_the_regions_and_skip_the_overview(self):
        first = self.result["first_frame"]
        self.assertEqual(first["version"], 1)
        self.assertEqual(first["aspect"], "9:16")
        ids = {region["id"] for region in self.result["regions"]}
        self.assertNotIn("region-overview", first["regions"])
        self.assertTrue(set(first["regions"]) <= ids)
        self.assertNotIn("first_frame", self.result["regions"][1], "region lists sent to prompts stay unchanged")
        json.dumps(first)
        for metrics in first["regions"].values():
            self.assertTrue(0 <= metrics["score"] <= 100)
            self.assertTrue(0 <= metrics["region_visible"] <= 1)
            self.assertTrue(0 <= metrics["subject_share"] <= 1)
            self.assertGreaterEqual(metrics["zoom"], 1.0)

    def test_a_lit_contrasting_detail_scores_above_a_flat_wall_and_faces_are_named(self):
        by_label = {region["label"]: region["id"] for region in self.result["regions"]}
        scores = self.result["first_frame"]["regions"]
        bright, wall = scores[by_label["Bright detail"]], scores[by_label["Quiet wall"]]
        self.assertGreater(bright["score"], wall["score"])
        self.assertGreater(bright["contrast"], wall["contrast"])
        self.assertGreater(bright["saliency_ratio"], wall["saliency_ratio"])
        face = scores[by_label["Her face"]]
        self.assertTrue(face["face"])
        self.assertEqual(face["face_evidence"], "label")
        self.assertFalse(wall["face"])


class OpeningFrameTests(unittest.TestCase):
    region = {"id": "region-2", "label": "The letter", "x": .3, "y": .35, "width": .2, "height": .3,
              "anchor_x": .4, "anchor_y": .5, "kind": "object"}

    def test_a_reveal_that_would_crop_the_subject_starts_wider(self):
        beat = {"region_id": "region-2", "x": .4, "y": .5, "zoom": 1.4, "edit_instruction": "hook_reveal",
                "hook_x": .4, "hook_y": .5, "hook_zoom": 3.6}
        document = {"source_aspect": 1.0, "format": "vertical"}
        target_share = visible_fraction(self.region, beat, 1.0, 9 / 16)
        repairs = _open_on_the_hook([beat], [self.region], document)
        self.assertEqual(len(repairs), 1)
        self.assertIn("complete in the first frame", repairs[0])
        self.assertLess(beat["hook_zoom"], 3.6)
        self.assertGreater(beat["hook_zoom"], 1.4)
        opening = {"x": beat["hook_x"], "y": beat["hook_y"], "zoom": beat["hook_zoom"]}
        self.assertGreaterEqual(visible_fraction(self.region, opening, 1.0, 9 / 16), min(.98, target_share) - .011)
        # The renderer starts exactly there and is already moving.
        path, _ = build_camera_path({"fps": 30, "duration": 4, "beats": [{**beat, "start_seconds": 0, "end_seconds": 4}]})
        np.testing.assert_allclose(path[0], [.4, .5, beat["hook_zoom"]], atol=1e-6)
        self.assertGreater(float(np.linalg.norm(path[1] - path[0])), 1e-5)

    def test_a_reveal_without_room_becomes_a_push_and_a_fitting_one_is_kept(self):
        tight = {"region_id": "region-2", "x": .4, "y": .5, "zoom": 2.2, "edit_instruction": "hook_reveal", "hook_zoom": 2.6}
        repairs = _open_on_the_hook([tight], [{**self.region, "width": .5, "height": .62, "x": .15, "y": .19}], {"source_aspect": 1.0})
        self.assertIn("opens with a push", repairs[0])
        self.assertEqual(tight["edit_instruction"], "slow_push")
        self.assertNotIn("hook_zoom", tight)
        small = {**self.region, "width": .05, "height": .05, "x": .375, "y": .475}
        fitting = {"region_id": "region-2", "x": .4, "y": .5, "zoom": 1.3, "edit_instruction": "hook_reveal", "hook_zoom": 1.5}
        self.assertEqual(_open_on_the_hook([fitting], [small], {"source_aspect": 1.0}), [])
        self.assertEqual(fitting["hook_zoom"], 1.5)


if __name__ == "__main__":
    unittest.main()
