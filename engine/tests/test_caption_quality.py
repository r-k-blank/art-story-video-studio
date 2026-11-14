import unittest

from art_engine.audio_alignment import _make_cues


def timed_words(text, spacing=0.3, offset=0.0):
    return [
        {"word": word, "start": round(offset + index * spacing, 3), "end": round(offset + (index + 1) * spacing, 3), "confidence": 0.9}
        for index, word in enumerate(text.split())
    ]


class CompactCaptionTests(unittest.TestCase):
    def test_short_tail_does_not_bypass_word_and_character_limits(self):
        words = timed_words("The mysterious woman carries a glowing golden wand above the ground")
        cues = _make_cues(words, max_words=3, max_chars=25)
        self.assertEqual(" ".join(cue["text"] for cue in cues), " ".join(word["word"] for word in words))
        self.assertTrue(all(len(cue["text"].split()) <= 3 for cue in cues))
        self.assertTrue(all(len(cue["text"]) <= 25 for cue in cues))

    def test_limits_duration_before_adding_the_next_word(self):
        words = timed_words("Three distant birds surround the figure", spacing=1.1)
        cues = _make_cues(words, max_duration=2.4)
        self.assertTrue(all(cue["end"] - cue["start"] <= 2.4 for cue in cues))

    def test_real_breath_remains_a_caption_gap(self):
        words = timed_words("Look closer") + timed_words("A hidden detail", offset=2.0)
        cues = _make_cues(words)
        self.assertEqual(cues[0]["text"], "Look closer")
        self.assertEqual(cues[0]["end"], 0.6)
        self.assertEqual(cues[1]["start"], 2.0)

    def test_quoted_sentence_end_does_not_merge_into_next_sentence(self):
        cues = _make_cues(timed_words('She calls it “magic.” Now look below.'))
        sentence_end = next(index for index, cue in enumerate(cues) if "magic." in cue["text"])
        self.assertTrue(cues[sentence_end]["text"].endswith('magic.”'))
        self.assertNotIn("Now", cues[sentence_end]["text"])

    def test_partition_avoids_an_unnecessary_single_word_flash(self):
        cues = _make_cues(timed_words("John William Waterhouse paints hidden symbolism"), max_words=4)
        self.assertEqual([len(cue["text"].split()) for cue in cues], [3, 3])

    def test_cue_times_remain_actual_first_and_last_word_times(self):
        words = timed_words("One small gesture tells the whole story.", spacing=0.37, offset=0.12)
        snapshot = [dict(word) for word in words]
        cues = _make_cues(words)
        cursor = 0
        for cue in cues:
            count = len(cue["text"].split())
            self.assertEqual(cue["start"], words[cursor]["start"])
            self.assertEqual(cue["end"], words[cursor + count - 1]["end"])
            cursor += count
        self.assertEqual(words, snapshot)

    def test_indivisible_name_is_preserved_even_over_character_budget(self):
        name = "Supercalifragilisticexpialidocious"
        self.assertEqual(_make_cues(timed_words(name), max_chars=10)[0]["text"], name)


if __name__ == "__main__":
    unittest.main()
