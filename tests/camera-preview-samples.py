import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'engine'))
from art_engine.camera_renderer import build_camera_path

cases = []
for transition in ['continuous', 'hard_cut']:
    for mode in ['slow_push', 'micro_push', 'ambient_drift', 'continuous_reframe', 'guided_pan', 'action_track', 'slow_pullback', 'motivated_cut', 'detail_cut']:
        beats = [
            {'start_seconds': 0, 'end_seconds': 3, 'x': .2, 'y': .7, 'zoom': 2., 'edit_instruction': 'micro_push'},
            {'start_seconds': 3, 'end_seconds': 6, 'x': .7, 'y': .3, 'zoom': 2.4, 'edit_instruction': mode,
             'transition': transition, 'path_from_x': .2, 'path_from_y': .7, 'path_from_zoom': 2.},
        ]
        path, _ = build_camera_path({'duration': 6, 'fps': 30, 'beats': beats})
        cases.append({'beats': beats, 'samples': [{'frame': index, 'pose': path[index].tolist()} for index in [0, 45, 89, 90, 120, 150, 179]]})
for fps in [30, 60]:
    for transition in ['continuous', 'hard_cut']:
        beats = [
            {'start_seconds': 0, 'end_seconds': 2, 'x': .55, 'y': .55, 'zoom': 1.18, 'edit_instruction': 'slow_push'},
            {'start_seconds': 2, 'end_seconds': 4, 'x': .5, 'y': .5, 'zoom': 1., 'edit_instruction': 'slow_pullback'},
            {'start_seconds': 4, 'end_seconds': 6, 'x': .5, 'y': .5, 'zoom': 1., 'edit_instruction': 'slow_pullback', 'transition': transition},
        ]
        path, _ = build_camera_path({'duration': 6, 'fps': fps, 'beats': beats})
        indices = [0, 2*fps-1, 2*fps, 3*fps-1, 4*fps-1, 4*fps, 5*fps, 6*fps-1]
        cases.append({'beats': beats, 'fps': fps, 'samples': [{'frame': index, 'pose': path[index].tolist()} for index in indices]})
# Anchors near the painting's edge with a changing zoom: the path moves only
# between framings the export can show (camera_frame), in the preview too.
for frame in [[9800, 9656, 1080, 1920], [3000, 1200, 540, 960]]:
    for mode in ['continuous_reframe', 'ambient_drift', 'slow_pullback', 'guided_pan']:
        beats = [
            {'start_seconds': 0, 'end_seconds': 3, 'x': .22, 'y': .555, 'zoom': 1.04, 'edit_instruction': 'ambient_drift'},
            {'start_seconds': 3, 'end_seconds': 6, 'x': .97, 'y': .06, 'zoom': 2.35, 'edit_instruction': mode},
        ]
        path, _ = build_camera_path({'duration': 6, 'fps': 30, 'beats': beats, 'camera_frame': frame})
        cases.append({'beats': beats, 'frame': frame, 'samples': [{'frame': index, 'pose': path[index].tolist()} for index in [0, 45, 89, 90, 92, 100, 120, 179]]})
print(json.dumps(cases))
