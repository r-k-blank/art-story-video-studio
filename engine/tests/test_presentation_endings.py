import json
import shutil
import tempfile
import unittest
from pathlib import Path
import cv2
import numpy as np
from art_engine.camera_renderer import _ending_configuration, _signature_frame, render_camera


class PresentationEndingTests(unittest.TestCase):
    def test_default_modes_and_duration_validation(self):
        self.assertEqual(_ending_configuration({}), ('none', 0))
        self.assertEqual(_ending_configuration({'enabled': True}), ('art_minds', 3))
        self.assertEqual(_ending_configuration({'mode': 'loop', 'duration': 1.5}), ('loop', 1.5))
        for value in [{'mode': 'truncate-voice'}, {'mode': 'signature', 'duration': .1}, {'mode': 'loop', 'duration': float('nan')}]:
            with self.assertRaises(ValueError): _ending_configuration(value)

    def test_signature_keeps_the_artwork_visible_and_opacity_zero_is_unchanged(self):
        frame = np.full((480, 270, 3), (40, 100, 180), np.uint8)
        self.assertTrue(np.array_equal(frame, _signature_frame(frame, 'ART MINDS', 0)))
        signed = _signature_frame(frame, 'ART MINDS', 1)
        self.assertTrue(np.array_equal(frame[:350], signed[:350]))
        self.assertGreater(np.count_nonzero(signed[350:] != frame[350:]), 50)

    def test_real_loop_appends_frames_and_returns_to_the_exact_opening_crop(self):
        packaged = Path(__file__).resolve().parents[2] / 'src-tauri/resources/media/ffmpeg.exe'
        ffmpeg = shutil.which('ffmpeg') or (str(packaged) if packaged.exists() else None)
        if not ffmpeg: self.skipTest('FFmpeg is not installed')
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            image = np.zeros((160, 240, 3), np.uint8)
            image[:, :120] = (35, 160, 230)
            image[:, 120:] = (210, 90, 30)
            cv2.circle(image, (75, 75), 30, (20, 30, 240), -1)
            cv2.imwrite(str(root / 'image.png'), image)
            plan = {'width': 96, 'height': 64, 'fps': 24, 'duration': 1,
                'beats': [{'start_seconds': 0, 'end_seconds': 1, 'x': .7, 'y': .5, 'zoom': 1.6, 'edit_instruction': 'smooth_focus'}],
                'outro': {'enabled': True, 'mode': 'loop', 'duration': 1}}
            (root / 'plan.json').write_text(json.dumps(plan))
            report = render_camera(str(root / 'image.png'), str(root / 'plan.json'), str(root / 'out.mp4'), ffmpeg)
            self.assertEqual(report['output_frames'], 48)
            self.assertEqual(report['ending_starts_after_narration_seconds'], 1)
            self.assertEqual(report['output_duration'], 2)
            self.assertEqual(report['ending_mode'], 'loop')
            cap = cv2.VideoCapture(str(root / 'out.mp4'))
            try:
                cap.set(cv2.CAP_PROP_POS_FRAMES, 0); okay, opening = cap.read(); self.assertTrue(okay)
                cap.set(cv2.CAP_PROP_POS_FRAMES, 47); okay, ending = cap.read(); self.assertTrue(okay)
                self.assertLess(np.abs(opening.astype(float) - ending.astype(float)).mean(), 5)
            finally: cap.release()


if __name__ == '__main__': unittest.main()
