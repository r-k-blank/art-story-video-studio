import unittest
from dataclasses import dataclass
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from art_engine.audio_alignment import align_audio


@dataclass
class RecognisedWord:
    word: str
    start: float
    end: float
    probability: float


def aligned_model():
    model = MagicMock()
    model.transcribe.return_value = (
        iter([SimpleNamespace(words=[
            RecognisedWord("A", 0.12, 0.25, 0.95),
            RecognisedWord("poet", 0.3, 0.8, 0.9),
            RecognisedWord("writes", 0.9, 1.35, 0.92),
        ])]),
        SimpleNamespace(language="en", language_probability=1, duration=1.5),
    )
    return model


class AlignmentDiagnosticsTests(unittest.TestCase):
    def test_master_changed_during_transcription_is_rejected_before_returning_captions(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as directory:
            master = Path(directory) / 'master.wav'
            master.write_bytes(b'original master sentinel')
            model = aligned_model()
            segments, info = model.transcribe.return_value
            def changed_segments():
                master.write_bytes(b'changed master sentinel with different size')
                yield from segments
            model.transcribe.return_value = (changed_segments(), info)
            with patch.dict('sys.modules', {'faster_whisper': SimpleNamespace(WhisperModel=lambda *a, **k: model),
                                          'ctranslate2': SimpleNamespace(get_cuda_device_count=lambda: 0)}):
                with self.assertRaisesRegex(ValueError, 'master changed during alignment'):
                    align_audio(str(master), 'A poet writes.', device='cpu')

    def align_with(self, constructor, device="auto"):
        with patch.dict("sys.modules", {
            "faster_whisper": SimpleNamespace(WhisperModel=constructor),
            "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 1),
        }):
            return align_audio("unused.wav", "A poet writes.", device=device)

    def assert_aligned_on_cpu(self, result):
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(result["matched_word_ratio"], 1)
        self.assertTrue(all(word["matched"] for word in result["words"]))
        self.assertEqual([word["start"] for word in result["words"]], [0.12, 0.3, 0.9])
        self.assertEqual(result["cues"], [{
            "start": 0.12, "end": 1.35, "text": "A poet writes.", "confidence": 0.923,
        }])
        self.assertIn("00:00:00,120 --> 00:00:01,350\nA poet writes.", result["srt"])

    def test_initialization_failure_keeps_cpu_word_alignment_and_cause(self):
        constructor = MagicMock(side_effect=[
            OSError('Unable to load "C:\\Users\\Alice Smith\\CUDA\\cublas64_12.dll": missing dependency.'),
            aligned_model(),
        ])
        result = self.align_with(constructor)
        self.assert_aligned_on_cpu(result)
        self.assertEqual(result["warning"], "GPU initialization failed; speech alignment used the CPU.")
        self.assertEqual(result["acceleration_fallback"], {
            "stage": "initialization",
            "reason": 'Unable to load "[local path]": missing dependency.',
        })
        self.assertEqual(constructor.call_args.kwargs, {"device": "cpu", "compute_type": "int8"})

    def test_deferred_failure_keeps_cpu_word_alignment_and_bounded_cause(self):
        gpu = MagicMock()

        def failed_segments():
            raise RuntimeError("Unable to load cudnn_ops64_9.dll.\n\t" + "runtime detail " * 200)
            yield

        gpu.transcribe.return_value = (failed_segments(), SimpleNamespace())
        constructor = MagicMock(side_effect=[gpu, aligned_model()])
        result = self.align_with(constructor)
        self.assert_aligned_on_cpu(result)
        self.assertEqual(result["warning"], "GPU transcription failed; speech alignment used the CPU.")
        diagnostic = result["acceleration_fallback"]
        self.assertEqual(diagnostic["stage"], "transcription")
        self.assertTrue(diagnostic["reason"].startswith("Unable to load cudnn_ops64_9.dll. runtime detail"))
        self.assertTrue(diagnostic["reason"].endswith("..."))
        self.assertLessEqual(len(diagnostic["reason"]), 320)
        self.assertNotIn("\n", diagnostic["reason"])
        self.assertNotIn("\t", diagnostic["reason"])
        self.assertEqual(constructor.call_count, 2)

    def test_successful_gpu_and_explicit_cpu_have_no_fallback_diagnostic(self):
        for device, expected_device in [("auto", "cuda"), ("cpu", "cpu")]:
            with self.subTest(device=device):
                constructor = MagicMock(return_value=aligned_model())
                result = self.align_with(constructor, device=device)
                self.assertEqual(result["device"], expected_device)
                self.assertIsNone(result["warning"])
                self.assertNotIn("acceleration_fallback", result)
                self.assertEqual(constructor.call_count, 1)

    def test_explicit_gpu_failure_is_not_hidden_by_cpu_fallback(self):
        constructor = MagicMock(side_effect=RuntimeError("CUDA unavailable"))
        with self.assertRaisesRegex(RuntimeError, "CUDA unavailable"):
            self.align_with(constructor, device="cuda")
        self.assertEqual(constructor.call_count, 1)

    def test_impossibly_compressed_unmatched_phrase_is_rejected(self):
        model = MagicMock()
        model.transcribe.return_value = (
            iter([SimpleNamespace(words=[
                RecognisedWord("A", 0.0, 0.1, 0.95),
                RecognisedWord("man", 0.1, 0.2, 0.95),
                RecognisedWord("stands", 0.2, 0.3, 0.95),
                RecognisedWord("after", 0.3, 0.4, 0.95),
                RecognisedWord("home", 0.48, 0.58, 0.95),
            ])]),
            SimpleNamespace(language="en", language_probability=1, duration=1),
        )
        with patch.dict("sys.modules", {
            "faster_whisper": SimpleNamespace(WhisperModel=lambda *a, **k: model),
            "ctranslate2": SimpleNamespace(get_cuda_device_count=lambda: 0),
        }):
            with self.assertRaisesRegex(ValueError, "without reliable timing"):
                align_audio(
                    "unused.wav",
                    "A man stands after a long and rather remarkable silence comes home.",
                    device="cpu",
                )


if __name__ == "__main__":
    unittest.main()
