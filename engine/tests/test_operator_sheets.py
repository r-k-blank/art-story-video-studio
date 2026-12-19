import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.operator_sheets import ascii_text, region_sheet


class RegionSheetTests(unittest.TestCase):
    def test_sheet_numbers_every_region_and_adds_a_legend_row_each(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "painting ü.png"  # non-ASCII path, as on Windows workspaces
            image = np.full((400, 300, 3), 200, dtype=np.uint8)
            cv2.imencode(".png", image)[1].tofile(str(source))
            regions = [{"id": "region-1", "label": "Rock carved with BONAPARTE", "x": .1, "y": .7, "width": .3, "height": .2, "recommended_zoom_vertical": 2.35},
                       {"id": "region-2", "label": "Café terrace", "x": .5, "y": .1, "width": .4, "height": .3},
                       {"id": "broken", "label": "no box"}]
            output = Path(folder) / "sheet.jpg"
            result = region_sheet(str(source), regions, str(output))
            self.assertTrue(output.exists())
            self.assertEqual([item["number"] for item in result["regions"]], [1, 2], "a region without a box is skipped")
            self.assertEqual(result["regions"][0]["zoom_vertical"], 2.35)
            sheet = cv2.imdecode(np.fromfile(str(output), dtype=np.uint8), cv2.IMREAD_COLOR)
            self.assertEqual(sheet.shape[1], 300, "small images are not upscaled")
            self.assertEqual(sheet.shape[0], 400 + 26 * 2 + 12, "one legend row per drawn region")

    def test_large_images_are_reduced_and_labels_fold_to_ascii(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "big.jpg"
            cv2.imencode(".jpg", np.zeros((3200, 1600, 3), dtype=np.uint8))[1].tofile(str(source))
            result = region_sheet(str(source), [{"id": "r", "label": "x", "x": 0, "y": 0, "width": .5, "height": .5}], str(Path(folder) / "s.jpg"))
            self.assertEqual(result["width"], 800)
        self.assertEqual(ascii_text("Starry Night Over the Rhône"), "Starry Night Over the Rhone")


if __name__ == "__main__":
    unittest.main()


from art_engine.operator_sheets import (FIRST_CHANGE_TARGET_SECONDS, LONGEST_STILL_WARNING_SECONDS, STILL_CHANGE, STRONG_CHANGE,
                                        motion_summary, proof_sheet, proof_warnings)


class ProofTests(unittest.TestCase):
    def test_thresholds_are_the_calibrated_values(self):
        # Calibrated on delivered videos on 2026-12-17; the plan and the operator guide quote them.
        self.assertEqual((STRONG_CHANGE, STILL_CHANGE, FIRST_CHANGE_TARGET_SECONDS, LONGEST_STILL_WARNING_SECONDS), (25.0, 2.0, 4.0, 3.0))

    def test_summary_finds_change_events_and_still_stretches(self):
        series = [(i / 10, None if i < 10 else (1.0 if i < 45 else 40.0 if i < 52 else 6.0)) for i in range(80)]
        summary = motion_summary(series, 8.0)
        self.assertEqual(summary["first_strong_change_by_seconds"], 4.5)
        self.assertEqual(summary["strong_changes"], [{"start_seconds": 4.5, "end_seconds": 5.1, "peak": 40.0}])
        self.assertEqual(summary["still_stretches"], [{"start_seconds": 0.0, "end_seconds": 4.4, "seconds": 4.4}])
        warnings = proof_warnings(summary, vertical=True)
        self.assertEqual(len(warnings), 2, warnings)
        self.assertIn("by 4.5 s", warnings[0])
        self.assertIn("holds still for 4.4 s", warnings[1])
        self.assertEqual(proof_warnings({**summary, "first_strong_change_by_seconds": 3.0, "longest_still_seconds": 1.0, "still_stretches": []}, True), [])

    def test_sheet_of_a_synthetic_render_with_a_cut_at_five_seconds(self):
        # Large light and dark blocks, swapped at the cut: a change any painting cut would also show.
        blocks = (np.indices((320, 180)).sum(axis=0) // 40 % 2 * 160 + 40).astype(np.uint8)
        first = cv2.merge([blocks, blocks, blocks])
        second = 255 - first
        with tempfile.TemporaryDirectory() as folder:
            video = str(Path(folder) / "clip.avi")
            writer = cv2.VideoWriter(video, cv2.VideoWriter_fourcc(*"MJPG"), 30, (180, 320))
            for index in range(240):
                writer.write(first if index < 150 else second)
            writer.release()
            beats = [{"start_seconds": 0, "end_seconds": 5, "narrative_role": "hook", "narration_excerpt": "Look at this."},
                     {"start_seconds": 5, "end_seconds": 8, "narrative_role": "reward", "transition": "hard_cut", "narration_excerpt": "Now this."}]
            result = proof_sheet(video, {"beats": beats}, str(Path(folder) / "proof.png"))
            self.assertTrue(Path(result["output"]).exists())
            self.assertAlmostEqual(result["first_strong_change_by_seconds"], 5.0, delta=0.11)
            self.assertAlmostEqual(result["longest_still_seconds"], 4.9, delta=0.11)
            self.assertEqual(result["video"]["frames"], 240)
            self.assertEqual([b["role"] for b in result["beats"]], ["hook", "reward"])
            self.assertTrue(any("by 5.0 s" in w for w in result["warnings"]), result["warnings"])
