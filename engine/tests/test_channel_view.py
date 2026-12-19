import unittest

import numpy as np

from art_engine.channel_view import ChannelView, channel_strength, channel_windows

BEAT = {"start_seconds": 2, "end_seconds": 5, "channel_view": "red"}


class ChannelViewTests(unittest.TestCase):
    def test_only_long_facing_beats_get_a_window_and_touching_beats_share_one(self):
        self.assertEqual(channel_windows([{"start_seconds": 0, "end_seconds": 9}, {**BEAT, "channel_view": "blue"}]), [])
        self.assertEqual(channel_windows([{**BEAT, "end_seconds": 3}]), [])
        self.assertEqual(channel_windows([{**BEAT, "framing": "whole"}]), [])
        self.assertEqual(channel_windows([{**BEAT, "anamorphic": {"angle_deg": 0, "factor": .5}}]), [])
        joined = channel_windows([BEAT, {**BEAT, "start_seconds": 5, "end_seconds": 6}])
        self.assertEqual([(w["start"], w["end"]) for w in joined], [(2.0, 6.0)])

    def test_the_view_fades_in_holds_and_fades_out(self):
        window = channel_windows([BEAT])[0]
        for now, expected in ((1.9, 0), (2, 0), (2.25, .5), (3.5, 1), (4.85, .5), (5, 0)):
            self.assertAlmostEqual(channel_strength(window, now), expected, places=6)

    def test_a_dark_mark_on_red_stands_out_and_other_frames_are_untouched(self):
        frame = np.full((640, 360, 3), (40, 50, 190), dtype=np.uint8)  # red paint, BGR
        frame[400:404, 100:200] = (45, 50, 130)  # pencil: same blue and green, less red
        view = ChannelView([BEAT], 360, 640)
        self.assertIs(view.apply(frame, 1.0), frame)
        shown = view.apply(frame, 3.5)
        self.assertTrue(np.all(shown[500, 50] == shown[500, 50, 0]), "the channel is shown as grey")
        before = int(frame[500, 150].mean()) - int(frame[402, 150].mean())
        self.assertGreater(int(shown[500, 150, 0]) - int(shown[402, 150, 0]), 3 * before)
        self.assertFalse(np.array_equal(shown[83:100, 120:240], np.full((17, 120, 3), shown[500, 50, 0])), "the note is drawn")
        self.assertEqual(view.frames, 1)
        self.assertFalse(ChannelView([{"start_seconds": 0, "end_seconds": 5}], 360, 640))


if __name__ == "__main__":
    unittest.main()
