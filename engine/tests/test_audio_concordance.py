import struct
import tempfile
from pathlib import Path
import unittest
import wave
from art_engine.audio_concordance import analyse_concordance, normalise_word, pcm_tail, spoken_tokens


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

    def test_a_year_in_words_is_the_year_whisper_writes_in_digits(self):
        self.assertEqual(spoken_tokens('In eighteen fifty-one, it sailed'.split()),
                         [('in', 0, 1), ('1851', 1, 3), ('it', 3, 4), ('sailed', 4, 5)])
        for text, year in (('nineteen hundred', '1900'), ('eighteen oh five', '1805'), ('eighteen hundred and five', '1805'),
                           ('two thousand and ten', '2010'), ('twenty twenty-one', '2021'), ('Fifteen-seventeen.', '1517')):
            self.assertEqual(spoken_tokens(text.split()), [(year, 0, len(text.split()))], text)
        for text in ('twenty years', 'nineteen five', 'in nineteen, forty men', 'fifty-one'):
            self.assertTrue(all(first + 1 == end for _, first, end in spoken_tokens(text.split())), text)
        recognised = [{'word': ' In', 'start': 0, 'end': .2}, {'word': ' 1851,', 'start': .3, 'end': 1.1}]
        result = analyse_concordance('In eighteen fifty-one,', recognised, [], 1.5)
        self.assertEqual(result['matched_word_ratio'], 1)
        self.assertFalse(result['requires_review'])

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
