import copy
import unittest

from art_engine.camera_framing import resolution_zoom_limit, visible_fraction
from art_engine.editorial_planner import _named_region, _tokens, plan_edit


# Geometry taken from a real vertical export of a 1571x1523 painting: the
# full view shows 55% of the width and the useful zoom stops at 1.745.
REGIONS = [
    {"id": "region-overview", "label": "Full composition", "kind": "composition", "x": 0, "y": 0, "width": 1, "height": 1,
     "anchor_x": .5, "anchor_y": .5, "confidence": 1, "quality_score": 1, "keywords": ["painting", "composition"]},
    {"id": "man", "label": "Man in dark coat and brown cloak", "kind": "object", "x": .155, "y": .238, "width": .177, "height": .54,
     "anchor_x": .253, "anchor_y": .472, "confidence": .66, "quality_score": .85, "keywords": ["man", "dark coat", "brown cloak"]},
    {"id": "pair", "label": "Entering man and woman turning toward him", "kind": "relation", "x": .155, "y": .238, "width": .644,
     "height": .54, "anchor_x": .57, "anchor_y": .367, "action_point_x": .57, "action_point_y": .367, "confidence": .66,
     "quality_score": .85, "keywords": ["man entering", "woman turning", "doorway"]},
    {"id": "child-table", "label": "Child in pale blouse at table", "kind": "face", "x": .82, "y": .439, "width": .127, "height": .123,
     "anchor_x": .884, "anchor_y": .492, "confidence": .75, "quality_score": .89, "keywords": ["child", "pale blouse", "leaning over table"]},
    {"id": "picture", "label": "Small askew picture on right wall", "kind": "environment", "x": .911, "y": .236, "width": .043,
     "height": .069, "anchor_x": .934, "anchor_y": .272, "confidence": .74, "quality_score": .88, "keywords": ["small picture", "askew frame"]},
    {"id": "hand", "label": "Man's hand holding a cap", "kind": "object", "x": .225, "y": .406, "width": .053, "height": .079,
     "anchor_x": .253, "anchor_y": .444, "confidence": .62, "quality_score": .83, "keywords": ["hand", "cap"]},
]


def words_for(script: str, step: float = .4):
    """One aligned word every 0.4 s, so a shot's words follow from its times."""
    words, time = [], 0.0
    for word in script.split():
        words.append({"word": word, "start": round(time, 3), "end": round(time + .3, 3)})
        time += step
    return words, round(time, 3)


def word_start(words, index):
    return words[index]["start"]


def plan(shots, script, fmt="vertical"):
    words, duration = words_for(script)
    return plan_edit({"duration": duration, "format": fmt, "camera_pacing": "detailed",
                      "image_dimensions": {"width": 1571, "height": 1523}, "regions": copy.deepcopy(REGIONS),
                      "words": words, "cues": [], "director_plan": {"shots": shots}}), words


SCRIPT = ("The man at the doorway has returned from exile. "            # words 0-8
          "Beside the armchair a woman turns to face him and "          # words 9-18
          "children sit at a table across the room.")                   # words 19-26


class SpokenSubjectTests(unittest.TestCase):
    def test_tokens_singularize_and_ignore_descriptive_words(self):
        self.assertEqual(_tokens("children sit at the tables"), {"child", "sit", "table"})
        self.assertEqual(_tokens("These small turns gather the family's attention"), {"turn", "gather", "family", "attention"})
        self.assertEqual(_tokens("men and women; two knives"), {"man", "woman", "knife"})
        # Stop words are dropped as written, so "does" never passes as "doe" (mirrors meaningfulTokens).
        self.assertEqual(_tokens("offering his own head, as its owner does"), {"offering", "head", "owner"})

    def test_a_subject_is_named_by_two_words_or_a_unique_label_word(self):
        self.assertEqual(_named_region("children sit at a table across the room", REGIONS, "pair")["id"], "child-table")
        self.assertEqual(_named_region("one hand holds a cap near his waist", REGIONS, "pair")["id"], "hand")
        # "small" is descriptive and "man" belongs to two regions: neither names a subject alone.
        self.assertIsNone(_named_region("these small turns gather the family", REGIONS, "region-overview"))
        self.assertIsNone(_named_region("the man is home", REGIONS, "region-overview"))
        self.assertIsNone(_named_region("children at the table", REGIONS, "child-table"), "the current region is never a new target")
        self.assertIsNone(_named_region("", REGIONS, "pair"))

    def test_one_word_names_a_region_only_as_written_in_its_label(self):
        # Found with The Fairy Feller's Master-Stroke (3 December 2026); mirrored in tests/region-matching.test.ts.
        fairies = [
            {"id": "region-overview", "label": "Full composition", "confidence": 1, "quality_score": 1},
            {"id": "horn", "label": "Upper-left horn and gathered figures", "keywords": ["brass-colored horn", "small figures", "upper left"],
             "kind": "object", "confidence": .7, "quality_score": .8},
            {"id": "seeds", "label": "Oversized seed heads at upper left", "keywords": ["round seed heads", "stalks", "blue background"],
             "kind": "environment", "confidence": .7, "quality_score": .8},
            {"id": "nut", "label": "Nut beside the axe", "keywords": ["round nut", "axe target"], "kind": "object", "confidence": .7, "quality_score": .8},
            {"id": "nuts", "label": "Scattered nuts at the woodcutter's feet", "keywords": ["nuts", "ground"], "kind": "object",
             "confidence": .7, "quality_score": .8},
        ]
        self.assertIsNone(_named_region("Its head steward asked him for a fairy painting.", fairies, "horn"), "head steward is not the seed heads")
        self.assertEqual(_named_region("the seed heads hang over them", fairies, "horn")["id"], "seeds", "two subject words still name it")
        self.assertEqual(_named_region("he will split the nut", fairies, "horn")["id"], "nut", "the singular names the single nut")

    def test_named_subject_off_screen_becomes_a_journey_to_it(self):
        words, _ = words_for(SCRIPT)
        shots = [
            {"start_seconds": 0, "region_id": "man", "shot_size": "medium", "motion": "hook_reveal", "transition": "continuous"},
            {"start_seconds": word_start(words, 9), "region_id": "pair", "from_region_id": "man", "shot_size": "wide",
             "motion": "continuous_reframe", "transition": "continuous"},
            {"start_seconds": word_start(words, 19), "region_id": "pair", "shot_size": "wide", "motion": "slow_pullback",
             "transition": "continuous", "reason": "Widen across the room toward the children."},
        ]
        result, _ = plan(shots, SCRIPT)
        beats, report = result["beats"], result["report"]
        self.assertEqual([beat["region_id"] for beat in beats[:2]], ["man", "pair"], "the hook and a visible subject are untouched")
        third = beats[2]
        self.assertEqual(third["region_id"], "child-table")
        self.assertEqual(third["from_region_id"], "pair")
        self.assertEqual(third["edit_instruction"], "continuous_reframe")
        self.assertEqual(third["subject_source"], "spoken words")
        self.assertAlmostEqual(third["path_from_x"], beats[1]["x"])
        self.assertGreaterEqual(visible_fraction(REGIONS[3], third, 1571 / 1523, 9 / 16), .5)
        self.assertEqual(report["spoken_subject_repairs"], 1)
        self.assertTrue(any("Child in pale blouse" in repair for repair in report["automatic_repairs"]))
        self.assertAlmostEqual(report["zoom_limit"], 1.745, places=3)
        self.assertEqual(third["zoom"], 1.745, "a small subject takes the resolution limit, never a bigger upscale")

    def test_a_small_detail_opens_out_to_the_subject_the_words_name(self):
        # Found with Caravaggio's David with the Head of Goliath (5 December 2026); mirrored in tests/narrative-camera.test.ts.
        regions = [
            {"id": "region-overview", "label": "Full composition", "kind": "composition", "x": 0, "y": 0, "width": 1, "height": 1,
             "anchor_x": .5, "anchor_y": .5, "confidence": 1, "quality_score": 1},
            {"id": "hand", "label": "Young man's extended right hand gripping hair", "kind": "object", "x": .744, "y": .432, "width": .126,
             "height": .093, "anchor_x": .801, "anchor_y": .472, "confidence": .686, "quality_score": .859, "keywords": ["right hand", "grip", "hair"]},
            {"id": "holding", "label": "Young man holds the severed head by its hair", "kind": "action", "x": .744, "y": .432, "width": .256,
             "height": .568, "anchor_x": .805, "anchor_y": .486, "confidence": .616, "quality_score": .827,
             "keywords": ["gripping hair", "severed head", "hand", "contact"]},
            {"id": "face", "label": "Severed man's face", "kind": "face", "x": .721, "y": .655, "width": .244, "height": .224,
             "anchor_x": .839, "anchor_y": .748, "confidence": .649, "quality_score": .842, "keywords": ["face", "open mouth", "moustache", "eyes"]},
        ]
        script = "The severed head in this painting is the painter's own face. A man sentenced to beheading, offering his own head."
        words, duration = words_for(script)
        shots = [{"start_seconds": 0, "region_id": "face", "shot_size": "close", "motion": "hook_reveal", "transition": "continuous"},
                 {"start_seconds": word_start(words, 11), "region_id": "hand", "shot_size": "close", "motion": "slow_push", "transition": "hard_cut"}]
        result = plan_edit({"duration": duration, "format": "vertical", "camera_pacing": "detailed", "image_dimensions": {"width": 5922, "height": 7329},
                            "regions": regions, "words": words, "cues": [], "director_plan": {"shots": shots}})
        opening = [beat for beat in result["beats"] if beat.get("subject_source") == "spoken words"]
        self.assertEqual(len(opening), 1, "the hand alone does not show the head it holds")
        self.assertEqual(opening[0]["from_region_id"], "hand")
        self.assertEqual(opening[0]["region_id"], "holding")
        self.assertGreaterEqual(visible_fraction(regions[3], opening[0], 5922 / 7329, 9 / 16), .5, "Goliath's face is in the frame")

    def test_a_principal_part_of_the_named_subject_keeps_its_closer_view(self):
        # The man covers 27% of "man and woman turning toward him": attention on him stays on him.
        regions = copy.deepcopy(REGIONS)
        regions[2]["keywords"] = ["man entering", "woman turning", "mutual attention"]
        script = "Nobody in this room expected the man in the doorway. These small turns gather the family's attention on the man who has just entered."
        words, duration = words_for(script)
        shots = [{"start_seconds": 0, "region_id": "man", "shot_size": "medium", "motion": "hook_reveal", "transition": "continuous"},
                 {"start_seconds": word_start(words, 10), "region_id": "man", "shot_size": "medium", "motion": "slow_push", "transition": "continuous"}]
        result = plan_edit({"duration": duration, "format": "vertical", "camera_pacing": "detailed", "image_dimensions": {"width": 1571, "height": 1523},
                            "regions": regions, "words": words, "cues": [], "director_plan": {"shots": shots}})
        self.assertTrue(all(beat.get("subject_source") != "spoken words" for beat in result["beats"]))
        self.assertEqual(result["report"]["spoken_subject_repairs"], 0)

    def test_a_subject_already_visible_in_the_frame_is_left_alone(self):
        words, _ = words_for(SCRIPT)
        shots = [
            {"start_seconds": 0, "region_id": "man", "shot_size": "medium", "motion": "hook_reveal", "transition": "continuous"},
            {"start_seconds": word_start(words, 9), "region_id": "pair", "shot_size": "wide", "motion": "continuous_reframe", "transition": "continuous"},
            {"start_seconds": word_start(words, 19), "region_id": "pair", "shot_size": "wide", "motion": "slow_pullback", "transition": "continuous"},
        ]
        # Horizontal output shows the whole width, so the children are in the wide shot.
        result, _ = plan(shots, SCRIPT, fmt="horizontal")
        self.assertEqual(result["beats"][2]["region_id"], "pair")
        self.assertEqual(result["report"]["spoken_subject_repairs"], 0)

    def test_a_hard_cut_between_identical_framings_continues_instead(self):
        words, _ = words_for(SCRIPT)
        shots = [
            {"start_seconds": 0, "region_id": "man", "shot_size": "medium", "motion": "hook_reveal", "transition": "continuous"},
            {"start_seconds": word_start(words, 9), "region_id": "pair", "shot_size": "wide", "motion": "continuous_reframe", "transition": "continuous"},
            {"start_seconds": word_start(words, 19), "region_id": "region-overview", "shot_size": "wide", "motion": "slow_pullback", "transition": "hard_cut"},
        ]
        result, _ = plan(shots, "The man at the doorway has returned from exile. Beside the armchair a woman turns to face him and "
                                "these turns gather the whole family around him.")
        third = result["beats"][2]
        self.assertEqual(third["transition"], "continuous")
        self.assertEqual(result["report"]["cuts"], 0)
        self.assertTrue(any("jump" in repair or "nearly identical" in repair for repair in result["report"]["automatic_repairs"]))
        # The near-duplicate is still reported, so a revision can pick another detail.
        self.assertTrue(any("Almost identical" in warning for warning in result["report"]["warnings"]))

    def test_a_split_pullback_that_the_renderer_joins_is_not_a_duplicate(self):
        script = ("The man at the doorway has returned from exile. "
                  "The painting depicts the return of an exile and the quiet reaction of his whole family in the room.")
        words, _ = words_for(script)
        shots = [
            {"start_seconds": 0, "region_id": "man", "shot_size": "medium", "motion": "hook_reveal", "transition": "continuous"},
            {"start_seconds": word_start(words, 9), "region_id": "region-overview", "shot_size": "wide", "motion": "slow_pullback", "transition": "continuous"},
        ]
        result, _ = plan(shots, script)
        overview = [beat for beat in result["beats"] if beat["region_id"] == "region-overview"]
        self.assertGreaterEqual(len(overview), 2, "the long passage is split for pacing")
        self.assertEqual(result["report"]["duplicate_pairs"], [])
        self.assertFalse(any("Almost identical" in warning for warning in result["report"]["warnings"]))

    def test_push_pull_on_one_subject_is_reported(self):
        # The man lies inside "man and woman turning toward him": in, out, in, out.
        script = " ".join(["word"] * 36)
        words, _ = words_for(script)
        shots = [{"start_seconds": word_start(words, index * 9), "region_id": ["man", "pair"][index % 2],
                  "shot_size": ["medium", "wide"][index % 2], "motion": ["slow_push", "slow_pullback"][index % 2],
                  "transition": "continuous"} for index in range(4)]
        report = plan(shots, script)[0]["report"]
        self.assertEqual(report["alternations"], 1)
        self.assertEqual(report["alternation_starts"], [1])
        self.assertTrue(any("push in and pull out between the same two framings of one subject" in warning for warning in report["warnings"]))
        self.assertLess(report["quality_score"], 100)

    def test_shot_reverse_shot_between_two_separate_named_subjects_is_not_a_push_pull(self):
        # The narration names the children and the hand in turn; following it is editing, not bouncing.
        script = ("children sit at a table . one hand holds a cap . the child at the table leans over . "
                  "the hand with the cap waits")
        words, _ = words_for(script)
        starts = [0, 6, 11, 18]
        shots = [{"start_seconds": word_start(words, start), "region_id": ["child-table", "hand"][index % 2],
                  "shot_size": "close", "motion": "guided_pan" if index else "hook_reveal", "transition": "continuous"}
                 for index, start in enumerate(starts)]
        report = plan(shots, script)[0]["report"]
        self.assertEqual(report["alternations"], 0, report["warnings"])
        self.assertFalse(any("push in and pull out" in warning for warning in report["warnings"]))

    def test_a_pacing_piece_before_a_cut_to_a_tighter_view_opens_up_so_the_reveal_survives(self):
        script = " ".join(["word"] * 30)
        words, _ = words_for(script)
        shots = [
            {"start_seconds": 0, "region_id": "pair", "shot_size": "wide", "motion": "hook_reveal", "transition": "continuous"},
            {"start_seconds": word_start(words, 8), "region_id": "man", "shot_size": "medium", "motion": "action_track", "transition": "continuous"},
            {"start_seconds": word_start(words, 24), "region_id": "man", "shot_size": "close", "motion": "micro_push", "transition": "hard_cut",
             "reason": "Reveal the cap in his hand."},
        ]
        result, _ = plan(shots, script)
        beats, report = result["beats"], result["report"]
        reveal = next(beat for beat in beats if beat["transition"] == "hard_cut")
        before = beats[beats.index(reveal) - 1]
        self.assertEqual((before["shot_size"], before["edit_instruction"]), ("wide", "slow_pullback"), "the pacing piece opens up instead of pre-empting the reveal")
        self.assertGreater(reveal["zoom"], before["zoom"])
        self.assertEqual(report["cuts"], 1)
        self.assertFalse(any("nearly identical" in repair for repair in report["automatic_repairs"]))

    def test_resolution_limit_and_visibility_geometry(self):
        self.assertAlmostEqual(resolution_zoom_limit(1571, 1523, 9 / 16), 1.745, places=3)
        self.assertAlmostEqual(resolution_zoom_limit(4000, 3000, 9 / 16), 3.4375)
        self.assertAlmostEqual(resolution_zoom_limit(9000, 9000, 9 / 16), 4.2, msg="the ceiling is 4.2")
        self.assertAlmostEqual(resolution_zoom_limit(600, 900, 16 / 9), 1.25, msg="the floor is 1.25")
        aspect = 1571 / 1523
        wide_pair = {"x": .477, "y": .367, "zoom": 1}
        self.assertEqual(visible_fraction(REGIONS[3], wide_pair, aspect, 9 / 16), 0)
        self.assertEqual(visible_fraction(REGIONS[3], wide_pair, aspect, 16 / 9), 1)
        self.assertEqual(visible_fraction({"anchor_x": .9, "anchor_y": .5}, wide_pair, aspect, 9 / 16), 0)
        self.assertEqual(visible_fraction({"anchor_x": .5, "anchor_y": .5}, wide_pair, aspect, 9 / 16), 1)


if __name__ == "__main__":
    unittest.main()
