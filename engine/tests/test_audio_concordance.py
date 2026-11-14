import struct
import tempfile
from pathlib import Path
import unittest
import wave
from art_engine.audio_concordance import analyse_concordance, normalise_word, pcm_tail


class ConcordanceTests(unittest.TestCase):
    def test_complete_master_reports_real_tail_without_claiming_perceptual_approval(self):
        recognised = [{'word': 'Look', 'start': .1, 'end': .3}, {'word': 'closely.', 'start': .3, 'end': .8}]
        result = analyse_concordance('Look closely.', recognised, recognised, 1.2)
        self.assertEqual(result['matched_word_ratio'], 1)
        self.assertAlmostEqual(result['trailing_silence_seconds'], .4)
        self.assertFalse(result['requires_review'])
        self.assertIn('not automatic certification', result['note'])

    def test_missing_detail_and_repeated_speech_are_audition_signals(self):
        recognised = [{'word': 'Look', 'start': .1, 'end': .3}, {'word': 'at', 'start': .3, 'end': .4},
                      {'word': 'the', 'start': .4, 'end': .5}, {'word': 'the', 'start': .5, 'end': .6}]
        aligned = [{'start': .1, 'end': .3}] * 4
        result = analyse_concordance('Look at the brush.', recognised, aligned, 1.0)
        self.assertTrue(result['requires_review'])
        self.assertEqual(result['unrecognised_script_words'][0]['word'], 'brush.')
        self.assertTrue(all(row['requires_audition'] for row in result['unexpected_speech']))
        self.assertIn('ASR', result['issues'][0])

    def test_foreign_names_normalise_accents_without_creating_a_phonetic_answer(self):
        self.assertEqual(normalise_word('Dürer'), normalise_word('Durer'))
        self.assertEqual(normalise_word('trompe-l’œuvre'), normalise_word("trompe-l'oeuvre"))
        result = analyse_concordance('Adélaïde', [{'word': 'Adelaide', 'start': 0, 'end': .5}], [], 1)
        self.assertEqual(result['matched_word_ratio'], 1)

    def test_boundary_energy_is_checked_on_actual_pcm_without_hiding_intentional_silence(self):
        with tempfile.TemporaryDirectory() as directory:
            def audio(name, tail):
                file = Path(directory) / name
                with wave.open(str(file), 'wb') as output:
                    output.setnchannels(1); output.setsampwidth(2); output.setframerate(16000)
                    output.writeframes(struct.pack('<h', 10000) * 1600 + struct.pack('<h', tail) * 320)
                return str(file)
            self.assertTrue(pcm_tail(audio('cut.wav', 10000))['possible_cut'])
            self.assertFalse(pcm_tail(audio('quiet.wav', 0))['possible_cut'])
            self.assertFalse(pcm_tail(str(Path(directory) / 'missing.wav'))['checked'])

    def test_invalid_master_duration_does_not_produce_a_false_alignment(self):
        for duration in (0, -1, float('nan'), float('inf')):
            with self.assertRaises(ValueError): analyse_concordance('Text', [], [], duration)


if __name__ == '__main__': unittest.main()
