"""Local tempo and beat analysis of a music file (SH4-02), numpy only.

FFmpeg decodes the file to mono PCM; an onset envelope from positive spectral
flux gives the tempo (autocorrelation with a mild prior around 120 BPM) and
the beats (dynamic-programming beat tracking). The narration stays the
authority: beats only nudge hard cuts and time the music's own fades.
"""
from __future__ import annotations

import math
import subprocess
import sys
from typing import Any

import numpy as np

SAMPLE_RATE = 22050
FRAME, HOP = 1024, 256
MIN_BPM, MAX_BPM = 60.0, 180.0
MAX_SECONDS = 600.0
# Below this the music has no reliable pulse; Studio then moves no cut.
CONFIDENCE_FLOOR = .3


def decode(path: str, ffmpeg: str = "ffmpeg", max_seconds: float = MAX_SECONDS) -> np.ndarray:
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    result = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-i", str(path), "-t", str(max_seconds), "-map", "0:a:0",
                             "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
                            capture_output=True, check=False, creationflags=creationflags)
    if result.returncode != 0:
        raise ValueError("The music file could not be decoded: " + result.stderr.decode("utf-8", "replace")[-300:])
    samples = np.frombuffer(result.stdout, dtype=np.float32)
    if samples.size < SAMPLE_RATE:
        raise ValueError("The music is shorter than one second.")
    return samples


def onset_envelope(samples: np.ndarray) -> np.ndarray:
    """Positive spectral flux of log-magnitude spectra, one value per hop."""
    count = 1 + max(0, (samples.size - FRAME) // HOP)
    window = np.hanning(FRAME).astype(np.float32)
    envelope = np.zeros(count, dtype=np.float64)
    previous: np.ndarray | None = None
    for start in range(0, count, 512):
        stop = min(count, start + 512)
        frames = np.stack([samples[i * HOP:i * HOP + FRAME] for i in range(start, stop)])
        spectrum = np.log1p(1000.0 * np.abs(np.fft.rfft(frames * window, axis=1)))
        if previous is not None:
            spectrum_with_previous = np.vstack([previous[None, :], spectrum])
        else:
            spectrum_with_previous = np.vstack([spectrum[:1], spectrum])
        flux = np.maximum(0.0, np.diff(spectrum_with_previous, axis=0)).sum(axis=1)
        envelope[start:stop] = flux
        previous = spectrum[-1]
    # Remove the slow loudness trend so sustained passages do not read as onsets.
    kernel = np.ones(16) / 16
    trend = np.convolve(envelope, kernel, mode="same")
    envelope = np.maximum(0.0, envelope - trend)
    peak = envelope.max(initial=0.0)
    return envelope / peak if peak > 0 else envelope


def estimate_tempo(envelope: np.ndarray, frame_rate: float) -> tuple[float, float]:
    """Tempo in BPM and a 0-1 confidence (normalised autocorrelation at the chosen period)."""
    centred = envelope - envelope.mean()
    energy = float(np.dot(centred, centred))
    if energy <= 1e-12:
        return 0.0, 0.0
    min_lag = int(math.floor(frame_rate * 60.0 / MAX_BPM))
    max_lag = int(math.ceil(frame_rate * 60.0 / MIN_BPM))
    max_lag = min(max_lag, centred.size - 2)
    if max_lag <= min_lag:
        return 0.0, 0.0
    lags = np.arange(min_lag, max_lag + 1)
    correlation = np.array([float(np.dot(centred[:-lag], centred[lag:])) / energy for lag in lags])
    bpm = 60.0 * frame_rate / lags
    prior = np.exp(-.5 * (np.log2(bpm / 120.0) / 1.0) ** 2)
    best = int(np.argmax(correlation * prior))
    lag = float(lags[best])
    if 0 < best < len(lags) - 1:
        a, b, c = correlation[best - 1], correlation[best], correlation[best + 1]
        denominator = a - 2 * b + c
        if abs(denominator) > 1e-12:
            lag += .5 * (a - c) / denominator
    return 60.0 * frame_rate / lag, float(max(0.0, min(1.0, correlation[best])))


def track_beats(envelope: np.ndarray, frame_rate: float, bpm: float, tightness: float = 100.0) -> list[float]:
    """Dynamic-programming beat tracking (Ellis 2007): onsets near the tempo grid."""
    period = frame_rate * 60.0 / bpm
    count = envelope.size
    score = envelope.astype(np.float64).copy()
    back = np.full(count, -1, dtype=np.int64)
    low, high = int(round(period / 2)), int(round(period * 2))
    for index in range(count):
        start, stop = max(0, index - high), index - low
        if stop <= start:
            continue
        previous = np.arange(start, stop)
        penalty = -tightness * np.log((index - previous) / period) ** 2
        candidates = score[previous] + penalty
        best = int(np.argmax(candidates))
        if candidates[best] > 0:
            score[index] += candidates[best]
            back[index] = previous[best]
    # End on the strongest beat in the last period, then walk back.
    tail = max(0, count - int(round(period)))
    index = tail + int(np.argmax(score[tail:])) if count else -1
    beats: list[int] = []
    while index >= 0:
        beats.append(index)
        index = int(back[index])
    # A frame is reported at the centre of its analysis window.
    return [round((frame * HOP + FRAME / 2) / SAMPLE_RATE, 3) for frame in reversed(beats)]


def analyze_music(path: str, ffmpeg: str = "ffmpeg") -> dict[str, Any]:
    samples = decode(path, ffmpeg)
    frame_rate = SAMPLE_RATE / HOP
    envelope = onset_envelope(samples)
    bpm, confidence = estimate_tempo(envelope, frame_rate)
    duration = round(samples.size / SAMPLE_RATE, 3)
    beats = track_beats(envelope, frame_rate, bpm) if bpm > 0 else []
    reliable = confidence >= CONFIDENCE_FLOOR and len(beats) >= 4
    return {"version": 1, "engine": "numpy-onset-v1", "duration": duration, "tempo_bpm": round(bpm, 2) if bpm else None,
            "beat_period": round(60.0 / bpm, 4) if bpm else None, "confidence": round(confidence, 3), "reliable": reliable,
            "beats": beats[:4000] if reliable else [],
            "note": "Measured locally from the decoded audio. A tempo estimate, not a musical analysis."}
