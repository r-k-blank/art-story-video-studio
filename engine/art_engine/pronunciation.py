"""Map spoken spelling timestamps to unchanged display text using Unicode code points."""
from __future__ import annotations
import hashlib
import math
import re
from typing import Any


def validate_text_map(display: str, mapping: dict[str, Any]) -> str:
    if not isinstance(mapping, dict) or mapping.get('version') != 1 or mapping.get('offset_unit') != 'unicode-code-points':
        raise ValueError('The pronunciation map has an unsupported version or offset convention.')
    spoken = mapping.get('spoken_text')
    if mapping.get('display_text') != display or not isinstance(spoken, str) or not spoken.strip() or len(spoken) > 2000:
        raise ValueError('The pronunciation map does not match the current display script.')
    if not isinstance(mapping.get('signature'), str) or not re.fullmatch(r'[a-f0-9]{64}', mapping['signature']): raise ValueError('The pronunciation signature is invalid.')
    for key, text in [('display_sha256', display), ('spoken_sha256', spoken)]:
        if hashlib.sha256(text.encode('utf-8')).hexdigest() != mapping.get(key): raise ValueError('The pronunciation text checksum is invalid.')
    spans = mapping.get('spans')
    if not isinstance(spans, list) or not spans or len(spans) > 2000: raise ValueError('The pronunciation spans are invalid.')
    left, right = 0, 0
    for span in spans:
        if not isinstance(span, dict) or any(type(span.get(k)) is not int for k in ['display_start', 'display_end', 'spoken_start', 'spoken_end']): raise ValueError('The pronunciation offsets are invalid.')
        if span['display_start'] != left or span['spoken_start'] != right or not left < span['display_end'] <= len(display) or not right < span['spoken_end'] <= len(spoken): raise ValueError('Pronunciation spans must cover both scripts exactly once.')
        if span.get('entry_id') is None and display[left:span['display_end']] != spoken[right:span['spoken_end']]: raise ValueError('An unchanged pronunciation span was rewritten.')
        if span.get('entry_id') is not None and (not isinstance(span['entry_id'], str) or not re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', span['entry_id'])): raise ValueError('The pronunciation entry identity is invalid.')
        left, right = span['display_end'], span['spoken_end']
    if left != len(display) or right != len(spoken): raise ValueError('The pronunciation map is incomplete.')
    return spoken


def display_word_times(display: str, mapping: dict[str, Any], spoken_words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    spoken = validate_text_map(display, mapping)
    tokens = list(re.finditer(r'\S+', spoken))
    if len(tokens) != len(spoken_words): raise ValueError('The spoken alignment does not match the pronunciation map.')
    spans = mapping['spans']
    def offset(position: int) -> float:
        for span in spans:
            if span['display_start'] <= position <= span['display_end']:
                return span['spoken_start'] + (position - span['display_start']) / (span['display_end'] - span['display_start']) * (span['spoken_end'] - span['spoken_start'])
        raise ValueError('Display offset outside the pronunciation map.')
    def timestamp(position: float, end: bool) -> float:
        for token, word in zip(tokens, spoken_words):
            if position < token.start(): return float(word['start'])
            if position <= token.end():
                fraction = max(0, min(1, (position - token.start()) / max(1, token.end() - token.start())))
                return float(word['start']) + fraction * (float(word['end']) - float(word['start']))
        return float(spoken_words[-1]['end'])
    result = []
    for token in re.finditer(r'\S+', display):
        left, right = offset(token.start()), offset(token.end())
        involved = [w for t, w in zip(tokens, spoken_words) if t.end() > left and t.start() < right]
        if not involved: involved = [spoken_words[-1]]
        start, end = timestamp(left, False), timestamp(right, True)
        if not math.isfinite(start) or not math.isfinite(end) or end <= start: raise ValueError('Pronunciation word timings are invalid.')
        result.append({'word': token.group(), 'start': round(start, 3), 'end': round(end, 3),
            'confidence': round(sum(float(w.get('confidence', 0)) for w in involved) / len(involved), 3),
            'matched': all(w.get('matched', False) for w in involved), 'timing_source': 'spoken-asr-mapped-to-display'})
    return result
