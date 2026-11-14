"""Review signals for an aligned master; ASR is not a verdict on pronunciation."""
from __future__ import annotations
import array
import difflib
import math
import re
import sys
import unicodedata
import wave
from typing import Any


def normalise_word(value: str) -> str:
    folded = unicodedata.normalize('NFKD', value.casefold()).replace('œ', 'oe').replace('æ', 'ae')
    return ''.join(character for character in folded if character.isalnum())


def pcm_tail(audio_path: str) -> dict[str, Any]:
    try:
        with wave.open(audio_path, 'rb') as audio:
            if audio.getsampwidth() != 2 or audio.getcomptype() != 'NONE':
                return {'checked': False, 'reason': 'pcm16_wav_required', 'possible_cut': None}
            frames = min(audio.getnframes(), max(1, round(audio.getframerate() * .02)))
            audio.setpos(audio.getnframes() - frames)
            samples = array.array('h', audio.readframes(frames))
            if sys.byteorder != 'little': samples.byteswap()
        if not samples: return {'checked': False, 'reason': 'empty_tail', 'possible_cut': None}
        rms = math.sqrt(sum((sample / 32768) ** 2 for sample in samples) / len(samples))
        return {'checked': True, 'window_seconds': .02, 'rms_dbfs': round(20 * math.log10(rms), 2) if rms else None,
                'possible_cut': rms > .02,
                'note': 'Boundary-energy heuristic only; a phoneme or intentional ending requires audition.'}
    except (OSError, EOFError, wave.Error, ValueError):
        return {'checked': False, 'reason': 'pcm16_wav_required', 'possible_cut': None}


def analyse_concordance(script: str, recognised: list[dict[str, Any]], aligned: list[dict[str, Any]],
                        duration: float, tail: dict[str, Any] | None = None) -> dict[str, Any]:
    if not math.isfinite(duration) or duration <= 0: raise ValueError('A valid master duration is required.')
    words = re.findall(r'\S+', script.strip())
    expected = [normalise_word(word) for word in words]
    heard = [normalise_word(str(word.get('word', ''))) for word in recognised]
    matcher = difflib.SequenceMatcher(a=expected, b=heard, autojunk=False)
    missing, unexpected = [], []
    for action, left, right, first, last in matcher.get_opcodes():
        if action in ('delete', 'replace'):
            for index in range(left, right):
                timing = aligned[index] if index < len(aligned) else {}
                missing.append({'word': words[index], 'script_index': index,
                    'start': round(max(0, min(duration, float(timing.get('start', 0)))), 3),
                    'end': round(max(0, min(duration, float(timing.get('end', duration)))), 3),
                    'reason': 'not_recognised', 'requires_audition': True})
        if action in ('insert', 'replace'):
            for index in range(first, last):
                row = recognised[index]
                repetition = bool(heard[index]) and heard[index] in heard[max(0, index - 6):index]
                unexpected.append({'word': str(row.get('word', '')).strip()[:200],
                    'start': round(max(0, min(duration, float(row.get('start', 0)))), 3),
                    'end': round(max(0, min(duration, float(row.get('end', duration)))), 3),
                    'reason': 'possible_repetition' if repetition else 'unmatched_speech', 'requires_audition': True})
    matches = sum(block.size for block in matcher.get_matching_blocks())
    last_word = max((float(row.get('end', 0)) for row in recognised), default=0)
    acoustic = tail or {'checked': False, 'possible_cut': None}
    issues = []
    if missing: issues.append('Some script words were not recognised; names and ASR mistakes require audition before judging TTS.')
    if unexpected: issues.append('Unmatched or possibly repeated speech needs audition; ASR can also invent words.')
    if acoustic.get('possible_cut'): issues.append('Speech-like energy reaches the end of the master. Listen for a cut final sound.')
    return {'version': 1, 'method': 'asr-comparison-and-optional-pcm-tail',
        'script_word_count': len(words), 'recognised_word_count': len(recognised),
        'matched_word_ratio': round(matches / max(1, len(words)), 4),
        'unrecognised_script_words': missing[:100], 'unexpected_speech': unexpected[:100],
        'possible_repetitions': sum(item['reason'] == 'possible_repetition' for item in unexpected),
        'trailing_silence_seconds': round(max(0, duration - last_word), 3), 'acoustic_tail': acoustic,
        'requires_review': bool(issues), 'issues': issues,
        'note': 'These are review signals, not automatic certification of pronunciation, voice identity or historical accuracy.'}
