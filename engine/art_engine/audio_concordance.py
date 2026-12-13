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


_UNITS = {'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6, 'seven': 7, 'eight': 8, 'nine': 9}
_TEENS = {'ten': 10, 'eleven': 11, 'twelve': 12, 'thirteen': 13, 'fourteen': 14, 'fifteen': 15, 'sixteen': 16,
          'seventeen': 17, 'eighteen': 18, 'nineteen': 19}
_TENS = {'twenty': 20, 'thirty': 30, 'forty': 40, 'fifty': 50, 'sixty': 60, 'seventy': 70, 'eighty': 80, 'ninety': 90}
_CENTURIES = {**{word: value for word, value in _TEENS.items() if value >= 11}, 'twenty': 20}
_YEAR_WORDS = set(_UNITS) | set(_TEENS) | set(_TENS) | {'hundred', 'thousand', 'and', 'oh', 'o'}
_MAX_YEAR_WORDS = 6


def _below_hundred(parts: list[str]) -> int | None:
    if len(parts) == 1:
        return _UNITS.get(parts[0]) or _TEENS.get(parts[0]) or _TENS.get(parts[0])
    if len(parts) == 2 and parts[0] in _TENS and parts[1] in _UNITS:
        return _TENS[parts[0]] + _UNITS[parts[1]]
    return None


def _spoken_year(parts: list[str]) -> int | None:
    """A year said in words ("eighteen fifty-one", "nineteen hundred", "eighteen oh five", "two thousand and ten")."""
    if len(parts) >= 2 and parts[0] in _CENTURIES:
        century, rest = _CENTURIES[parts[0]] * 100, parts[1:]
        if rest[0] == 'hundred':
            rest = rest[1:]
            if not rest: return century
            if rest[0] == 'and': rest = rest[1:]
            value = _below_hundred(rest)
            return century + value if value else None
        if len(rest) == 2 and rest[0] in ('oh', 'o') and rest[1] in _UNITS:
            return century + _UNITS[rest[1]]
        value = _below_hundred(rest)
        return century + value if value and value >= 10 else None
    if parts[:2] == ['two', 'thousand']:
        rest = parts[2:]
        if not rest: return 2000
        if rest[0] == 'and': rest = rest[1:]
        value = _below_hundred(rest)
        return 2000 + value if value else None
    return None


def spoken_tokens(words: list[str]) -> list[tuple[str, int, int]]:
    """Compare words as speech recognition writes them: a year said in words becomes its digits.

    Whisper writes a spoken year as "1851", so the script words "eighteen fifty-one," are one
    token "1851" spanning both words. Returns (normalised token, first word, end word) in order;
    every other word is its own token. A year never spans a word that ends a clause.
    """
    tokens: list[tuple[str, int, int]] = []
    index = 0
    while index < len(words):
        found = None
        for end in range(min(len(words), index + _MAX_YEAR_WORDS), index, -1):
            group = words[index:end]
            if any(re.search(r'[^\w\s\'’-]["\'’”)]*$', word) for word in group[:-1]): continue
            parts = [normalise_word(part) for word in group for part in re.split(r'[-‐‑–]', word)]
            parts = [part for part in parts if part]
            if not parts or any(part not in _YEAR_WORDS for part in parts): continue
            year = _spoken_year(parts)
            if year is not None:
                found = (str(year), index, end)
                break
        if found:
            tokens.append(found)
            index = found[2]
        else:
            tokens.append((normalise_word(words[index]), index, index + 1))
            index += 1
    return tokens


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
    expected_tokens = spoken_tokens(words)
    heard_tokens = spoken_tokens([str(word.get('word', '')).strip() for word in recognised])
    heard = [normalise_word(str(word.get('word', ''))) for word in recognised]
    matcher = difflib.SequenceMatcher(a=[token[0] for token in expected_tokens], b=[token[0] for token in heard_tokens], autojunk=False)
    missing, unexpected = [], []
    matches = 0
    for action, left_token, right_token, first_token, last_token in matcher.get_opcodes():
        left, right = (expected_tokens[left_token][1], expected_tokens[right_token - 1][2]) if right_token > left_token else (0, 0)
        first, last = (heard_tokens[first_token][1], heard_tokens[last_token - 1][2]) if last_token > first_token else (0, 0)
        if action == 'equal': matches += right - left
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
