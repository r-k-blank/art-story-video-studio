"""SH2-02 / SH2-03: indicators and split screens are planned from the narration,
verified against the real camera path and drawn on the export frames."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

from art_engine.camera_renderer import build_camera_path, camera_frame_drawer, render_camera
from art_engine.visual_layers import (ACCENT_BGR, INDICATOR_SPACING_SECONDS, LOUPE_MAX_SCALE, OPENING_CLEAR_SECONDS, SPLIT_MIN_SECONDS, SPLIT_PUSH,
                                      VisualLayerPainter, _Camera, _box_overlap, _compared_pair, _inside_share, _label_heads, _spoken_word,
                                      indicator_envelope, label_box, label_names_region, label_tokens_supported, loupe_geometry,
                                      panel_zoom_limit, plan_visual_layers, polyline_prefix, ring_geometry, split_state,
                                      timer_geometry, timer_state)

REGIONS = [
    {"id": "region-1", "label": "door on the left", "x": .04, "y": .25, "width": .16, "height": .5, "anchor_x": .12, "anchor_y": .5, "kind": "object"},
    {"id": "region-2", "label": "woman reading letter", "x": .42, "y": .3, "width": .18, "height": .4, "anchor_x": .51, "anchor_y": .5, "kind": "person"},
    {"id": "region-3", "label": "small dog under table", "x": .62, "y": .7, "width": .1, "height": .1, "anchor_x": .67, "anchor_y": .75, "kind": "object"},
    {"id": "region-4", "label": "window on the right", "x": .8, "y": .15, "width": .15, "height": .4, "anchor_x": .87, "anchor_y": .35, "kind": "object"},
    {"id": "region-5", "label": "signature on letter", "x": .5, "y": .52, "width": .03, "height": .02, "anchor_x": .515, "anchor_y": .53, "kind": "object"},
]
TEXT = ("Nobody in this blue room looks at the door. A woman reads a letter by the window. "
        "Look at the small dog under the table. The window and the door answer each other across the room. "
        "Her letter is tiny, but notice the signature on it. The whole room waits.")


def words(text=TEXT, start=.1, step=.42):
    result, time = [], start
    for word in text.split():
        result.append({"word": word, "start": round(time, 3), "end": round(time + step * .8, 3)})
        time += step
    return result


def document(**changes):
    spoken = changes.pop("words", None) or words()
    duration = spoken[-1]["end"] + .4
    beats = [
        {"start_seconds": 0, "end_seconds": 4, "x": .12, "y": .5, "zoom": 1.6, "edit_instruction": "slow_push", "region_id": "region-1"},
        {"start_seconds": 4, "end_seconds": 8, "x": .51, "y": .5, "zoom": 1.5, "edit_instruction": "continuous_reframe", "region_id": "region-2"},
        {"start_seconds": 8, "end_seconds": 12, "x": .67, "y": .7, "zoom": 1.4, "edit_instruction": "slow_push", "region_id": "region-3"},
        {"start_seconds": 12, "end_seconds": 17, "x": .5, "y": .5, "zoom": 1.0, "edit_instruction": "ambient_drift"},
        {"start_seconds": 17, "end_seconds": 21, "x": .51, "y": .52, "zoom": 1.8, "edit_instruction": "slow_push", "region_id": "region-5"},
        {"start_seconds": 21, "end_seconds": duration, "x": .5, "y": .5, "zoom": 1.0, "edit_instruction": "slow_pullback"},
    ]
    base = {"version": 1, "fps": 30, "duration": duration, "width": 1080, "height": 1920, "format": "vertical",
            "image_dimensions": {"width": 2400, "height": 1800}, "beats": beats, "regions": REGIONS, "words": spoken,
            "modes": {"indicators": "auto", "split_screen": "auto"}, "safe_zone": {"top": .15, "bottom": .25, "sides": .11},
            "headline": {"start": 0, "end": 3.2, "bottom": .26}, "claims": []}
    base.update(changes)
    return base


def painting():
    rng = np.random.default_rng(3)
    image = np.full((1800, 2400, 3), (60, 70, 80), np.uint8) + rng.integers(0, 30, (1800, 2400, 3), dtype=np.uint8)
    for region in REGIONS:
        x0, y0 = int(region["x"] * 2400), int(region["y"] * 1800)
        cv2.rectangle(image, (x0, y0), (int((region["x"] + region["width"]) * 2400), int((region["y"] + region["height"]) * 1800)), (40, 120, 200), -1)
    return image


class SharedGeometryTests(unittest.TestCase):
    """The same literal values are pinned in tests/visual-layers.test.ts."""

    def test_timing_and_geometry_match_the_preview(self):
        envelope = indicator_envelope({"start_seconds": 1, "end_seconds": 3}, 1.2)
        self.assertAlmostEqual(envelope["draw"], .5)
        self.assertAlmostEqual(envelope["alpha"], 1.0)
        self.assertAlmostEqual(indicator_envelope({"start_seconds": 1, "end_seconds": 3}, 2.9)["alpha"], .4)
        self.assertIsNone(indicator_envelope({"start_seconds": 1, "end_seconds": 3}, 3.0))
        ring = ring_geometry((100, 200, 50, 80), 1080)
        self.assertAlmostEqual(ring["rx"], 41.71, places=2)
        self.assertAlmostEqual(ring["ry"], 58.96, places=2)
        self.assertEqual(ring["thickness"], 5)
        box = label_box((100, 200, 50, 80), "above", 120, 37, 1080)
        self.assertAlmostEqual(box[0], 48.35, places=2)
        self.assertAlmostEqual(box[1], 121.36, places=2)
        loupe = loupe_geometry("upper-right", 1080, 1920, .11)
        self.assertAlmostEqual(loupe["cx"], 777.6, places=2)
        self.assertAlmostEqual(loupe["cy"], 614.4, places=2)
        self.assertEqual(loupe["border"], 6)
        state = split_state({"start_seconds": 10, "end_seconds": 14}, 10.175)
        self.assertAlmostEqual(state["offset"], .5)
        self.assertAlmostEqual(state["push"], 1.00175)
        self.assertEqual(polyline_prefix([[0, 0], [10, 0], [10, 10]], .75), [[0, 0], [10, 0], [10, 5.0]])
        self.assertAlmostEqual(panel_zoom_limit(1600, 1200, 1080, 960), 2.75)


class PlanningTests(unittest.TestCase):
    def setUp(self):
        self.result = plan_visual_layers(document())

    def test_narration_cues_become_verified_indicators_and_a_comparison(self):
        indicators, splits = self.result["indicators"], self.result["splits"]
        self.assertEqual([(item["kind"], item["region_id"]) for item in indicators], [("ring", "region-5")])
        self.assertEqual(len(splits), 1)
        self.assertEqual((splits[0]["top"]["region_id"], splits[0]["bottom"]["region_id"]), ("region-4", "region-1"), "named first, shown on top")
        reasons = {item["region_id"]: item["reason"] for item in self.result["rejected"] if item.get("region_id")}
        self.assertIn("split screen", reasons["region-3"], "never two devices at once")
        self.assertIn("not completely in the frame", reasons["region-2"])
        json.dumps(self.result)

    def test_every_layer_respects_the_budget_and_the_frame(self):
        camera = _Camera(document())
        layers = sorted(self.result["indicators"] + self.result["splits"], key=lambda item: item["start_seconds"])
        for a, b in zip(layers, layers[1:]):
            self.assertLessEqual(a["end_seconds"], b["start_seconds"], "layers never overlap")
        starts = [item["start_seconds"] for item in self.result["indicators"]]
        self.assertTrue(all(b - a >= INDICATOR_SPACING_SECONDS for a, b in zip(starts, starts[1:])))
        regions = {region["id"]: region for region in REGIONS}
        for item in self.result["indicators"]:
            for frame in camera.frames(item["start_seconds"], item["end_seconds"]):
                self.assertGreaterEqual(_inside_share(camera.rect(regions[item["region_id"]], frame), 0, 0, 1080, 1920), .98)
        for split in self.result["splits"]:
            self.assertGreaterEqual(split["end_seconds"] - split["start_seconds"], SPLIT_MIN_SECONDS)
            for key in ("top", "bottom"):
                self.assertLessEqual(split[key]["zoom"] * SPLIT_PUSH, split["zoom_limit"] + 1e-3, "both halves respect the resolution limit")

    def test_switching_off_or_disabling_removes_layers(self):
        off = plan_visual_layers(document(modes={"indicators": "off", "split_screen": "off"}))
        self.assertEqual((off["indicators"], off["splits"]), ([], []))
        ring_id = self.result["indicators"][0]["id"]
        again = plan_visual_layers(document())
        self.assertEqual(again["indicators"][0]["id"], ring_id, "ids are stable across planning")
        disabled = plan_visual_layers(document(disabled=[ring_id]))
        self.assertFalse(any(item["id"] == ring_id for item in disabled["indicators"]))
        self.assertTrue(any(item.get("id") == ring_id and "editor" in item["reason"] for item in disabled["rejected"]))
        self.assertEqual(plan_visual_layers(document(words=[{"word": "x", "start": 0, "end": .1}], regions=[]))["indicators"], [])

    def test_a_tiny_detail_gets_a_loupe_within_the_resolution_limit(self):
        text = "Nobody in this blue room looks up. The signature on the letter is tiny and easy to miss. The room waits."
        spoken = words(text, .1, .45)
        duration = spoken[-1]["end"] + .4
        result = plan_visual_layers(document(words=spoken, duration=duration, modes={"indicators": "auto", "split_screen": "off"}, beats=[
            {"start_seconds": 0, "end_seconds": duration, "x": .5, "y": .5, "zoom": 1.0, "edit_instruction": "ambient_drift"}]))
        loupes = [item for item in result["indicators"] if item["kind"] == "loupe"]
        self.assertEqual(len(loupes), 1, result["rejected"])
        source_px = loupes[0]["source_radius"] * 2400
        self.assertLessEqual(.17 * 1080 / source_px, LOUPE_MAX_SCALE + 1e-6)

    def test_labels_use_only_region_or_claim_words(self):
        region = {"label": "letter on the floor", "keywords": []}
        self.assertTrue(label_tokens_supported("Letter", region, []))
        self.assertFalse(label_tokens_supported("Golden crown", region, []))
        self.assertTrue(label_tokens_supported("Golden crown", region, ["The golden crown belonged to the duke."]))



class NarrationQualityTests(unittest.TestCase):
    """Rules found on 38 real narrations: a comparison needs two different
    subjects set against each other, and a label must name its own subject."""

    SHEPHERD = {"id": "region-a", "label": "Shepherd looking up while tending the flock", "x": .3, "y": .3, "width": .2, "height": .3}
    STAFF = {"id": "region-b", "label": "Shepherd with a wooden staff", "x": .32, "y": .32, "width": .1, "height": .2}
    SHEEP = {"id": "region-c", "label": "Grazing sheep near the cliff", "x": .7, "y": .6, "width": .2, "height": .2}
    STATUE = {"id": "region-d", "label": "Colossal statue raising a dark shield", "x": .1, "y": .1, "width": .3, "height": .6}
    SHIELD = {"id": "region-e", "label": "Dark shield above the statue", "x": .15, "y": .1, "width": .1, "height": .1}

    def test_contrast_words_need_one_subject_on_each_side(self):
        pair = _compared_pair("A shepherd looks upward while grazing sheep stay near the cliff.", [self.SHEPHERD, self.SHEEP])
        self.assertEqual([region["id"] for region in pair], ["region-a", "region-c"])
        self.assertIsNone(_compared_pair("Its raised dark shield catches light on the colossal statue, but nothing stops the ruin.", [self.STATUE, self.SHIELD]),
                          "both subjects before the contrast word is a description, not a comparison")
        self.assertIsNone(_compared_pair("The shepherd looks like the grazing sheep near the cliff.", [self.SHEPHERD, self.SHEEP]), "'like' is not a comparison cue")
        self.assertIsNotNone(_compared_pair("The shepherd and the grazing sheep mirror each other.", [self.SHEPHERD, self.SHEEP]))

    def test_overlapping_boxes_are_the_same_subject(self):
        self.assertGreater(_box_overlap(self.SHEPHERD, self.STAFF), .5)
        self.assertEqual(_box_overlap(self.SHEPHERD, self.SHEEP), 0)
        regions = [{**region, "anchor_x": region["x"] + region["width"] / 2, "anchor_y": region["y"] + region["height"] / 2, "kind": "object"}
                   for region in (self.SHEPHERD, self.STAFF, self.SHEEP)]
        text = ("The hill is quiet at noon and the wind is still today. A shepherd looking up tends the flock, "
                "while the shepherd's wooden staff rests on the ground. The day goes on.")
        result = plan_visual_layers(document(words=words(text), regions=regions, modes={"indicators": "off", "split_screen": "auto"},
                                             beats=[{"start_seconds": 0, "end_seconds": 30, "x": .5, "y": .5, "zoom": 1.0, "edit_instruction": "ambient_drift"}]))
        self.assertEqual(result["splits"], [])
        self.assertTrue(any("same subject" in item["reason"] for item in result["rejected"]), result["rejected"])

    def test_a_label_names_its_own_subject(self):
        hand = {"id": "r1", "label": "Woman resting her hand on the man's shoulder", "keywords": ["older man", "shoulder"]}
        man = {"id": "r2", "label": "Older man leaning over the workbench"}
        self.assertEqual(_label_heads(hand), {"woman"})
        self.assertEqual(_label_heads({"label": "Skull and raven at bottom left"}), {"skull", "raven"})
        self.assertEqual(_label_heads({"label": "Small painting on the wall"}), {"painting"})
        self.assertFalse(label_names_region("Older man", False, hand, [hand, man]), "the words point at a neighbour")
        self.assertFalse(label_names_region("Man", False, man, [hand, man]), "one generic word adds nothing to the caption")
        self.assertTrue(label_names_region("Older man", False, man, [hand, man]))
        self.assertTrue(label_names_region("Elagabalus", True, {"id": "r3", "label": "Elagabalus in gold"}, [hand, man]), "a name may stand alone")
        self.assertEqual(_spoken_word("brush-but"), "brush", "a hyphen used as a dash ends the word")
        self.assertEqual(_spoken_word("blue-green,"), "blue-green")

    def test_the_opening_frame_stays_clean(self):
        text = "Look at the small dog under the table. A woman reads a letter by the window. The room waits for her."
        result = plan_visual_layers(document(words=words(text, .05, .42), modes={"indicators": "auto", "split_screen": "off"}, headline=None,
                                             beats=[{"start_seconds": 0, "end_seconds": 30, "x": .67, "y": .75, "zoom": 1.0, "edit_instruction": "ambient_drift"}]))
        self.assertTrue(result["indicators"], result["rejected"])
        self.assertGreaterEqual(min(item["start_seconds"] for item in result["indicators"]), OPENING_CLEAR_SECONDS)

    def test_a_challenge_search_window_never_shows_the_answer(self):
        # "Look at the small dog" would ring the dog at once; during a Spot it search it must wait.
        text = "Find the small dog in this room before I do. Look at the small dog under the table. The room waits for her."
        options = dict(words=words(text, .05, .42), modes={"indicators": "auto", "split_screen": "off"}, headline=None,
                       beats=[{"start_seconds": 0, "end_seconds": 30, "x": .67, "y": .75, "zoom": 1.0, "edit_instruction": "ambient_drift"}])
        free = plan_visual_layers(document(**options))
        self.assertEqual([(item["region_id"], item["start_seconds"]) for item in free["indicators"]][:1], [("region-3", 1.0)])
        searched = plan_visual_layers(document(**options, challenge=[[0, 4.2]]))
        self.assertTrue(all(item["start_seconds"] >= 4.2 for item in searched["indicators"]), searched["indicators"])
        self.assertTrue(any("still searching" in item["reason"] for item in searched["rejected"]), searched["rejected"])
        # The answer's own cue, after the window, still gets its ring.
        self.assertEqual([item["region_id"] for item in searched["indicators"]], ["region-3"])

    def test_a_challenge_gets_a_search_timer_under_the_headline(self):
        text = "Find the small dog in this room before I do. Look at the small dog under the table. The room waits for her."
        options = dict(words=words(text, .05, .42), modes={"indicators": "auto", "split_screen": "off"},
                       beats=[{"start_seconds": 0, "end_seconds": 30, "x": .67, "y": .75, "zoom": 1.0, "edit_instruction": "ambient_drift"}])
        self.assertEqual(plan_visual_layers(document(**options))["timers"], [], "no challenge, no timer")
        timed = plan_visual_layers(document(**options, challenge=[[0, 4.2]]))
        # The opening frame stays clean, and the bar sits under the headline (bottom .26).
        self.assertEqual([(t["start_seconds"], t["end_seconds"], t["top"]) for t in timed["timers"]], [(1.0, 4.2, .26)])
        self.assertTrue(timed["timers"][0]["id"].startswith("timer-"))
        untitled = plan_visual_layers(document(**options, headline=None, challenge=[[0, 4.2]]))
        self.assertEqual(untitled["timers"][0]["top"], .15, "without a headline it sits at the safe top")
        short = plan_visual_layers(document(**options, challenge=[[0, 2.2]]))
        self.assertEqual(short["timers"], [])
        self.assertTrue(any(item["kind"] == "timer" for item in short["rejected"]))
        off = plan_visual_layers(document(**{**options, "modes": {"indicators": "off", "split_screen": "off"}}, challenge=[[0, 4.2]]))
        self.assertEqual(off["timers"], [])

    def test_timer_state_and_geometry_match_the_preview(self):
        # Same literals as tests/visual-layers.test.ts.
        timer = {"start_seconds": 1.0, "end_seconds": 3.0}
        self.assertIsNone(timer_state(timer, .99))
        self.assertIsNone(timer_state(timer, 3.0))
        early = timer_state(timer, 1.1)
        self.assertAlmostEqual(early["remaining"], .95)
        self.assertAlmostEqual(early["alpha"], .5)
        self.assertAlmostEqual(timer_state(timer, 2.0)["remaining"], .5)
        self.assertEqual(timer_state(timer, 2.0)["alpha"], 1.0)
        bar = timer_geometry(1080, 1920, .26)
        self.assertEqual(bar["thickness"], 10)
        self.assertAlmostEqual(bar["x0"], 242.6)
        self.assertAlmostEqual(bar["x1"], 837.4)
        self.assertAlmostEqual(bar["y"], 504.2)


class DrawingTests(unittest.TestCase):
    def setUp(self):
        self.image = painting()
        self.result = plan_visual_layers(document())
        self.plan = {"fps": 30, "duration": document()["duration"], "beats": document()["beats"],
                     "visual_indicators": self.result["indicators"], "visual_splits": self.result["splits"],
                     "visual_regions": REGIONS, "visual_safe_sides": .11}
        self.draw, self.prepared = camera_frame_drawer(self.image, self.plan, 1080, 1920)
        self.path, _ = build_camera_path(self.prepared)
        self.painter = VisualLayerPainter(self.image, self.prepared, 1080, 1920)

    def frame(self, time):
        frame, matrix, _ = self.draw(*map(float, self.path[int(time * 30)]))
        return frame, self.painter.apply(frame, matrix, time)

    def test_frames_outside_the_layers_are_untouched(self):
        for time in (1.0, 9.0, 20.9):
            original, painted = self.frame(time)
            self.assertTrue(np.array_equal(original, painted))

    def test_the_lantern_darkens_outside_the_ring_and_leaves_the_subject_lit(self):
        from art_engine.visual_layers import DIM_FEATHER, DIM_STRENGTH, _rect_in_frame, dim_amount
        # The same literals as tests/visual-layers.test.ts (DIM_STYLE, dimAmount).
        self.assertEqual((DIM_STRENGTH, DIM_FEATHER), (.55, .6))
        for distance, expected in ((.5, 0), (1, 0), (1.15, .15625), (1.3, .5), (1.6, 1), (3, 1)):
            self.assertAlmostEqual(float(dim_amount(distance)), expected)
        ring = self.result["indicators"][0]
        time = ring["start_seconds"] + 1.0
        lantern = VisualLayerPainter(self.image, {**self.prepared, "visual_dim": .55}, 1080, 1920)
        frame, matrix, _ = self.draw(*map(float, self.path[int(time * 30)]))
        plain, lit = self.painter.apply(frame, matrix, time), lantern.apply(frame, matrix, time)
        x, y, w, h = _rect_in_frame(REGIONS[4], matrix, 2400, 1800)
        inner = (slice(int(y + h * .4), int(y + h * .6)), slice(int(x + w * .4), int(x + w * .6)))
        self.assertTrue(np.array_equal(lit[inner], plain[inner]), "the subject stays as bright as without the lantern")
        geometry = ring_geometry((x, y, w, h), 1080)
        far = (int(min(1919, geometry["cy"] + geometry["ry"] * 2.2)), int(min(1079, geometry["cx"] + geometry["rx"] * 2.2)))
        if geometry["cy"] + geometry["ry"] * 2.2 > 1919:
            far = (int(max(0, geometry["cy"] - geometry["ry"] * 2.2)), far[1])
        envelope = indicator_envelope(ring, time)
        expected = np.rint(plain[far].astype(np.float32) * (1 - .55 * envelope["alpha"]))
        self.assertTrue(np.all(np.abs(lit[far].astype(int) - expected) <= 1), (lit[far], expected))
        self.assertFalse(VisualLayerPainter(self.image, {**self.prepared, "visual_indicators": [], "visual_splits": [], "visual_dim": .55}, 1080, 1920),
                         "the lantern alone draws nothing")

    def test_the_ring_is_drawn_in_the_accent_colour_around_the_subject(self):
        ring = self.result["indicators"][0]
        time = ring["start_seconds"] + 1.0
        original, painted = self.frame(time)
        changed = np.any(painted != original, axis=2)
        self.assertTrue(changed.any())
        accent = np.all(np.abs(painted.astype(int) - np.array(ACCENT_BGR)) <= 40, axis=2)
        self.assertGreater(int((accent & changed).sum()), 100)
        frame_index = int(time * 30)
        matrix = self.draw(*map(float, self.path[frame_index]))[1]
        from art_engine.visual_layers import _rect_in_frame
        x, y, w, h = _rect_in_frame(REGIONS[4], matrix, 2400, 1800)
        inner = changed[int(y + h * .3):int(y + h * .7), int(x + w * .3):int(x + w * .7)]
        self.assertFalse(inner.any(), "the subject itself is never covered")

    def test_the_search_timer_drains_in_the_accent_colour(self):
        timer = {"id": "timer-0123456789ab", "start_seconds": 1.0, "end_seconds": 3.0, "top": .26}
        painter = VisualLayerPainter(self.image, {**self.prepared, "visual_indicators": [], "visual_splits": [], "visual_timers": [timer]}, 1080, 1920)
        self.assertTrue(painter)
        def accent_columns(time):
            frame, matrix, _ = self.draw(*map(float, self.path[int(time * 30)]))
            painted = painter.apply(frame, matrix, time)
            band = painted[500:509]
            accent = np.all(np.abs(band.astype(int) - np.array(ACCENT_BGR)) <= 30, axis=2).any(axis=0)
            return np.flatnonzero(accent)
        full, half = accent_columns(1.25), accent_columns(2.0)
        # 87.5% of the time left: the bar ends at 242.6 + 594.8 * .875 plus its round cap.
        self.assertLess(abs(int(full.min()) - 238), 8)
        self.assertLess(abs(int(full.max()) - 768), 8)
        self.assertLess(abs(int(half.max()) - 540), 12, "half the time left, half the bar")
        self.assertEqual(accent_columns(3.5).size, 0)

    def test_split_halves_show_their_regions_and_slide_in(self):
        split = self.result["splits"][0]
        middle = (split["start_seconds"] + split["end_seconds"]) / 2
        _, painted = self.frame(middle)
        panel_draw = camera_frame_drawer(self.image, {"beats": []}, 1080, 960)[0]
        state = split_state(split, middle)
        top, _, _ = panel_draw(split["top"]["x"], split["top"]["y"], split["top"]["zoom"] * state["push"])
        bottom, _, _ = panel_draw(split["bottom"]["x"], split["bottom"]["y"], split["bottom"]["zoom"] * state["push"])
        self.assertTrue(np.array_equal(painted[20:900], top[20:900]))
        self.assertTrue(np.array_equal(painted[1000:1900], bottom[40:940]))
        original, entering = self.frame(split["start_seconds"] + .1)
        self.assertTrue(np.array_equal(entering[:, -40:], original[:, -40:]) or np.array_equal(entering[1000:, :40], original[1000:, :40]),
                        "while sliding in, part of the camera frame is still visible")

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is required")
    def test_render_reports_the_layers(self):
        with tempfile.TemporaryDirectory() as folder:
            image_path, plan_path, output = Path(folder) / "p.png", Path(folder) / "plan.json", Path(folder) / "out.mp4"
            cv2.imwrite(str(image_path), self.image)
            plan = {**self.plan, "width": 270, "height": 480, "fps": 24, "outro": {"mode": "none"}}
            plan_path.write_text(json.dumps(plan), encoding="utf-8")
            report = render_camera(str(image_path), str(plan_path), str(output))
            self.assertEqual(report["visual_layers"]["indicators"], 1)
            self.assertEqual(report["visual_layers"]["splits"], 1)
            self.assertGreater(report["visual_layers"]["frames"], 24)
            self.assertGreaterEqual(report["visual_layers"]["render_seconds"], 0)


if __name__ == "__main__":
    unittest.main()
