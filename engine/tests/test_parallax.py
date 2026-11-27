"""SH2-04: the experimental depth parallax stays within 1.5% of the width, falls
back where depth edges would tear, and never changes frames without a depth map."""
import hashlib
import io
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine import depth_estimation
from art_engine.camera_renderer import build_camera_path, camera_affine_function, camera_frame_drawer, render_camera
from art_engine.depth_estimation import MODEL, estimate_depth, ensure_model
from art_engine.parallax import MAX_SHIFT, TEAR_THRESHOLD, ParallaxWarp

BEATS = [
    {"start_seconds": 0, "end_seconds": 2, "x": .3, "y": .5, "zoom": 1.6, "edit_instruction": "slow_push"},
    {"start_seconds": 2, "end_seconds": 5, "x": .5, "y": .5, "zoom": 1.1, "edit_instruction": "ambient_drift"},
]


def painting() -> np.ndarray:
    rng = np.random.default_rng(5)
    image = rng.integers(0, 255, (900, 1200, 3), dtype=np.uint8)
    return cv2.GaussianBlur(image, (0, 0), 2)


def write_depth(folder: Path, depth: np.ndarray) -> Path:
    path = folder / "depth.png"
    cv2.imwrite(str(path), np.rint(np.clip(depth, 0, 1) * 65535).astype(np.uint16))
    return path


class ParallaxTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        self.image = painting()
        self.width, self.height = 270, 480

    def tearDown(self):
        self.folder.cleanup()

    def warp(self, depth: np.ndarray):
        plan = {"fps": 24, "duration": 5, "beats": BEATS, "parallax": {"depth_path": str(write_depth(self.root, depth)), "amplitude": .012, "beats": [1]}}
        draw, prepared = camera_frame_drawer(self.image, plan, self.width, self.height)
        path, _ = build_camera_path(prepared)
        warp = ParallaxWarp(prepared, self.width, self.height, 1200, 900)
        warp.qualify(path, 24, camera_affine_function(1200, 900, self.width, self.height, False))
        return warp, draw, path

    def test_a_gentle_depth_ramp_moves_near_and_far_apart_within_the_limit(self):
        ramp = np.tile(np.linspace(0, 1, 1200, dtype=np.float32), (900, 1))
        warp, draw, path = self.warp(ramp)
        self.assertEqual([index for index in warp.report()["beats_applied"]], [1])
        middle = int(3.5 * 24)
        frame, matrix, _ = draw(*map(float, path[middle]))
        moved = warp.apply(frame, matrix, middle / 24)
        self.assertFalse(np.array_equal(frame, moved))
        depth = warp._frame_depth(matrix)
        shift = np.abs((depth - .5) * 2 * warp.amplitude * self.width)
        self.assertLessEqual(float(shift.max()), MAX_SHIFT * self.width + 1e-6)
        for time in (1.0, 2.0, 4.999):
            frame, matrix, _ = draw(*map(float, path[min(len(path) - 1, int(time * 24))]))
            self.assertTrue(np.array_equal(frame, warp.apply(frame, matrix, time)), f"{time}s: outside the beat or at its edge nothing moves")

    def test_a_hard_depth_edge_falls_back_to_the_normal_drift(self):
        step = np.zeros((900, 1200), dtype=np.float32)
        step[:, 600:] = 1
        warp, draw, path = self.warp(step)
        report = warp.report()
        self.assertEqual(report["beats_applied"], [])
        self.assertGreater(report["beats_fallback"][0]["stretch"], TEAR_THRESHOLD)
        frame, matrix, _ = draw(*map(float, path[84]))
        self.assertTrue(np.array_equal(frame, warp.apply(frame, matrix, 3.5)))

    def test_without_a_depth_map_nothing_is_remapped(self):
        warp = ParallaxWarp({"beats": BEATS, "parallax": {"beats": [1]}}, self.width, self.height, 1200, 900)
        self.assertFalse(warp)
        self.assertFalse(ParallaxWarp({"beats": BEATS}, self.width, self.height, 1200, 900))

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is required")
    def test_render_reports_the_parallax(self):
        image_path, plan_path = self.root / "p.png", self.root / "plan.json"
        cv2.imwrite(str(image_path), self.image)
        ramp = np.tile(np.linspace(0, 1, 1200, dtype=np.float32), (900, 1))
        plan = {"width": self.width, "height": self.height, "fps": 24, "duration": 5, "beats": BEATS, "outro": {"mode": "none"},
                "parallax": {"depth_path": str(write_depth(self.root, ramp)), "amplitude": .012, "beats": [1]}}
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        report = render_camera(str(image_path), str(plan_path), str(self.root / "with.mp4"))
        self.assertEqual(report["parallax"]["beats_applied"], [1])
        self.assertGreater(report["parallax"]["frames"], 24)
        del plan["parallax"]
        plan_path.write_text(json.dumps(plan), encoding="utf-8")
        self.assertFalse(render_camera(str(image_path), str(plan_path), str(self.root / "without.mp4"))["parallax"]["enabled"])


class DepthEstimationTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_the_model_output_becomes_a_normalised_16_bit_map_at_image_size(self):
        image = self.root / "art.png"
        cv2.imwrite(str(image), painting())
        seen = {}

        class Session:
            def get_inputs(self):
                return [type("Input", (), {"name": "pixel_values"})()]

            def run(self, _outputs, feeds):
                tensor = feeds["pixel_values"]
                seen["shape"] = tensor.shape
                height, width = tensor.shape[2:]
                return [np.tile(np.linspace(0, 10, width, dtype=np.float32), (1, height, 1))]

        result = estimate_depth(str(image), str(self.root / "depth.png"), str(self.root / "models"), session_factory=lambda _: Session())
        self.assertEqual(seen["shape"][2] % 14, 0)
        self.assertEqual(seen["shape"][3] % 14, 0)
        self.assertEqual(max(seen["shape"][2:]), 518)
        depth = cv2.imread(result["depth_path"], cv2.IMREAD_UNCHANGED)
        self.assertEqual(depth.dtype, np.uint16)
        self.assertEqual(depth.shape, (900, 1200))
        self.assertLess(int(depth[:, :20].mean()), int(depth[:, -20:].mean()), "larger model values are nearer")
        self.assertEqual(result["model"]["license"], "Apache-2.0")

    def test_a_download_that_does_not_match_the_pinned_hash_is_discarded(self):
        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        with self.assertRaises(ValueError):
            ensure_model(str(self.root), opener=lambda _: Response(b"not the model"))
        folder = self.root / MODEL["name"] / MODEL["revision"][:12]
        self.assertEqual(list(folder.iterdir()), [], "no partial or wrong file is kept")

    def test_the_pinned_model_is_the_apache_licensed_small_checkpoint(self):
        self.assertEqual(MODEL["license"], "Apache-2.0")
        self.assertIn("small", MODEL["name"])
        self.assertIn(MODEL["revision"], depth_estimation.MODEL_URL)
        self.assertEqual(len(MODEL["sha256"]), 64)
        int(hashlib.sha256(b"").hexdigest(), 16)


if __name__ == "__main__":
    unittest.main()
