from __future__ import annotations

import difflib
import re
from dataclasses import asdict
from typing import Any


def _timestamp(seconds: float) -> str:
    milliseconds = max(0, round(seconds * 1000))
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _normalise_word(value: str) -> str:
    return re.sub(r"[^a-z0-9']", "", value.lower())


def _script_words(script: str) -> list[str]:
    return re.findall(r"\S+", script.strip())


def _align_script(script: str, recognised: list[dict[str, Any]]) -> list[dict[str, Any]]:
    source = _script_words(script)
    source_norm = [_normalise_word(word) for word in source]
    recognised_norm = [_normalise_word(str(word["word"])) for word in recognised]
    matcher = difflib.SequenceMatcher(a=source_norm, b=recognised_norm, autojunk=False)
    aligned: list[dict[str, Any] | None] = [None] * len(source)

    for block in matcher.get_matching_blocks():
        for offset in range(block.size):
            rec = recognised[block.b + offset]
            aligned[block.a + offset] = {
                "word": source[block.a + offset],
                "start": float(rec["start"]),
                "end": float(rec["end"]),
                "confidence": float(rec.get("probability", 0.8)),
                "matched": True,
            }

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


def _make_cues(
    words: list[dict[str, Any]],
    max_words: int = 6,
    max_duration: float = 2.8,
    max_chars: int = 42,
) -> list[dict[str, Any]]:
    cues: list[dict[str, Any]] = []
    current: list[dict[str, Any]] = []
    for word in words:
        begins_quoted_title = bool(re.match(r"^[\"']", str(word["word"]))) and len(current) >= 2
        if begins_quoted_title:
            cues.append({
                "start": round(float(current[0]["start"]), 3),
                "end": round(float(current[-1]["end"]), 3),
                "text": " ".join(str(item["word"]) for item in current),
                "confidence": round(sum(float(item["confidence"]) for item in current) / len(current), 3),
            })
            current = []
        prospective = " ".join(str(item["word"]) for item in [*current, word])
        if current and len(prospective) > max_chars:
            cues.append({
                "start": round(float(current[0]["start"]), 3),
                "end": round(float(current[-1]["end"]), 3),
                "text": " ".join(str(item["word"]) for item in current),
                "confidence": round(sum(float(item["confidence"]) for item in current) / len(current), 3),
            })
            current = []
        current.append(word)
        duration = float(current[-1]["end"]) - float(current[0]["start"])
        sentence_end = bool(re.search(r"[.!?]$", str(word["word"])))
        if len(current) >= max_words or duration >= max_duration or sentence_end:
            cues.append({
                "start": round(float(current[0]["start"]), 3),
                "end": round(float(current[-1]["end"]), 3),
                "text": " ".join(str(item["word"]) for item in current),
                "confidence": round(sum(float(item["confidence"]) for item in current) / len(current), 3),
            })
            current = []
    if current:
        cues.append({
            "start": round(float(current[0]["start"]), 3),
            "end": round(float(current[-1]["end"]), 3),
            "text": " ".join(str(item["word"]) for item in current),
            "confidence": round(sum(float(item["confidence"]) for item in current) / len(current), 3),
        })
    readable: list[dict[str, Any]] = []
    for cue in cues:
        duration = float(cue["end"]) - float(cue["start"])
        is_fragment = duration < 0.85 or len(str(cue["text"]).split()) <= 2
        if readable and is_fragment and not re.search(r"[.!?][\"']?$", str(readable[-1]["text"]).strip()):
            previous = readable[-1]
            combined = f"{previous['text']} {cue['text']}"
            if len(combined) <= 54 and float(cue["start"]) - float(previous["end"]) <= 0.35:
                previous["text"] = combined
                previous["end"] = cue["end"]
                previous["confidence"] = round((float(previous["confidence"]) + float(cue["confidence"])) / 2, 3)
                continue
        readable.append(cue)
    return readable


def align_audio(audio_path: str, script: str, model_name: str = "small", device: str = "auto") -> dict[str, Any]:
    from faster_whisper import WhisperModel

    resolved_device = "cuda" if device == "cuda" else "cpu"
    compute_type = "float16" if resolved_device == "cuda" else "int8"
    model = WhisperModel(model_name, device=resolved_device, compute_type=compute_type)
    segments, info = model.transcribe(
        audio_path,
        language="en",
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        initial_prompt=script[:1200],
        condition_on_previous_text=False,
    )
    recognised: list[dict[str, Any]] = []
    for segment in segments:
        for word in segment.words or []:
            recognised.append(asdict(word))

    words = _align_script(script, recognised)
    cues = _make_cues(words)
    srt_blocks = [
        f"{index + 1}\n{_timestamp(cue['start'])} --> {_timestamp(cue['end'])}\n{cue['text']}"
        for index, cue in enumerate(cues)
    ]
    return {
        "engine": "faster-whisper-script-align-v1",
        "model": model_name,
        "device": resolved_device,
        "language": info.language,
        "language_probability": round(float(info.language_probability), 4),
        "duration": round(float(info.duration), 3),
        "words": words,
        "cues": cues,
        "srt": "\n\n".join(srt_blocks) + "\n",
    }
