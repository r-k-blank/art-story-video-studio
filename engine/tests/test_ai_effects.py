import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from art_engine.object_segmentation import build_effect_review_sheet, segment_object


class AutomaticMaskGateTests(unittest.TestCase):
    def test_automatic_foreground_seeds_do_not_learn_surrounding_sculpture_from_box(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source.png"
            image = np.full((240, 320, 3), 35, dtype=np.uint8)
            cv2.ellipse(image, (160, 120), (75, 95), 0, 0, 360, (160, 100, 65), -1)
            cv2.line(image, (100, 160), (210, 85), (30, 180, 240), 12)
            cv2.imwrite(str(source), image)
            box = {"x": .22, "y": .08, "width": .56, "height": .84}
            positives = [{"x": 120 / 319, "y": 146 / 239}, {"x": 190 / 319, "y": 99 / 239}]
            negatives = [{"x": 160 / 319, "y": 191 / 239}]
            manual_path, auto_path = Path(directory) / "manual.png", Path(directory) / "auto.png"
            manual = segment_object(str(source), str(manual_path), box, positives, negatives)
            automatic = segment_object(str(source), str(auto_path), box, positives, negatives, strict_foreground=True)
            manual_mask = cv2.imread(str(manual_path), cv2.IMREAD_GRAYSCALE)
            auto_mask = cv2.imread(str(auto_path), cv2.IMREAD_GRAYSCALE)
            # A broad box still means a broad manual subject. In automatic mode
            # it is only a search window: yellow seeds isolate the floral band,
            # leaving the blue sculpture underneath outside the protected matte.
            self.assertEqual(manual_mask[165, 160], 255)
            self.assertEqual(auto_mask[165, 160], 0)
            self.assertEqual(auto_mask[146, 120], 255)
            self.assertTrue(automatic["auto_usable"], automatic)
            self.assertLess(automatic["coverage"], .05)
            self.assertGreater(manual["coverage"], .25)
            self.assertEqual(automatic["foreground_initialization"], "explicit-points")
            with self.assertRaisesRegex(ValueError, "foreground point"):
                segment_object(str(source), str(Path(directory) / "empty.png"), box, strict_foreground=True)

    def test_clean_prompted_detail_is_automatically_usable(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
            image = np.full((240, 320, 3), 40, dtype=np.uint8)
            cv2.circle(image, (160, 120), 45, (30, 150, 240), -1)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .3, "y": .25, "width": .4, "height": .5},
                                    [{"x": .5, "y": .5}], [{"x": .29, "y": .4}])
            self.assertTrue(result["quality_passed"], result)
            self.assertTrue(result["auto_usable"], result)
            self.assertEqual(result["auto_rejection_reasons"], [])
            self.assertTrue(result["manual_review_recommended"])

    def test_broad_leaking_mask_remains_editable_but_is_rejected_for_automation(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
            image = np.full((200, 200, 3), 35, dtype=np.uint8)
            image[28:172, 28:172] = (30, 160, 240)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .2, "y": .2, "width": .6, "height": .6}, [{"x": .5, "y": .5}])
            self.assertTrue(result["quality_passed"], result)
            self.assertFalse(result["auto_usable"], result)
            self.assertEqual(len(result["auto_rejection_reasons"]), 3, result)
            self.assertTrue(target.exists())

    def test_tiny_fragment_is_not_an_automatic_success(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
            image = np.full((256, 256, 3), 35, dtype=np.uint8)
            cv2.circle(image, (128, 128), 3, (30, 160, 240), -1)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .3, "y": .3, "width": .4, "height": .4}, [{"x": .5, "y": .5}])
            self.assertFalse(result["auto_usable"], result)
            self.assertTrue(any("small or incomplete" in reason for reason in result["auto_rejection_reasons"]), result)

    def test_disconnected_tiny_prompted_parts_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
            image = np.full((300, 300, 3), 35, dtype=np.uint8)
            points = []
            for x, y in [(75, 75), (150, 75), (225, 75), (75, 150), (150, 150), (225, 150), (150, 225)]:
                cv2.circle(image, (x, y), 8, (30, 160, 240), -1)
                points.append({"x": x / 299, "y": y / 299})
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .18, "y": .18, "width": .64, "height": .64}, points)
            self.assertTrue(result["quality_passed"], result)
            self.assertEqual(result["components"], 7)
            self.assertFalse(result["auto_usable"], result)
            self.assertTrue(any("fragments" in reason for reason in result["auto_rejection_reasons"]), result)

    def test_overlapping_guidance_is_reported_for_automatic_review(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
            image = np.full((240, 240, 3), 35, dtype=np.uint8)
            cv2.circle(image, (120, 120), 45, (30, 160, 240), -1)
            cv2.imwrite(str(source), image)
            result = segment_object(str(source), str(target), {"x": .25, "y": .25, "width": .5, "height": .5},
                                    [{"x": .5, "y": .5}, {"x": .45, "y": .45}], [{"x": .51, "y": .5}])
            self.assertFalse(result["auto_usable"], result)
            self.assertTrue(any("guidance overlap" in reason for reason in result["auto_rejection_reasons"]), result)


class SpotlightProofTests(unittest.TestCase):
    def make_input(self, directory):
        source, target = Path(directory) / "source.png", Path(directory) / "mask.png"
        image = np.full((240, 360, 3), (180, 90, 25), dtype=np.uint8)
        cv2.circle(image, (180, 120), 42, (30, 150, 240), -1)
        mask = np.zeros((240, 360), dtype=np.uint8)
        cv2.circle(mask, (180, 120), 42, 255, -1)
        cv2.imwrite(str(source), image)
        cv2.imwrite(str(target), mask)
        return source, {"id": "flower", "object_label": "Flower detail", "start_seconds": 2., "end_seconds": 4.5,
                        "mask_path": str(target), "selection_box": {"x": .3, "y": .2, "width": .4, "height": .6},
                        "background_saturation": 0., "background_darkness": 0., "edge_feather": 0.}

    def test_proof_compares_real_mask_treatment_against_same_crop(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            output = Path(directory) / "proof.jpg"
            report = build_effect_review_sheet(str(source), str(output), [effect])
            self.assertEqual((report["width"], report["height"]), (1560, 652))
            self.assertEqual(report["panels"][0]["index"], 1)
            self.assertEqual(report["panels"][0]["id"], "flower")
            sheet = np.array(Image.open(output))
            # Identical crop and placement in both columns: the actual protected
            # object remains colored, while its surroundings become gray.
            original_background = sheet[155, 300].astype(int)
            treated_background = sheet[155, 1144].astype(int)
            treated_subject = sheet[336, 1333].astype(int)
            self.assertGreater(np.ptp(original_background), 100)
            self.assertLess(np.ptp(treated_background), 5)
            self.assertGreater(np.ptp(treated_subject), 150)
            # The third column exposes every protected pixel in green, using
            # the same crop and size as the second column. Unselected pixels
            # retain their original colors; no geometric box is invented.
            overlay_subject = sheet[336, 901].astype(int)
            overlay_background = sheet[155, 722].astype(int)
            self.assertGreater(overlay_subject[1] - overlay_subject[0], 60)
            self.assertGreater(overlay_subject[1] - overlay_subject[2], 100)
            np.testing.assert_allclose(overlay_background, original_background, atol=5)

    def test_four_indexed_effects_fit_bounded_sheet_without_losing_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            effects = [{**effect, "id": f"candidate-{index}"} for index in range(4)]
            report = build_effect_review_sheet(str(source), str(Path(directory) / "proof.jpg"), effects)
            self.assertLessEqual(report["height"], 1600)
            self.assertLessEqual(report["width"], 1600)
            self.assertEqual([panel["index"] for panel in report["panels"]], [1, 2, 3, 4])
            self.assertEqual([panel["id"] for panel in report["panels"]], [effect["id"] for effect in effects])

    def test_invalid_or_mismatched_candidates_cannot_create_a_false_proof(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            output = Path(directory) / "proof.jpg"
            for effects in [[], [effect] * 5, [{**effect, "selection_box": {"x": .8, "y": .2, "width": .4, "height": .4}}],
                            [{**effect, "start_seconds": float("nan")}]]:
                with self.assertRaises(ValueError):
                    build_effect_review_sheet(str(source), str(output), effects)
                self.assertFalse(output.exists())
            cv2.imwrite(effect["mask_path"], np.full((40, 40), 255, dtype=np.uint8))
            with self.assertRaisesRegex(ValueError, "mismatched"):
                build_effect_review_sheet(str(source), str(output), [effect])
            self.assertFalse(output.exists())

    def test_cli_emits_indexed_review_report_and_image(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            request, output = Path(directory) / "request.json", Path(directory) / "proof.jpg"
            request.write_text(json.dumps({"effects": [effect]}), encoding="utf-8")
            run = subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "engine_entry.py"),
                                  "review-effects", "--input", str(source), "--request", str(request), "--output", str(output)],
                                 capture_output=True, text=True, timeout=60)
            self.assertEqual(run.returncode, 0, run.stderr)
            report = json.loads(run.stdout)
            self.assertEqual(report["engine"], "spotlight-semantic-review-v1")
            self.assertEqual(report["panels"][0]["object_label"], "Flower detail")
            self.assertTrue(output.exists())

    def test_camera_review_checks_actual_final_framing_before_accepting_mask(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            plan = {"duration": 5., "width": 96, "height": 160, "fps": 30,
                    "beats": [{"start_seconds": 0., "end_seconds": 5., "x": .5, "y": .5,
                               "zoom": 1.5, "edit_instruction": "micro_push"}]}
            report = build_effect_review_sheet(str(source), str(Path(directory) / "visible.jpg"), [effect], plan)
            panel = report["panels"][0]
            self.assertTrue(panel["camera_usable"], panel)
            self.assertGreater(panel["camera_visible_ratio"], .95)
            self.assertGreater(panel["camera_midpoint_visible_ratio"], .95)
            self.assertEqual(len(panel["camera_visibility_samples"]), 5)
            self.assertAlmostEqual(panel["camera_frame_time"], 3.2667, places=4)
            sheet = np.array(Image.open(Path(directory) / "visible.jpg"))
            self.assertGreater(np.ptp(sheet[336, 1333].astype(int)), 150)
            plan["beats"][0]["x"] = .95
            offscreen = build_effect_review_sheet(str(source), str(Path(directory) / "offscreen.jpg"), [effect], plan)["panels"][0]
            self.assertFalse(offscreen["camera_usable"], offscreen)
            self.assertEqual(offscreen["camera_visible_ratio"], 0.)
            self.assertEqual(offscreen["camera_midpoint_visible_ratio"], 0.)

    def test_visibility_samples_include_a_cut_away_during_the_effect(self):
        with tempfile.TemporaryDirectory() as directory:
            source, effect = self.make_input(directory)
            effect.update(start_seconds=.4, end_seconds=3.6)
            plan = {"duration": 4., "width": 96, "height": 160, "fps": 30,
                    "beats": [{"start_seconds": 0., "end_seconds": 2., "x": .5, "y": .5,
                               "zoom": 1.5, "edit_instruction": "micro_push"},
                              {"start_seconds": 2., "end_seconds": 4., "x": .95, "y": .5,
                               "zoom": 1.5, "edit_instruction": "micro_push", "transition": "hard_cut"}]}
            panel = build_effect_review_sheet(str(source), str(Path(directory) / "cut-away.jpg"), [effect], plan)["panels"][0]
            self.assertFalse(panel["camera_usable"], panel)
            self.assertLess(panel["camera_visible_ratio"], .5)
            self.assertEqual(panel["camera_midpoint_visible_ratio"], 0.)
            self.assertGreater(panel["camera_visibility_samples"][0], .95)
            self.assertEqual(panel["camera_visibility_samples"][-1], 0.)


if __name__ == "__main__":
    unittest.main()
