import json
import shutil
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_renderer import (_camera_affine, _whole_affine, _whole_backdrop, build_camera_path,
                                        contain_zoom, render_camera)


def ffmpeg_path():
    packaged = Path(__file__).resolve().parents[2] / "src-tauri/resources/media/ffmpeg.exe"
    return shutil.which("ffmpeg") or (str(packaged) if packaged.exists() else None)


class WholePaintingTests(unittest.TestCase):
    def test_contain_zoom_fits_the_bounded_side(self):
        # A 4:3 painting in a 9:16 frame: zoom 1 shows 42% of its width.
        self.assertAlmostEqual(contain_zoom(1600, 1200, 1080, 1920), 0.421875)
        self.assertEqual(contain_zoom(1080, 1920, 1080, 1920), 1.0)
        self.assertAlmostEqual(contain_zoom(1000, 3000, 1080, 1920), (1000 / 3000) / (1080 / 1920))

    def test_whole_affine_matches_the_cover_camera_at_zoom_one(self):
        source_w, source_h, width, height = 1600, 1200, 1080, 1920
        base_h = float(source_h); base_w = base_h * width / height
        cover = _camera_affine(source_w, source_h, width, height, base_w, base_h, .3, .5)
        whole = _whole_affine(source_w, source_h, width, height, base_w, base_h, .3, .5)
        # The cover camera shrinks by <0.1% to keep pixel centres inside the image;
        # the step into a whole shot is therefore below a quarter pixel.
        np.testing.assert_allclose(cover[:, :2], whole[:, :2], rtol=1e-3)
        np.testing.assert_allclose(cover[:, 2], whole[:, 2], atol=.25)

    def test_whole_shots_settle_on_the_contain_zoom_and_keep_moving(self):
        plan = {"fps": 30, "duration": 6, "minimum_zoom": .42, "beats": [
            {"start_seconds": 0, "end_seconds": 3, "x": .3, "y": .4, "zoom": 2.0, "edit_instruction": "slow_push"},
            {"start_seconds": 3, "end_seconds": 6, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "slow_pullback", "framing": "whole"},
        ]}
        path, report = build_camera_path(plan)
        self.assertAlmostEqual(path[-1][2], .42, places=6)
        self.assertEqual(report["whole_painting_shots"], 1)
        self.assertLessEqual(report["longest_static_seconds"], .8)
        self.assertGreaterEqual(path[:90, 2].min(), 1.0, "shots before the reveal never show the backdrop")
        without = build_camera_path({**plan, "minimum_zoom": 1.0})[0]
        self.assertGreaterEqual(without[:, 2].min(), 1.0, "without a contain zoom nothing goes below 1")

    def test_a_whole_shot_is_not_absorbed_by_an_identical_pullback_before_it(self):
        # Found on a real Shorts render: the reveal followed a pullback to the
        # same centre at zoom 1, the two were joined and the reveal was lost.
        plan = {"fps": 30, "duration": 8, "minimum_zoom": .38, "beats": [
            {"start_seconds": 0, "end_seconds": 4, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "slow_pullback"},
            {"start_seconds": 4, "end_seconds": 8, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "slow_pullback", "framing": "whole"},
        ]}
        path, report = build_camera_path(plan)
        self.assertEqual(report["whole_painting_shots"], 1)
        self.assertAlmostEqual(path[-1][2], .38, places=6)
        self.assertGreaterEqual(path[:120, 2].min(), 1.0, "the shot before the reveal stays at or above zoom 1")

    def test_backdrop_is_a_darkened_blur_or_a_neutral_matte(self):
        image = np.full((120, 160, 3), 200, dtype=np.uint8)
        # Cover crop of a 160x120 painting in a 9:16 frame: 67.5 x 120 source pixels.
        blurred = _whole_backdrop(image, 90, 160, 67.5, 120.0, "blurred")
        self.assertEqual(blurred.shape, (160, 90, 3))
        self.assertTrue(np.all(blurred <= 101))
        matte = _whole_backdrop(image, 90, 160, 90.0, 160.0, "matte")
        self.assertTrue(np.all(matte == matte[0, 0]))

    def test_rendered_whole_frame_shows_every_corner_with_unchanged_colors(self):
        ffmpeg = ffmpeg_path()
        if not ffmpeg:
            self.skipTest("FFmpeg is not installed")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image = np.zeros((300, 400, 3), dtype=np.uint8)
            image[:, :] = (40, 120, 200)
            corners = {(0, 0): (0, 0, 255), (0, 399): (0, 255, 0), (299, 0): (255, 0, 0), (299, 399): (255, 255, 255)}
            for (y, x), color in corners.items():
                image[max(0, y - 19):y + 20, max(0, x - 19):x + 20] = color
            cv2.imwrite(str(root / "source.png"), image)
            plan = {"width": 180, "height": 320, "fps": 30, "duration": 3, "whole_backdrop": "matte", "beats": [
                {"start_seconds": 0, "end_seconds": 1.5, "x": .5, "y": .5, "zoom": 1.4, "edit_instruction": "slow_push"},
                {"start_seconds": 1.5, "end_seconds": 3, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "slow_pullback", "framing": "whole"},
            ]}
            (root / "plan.json").write_text(json.dumps(plan))
            report = render_camera(str(root / "source.png"), str(root / "plan.json"), str(root / "out.mp4"), ffmpeg)
            self.assertTrue(report["quality_passed"], report["failure_reasons"])
            self.assertEqual(report["border_exposure_frames"], 0)
            self.assertGreater(report["whole_painting_frames"], 0)
            capture = cv2.VideoCapture(str(root / "out.mp4"))
            capture.set(cv2.CAP_PROP_POS_FRAMES, 89)
            ok, frame = capture.read(); capture.release()
            self.assertTrue(ok)
            # Painting is 180 px wide and 135 px tall, centred vertically.
            top = (320 - 135) // 2
            samples = {(top + 4, 4): (0, 0, 255), (top + 4, 175): (0, 255, 0), (top + 130, 4): (255, 0, 0), (top + 130, 175): (255, 255, 255)}
            for (y, x), expected in samples.items():
                self.assertTrue(np.all(np.abs(frame[y, x].astype(int) - np.array(expected)) < 40), (y, x, frame[y, x], expected))
            centre = frame[160, 90].astype(int)
            self.assertTrue(np.all(np.abs(centre - np.array((40, 120, 200))) < 25), centre)
            backdrop = frame[10, 90].astype(int)
            self.assertTrue(np.all(np.abs(backdrop - np.array((20, 18, 17))) < 20), backdrop)


if __name__ == "__main__":
    unittest.main()
