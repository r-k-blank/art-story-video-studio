"""SH4-02: tempo and beats of a synthetic click track are measured locally."""
import shutil
import tempfile
import unittest
import wave
from pathlib import Path

import numpy as np

from art_engine.music_analysis import analyze_music


def write_wav(path: Path, samples: np.ndarray, rate: int = 44100) -> None:
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes((np.clip(samples, -1, 1) * 30000).astype(np.int16).tobytes())


def click_track(bpm: float, seconds: float, offset: float = .25, rate: int = 44100) -> tuple[np.ndarray, list[float]]:
    samples = np.zeros(int(seconds * rate))
    period, clicks = 60.0 / bpm, []
    time = offset
    while time < seconds - .05:
        start, length = int(time * rate), int(.03 * rate)
        burst = np.sin(2 * np.pi * 1500 * np.arange(length) / rate) * np.exp(-np.arange(length) / (.006 * rate))
        samples[start:start + length] += burst[:len(samples) - start]
        clicks.append(time)
        time += period
    samples += .02 * np.sin(2 * np.pi * 110 * np.arange(len(samples)) / rate)
    return samples, clicks


@unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg is required")
class MusicAnalysisTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.folder.cleanup()

    def test_a_click_track_gives_its_tempo_and_beats(self):
        for bpm in (96, 120, 140):
            samples, clicks = click_track(bpm, 16)
            path = Path(self.folder.name) / f"clicks-{bpm}.wav"
            write_wav(path, samples)
            result = analyze_music(str(path))
            self.assertTrue(result["reliable"])
            self.assertAlmostEqual(result["tempo_bpm"], bpm, delta=1.5)
            self.assertGreaterEqual(len(result["beats"]), len(clicks) - 2)
            errors = [min(abs(beat - click) for click in clicks) for beat in result["beats"]]
            self.assertLess(max(errors), .03, f"{bpm} BPM: beats within 30 ms of the clicks")

    def test_music_without_a_pulse_moves_nothing(self):
        path = Path(self.folder.name) / "noise.wav"
        write_wav(path, np.random.default_rng(1).normal(0, .2, 44100 * 8))
        result = analyze_music(str(path))
        self.assertFalse(result["reliable"])
        self.assertEqual(result["beats"], [])

    def test_undecodable_music_is_an_error(self):
        path = Path(self.folder.name) / "broken.mp3"
        path.write_bytes(b"not audio")
        with self.assertRaises(ValueError):
            analyze_music(str(path))


if __name__ == "__main__":
    unittest.main()
