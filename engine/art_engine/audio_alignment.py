from __future__ import annotations

import difflib
import re
from dataclasses import asdict
from typing import Any
from .audio_concordance import normalise_word, spoken_tokens


def _timestamp(seconds: float) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _normalise_word(value: str) -> str:
    return normalise_word(value)


def _script_words(script: str) -> list[str]:
    return re.findall(r"\S+", script.strip())


def _acceleration_failure(stage: str, error: Exception) -> dict[str, str]:
    """Keep useful runtime diagnostics without local paths or large traces."""
    reason = str(error)[:4096]
    reason = re.sub(r"(?:[A-Za-z]:[\\/]|\\\\)[^\r\n\"'<>]+", "[local path]", reason)
    reason = re.sub(r"(?<![\w.])/(?:[^/\s\"']+/)+[^\s\"']*", "[local path]", reason)
    reason = re.sub(r"[\x00-\x1f\x7f]", " ", reason)
    reason = re.sub(r"\s+", " ", reason).strip() or type(error).__name__
    if len(reason) > 320:
        reason = reason[:317] + "..."
    return {"stage": stage, "reason": reason}


def _spread(source: list[str], first: int, end: int, start_time: float, end_time: float) -> list[tuple[float, float]]:
    """Split one recognised span across script words by their spoken length."""
    weights = [max(1, len(_normalise_word(word))) for word in source[first:end]]
    total, cursor, spans = float(sum(weights)), 0.0, []
    for weight in weights:
        left = start_time + (end_time - start_time) * cursor / total
        cursor += weight
        spans.append((left, start_time + (end_time - start_time) * cursor / total))
    return spans


def _place(aligned: list[dict[str, Any] | None], source: list[str], script_range: tuple[int, int],
           recognised: list[dict[str, Any]], heard_range: tuple[int, int], matched: bool,
           minimum_seconds_per_word: float = 0.0) -> None:
    (first, end), (heard_first, heard_end) = script_range, heard_range
    heard = recognised[heard_first:heard_end]
    # A misheard word's own timestamp is weak (Whisper gave "Emmanuel" 0.06 s): one too short for a word shares the span instead.
    one_to_one = end - first == len(heard) and all(float(rec["end"]) - float(rec["start"]) >= minimum_seconds_per_word for rec in heard)
    if one_to_one:
        spans = [(float(rec["start"]), float(rec["end"])) for rec in heard]
        confidences = [float(rec.get("probability", 0.8)) for rec in heard]
    else:
        spans = _spread(source, first, end, float(heard[0]["start"]), float(heard[-1]["end"]))
        confidences = [sum(float(rec.get("probability", 0.8)) for rec in heard) / len(heard)] * (end - first)
    for offset, ((start_time, end_time), confidence) in enumerate(zip(spans, confidences)):
        word = {"word": source[first + offset], "start": start_time, "end": end_time, "matched": matched}
        if matched:
            word["confidence"] = confidence
        else:
            # Heard as another word ("Peter" for "Pieter"): the timing is the recognised word's, the text is not confirmed.
            word.update(confidence=min(0.5, confidence), timing_source="asr-substitution")
        aligned[first + offset] = word


def _align_script(script: str, recognised: list[dict[str, Any]], minimum_seconds_per_word: float = 0.09) -> list[dict[str, Any]]:
    """Give every script word a time from the recognised words.

    Words match after normalisation, and a year the script spells out matches the digits
    Whisper writes ("eighteen fifty-one" = "1851"). Script words heard as other words
    (a misrecognised name) take the recognised words' timing when that leaves each at
    least `minimum_seconds_per_word`; the rest are interpolated between their neighbours.
    """
    source = _script_words(script)
    source_tokens = spoken_tokens(source)
    heard_tokens = spoken_tokens([str(word["word"]).strip() for word in recognised])
    matcher = difflib.SequenceMatcher(a=[token[0] for token in source_tokens], b=[token[0] for token in heard_tokens], autojunk=False)
    aligned: list[dict[str, Any] | None] = [None] * len(source)

    for action, left, right, first, last in matcher.get_opcodes():
        if action == "equal":
            for offset in range(right - left):
                token, heard = source_tokens[left + offset], heard_tokens[first + offset]
                _place(aligned, source, token[1:], recognised, heard[1:], matched=True)
        elif action == "replace":
            script_range = (source_tokens[left][1], source_tokens[right - 1][2])
            heard_range = (heard_tokens[first][1], heard_tokens[last - 1][2])
            span = float(recognised[heard_range[1] - 1]["end"]) - float(recognised[heard_range[0]]["start"])
            if span >= (script_range[1] - script_range[0]) * minimum_seconds_per_word:
                _place(aligned, source, script_range, recognised, heard_range, matched=False, minimum_seconds_per_word=minimum_seconds_per_word)

    anchors = [index for index, word in enumerate(aligned) if word is not None]
    if not anchors and recognised:
        start, end = float(recognised[0]["start"]), float(recognised[-1]["end"])
        step = (end - start) / max(1, len(source))
        return [
            {"word": word, "start": start + index * step, "end": start + (index + 1) * step, "confidence": 0.25, "matched": False}
            for index, word in enumerate(source)
        ]

    for index in range(len(source)):
        if aligned[index] is not None:
            continue
        previous = max((anchor for anchor in anchors if anchor < index), default=None)
        following = min((anchor for anchor in anchors if anchor > index), default=None)
        left_time = float(aligned[previous]["end"]) if previous is not None else (float(recognised[0]["start"]) if recognised else 0.0)
        right_time = float(aligned[following]["start"]) if following is not None else (float(recognised[-1]["end"]) if recognised else left_time + 0.4)
        left_index = previous if previous is not None else -1
        right_index = following if following is not None else len(source)
        fraction_start = (index - left_index - 1) / max(1, right_index - left_index - 1)
        fraction_end = (index - left_index) / max(1, right_index - left_index - 1)
        aligned[index] = {
            "word": source[index],
            "start": left_time + (right_time - left_time) * fraction_start,
            "end": left_time + (right_time - left_time) * fraction_end,
            "confidence": 0.35,
            "matched": False,
        }

    return [word for word in aligned if word is not None]


def _has_impossible_missing_run(words: list[dict[str, Any]], minimum_seconds_per_word: float = 0.09,
                                minimum_run_words: int = 4) -> bool:
    """Reject ASR gaps that would force several words into an impossible span.

    Missing words are normally interpolated between nearby ASR anchors. If a
    long unmatched phrase is squeezed into a fraction of a second, the result
    is not usable caption timing and must not be silently exported.
    """
    cursor = 0
    while cursor < len(words):
        if words[cursor].get("matched", False):
            cursor += 1
            continue
        end = cursor + 1
        while end < len(words) and not words[end].get("matched", False):
            end += 1
        run = words[cursor:end]
        if len(run) >= minimum_run_words:
            span = max(0.0, float(run[-1]["end"]) - float(run[0]["start"]))
            if span < len(run) * minimum_seconds_per_word:
                return True
        cursor = end
    return False


def _make_cues(
    words: list[dict[str, Any]],
    max_words: int = 4,
    max_duration: float = 2.6,
    max_chars: int = 32,
) -> list[dict[str, Any]]:
    """Compact phrases at the original word boundaries, never oversized merges.

    A short phrase can cross a normal inter-word gap, but never a sentence or
    a real breath. Choose the partition together so a final short word does
    not force a large merged subtitle. One indivisible word can exceed the
    character/duration limits; the renderer fits that word without truncation.
    """
    max_words = max(1, int(max_words))
    max_chars = max(1, int(max_chars))
    join_words = {
        "a", "an", "the", "to", "of", "in", "on", "and", "or", "but",
        "with", "for", "at", "by", "as", "from", "into", "his", "her",
        "its", "our", "your", "their", "this", "that", "is", "was", "are",
    }
    cues: list[dict[str, Any]] = []
    run: list[dict[str, Any]] = []

    def flush() -> None:
        if not run:
            return
        best = [float("inf")] * (len(run) + 1)
        ends = [0] * len(run)
        best[-1] = 0.0
        for start in range(len(run) - 1, -1, -1):
            for end in range(start + 1, min(len(run), start + max_words) + 1):
                candidate = run[start:end]
                text = " ".join(str(item["word"]) for item in candidate)
                duration = float(candidate[-1]["end"]) - float(candidate[0]["start"])
                if len(candidate) > 1 and (len(text) > max_chars or duration > max_duration):
                    break
                cost = 3.4 if len(candidate) == 1 else 0.7 if len(candidate) == 2 else 0.1
                if duration < 0.5 and end < len(run):
                    cost += 1.0
                if end < len(run) and _normalise_word(str(candidate[-1]["word"])) in join_words:
                    cost += 2.8
                if re.search(r"[,;:][\"'\u2019\u201d)]*$", str(candidate[-1]["word"])):
                    cost -= 0.35
                cost += sum(bool(re.search(r",[\"'\u2019\u201d)]*$", str(item["word"]))) for item in candidate[:-1]) * 0.45
                if cost + best[end] < best[start]:
                    best[start] = cost + best[end]
                    ends[start] = end
        start = 0
        while start < len(run):
            end = ends[start] or start + 1
            phrase = run[start:end]
            cues.append({
                "start": round(float(phrase[0]["start"]), 3),
                "end": round(float(phrase[-1]["end"]), 3),
                "text": " ".join(str(item["word"]) for item in phrase),
                "confidence": round(sum(float(item.get("confidence", 0.8)) for item in phrase) / len(phrase), 3),
            })
            start = end
        run.clear()

    for word in words:
        if run and float(word["start"]) - float(run[-1]["end"]) > 0.55:
            flush()
        begins_title = bool(re.match(r"^[\"\u201c]", str(word["word"])))
        if begins_title and len(run) >= 2:
            flush()
        run.append(word)
        if re.search(r"[.!?;:][\"'\u2019\u201d)]*$", str(word["word"])):
            flush()
    flush()
    return cues


def align_audio(audio_path: str, script: str, model_name: str = "small", device: str = "auto", text_map: dict[str, Any] | None = None) -> dict[str, Any]:
    import hashlib
    from pathlib import Path
    from .audio_concordance import analyse_concordance, pcm_tail
    from .pronunciation import validate_text_map, display_word_times
    spoken_script = validate_text_map(script, text_map) if text_map else script
    master = Path(audio_path)
    initial_identity = None
    if master.is_file():
        initial = master.stat()
        initial_identity = (initial.st_size, initial.st_mtime_ns, initial.st_ino)
    from faster_whisper import WhisperModel
    import ctranslate2

    if model_name not in {"tiny", "small", "medium"}:
        raise ValueError("Choose a supported speech model: tiny, small or medium.")
    warning = None
    acceleration_fallback = None
    resolved_device = device
    if device == "auto":
        try:
            resolved_device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
        except RuntimeError:
            resolved_device = "cpu"
    compute_type = "float16" if resolved_device == "cuda" else "int8"
    try:
        model = WhisperModel(model_name, device=resolved_device, compute_type=compute_type)
    except (RuntimeError, OSError) as error:
        if device != "auto" or resolved_device != "cuda":
            raise
        resolved_device = "cpu"
        warning = "GPU initialization failed; speech alignment used the CPU."
        acceleration_fallback = _acceleration_failure("initialization", error)
        model = WhisperModel(model_name, device="cpu", compute_type="int8")
    def transcribe(active_model):
        segments, metadata = active_model.transcribe(
            audio_path, language="en", beam_size=5, word_timestamps=True,
            vad_filter=True, condition_on_previous_text=False,
        )
        recognised_words = [asdict(word) for segment in segments for word in segment.words or []]
        return recognised_words, metadata

    try:
        recognised, info = transcribe(model)
    except (RuntimeError, OSError) as error:
        # CUDA libraries may load only when the segment generator is consumed.
        if device != "auto" or resolved_device != "cuda":
            raise
        resolved_device = "cpu"
        warning = "GPU transcription failed; speech alignment used the CPU."
        acceleration_fallback = _acceleration_failure("transcription", error)
        model = WhisperModel(model_name, device="cpu", compute_type="int8")
        recognised, info = transcribe(model)

    if not recognised:
        raise ValueError("No speech was detected. Check the voice-over; automatic word alignment is unavailable.")
    spoken_words = _align_script(spoken_script, recognised)
    if _has_impossible_missing_run(spoken_words):
        raise ValueError(
            "Speech recognition left a phrase without reliable timing. No captions were saved; "
            "retry with another speech model or review the voice take before rendering."
        )
    words = display_word_times(script, text_map, spoken_words) if text_map else spoken_words
    cues = _make_cues(words)
    master_hash = None
    if master.is_file():
        result = hashlib.sha256()
        with master.open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''): result.update(block)
        master_hash = result.hexdigest()
        current = master.stat()
        if initial_identity is not None and initial_identity != (current.st_size, current.st_mtime_ns, current.st_ino):
            raise ValueError('The voice master changed during alignment; align the current master again.')
    concordance = analyse_concordance(spoken_script, recognised, spoken_words, float(info.duration), pcm_tail(audio_path))
    if text_map:
        concordance['text_basis'] = 'effective-spoken-text; display captions mapped separately'
        concordance['pronunciation_signature'] = text_map['signature']
    srt_blocks = [
        f"{index + 1}\n{_timestamp(cue['start'])} --> {_timestamp(cue['end'])}\n{cue['text']}"
        for index, cue in enumerate(cues)
    ]
    return {
        "engine": "faster-whisper-script-align-v1",
        "model": model_name,
        "device": resolved_device,
        "warning": warning,
        **({"acceleration_fallback": acceleration_fallback} if acceleration_fallback else {}),
        "matched_word_ratio": round(sum(bool(word.get("matched")) for word in words) / max(1, len(words)), 4),
        "concordance": concordance,
        "audio_sha256": master_hash,
        "script_sha256": hashlib.sha256(script.encode('utf-8')).hexdigest(),
        "spoken_sha256": hashlib.sha256(spoken_script.encode('utf-8')).hexdigest(),
        "pronunciation_signature": text_map['signature'] if text_map else None,
        "timing_provenance": {"master": "final-decoded-audio", "matched_words": "asr-word-timestamps", "misheard_words": "asr-word-timestamps-of-the-recognised-words",
                              "unmatched_words": "interpolated-estimates"},
        "language": info.language,
        "language_probability": round(float(info.language_probability), 4),
        "duration": round(float(info.duration), 3),
        "words": words,
        "cues": cues,
        "srt": "\n\n".join(srt_blocks) + "\n",
    }
