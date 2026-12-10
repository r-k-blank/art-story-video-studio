"""A tool's tip moves a region's anchor only inside the region: with Las Meninas
(10 December 2026) the painter's "brush" followed a long floor edge to the far
side of the painting and the hook opened on the wrong figure."""
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.image_analysis import analyze_image

BOX = {"x": 0.15, "y": 0.2, "width": 0.25, "height": 0.6}


def _painting(path: Path, tip: tuple[int, int]) -> None:
    image = np.full((900, 1200, 3), (205, 200, 190), np.uint8)
    cv2.line(image, (300, 400), tip, (10, 10, 10), 6)
    cv2.imwrite(str(path), image)


def _anchor(tip: tuple[int, int]) -> tuple[float, float]:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "painting.png"
        _painting(path, tip)
        semantic = {"focal_regions": [dict(BOX, label="Painter with palette and brush", reason="The painter holds a long brush.")]}
        region = next(r for r in analyze_image(str(path), semantic)["regions"] if r["id"] != "region-overview")
    return region["anchor_x"], region["anchor_y"]


class PathAnchorTests(unittest.TestCase):
    def test_a_line_leaving_the_region_does_not_carry_the_anchor_away(self):
        ax, ay = _anchor((1100, 880))
        self.assertTrue(BOX["x"] - 0.06 <= ax <= BOX["x"] + BOX["width"] + 0.06, ax)
        self.assertTrue(BOX["y"] - 0.06 <= ay <= BOX["y"] + BOX["height"] + 0.06, ay)

    def test_a_tool_inside_the_region_still_moves_the_anchor_to_its_tip(self):
        ax, ay = _anchor((420, 680))
        self.assertAlmostEqual(ax, 420 / 1200, delta=0.03)
        self.assertAlmostEqual(ay, 680 / 900, delta=0.03)


if __name__ == "__main__":
    unittest.main()
