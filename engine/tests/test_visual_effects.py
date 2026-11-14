import json
import shutil
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_renderer import _apply_spotlights, _effect_envelope, render_camera
from art_engine.object_segmentation import segment_object


IDENTITY = np.array([[1., 0., 0.], [0., 1., 0.]])


def spotlight(mask="subject", **changes):
    return {"mask_path": mask, "start_seconds": 1., "end_seconds": 3.,
            "fade_seconds": .4, "edge_feather": 0.,
            "background_saturation": 0., "background_darkness": .1, **changes}


class SpotlightCompositorTests(unittest.TestCase):
    def setUp(self):
        self.frame = np.full((64, 96, 3), (35, 140, 230), dtype=np.uint8)
        self.mask = np.zeros((64, 96), dtype=np.uint8)
        self.mask[20:44, 16:36] = 255

    def test_effect_boundaries_are_original_and_fades_are_symmetric(self):
        effect = spotlight()
        for time in [0., 1., 3., 4.]:
            np.testing.assert_array_equal(_apply_spotlights(self.frame, IDENTITY, [effect], {"subject": self.mask}, time), self.frame)
        self.assertAlmostEqual(_effect_envelope(effect, 1.1), _effect_envelope(effect, 2.9))
        self.assertAlmostEqual(_effect_envelope(effect, 1.2), .5)
        self.assertLess(_effect_envelope(effect, 1.01), .001)

    def test_subject_stays_original_while_whole_background_fades(self):
        effect = spotlight()
        half = _apply_spotlights(self.frame, IDENTITY, [effect], {"subject": self.mask}, 1.2)
        full = _apply_spotlights(self.frame, IDENTITY, [effect], {"subject": self.mask}, 2.)
        np.testing.assert_array_equal(half[30, 25], self.frame[30, 25])
        np.testing.assert_array_equal(full[30, 25], self.frame[30, 25])
        original_chroma = np.ptp(self.frame[5, 70].astype(int))
        self.assertGreater(np.ptp(half[5, 70].astype(int)), original_chroma * .4)
        self.assertLess(np.ptp(half[5, 70].astype(int)), original_chroma * .6)
        self.assertEqual(np.ptp(full[5, 70]), 0)

    def test_overlapping_spotlights_keep_both_objects_without_double_darkening(self):
        second_mask = np.zeros_like(self.mask)
        second_mask[20:44, 60:80] = 255
        masks = {"subject": self.mask, "second": second_mask}
        effects = [spotlight(), spotlight("second")]
        result = _apply_spotlights(self.frame, IDENTITY, effects, masks, 2.)
        reverse = _apply_spotlights(self.frame, IDENTITY, list(reversed(effects)), masks, 2.)
        np.testing.assert_array_equal(result, reverse)
        np.testing.assert_array_equal(result[30, 25], self.frame[30, 25])
        np.testing.assert_array_equal(result[30, 70], self.frame[30, 70])
        alone = _apply_spotlights(self.frame, IDENTITY, effects[:1], masks, 2.)
        np.testing.assert_array_equal(result[5, 50], alone[5, 50])

    def test_entering_second_object_is_revealed_gradually(self):
        second_mask = np.zeros_like(self.mask)
        second_mask[20:44, 60:80] = 255
        masks = {"subject": self.mask, "second": second_mask}
        effects = [spotlight(), spotlight("second", start_seconds=1.5)]
        before = _apply_spotlights(self.frame, IDENTITY, effects, masks, 1.5)
        middle = _apply_spotlights(self.frame, IDENTITY, effects, masks, 1.7)
        after = _apply_spotlights(self.frame, IDENTITY, effects, masks, 2.)
        self.assertEqual(np.ptp(before[30, 70]), 0)
        self.assertGreater(np.ptp(middle[30, 70]), 50)
        self.assertLess(np.ptp(middle[30, 70]), np.ptp(after[30, 70]))
        np.testing.assert_array_equal(middle[30, 25], self.frame[30, 25])

    def test_mask_uses_camera_transform_and_borders_stay_protected(self):
        matrix = np.array([[1., 0., 12.], [0., 1., 0.]])
        result = _apply_spotlights(self.frame, matrix, [spotlight()], {"subject": self.mask}, 2.)
        np.testing.assert_array_equal(result[30, 8], self.frame[30, 8])
        self.assertEqual(np.ptp(result[30, 30]), 0)
        edge_mask = np.zeros_like(self.mask)
        edge_mask[:, :48] = 255
        edge_result = _apply_spotlights(self.frame, IDENTITY, [spotlight(edge_feather=40)], {"subject": edge_mask}, 2.)
        np.testing.assert_array_equal(edge_result[0, 0], self.frame[0, 0])

    def test_portrait_and_landscape_feathering_match_after_rotation(self):
        effect = spotlight(edge_feather=40)
        result = _apply_spotlights(self.frame, IDENTITY, [effect], {"subject": self.mask}, 2.)
        rotated = _apply_spotlights(np.rot90(self.frame).copy(), IDENTITY, [effect], {"subject": np.rot90(self.mask).copy()}, 2.)
        np.testing.assert_allclose(np.rot90(result), rotated, atol=1)

    def test_short_effect_reaches_full_strength_without_abrupt_fade(self):
        effect = spotlight(start_seconds=0., end_seconds=.2, fade_seconds=.8)
        self.assertEqual(_effect_envelope(effect, .1), 1.)
        self.assertAlmostEqual(_effect_envelope(effect, .05), .5)
        self.assertAlmostEqual(_effect_envelope(effect, .15), .5)


class ObjectMaskQualityTests(unittest.TestCase):
    def test_hollow_object_does_not_get_a_fake_foreground_centre(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "ring.png"
            target = Path(directory) / "mask.png"
            image = np.full((240, 240, 3), 40, dtype=np.uint8)
            cv2.circle(image, (120, 105), 48, (30, 160, 240), 12)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .25, "y": .18, "width": .5, "height": .52})
            mask = cv2.imread(str(target), cv2.IMREAD_GRAYSCALE)
            self.assertTrue(result["quality_passed"], result)
            self.assertEqual(mask[105, 120], 0)
            self.assertEqual(mask[105, 168], 255)
            self.assertTrue(result["manual_review_recommended"])

    def test_thin_stem_and_excluded_hole_survive_segmentation(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "flower.png"
            target = Path(directory) / "mask.png"
            image = np.full((240, 240, 3), 40, dtype=np.uint8)
            color = (30, 160, 240)
            cv2.circle(image, (120, 85), 45, color, 10)
            cv2.line(image, (120, 130), (120, 215), color, 1)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .25, "y": .1, "width": .5, "height": .83},
                                    [{"x": 165 / 239, "y": 85 / 239}], [{"x": 120 / 239, "y": 85 / 239}])
            mask = cv2.imread(str(target), cv2.IMREAD_GRAYSCALE)
            self.assertTrue(result["quality_passed"], result)
            self.assertEqual(mask[180, 120], 255)
            self.assertEqual(mask[85, 120], 0)

    def test_featureless_image_never_falls_back_to_a_successful_rectangle(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "flat.png"
            target = Path(directory) / "mask.png"
            cv2.imwrite(str(source), np.full((160, 160, 3), 80, dtype=np.uint8))
            try:
                report = segment_object(str(source), str(target), {"x": .2, "y": .2, "width": .6, "height": .6}, [{"x": .5, "y": .5}])
            except ValueError:
                self.assertFalse(target.exists())
            else:
                self.assertFalse(report["quality_passed"], report)
                self.assertTrue(report["warnings"])

    def test_broad_leaking_selection_reports_advisories_without_rejecting_geometry(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "broad.png"
            target = Path(directory) / "mask.png"
            image = np.full((200, 200, 3), 35, dtype=np.uint8)
            image[28:172, 28:172] = (30, 160, 240)
            cv2.imwrite(str(source), image)
            report = segment_object(str(source), str(target), {"x": .2, "y": .2, "width": .6, "height": .6}, [{"x": .5, "y": .5}])
            self.assertTrue(report["quality_passed"], report)
            self.assertGreater(report["coverage"], .35)
            self.assertGreater(report["selection_box_fill"], .9)
            self.assertGreater(report["outside_selection_ratio"], .2)
            self.assertTrue(any("entire box" in warning for warning in report["warnings"]), report)
            self.assertTrue(any("broad mask" in warning for warning in report["warnings"]), report)
            self.assertTrue(any("beyond the object box" in warning for warning in report["warnings"]), report)

    def test_large_scan_mask_retains_original_dimensions_with_bounded_analysis(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "large.png"
            target = Path(directory) / "mask.png"
            image = np.full((1500, 2100, 3), 35, dtype=np.uint8)
            cv2.ellipse(image, (1050, 750), (320, 390), 0, 0, 360, (30, 150, 230), -1)
            cv2.imwrite(str(source), image)
            report = segment_object(str(source), str(target), {"x": .3, "y": .18, "width": .4, "height": .64})
            self.assertTrue(report["quality_passed"], report)
            self.assertEqual(cv2.imread(str(target), cv2.IMREAD_GRAYSCALE).shape, (1500, 2100))
            self.assertLessEqual(max(report["analysis_width"], report["analysis_height"]), 1400)


class SpotlightVideoTests(unittest.TestCase):
    def test_missing_mask_blocks_render_instead_of_silently_exporting(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.png"
            plan = Path(directory) / "plan.json"
            target = Path(directory) / "out.mp4"
            cv2.imwrite(str(source), np.full((64, 96, 3), 100, dtype=np.uint8))
            plan.write_text(json.dumps({"width": 96, "height": 64, "fps": 24, "duration": 1,
                                        "visual_effects": [{"start_seconds": 0, "end_seconds": 1}]}))
            with self.assertRaisesRegex(ValueError, "Build its mask"):
                render_camera(str(source), str(plan), str(target), "must-not-be-started")
            self.assertFalse(target.exists())

    def test_encoded_video_restores_color_after_effect_and_preserves_subject(self):
        packaged = Path(__file__).resolve().parents[2] / "src-tauri/resources/media/ffmpeg.exe"
        ffmpeg = shutil.which("ffmpeg") or (str(packaged) if packaged.exists() else None)
        if not ffmpeg:
            self.skipTest("FFmpeg is not installed")
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.png"
            mask_path = Path(directory) / "mask.png"
            plan = Path(directory) / "plan.json"
            target = Path(directory) / "out.mp4"
            image = np.full((128, 192, 3), (35, 140, 230), dtype=np.uint8)
            image[35:93, 70:122] = (220, 90, 30)
            mask = np.zeros((128, 192), dtype=np.uint8)
            mask[35:93, 70:122] = 255
            cv2.imwrite(str(source), image)
            cv2.imwrite(str(mask_path), mask)
            plan.write_text(json.dumps({"width": 96, "height": 64, "fps": 24, "duration": 1,
                                        "beats": [{"start_seconds": 0, "end_seconds": 1, "x": .5, "y": .5,
                                                   "zoom": 1.05, "edit_instruction": "micro_push"}],
                                        "visual_effects": [spotlight(str(mask_path), start_seconds=.1, end_seconds=.85,
                                                                      fade_seconds=.2, edge_feather=2)]}))
            report = render_camera(str(source), str(plan), str(target), ffmpeg)
            self.assertEqual(report["visual_effects_engine"], "smooth-selective-color-v2")
            self.assertEqual(report["border_exposure_frames"], 0)
            capture = cv2.VideoCapture(str(target))
            samples = []
            try:
                for index in [0, 12, 23]:
                    capture.set(cv2.CAP_PROP_POS_FRAMES, index)
                    okay, frame = capture.read()
                    self.assertTrue(okay)
                    samples.append(frame)
            finally:
                capture.release()
            self.assertGreater(np.ptp(samples[0][8, 8].astype(int)), 150)
            self.assertLess(np.ptp(samples[1][8, 8].astype(int)), 10)
            self.assertGreater(np.ptp(samples[1][32, 48].astype(int)), 150)
            self.assertGreater(np.ptp(samples[2][8, 8].astype(int)), 150)


if __name__ == "__main__":
    unittest.main()
