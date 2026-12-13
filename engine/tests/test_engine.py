import unittest
import tempfile
from unittest.mock import MagicMock, patch
from types import SimpleNamespace
from pathlib import Path

from art_engine.audio_alignment import _align_script, _make_cues, align_audio
from art_engine.camera_renderer import _minimum_jerk, _outro_card, build_camera_path, _camera_affine
from art_engine.editorial_planner import plan_edit
from art_engine.image_analysis import _recommended_zoom, _safe_zoom
from art_engine.camera_framing import region_framing, viewport, crop_fractions
from art_engine.object_segmentation import segment_object
import cv2
import numpy as np


class AudioAlignmentTests(unittest.TestCase):
    def test_auto_device_uses_detected_gpu_and_rejects_silent_audio(self):
        model = MagicMock()
        model.transcribe.return_value = (iter([]), SimpleNamespace(language="en", language_probability=1, duration=1))
        constructor = MagicMock(return_value=model)
        with patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=constructor), "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 1)}):
            with self.assertRaisesRegex(ValueError, "No speech"):
                align_audio("unused.wav", "An approved script", device="auto")
        self.assertEqual(constructor.call_args.kwargs["device"], "cuda")

    def test_auto_device_recovers_from_gpu_initialization_failure(self):
        model = MagicMock()
        model.transcribe.return_value = (iter([]), SimpleNamespace(language="en", language_probability=1, duration=1))
        constructor = MagicMock(side_effect=[RuntimeError("GPU unavailable"), model])
        with patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=constructor), "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 1)}):
            with self.assertRaisesRegex(ValueError, "No speech"):
                align_audio("unused.wav", "An approved script", device="auto")
        self.assertEqual(constructor.call_args.kwargs["device"], "cpu")

    def test_auto_device_recovers_from_deferred_gpu_failure(self):
        gpu = MagicMock()
        def failed_segments():
            raise RuntimeError("CUDA library missing during transcription")
            yield
        gpu.transcribe.return_value = (failed_segments(), SimpleNamespace())
        cpu = MagicMock()
        cpu.transcribe.return_value = (iter([]), SimpleNamespace())
        constructor = MagicMock(side_effect=[gpu, cpu])
        with patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=constructor), "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 1)}):
            with self.assertRaisesRegex(ValueError, "No speech"):
                align_audio("unused.wav", "An approved script", device="auto")
        self.assertEqual(constructor.call_args.kwargs["device"], "cpu")

    def test_script_words_keep_recognised_timing(self):
        recognised = [
            {"word": "Hello", "start": 0.1, "end": 0.4, "probability": 0.9},
            {"word": "world", "start": 0.5, "end": 0.9, "probability": 0.8},
        ]
        words = _align_script("Hello world.", recognised)
        self.assertEqual(len(words), 2)
        self.assertAlmostEqual(words[0]["start"], 0.1)
        self.assertAlmostEqual(words[-1]["end"], 0.9)

    def test_a_year_in_words_takes_the_time_whisper_gives_its_digits(self):
        # Found with Washington Crossing the Delaware (11 December 2026): "eighteen fifty-one" was interpolated.
        recognised = [
            {"word": " In", "start": 0.0, "end": 0.2, "probability": 0.9},
            {"word": " 1851,", "start": 0.3, "end": 1.1, "probability": 0.8},
            {"word": " Leutze", "start": 1.2, "end": 1.6, "probability": 0.7},
        ]
        words = _align_script("In eighteen fifty-one, Leutze", recognised)
        self.assertTrue(all(word["matched"] for word in words))
        self.assertEqual([word["word"] for word in words], ["In", "eighteen", "fifty-one,", "Leutze"])
        self.assertAlmostEqual(words[1]["start"], 0.3)
        self.assertAlmostEqual(words[1]["end"], 0.7)
        self.assertAlmostEqual(words[2]["end"], 1.1)

    def test_a_misheard_name_keeps_the_time_it_was_heard(self):
        # Found with The Art of Painting (12 December 2026): "Pieter de Hooch" was spread over a pause.
        recognised = [
            {"word": " to", "start": 0.0, "end": 0.2, "probability": 0.9},
            {"word": " Peter", "start": 0.3, "end": 0.6, "probability": 0.6},
            {"word": " de", "start": 0.6, "end": 0.7, "probability": 0.6},
            {"word": " Hook.", "start": 0.7, "end": 1.0, "probability": 0.5},
            {"word": " His", "start": 2.0, "end": 2.2, "probability": 0.9},
        ]
        words = _align_script("to Pieter de Hooch. His", recognised)
        self.assertEqual([(word["start"], word["end"]) for word in words[1:4]], [(0.3, 0.6), (0.6, 0.7), (0.7, 1.0)])
        self.assertEqual([word["matched"] for word in words], [True, False, True, False, True])
        self.assertTrue(all(word["timing_source"] == "asr-substitution" and word["confidence"] <= 0.5 for word in (words[1], words[3])))
        # Fewer recognised words: the heard span is split by the script words' length.
        merged = recognised[:1] + [{"word": " Peterdehook.", "start": 0.3, "end": 1.0, "probability": 0.5}] + recognised[4:]
        words = _align_script("to Pieter de Hooch. His", merged)
        self.assertAlmostEqual(words[1]["start"], 0.3)
        self.assertAlmostEqual(words[3]["end"], 1.0)
        self.assertLess(words[2]["end"] - words[2]["start"], words[1]["end"] - words[1]["start"])
        # A misheard word too short to be a word (Whisper gave "Emmanuel" 0.06 s) shares the heard span by length.
        flash = [{"word": " Emmanuel", "start": 0.3, "end": 0.36, "probability": 0.4}, {"word": " Loitza", "start": 0.36, "end": 0.86, "probability": 0.5}]
        words = _align_script("to Emanuel Leutze His", recognised[:1] + flash + recognised[4:])
        self.assertAlmostEqual(words[1]["start"], 0.3)
        self.assertAlmostEqual(words[1]["end"], 0.3 + 0.56 * 7 / 13)
        self.assertAlmostEqual(words[2]["end"], 0.86)
        # A heard span too short for the script words is not trusted: they are interpolated between neighbours.
        squeezed = recognised[:1] + [{"word": " Pit", "start": 0.3, "end": 0.4, "probability": 0.3}] + recognised[4:]
        words = _align_script("to Pieter de Hooch. His", squeezed)
        self.assertEqual([word.get("timing_source") for word in words[1:4]], [None, None, None])
        self.assertAlmostEqual(words[1]["start"], 0.2)
        self.assertAlmostEqual(words[3]["end"], 2.0)

    def test_cues_end_on_sentence_boundary(self):
        words = [
            {"word": "One", "start": 0.0, "end": 0.3, "confidence": 1.0},
            {"word": "sentence.", "start": 0.3, "end": 0.8, "confidence": 1.0},
            {"word": "Next", "start": 1.0, "end": 1.4, "confidence": 1.0},
        ]
        cues = _make_cues(words)
        self.assertEqual(len(cues), 2)
        self.assertEqual(cues[0]["text"], "One sentence.")

    def test_cues_remain_readable_on_mobile_video(self):
        words = [
            {"word": word, "start": index * 0.3, "end": (index + 1) * 0.3, "confidence": 1.0}
            for index, word in enumerate("John William Waterhouse's The Magic Circle captivates every viewer".split())
        ]
        cues = _make_cues(words)
        self.assertTrue(all(len(cue["text"]) <= 42 for cue in cues))
        self.assertTrue(all(len(cue["text"].split()) <= 6 for cue in cues))


class CropSafetyTests(unittest.TestCase):
    def test_art_minds_outro_card_has_requested_canvas_and_visible_branding(self):
        card = _outro_card(540, 960, "The Magic Circle", "John William Waterhouse", "ART MINDS")
        self.assertEqual(card.shape, (960, 540, 3))
        self.assertGreater(float(card.mean()), 4.0)

    def test_safe_zoom_is_bounded(self):
        self.assertGreaterEqual(_safe_zoom(0.5, 0.4, 9 / 16), 1.0)
        self.assertLessEqual(_safe_zoom(0.05, 0.05, 16 / 9), 3.2)


class ObjectSegmentationTests(unittest.TestCase):
    def test_guided_mask_is_full_resolution_and_selective(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            image = np.full((240, 320, 3), (45, 45, 45), dtype=np.uint8)
            cv2.circle(image, (160, 120), 54, (40, 150, 235), -1)
            image_path = str(Path(temp_dir) / "source.png")
            mask_path = str(Path(temp_dir) / "mask.png")
            cv2.imwrite(image_path, image)
            report = segment_object(
                image_path, mask_path,
                {"x": 0.29, "y": 0.21, "width": 0.42, "height": 0.58},
                [{"x": 0.5, "y": 0.5}], [{"x": 0.05, "y": 0.05}],
            )
            mask = cv2.imread(mask_path, cv2.IMREAD_GRAYSCALE)
            self.assertTrue(report["quality_passed"])
            self.assertEqual(mask.shape, image.shape[:2])
            self.assertGreater(int(mask[120, 160]), 240)
            self.assertEqual(int(mask[10, 10]), 0)

    def test_action_crop_keeps_more_context_than_maximum_safe_zoom(self):
        zoom, quality = _recommended_zoom(0.25, 0.18, 9 / 16, 0.9, "action")
        self.assertLess(zoom, _safe_zoom(0.25, 0.18, 9 / 16))
        self.assertGreater(quality, 0.8)


class CameraPathTests(unittest.TestCase):
    def test_minimum_jerk_has_stationary_endpoints(self):
        self.assertEqual(_minimum_jerk(0), 0)
        self.assertEqual(_minimum_jerk(1), 1)
        self.assertAlmostEqual(_minimum_jerk(0.5), 0.5)

    def test_camera_movement_choices_have_distinct_trajectories(self):
        modes = [
            "hook_reveal", "slow_push", "micro_push", "ambient_drift",
            "continuous_reframe", "guided_pan", "action_track",
            "motivated_cut", "detail_cut", "slow_pullback",
        ]
        signatures = {}
        for mode in modes:
            path, _ = build_camera_path({
                "fps": 30, "duration": 4,
                "beats": [{"start_seconds": 0, "end_seconds": 4, "x": .62, "y": .4,
                           "zoom": 2.0, "edit_instruction": mode}],
            })
            signatures[mode] = tuple(np.round(path[[0, len(path) // 2, -1]].flatten(), 3))
        self.assertEqual(len(set(signatures.values())), len(modes))
        self.assertLess(signatures["slow_push"][2], signatures["slow_push"][-1])
        self.assertGreater(signatures["slow_pullback"][2], signatures["slow_pullback"][-1])

    def test_path_is_continuous_and_settles(self):
        path, report = build_camera_path({
            "fps": 60,
            "duration": 4,
            "beats": [
                {"start_seconds": 0, "end_seconds": 2, "x": 0.4, "y": 0.5, "zoom": 1.4, "edit_instruction": "smooth_focus"},
                {"start_seconds": 2, "end_seconds": 4, "x": 0.6, "y": 0.4, "zoom": 1.2, "edit_instruction": "smooth_focus"},
            ],
        })
        self.assertEqual(len(path), 240)
        self.assertIsNone(report["border_exposure_frames"])  # Requires source geometry at render time.
        self.assertGreater(report["moving_frame_ratio"], 0.9)
        self.assertLess(report["max_normalized_jerk"], 0.08)
        self.assertLessEqual(report["longest_static_seconds"], 0.8)

    def test_continuous_reframe_has_no_internal_stop(self):
        path, _ = build_camera_path({
            "fps": 60,
            "duration": 6,
            "beats": [
                {"start_seconds": 0, "end_seconds": 6, "x": 0.72, "y": 0.28,
                 "zoom": 2.1, "edit_instruction": "continuous_reframe"},
            ],
        })
        speed = np.linalg.norm(np.diff(path, axis=0), axis=1)
        # Ignore only the exact outer endpoints. A camera travelling toward a
        # detail must not brake to zero at hidden entry/travel/settle seams.
        self.assertGreater(float(speed[5:-5].min()), 1e-5)

    def test_manual_macro_zoom_allows_five_x(self):
        path, report = build_camera_path({
            "fps": 60,
            "duration": 3,
            "beats": [
                {"start_seconds": 0, "end_seconds": 3, "x": 0.5, "y": 0.5,
                 "zoom": 5.0, "edit_instruction": "micro_push"},
            ],
        })
        self.assertGreaterEqual(float(path[:, 2].max()), 4.99)
        self.assertLessEqual(float(path[:, 2].max()), 5.0)
        self.assertIsNone(report["border_exposure_frames"])  # Requires source geometry at render time.

    def test_cut_to_full_view_does_not_freeze(self):
        _, report = build_camera_path({
            "fps": 60, "duration": 8,
            "beats": [
                {"start_seconds": 0, "end_seconds": 4, "x": .35, "y": .45,
                 "zoom": 1.8, "edit_instruction": "slow_push"},
                {"start_seconds": 4, "end_seconds": 8, "x": .5, "y": .5,
                 "zoom": 1.0, "edit_instruction": "motivated_cut"},
            ],
        })
        self.assertGreater(report["moving_frame_ratio"], .9)
        self.assertLessEqual(report["longest_static_seconds"], .8)

    def test_ai_plan_missing_hook_pose_is_repaired(self):
        _, report = build_camera_path({
            "fps": 60, "duration": 6,
            "beats": [{"start_seconds": 0, "end_seconds": 6, "x": .43, "y": .39,
                       "zoom": 1.982, "edit_instruction": "hook_reveal"}],
        })
        self.assertGreater(report["moving_frame_ratio"], .9)
        self.assertLessEqual(report["longest_static_seconds"], .8)

    def test_one_x_pan_without_distinct_start_is_repaired(self):
        _, report = build_camera_path({
            "fps": 60, "duration": 5,
            "beats": [{"start_seconds": 0, "end_seconds": 5, "x": .65, "y": .70,
                       "path_from_x": .65, "path_from_y": .70, "zoom": 1.0,
                       "edit_instruction": "guided_pan"}],
        })
        self.assertGreater(report["moving_frame_ratio"], .9)
        self.assertLessEqual(report["longest_static_seconds"], .8)


class EditorialPlannerTests(unittest.TestCase):
    def test_extreme_edge_crops_stay_inside_real_source_pixels(self):
        for source_w, source_h, width, height in [(1655, 2407, 540, 960), (320, 200, 1080, 1920), (2400, 1600, 1920, 1080)]:
            aspect = width / height
            base_w, base_h = min(source_w, source_h * aspect), min(source_h, source_w / aspect)
            for zoom in [1., 1.3, 2.758, 5.]:
                for x, y in [(0., 0.), (1., 1.), (.17, .96)]:
                    matrix = _camera_affine(source_w, source_h, width, height, base_w / zoom, base_h / zoom, x, y)
                    self.assertGreaterEqual(matrix[0, 2], -1e-6)
                    self.assertGreaterEqual(matrix[1, 2], -1e-6)
                    self.assertLessEqual(matrix[0, 2] + (width - 1) * matrix[0, 0], source_w - 1 + 1e-6)
                    self.assertLessEqual(matrix[1, 2] + (height - 1) * matrix[1, 1], source_h - 1 + 1e-6)

    def test_multimodal_director_plan_preserves_zoom_contrast_and_real_cuts(self):
        regions = [
            {"id": "region-overview", "label": "Full scene", "anchor_x": .5, "anchor_y": .5,
             "safe_zoom_vertical": 1, "recommended_zoom_vertical": 1, "confidence": 1,
             "quality_score": 1, "kind": "composition"},
            {"id": "figure", "label": "Figure", "anchor_x": .38, "anchor_y": .42,
             "safe_zoom_vertical": 2.0, "recommended_zoom_vertical": 1.7, "confidence": .9,
             "quality_score": .9, "kind": "object"},
            {"id": "wand", "label": "Hand, wand and contact point", "anchor_x": .35, "anchor_y": .58,
             "action_point_x": .18, "action_point_y": .9, "safe_zoom_vertical": 2.4,
             "recommended_zoom_vertical": 2.05, "confidence": .92, "quality_score": .94,
             "kind": "action"},
        ]
        shots = [
            {"start_seconds": 0, "end_seconds": 4, "region_id": "figure", "shot_size": "close",
             "motion": "hook_reveal", "transition": "continuous", "reason": "Open on her face."},
            {"start_seconds": 4, "end_seconds": 8, "region_id": "region-overview", "shot_size": "wide",
             "motion": "slow_pullback", "transition": "hard_cut", "reason": "Establish the scene."},
            {"start_seconds": 8, "end_seconds": 13, "region_id": "wand", "shot_size": "medium",
             "motion": "action_track", "transition": "continuous", "reason": "Track the wand to the ground."},
            {"start_seconds": 13, "end_seconds": 17, "region_id": "wand", "shot_size": "macro",
             "motion": "micro_push", "transition": "hard_cut", "reason": "Reveal the contact point."},
            {"start_seconds": 17, "end_seconds": 22, "region_id": "figure", "shot_size": "medium",
             "motion": "slow_push", "transition": "continuous", "reason": "Return to her gesture."},
            {"start_seconds": 22, "end_seconds": 26, "region_id": "region-overview", "shot_size": "wide",
             "motion": "slow_pullback", "transition": "continuous", "reason": "Conclude on the whole image."},
        ]
        result = plan_edit({"duration": 26, "format": "vertical", "quality_preset": "cinematic",
                            "cues": [], "regions": regions, "beats": [],
                            "director_plan": {"overall_strategy": "contrast", "shots": shots}})
        self.assertEqual(result["report"]["planner"], "narration-camera-editor-v5")
        self.assertGreaterEqual(result["report"]["cuts"], 2)
        self.assertGreaterEqual(len({round(beat["zoom"], 1) for beat in result["beats"]}), 3)
        action = next(beat for beat in result["beats"] if beat["edit_instruction"] == "action_track")
        self.assertAlmostEqual(action["x"], .18)
        self.assertAlmostEqual(action["y"], .9)

    def test_global_plan_has_healthy_pacing_and_no_static_holds(self):
        regions = [
            {"id": "region-overview", "label": "Full scene", "anchor_x": .5, "anchor_y": .5,
             "safe_zoom_vertical": 1, "recommended_zoom_vertical": 1, "confidence": 1,
             "quality_score": 1, "kind": "composition", "keywords": ["scene", "landscape"]},
            {"id": "figure", "label": "Central figure and face", "anchor_x": .35, "anchor_y": .4,
             "safe_zoom_vertical": 2, "recommended_zoom_vertical": 1.7, "confidence": .9,
             "quality_score": .9, "kind": "object", "keywords": ["figure", "face"]},
            {"id": "torch", "label": "Raised torch and flame", "anchor_x": .58, "anchor_y": .25,
             "action_point_x": .6, "action_point_y": .18, "safe_zoom_vertical": 2.2,
             "recommended_zoom_vertical": 1.9, "confidence": .92, "quality_score": .9,
             "kind": "action", "keywords": ["torch", "flame", "raises"]},
        ]
        cues = [
            {"start": 0, "end": 2.5, "text": "A figure raises a torch."},
            {"start": 2.8, "end": 6.3, "text": "The flame lights her face."},
            {"start": 6.7, "end": 11.0, "text": "Behind her the landscape falls into shadow."},
            {"start": 11.4, "end": 16.0, "text": "She points the torch toward the horizon."},
            {"start": 16.5, "end": 21.0, "text": "The contrast creates a feeling of tension."},
            {"start": 21.4, "end": 26.0, "text": "Finally the complete scene is revealed."},
        ]
        result = plan_edit({"duration": 26, "format": "vertical", "quality_preset": "cinematic",
                            "cues": cues, "regions": regions, "beats": []})
        self.assertTrue(result["report"]["quality_passed"])
        self.assertGreaterEqual(result["report"]["shots"], 5)
        self.assertTrue(all(beat["edit_instruction"] not in {"hold", "static"} for beat in result["beats"]))
        self.assertEqual(result["beats"][0]["start_seconds"], 0)
        self.assertEqual(result["beats"][-1]["end_seconds"], 26)

    def test_long_caption_is_split_at_real_word_timing(self):
        regions = [{
            "id": "figure", "label": "Reclining figure", "anchor_x": .45, "anchor_y": .48,
            "safe_zoom_vertical": 2.0, "recommended_zoom_vertical": 1.6,
            "confidence": .9, "quality_score": .9, "kind": "object", "keywords": ["figure"],
        }]
        words = [{"word": f"word{index}", "start": index * .5, "end": index * .5 + .42}
                 for index in range(20)]
        result = plan_edit({
            "duration": 10, "format": "vertical", "quality_preset": "cinematic",
            "cues": [{"start": 0, "end": 10, "text": " ".join(word["word"] for word in words)}],
            "words": words, "regions": regions, "beats": [],
        })
        self.assertGreaterEqual(len(result["beats"]), 2)
        self.assertLessEqual(result["report"]["max_shot_seconds"], 6.5)
        self.assertEqual(result["report"]["short_shots"], 0)
        self.assertEqual(result["report"]["long_shots_without_event"], 0)
        # One region without real additional details must not earn a perfect
        # variety score merely because the long caption was split.
        self.assertGreater(result["report"]["duplicate_framings"], 0)
        self.assertFalse(result["report"]["quality_passed"])

    def test_real_source_aspect_and_close_framing_of_a_large_subject(self):
        source_aspect = 1655 / 2407
        safe = _safe_zoom(.21, .12, 9 / 16, source_aspect=source_aspect)
        self.assertGreater(safe, 3.)
        region = {"id": "woman", "x": .56, "y": .22, "width": .44, "height": .78,
                  "anchor_x": .83, "anchor_y": .28, "kind": "object"}
        medium = region_framing(region, "medium", source_aspect, 9 / 16)
        close = region_framing(region, "close", source_aspect, 9 / 16)
        self.assertGreater(close["zoom"], medium["zoom"] * 1.5)
        self.assertEqual(close["framing_intent"], "detail")
        cx, cy, w, h = viewport(close, source_aspect, 9 / 16)
        self.assertTrue(cx - w / 2 <= region["anchor_x"] <= cx + w / 2)
        self.assertTrue(cy - h / 2 <= region["anchor_y"] <= cy + h / 2)
        # Landscape source geometry differs dramatically from a square source.
        self.assertLess(_safe_zoom(.21, .12, 9 / 16, source_aspect=2), safe)

    def test_short_ai_shot_uses_next_spoken_boundary_without_losing_subject(self):
        regions = [{"id": name, "label": name, "anchor_x": .5, "anchor_y": .5, "kind": "object"} for name in ['figure', 'boat']]
        times = [0, 4.28, 6.64, 8.38, 9.98, 14.14, 18]
        shots = [{"start_seconds": start, "end_seconds": times[i + 1], "region_id": 'boat' if start == 8.38 else 'figure', 'shot_size': 'medium'} for i, start in enumerate(times[:-1])]
        result = plan_edit({'duration': 18, 'camera_pacing': 'detailed', 'regions': regions,
                            'cues': [{'start': t, 'end': t + .4, 'text': 'figure'} for t in [0, 4.28, 6.64, 8.38, 11.06, 14.14]],
                            'director_plan': {'shots': shots}})
        boat = next(beat for beat in result['beats'] if beat['region_id'] == 'boat')
        self.assertEqual(boat['end_seconds'], 11.06)
        self.assertLessEqual(result['report']['max_shot_seconds'], 4.4)

    def test_detailed_pacing_splits_at_words_and_preserves_voice_coverage(self):
        region = {"id": "figure", "label": "figure", "x": .2, "y": .1, "width": .5, "height": .8,
                  "anchor_x": .4, "anchor_y": .25, "kind": "object", "keywords": ["figure"]}
        words = [{"word": "figure", "start": i * .5, "end": i * .5 + .4} for i in range(48)]
        source = {"duration": 24, "regions": [region], "image_dimensions": {"width": 1600, "height": 2400},
                  "words": words, "cues": [{"start": 0, "end": 24, "text": "figure " * 48}],
                  "director_plan": {"shots": [{"start_seconds": 0, "end_seconds": 24, "region_id": "figure", "shot_size": "medium", "motion": "slow_push"}]}}
        detailed = plan_edit({**source, "camera_pacing": "detailed"})
        calm = plan_edit({**source, "camera_pacing": "calm"})
        self.assertGreater(len(detailed["beats"]), len(calm["beats"]))
        self.assertEqual(detailed["beats"][0]["start_seconds"], 0)
        self.assertEqual(detailed["beats"][-1]["end_seconds"], 24)
        for a, b in zip(detailed["beats"], detailed["beats"][1:]):
            self.assertEqual(a["end_seconds"], b["start_seconds"])
            self.assertIn(b["start_seconds"], [word["start"] for word in words])


if __name__ == "__main__":
    unittest.main()
