import json
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_renderer import build_camera_path, camera_frame_drawer
from art_engine.cover_frames import GRID_BAND, MIN_CONTRAST, make_covers


def painting(width=1600, height=1200, bright=False):
    image = np.zeros((height, width, 3), dtype=np.uint8)
    image[:] = (235, 235, 235) if bright else (60, 90, 120)
    if not bright:
        cv2.rectangle(image, (80, 200), (480, 900), (20, 40, 200), -1)   # the "door"
        cv2.circle(image, (1150, 600), 160, (40, 180, 60), -1)          # a later detail
    for corner, colour in (((0, 0), (255, 0, 0)), ((width - 40, 0), (0, 255, 0)), ((0, height - 40), (0, 0, 255)), ((width - 40, height - 40), (255, 255, 0))):
        cv2.rectangle(image, corner, (corner[0] + 39, corner[1] + 39), colour, -1)
    return image


PLAN = {"fps": 30, "duration": 9, "width": 540, "height": 960, "beats": [
    {"start_seconds": 0, "end_seconds": 3, "x": .18, "y": .45, "zoom": 1.8, "edit_instruction": "slow_push", "region_id": "door", "focus_label": "the door"},
    {"start_seconds": 3, "end_seconds": 6, "x": .72, "y": .5, "zoom": 2.2, "edit_instruction": "guided_pan", "transition": "hard_cut", "focus_label": "the green circle"},
    {"start_seconds": 6, "end_seconds": 9, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "slow_pullback", "framing": "whole"},
]}


class CoverFramesTests(unittest.TestCase):
    def run_covers(self, text=None, image=None, plan=PLAN):
        directory = Path(tempfile.mkdtemp())
        cv2.imwrite(str(directory / "image.png"), painting() if image is None else image)
        (directory / "plan.json").write_text(json.dumps(plan), encoding="utf-8")
        (directory / "request.json").write_text(json.dumps({"width": 1080, "height": 1920, "text": text}), encoding="utf-8")
        report = make_covers(str(directory / "image.png"), str(directory / "plan.json"), str(directory / "request.json"), str(directory / "out"))
        return directory, report

    def test_candidates_are_hook_whole_and_the_closest_detail(self):
        directory, report = self.run_covers()
        self.assertEqual([c["id"] for c in report["candidates"]], ["hook", "whole", "closeup"])
        hook, whole, closeup = report["candidates"]
        self.assertAlmostEqual(hook["time_seconds"], .6)
        self.assertTrue(whole["whole_painting"])
        self.assertGreater(closeup["pose"]["zoom"], 1.35)
        self.assertIn("green circle", closeup["reason"])
        for candidate in report["candidates"]:
            frame = cv2.imread(str(directory / "out" / candidate["filename"]))
            self.assertEqual(frame.shape[:2], (1920, 1080))
            self.assertIsNone(candidate["text_filename"])

    def test_a_cover_is_the_video_frame_of_the_same_plan(self):
        # The same pose drawn at the cover size: no caption, no extra layer.
        directory, report = self.run_covers()
        image = cv2.imread(str(directory / "image.png"))
        draw, plan = camera_frame_drawer(image, json.loads((directory / "plan.json").read_text()), 1080, 1920)
        path, _ = build_camera_path(plan)
        expected, _, _ = draw(*path[round(.6 * 30)])
        cover = cv2.imread(str(directory / "out" / "cover-hook.jpg")).astype(np.int16)
        self.assertLess(np.abs(cover - expected.astype(np.int16)).mean(), 2.5)  # JPEG noise only

    def test_whole_cover_shows_every_corner_of_the_painting(self):
        directory, report = self.run_covers()
        cover = cv2.imread(str(directory / "out" / "cover-whole.jpg"))
        zoom = 1080 / 1600  # the painting fits the cover width
        top = round((1920 - 1200 * zoom) / 2)
        for (x, y), colour in (((8, top + 8), (255, 0, 0)), ((1071, top + 8), (0, 255, 0)), ((8, top + round(1200 * zoom) - 9), (0, 0, 255))):
            np.testing.assert_allclose(cover[y, x], colour, atol=40)

    def test_text_variant_is_legible_in_the_grid_band(self):
        directory, report = self.run_covers(text="Who waits behind the door?")
        for candidate in report["candidates"]:
            legibility = candidate["legibility"]
            self.assertTrue(legibility["passed"], legibility)
            self.assertTrue(legibility["grid_safe"])
            self.assertGreaterEqual(legibility["contrast_ratio"], MIN_CONTRAST)
            self.assertGreaterEqual(legibility["thumbnail_cap_height_px"], 9)
            titled = cv2.imread(str(directory / "out" / candidate["text_filename"])).astype(np.int16)
            plain = cv2.imread(str(directory / "out" / candidate["filename"])).astype(np.int16)
            changed = np.abs(titled - plain).max(axis=2) > 24
            rows = np.where(changed.any(axis=1))[0]
            # Text and its contrast treatment stay inside the 3:4 grid crop.
            self.assertGreaterEqual(rows.min(), 1920 * GRID_BAND[0] - 60)
            self.assertLessEqual(rows.max(), 1920 * GRID_BAND[1])
            # Outside the text band the cover equals the plain frame.
            self.assertFalse(changed[1100:].any())

    def test_bright_paintings_get_only_the_darkening_they_need(self):
        _, dark = self.run_covers(text="The door")
        _, bright = self.run_covers(text="The door", image=painting(bright=True))
        self.assertEqual(dark["candidates"][-1]["legibility"]["scrim_strength"], 0.0)
        self.assertGreater(bright["candidates"][0]["legibility"]["scrim_strength"], 0.0)
        self.assertTrue(bright["candidates"][0]["legibility"]["passed"])

    def test_plans_without_whole_or_close_shots_report_why(self):
        plan = {**PLAN, "beats": [{**PLAN["beats"][0], "end_seconds": 9}]}
        _, report = self.run_covers(plan=plan)
        self.assertEqual([c["id"] for c in report["candidates"]], ["hook"])
        self.assertEqual({s["id"] for s in report["skipped"]}, {"whole", "closeup"})

    def test_text_that_cannot_fit_two_lines_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "two lines"):
            self.run_covers(text="Incomprehensibly overwhelming architectural considerations")


if __name__ == "__main__":
    unittest.main()
