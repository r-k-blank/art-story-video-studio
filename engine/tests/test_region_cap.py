"""Every region the vision model names survives local analysis: the prompt allows
18 focal and 4 action regions, and a cap of 20 used to drop the weakest two
without a word (found with The Garden of Earthly Delights, 10 December 2026)."""
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.image_analysis import MAX_SEMANTIC_REGIONS, analyze_image


class RegionCapTests(unittest.TestCase):
    def test_all_named_regions_are_kept(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "grid.png"
            rng = np.random.default_rng(3)
            cv2.imwrite(str(path), rng.integers(0, 255, (900, 1200, 3), dtype=np.uint8))
            boxes = [{"label": f"Detail {row}-{col}", "x": col / 6 + 0.01, "y": row / 4 + 0.01, "width": 0.15, "height": 0.22}
                     for row in range(4) for col in range(6)][:22]
            focal, action = boxes[:18], [dict(box, kind="action") for box in boxes[18:]]
            result = analyze_image(str(path), {"focal_regions": focal, "action_regions": action})
        labels = {region["label"] for region in result["regions"]}
        self.assertEqual(labels - {"Full composition"}, {box["label"] for box in boxes})
        self.assertGreaterEqual(MAX_SEMANTIC_REGIONS, 22)


if __name__ == "__main__":
    unittest.main()
