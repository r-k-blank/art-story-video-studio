import copy
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_renderer import (_camera_failure_reasons, build_camera_path, camera_affine_function,
                                       prepared_camera_plan, render_camera)
from art_engine.editorial_planner import plan_edit


def regions():
    return [
        {"id": region_id, "label": region_id, "anchor_x": x, "anchor_y": y,
         "confidence": .95, "quality_score": .95, "kind": "object",
         "safe_zoom_vertical": 2.7, "recommended_zoom_vertical": 2.4}
        for region_id, x, y in [("woman", .23, .35), ("flowers", .52, .55), ("boat", .8, .72)]
    ]


def director(shots, duration):
    return plan_edit({"duration": duration, "format": "vertical", "camera_pacing": "balanced",
                      "image_dimensions": {"width": 1600, "height": 2000},
                      "regions": regions(), "director_plan": {"shots": shots}})


class CameraMontageTests(unittest.TestCase):
    def test_cut_boundary_preserves_director_motion_and_verified_origin(self):
        result = director([
            {"start_seconds": 0, "region_id": "woman", "shot_size": "close",
             "motion": "micro_push", "transition": "continuous"},
            {"start_seconds": 3, "region_id": "flowers", "from_region_id": "woman",
             "shot_size": "close", "motion": "guided_pan", "transition": "hard_cut"},
            {"start_seconds": 6, "region_id": "boat", "shot_size": "close",
             "motion": "slow_push", "transition": "hard_cut"},
        ], 9)
        second, third = result["beats"][1:]
        self.assertEqual(second["edit_instruction"], "guided_pan")
        self.assertEqual(second["transition"], "hard_cut")
        self.assertEqual(second["from_region_id"], "woman")
        self.assertGreater(second["path_from_zoom"], 1)
        self.assertEqual(third["edit_instruction"], "slow_push")
        self.assertEqual(result["report"]["cuts"], 2)

    def test_distant_related_subjects_keep_continuous_journey(self):
        result = director([
            {"start_seconds": 0, "region_id": "woman", "shot_size": "close",
             "motion": "micro_push", "transition": "continuous"},
            {"start_seconds": 3, "region_id": "boat", "from_region_id": "woman",
             "shot_size": "close", "motion": "continuous_reframe", "transition": "continuous"},
        ], 6)
        self.assertEqual(result["beats"][1]["edit_instruction"], "continuous_reframe")
        self.assertEqual(result["beats"][1]["transition"], "continuous")
        self.assertEqual(result["report"]["cuts"], 0)

    def test_long_linked_sequence_has_no_artificial_cut_quota(self):
        shots = [{"start_seconds": index * 4, "region_id": ["woman", "flowers", "boat"][index % 3],
                  "shot_size": "close", "motion": "guided_pan", "transition": "continuous"}
                 for index in range(12)]
        result = director(shots, 48)
        self.assertEqual(result["report"]["cuts"], 0)
        self.assertEqual(len(result["beats"]), 12)

    def test_cut_dominance_is_reported_for_editorial_revision(self):
        shots = [{"start_seconds": index * 3, "region_id": ["woman", "flowers", "boat"][index % 3],
                  "shot_size": "close", "motion": "slow_push", "transition": "hard_cut"}
                 for index in range(6)]
        report = director(shots, 18)["report"]
        self.assertTrue(any("Almost every shot" in warning for warning in report["warnings"]))
        self.assertLess(report["quality_score"], 100)

    def test_pacing_split_does_not_inherit_and_repeat_the_original_cut(self):
        result = director([
            {"start_seconds": 0, "region_id": "woman", "shot_size": "medium",
             "motion": "micro_push", "transition": "continuous"},
            {"start_seconds": 3, "region_id": "flowers", "shot_size": "medium",
             "motion": "slow_push", "transition": "hard_cut"},
        ], 15)
        self.assertGreater(len(result["beats"]), 2)
        self.assertEqual(result["report"]["cuts"], 1)
        self.assertTrue(all(beat["transition"] == "continuous" for beat in result["beats"][2:]))

    def test_pan_origin_is_a_visible_endpoint_and_path_stays_between_objects(self):
        path, _ = build_camera_path({"fps": 30, "duration": 4, "beats": [
            {"start_seconds": 0, "end_seconds": 4, "x": .78, "y": .68, "zoom": 2,
             "path_from_x": .22, "path_from_y": .3, "path_from_zoom": 1.8,
             "edit_instruction": "guided_pan"},
        ]})
        np.testing.assert_allclose(path[0], [.22, .3, 1.8], atol=1e-12)
        np.testing.assert_allclose(path[-1, :2], [.78, .68], atol=1e-12)
        self.assertGreaterEqual(float(np.diff(path[:, 0]).min()), 0)
        self.assertGreaterEqual(float(np.diff(path[:, 1]).min()), 0)
        # An interpolated camera position should trace the actual connection,
        # rather than bending toward an arbitrary off-subject control point.
        fractions_x = (path[:, 0] - .22) / (.78 - .22)
        fractions_y = (path[:, 1] - .3) / (.68 - .3)
        np.testing.assert_allclose(fractions_x, fractions_y, atol=1e-12)

    def test_cut_and_push_both_survive_rendering(self):
        path, report = build_camera_path({"fps": 30, "duration": 6, "beats": [
            {"start_seconds": 0, "end_seconds": 3, "x": .2, "y": .4, "zoom": 1.4,
             "edit_instruction": "micro_push"},
            {"start_seconds": 3, "end_seconds": 6, "x": .75, "y": .6, "zoom": 2,
             "edit_instruction": "slow_push", "transition": "hard_cut"},
        ]})
        self.assertEqual(report["cuts"], 1)
        self.assertAlmostEqual(path[90, 0], .75)
        self.assertAlmostEqual(path[90, 2], 1.8)
        self.assertGreater(path[-1, 2], path[90, 2])

    def test_opening_push_shows_its_subject_from_the_first_frame(self):
        # The story camera opens with a push: the hook's evidence must be on
        # screen at 0.0 s, not reached only when the hook sentence has ended.
        def opening(instruction):
            path, _ = build_camera_path({"fps": 30, "duration": 8, "beats": [
                {"start_seconds": 0, "end_seconds": 4, "x": .25, "y": .7, "zoom": 2.1, "edit_instruction": instruction},
                {"start_seconds": 4, "end_seconds": 8, "x": .6, "y": .4, "zoom": 1.4, "edit_instruction": "smooth_focus"},
            ]})
            return path
        push = opening("slow_push")
        np.testing.assert_allclose(push[0, :2], [.25, .7], atol=1e-9)
        self.assertGreaterEqual(push[0, 2], 2.1 * .9 - 1e-9)
        self.assertGreater(push[119, 2], push[0, 2])
        # Every opening starts on its own subject and is already moving at the
        # first frame: no motion spends the hook travelling in from the centre
        # of the painting (SH1-02).
        for instruction in ("smooth_focus", "continuous_reframe", "guided_pan", "action_track",
                            "ambient_drift", "micro_push", "slow_pullback", "hook_reveal"):
            path = opening(instruction)
            self.assertLess(abs(path[0, 0] - .25) + abs(path[0, 1] - .7), .03, instruction)
            self.assertGreater(path[0, 2], 2.1 * .9 - 1e-9, instruction)
            self.assertGreater(float(np.linalg.norm(path[1] - path[0])), 1e-5, instruction)

    def test_continuous_boundary_never_jumps_to_a_path_anchor(self):
        path, report = build_camera_path({"fps": 30, "duration": 6, "beats": [
            {"start_seconds": 0, "end_seconds": 3, "x": .25, "y": .4, "zoom": 1.4,
             "edit_instruction": "micro_push"},
            {"start_seconds": 3, "end_seconds": 6, "x": .75, "y": .6, "zoom": 2,
             "path_from_x": .95, "path_from_y": .9, "path_from_zoom": 3,
             "edit_instruction": "guided_pan", "transition": "continuous"},
        ]})
        np.testing.assert_allclose(path[90], path[89], atol=1e-12)
        self.assertEqual(report["cuts"], 0)

    def test_near_duplicate_reframe_does_not_introduce_hidden_cut(self):
        path, report = build_camera_path({"fps": 30, "duration": 6, "beats": [
            {"start_seconds": 0, "end_seconds": 3, "x": .5, "y": .5, "zoom": 2,
             "edit_instruction": "micro_push"},
            {"start_seconds": 3, "end_seconds": 6, "x": .5, "y": .5, "zoom": 2.01,
             "edit_instruction": "continuous_reframe"},
        ]})
        np.testing.assert_allclose(path[90], path[89], atol=1e-12)
        self.assertEqual(report["cuts"], 0)

    def test_repeated_full_view_pullbacks_continue_until_narration_ends(self):
        # A real 60fps export failed after the first pullback reached zoom 1:
        # the following identical shot stayed frozen for its entire 3.08s.
        plan = {"fps": 60, "duration": 9.08, "beats": [
            {"start_seconds": 0, "end_seconds": 3.1, "x": .55, "y": .55,
             "zoom": 1.18, "edit_instruction": "slow_push", "transition": "hard_cut"},
            {"start_seconds": 3.1, "end_seconds": 6, "x": .5, "y": .5,
             "zoom": 1, "edit_instruction": "slow_pullback", "transition": "continuous"},
            {"start_seconds": 6, "end_seconds": 9.08, "x": .5, "y": .5,
             "zoom": 1, "edit_instruction": "slow_pullback", "transition": "continuous"},
        ]}
        authored = copy.deepcopy(plan)
        path, report = build_camera_path(plan)
        self.assertEqual(plan, authored)
        self.assertEqual(report["authored_shots"], 3)
        self.assertEqual(report["render_motion_spans"], 2)
        self.assertEqual(report["automatic_motion_repairs"][0]["first_shot"], 2)
        self.assertEqual(report["automatic_motion_repairs"][0]["last_shot"], 3)
        self.assertLessEqual(report["longest_static_seconds"], .8)
        self.assertLess(report["max_normalized_jerk"], .08)
        self.assertGreater(path[360, 2], 1.02)
        self.assertAlmostEqual(path[-1, 2], 1)
        self.assertTrue(np.all(np.diff(path[186:, 2]) <= 0))

    def test_motion_join_preserves_cuts_subject_changes_gaps_and_different_moves(self):
        first = {"start_seconds": 0, "end_seconds": 3, "x": .5, "y": .5,
                 "zoom": 1, "edit_instruction": "slow_pullback", "transition": "continuous"}
        second = {**first, "start_seconds": 3, "end_seconds": 6}
        for change in [{"transition": "hard_cut"}, {"x": .6}, {"zoom": 1.1},
                       {"start_seconds": 3.1}, {"edit_instruction": "micro_push"}]:
            with self.subTest(change=change):
                _, report = build_camera_path({"fps": 60, "duration": 6, "beats": [first, {**second, **change}]})
                self.assertEqual(report["render_motion_spans"], 2)
                self.assertEqual(report["automatic_motion_repairs"], [])
        _, cut_report = build_camera_path({"fps": 60, "duration": 6, "beats": [first, {**second, "transition": "hard_cut"}]})
        self.assertEqual(cut_report["cuts"], 1)

    def test_identical_motions_across_three_shots_keep_one_documented_span(self):
        beats = [{"start_seconds": index * 2, "end_seconds": (index + 1) * 2,
                  "x": .5, "y": .5, "zoom": 1.5, "edit_instruction": "slow_push"}
                 for index in range(3)]
        _, report = build_camera_path({"fps": 30, "duration": 6, "beats": beats})
        self.assertEqual(report["render_motion_spans"], 1)
        self.assertEqual(len(report["automatic_motion_repairs"]), 1)
        self.assertEqual(report["automatic_motion_repairs"][0]["last_shot"], 3)

    def test_export_checks_keep_real_failures_and_report_each_cause(self):
        good = {"border_exposure_frames": 0, "decoded_sample_frames": 3,
                "encoded_frames": 600, "encoded_fps": 60,
                "max_normalized_jerk": .001, "longest_static_seconds": .0167}
        self.assertEqual(_camera_failure_reasons(good, 3, 600, 60), [])
        for field, value, expected in [
            ("border_exposure_frames", 1, "image border"),
            ("decoded_sample_frames", 2, "decoded"),
            ("encoded_frames", 500, "expected 600"),
            ("encoded_fps", 30, "expected 60 fps"),
            ("max_normalized_jerk", .08, "camera jump"),
            ("longest_static_seconds", 3.08, "camera stops for 3.08s"),
            ("encoded_fps", float("nan"), "expected 60 fps"),
            ("max_normalized_jerk", float("nan"), "camera jump"),
        ]:
            with self.subTest(field=field, value=value):
                reasons = _camera_failure_reasons({**good, field: value}, 3, 600, 60)
                self.assertEqual(len(reasons), 1)
                self.assertIn(expected, reasons[0])

    def test_encoded_repeated_pullback_passes_full_geometry_and_decode_checks(self):
        packaged = Path(__file__).resolve().parents[2] / "src-tauri/resources/media/ffmpeg.exe"
        ffmpeg = shutil.which("ffmpeg") or (str(packaged) if packaged.exists() else None)
        if not ffmpeg:
            self.skipTest("FFmpeg is not installed")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image = np.random.default_rng(3).integers(0, 255, (200, 300, 3), dtype=np.uint8)
            cv2.imwrite(str(root / "source.png"), image)
            plan = {"width": 96, "height": 160, "fps": 60, "duration": 4,
                    "beats": [
                        {"start_seconds": 0, "end_seconds": 1, "x": .5, "y": .5,
                         "zoom": 1.3, "edit_instruction": "slow_push"},
                        {"start_seconds": 1, "end_seconds": 2.5, "x": .5, "y": .5,
                         "zoom": 1, "edit_instruction": "slow_pullback"},
                        {"start_seconds": 2.5, "end_seconds": 4, "x": .5, "y": .5,
                         "zoom": 1, "edit_instruction": "slow_pullback"},
                    ]}
            (root / "plan.json").write_text(json.dumps(plan))
            report = render_camera(str(root / "source.png"), str(root / "plan.json"), str(root / "out.mp4"), ffmpeg)
            self.assertTrue(report["quality_passed"], report)
            self.assertEqual(report["failure_reasons"], [])
            self.assertEqual(report["encoded_frames"], 240)
            self.assertEqual(len(report["automatic_motion_repairs"]), 1)

    def test_move_away_from_an_edge_never_starts_in_the_wrong_direction(self):
        # The Ambassadors Short (2026-12-09): from the left man's full figure, near
        # the left edge at zoom 1.04, to the right man's face at zoom 2.35. The
        # shown centre used to slide left for 0.13 s before travelling right.
        frame = [9800, 9656, 1080, 1920]
        affine = camera_affine_function(*frame, False)
        centre = np.array([(frame[2] - 1) / 2, (frame[3] - 1) / 2, 1.0])
        for mode in ["continuous_reframe", "smooth_focus", "guided_pan", "slow_pullback", "slow_push"]:
            beats = [{"start_seconds": 0, "end_seconds": 3, "x": .223, "y": .555, "zoom": 1.037, "edit_instruction": "ambient_drift"},
                     {"start_seconds": 3, "end_seconds": 6, "x": .857, "y": .199, "zoom": 2.35, "edit_instruction": mode}]
            path, _ = build_camera_path({"fps": 30, "duration": 6, "beats": beats, "camera_frame": frame})
            shown = np.array([affine(x, y, zoom)[0] @ centre for x, y, zoom in path[89:180]]) / frame[:2]
            steps = np.diff(shown, axis=0)
            self.assertTrue((steps[:, 0] >= -1e-9).all(), f"{mode}: the camera moves left before moving right")
            self.assertTrue((steps[:, 1] <= 1e-9).all(), f"{mode}: the camera moves down before moving up")
            # The path is the framing actually shown: nothing is clamped at render time.
            np.testing.assert_allclose(shown, path[89:180, :2], atol=1e-9)
        # Older callers without the frame geometry keep the requested anchors.
        unclamped, _ = build_camera_path({"fps": 30, "duration": 6, "beats": beats})
        self.assertAlmostEqual(unclamped[0, 0], .223 - .018 / 1.037, places=6)

    def test_prepared_plan_carries_the_frame_geometry(self):
        plan, whole = prepared_camera_plan({"beats": [{"x": .5, "y": .5, "zoom": 1}]}, 3000, 1200, 1080, 1920)
        self.assertFalse(whole)
        self.assertEqual(plan["camera_frame"], [3000, 1200, 1080, 1920])


if __name__ == "__main__":
    unittest.main()
