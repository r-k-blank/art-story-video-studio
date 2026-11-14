import hashlib
import unittest
from types import SimpleNamespace
from dataclasses import dataclass
from unittest.mock import MagicMock, patch
from art_engine.pronunciation import validate_text_map, display_word_times
from art_engine.audio_alignment import align_audio


def mapping(display='🎨 Adélaïde holds a brush.', replacement='Ah day la eed'):
    first = display.index('Adélaïde')
    spoken = display[:first] + replacement + display[first + len('Adélaïde'):]
    d, s = first + len('Adélaïde'), first + len(replacement)
    return {'version': 1, 'display_text': display, 'spoken_text': spoken, 'offset_unit': 'unicode-code-points',
        'display_sha256': hashlib.sha256(display.encode()).hexdigest(), 'spoken_sha256': hashlib.sha256(spoken.encode()).hexdigest(),
        'signature': 'a' * 64, 'spans': [
            {'display_start': 0, 'display_end': first, 'spoken_start': 0, 'spoken_end': first, 'entry_id': None},
            {'display_start': first, 'display_end': d, 'spoken_start': first, 'spoken_end': s, 'entry_id': '664d5833-ce69-44d0-bbab-35e0771f2987'},
            {'display_start': d, 'display_end': len(display), 'spoken_start': s, 'spoken_end': len(spoken), 'entry_id': None}]}


@dataclass
class Word:
    word: str
    start: float
    end: float
    probability: float = .95


class PronunciationTests(unittest.TestCase):
    def test_unicode_map_preserves_display_name_and_expands_spoken_word_times(self):
        value = mapping()
        spoken_words = [{'word': word, 'start': i * .3, 'end': i * .3 + .25, 'confidence': .95, 'matched': True}
                        for i, word in enumerate(value['spoken_text'].split())]
        result = display_word_times(value['display_text'], value, spoken_words)
        self.assertEqual([w['word'] for w in result], value['display_text'].split())
        self.assertEqual(result[1]['word'], 'Adélaïde')
        self.assertEqual(result[1]['start'], .3)
        self.assertEqual(result[1]['end'], 1.45)
        self.assertTrue(all(w['matched'] for w in result))
        self.assertTrue(all(a['end'] <= b['start'] for a, b in zip(result, result[1:])))

    def test_map_rejects_changed_scripts_hashes_gaps_and_rewritten_identity_spans(self):
        import copy
        original = mapping()
        self.assertEqual(validate_text_map(original['display_text'], original), original['spoken_text'])
        for alter in [lambda v: v.update(display_sha256='b' * 64), lambda v: v.update(offset_unit='utf16'),
                      lambda v: v['spans'][1].update(display_start=3), lambda v: v['spans'].pop(),
                      lambda v: v['spans'][1].update(entry_id=None)]:
            value = copy.deepcopy(original); alter(value)
            with self.assertRaises(ValueError): validate_text_map(original['display_text'], value)

    def test_final_srt_uses_display_form_and_asr_checks_the_effective_spoken_form(self):
        value = mapping('🎨 Adélaïde holds a brush.')
        recognised = [Word(word, i * .3, i * .3 + .25) for i, word in enumerate(value['spoken_text'].split())]
        model = MagicMock()
        model.transcribe.return_value = (iter([SimpleNamespace(words=recognised)]), SimpleNamespace(language='en', language_probability=1, duration=3))
        with patch.dict('sys.modules', {'faster_whisper': SimpleNamespace(WhisperModel=lambda *a, **k: model),
                                      'ctranslate2': SimpleNamespace(get_cuda_device_count=lambda: 0)}):
            result = align_audio('unused.wav', value['display_text'], device='cpu', text_map=value)
        self.assertIn('Adélaïde', result['srt'])
        self.assertNotIn('Ah day la eed', result['srt'])
        self.assertEqual(result['matched_word_ratio'], 1)
        self.assertEqual(result['pronunciation_signature'], value['signature'])
        self.assertNotIn('initial_prompt', model.transcribe.call_args.kwargs)

    def test_different_display_token_count_has_ordered_complete_caption_words(self):
        value = mapping('🎨 Adélaïde holds a brush.', 'One')
        words = [{'word': word, 'start': i * .4, 'end': i * .4 + .3, 'confidence': .7, 'matched': i != 1}
                 for i, word in enumerate(value['spoken_text'].split())]
        result = display_word_times(value['display_text'], value, words)
        self.assertEqual(result[1]['word'], 'Adélaïde'); self.assertFalse(result[1]['matched'])
        self.assertEqual(result[-1]['word'], 'brush.')
        self.assertTrue(all(a['end'] <= b['start'] for a, b in zip(result, result[1:])))

if __name__ == '__main__': unittest.main()
