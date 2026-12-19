"""Regression tests against an isolated server and synthetic media; no AI calls."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import wave
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]

class MockOllama(BaseHTTPRequestHandler):
    models = []
    chat = None
    chat_queue = []
    requests = []
    openai_requests = []
    openai_queue = []
    def log_message(self, *_args):
        pass

    def do_GET(self):
        if self.path.startswith('/v1/models/'):
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(b'{"id":"gpt-6-luna"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"models": self.models}).encode())

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b'{}')
        if self.path == '/v1/responses':
            self.openai_requests.append(request)
            status, body = self.openai_queue.pop(0) if self.openai_queue else (500, {})
            self.send_response(status)
            streaming = isinstance(body, dict) and '__sse__' in body
            self.send_header('Content-Type', 'text/event-stream' if streaming else 'application/json')
            self.end_headers()
            if streaming:
                try:
                    for chunk in body['__sse__']:
                        if chunk.get('wait_for'):
                            chunk['wait_for'].wait(15)
                        event = chunk['event']
                        self.wfile.write(('event: ' + event['type'] + '\ndata: ' + json.dumps(event) + '\n\n').encode())
                        self.wfile.flush()
                        if chunk.get('sent'):
                            chunk['sent'].set()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
            else:
                self.wfile.write(json.dumps(body).encode())
            return
        if self.path == "/api/chat":
            self.requests.append(request)
            if self.chat_queue:
                self.chat = self.chat_queue.pop(0)
        if self.path == "/api/chat" and self.chat is not None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"message": {"content": json.dumps(self.chat)}}).encode())
            return
        if self.path != "/api/pull":
            self.send_response(503)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.end_headers()
        try:
            for index in range(8):
                self.wfile.write((json.dumps({"status": "pulling test model", "total": 8, "completed": index}) + "\n").encode())
                self.wfile.flush()
                time.sleep(.1)
            self.wfile.write(b'{"status":"success"}\n')
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass


class StudioTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory(prefix="studio-regression-")
        cls.data = Path(cls.directory.name)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.ollama = ThreadingHTTPServer(("127.0.0.1", 0), MockOllama)
        threading.Thread(target=cls.ollama.serve_forever, daemon=True).start()
        environment = dict(os.environ, PORT=str(cls.port), ART_VIDEO_DATA_DIR=str(cls.data), OLLAMA_URL=f"http://127.0.0.1:{cls.ollama.server_port}")
        environment.pop("GEMINI_API_KEY", None)
        environment.pop("GROQ_API_KEY", None)
        environment.pop("OPENAI_API_KEY", None)
        environment['STUDIO_TEST_OPENAI_URL'] = f'http://127.0.0.1:{cls.ollama.server_port}'
        environment['ART_VIDEO_GPU_LOCK_DIR'] = str(cls.data / 'gpu')
        environment['NODE_OPTIONS'] = '--import=' + (ROOT / 'tests/mock-openai.mjs').as_uri()
        cls.log = (cls.data / "server.log").open("w", encoding="utf8")
        server_args = [os.environ["ART_VIDEO_TEST_SERVER"]] if os.environ.get("ART_VIDEO_TEST_SERVER") else ["node_modules/tsx/dist/cli.mjs", "server.ts"]
        cls.server = subprocess.Popen(["node", *server_args], cwd=ROOT, env=environment, stdout=cls.log, stderr=cls.log, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        for _ in range(100):
            try:
                with urllib.request.urlopen(cls.base, timeout=1) as response:
                    html = response.read().decode()
                    cls.token = re.search(r'name="studio-token" content="([a-f0-9]+)"', html).group(1)
                    break
            except (OSError, AttributeError):
                if cls.server.poll() is not None:
                    cls.log.flush()
                    raise RuntimeError((cls.data / "server.log").read_text())
                time.sleep(.1)
        else:
            raise RuntimeError("Isolated test server did not start")

    @classmethod
    def tearDownClass(cls):
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(cls.server.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        else:
            cls.server.terminate()
        cls.server.wait(timeout=15)
        cls.log.close()
        cls.ollama.shutdown()
        cls.ollama.server_close()
        cls.directory.cleanup()

    @classmethod
    def call(cls, route, payload=None, method="GET", headers=None, authenticate=True):
        values = {"X-Studio-Token": cls.token} if authenticate else {}
        if payload is not None:
            values["Content-Type"] = "application/json"
        values.update(headers or {})
        body = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(cls.base + route, data=body, method=method, headers=values)
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                data = response.read()
                return response.status, json.loads(data) if "json" in response.headers.get("Content-Type", "") else data
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def project(self, duration=1):
        status, project = self.call("/api/projects", {"artist": "Regression Artist", "artwork_title": "Synthetic artwork", "requested_seconds": 5, "image_rights_confirmed": True}, "POST")
        self.assertEqual(status, 200)
        folder = self.data / "projects" / project["id"]
        image = Image.new("RGB", (640, 480), (40, 80, 120))
        image.paste((210, 130, 80), (200, 100, 440, 380))
        image.save(folder / "image.png")
        with wave.open(str(folder / "audio.wav"), "wb") as audio:
            audio.setnchannels(1)
            audio.setsampwidth(2)
            audio.setframerate(16000)
            audio.writeframes(bytes(16000 * 2 * duration))
        project.update(image_filename="image.png", audio_filename="audio.wav", audio_duration=duration,
                       research={"sources": []}, analysis={"result": {"marker": "old"}},
                       package={"status": "editor_approved", "script": "This is the approved narration for a synthetic regression test.",
                                "visual_beats": [{"start_seconds": 0, "end_seconds": duration, "x": .5, "y": .5, "zoom": 1.5, "edit_instruction": "slow_push"}]},
                       captions={"filename": "captions.srt", "words": [{"word": "OLD_CAPTION", "start": .05, "end": .9}], "cues": [{"text": "OLD_CAPTION", "start": .05, "end": .9}]},
                       render={"filename": "final.mp4"})
        (folder / "project.json").write_text(json.dumps(project), encoding="utf8")
        (folder / "captions.srt").write_text("1\n00:00:00,050 --> 00:00:00,900\nOLD_CAPTION\n", encoding="utf8")
        (folder / "final.mp4").write_bytes(b"previous-valid-export-sentinel")
        return project, folder, "/api/projects/" + project["id"]

    def test_session_host_and_origin_protection(self):
        self.assertEqual(self.call("/api/projects", authenticate=False)[0], 401)
        self.assertEqual(self.call("/api/projects", headers={"Host": "attacker.example"})[0], 403)
        self.assertEqual(self.call("/api/projects", headers={"Origin": "https://attacker.example"})[0], 403)
        self.assertEqual(self.call("/api/health")[0], 200)

    def test_model_download_progress_and_cancellation_without_real_download(self):
        with concurrent.futures.ThreadPoolExecutor() as pool:
            future = pool.submit(self.call, "/api/ai/ollama/pull", {}, "POST")
            for _ in range(50):
                _, job = self.call("/api/projects/model-download/job")
                if job and job["progress"] is not None:
                    break
                time.sleep(.03)
            else:
                self.fail("No model download progress was reported")
            self.assertEqual(self.call("/api/projects/model-download/cancel", {}, "POST")[0], 200)
            self.assertEqual(future.result(timeout=10)[0], 409)
        self.assertEqual(self.call("/api/ai/ollama/pull", {}, "POST")[0], 200)

    def test_rights_boolean_and_revision_conflict(self):
        self.assertEqual(self.call("/api/projects", {"artist": "Artist", "requested_seconds": 5, "image_rights_confirmed": "false"}, "POST")[0], 400)
        project, folder, route = self.project()
        self.assertEqual(self.call(route, {"artist": "New Artist"}, "PUT", {"If-Match": "999"})[0], 412)
        self.assertEqual(json.loads((folder / "project.json").read_text())["artist"], project["artist"])

    def test_approved_workflow_renders_isolated_preview_and_requires_consolidated_review(self):
        project, folder, route = self.project()
        project['outro_settings'] = {'enabled': False}
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        original = (folder / 'project.json').read_bytes()
        status, run = self.call(route + '/workflows', {'mode': 'approved-continuation'}, 'POST')
        self.assertEqual(status, 202, run)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            status, saved = self.call(route + '/workflows/' + run['id'])
            if saved['state'] not in ('queued', 'running'):
                break
            time.sleep(.1)
        self.assertEqual(saved['state'], 'waiting_for_review', saved)
        self.assertEqual((folder / 'project.json').read_bytes(), original)
        self.assertEqual((folder / 'final.mp4').read_bytes(), b'previous-valid-export-sentinel')
        preview = self.data / 'workflows' / run['id'] / 'snapshot' / 'preview-run.mp4'
        self.assertTrue(preview.is_file())
        status, review = self.call(route + '/workflows/' + run['id'] + '/review')
        self.assertEqual(status, 200, review)
        self.assertTrue(review['proposal']['render']['validated'])
        self.assertEqual(review['proposal']['render']['profile'], 'preview')
        status, rejected = self.call(route + '/workflows/' + run['id'] + '/accept', {}, 'POST')
        self.assertEqual(status, 400, rejected)
        status, accepted = self.call(route + '/workflows/' + run['id'] + '/accept', {
            'script_reviewed': True, 'sources_reviewed': True, 'audio_auditioned': True}, 'POST')
        self.assertEqual(status, 200, accepted)
        self.assertNotEqual(accepted['id'], project['id'])
        self.assertEqual(accepted['package']['status'], 'editor_approved')
        self.assertIsNone(accepted['render'])
        self.assertEqual((folder / 'project.json').read_bytes(), original)
        # Flags supplied through a normal route cannot turn an unapproved project into an internal preview.
        project['package']['status'] = 'draft_needs_editor_approval'
        project['production_purpose'] = 'draft-preview'
        project['workflow_origin'] = {'run_id': run['id']}
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, rejected = self.call(route + '/render', {'render_profile': 'preview', 'purpose': 'draft-preview'}, 'POST')
        self.assertEqual(status, 400, rejected)

    def test_proposal_acceptance_recovers_from_an_interrupted_earlier_attempt(self):
        project, folder, route = self.project()
        project['outro_settings'] = {'enabled': False}
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, run = self.call(route + '/workflows', {'mode': 'approved-continuation'}, 'POST')
        self.assertEqual(status, 202, run)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            status, saved = self.call(route + '/workflows/' + run['id'])
            if saved['state'] not in ('queued', 'running'):
                break
            time.sleep(.1)
        self.assertEqual(saved['state'], 'waiting_for_review', saved)
        review = {'script_reviewed': True, 'sources_reviewed': True, 'audio_auditioned': True}
        accept = route + '/workflows/' + run['id'] + '/accept'
        snapshot = self.data / 'workflows' / run['id'] / 'snapshot'
        (snapshot / 'image.png').rename(snapshot / 'image.png.away')
        status, failed = self.call(accept, review, 'POST')
        self.assertEqual(status, 409, failed)
        destination = json.loads((self.data / 'workflows' / run['id'] / 'run.json').read_text(encoding='utf8'))['acceptance']['project_id']
        # A process that stopped while copying leaves this run's unpublished staging folder behind.
        staging = self.data / 'projects' / ('.proposal-' + destination)
        staging.mkdir()
        (staging / 'half-copied.bin').write_bytes(b'interrupted')
        (snapshot / 'image.png.away').rename(snapshot / 'image.png')
        status, accepted = self.call(accept, review, 'POST')
        self.assertEqual(status, 200, accepted)
        self.assertEqual(accepted['id'], destination)
        self.assertFalse(staging.exists())
        published = self.data / 'projects' / destination
        self.assertTrue((published / 'image.png').is_file())
        self.assertFalse((published / 'half-copied.bin').exists())
        # Repeating the same acceptance returns the published project instead of creating another.
        status, again = self.call(accept, review, 'POST')
        self.assertEqual(status, 200, again)
        self.assertEqual(again['id'], destination)

    def test_manual_captions_are_used_in_real_export(self):
        project, folder, route = self.project()
        status, result = self.call(route + "/captions", {"srt_content": "1\n00:00:00,050 --> 00:00:00,900\nCORRECTED_CAPTION\n"}, "PUT")
        self.assertEqual(status, 200, result)
        self.assertEqual(result["captions"]["words"], [])
        status, result = self.call(route + "/render", {"burn_captions": True, "add_outro": False, "render_profile": "preview", "fps": 30}, "POST")
        self.assertEqual(status, 200, result)
        ass = (folder / "captions.ass").read_text(encoding="utf8")
        self.assertIn("CORRECTED_CAPTION", ass)
        self.assertNotIn("OLD_CAPTION", ass)
        self.assertTrue(result["render"]["validated"])
        self.assertEqual(result["render"]["resolution"], "540x960")
        self.assertEqual(result["render"]["camera_quality"]["decoded_sample_frames"], 3)
        # Caption-only rerenders reuse the independently validated camera cache.
        status, result = self.call(route + "/render", {"burn_captions": True, "add_outro": False, "render_profile": "preview", "fps": 30}, "POST")
        self.assertEqual(status, 200, result)
        self.assertTrue(result["render"]["camera_quality"]["reused_for_caption_render"])
        # The operator's proof sheet reads the export it belongs to.
        status, proof = self.call(route + "/proof", {}, "POST")
        self.assertEqual(status, 200, proof)
        self.assertEqual(proof["render_id"], result["render"]["render_id"])
        self.assertEqual((proof["video"]["width"], proof["video"]["height"]), (540, 960))
        self.assertIn("first_strong_change_by_seconds", proof)
        self.assertTrue(json.loads((folder / "proof.json").read_text(encoding="utf8"))["sheet"].endswith("/proof.png"))
        status, image = self.call(route + "/proof.png")
        self.assertEqual(status, 200)
        self.assertTrue(image.startswith(b"\x89PNG"))

    def test_proof_needs_a_render(self):
        project, folder, route = self.project()
        (folder / "final.mp4").unlink()
        self.assertEqual(self.call(route + "/proof", {}, "POST")[0], 409)
        self.assertEqual(self.call(route + "/proof.png")[0], 404)

    def test_invalid_srt_does_not_replace_valid_captions(self):
        _, folder, route = self.project()
        before = (folder / "captions.srt").read_bytes()
        for text in ["not an SRT", "1\n00:00:01,000 --> 00:00:00,500\nBackwards", "1\n00:00:00,000 --> 00:00:02,000\nPast voice end"]:
            self.assertEqual(self.call(route + "/captions", {"srt_content": text}, "PUT")[0], 400)
            self.assertEqual((folder / "captions.srt").read_bytes(), before)

    def test_visual_effect_validation_and_unfinished_selection_block_export(self):
        project, folder, route = self.project(duration=2)
        original = (folder / "project.json").read_bytes()
        for effect in [None, {"start_seconds": "NaN"}, {"start_seconds": 1, "end_seconds": .5},
                       {"edge_feather": "Infinity"}, {"positive_points": [{"x": 2, "y": .5}]},
                       {"selection_box": {"x": .9, "y": .1, "width": .5, "height": .5}}]:
            status, result = self.call(route + "/package", {"script": project["package"]["script"], "visual_effects": [effect]}, "PUT")
            self.assertEqual(status, 400, result)
            self.assertEqual((folder / "project.json").read_bytes(), original)
        status, result = self.call(route + "/package", {"script": project["package"]["script"], "visual_effects": [{"start_seconds": 0, "end_seconds": 2}]}, "PUT")
        self.assertEqual(status, 200, result)
        effect = result["package"]["visual_effects"][0]
        self.assertEqual(effect["fade_seconds"], .45)
        self.assertEqual(effect["background_saturation"], .15)
        self.assertFalse(effect["snap_camera"])
        status, result = self.call(route + "/render", {"burn_captions": False, "add_outro": False, "render_profile": "preview"}, "POST")
        self.assertEqual(status, 400, result)
        self.assertIn("Build or rebuild", result["detail"])
        self.assertEqual((folder / "final.mp4").read_bytes(), b"previous-valid-export-sentinel")

    def test_mask_rebuild_is_immutable_and_failure_preserves_last_selection(self):
        from PIL import ImageDraw
        project, folder, route = self.project(duration=2)
        image = Image.new("RGB", (640, 480), (40, 80, 120))
        ImageDraw.Draw(image).ellipse((230, 100, 410, 380), fill=(220, 110, 45))
        image.save(folder / "image.png")
        request = {"effect_id": "test-subject", "box": {"x": .30, "y": .12, "width": .40, "height": .76},
                   "positive_points": [{"x": .5, "y": .5}]}
        status, first = self.call(route + "/effects/segment", request, "POST")
        self.assertEqual(status, 200, first)
        self.assertTrue(first["report"]["quality_passed"])
        self.assertNotIn("output", first["report"])
        before = (folder / first["mask_filename"]).read_bytes()
        status, second = self.call(route + "/effects/segment", request, "POST")
        self.assertEqual(status, 200, second)
        self.assertNotEqual(first["mask_filename"], second["mask_filename"])
        # Contradictory edits must not overwrite either accepted revision.
        status, failed = self.call(route + "/effects/segment", {**request, "negative_points": request["positive_points"]}, "POST")
        self.assertEqual(status, 422, failed)
        self.assertEqual((folder / first["mask_filename"]).read_bytes(), before)
        self.assertEqual(len(list(folder.glob("effect-mask-*.png"))), 2)
        self.assertEqual(list(folder.glob("effect-request-*.json")), [])
        effect = {"start_seconds": 0, "end_seconds": 2, "mask_filename": second["mask_filename"], "mask_dirty": True, "mask_report": second["report"]}
        status, saved = self.call(route + "/package", {"script": project["package"]["script"], "visual_effects": [effect]}, "PUT")
        self.assertEqual(status, 200, saved)
        self.assertIsInstance(saved["package"]["visual_effects"][0]["mask_report"]["warnings"], list)
        self.assertEqual(self.call(route + "/render", {"burn_captions": False}, "POST")[0], 400)

    def test_selective_color_survives_real_export_and_removal_invalidates_cache(self):
        import cv2
        from PIL import ImageDraw
        project, folder, route = self.project()
        mask = Image.new("L", (640, 480), 0)
        ImageDraw.Draw(mask).ellipse((180, 70, 460, 410), fill=255)
        mask.save(folder / "effect-mask-export.png")
        project["format"] = "horizontal"
        project["package"]["visual_beats"] = [{"start_seconds": 0, "end_seconds": 1, "x": .5, "y": .5, "zoom": 1, "edit_instruction": "ambient"}]
        project["package"]["visual_effects"] = [{"start_seconds": 0, "end_seconds": 1, "mask_filename": "effect-mask-export.png", "background_saturation": 0, "background_darkness": .08, "fade_seconds": .2, "edge_feather": 0}]
        (folder / "project.json").write_text(json.dumps(project), encoding="utf8")
        options = {"burn_captions": False, "add_outro": False, "render_profile": "preview", "edit_sync_mode": "keep_original"}
        status, result = self.call(route + "/render", options, "POST")
        self.assertEqual(status, 200, result)
        self.assertEqual(result["render"]["camera_quality"]["visual_effects_engine"], "smooth-selective-color-v2")
        capture = cv2.VideoCapture(str(folder / "final.mp4"))
        capture.set(cv2.CAP_PROP_POS_MSEC, 500)
        ok, frame = capture.read()
        capture.release()
        self.assertTrue(ok)
        hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
        self.assertLess(int(hsv[100, 100, 1]), 15)
        self.assertGreater(int(hsv[270, 480, 1]), 80)
        status, saved = self.call(route + "/package", {"script": project["package"]["script"], "visual_effects": []}, "PUT")
        self.assertEqual(status, 200, saved)
        status, result = self.call(route + "/render", options, "POST")
        self.assertEqual(status, 200, result)
        self.assertFalse(result["render"]["camera_quality"].get("reused_for_caption_render", False))
        self.assertEqual(result["render"]["camera_quality"]["visual_effects"], 0)

    def test_full_quality_horizontal_outro_and_music(self):
        import array
        import math
        project, folder, route = self.project()
        project["format"] = "horizontal"
        project["music_filename"] = "music.wav"
        for filename, frequency in [("audio.wav", 220), ("music.wav", 110)]:
            with wave.open(str(folder / filename), "wb") as sound:
                sound.setnchannels(1)
                sound.setsampwidth(2)
                sound.setframerate(16000)
                sound.writeframes(array.array("h", (int(4000 * math.sin(2 * math.pi * frequency * index / 16000)) for index in range(16000))).tobytes())
        (folder / "project.json").write_text(json.dumps(project), encoding="utf8")
        status, result = self.call(route + "/render", {"burn_captions": True, "use_music": True, "add_outro": True, "fps": 60}, "POST")
        self.assertEqual(status, 200, result)
        self.assertEqual(result["render"]["resolution"], "1920x1080")
        self.assertEqual(result["render"]["fps"], 60)
        self.assertEqual(result["render"]["duration_seconds"], 4)
        self.assertTrue(result["render"]["music_used"])
        self.assertTrue(result["render"]["captions_burned"])

    def test_reviewed_sources_invalidate_script_and_preserve_image_analysis(self):
        _, _, route = self.project()
        status, result = self.call(route + "/research-sources", {"sources": [{"title": "Museum record", "url": "https://museum.example/artwork", "summary": "An excerpt supplied and verified by the editor."}]}, "PUT")
        self.assertEqual(status, 200, result)
        self.assertIsNone(result["package"])
        self.assertEqual(result["analysis"]["result"]["marker"], "old")
        self.assertTrue(result["research"]["reviewed"])

    def test_unavailable_ai_preserves_existing_draft_without_inventing_text(self):
        _, folder, route = self.project()
        before = json.loads((folder / "project.json").read_text())["package"]
        status, result = self.call(route + "/package", {"ai_provider": "local"}, "POST")
        self.assertGreaterEqual(status, 400, result)
        self.assertEqual(json.loads((folder / "project.json").read_text())["package"], before)
        self.assertIn("local:", result["detail"])
        self.assertNotIn("Check Settings and try again", result["detail"])

    def test_ai_retries_invalid_fields_with_schema_and_reports_exact_failure(self):
        _, _, route = self.project()
        MockOllama.models = [{"name": os.environ.get("OLLAMA_VISION_MODEL", "qwen3-vl:4b")}]
        valid = {"script": "This is a simulated narration with enough words.", "visual_beats": [{"start_seconds": 0, "end_seconds": 5}], "metadata": {"hashtags": []}}
        invalid = {**valid, "metadata": {"hashtags": "wrong"}}
        try:
            MockOllama.requests = []
            MockOllama.chat_queue = [invalid, valid]
            status, result = self.call(route + "/package", {"ai_provider": "local"}, "POST")
            self.assertEqual(status, 200, result)
            self.assertEqual(len(MockOllama.requests), 2)
            self.assertEqual(MockOllama.requests[0]["format"]["type"], "object")
            self.assertFalse(MockOllama.requests[0]["think"])
            self.assertIn("metadata.hashtags", MockOllama.requests[1]["messages"][0]["content"])
            MockOllama.chat_queue = [invalid, invalid]
            status, result = self.call(route + "/package", {"ai_provider": "auto"}, "POST")
            self.assertEqual(status, 503, result)
            self.assertIn("metadata.hashtags", result["detail"])
            self.assertIn("local:", result["detail"])
            self.assertIn("groq:", result["detail"])
        finally:
            MockOllama.models = []
            MockOllama.chat = None
            MockOllama.chat_queue = []

    def test_camera_regeneration_changes_only_camera_and_supports_restore(self):
        project, folder, route = self.project(duration=18)
        before = project['package']['visual_beats']
        self.assertEqual(self.call(route + '/camera-plan', {'ai_provider': 'local'}, 'POST')[0], 400)
        project['analysis']['result'] = {'image_dimensions': {'width': 640, 'height': 480}, 'regions': [
            {'id': 'figure', 'label': 'Synthetic figure', 'x': .3, 'y': .2, 'width': .4, 'height': .6, 'anchor_x': .5, 'anchor_y': .4, 'kind': 'object', 'keywords': ['figure']},
            {'id': 'object', 'label': 'Orange object', 'x': .35, 'y': .5, 'width': .1, 'height': .1, 'anchor_x': .4, 'anchor_y': .55, 'kind': 'object', 'keywords': ['orange']},
        ]}
        project['captions']['words'] = [{'word': 'figure' if i < 18 else 'orange', 'start': i * .5, 'end': i * .5 + .4} for i in range(36)]
        project['captions']['cues'] = [{'start': i * 3, 'end': (i + 1) * 3, 'text': 'figure' if i < 3 else 'orange'} for i in range(6)]
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, detailed = self.call(route + '/camera-plan', {'ai_provider': 'local', 'camera_pacing': 'detailed'}, 'POST')
        self.assertEqual(status, 200, detailed)
        self.assertGreaterEqual(len(detailed['package']['visual_beats']), 5)
        self.assertEqual(detailed['package']['script'], project['package']['script'])
        self.assertEqual(detailed['captions'], project['captions'])
        self.assertEqual(detailed['editing_settings']['camera_pacing'], 'detailed')
        self.assertIsNone(detailed['render'])
        self.assertEqual((folder / 'final.mp4').read_bytes(), b'previous-valid-export-sentinel')
        status, restored = self.call(route + '/camera-plan/restore', {}, 'POST')
        self.assertEqual(status, 200, restored)
        self.assertEqual(restored['package']['visual_beats'], before)
        self.assertEqual(restored['captions'], project['captions'])
        status, redone = self.call(route + '/camera-plan/restore', {}, 'POST')
        self.assertEqual(status, 200, redone)
        self.assertEqual(redone['package']['visual_beats'], detailed['package']['visual_beats'])
        self.assertEqual(self.call(route + '/camera-plan', {'camera_pacing': 'invalid'}, 'POST')[0], 400)

    def test_openai_camera_director_uses_quality_feedback_and_keeps_better_plan(self):
        project, folder, route = self.project(duration=18)
        Image.new('RGB', (1655, 2407), (80, 120, 160)).save(folder / 'image.png')
        project['analysis']['result'] = {'image_dimensions': {'width': 1655, 'height': 2407}, 'regions': [
            {'id': 'region-overview', 'label': 'Overview', 'anchor_x': .5, 'anchor_y': .5, 'kind': 'composition'},
            {'id': 'figure', 'label': 'Figure', 'x': .35, 'y': .15, 'width': .3, 'height': .5, 'anchor_x': .5, 'anchor_y': .3, 'kind': 'object'},
            {'id': 'boat', 'label': 'Boat', 'x': .1, 'y': .75, 'width': .1, 'height': .1, 'anchor_x': .15, 'anchor_y': .8, 'kind': 'object'},
        ]}
        project['captions']['words'] = [{'word': 'figure' if i % 12 < 6 else 'boat', 'start': i * .5, 'end': i * .5 + .4} for i in range(36)]
        project['captions']['cues'] = [{'start': i * 3, 'end': (i + 1) * 3, 'text': 'figure' if i % 2 == 0 else 'boat'} for i in range(6)]
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        def response(shots):
            return (200, {'status': 'completed', 'model': 'gpt-6-luna', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps({'shots': shots})}]}]})
        initial = [{'start_seconds': i * 3, 'end_seconds': (i + 1) * 3, 'region_id': 'region-overview', 'from_region_id': 'region-overview', 'shot_size': 'wide', 'motion': 'slow_push', 'transition': 'continuous', 'reason': 'Context.'} for i in range(6)]
        revised = [{**shot, 'region_id': 'figure' if i % 2 == 0 else 'boat', 'from_region_id': 'figure' if i == 0 or i % 2 else 'boat',
                    'shot_size': 'close', 'motion': 'guided_pan' if i and i != 3 else 'micro_push', 'transition': 'hard_cut' if i == 3 else 'continuous',
                    'reason': 'Follow the relationship between the named details.'} for i, shot in enumerate(initial)]
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-camera-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [response(initial), response(revised)]
            status, result = self.call(route + '/camera-plan', {'ai_provider': 'openai', 'camera_pacing': 'detailed'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(len(MockOllama.openai_requests), 2)
            self.assertIn('REVIEW OF THE PREVIOUS PLAN', MockOllama.openai_requests[1]['input'][0]['content'][0]['text'])
            self.assertEqual(result['editing_report']['director_source'], 'openai-multimodal')
            self.assertEqual(result['editing_report']['duplicate_framings'], 0)
            self.assertTrue(result['editing_report']['quality_passed'], result['editing_report'])
            self.assertEqual(result['editing_report']['cuts'], 1)
            self.assertIn('guided_pan', result['editing_report']['motion_counts'])
            self.assertEqual(result['package']['script'], project['package']['script'])
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def camera_timing_fixture(self, spoken_end):
        project, folder, route = self.project(duration=18)
        Image.new('RGB', (1655, 2407), (80, 120, 160)).save(folder / 'image.png')
        project['analysis']['result'] = {'image_dimensions': {'width': 1655, 'height': 2407}, 'regions': [
            {'id': 'region-overview', 'label': 'Overview', 'anchor_x': .5, 'anchor_y': .5, 'kind': 'composition'},
            {'id': 'figure', 'label': 'Figure', 'x': .35, 'y': .15, 'width': .3, 'height': .5, 'anchor_x': .5, 'anchor_y': .3, 'kind': 'object'},
            {'id': 'boat', 'label': 'Boat', 'x': .1, 'y': .75, 'width': .1, 'height': .1, 'anchor_x': .15, 'anchor_y': .8, 'kind': 'object'},
        ]}
        project['captions']['words'] = [{'word': 'figure' if i % 12 < 6 else 'boat', 'start': i * .5, 'end': i * .5 + .4} for i in range(36)]
        project['captions']['words'][-1]['end'] = spoken_end
        project['captions']['cues'] = [{'start': i * 3, 'end': (i + 1) * 3, 'text': 'figure' if i % 2 == 0 else 'boat'} for i in range(6)]
        project['captions']['cues'][-1]['end'] = spoken_end
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        shots = [{'start_seconds': i * 3, 'end_seconds': (i + 1) * 3,
                  'region_id': 'figure' if i % 2 == 0 else 'boat',
                  'from_region_id': 'figure' if i == 0 or i % 2 else 'boat',
                  'shot_size': 'close', 'motion': 'guided_pan' if i and i != 3 else 'micro_push',
                  'transition': 'hard_cut' if i == 3 else 'continuous',
                  'reason': 'Follow the relationship between the named details.'} for i in range(6)]
        shots[-1]['end_seconds'] = 17.58
        return project, folder, route, shots

    def test_openai_camera_tail_is_normalized_before_validation_and_persisting_direction(self):
        project, folder, route, shots = self.camera_timing_fixture(spoken_end=17.58)
        captions_before = (folder / 'captions.srt').read_bytes()
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-camera-tail-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            # A second copy allows a legitimate editorial QA review, but no
            # schema repair is needed for a verified .42s silent audio tail.
            MockOllama.openai_queue = [self.ai_json({'shots': shots}) for _ in range(2)]
            status, result = self.call(route + '/camera-plan', {'ai_provider': 'openai', 'camera_pacing': 'detailed'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['editing_report']['director_source'], 'openai-multimodal')
            self.assertEqual(result['editorial_direction']['source'], 'openai-multimodal')
            self.assertIsNone(result.get('editing_warning'))
            self.assertGreaterEqual(len(MockOllama.openai_requests), 1)
            self.assertLessEqual(len(MockOllama.openai_requests), 2)
            for index, request in enumerate(MockOllama.openai_requests):
                prompt = request['input'][0]['content'][0]['text']
                self.assertNotIn('Your previous response was rejected', prompt)
                if index:
                    self.assertIn('REVIEW OF THE PREVIOUS PLAN', prompt)
            # The engine itself also extends the last shot. Inspecting its
            # saved input proves the server normalized the returned AI object,
            # rather than merely relaxing validation or relying on that repair.
            direction = json.loads((folder / 'editorial-input.json').read_text(encoding='utf8'))['director_plan']
            expected = json.loads(json.dumps(shots))
            expected[-1]['end_seconds'] = 18
            self.assertEqual(direction['shots'], expected)
            self.assertEqual(result['package']['visual_beats'][-1]['end_seconds'], 18)
            self.assertEqual(result['package']['script'], project['package']['script'])
            self.assertEqual(result['captions'], project['captions'])
            self.assertEqual((folder / 'captions.srt').read_bytes(), captions_before)
            self.assertEqual((folder / 'final.mp4').read_bytes(), b'previous-valid-export-sentinel')
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_openai_camera_cannot_treat_a_missing_spoken_ending_as_silence(self):
        project, folder, route, shots = self.camera_timing_fixture(spoken_end=17.9)
        captions_before = (folder / 'captions.srt').read_bytes()
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-camera-missing-tail-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_json({'shots': shots}) for _ in range(2)]
            status, result = self.call(route + '/camera-plan', {'ai_provider': 'openai', 'camera_pacing': 'detailed'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(len(MockOllama.openai_requests), 2)
            repair_prompt = MockOllama.openai_requests[1]['input'][0]['content'][0]['text']
            self.assertIn('Your previous response was rejected', repair_prompt)
            self.assertIn('shots must cover the full narration duration', repair_prompt)
            self.assertEqual(result['editing_report']['director_source'], 'local-fallback')
            self.assertEqual(result['editorial_direction']['source'], 'local-fallback')
            self.assertIn('shots must cover the full narration duration', result['editing_warning'])
            self.assertIsNone(json.loads((folder / 'editorial-input.json').read_text(encoding='utf8'))['director_plan'])
            self.assertEqual(result['package']['visual_beats'][-1]['end_seconds'], 18)
            self.assertEqual(result['package']['script'], project['package']['script'])
            self.assertEqual(result['captions'], project['captions'])
            self.assertEqual((folder / 'captions.srt').read_bytes(), captions_before)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_long_manual_captions_render_as_compact_phrases_without_editing_srt(self):
        _, folder, route = self.project(duration=4)
        text = 'On this terrace three women share a moment above the beautiful turquoise Mediterranean sea.'
        srt = '1\n00:00:00,050 --> 00:00:03,900\n' + text + '\n'
        self.assertEqual(self.call(route + '/captions', {'srt_content': srt}, 'PUT')[0], 200)
        status, result = self.call(route + '/render', {'burn_captions': True, 'render_profile': 'preview', 'caption_size': 'xlarge', 'use_music': False, 'add_outro': False}, 'POST')
        self.assertEqual(status, 200, result)
        self.assertEqual((folder / 'captions.srt').read_text(), srt)
        ass = (folder / 'captions.ass').read_text(encoding='utf8')
        self.assertTrue(ass.startswith('[Script Info]\n'))
        displayed = [line.split(',', 9)[-1] for line in ass.splitlines() if line.startswith('Dialogue:')]
        self.assertGreater(len(displayed), 1)
        phrases = [re.sub(r'\{[^}]*\}', '', line).replace('\\N', ' ') for line in displayed]
        self.assertTrue(all(len(phrase.split()) <= 3 for phrase in phrases), phrases)
        self.assertTrue(all(line.count('\\N') <= 1 for line in displayed))
        self.assertEqual(' '.join(phrases), text)
        self.assertNotIn('\\c&H005BD7FF&', ass)  # Manual cue timing cannot claim exact active words.

    def ai_effect_fixture(self):
        from PIL import ImageDraw
        project, folder, route = self.project(duration=18)
        image = Image.new('RGB', (640, 480), (40, 80, 120))
        ImageDraw.Draw(image).ellipse((230, 100, 410, 380), fill=(220, 110, 45))
        image.save(folder / 'image.png')
        project['analysis']['result'] = {'image_dimensions': {'width': 640, 'height': 480}, 'regions': [
            {'id': 'ornament', 'label': 'Orange ornament', 'x': .31, 'y': .15, 'width': .38, 'height': .70, 'anchor_x': .5, 'anchor_y': .5, 'kind': 'object'}]}
        project['captions']['words'] = []
        project['captions']['cues'] = [{'start': 0, 'end': 3, 'text': 'Look at this scene.'}, {'start': 3, 'end': 6, 'text': 'The orange ornament'}, {'start': 6, 'end': 18, 'text': 'draws our attention to the center of the painting.'}]
        project['package']['visual_beats'] = [{'start_seconds': 0, 'end_seconds': 18, 'x': .5, 'y': .5, 'zoom': 1, 'edit_instruction': 'ambient_drift', 'transition': 'continuous'}]
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        candidate = {'region_id': 'ornament', 'object_label': 'Orange ornament', 'start_seconds': 3, 'end_seconds': 6,
                     'narration_excerpt': 'The orange ornament', 'reason': 'Isolate the named colored ornament for emphasis.', 'look': 'gentle',
                     'selection_box': {'x': .34, 'y': .17, 'width': .32, 'height': .66},
                     'positive_points': [{'x': .5, 'y': .5}], 'negative_points': [{'x': .35, 'y': .18}]}
        return project, folder, route, candidate

    @staticmethod
    def ai_json(value):
        return (200, {'status': 'completed', 'model': 'gpt-6-luna', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(value)}]}]})

    @classmethod
    def ai_stream(cls, value, sent=None, finish=None, completed=True):
        chunks = [
            {'event': {'type': 'response.created', 'response': {'status': 'in_progress'}}},
            # A valid object in a delta is still provisional until response.completed.
            {'event': {'type': 'response.output_text.delta', 'delta': json.dumps(value)}, 'sent': sent},
        ]
        if completed:
            chunks.append({'event': {'type': 'response.completed', 'response': cls.ai_json(value)[1]}, 'wait_for': finish})
        return (200, {'__sse__': chunks})

    def saved_generation_fixture(self):
        project, folder, route = self.project()
        (folder / 'package.json').write_text(json.dumps(project['package']), encoding='utf8')
        (folder / 'edit-plan.json').write_text(json.dumps(project['package']['visual_beats']), encoding='utf8')
        draft = {'draft': {'script': 'Unsaved editor recovery copy remains available.'}, 'history': []}
        self.assertEqual(self.call(route + '/draft', draft, 'PUT')[0], 200)
        before = {name: (folder / name).read_bytes() for name in [
            'project.json', 'package.json', 'edit-plan.json', 'captions.srt', 'final.mp4', 'editor-draft.json']}
        return project, folder, route, before

    def assert_generation_files_unchanged(self, folder, before):
        for name, contents in before.items():
            self.assertEqual((folder / name).read_bytes(), contents, name + ' changed before a complete response')

    def wait_for_openai_writing(self, route):
        for _ in range(100):
            status, job = self.call(route + '/job')
            self.assertEqual(status, 200)
            if job and job['state'] == 'running' and 'writing' in job['phase'].lower():
                return job
            time.sleep(.025)
        self.fail('Streaming generation did not expose its writing progress')

    @staticmethod
    def vision_response():
        return {
            'visible_subjects': ['An orange rectangle on a blue background'],
            'composition': 'The rectangle occupies the middle of the image.',
            'palette_and_light': 'Flat orange and blue colors with even lighting.',
            'style_observations': ['Simple geometric shapes'],
            'details_to_verify': [],
            'focal_regions': [{
                'label': 'Orange rectangle', 'x': .3125, 'y': .2083,
                'width': .375, 'height': .5833, 'anchor_x': .5, 'anchor_y': .5,
                'kind': 'object', 'keywords': ['orange', 'rectangle'],
                'reason': 'The colored rectangle is the only foreground object.',
            }],
            'action_regions': [],
        }

    def test_openai_research_has_bounded_vision_output_and_low_reasoning(self):
        _, folder, route = self.project()
        valid = self.vision_response()
        try:
            self.assertEqual(self.call('/api/settings', {
                'openai': 'sk-proj-vision-test-only', 'openai_model': 'gpt-6-luna',
            }, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_stream(valid)]
            status, result = self.call(route + '/research?ai_provider=openai', {}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['analysis']['provider'], 'openai')
            self.assertEqual(result['analysis']['result']['visible_subjects'], valid['visible_subjects'])
            self.assertEqual(len(MockOllama.openai_requests), 1)
            request = MockOllama.openai_requests[0]
            self.assertGreaterEqual(request['max_output_tokens'], 8192,
                                    'Detailed vision needs space for both reasoning and region JSON')
            self.assertLessEqual(request['max_output_tokens'], 32000,
                                 'Vision generation must have a finite output cap')
            self.assertEqual(request['reasoning']['effort'], 'low')
            self.assertTrue(any(part['type'] == 'input_image' for part in request['input'][0]['content']))
            schema = request['text']['format']['schema']['properties']
            self.assertLessEqual(schema['focal_regions']['maxItems'], 18)
            self.assertLessEqual(schema['action_regions']['maxItems'], 6)
            self.assertIsNone(result['package'])
            self.assertIsNone(result['captions'])
            self.assertIsNone(result['render'])
            self.assertTrue((folder / 'research.json').exists())
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_new_analysis_retires_the_old_camera_copy_and_archives_the_previous_script(self):
        project, folder, route = self.project()
        old_beats = project['package']['visual_beats']
        # Everything below was built for the regions of the previous analysis.
        project.update(camera_plan_previous={'beats': old_beats, 'effects': []}, creative_source_beats=old_beats, editorial_source_beats=old_beats,
                       editorial_timeline=[{'start': 0, 'end': 1}], editing_report={'planner': 'manual-edit-v1'}, editorial_direction={'source': 'user-authored'},
                       effects_report={'status': 'complete'}, caption_alignment_warning='A warning about the previous voice alignment.')
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-vision-test-only', 'openai_model': 'gpt-6-luna'}, 'PUT')[0], 200)
            MockOllama.openai_queue = [self.ai_stream(self.vision_response())]
            status, result = self.call(route + '/research?ai_provider=openai', {}, 'POST')
            self.assertEqual(status, 200, result)
            for field in ('package', 'captions', 'render', 'camera_plan_previous', 'creative_source_beats', 'editorial_source_beats',
                          'editorial_timeline', 'editing_report', 'editorial_direction', 'effects_report', 'caption_alignment_warning'):
                self.assertIsNone(result[field], field)
            # A camera planned for other regions can no longer be restored onto a later script.
            self.assertEqual(self.call(route + '/camera-plan/restore', {}, 'POST')[0], 400)
            self.assertEqual(result['package_history'][-1]['package']['script'], project['package']['script'])
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def analysed_project(self):
        """A project whose analysis came through the real research route (mock vision + local engine)."""
        project, folder, route = self.project()
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-vision-test-only', 'openai_model': 'gpt-6-luna'}, 'PUT')[0], 200)
            vision = self.vision_response()
            vision['visible_subjects'] = ['An orange rectangle on a blue background', 'A flat blue field around the rectangle']
            vision['focal_regions'].append({'label': 'Blue field on the left', 'x': .02, 'y': .1, 'width': .25, 'height': .8, 'anchor_x': .14, 'anchor_y': .5,
                                            'kind': 'object', 'keywords': ['blue', 'field'], 'reason': 'An empty blue area beside the rectangle.'})
            MockOllama.openai_queue = [self.ai_stream(vision)]
            status, result = self.call(route + '/research?ai_provider=openai', {}, 'POST')
            self.assertEqual(status, 200, result)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')
        return result, folder, route

    def test_editor_supplies_the_visual_analysis_without_a_vision_model(self):
        _, folder, route = self.project()
        MockOllama.openai_requests = []
        vision = self.vision_response()
        broken = {**vision, 'focal_regions': [{**vision['focal_regions'][0], 'width': 1.5}]}
        status, result = self.call(route + '/research?ai_provider=openai', {'analysis': broken}, 'POST')
        self.assertEqual(status, 422, result)
        self.assertIn('bounding box', result['detail'])
        status, result = self.call(route + '/research?ai_provider=openai', {'analysis': {**vision, 'regions': []}}, 'POST')
        self.assertEqual(status, 400, 'derived regions cannot be supplied')
        status, result = self.call(route + '/research?ai_provider=openai', {'analysis': vision}, 'POST')
        self.assertEqual(status, 200, result)
        self.assertEqual(MockOllama.openai_requests, [], 'no vision request is sent')
        self.assertEqual(result['analysis']['provider'], 'editor')
        self.assertEqual(result['analysis']['result']['visible_subjects'], vision['visible_subjects'])
        # The local engine refines the editor's regions exactly as a model's.
        self.assertTrue(any(region['label'] == vision['focal_regions'][0]['label'] for region in result['analysis']['result']['regions']))
        self.assertTrue((folder / 'research.json').exists())

    def test_editor_corrects_the_analysis_and_keeps_region_ids(self):
        project, folder, route = self.analysed_project()
        ids = {region['label']: region['id'] for region in project['analysis']['result']['regions']}
        self.assertIn('Orange rectangle', ids)
        focal = project['analysis']['result']['focal_regions']
        broken = [{**focal[0], 'width': 1.5}]
        status, result = self.call(route + '/analysis', {'changes': {'focal_regions': broken}, 'dry_run': True}, 'PUT')
        self.assertEqual(status, 200, result)
        self.assertFalse(result['saved'])
        self.assertTrue(any('bounding box' in issue for issue in result['issues']), result)
        status, result = self.call(route + '/analysis', {'changes': {'focal_regions': broken}}, 'PUT')
        self.assertEqual(status, 422, result)
        self.assertEqual(self.call(route + '/analysis', {'changes': {'regions': []}}, 'PUT')[0], 400, 'derived regions cannot be written directly')
        # Seed a package: a correction retires what was built on the old regions but keeps it recoverable.
        saved = json.loads((folder / 'project.json').read_text(encoding='utf8'))
        saved['package'] = {'status': 'draft', 'script': 'Earlier narration.', 'visual_beats': []}
        (folder / 'project.json').write_text(json.dumps(saved), encoding='utf8')
        narrower = [{**focal[0], 'x': .35, 'width': .3}, focal[1],
                    {'label': 'Corner of the rectangle', 'x': .6, 'y': .6, 'width': .08, 'height': .1, 'anchor_x': .64, 'anchor_y': .65,
                     'kind': 'object', 'keywords': ['corner'], 'reason': 'The lower right corner was painted last.'}]
        status, result = self.call(route + '/analysis', {'changes': {'focal_regions': narrower}}, 'PUT')
        self.assertEqual(status, 200, result)
        self.assertTrue(result['saved'])
        self.assertEqual(result['new_labels'], ['Corner of the rectangle'])
        after = {region['label']: region['id'] for region in result['project']['analysis']['result']['regions']}
        self.assertEqual(after['Orange rectangle'], ids['Orange rectangle'], 'an unambiguous label keeps its id')
        self.assertNotIn(after['Corner of the rectangle'], ids.values(), 'a new region never takes an earlier id')
        corrected = next(r for r in result['project']['analysis']['result']['regions'] if r['label'] == 'Orange rectangle')
        self.assertAlmostEqual(corrected['width'], .3, places=2)
        self.assertIsNone(result['project']['package'])
        self.assertEqual(result['project']['package_history'][-1]['package']['script'], 'Earlier narration.')
        self.assertEqual(result['project']['analysis']['editor_corrections'], 1)
        status, sheet = self.call(route + '/analysis/regions.jpg')
        self.assertEqual(status, 200)
        self.assertTrue(sheet.startswith(b'\xff\xd8'), 'the region sheet is a JPEG')

    def editor_story_fixture(self, route):
        status, pack = self.call(route + '/evidence')
        self.assertEqual(status, 200, pack)
        regions = {region['label']: region['region_id'] for region in pack['regions'] if region['box']}
        observations = [claim['claim_id'] for claim in pack['observations']]
        self.assertGreaterEqual(len(observations), 2, pack['observations'])
        rect, field = regions['Orange rectangle'], regions['Blue field on the left']
        hooks = [
            {'id': 'hook-1', 'family': 'detail_reveal', 'text': 'Look at the orange shape in the middle.', 'opening_region_id': rect},
            {'id': 'hook-2', 'family': 'contrast', 'text': 'The blue field is empty on purpose.', 'opening_region_id': field},
            {'id': 'hook-3', 'family': 'viewer_challenge', 'text': 'Find the only warm colour here.', 'opening_region_id': rect},
        ]
        for hook in hooks:
            hook.update(promise='Show what the orange shape does to the blue field.', claim_ids=observations[:2],
                        payoff='The warm rectangle is the only thing the eye can rest on.', payoff_claim_ids=observations[:1],
                        scores={'specificity': 3, 'curiosity': 3, 'evidence': 4, 'payoff': 3}, rationale='A synthetic test hook.')
        brief = {'central_question': 'Why does the eye stay on the orange shape?', 'insight': 'The warm shape is the only resting point in a cold field.',
                 'recommended_id': 'hook-1', 'hooks': hooks}
        filler = 'Flat.'
        texts = [('hook', 'Look at the orange shape in the middle.', rect),
                 ('reward', 'It is the only warm colour in the whole image. ' + filler, rect),
                 ('detail', 'Now look left. The blue field is empty and very calm. ' + filler, field),
                 ('detail', 'The orange rectangle sits a little to the right of the centre line. ' + filler, rect),
                 ('turn', 'But the blue is not a background. It is a field of the same weight, so the shape seems to float in front of it.', field),
                 ('payoff', 'The eye rests on the rectangle because nothing else offers warmth. Look back at the middle.', rect)]
        beats = [{'role': role, 'excerpt': excerpt, 'region_id': region, 'claim_ids': observations[:1]} for role, excerpt, region in texts]
        return brief, {'title': 'Why the eye stays on the orange shape', 'beats': beats}

    def test_editor_written_story_passes_the_same_validators_without_ai(self):
        project, folder, route = self.analysed_project()
        brief, script = self.editor_story_fixture(route)
        # The narration needs a current brief first.
        self.assertEqual(self.call(route + '/story/script', script, 'PUT')[0], 409)
        status, result = self.call(route + '/story/brief', {'brief': {**brief, 'hooks': brief['hooks'][:2]}}, 'PUT')
        self.assertEqual(status, 422, result)
        self.assertFalse(result['saved'])
        self.assertIn('exactly three hooks', ' '.join(result['issues']))
        status, result = self.call(route + '/story/brief?dry_run=1', {'brief': brief}, 'PUT')
        self.assertEqual(status, 200, result)
        self.assertEqual(result['issues'], [], result)
        self.assertNotIn('project', result, 'a dry run saves nothing')
        self.assertIsNone(json.loads((folder / 'project.json').read_text(encoding='utf8')).get('story'))
        status, result = self.call(route + '/story/brief', {'brief': brief, 'selected_hook_id': 'hook-1'}, 'PUT')
        self.assertEqual(status, 200, result)
        story = result['project']['story']
        self.assertEqual((story['provider'], story['selected_hook_id']), ('editor', 'hook-1'))
        self.assertEqual(self.call(route + '/story/brief', {'brief': brief, 'extra': 1}, 'PUT')[0], 400, 'unknown fields are refused')
        # A narration without its turn is refused with the validator's reason and changes nothing.
        no_turn = {**script, 'beats': [b for b in script['beats'] if b['role'] != 'turn']}
        status, result = self.call(route + '/story/script', no_turn, 'PUT')
        self.assertEqual(status, 422, result)
        self.assertTrue(any('turn' in issue for issue in result['issues']), result['issues'])
        self.assertIsNone(json.loads((folder / 'project.json').read_text(encoding='utf8')).get('package'))
        status, result = self.call(route + '/story/script', {**script, 'dry_run': True}, 'PUT')
        self.assertEqual(status, 200, result)
        self.assertEqual(result['issues'], [], result)
        self.assertGreater(result['turn_position'], .4)
        self.assertEqual([beat['role'] for beat in result['camera']], ['hook', 'reward', 'detail', 'detail', 'turn', 'payoff'])
        self.assertTrue(all('sentences' in beat for beat in result['camera']))
        description = ('Look at the orange shape in the middle of this synthetic artwork by Regression Artist. It is the only warm colour in the image, '
                       'and the blue field beside it is empty and calm. The blue is not a background but a field of the same weight, so the rectangle '
                       'seems to float in front of it. The eye rests on the rectangle because nothing else offers warmth.')
        metadata = {'title': 'Why the eye stays on the orange shape', 'description': description,
                    'title_alternatives': ['Regression Artist hid one warm colour here', 'The blue field is empty on purpose'],
                    'hashtags': ['RegressionArtist', 'ArtHistory', 'Painting']}
        status, result = self.call(route + '/story/script', {**script, 'metadata': metadata}, 'PUT')
        self.assertEqual(status, 200, result)
        package = result['project']['package']
        self.assertEqual(package['provider'], 'editor')
        self.assertEqual(package['script'], ' '.join(b['excerpt'] for b in script['beats']))
        self.assertEqual(len(package['visual_beats']), 6)
        self.assertEqual(package['metadata']['title'], metadata['title'])
        self.assertEqual(package['story']['publishing'], {'status': 'editor'})
        verification = package['story']['verification']
        self.assertTrue(verification['editor_written'])
        self.assertFalse(verification['editor_approved'], 'writing it is not approving it')

    def test_incomplete_openai_research_retries_once_with_bounded_budget_and_preserves_existing_work(self):
        valid = self.vision_response()
        incomplete = {
            **self.ai_json(valid)[1], 'status': 'incomplete',
            'incomplete_details': {'reason': 'max_output_tokens'},
        }
        responses = [
            ('json', (200, incomplete)),
            ('stream', (200, {'__sse__': [
                {'event': {'type': 'response.output_text.delta', 'delta': json.dumps(valid)}},
                {'event': {'type': 'response.incomplete', 'response': incomplete}},
            ]})),
        ]
        try:
            self.assertEqual(self.call('/api/settings', {
                'openai': 'sk-proj-vision-test-only', 'openai_model': 'gpt-6-luna',
            }, 'PUT')[0], 200)
            for response_type, response in responses:
                with self.subTest(response_type=response_type):
                    project, folder, route, before = self.saved_generation_fixture()
                    for name, value in [('research.json', project['research']),
                                        ('analysis-semantic.json', project['analysis']['result'])]:
                        (folder / name).write_text(json.dumps(value), encoding='utf8')
                        before[name] = (folder / name).read_bytes()
                    MockOllama.openai_requests = []
                    MockOllama.openai_queue = [response, (200, incomplete)]
                    status, result = self.call(route + '/research?ai_provider=openai', {}, 'POST')
                    self.assertEqual(status, 503, result)
                    self.assertIn('max_output_tokens', result['detail'])
                    self.assert_generation_files_unchanged(folder, before)
                    self.assertEqual(len(MockOllama.openai_requests), 2,
                                     'A token-limited response gets only one bounded retry')
                    first_budget = MockOllama.openai_requests[0]['max_output_tokens']
                    second_budget = MockOllama.openai_requests[1]['max_output_tokens']
                    self.assertEqual(second_budget, min(16384, first_budget * 2))
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_auto_research_keeps_local_output_budget_separate(self):
        _, _, route = self.project()
        valid = self.vision_response()
        try:
            MockOllama.models = [{'name': os.environ.get('OLLAMA_VISION_MODEL', 'qwen3-vl:4b')}]
            MockOllama.requests = []
            MockOllama.openai_requests = []
            MockOllama.chat_queue = [valid]
            status, result = self.call(route + '/research?ai_provider=auto', {}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['analysis']['provider'], 'local')
            self.assertEqual(len(MockOllama.requests), 1)
            request = MockOllama.requests[0]
            self.assertEqual(request['options']['num_predict'], 6144,
                             'Auto must reserve the larger reasoning allowance for OpenAI only')
            self.assertFalse(request['think'])
            self.assertEqual(MockOllama.openai_requests, [])
        finally:
            MockOllama.models = []
            MockOllama.chat = None
            MockOllama.chat_queue = []

    def test_research_repairs_oversized_local_analysis_once_with_field_feedback(self):
        valid = self.vision_response()
        oversized = [
            ('regions', {'focal_regions': valid['focal_regions'] * 19},
             'focal_regions must be an array of at most 18 regions'),
            ('description', {'composition': 'x' * 601},
             'composition must be text of at most 600 characters'),
        ]
        try:
            MockOllama.models = [{'name': os.environ.get('OLLAMA_VISION_MODEL', 'qwen3-vl:4b')}]
            for field, invalid_fields, feedback in oversized:
                with self.subTest(field=field):
                    _, _, route = self.project()
                    MockOllama.requests = []
                    MockOllama.openai_requests = []
                    MockOllama.chat_queue = [{**valid, **invalid_fields}, valid]
                    status, result = self.call(route + '/research?ai_provider=auto', {}, 'POST')
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result['analysis']['provider'], 'local')
                    self.assertEqual(result['analysis']['result']['composition'], valid['composition'])
                    self.assertEqual(result['analysis']['result']['focal_regions'], valid['focal_regions'])
                    self.assertEqual(len(MockOllama.requests), 2,
                                     'An oversized analysis gets one correction request')
                    self.assertNotIn('Your previous response was rejected:',
                                     MockOllama.requests[0]['messages'][0]['content'])
                    self.assertIn(feedback, MockOllama.requests[1]['messages'][0]['content'])
                    self.assertTrue(all(request['options']['num_predict'] == 6144
                                        for request in MockOllama.requests))
                    self.assertEqual(MockOllama.openai_requests, [])
        finally:
            MockOllama.models = []
            MockOllama.chat = None
            MockOllama.chat_queue = []

    def test_ai_effects_plan_builds_and_reviews_masks_without_changing_camera(self):
        project, folder, route, candidate = self.ai_effect_fixture()
        project['package']['visual_effects'] = [{'id': 'manual-accent', 'start_seconds': 12, 'end_seconds': 13, 'object_label': 'My manual accent', 'mask_filename': 'effect-mask-manual.png'}]
        Image.new('L', (640, 480), 0).save(folder / 'effect-mask-manual.png')
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-effects-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_json({'visual_effects': [candidate]}), self.ai_json({'reviews': [{'index': 1, 'acceptable': True, 'reason': 'The orange ornament is isolated cleanly and visible.'}]})]
            status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['effects_report']['accepted'], 1, result['effects_report'])
            self.assertEqual(result['package']['visual_beats'], project['package']['visual_beats'])
            self.assertEqual(result['captions'], project['captions'])
            self.assertEqual(len(result['package']['visual_effects']), 2)
            self.assertEqual(result['package']['visual_effects'][1]['object_label'], 'My manual accent')
            effect = result['package']['visual_effects'][0]
            self.assertEqual(effect['origin'], 'ai')
            self.assertTrue(effect['ai_review']['accepted'])
            self.assertFalse(effect['snap_camera'])
            self.assertFalse(effect['mask_dirty'])
            self.assertTrue((folder / effect['mask_filename']).is_file())
            self.assertEqual(len(MockOllama.openai_requests), 2)
            self.assertTrue(all(any(content['type'] == 'input_image' for content in request['input'][0]['content']) for request in MockOllama.openai_requests))
            self.assertIn('EXISTING CAMERA', MockOllama.openai_requests[0]['input'][0]['content'][0]['text'])
            self.assertEqual(list(folder.glob('effects-review-*.jpg')), [])
            self.assertEqual(list(folder.glob('effect-request-*.json')), [])
            self.assertEqual((folder / 'final.mp4').read_bytes(), b'previous-valid-export-sentinel')
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_ai_effects_rejected_or_unreviewed_masks_are_omitted(self):
        for review_response in [self.ai_json({'reviews': [{'index': 1, 'acceptable': False, 'reason': 'The selection includes background.'}]}),
                                (402, {'error': {'code': 'insufficient_quota'}})]:
            with self.subTest(review=review_response[0]):
                project, folder, route, candidate = self.ai_effect_fixture()
                try:
                    self.call('/api/settings', {'openai': 'sk-proj-effects-test-only'}, 'PUT')
                    MockOllama.openai_queue = [self.ai_json({'visual_effects': [candidate]}), review_response]
                    status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result['effects_report']['accepted'], 0)
                    self.assertEqual(result['package']['visual_effects'], [])
                    self.assertTrue(result['effects_report']['skipped'])
                    self.assertEqual(list(folder.glob('effect-mask-ai-*.png')), [])
                    self.assertEqual(result['package']['visual_beats'], project['package']['visual_beats'])
                finally:
                    MockOllama.openai_queue = []
                    self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_ai_effects_valid_zero_choice_and_provider_failure_preserve_manual_work(self):
        project, folder, route, candidate = self.ai_effect_fixture()
        manual = {'id': 'my-effect', 'origin': 'manual', 'object_label': 'Manual detail', 'start_seconds': 10, 'end_seconds': 11, 'mask_filename': None}
        project['package']['visual_effects'] = [manual]
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        try:
            self.call('/api/settings', {'openai': 'sk-proj-effects-test-only'}, 'PUT')
            MockOllama.openai_queue = [self.ai_json({'visual_effects': []})]
            status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['effects_report']['status'], 'complete')
            self.assertEqual(result['effects_report']['accepted'], 0)
            self.assertEqual(result['package']['visual_effects'][0]['id'], manual['id'])
            before = result['package']['visual_effects']
            MockOllama.openai_queue = [(402, {'error': {'code': 'insufficient_quota'}})]
            status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['effects_report']['status'], 'unavailable')
            self.assertEqual(result['package']['visual_effects'], before)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_ai_effects_allow_one_repair_and_require_a_second_visual_review(self):
        for acceptable in [True, False]:
            with self.subTest(final_accepted=acceptable):
                project, folder, route, candidate = self.ai_effect_fixture()
                repair = {key: candidate[key] for key in ['selection_box', 'positive_points', 'negative_points']}
                repair['coordinate_space'] = 'source'
                if acceptable:
                    # The proof's detail crop is (180,24)-(460,456) in this 640x480 fixture.
                    # Guidance given in that close-up must map back to the same source object.
                    repair = {'coordinate_space': 'detail_crop',
                              'selection_box': {'x': (.34 - .28125) / .4375, 'y': (.17 - .05) / .9, 'width': .32 / .4375, 'height': .66 / .9},
                              'positive_points': [{'x': .5, 'y': .5}],
                              'negative_points': [{'x': (.35 - .28125) / .4375, 'y': (.18 - .05) / .9}]}
                try:
                    self.call('/api/settings', {'openai': 'sk-proj-effects-test-only'}, 'PUT')
                    MockOllama.openai_requests = []
                    MockOllama.openai_queue = [self.ai_json({'visual_effects': [candidate]}),
                        self.ai_json({'reviews': [{'index': 1, 'acceptable': False, 'reason': 'Remove the adjacent background patch.', 'repair': repair}]}),
                        self.ai_json({'reviews': [{'index': 1, 'acceptable': acceptable, 'reason': 'Clean corrected object.' if acceptable else 'An unwanted patch remains.', 'repair': repair}]})]
                    status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result['effects_report']['accepted'], int(acceptable), result['effects_report'])
                    self.assertEqual(result['effects_report']['repaired'], 1)
                    self.assertEqual(len(MockOllama.openai_requests), 3, 'Repairs must not create an unbounded paid review loop')
                    self.assertIn('FINAL REVIEW AFTER ONE REPAIR', MockOllama.openai_requests[-1]['input'][0]['content'][0]['text'])
                    masks = list(folder.glob('effect-mask-ai-*.png'))
                    self.assertEqual(len(masks), int(acceptable))
                    if acceptable:
                        self.assertTrue(masks[0].name.endswith('-repair.png'))
                        self.assertTrue(result['package']['visual_effects'][0]['ai_review']['accepted'])
                        final = result['package']['visual_effects'][0]
                        self.assertAlmostEqual(final['selection_box']['x'], .34, places=6)
                        self.assertAlmostEqual(final['selection_box']['height'], .66, places=6)
                        self.assertAlmostEqual(final['positive_points'][0]['y'], .5, places=6)
                finally:
                    MockOllama.openai_queue = []
                    self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_camera_and_effects_plan_restore_together_and_skip_offscreen_targets(self):
        project, folder, route, candidate = self.ai_effect_fixture()
        shots = [{'start_seconds': i * 3, 'end_seconds': (i + 1) * 3, 'region_id': 'ornament', 'from_region_id': 'ornament', 'shot_size': 'medium', 'motion': 'ambient_drift', 'transition': 'continuous', 'reason': 'Hold the orange ornament while it is named.'} for i in range(6)]
        try:
            self.call('/api/settings', {'openai': 'sk-proj-effects-test-only'}, 'PUT')
            MockOllama.openai_queue = [self.ai_json({'shots': shots, 'visual_effects': [candidate]}), self.ai_json({'shots': shots, 'visual_effects': [candidate]}), self.ai_json({'reviews': [{'index': 1, 'acceptable': True, 'reason': 'The named orange object is cleanly isolated.'}]})]
            status, result = self.call(route + '/camera-plan', {'ai_provider': 'openai', 'visual_effects_mode': 'auto'}, 'POST')
            self.assertEqual(status, 200, result)
            # Camera QA may request a revised plan; the optional review must be reached.
            self.assertEqual(result['effects_report']['accepted'], 1, result['effects_report'])
            self.assertEqual(result['camera_plan_previous']['effects'], [])
            status, restored = self.call(route + '/camera-plan/restore', {}, 'POST')
            self.assertEqual(status, 200, restored)
            self.assertEqual(restored['package']['visual_effects'], [])
            self.assertEqual(restored['package']['visual_beats'], project['package']['visual_beats'])
            redone = self.call(route + '/camera-plan/restore', {}, 'POST')[1]['package']['visual_effects']
            self.assertEqual([{k: v for k, v in effect.items() if k != 'mask_url'} for effect in redone], [{k: v for k, v in effect.items() if k != 'mask_url'} for effect in result['package']['visual_effects']])
            # Dedicated effects planning must omit a target that the manual camera never shows.
            project['package']['visual_beats'] = [{'start_seconds': 0, 'end_seconds': 18, 'x': .98, 'y': .02, 'zoom': 5, 'edit_instruction': 'ambient_drift'}]
            (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_json({'visual_effects': [candidate]})]
            status, result = self.call(route + '/effects/plan', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['effects_report']['accepted'], 0)
            self.assertIn('not sufficiently visible', result['effects_report']['skipped'][0]['reason'])
            self.assertEqual(len(MockOllama.openai_requests), 1)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_publishing_suggestions_are_provisional_and_saving_preserves_video(self):
        project, folder, route, before = self.saved_generation_fixture()
        copy = {'title': 'The hand that holds the whole story',
                'title_alternatives': ['Why this small gesture matters', 'A closer look at Synthetic artwork'],
                'description': 'One small gesture gives this scene its emotional weight. The narration follows a hand, a face and the space between them.\n\nSynthetic artwork by Regression Artist.',
                'hashtags': ['#RegressionArtist', 'SyntheticArtwork', 'ArtHistory', 'Painting']}
        try:
            self.call('/api/settings', {'openai': 'sk-proj-copy-test-only'}, 'PUT')
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_json(copy)]
            narration = project['package']['script'] + ' This unsaved sentence is context only.'
            status, result = self.call(route + '/metadata/suggestions', {'ai_provider': 'openai', 'script': narration}, 'POST')
            self.assertEqual(status, 200, result)
            self.assert_generation_files_unchanged(folder, before)
            self.assertEqual(result['metadata']['title'], copy['title'])
            self.assertEqual(len(MockOllama.openai_requests), 1)
            prompt = MockOllama.openai_requests[0]['input'][0]['content'][0]['text']
            self.assertIn(narration, prompt)
            self.assertNotIn('input_image', str(MockOllama.openai_requests[0]['input']))
            # User edits can include repeated hashes, Unicode and duplicates.
            result['metadata']['hashtags'] = ['##ArtHistory', 'arthistory', '#SlottMøller', ' #Painting ']
            status, saved = self.call(route + '/metadata', result['metadata'], 'PUT')
            self.assertEqual(status, 200, saved)
            self.assertEqual(saved['package']['metadata']['hashtags'], ['ArtHistory', 'SlottMøller', 'Painting'])
            self.assertEqual({key: value for key, value in saved['package'].items() if key != 'metadata'}, {**project['package'], 'visual_effects': []})
            self.assertEqual(saved['captions'], project['captions'])
            self.assertEqual(saved['render'], project['render'])
            for name in ['edit-plan.json', 'captions.srt', 'final.mp4', 'editor-draft.json']:
                self.assertEqual((folder / name).read_bytes(), before[name], name)
            self.assertEqual(json.loads((folder / 'package.json').read_text(encoding='utf8'))['metadata'], saved['package']['metadata'])
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_publishing_invalid_copy_repairs_once_and_failures_keep_saved_files(self):
        _, folder, route, before = self.saved_generation_fixture()
        invalid = {'title': 'One title', 'title_alternatives': ['One title', 'One title'], 'description': 'A scene.', 'hashtags': ['Viral']}
        try:
            self.call('/api/settings', {'openai': 'sk-proj-copy-test-only'}, 'PUT')
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_json(invalid), self.ai_json(invalid)]
            status, result = self.call(route + '/metadata/suggestions', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 503, result)
            self.assertEqual(len(MockOllama.openai_requests), 2)
            self.assert_generation_files_unchanged(folder, before)
            for change in [{'title': 'x' * 91}, {'description': 'x' * 1201}, {'hashtags': [None]}]:
                status, _ = self.call(route + '/metadata', {**invalid, **change}, 'PUT')
                self.assertEqual(status, 400)
                self.assert_generation_files_unchanged(folder, before)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_openai_streaming_package_progress_commits_only_on_completion(self):
        _, folder, route, before = self.saved_generation_fixture()
        valid = {'script': 'A completed streamed narration about the synthetic painting.',
                 'visual_beats': [{'start_seconds': 0, 'end_seconds': 5}], 'metadata': {'hashtags': []}}
        received, finish = threading.Event(), threading.Event()
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-stream-test-only', 'openai_model': 'gpt-6-luna'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_stream(valid, received, finish)]
            with concurrent.futures.ThreadPoolExecutor() as pool:
                future = pool.submit(self.call, route + '/package', {'ai_provider': 'openai'}, 'POST')
                try:
                    self.assertTrue(received.wait(10), 'The mock stream did not send a text delta')
                    self.wait_for_openai_writing(route)
                    self.assertFalse(future.done(), 'Provisional streaming JSON was accepted as a final package')
                    self.assert_generation_files_unchanged(folder, before)
                finally:
                    finish.set()
                status, result = future.result(timeout=15)
            self.assertEqual(status, 200, result)
            self.assertEqual(result['package']['script'], valid['script'])
            self.assertEqual(json.loads((folder / 'package.json').read_text())['script'], valid['script'])
            self.assertIsNone(result['captions'])
            self.assertIsNone(result['render'])
            self.assertEqual((folder / 'final.mp4').read_bytes(), before['final.mp4'])
            self.assertEqual((folder / 'editor-draft.json').read_bytes(), before['editor-draft.json'])
            self.assertEqual(len(MockOllama.openai_requests), 1)
            request = MockOllama.openai_requests[0]
            self.assertTrue(request['stream'])
            self.assertEqual(request['reasoning']['effort'], 'medium', 'the package is a writing task at the default writing effort')
        finally:
            finish.set()
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_cancelled_openai_stream_preserves_package_captions_export_and_recovery(self):
        _, folder, route, before = self.saved_generation_fixture()
        provisional = {'script': 'This valid JSON object must never replace the approved narration.',
                       'visual_beats': [{'start_seconds': 0, 'end_seconds': 5}]}
        received, finish = threading.Event(), threading.Event()
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-stream-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_stream(provisional, received, finish)]
            with concurrent.futures.ThreadPoolExecutor() as pool:
                future = pool.submit(self.call, route + '/package', {'ai_provider': 'openai'}, 'POST')
                try:
                    self.assertTrue(received.wait(10))
                    self.wait_for_openai_writing(route)
                    self.assertEqual(self.call(route + '/cancel', {}, 'POST')[0], 200)
                    status, result = future.result(timeout=10)
                finally:
                    finish.set()
            self.assertEqual(status, 409, result)
            self.assertIn('cancel', result['detail'].lower())
            self.assertEqual(self.call(route + '/job')[1]['state'], 'cancelled')
            self.assert_generation_files_unchanged(folder, before)
            self.assertEqual(len(MockOllama.openai_requests), 1, 'Cancellation must not start a paid retry')
        finally:
            finish.set()
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_dropped_openai_stream_never_saves_delta_json_or_retries_generation(self):
        _, folder, route, before = self.saved_generation_fixture()
        provisional = {'script': 'This complete JSON delta was followed by a dropped connection.',
                       'visual_beats': [{'start_seconds': 0, 'end_seconds': 5}]}
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-stream-test-only'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [self.ai_stream(provisional, completed=False)]
            status, result = self.call(route + '/package', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 503, result)
            self.assertIn('previous draft', result['detail'].lower())
            self.assert_generation_files_unchanged(folder, before)
            self.assertEqual(len(MockOllama.openai_requests), 1, 'A dropped accepted stream must not trigger another paid generation')
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_openai_package_output_budget_accounts_for_camera_plan_and_video_length(self):
        budgets = []
        try:
            # Low writing effort keeps the base budget under test; the writing model is checked below.
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-budget-test-only', 'openai_model': 'gpt-6-luna', 'openai_writing_model': '', 'openai_writing_effort': 'low'}, 'PUT')[0], 200)
            MockOllama.openai_requests = []
            for seconds, beat_limit in [(5, 2), (600, 207)]:
                project, folder, route = self.project()
                project['requested_seconds'] = seconds
                (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
                valid = {'script': 'A simulated package response with sufficiently many narration words.',
                         'visual_beats': [{'start_seconds': 0, 'end_seconds': seconds}]}
                MockOllama.openai_queue = [self.ai_stream(valid)]
                status, result = self.call(route + '/package', {'ai_provider': 'openai'}, 'POST')
                self.assertEqual(status, 200, result)
                request = MockOllama.openai_requests[-1]
                self.assertTrue(request['stream'])
                self.assertEqual(request['reasoning']['effort'], 'low')
                self.assertTrue(request['text']['format']['strict'])
                beat_schema = request['text']['format']['schema']['properties']['visual_beats']
                self.assertEqual(beat_schema['maxItems'], beat_limit)
                prompt = request['input'][0]['content'][0]['text']
                self.assertIn(f'Return at most {beat_limit} visual_beats', prompt)
                self.assertIn('Keep narration within 10%', prompt)
                self.assertIn('edit_instruction (at most 120 characters)', prompt)
                self.assertIn('focus_label (at most 100 characters)', prompt)
                self.assertIn('without repeating the script in other fields', prompt)
                budgets.append(request['max_output_tokens'])
            self.assertGreaterEqual(budgets[0], 6144, 'A short package still needs room for all required fields')
            self.assertGreaterEqual(budgets[1], 20000, 'Long narration also needs room for its detailed camera plan')
            self.assertGreater(budgets[1], budgets[0])
            self.assertLessEqual(budgets[1], 32000, 'Budget growth must remain bounded')
            self.assertEqual(len(MockOllama.openai_requests), 2)
            # A separate writing model gets its own reasoning effort and a larger allowance for it.
            self.assertEqual(self.call('/api/settings', {'openai_writing_model': 'gpt-6.1-terra', 'openai_writing_effort': 'medium'}, 'PUT')[0], 200)
            self.assertEqual(self.call('/api/settings')[1]['openai_writing_model'], 'gpt-6.1-terra')
            project, folder, route = self.project()
            project['requested_seconds'] = 5
            (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
            MockOllama.openai_queue = [self.ai_stream({'script': 'A simulated package response with sufficiently many narration words.',
                                                       'visual_beats': [{'start_seconds': 0, 'end_seconds': 5}]})]
            status, result = self.call(route + '/package', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            request = MockOllama.openai_requests[-1]
            self.assertEqual(request['model'], 'gpt-6.1-terra')
            self.assertEqual(request['reasoning']['effort'], 'medium')
            self.assertEqual(request['max_output_tokens'], budgets[0] * 2)
            self.assertEqual(self.call('/api/settings', {'openai_writing_effort': 'extreme'}, 'PUT')[0], 400)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': '', 'openai_writing_model': '', 'openai_writing_effort': 'medium'}, 'PUT')

    def test_package_repairs_excess_camera_beats_once_with_explicit_limit(self):
        _, _, route = self.project()
        valid = {
            'script': 'This compact narration describes the synthetic orange rectangle.',
            'visual_beats': [{'start_seconds': 0, 'end_seconds': 5,
                              'focus_label': 'Orange rectangle', 'x': .5, 'y': .5,
                              'zoom': 1.2, 'edit_instruction': 'slow_push'}],
        }
        invalid = {**valid, 'visual_beats': [
            {**valid['visual_beats'][0], 'start_seconds': start, 'end_seconds': end}
            for start, end in [(0, 1), (1, 3), (3, 5)]
        ]}
        try:
            MockOllama.models = [{'name': os.environ.get('OLLAMA_VISION_MODEL', 'qwen3-vl:4b')}]
            MockOllama.requests = []
            MockOllama.chat_queue = [invalid, valid]
            status, result = self.call(route + '/package', {'ai_provider': 'local'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['package']['script'], valid['script'])
            self.assertEqual(len(result['package']['visual_beats']), 1)
            self.assertEqual(len(MockOllama.requests), 2,
                             'Excess camera beats must produce exactly one correction request')
            self.assertEqual(MockOllama.requests[0]['format']['properties']['visual_beats']['maxItems'], 2)
            self.assertIn('visual_beats must contain at most 2 shots',
                          MockOllama.requests[1]['messages'][0]['content'])
        finally:
            MockOllama.models = []
            MockOllama.chat = None
            MockOllama.chat_queue = []

    def test_editor_directives_are_asked_for_once_and_never_fail_the_draft(self):
        _, folder, route = self.project()
        project = json.loads((folder / 'project.json').read_text())
        project['manual_notes'] = 'Ending: "The orange rectangle stays."\nAvoid: masterpiece'
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        beat = {'start_seconds': 0, 'end_seconds': 5, 'focus_label': 'Orange rectangle', 'x': .5, 'y': .5,
                'zoom': 1.2, 'edit_instruction': 'slow_push'}
        misses = {'script': 'This compact narration describes the synthetic orange rectangle.', 'visual_beats': [beat]}
        meets = {**misses, 'script': 'This compact narration describes the synthetic shape. The orange rectangle stays.'}
        avoided = {**misses, 'script': 'This masterpiece describes the synthetic orange rectangle.'}
        ending = 'Ending: "The orange rectangle stays."'
        try:
            MockOllama.models = [{'name': os.environ.get('OLLAMA_VISION_MODEL', 'qwen3-vl:4b')}]
            # Missed twice: the valid draft is kept and the missed ending is reported to the editor.
            MockOllama.requests, MockOllama.chat_queue = [], [misses, misses]
            status, result = self.call(route + '/package', {'ai_provider': 'local'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(len(MockOllama.requests), 2, 'A missed directive is asked for exactly once more')
            self.assertIn("missed the editor's requirements", MockOllama.requests[1]['messages'][0]['content'])
            self.assertEqual(result['package']['script'], misses['script'])
            self.assertEqual(result['editorial_directives']['report']['script_unmet'], [ending])
            # Met on the repair request.
            MockOllama.requests, MockOllama.chat_queue = [], [misses, meets]
            status, result = self.call(route + '/package', {'ai_provider': 'local'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['package']['script'], meets['script'])
            self.assertEqual(result['editorial_directives']['report']['script_unmet'], [])
            # A repair that breaks a required check keeps the earlier valid draft.
            MockOllama.requests, MockOllama.chat_queue = [], [misses, avoided]
            status, result = self.call(route + '/package', {'ai_provider': 'local'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['package']['script'], misses['script'])
            self.assertEqual(len(MockOllama.requests), 2)
            # Avoided words stay required: two drafts using them fail and preserve the saved package.
            before = json.loads((folder / 'project.json').read_text())['package']
            MockOllama.requests, MockOllama.chat_queue = [], [avoided, avoided]
            status, result = self.call(route + '/package', {'ai_provider': 'local'}, 'POST')
            self.assertEqual(status, 503, result)
            self.assertIn('avoid "masterpiece"', result['detail'])
            self.assertEqual(json.loads((folder / 'project.json').read_text())['package'], before)
        finally:
            MockOllama.models = []
            MockOllama.chat = None
            MockOllama.chat_queue = []

    def test_openai_generation_retry_billing_and_draft_preservation(self):
        _, folder, route = self.project()
        secret = 'sk-proj-fake-integration-only'
        valid = {"script": "This is a simulated narration with enough words.", "visual_beats": [{"start_seconds": 0, "end_seconds": 5}], "metadata": {"hashtags": []}}
        def response(value):
            return (200, {"status": "completed", "model": "gpt-6-luna", "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(value)}]}]})
        try:
            self.assertEqual(self.call('/api/settings', {'openai': secret, 'openai_model': 'gpt-6-luna'}, 'PUT')[0], 200)
            status, settings = self.call('/api/settings')
            self.assertTrue(settings['openai_configured'])
            self.assertNotIn(secret, json.dumps(settings))
            self.assertNotIn(secret, (self.data / 'settings.json').read_text())
            self.assertEqual(self.call('/api/ai/openai/check', {}, 'POST')[0], 200)
            MockOllama.openai_requests = []
            MockOllama.openai_queue = [response({**valid, 'metadata': {'hashtags': 'invalid'}}), response(valid)]
            status, result = self.call(route + '/package', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertEqual(result['ai_settings']['provider'], 'openai')
            self.assertEqual(len(MockOllama.openai_requests), 2)
            first = MockOllama.openai_requests[0]
            self.assertTrue(first['text']['format']['strict'])
            self.assertFalse(first['store'])
            self.assertIn('metadata.hashtags', MockOllama.openai_requests[1]['input'][0]['content'][0]['text'])
            before = json.loads((folder / 'project.json').read_text())['package']
            MockOllama.openai_queue = [(429, {'error': {'code': 'insufficient_quota', 'message': secret}})]
            status, result = self.call(route + '/package', {'ai_provider': 'openai'}, 'POST')
            self.assertEqual(status, 503, result)
            self.assertIn('credit', result['detail'])
            self.assertNotIn(secret, json.dumps(result))
            self.assertEqual(json.loads((folder / 'project.json').read_text())['package'], before)
            self.assertEqual(len(MockOllama.openai_requests), 3)
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_ai_schema_validation_and_explicit_factual_approval(self):
        _, folder, route = self.project()
        before = json.loads((folder / "project.json").read_text())["package"]
        MockOllama.models = [{"name": os.environ.get("OLLAMA_VISION_MODEL", "qwen3-vl:4b")}]
        valid = {"script": "This is a valid script from a simulated AI response.", "visual_beats": [{"start_seconds": 0, "end_seconds": 5, "x": .5, "y": .5, "zoom": 1.4}], "metadata": {"title": "Synthetic title", "hashtags": []}}
        try:
            MockOllama.chat = {**valid, "metadata": {"hashtags": "invalid non-array"}}
            self.assertGreaterEqual(self.call(route + "/package", {"ai_provider": "local"}, "POST")[0], 400)
            self.assertEqual(json.loads((folder / "project.json").read_text())["package"], before)
            MockOllama.chat = valid
            status, result = self.call(route + "/package", {"ai_provider": "local"}, "POST")
            self.assertEqual(status, 200, result)
            self.assertEqual(result["package"]["provider"], "local")
            self.assertTrue(result["package"]["source_review_required"])
            self.assertEqual(self.call(route + "/package", {"script": valid["script"]}, "PUT")[0], 400)
            self.assertEqual(self.call(route + "/package", {"script": valid["script"], "sources_reviewed": True}, "PUT")[0], 200)
        finally:
            MockOllama.models = []
            MockOllama.chat = None

    def test_settings_and_script_invalidate_downloads(self):
        _, folder, route = self.project()
        status, result = self.call(route, {"artist": "Changed Artist", "format": "horizontal"}, "PUT")
        self.assertEqual(status, 200)
        self.assertIsNone(result["analysis"])
        self.assertIsNone(result["package"])
        self.assertIsNone(result["files"]["video"])
        self.assertEqual(self.call(route + "/files/final.mp4")[0], 404)
        self.assertTrue((folder / "final.mp4").exists())
        _, _, route = self.project()
        status, result = self.call(route + "/package", {"script": "A changed narration that invalidates the previous subtitles."}, "PUT")
        self.assertEqual(status, 200)
        self.assertIsNone(result["files"]["captions"])
        self.assertIsNone(result["files"]["video"])

    def test_repeated_pullbacks_export_without_freezing_or_rewriting_manual_shots(self):
        project, folder, route = self.project(duration=2)
        project['editing_report'] = {'planner': 'manual-edit-v1'}
        project['editing_settings'] = {'sync_mode': 'keep_original'}
        beats = [
            {'start_seconds': 0, 'end_seconds': .4, 'x': .55, 'y': .55, 'zoom': 1.18, 'edit_instruction': 'slow_push'},
            {'start_seconds': .4, 'end_seconds': 1, 'x': .5, 'y': .5, 'zoom': 1, 'edit_instruction': 'slow_pullback', 'transition': 'continuous'},
            {'start_seconds': 1, 'end_seconds': 2, 'x': .5, 'y': .5, 'zoom': 1, 'edit_instruction': 'slow_pullback', 'transition': 'continuous'},
        ]
        project['package']['visual_beats'] = beats
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, result = self.call(route + '/render', {'add_outro': False, 'render_profile': 'preview', 'edit_sync_mode': 'keep_original'}, 'POST')
        self.assertEqual(status, 200, result)
        qa = result['render']['camera_quality']
        self.assertTrue(qa['quality_passed'])
        self.assertEqual(qa['engine'], 'opencv-subpixel-camera-v5')
        self.assertEqual(qa['failure_reasons'], [])
        self.assertEqual(qa['authored_shots'], 3)
        self.assertEqual(qa['render_motion_spans'], 2)
        self.assertLessEqual(qa['longest_static_seconds'], .8)
        self.assertEqual(result['package']['visual_beats'], beats)

    def test_render_keeps_saved_camera_pacing_and_effect_planning_choices(self):
        project, folder, route = self.project(duration=2)
        project['editing_report'] = {'planner': 'manual-edit-v1'}
        project['editing_settings'] = {'sync_mode': 'keep_original', 'quality': 'balanced', 'camera_pacing': 'calm',
                                       'visual_effects_mode': 'off', 'manual_override': True}
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, result = self.call(route + '/render', {'add_outro': False, 'render_profile': 'preview', 'edit_sync_mode': 'keep_original'}, 'POST')
        self.assertEqual(status, 200, result)
        # Exporting must not reset the choices the next camera replan would use,
        # or "Keep existing effects" silently turns back into paid AI planning.
        settings = result['editing_settings']
        self.assertEqual(settings['camera_pacing'], 'calm')
        self.assertEqual(settings['visual_effects_mode'], 'off')
        self.assertIs(settings['manual_override'], True)
        self.assertEqual(settings['sync_mode'], 'keep_original')
        self.assertEqual(settings['quality'], 'balanced')

    def test_genuine_camera_qa_failure_explains_reason_and_preserves_export(self):
        project, folder, route = self.project(duration=2)
        project['editing_report'] = {'planner': 'manual-edit-v1'}
        project['editing_settings'] = {'sync_mode': 'keep_original'}
        # An unmarked jump to a second opening hook is genuinely discontinuous.
        project['package']['visual_beats'] = [
            {'start_seconds': 0, 'end_seconds': 1, 'x': .2, 'y': .5, 'zoom': 2, 'edit_instruction': 'slow_push'},
            {'start_seconds': 1, 'end_seconds': 2, 'x': .8, 'y': .5, 'zoom': 2, 'hook_x': .8, 'hook_y': .5, 'hook_zoom': 3, 'edit_instruction': 'hook_reveal', 'transition': 'continuous'},
        ]
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        before = (folder / 'final.mp4').read_bytes()
        status, result = self.call(route + '/render', {'add_outro': False, 'render_profile': 'preview', 'edit_sync_mode': 'keep_original'}, 'POST')
        self.assertEqual(status, 422, result)
        self.assertIn('previous export is preserved', result['detail'])
        check = json.loads((folder / 'camera-last-check.json').read_text(encoding='utf8'))
        self.assertFalse(check['quality_passed'])
        self.assertTrue(check['failure_reasons'])
        self.assertIn(check['failure_reasons'][0], result['detail'])
        self.assertEqual((folder / 'final.mp4').read_bytes(), before)
        self.assertEqual(list(folder.glob('camera-*.mp4')), [])
        self.assertEqual(list(folder.glob('render-*.mp4')), [])

    def test_failed_render_preserves_previous_export(self):
        _, folder, route = self.project()
        previous = (folder / "final.mp4").read_bytes()
        (folder / "image.png").write_bytes(b"invalid image")
        self.assertGreaterEqual(self.call(route + "/render", {"add_outro": False, "render_profile": "preview"}, "POST")[0], 400)
        self.assertEqual((folder / "final.mp4").read_bytes(), previous)
        self.assertEqual(list(folder.glob("render-*.mp4")), [])

    def test_concurrent_mutation_is_blocked_and_cancel_preserves_export(self):
        _, folder, route = self.project(duration=60)
        previous = hashlib.sha256((folder / "final.mp4").read_bytes()).hexdigest()
        with concurrent.futures.ThreadPoolExecutor() as pool:
            future = pool.submit(self.call, route + "/render", {"add_outro": False, "render_profile": "preview"}, "POST")
            for _ in range(100):
                _, job = self.call(route + "/job")
                if job and job["state"] == "running" and "Rendering camera" in job["phase"]:
                    break
                time.sleep(.05)
            else:
                self.fail("Render never reached its cancellable camera stage")
            self.assertEqual(self.call(route, method="DELETE")[0], 409)
            self.assertEqual(self.call(route + "/cancel", {}, "POST")[0], 200)
            self.assertEqual(future.result(timeout=30)[0], 409)
        self.assertEqual(hashlib.sha256((folder / "final.mp4").read_bytes()).hexdigest(), previous)
        self.assertEqual(list(folder.glob("render-*.mp4")), [])

    def reel_upload(self, route, image_bytes, fields):
        boundary = "studio-reel-upload"
        parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode() for name, value in fields.items()]
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="painting.png"\r\nContent-Type: image/png\r\n\r\n'.encode() + image_bytes + b'\r\n')
        request = urllib.request.Request(self.base + route + "/reel/paintings", b"".join(parts) + f'--{boundary}--\r\n'.encode(), method="POST",
                                         headers={"X-Studio-Token": self.token, "Content-Type": "multipart/form-data; boundary=" + boundary})
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_artist_reel_adds_a_painting_and_exports_each_painting_with_its_own_camera(self):
        project, folder, route = self.project(duration=3)
        second = Image.new("RGB", (480, 640), (30, 150, 60))
        second.paste((150, 40, 160), (120, 160, 360, 480))
        import io as _io
        buffer = _io.BytesIO(); second.save(buffer, format="PNG")
        try:
            self.assertEqual(self.call('/api/settings', {'openai': 'sk-proj-vision-test-only', 'openai_model': 'gpt-6-luna'}, 'PUT')[0], 200)
            MockOllama.openai_queue = [self.ai_stream(self.vision_response())]
            status, analyzed = self.call(route + '/research?ai_provider=openai', {}, 'POST')
            self.assertEqual(status, 200, analyzed)
            self.assertEqual(analyzed['reel'], {'limit': 4, 'main': {'id': 'p1', 'title': 'Synthetic artwork', 'region_count': len(analyzed['analysis']['result']['regions'])}, 'paintings': []})
            main_proxy = (folder / 'ai-vision-proxy.jpg').read_bytes()
            status, refused = self.reel_upload(route, buffer.getvalue(), {"title": "Second painting", "year": "1566"})
            self.assertEqual(status, 400, refused)
            self.assertIn('Confirm that you may use this image', refused['detail'])
            MockOllama.openai_queue = [self.ai_stream(self.vision_response())]
            status, result = self.reel_upload(route, buffer.getvalue(), {"title": "Second painting", "year": "1566", "rights_confirmed": "true", "ai_provider": "openai"})
            self.assertEqual(status, 200, result)
            painting = result['reel']['paintings'][0]
            self.assertEqual((painting['id'], painting['title'], painting['year'], painting['provider']), ('p2', 'Second painting', '1566', 'openai'))
            self.assertTrue(painting['regions'] and all(region['id'].startswith('p2:') for region in painting['regions']))
            self.assertNotIn('paintings', json.dumps(result['reel']['main']))
            self.assertNotIn('visible_subjects', json.dumps(result['reel']))
            self.assertIsNone(result['package'])
            self.assertEqual(result['package_history'][-1]['package']['script'], project['package']['script'])
            stored = json.loads((folder / 'project.json').read_text(encoding='utf8'))['reel']['paintings'][0]
            self.assertRegex(stored['image_filename'], r'^reel-p2-[a-f0-9]{16}\.png$')
            # Each image keeps its own vision proxy; the main painting's is untouched.
            self.assertEqual((folder / 'ai-vision-proxy.jpg').read_bytes(), main_proxy)
            self.assertTrue((folder / 'reel-p2-ai-vision-proxy.jpg').exists() and (folder / 'reel-p2-analysis-semantic.json').exists())
            status, image = self.call(painting['image_url'].split('?')[0])
            self.assertEqual((status, image), (200, (folder / stored['image_filename']).read_bytes()))

            # A camera that shows both paintings, each framed on its own regions.
            main_region = next(region for region in analyzed['analysis']['result']['regions'] if region['id'] != 'region-overview')
            beats = [{'start_seconds': 0, 'end_seconds': 1.5, 'region_id': main_region['id'], 'x': main_region['anchor_x'], 'y': main_region['anchor_y'], 'zoom': 1.3, 'edit_instruction': 'slow_push'},
                     {'start_seconds': 1.5, 'end_seconds': 3, 'region_id': painting['regions'][0]['id'], 'painting_id': 'p2', 'x': .5, 'y': .5, 'zoom': 1.2,
                      'edit_instruction': 'slow_push', 'transition': 'hard_cut', 'painting_cut': True}]
            saved = json.loads((folder / 'project.json').read_text(encoding='utf8'))
            saved.update(package={**project['package'], 'visual_beats': beats}, editing_report={'planner': 'artist-reel-word-alignment-v1'}, editing_settings={'sync_mode': 'hybrid'})
            (folder / 'project.json').write_text(json.dumps(saved), encoding='utf8')
            status, rendered = self.call(route + '/render', {'add_outro': False, 'render_profile': 'preview', 'fps': 30, 'burn_captions': False}, 'POST')
            self.assertEqual(status, 200, rendered)
            qa = rendered['render']['camera_quality']
            self.assertEqual((qa['engine'], qa['quality_passed'], qa['frames']), ('artist-reel-v1', True, 90))
            self.assertEqual([(segment['painting_id'], segment['frames']) for segment in qa['segments']], [('p1', 45), ('p2', 45)])
            self.assertEqual(json.loads((folder / 'camera-plan.json').read_text(encoding='utf8'))['beats'][0]['region_id'], main_region['id'])
            # The second half of the video shows the green painting, the first half the blue one.
            def colour(seconds):
                pixel = subprocess.run(['ffmpeg', '-v', 'error', '-ss', str(seconds), '-i', str(folder / 'final.mp4'), '-frames:v', '1', '-vf', 'crop=8:8:0:0,scale=1:1',
                                        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], capture_output=True, check=True).stdout
                return tuple(pixel[:3])
            early, late = colour(.5), colour(2.5)
            self.assertGreater(early[2], early[1], early)
            self.assertGreater(late[1], late[2], late)

            # A plan that frames painting 2 with a region of painting 1 is refused.
            saved['package']['visual_beats'][1]['region_id'] = main_region['id']
            saved['render'] = rendered['render']
            (folder / 'project.json').write_text(json.dumps(saved), encoding='utf8')
            status, wrong = self.call(route + '/render', {'add_outro': False, 'render_profile': 'preview', 'fps': 30, 'burn_captions': False}, 'POST')
            self.assertEqual(status, 409, wrong)
            self.assertIn('is not a region of Second painting', wrong['detail'])

            status, removed = self.call(route + '/reel/paintings/p2', None, 'DELETE')
            self.assertEqual(status, 200, removed)
            self.assertEqual(removed['reel']['paintings'], [])
            self.assertFalse(any(name.name.startswith('reel-p2-') for name in folder.iterdir()))
        finally:
            MockOllama.openai_queue = []
            self.call('/api/settings', {'openai': ''}, 'PUT')

    def test_invalid_upload_preserves_image(self):
        _, folder, route = self.project()
        previous = (folder / "image.png").read_bytes()
        boundary = "studio-regression-upload"
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="fake.png"\r\nContent-Type: image/png\r\n\r\nnot an image\r\n--{boundary}--\r\n').encode()
        request = urllib.request.Request(self.base + route + "/image", body, method="POST", headers={"X-Studio-Token": self.token, "Content-Type": "multipart/form-data; boundary=" + boundary})
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 415)
        self.assertEqual((folder / "image.png").read_bytes(), previous)

    @unittest.skipUnless(os.name == "nt", "Windows key protection")
    def test_keys_are_encrypted_and_not_returned(self):
        secret = "fake-regression-key-not-a-real-api-key"
        status, result = self.call("/api/settings", {"gemini": secret, "music_directory": str(self.data)}, "PUT")
        self.assertEqual(status, 200, result)
        self.assertNotIn(secret, (self.data / "settings.json").read_text())
        status, result = self.call("/api/settings")
        self.assertTrue(result["gemini_configured"])
        self.assertNotIn(secret, json.dumps(result))
        self.assertEqual(self.call("/api/settings", {"gemini": ""}, "PUT")[0], 200)

    def test_myvoice_settings_validation_and_preservation(self):
        original = self.call('/api/settings')[1]
        restore = {key: original[key] for key in ('myvoice_directory', 'myvoice_voice_id')}
        config = {'myvoice_directory': str(self.data / 'MyVoice missing installation'),
                  'myvoice_voice_id': '664d5833-ce69-44d0-bbab-35e0771f2987'}
        try:
            status, result = self.call('/api/settings', config, 'PUT')
            self.assertEqual(status, 200, result)
            self.assertEqual(self.call('/api/settings')[1]['myvoice_directory'], config['myvoice_directory'])
            # Saving an unrelated setting must retain the chosen local voice.
            self.assertEqual(self.call('/api/settings', {'gemini_model': original['gemini_model']}, 'PUT')[0], 200)
            saved = self.call('/api/settings')[1]
            for key, value in config.items():
                self.assertEqual(saved[key], value)
            for invalid in [{'myvoice_voice_id': '../another-voice'}, {'myvoice_voice_id': None},
                            {'myvoice_directory': 'relative/folder'}, {'myvoice_directory': []}]:
                self.assertEqual(self.call('/api/settings', invalid, 'PUT')[0], 400)
                saved = self.call('/api/settings')[1]
                for key, value in config.items():
                    self.assertEqual(saved[key], value, 'An invalid update must not change the saved voice')
        finally:
            self.call('/api/settings', restore, 'PUT')

    def test_myvoice_preflight_missing_installation_is_read_only_and_authenticated(self):
        original = self.call('/api/settings')[1]
        restore = {key: original[key] for key in ('myvoice_directory', 'myvoice_voice_id')}
        missing = self.data / 'absent-myvoice'
        try:
            self.assertEqual(self.call('/api/settings', {'myvoice_directory': str(missing)}, 'PUT')[0], 200)
            status, result = self.call('/api/voice/providers/myvoice/preflight', {'check_engines': False}, 'POST')
            self.assertEqual(status, 200, result)
            self.assertFalse(result['ready'])
            self.assertEqual(Path(result['installation_path']), missing)
            self.assertEqual(result['voice_id'], original['myvoice_voice_id'])
            self.assertTrue(result['issues'])
            self.assertFalse(missing.exists(), 'A check must not create or install MyVoice')
            self.assertEqual(self.call('/api/voice/providers/myvoice/preflight', {'check_engines': 'yes'}, 'POST')[0], 400)
            self.assertEqual(self.call('/api/voice/providers/myvoice/preflight', {}, 'POST', authenticate=False)[0], 401)
        finally:
            self.call('/api/settings', restore, 'PUT')


if __name__ == "__main__":
    unittest.main(verbosity=2)
