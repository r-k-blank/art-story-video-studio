"""Studio/MyVoice HTTP integration against an isolated local fake; no ML or audio generation."""
import copy
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import struct
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import uuid
import wave


ROOT = Path(__file__).resolve().parents[1]
VOICE_ID = '664d5833-ce69-44d0-bbab-35e0771f2987'
REFERENCE_HASH = '4d01a5e47b806320c3c81159764cbc49b28b68e824579505ef1c891f5150d4eb'
SCRIPT = 'Follow the painted hand toward the brush and the easel. These visible tools give the portrait another story.'


def synthetic_wav(seconds=4, frequency=180):
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(b''.join(struct.pack('<h', round(1200 * math.sin(index * 2 * math.pi * frequency / 16000)))
                                 for index in range(round(16000 * seconds))))
    return output.getvalue()


SYNTHETIC_WAV = synthetic_wav()
PRESETS = [
    {'id': 'index_calm', 'engine': 'indextts', 'label': 'Calm', 'description': 'Calm observation.', 'emo_vector': [0, 0, 0, 0, 0, 0, 0, .35]},
    {'id': 'index_tense_subtle', 'engine': 'indextts', 'label': 'Restrained tension', 'description': 'Restrained tension.', 'emo_vector': [0, 0, 0, .3, 0, 0, .05, .2]},
    {'id': 'index_tense_clear', 'engine': 'indextts', 'label': 'Clear tension', 'description': 'Clear tension.', 'emo_vector': [0, 0, 0, .65, 0, 0, .1, .05]},
    {'id': 'cosy_tense_subtle', 'engine': 'cosyvoice', 'label': 'Subtle tension', 'description': 'Subtle tension.', 'instruction': 'Speak with restrained suspense.'},
    {'id': 'cosy_angry', 'engine': 'cosyvoice', 'label': 'Angry', 'description': 'Explicit performed anger.', 'instruction': 'Speak angrily.'},
]


class FakeMyVoice:
    def __init__(self, installation, studio_data):
        self.installation = Path(installation)
        self.data = self.installation / 'data'
        self.data.mkdir(parents=True)
        self.studio_data = Path(studio_data)
        self.lock = threading.RLock()
        self.instance_id = str(uuid.uuid4())
        self.data_root_id = hashlib.sha256(os.path.normcase(str(self.data.resolve())).encode()).hexdigest()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def respond(self, value, status=200):
                payload = json.dumps(value).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('X-MyVoice-Instance', owner.instance_id)
                self.end_headers()
                self.wfile.write(payload)

            def audio_response(self, payload, status=200):
                self.send_response(status)
                self.send_header('Content-Type', 'audio/wav')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('X-MyVoice-Instance', owner.instance_id)
                self.end_headers()
                self.wfile.write(payload)

            def guard(self, write=False):
                if self.headers.get('X-MyVoice-Instance') not in (None, owner.instance_id):
                    self.respond({'error': 'Instanta MyVoice s-a schimbat.'}, 409)
                    return False
                if write and self.headers.get('X-MyVoice-Token') != owner.token:
                    self.respond({'error': 'Sesiune expirata.'}, 403)
                    return False
                return True

            def do_GET(self):
                parsed = urlsplit(self.path)
                with owner.lock:
                    owner.requests.append(('GET', parsed.path))
                    if not self.guard():
                        return
                    if parsed.path == '/api/integration/health':
                        if owner.redirect:
                            self.send_response(302)
                            self.send_header('Location', owner.redirect)
                            self.send_header('Content-Length', '0')
                            self.end_headers()
                            return
                        self.respond(owner.health())
                    elif parsed.path == '/api/integration/session':
                        if parse_qs(parsed.query).get('instance_id') != [owner.instance_id]:
                            self.respond({'error': 'Instanta s-a schimbat.'}, 409)
                            return
                        self.respond({**owner.identity(), 'token': owner.token})
                    elif parsed.path == '/api/integration/voices/' + VOICE_ID:
                        if owner.voice_missing:
                            self.respond({'error': 'Vocea nu exista.'}, 404)
                        else:
                            self.respond(owner.voice())
                    elif parsed.path.startswith('/api/jobs/') and parsed.path.endswith('/audio'):
                        identifier = parsed.path.split('/')[-2]
                        job = next((job for job in owner.jobs.values() if job['id'] == identifier), None)
                        if not job or job.get('status') != 'completed':
                            self.respond({'error': 'Audio not ready.'}, 404)
                        else:
                            owner.audio_reads.append(identifier)
                            self.audio_response(owner.audio_override if owner.audio_override is not None
                                                else owner.job_audio.get(identifier, SYNTHETIC_WAV))
                    elif parsed.path.startswith('/api/jobs/'):
                        identifier = parsed.path.rsplit('/', 1)[-1]
                        job = next((job for job in owner.jobs.values() if job['id'] == identifier), None)
                        self.respond(copy.deepcopy(job) if job else {'error': 'Job missing.'}, 200 if job else 404)
                    elif parsed.path == '/api/state':
                        owner.private_history_reads += 1
                        self.respond({'token': owner.token, 'jobs': [{'text': 'PRIVATE_HISTORY_SENTINEL'}]})
                    else:
                        self.respond({'error': 'No such fake route.'}, 404)

            def do_POST(self):
                try:
                    body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', '0'))))
                except (ValueError, TypeError):
                    self.respond({'error': 'Invalid JSON.'}, 400)
                    return
                with owner.lock:
                    owner.requests.append(('POST', self.path))
                    if not self.guard(write=True):
                        return
                    if self.path == '/api/plans':
                        owner.plan_requests.append(copy.deepcopy(body))
                        self.respond(owner.plan(body))
                    elif self.path == '/api/runtime/preflight':
                        owner.preflight_requests.append(copy.deepcopy(body))
                        engine = body.get('engine', 'indextts')
                        report = {'resource': 'cuda', 'engine': engine, 'contract_version': 1, 'cold_start': True,
                                  'ready': True, 'free_mib': 5813, 'total_mib': 6144,
                                  'required_free_mib': 4096 if engine == 'indextts' else 3072,
                                  'physical_device': {'index': 0, 'uuid': 'GPU-test0'}}
                        if owner.preflight_mode == 'warm':
                            report.update(cold_start=False, required_free_mib=0)
                            report.pop('free_mib')
                            report.pop('total_mib')
                        elif owner.preflight_mode == 'low-memory':
                            report.update(ready=False, code='insufficient_vram', free_mib=512)
                        elif owner.preflight_mode == 'unavailable':
                            report = {'ready': False, 'code': 'gpu_unavailable', 'cold_start': True,
                                      'engine': engine, 'resource': 'cuda'}
                        elif owner.preflight_mode == 'release-required':
                            report = {'ready': False, 'code': 'runtime_release_required', 'cold_start': True,
                                      'engine': engine, 'resource': 'cuda', 'current_engine': 'cosyvoice'}
                        self.respond(report)
                    elif self.path == '/api/runtime/release':
                        owner.release_calls += 1
                        was_loaded = owner.preflight_mode == 'release-required'
                        if was_loaded:
                            owner.preflight_mode = 'ready'
                        self.respond({'released': was_loaded})
                    elif self.path.startswith('/api/jobs/') and self.path.endswith('/cancel'):
                        identifier = self.path.split('/')[-2]
                        owner.cancel_requests.append({'job_id': identifier, 'body': copy.deepcopy(body)})
                        job = next((value for value in owner.jobs.values() if value['id'] == identifier), None)
                        if not job:
                            self.respond({'error': 'Job missing.'}, 404)
                            return
                        if set(body) != {'external_request_id'} or body.get('external_request_id') != job.get('external_request_id'):
                            self.respond({'error': 'Anularea nu apartine operatiei cerute.'}, 409)
                            return
                        if job['status'] == 'queued':
                            job['status'] = 'cancelled'
                            job['cancelled_at'] = '2026-11-11T00:01:00Z'
                            owner.event(job, 'cancelled')
                        elif job['status'] == 'running':
                            job['status'] = 'cancel_requested'
                            job['cancel_requested_at'] = '2026-11-11T00:01:00Z'
                            owner.event(job, 'cancel_requested')
                        if owner.drop_cancellations:
                            owner.drop_cancellations -= 1
                            self.close_connection = True
                            try:
                                self.connection.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                            self.connection.close()
                            return
                        self.respond(copy.deepcopy(job), 202 if job['status'] == 'cancel_requested' else 200)
                    elif re.fullmatch(r'/api/jobs/[a-f0-9-]{36}/(?:regenerate|rebase)', self.path):
                        source_id, action = self.path.split('/')[-2:]
                        kind = 'performance' if action == 'regenerate' else 'text_rebase'
                        owner.revision_requests.append({'source_job': source_id, 'kind': kind, 'body': copy.deepcopy(body)})
                        status, result = owner.revision(source_id, kind, body)
                        if status == 202 and owner.drop_revisions:
                            owner.drop_revisions -= 1
                            self.close_connection = True
                            try:
                                self.connection.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                            self.connection.close()
                            return
                        self.respond(result, status)
                    elif self.path == '/api/jobs':
                        owner.submit_requests.append(copy.deepcopy(body))
                        key = body.get('external_request_id')
                        if not key:
                            self.respond({'error': 'Idempotency key required in fake.'}, 400)
                            return
                        components = key.split(':')
                        if len(components) == 3:
                            operation_file = owner.studio_data / 'projects' / components[1] / 'voice' / 'operations' / (components[2] + '.json')
                            owner.intent_present_before_submit.append(operation_file.is_file())
                        existing = owner.jobs.get(key)
                        if existing:
                            if owner.job_payloads[key] != body:
                                self.respond({'error': 'external_request_id already used.'}, 409)
                                return
                            job = existing
                        else:
                            if owner.queue_full:
                                self.respond({'error': 'Coada este plina. Asteapta finalizarea unei generari.'}, 400)
                                return
                            job = {
                                **copy.deepcopy(body), 'id': str(uuid.uuid4()), 'status': 'queued',
                                'voice_name': 'Joseff fake integration voice', 'created_at': '2026-11-11T00:00:00Z',
                                'request_payload_sha256': hashlib.sha256(json.dumps(
                                    {key: value for key, value in body.items() if key != 'external_request_id'},
                                    sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest(),
                                'idempotency_version': 1,
                                'PRIVATE_JOB_PATH': 'C:/private/token-sensitive-path',
                            }
                            owner.jobs[key] = job
                            owner.job_audio[job['id']] = owner.next_audio
                            owner.job_payloads[key] = copy.deepcopy(body)
                            owner.event(job, 'queued')
                        if owner.drop_submissions:
                            owner.drop_submissions -= 1
                            self.close_connection = True
                            try:
                                self.connection.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                            self.connection.close()
                            return
                        self.respond(copy.deepcopy(job), 202)
                    else:
                        self.respond({'error': 'No such fake route.'}, 404)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        self.thread.start()
        self.reset()

    def identity(self):
        return {'application': 'myvoice', 'contract_version': self.contract_version,
                'instance_id': self.instance_id, 'data_root_id': self.data_root_id,
                'pid': os.getpid(), 'port': self.server.server_port}

    def voice(self):
        return {'id': VOICE_ID, 'name': 'Joseff fake integration voice', 'duration_seconds': 36.96,
                'reference_sha256': self.reference_hash}

    def health(self):
        return {**self.identity(),
                'limits': {'text_characters': 2000, 'passages': 24, 'generation_timeout_seconds': 900},
                'capabilities': {'local_synthesis': True, 'plans': True, 'job_lookup': True,
                                 'idempotent_submission': True, 'integration_session': True,
                                 'voice_lookup': True, 'instance_header': True,
                                 'partial_delivery_regeneration': True, 'text_rebase': True,
                                 'idempotent_regeneration': True, 'idempotent_rebase': True,
                                 'job_cancel': True, 'runtime_release': True, 'structured_progress': True,
                                 'gpu_preflight': True, 'gpu_lease': True},
                'engines': {engine: {'ready': True, 'languages': ['en'], 'devices': ['cuda'],
                                    'missing_files': 0, 'planned_generation': True,
                                    'partial_delivery_regeneration': True}
                            for engine in ('indextts', 'cosyvoice')},
                'performance': {'presets': copy.deepcopy(PRESETS), 'default_engine': 'indextts',
                                'defaults': {'indextts': 'index_calm', 'cosyvoice': 'cosy_tense_subtle'},
                                'max_passages': 24, 'native_speed': 1.0},
                'runtime': {'loaded': False, 'engine': None}}

    def plan(self, body):
        engine, mode = body.get('engine', 'indextts'), body.get('mode', 'manual')
        preset = 'index_calm' if engine == 'indextts' else 'cosy_tense_subtle'
        return {'version': 2, 'mode': mode, 'engine': engine,
                'source': 'manual' if mode == 'manual' else 'rules', 'note': 'Synthetic no-audio plan.',
                'paragraphs': [{'id': f'p{index}', 'text': text, 'preset': preset,
                                'engine': engine, 'voice_id': body['voice_id'], 'seed': 6 + index,
                                'speed': 1.0, 'reason': 'Controlled test direction.'}
                               for index, text in enumerate(body['text'].split('\n\n'), 1)]}

    def revision(self, source_id, kind, body):
        """Native-shaped command handling with a distinct durable identity hash."""
        fields = ({'external_request_id', 'source_external_request_id', 'paragraph_id', 'settings'}
                  if kind == 'performance' else
                  {'external_request_id', 'source_external_request_id', 'text', 'paragraphs'})
        if not isinstance(body, dict) or set(body) != fields or not body.get('external_request_id'):
            return 400, {'error': 'Invalid native revision command.'}
        key = body['external_request_id']
        envelope = {'operation': kind, 'source_job': source_id,
                    'payload': {name: value for name, value in body.items() if name != 'external_request_id'}}
        components = key.split(':')
        if len(components) == 3:
            operation_file = self.studio_data / 'projects' / components[1] / 'voice' / 'operations' / (components[2] + '.json')
            self.intent_present_before_submit.append(operation_file.is_file())
            if operation_file.is_file():
                self.revision_intents.append(json.loads(operation_file.read_text(encoding='utf-8')))
        if key in self.jobs:
            if self.job_payloads[key] != envelope:
                return 409, {'error': 'external_request_id already used for another native command.'}
            return 202, copy.deepcopy(self.jobs[key])
        source = next((job for job in self.jobs.values() if job['id'] == source_id), None)
        if source is None:
            return 404, {'error': 'Source job missing.'}
        if body['source_external_request_id'] != source.get('external_request_id'):
            return 409, {'error': 'The source belongs to another operation.'}
        if source['status'] != 'completed' or not isinstance(source.get('paragraphs'), list):
            return 400, {'error': 'Source is not a completed canonical take.'}
        if self.queue_full:
            return 400, {'error': 'Coada este plina.'}
        child = copy.deepcopy(source)
        for field in ('metrics', 'completed_at', 'started_at', 'event_sequence', 'events', 'regenerate_paragraph_id'):
            child.pop(field, None)
        if kind == 'performance':
            settings = body['settings']
            if (not isinstance(settings, dict) or set(settings) - {'preset', 'speed', 'voice_id', 'seed'}
                    or not isinstance(settings.get('seed'), int) or isinstance(settings['seed'], bool)):
                return 400, {'error': 'Invalid native performance settings.'}
            selected = next((row for row in child['paragraphs'] if row['id'] == body['paragraph_id']), None)
            if selected is None:
                return 404, {'error': 'Passage missing.'}
            selected.update(settings)
            preset = next((row for row in PRESETS if row['id'] == selected['preset']), None)
            if preset is None:
                return 400, {'error': 'Preset missing.'}
            selected['engine'] = preset['engine']
            child['regenerate_paragraph_id'] = body['paragraph_id']
        else:
            child.update(text=body['text'], paragraphs=copy.deepcopy(body['paragraphs']), reuse_candidates=[])
        child.update(id=str(uuid.uuid4()), external_request_id=key, status='queued',
                     source_job=source_id, revision_kind=kind, created_at='2026-11-11T00:02:00Z',
                     request_payload_sha256=hashlib.sha256(json.dumps(envelope, sort_keys=True,
                         ensure_ascii=False, separators=(',', ':')).encode()).hexdigest(), idempotency_version=1)
        self.jobs[key] = child
        self.job_payloads[key] = copy.deepcopy(envelope)
        self.job_audio[child['id']] = self.next_audio
        self.event(child, 'queued')
        return 202, copy.deepcopy(child)

    def event(self, job, phase, **details):
        sequence = job.get('event_sequence', 0) + 1
        event = {'seq': sequence, 'job_id': job['id'], 'instance_id': self.instance_id,
                 'phase': phase, 'progress': None, 'created_at': '2026-11-11T00:00:30Z',
                 'PRIVATE_EVENT_PATH': 'C:/private/model-progress-path', **details}
        job['event_sequence'] = sequence
        job['events'] = (job.get('events', []) + [event])[-128:]

    def write_registry(self):
        record = {**self.identity(), 'state': 'running'}
        (self.data / 'service-instance.json').write_text(json.dumps(record), encoding='utf8')

    def reset(self):
        with self.lock:
            self.contract_version = 1
            self.token = 'MYVOICE_TEST_SECRET_DO_NOT_EXPOSE'
            self.reference_hash = REFERENCE_HASH
            self.voice_missing = self.queue_full = False
            self.redirect = None
            self.drop_submissions = 0
            self.drop_revisions = 0
            self.jobs, self.job_payloads = {}, {}
            self.job_audio = {}
            self.next_audio = SYNTHETIC_WAV
            self.audio_override = None
            self.audio_reads = []
            self.preflight_mode = 'ready'
            self.preflight_requests = []
            self.release_calls = 0
            self.cancel_requests = []
            self.drop_cancellations = 0
            self.requests, self.plan_requests, self.submit_requests = [], [], []
            self.revision_requests, self.revision_intents = [], []
            self.intent_present_before_submit = []
            self.private_history_reads = 0
            self.write_registry()

    def close(self):
        self.server.shutdown()
        self.thread.join(timeout=5)
        self.server.server_close()


class StudioVoiceIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory(prefix='studio-voice-integration-')
        cls.root = Path(cls.temporary.name)
        cls.data = cls.root / 'studio-data'
        cls.data.mkdir()
        cls.fake = FakeMyVoice(cls.root / 'myvoice', cls.data)
        cls.start_studio()

    @classmethod
    def start_studio(cls):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            cls.port = listener.getsockname()[1]
        cls.base = f'http://127.0.0.1:{cls.port}'
        environment = dict(os.environ, PORT=str(cls.port), ART_VIDEO_DATA_DIR=str(cls.data),
                           ART_VIDEO_MYVOICE_DIR=str(cls.fake.installation), ART_VIDEO_MYVOICE_VOICE_ID=VOICE_ID,
                           OLLAMA_URL='http://127.0.0.1:1')
        for name in ('GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'MYVOICE_DATA', 'NODE_OPTIONS'):
            environment.pop(name, None)
        cls.log = (cls.root / 'studio-server.log').open('a', encoding='utf8')
        server_args = [os.environ['ART_VIDEO_TEST_SERVER']] if os.environ.get('ART_VIDEO_TEST_SERVER') else ['node_modules/tsx/dist/cli.mjs', 'server.ts']
        cls.process = subprocess.Popen(['node', *server_args], cwd=ROOT, env=environment,
                                       stdout=cls.log, stderr=cls.log,
                                       creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        for _ in range(120):
            try:
                with urllib.request.urlopen(cls.base, timeout=1) as response:
                    cls.token = re.search(r'name="studio-token" content="([a-f0-9]+)"', response.read().decode()).group(1)
                    return
            except (OSError, AttributeError):
                if cls.process.poll() is not None:
                    cls.log.flush()
                    raise RuntimeError((cls.root / 'studio-server.log').read_text(encoding='utf8'))
                time.sleep(.1)
        raise RuntimeError('The isolated Studio server did not start.')

    @classmethod
    def stop_studio(cls):
        if os.name == 'nt':
            subprocess.run(['taskkill', '/PID', str(cls.process.pid), '/T', '/F'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        else:
            cls.process.terminate()
        cls.process.wait(timeout=15)
        cls.log.close()

    @classmethod
    def tearDownClass(cls):
        cls.stop_studio()
        cls.fake.close()
        cls.temporary.cleanup()

    def setUp(self):
        self.fake.reset()

    @classmethod
    def call(cls, route, payload=None, method='GET', authenticate=True):
        headers = {'X-Studio-Token': cls.token} if authenticate else {}
        if payload is not None:
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(cls.base + route,
                                         data=json.dumps(payload).encode() if payload is not None else None,
                                         method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def project(self, approved=True):
        status, project = self.call('/api/projects', {'artist': 'Voice Integration Fixture',
                                                     'artwork_title': 'Synthetic study', 'requested_seconds': 30,
                                                     'image_rights_confirmed': True}, 'POST')
        self.assertEqual(status, 200, project)
        folder = self.data / 'projects' / project['id']
        project.update(package={'status': 'editor_approved' if approved else 'draft', 'script': SCRIPT, 'visual_beats': []},
                       audio_filename='previous-audio.wav', audio_duration=1,
                       captions={'filename': 'captions.srt', 'words': [], 'cues': []}, render={'filename': 'final.mp4'})
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        (folder / 'previous-audio.wav').write_bytes(b'PREVIOUS_APPROVED_AUDIO')
        (folder / 'captions.srt').write_bytes(b'PREVIOUS_APPROVED_CAPTIONS')
        (folder / 'final.mp4').write_bytes(b'PREVIOUS_APPROVED_VIDEO')
        return project, folder, '/api/projects/' + project['id'] + '/voice'

    def prepare(self, route, **options):
        status, result = self.call(route + '/plan', options, 'POST')
        self.assertEqual(status, 200, result)
        self.assertRegex(result['plan_id'], r'^[0-9a-f-]{36}$')
        return result

    @staticmethod
    def native_paragraphs(plan):
        """Display labels/offsets are a public projection, not native controls."""
        return [{key: value for key, value in row.items()
                 if key not in ('display_text', 'display_start', 'display_end')}
                for row in plan['plan']['paragraphs']]

    def snapshots(self, folder):
        return {name: (folder / name).read_bytes()
                for name in ('project.json', 'previous-audio.wav', 'captions.srt', 'final.mp4')}

    def completed_operation(self, project, route):
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, result)
        with self.fake.lock:
            upstream = self.fake.jobs[f'studio:{project["id"]}:{operation}']
            upstream.update(status='completed', metrics={'duration': 4.0})
            self.fake.event(upstream, 'completed')
        status, result = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, result)
        self.assertEqual(result['status'], 'completed')
        return operation, result

    def prepare_audio(self, route, operation):
        status, result = self.call(route + '/jobs/' + operation + '/prepare-audio', {}, 'POST')
        self.assertEqual(status, 200, result)
        take = result['take']
        self.assertRegex(take['take_id'], r'^[a-f0-9-]{36}$')
        return take

    def change_script(self, folder, text):
        project = json.loads((folder / 'project.json').read_text(encoding='utf8'))
        project['package']['script'] = text
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')

    def complete_revision(self, project, route, operation):
        with self.fake.lock:
            native = self.fake.jobs[f'studio:{project["id"]}:{operation}']
            native.update(status='completed', metrics={'duration': 4.0})
            self.fake.event(native, 'completed')
        status, refreshed = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, refreshed)
        self.assertEqual(refreshed['status'], 'completed')
        return refreshed

    def binary(self, route):
        request = urllib.request.Request(self.base + route, headers={'X-Studio-Token': self.token})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.status, response.read(), response.headers.get('Content-Type')
        except urllib.error.HTTPError as error:
            return error.code, error.read(), error.headers.get('Content-Type')

    def test_status_and_profiles_are_bounded_and_never_expose_myvoice_token_or_history(self):
        for route in ('/api/voice/providers/myvoice/status', '/api/voice/providers/myvoice/profiles'):
            status, result = self.call(route)
            self.assertEqual(status, 200, result)
            serialized = json.dumps(result)
            self.assertNotIn(self.fake.token, serialized)
            self.assertNotIn('PRIVATE_HISTORY_SENTINEL', serialized)
        self.assertEqual(self.fake.private_history_reads, 0)
        self.assertEqual(self.call('/api/voice/providers/myvoice/status', authenticate=False)[0], 401)

    def test_plan_requires_approved_text_and_rejects_arbitrary_connection_or_spoken_text(self):
        _, folder, route = self.project(approved=False)
        before = self.snapshots(folder)
        status, result = self.call(route + '/plan', {}, 'POST')
        self.assertEqual(status, 400, result)
        self.assertEqual(self.fake.plan_requests, [])
        self.assertEqual(self.snapshots(folder), before)
        project = json.loads((folder / 'project.json').read_text())
        project['package']['status'] = 'editor_approved'
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        for unsafe in ({'base_url': 'http://example.invalid'}, {'text': 'Unapproved replacement.'}, {'voice_id': str(uuid.uuid4())}):
            status, result = self.call(route + '/plan', unsafe, 'POST')
            self.assertEqual(status, 400, result)
        self.assertEqual(self.fake.plan_requests, [])

    def test_plan_and_submission_preserve_previous_media_and_freeze_the_approved_script(self):
        project, folder, route = self.project()
        before = self.snapshots(folder)
        plan = self.prepare(route)
        self.assertEqual(plan['plan']['paragraphs'][0]['text'], SCRIPT)
        self.assertEqual(self.fake.plan_requests[0]['text'], SCRIPT)
        self.assertEqual(self.fake.plan_requests[0]['planner'], 'rules')
        operation = str(uuid.uuid4())
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, result)
        self.assertEqual(result['operation_id'], operation)
        self.assertEqual(result['status'], 'queued')
        self.assertFalse(result['stale'])
        self.assertEqual(self.fake.submit_requests[0]['external_request_id'], f'studio:{project["id"]}:{operation}')
        self.assertEqual(self.fake.submit_requests[0]['text'], SCRIPT)
        self.assertTrue(all(self.fake.intent_present_before_submit))
        self.assertEqual(self.snapshots(folder), before)
        serialized = json.dumps(result)
        self.assertNotIn(self.fake.token, serialized)
        self.assertNotIn('PRIVATE_JOB_PATH', serialized)
        self.assertNotIn('token-sensitive-path', serialized)
        self.assertNotIn('payload', result)

    def test_repeated_operation_returns_same_job_and_cannot_switch_to_another_plan(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        body = {'plan_id': plan['plan_id'], 'operation_id': operation}
        first_status, first = self.call(route + '/jobs', body, 'POST')
        repeated_status, repeated = self.call(route + '/jobs', body, 'POST')
        self.assertEqual((first_status, repeated_status), (202, 202), (first, repeated))
        self.assertEqual(first['job']['id'], repeated['job']['id'])
        self.assertEqual(len(self.fake.jobs), 1)
        replacement = self.prepare(route)
        status, result = self.call(route + '/jobs', {**body, 'plan_id': replacement['plan_id']}, 'POST')
        self.assertEqual(status, 409, result)
        self.assertEqual(len(self.fake.jobs), 1)

    def test_ambiguous_submit_is_saved_before_network_and_retry_survives_studio_restart(self):
        _, folder, route = self.project()
        before = self.snapshots(folder)
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        body = {'plan_id': plan['plan_id'], 'operation_id': operation}
        self.fake.drop_submissions = 2
        status, result = self.call(route + '/jobs', body, 'POST')
        self.assertGreaterEqual(status, 400, result)
        self.assertEqual(result['operation_id'], operation)
        self.assertEqual(result['status'], 'submission_unknown')
        self.assertTrue(all(self.fake.intent_present_before_submit))
        persisted = (folder / 'voice' / 'operations' / (operation + '.json')).read_bytes()
        self.assertNotIn(self.fake.token.encode(), persisted)
        self.assertEqual(len(self.fake.jobs), 1)
        first_payload = copy.deepcopy(self.fake.submit_requests[0])
        type(self).stop_studio()
        type(self).start_studio()
        self.fake.drop_submissions = 0
        status, repeated = self.call(route + '/jobs', body, 'POST')
        self.assertEqual(status, 202, repeated)
        self.assertEqual(repeated['status'], 'queued')
        self.assertEqual(len(self.fake.jobs), 1)
        self.assertTrue(all(payload == first_payload for payload in self.fake.submit_requests))
        self.assertEqual(self.snapshots(folder), before)

    def test_script_change_rejects_stale_plan_before_submitting_a_job(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        project = json.loads((folder / 'project.json').read_text())
        project['package']['script'] = SCRIPT + ' This was edited after planning.'
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        before = self.snapshots(folder)
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, result)
        self.assertEqual(self.fake.submit_requests, [])
        self.assertEqual(self.snapshots(folder), before)

    def test_unfinished_operation_prevents_a_second_synthesis_with_a_new_operation_id(self):
        _, _, route = self.project()
        plan = self.prepare(route)
        body = {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}
        status, first = self.call(route + '/jobs', body, 'POST')
        self.assertEqual(status, 202, first)
        status, blocked = self.call(route + '/jobs', {**body, 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, blocked)
        self.assertEqual(len(self.fake.jobs), 1)

    def test_changed_saved_voice_requires_a_new_plan_without_submitting_old_text(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        self.addCleanup(self.call, '/api/settings', {'myvoice_voice_id': VOICE_ID}, 'PUT')
        status, result = self.call('/api/settings', {'myvoice_voice_id': str(uuid.uuid4())}, 'PUT')
        self.assertEqual(status, 200, result)
        before = self.snapshots(folder)
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, result)
        self.assertEqual(self.fake.submit_requests, [])
        self.assertEqual(self.snapshots(folder), before)

    def test_changed_voice_reference_rejects_the_saved_plan_before_submit(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        self.fake.reference_hash = 'a' * 64
        before = self.snapshots(folder)
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, result)
        self.assertEqual(self.fake.submit_requests, [])
        self.assertEqual(self.snapshots(folder), before)

    def test_job_lookup_polls_only_the_stored_operation_and_marks_new_text_stale(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        with self.fake.lock:
            upstream = next(iter(self.fake.jobs.values()))
            upstream.update(status='completed', metrics={'duration': 12.4})
        status, polled = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, polled)
        self.assertEqual(polled['status'], 'completed')
        project = json.loads((folder / 'project.json').read_text())
        project['package']['script'] += ' A newer approved edit.'
        (folder / 'project.json').write_text(json.dumps(project), encoding='utf8')
        status, changed = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, changed)
        self.assertTrue(changed['stale'])
        requests = list(self.fake.requests)
        status, result = self.call(route + '/jobs/' + upstream['id'])
        self.assertEqual(status, 404, result)
        self.assertEqual(self.fake.requests, requests)
        self.assertEqual(self.fake.private_history_reads, 0)

    def test_job_lookup_rejects_changed_upstream_payload_without_overwriting_saved_result(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        record_file = folder / 'voice' / 'operations' / (operation + '.json')
        record_before = record_file.read_bytes()
        before = self.snapshots(folder)
        with self.fake.lock:
            key, upstream = next(iter(self.fake.jobs.items()))
            original = copy.deepcopy(upstream)
        for fields in ({'text': SCRIPT + ' Unsaved upstream rewrite.'},
                       {'request_payload_sha256': 'b' * 64},
                       {'voice_id': str(uuid.uuid4())}, {'engine': 'cosyvoice'}):
            with self.subTest(fields=fields):
                with self.fake.lock:
                    self.fake.jobs[key] = {**original, **fields, 'status': 'completed'}
                status, rejected = self.call(route + '/jobs/' + operation)
                self.assertGreaterEqual(status, 400, rejected)
                self.assertEqual(record_file.read_bytes(), record_before)
                self.assertEqual(self.snapshots(folder), before)

    def test_conflicting_retry_cannot_rewrite_the_intent_of_an_uncertain_submission(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        self.fake.drop_submissions = 2
        status, uncertain = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertGreaterEqual(status, 400, uncertain)
        self.assertEqual(uncertain['status'], 'submission_unknown')
        record_file = folder / 'voice' / 'operations' / (operation + '.json')
        before = record_file.read_bytes()
        count = len(self.fake.submit_requests)
        status, conflict = self.call(route + '/jobs', {'plan_id': str(uuid.uuid4()), 'operation_id': operation}, 'POST')
        self.assertEqual(status, 409, conflict)
        self.assertEqual(record_file.read_bytes(), before)
        self.assertEqual(len(self.fake.submit_requests), count)

    def test_changed_persisted_intent_cannot_submit_unapproved_text_on_retry(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        body = {'plan_id': plan['plan_id'], 'operation_id': operation}
        self.fake.drop_submissions = 2
        status, uncertain = self.call(route + '/jobs', body, 'POST')
        self.assertGreaterEqual(status, 400, uncertain)
        self.assertEqual(uncertain['status'], 'submission_unknown')
        record_file = folder / 'voice' / 'operations' / (operation + '.json')
        saved = json.loads(record_file.read_text())
        saved['payload']['text'] = 'This unapproved replacement must never be synthesized.'
        saved['payload']['paragraphs'][0]['text'] = saved['payload']['text']
        record_file.write_text(json.dumps(saved), encoding='utf8')
        before = record_file.read_bytes()
        media_before = self.snapshots(folder)
        requests_before = len(self.fake.submit_requests)
        status, rejected = self.call(route + '/jobs', body, 'POST')
        self.assertEqual(status, 409, rejected)
        self.assertEqual(len(self.fake.submit_requests), requests_before)
        self.assertEqual(record_file.read_bytes(), before)
        self.assertEqual(self.snapshots(folder), media_before)

    def test_saved_operation_configuration_cannot_redirect_the_connection(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        record_file = folder / 'voice' / 'operations' / (operation + '.json')
        saved = json.loads(record_file.read_text())
        saved['configuration']['root'] = str(self.root / 'unconfigured-service')
        record_file.write_text(json.dumps(saved), encoding='utf8')
        requests_before = list(self.fake.requests)
        status, result = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, result)
        self.assertTrue(result['stale'])
        self.assertEqual(self.fake.requests, requests_before)

    def test_stop_waiting_explicitly_releases_a_stale_operation_without_claiming_cancellation(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        previous_operation = str(uuid.uuid4())
        status, previous = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': previous_operation}, 'POST')
        self.assertEqual(status, 202, previous)
        replacement = FakeMyVoice(self.root / ('replacement-myvoice-' + uuid.uuid4().hex), self.data)
        self.addCleanup(replacement.close)
        self.addCleanup(self.call, '/api/settings', {'myvoice_directory': str(self.fake.installation)}, 'PUT')
        status, result = self.call('/api/settings', {'myvoice_directory': str(replacement.installation)}, 'PUT')
        self.assertEqual(status, 200, result)
        new_plan = self.prepare(route)
        next_body = {'plan_id': new_plan['plan_id'], 'operation_id': str(uuid.uuid4())}
        status, blocked = self.call(route + '/jobs', next_body, 'POST')
        self.assertEqual(status, 409, blocked)
        self.assertEqual(replacement.submit_requests, [])
        record_file = folder / 'voice' / 'operations' / (previous_operation + '.json')
        before = record_file.read_bytes()
        media_before = self.snapshots(folder)
        stop_route = route + '/jobs/' + previous_operation + '/stop-waiting'
        status, rejected = self.call(stop_route, {'acknowledge_continues': False}, 'POST')
        self.assertEqual(status, 400, rejected)
        self.assertEqual(record_file.read_bytes(), before)
        requests_before = list(self.fake.requests)
        replacement_before = list(replacement.requests)
        status, stopped = self.call(stop_route, {'acknowledge_continues': True}, 'POST')
        self.assertEqual(status, 200, stopped)
        self.assertTrue(stopped['waiting_stopped'])
        self.assertEqual(stopped['status'], 'queued')
        self.assertEqual(stopped['job']['status'], 'queued')
        self.assertIn('not cancelled', stopped['notice'])
        self.assertEqual(self.fake.requests, requests_before)
        self.assertEqual(replacement.requests, replacement_before)
        self.assertEqual(self.snapshots(folder), media_before)
        status, next_job = self.call(route + '/jobs', next_body, 'POST')
        self.assertEqual(status, 202, next_job)
        self.assertEqual(len(replacement.jobs), 1)
        self.assertEqual(len(self.fake.jobs), 1)
        self.assertEqual(next(iter(self.fake.jobs.values()))['status'], 'queued')
        status, historical = self.call(route + '/jobs/' + previous_operation)
        self.assertEqual(status, 200, historical)
        self.assertTrue(historical['waiting_stopped'])
        self.assertEqual(historical['status'], 'queued')

    def test_token_rotation_refreshes_only_the_private_session_without_leaking_it(self):
        _, _, route = self.project()
        self.prepare(route)
        self.fake.token = 'ROTATED_PRIVATE_MYVOICE_TOKEN'
        plan = self.prepare(route)
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 202, result)
        self.assertNotIn(self.fake.token, json.dumps(result))
        self.assertEqual(len(self.fake.jobs), 1)
        self.assertEqual(self.fake.private_history_reads, 0)

    def test_queue_full_keeps_the_old_project_and_returns_a_safe_failure(self):
        _, folder, route = self.project()
        plan = self.prepare(route)
        before = self.snapshots(folder)
        self.fake.queue_full = True
        status, result = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, result)
        self.assertEqual(result['status'], 'failed')
        self.assertEqual(len(self.fake.jobs), 0)
        self.assertEqual(self.snapshots(folder), before)
        self.assertNotIn(self.fake.token, json.dumps(result))

    def test_absent_or_incompatible_service_and_missing_voice_are_explicit_failures(self):
        registry = self.fake.data / 'service-instance.json'
        registry.unlink()
        status, result = self.call('/api/voice/providers/myvoice/status')
        self.assertEqual(status, 503, result)
        self.fake.write_registry()
        self.fake.contract_version = 2
        status, result = self.call('/api/voice/providers/myvoice/status')
        self.assertGreaterEqual(status, 400, result)
        self.fake.contract_version = 1
        self.fake.voice_missing = True
        _, _, route = self.project()
        status, result = self.call(route + '/plan', {}, 'POST')
        self.assertGreaterEqual(status, 400, result)
        self.assertEqual(self.fake.plan_requests, [])
        self.assertNotIn(self.fake.token, json.dumps(result))

    def test_redirected_service_never_reaches_an_unconfigured_destination(self):
        self.fake.redirect = 'http://127.0.0.1:1/unconfigured'
        status, result = self.call('/api/voice/providers/myvoice/status')
        self.assertGreaterEqual(status, 400, result)
        self.assertEqual(self.fake.private_history_reads, 0)
        self.assertNotIn(self.fake.token, json.dumps(result))

    def test_prepared_audio_can_be_auditioned_and_adopted_without_destroying_previous_assets(self):
        project, folder, route = self.project()
        operation, _ = self.completed_operation(project, route)
        before = self.snapshots(folder)
        take = self.prepare_audio(route, operation)
        self.assertEqual(take['duration_seconds'], 4)
        self.assertFalse(take['adopted'])
        self.assertEqual(self.snapshots(folder), before)
        status, body, media_type = self.binary(take['audio_url'])
        self.assertEqual(status, 200, body[:100])
        self.assertIn('audio/', media_type)
        self.assertEqual(body, SYNTHETIC_WAV)
        self.assertEqual(take['sha256'], hashlib.sha256(body).hexdigest())
        status, state = self.call(route + '/state')
        self.assertEqual(status, 200, state)
        self.assertEqual(state['operation']['operation_id'], operation)
        self.assertEqual(state['takes'][0]['take_id'], take['take_id'])
        adopt_route = route + '/takes/' + take['take_id'] + '/adopt'
        status, rejected = self.call(adopt_route, {'auditioned': False}, 'POST')
        self.assertEqual(status, 400, rejected)
        self.assertEqual(self.snapshots(folder), before)
        status, adopted = self.call(adopt_route, {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        self.assertTrue(adopted['take']['adopted'])
        self.assertEqual(adopted['project']['voice_take_id'], take['take_id'])
        self.assertEqual(adopted['project']['audio_duration'], 4)
        self.assertIsNone(adopted['project']['captions'])
        self.assertIsNone(adopted['project']['render'])
        self.assertRegex(adopted['project']['audio_filename'], r'^voice-take-[a-f0-9-]{36}\.wav$')
        for name in ('previous-audio.wav', 'captions.srt', 'final.mp4'):
            self.assertEqual((folder / name).read_bytes(), before[name])
        self.assertNotIn(self.fake.token, json.dumps(adopted))
        persisted = (folder / 'project.json').read_bytes()
        status, repeated = self.call(adopt_route, {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, repeated)
        self.assertTrue(repeated['reused'])
        self.assertEqual((folder / 'project.json').read_bytes(), persisted)

    def test_performance_revision_changes_only_selected_passage_and_adopts_after_audition(self):
        project, folder, route = self.project()
        text = 'Follow the painted hand toward the brush and the easel.\n\nThese visible tools give the portrait another story.'
        self.change_script(folder, text)
        source_operation, source = self.completed_operation(project, route)
        old_take = self.prepare_audio(route, source_operation)
        status, adopted = self.call(route + '/takes/' + old_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        old_master = folder / adopted['project']['audio_filename']
        old_bytes = old_master.read_bytes()
        source_file = folder / 'voice' / 'operations' / (source_operation + '.json')
        source_record = source_file.read_bytes()
        source_key = f'studio:{project["id"]}:{source_operation}'
        source_native = copy.deepcopy(self.fake.jobs[source_key])
        before = self.snapshots(folder)
        self.fake.next_audio = synthetic_wav(frequency=260)
        operation = str(uuid.uuid4())
        body = {'operation_id': operation, 'paragraph_id': 'p2',
                'settings': {'preset': 'index_tense_clear', 'speed': .95, 'seed': 121}}
        status, child = self.call(route + '/jobs/' + source_operation + '/regenerate', body, 'POST')
        self.assertEqual(status, 202, child)
        self.assertEqual(child['revision'], {'kind': 'performance', 'source_operation_id': source_operation, 'paragraph_id': 'p2'})
        self.assertNotEqual(child['operation_id'], source_operation)
        self.assertNotEqual(child['job']['id'], source['job']['id'])
        native = self.fake.jobs[f'studio:{project["id"]}:{operation}']
        self.assertEqual(native['text'], text)
        self.assertEqual(native['paragraphs'][0], source_native['paragraphs'][0])
        self.assertEqual(native['paragraphs'][1]['text'], source_native['paragraphs'][1]['text'])
        self.assertEqual((native['paragraphs'][1]['preset'], native['paragraphs'][1]['speed'], native['paragraphs'][1]['seed']),
                         ('index_tense_clear', .95, 121))
        self.assertEqual(self.fake.jobs[source_key], source_native)
        self.assertEqual(source_file.read_bytes(), source_record)
        self.assertEqual(self.snapshots(folder), before)
        self.assertTrue(all(self.fake.intent_present_before_submit))
        self.complete_revision(project, route, operation)
        take = self.prepare_audio(route, operation)
        self.assertEqual(self.binary(take['audio_url'])[1], self.fake.next_audio)
        self.assertEqual(self.call(route + '/takes/' + take['take_id'] + '/adopt', {'auditioned': False}, 'POST')[0], 400)
        self.assertEqual(self.snapshots(folder), before)
        status, adopted_child = self.call(route + '/takes/' + take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted_child)
        self.assertEqual(adopted_child['project']['voice_take_id'], take['take_id'])
        self.assertEqual(old_master.read_bytes(), old_bytes)
        self.assertEqual(self.binary(old_take['audio_url'])[1], SYNTHETIC_WAV)
        self.assertEqual(source_file.read_bytes(), source_record)

    def test_performance_revision_lost_responses_replay_frozen_intent_after_restart(self):
        project, folder, route = self.project()
        source_operation, source = self.completed_operation(project, route)
        operation = str(uuid.uuid4())
        body = {'operation_id': operation, 'paragraph_id': 'p1', 'settings': {'preset': 'index_tense_subtle'}}
        before = self.snapshots(folder)
        self.fake.drop_revisions = 2
        status, uncertain = self.call(route + '/jobs/' + source_operation + '/regenerate', body, 'POST')
        self.assertGreaterEqual(status, 400, uncertain)
        self.assertEqual(uncertain['status'], 'submission_unknown')
        self.assertEqual(len(self.fake.jobs), 2)
        self.assertEqual(len(self.fake.revision_requests), 2)
        frozen = copy.deepcopy(self.fake.revision_requests[0]['body'])
        self.assertEqual(frozen['source_external_request_id'], f'studio:{project["id"]}:{source_operation}')
        self.assertIn('seed', frozen['settings'])
        self.assertTrue(all(record['revision']['request'] == frozen for record in self.fake.revision_intents))
        record = json.loads((folder / 'voice' / 'operations' / (operation + '.json')).read_text())
        self.assertEqual(record['revision']['request'], frozen)
        self.assertEqual(record['revision']['source_job'], source['job']['id'])
        self.assertNotIn(self.fake.token, json.dumps(record))
        child_id = self.fake.jobs[f'studio:{project["id"]}:{operation}']['id']
        type(self).stop_studio()
        type(self).start_studio()
        status, replay = self.call(route + '/jobs', {'operation_id': operation, 'plan_id': uncertain['plan_id']}, 'POST')
        self.assertEqual(status, 202, replay)
        self.assertEqual(replay['job']['id'], child_id)
        self.assertEqual(len(self.fake.jobs), 2)
        self.assertTrue(all(request['body'] == frozen for request in self.fake.revision_requests))
        changed = {**body, 'settings': {'preset': 'index_tense_clear'}}
        self.assertEqual(self.call(route + '/jobs/' + source_operation + '/regenerate', changed, 'POST')[0], 409)
        self.assertEqual(self.call(route + '/jobs', {'operation_id': operation, 'plan_id': replay['plan_id']}, 'POST')[0], 202)
        self.assertEqual(len(self.fake.submit_requests), 1, 'A generic revision retry must not create a second ordinary submission.')
        self.assertEqual(self.snapshots(folder), before)

    def test_text_rebase_uses_new_approved_plan_and_preserves_old_master_for_safe_rollback(self):
        project, folder, route = self.project()
        source_operation, source = self.completed_operation(project, route)
        old_take = self.prepare_audio(route, source_operation)
        status, adopted = self.call(route + '/takes/' + old_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        old_master = folder / adopted['project']['audio_filename']
        old_bytes = old_master.read_bytes()
        source_key = f'studio:{project["id"]}:{source_operation}'
        source_native = copy.deepcopy(self.fake.jobs[source_key])
        revised_text = SCRIPT + '\n\nLook at the light falling across the canvas.'
        self.change_script(folder, revised_text)
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        body = {'operation_id': operation, 'plan_id': plan['plan_id']}
        self.fake.next_audio = synthetic_wav(frequency=310)
        before = self.snapshots(folder)
        status, child = self.call(route + '/jobs/' + source_operation + '/rebase', body, 'POST')
        self.assertEqual(status, 202, child)
        native = self.fake.jobs[f'studio:{project["id"]}:{operation}']
        self.assertEqual(native['source_job'], source['job']['id'])
        self.assertEqual(native['revision_kind'], 'text_rebase')
        self.assertEqual(native['text'], revised_text)
        self.assertEqual(native['paragraphs'], self.native_paragraphs(plan))
        self.assertEqual(self.fake.jobs[source_key], source_native)
        self.assertEqual(self.snapshots(folder), before)
        status, history = self.call(route + '/takes')
        self.assertEqual(status, 200, history)
        self.assertTrue(next(take for take in history['takes'] if take['take_id'] == old_take['take_id'])['stale'])
        self.assertEqual(self.call(route + '/takes/' + old_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 409)
        self.complete_revision(project, route, operation)
        new_take = self.prepare_audio(route, operation)
        self.assertEqual(self.binary(new_take['audio_url'])[1], self.fake.next_audio)
        status, adopted_new = self.call(route + '/takes/' + new_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted_new)
        self.assertEqual(adopted_new['project']['voice_take_id'], new_take['take_id'])
        self.assertEqual(old_master.read_bytes(), old_bytes)
        self.assertEqual(self.call(route + '/takes/' + old_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 409)
        self.change_script(folder, SCRIPT)
        status, restored = self.call(route + '/takes/' + old_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, restored)
        self.assertEqual(restored['project']['voice_take_id'], old_take['take_id'])
        self.assertEqual(self.fake.jobs[source_key], source_native)
        self.assertEqual(old_master.read_bytes(), old_bytes)

    def test_voice_revisions_reject_unapproved_text_controls_foreign_owners_and_operation_reuse(self):
        project, folder, route = self.project()
        source_operation, _ = self.completed_operation(project, route)
        before = self.snapshots(folder)
        base = {'operation_id': str(uuid.uuid4()), 'paragraph_id': 'p1', 'settings': {'preset': 'index_calm'}}
        invalid = [
            {**base, 'text': 'An unapproved rewrite.'},
            {**base, 'settings': {'text': 'A hidden rewrite.'}},
            {**base, 'settings': {'seed': -1}},
            {**base, 'settings': {'speed': 1.5}},
            {**base, 'settings': {'voice_id': str(uuid.uuid4())}},
            {**base, 'settings': {'preset': 'imagined-emotion'}},
            {**base, 'paragraph_id': 'p2'},
        ]
        for body in invalid:
            with self.subTest(body=body):
                self.assertEqual(self.call(route + '/jobs/' + source_operation + '/regenerate', body, 'POST')[0], 400)
        _, _, other_route = self.project()
        self.assertEqual(self.call(other_route + '/jobs/' + source_operation + '/regenerate', base, 'POST')[0], 404)
        original_owner = self.fake.jobs[f'studio:{project["id"]}:{source_operation}']['external_request_id']
        self.fake.jobs[original_owner]['external_request_id'] = 'foreign:operation'
        self.assertEqual(self.call(route + '/jobs/' + source_operation + '/regenerate', base, 'POST')[0], 409)
        self.fake.jobs[original_owner]['external_request_id'] = original_owner
        self.assertEqual(self.fake.revision_requests, [])
        self.assertEqual(len(self.fake.jobs), 1)
        self.assertEqual(self.snapshots(folder), before)
        self.change_script(folder, SCRIPT + ' Newly approved words require a text rebase.')
        edited = self.snapshots(folder)
        self.assertEqual(self.call(route + '/jobs/' + source_operation + '/regenerate', base, 'POST')[0], 409)
        self.assertEqual(self.fake.revision_requests, [])
        self.assertEqual(self.snapshots(folder), edited)

    def test_text_rebase_lost_responses_replay_one_native_child_and_reject_new_plan_for_same_operation(self):
        project, folder, route = self.project()
        source_operation, _ = self.completed_operation(project, route)
        revised_text = SCRIPT + ' The painter holds the tools in plain view.'
        self.change_script(folder, revised_text)
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        body = {'operation_id': operation, 'plan_id': plan['plan_id']}
        before = self.snapshots(folder)
        self.fake.drop_revisions = 2
        status, uncertain = self.call(route + '/jobs/' + source_operation + '/rebase', body, 'POST')
        self.assertGreaterEqual(status, 400, uncertain)
        self.assertEqual(uncertain['status'], 'submission_unknown')
        self.assertEqual(len(self.fake.jobs), 2)
        frozen = copy.deepcopy(self.fake.revision_requests[0]['body'])
        self.assertEqual(frozen['text'], revised_text)
        self.assertEqual(frozen['paragraphs'], self.native_paragraphs(plan))
        child_id = self.fake.jobs[f'studio:{project["id"]}:{operation}']['id']
        type(self).stop_studio()
        type(self).start_studio()
        status, replay = self.call(route + '/jobs', {'operation_id': operation, 'plan_id': uncertain['plan_id']}, 'POST')
        self.assertEqual(status, 202, replay)
        self.assertEqual(replay['job']['id'], child_id)
        replacement = self.prepare(route)
        status, conflict = self.call(route + '/jobs/' + source_operation + '/rebase',
                                     {**body, 'plan_id': replacement['plan_id']}, 'POST')
        self.assertEqual(status, 409, conflict)
        self.assertEqual(len(self.fake.jobs), 2)
        self.assertTrue(all(request['body'] == frozen for request in self.fake.revision_requests))
        self.assertTrue(all(record['revision']['request'] == frozen for record in self.fake.revision_intents))
        self.assertEqual(self.snapshots(folder), before)
        self.assertEqual(len(self.fake.submit_requests), 1, 'Rebase reconciliation must dispatch the frozen native revision command.')

    def test_catalog_changes_refuse_prepared_jobs_and_revisions_without_new_native_work(self):
        project, folder, route = self.project()
        source_operation, _ = self.completed_operation(project, route)
        revised = SCRIPT + '\n\nThe easel points toward the edge of the scene.'
        self.change_script(folder, revised)
        rebase_plan = self.prepare(route)
        self.change_script(folder, SCRIPT)
        ordinary_plan = self.prepare(route)
        before = self.snapshots(folder)
        original_description = PRESETS[0]['description']
        try:
            PRESETS[0]['description'] = 'A changed native preset catalog requiring a fresh reviewed plan.'
            status, rejected = self.call(route + '/jobs', {'operation_id': str(uuid.uuid4()),
                'plan_id': ordinary_plan['plan_id']}, 'POST')
            self.assertEqual(status, 409, rejected)
            self.assertIn('catalog changed', rejected['detail'])
            status, rejected = self.call(route + '/jobs/' + source_operation + '/regenerate', {
                'operation_id': str(uuid.uuid4()), 'paragraph_id': 'p1', 'settings': {'preset': 'index_tense_subtle'}}, 'POST')
            self.assertEqual(status, 409, rejected)
            self.assertIn('catalog changed', rejected['detail'])
            self.assertEqual(self.snapshots(folder), before)
            self.change_script(folder, revised)
            status, rejected = self.call(route + '/jobs/' + source_operation + '/rebase', {
                'operation_id': str(uuid.uuid4()), 'plan_id': rebase_plan['plan_id']}, 'POST')
            self.assertEqual(status, 409, rejected)
            self.assertIn('catalog changed', rejected['detail'])
            self.assertEqual(len(self.fake.jobs), 1)
            self.assertEqual(self.fake.revision_requests, [])
        finally:
            PRESETS[0]['description'] = original_description

    def test_glossary_changed_after_planning_or_during_synthesis_cannot_adopt_stale_audio(self):
        project, folder, route = self.project()
        display = 'Adélaïde holds a brush. The tools guide attention across the studio scene.'
        self.change_script(folder, display)
        old_plan = self.prepare(route)
        entry = {'id': str(uuid.uuid4()), 'display': 'Adélaïde', 'spoken': 'Ah day la eed',
                 'enabled': True, 'auditioned': False}
        glossary_route = route.removesuffix('/voice') + '/pronunciation'
        self.assertEqual(self.call(glossary_route, {'entries': [entry]}, 'PUT')[0], 200)
        before = self.snapshots(folder)
        status, rejected = self.call(route + '/jobs', {'operation_id': str(uuid.uuid4()),
            'plan_id': old_plan['plan_id']}, 'POST')
        self.assertEqual(status, 409, rejected)
        self.assertEqual(self.fake.jobs, {})
        self.assertEqual(self.snapshots(folder), before)
        fresh = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'operation_id': operation, 'plan_id': fresh['plan_id']}, 'POST')
        self.assertEqual(status, 202, submitted)
        self.assertEqual(self.call(glossary_route, {'entries': [{**entry, 'spoken': 'A different spelling'}]}, 'PUT')[0], 200)
        self.complete_revision(project, route, operation)
        status, rejected = self.call(route + '/jobs/' + operation + '/prepare-audio', {}, 'POST')
        self.assertEqual(status, 409, rejected)
        self.assertEqual((folder / 'previous-audio.wav').read_bytes(), b'PREVIOUS_APPROVED_AUDIO')
        self.assertEqual(self.fake.audio_reads, [], 'Stale pronunciation is detected before downloading an unusable take.')

    def test_pronunciation_generation_keeps_display_script_and_tracks_spoken_master_provenance(self):
        project, folder, route = self.project()
        display = '🎨 Adélaïde Labille-Guiard holds a brush.\n\nThe studio tools guide our attention.'
        spoken = '🎨 Ah day la eed La bee Gui ard holds a brush.\n\nThe studio tools guide our attention.'
        self.change_script(folder, display)
        entry = {'id': str(uuid.uuid4()), 'display': 'Adélaïde Labille-Guiard',
                 'spoken': 'Ah day la eed La bee Gui ard', 'enabled': True, 'auditioned': False}
        status, glossary = self.call(route.removesuffix('/voice') + '/pronunciation', {'entries': [entry]}, 'PUT')
        self.assertEqual(status, 200, glossary)
        self.assertEqual(glossary['project']['package']['script'], display)
        self.assertEqual(glossary['project']['package']['status'], 'editor_approved')
        self.assertEqual(glossary['preview']['spoken_text'], spoken)
        plan = self.prepare(route)
        self.assertEqual(plan['pronunciation']['display_text'], display)
        self.assertEqual(plan['pronunciation']['spoken_text'], spoken)
        self.assertEqual(plan['plan']['paragraphs'][0]['display_text'], display.split('\n\n')[0])
        self.assertEqual(plan['plan']['paragraphs'][0]['text'], spoken.split('\n\n')[0])
        self.assertEqual(self.fake.plan_requests[-1]['text'], spoken)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        native = self.fake.jobs[f'studio:{project["id"]}:{operation}']
        self.assertEqual(native['text'], spoken)
        record = json.loads((folder / 'voice' / 'operations' / (operation + '.json')).read_text(encoding='utf8'))
        self.assertEqual(record['script_sha256'], hashlib.sha256(display.encode()).hexdigest())
        self.assertEqual(record['spoken_sha256'], hashlib.sha256(spoken.encode()).hexdigest())
        self.assertEqual(record['pronunciation']['signature'], plan['pronunciation']['signature'])
        self.complete_revision(project, route, operation)
        take = self.prepare_audio(route, operation)
        status, adopted = self.call(route + '/takes/' + take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        self.assertEqual(adopted['project']['package']['script'], display)
        self.assertEqual(adopted['project']['voice_manifest']['pronunciation']['spoken_text'], spoken)
        manifest = json.loads((folder / 'voice' / 'takes' / (take['take_id'] + '.json')).read_text(encoding='utf8'))
        self.assertEqual(manifest['request']['text'], spoken)
        self.assertEqual(manifest['script_sha256'], hashlib.sha256(display.encode()).hexdigest())
        self.assertEqual(manifest['spoken_sha256'], hashlib.sha256(spoken.encode()).hexdigest())
        self.assertFalse(entry['auditioned'], 'Generating a take cannot claim glossary-specific human approval.')
        self.assertEqual((folder / 'previous-audio.wav').read_bytes(), b'PREVIOUS_APPROVED_AUDIO')

    def test_effective_glossary_changes_invalidate_takes_and_restoring_the_spelling_allows_rollback(self):
        project, folder, route = self.project()
        display = 'Adélaïde holds the brush. The tools help tell the visible studio story.'
        self.change_script(folder, display)
        entry = {'id': str(uuid.uuid4()), 'display': 'Adélaïde', 'spoken': 'Ah day la eed',
                 'enabled': True, 'auditioned': False}
        glossary_route = route.removesuffix('/voice') + '/pronunciation'
        self.assertEqual(self.call(glossary_route, {'entries': [entry]}, 'PUT')[0], 200)
        operation, _ = self.completed_operation(project, route)
        original_take = self.prepare_audio(route, operation)
        status, adopted = self.call(route + '/takes/' + original_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        master = folder / adopted['project']['audio_filename']
        original_bytes = master.read_bytes()
        unused = {'id': str(uuid.uuid4()), 'display': 'Leonardo', 'spoken': 'Lay oh nar doh',
                  'enabled': True, 'auditioned': False}
        self.assertEqual(self.call(glossary_route, {'entries': [entry, unused]}, 'PUT')[0], 200)
        self.assertFalse(self.call(route + '/takes')[1]['takes'][0]['stale'])
        self.assertEqual(self.call(route + '/jobs', {'plan_id': self.call(route + '/state')[1]['plan']['plan_id'],
                         'operation_id': operation}, 'POST')[0], 202)
        changed = {**entry, 'spoken': 'A different spoken spelling'}
        status, updated = self.call(glossary_route, {'entries': [changed]}, 'PUT')
        self.assertEqual(status, 200, updated)
        self.assertTrue(updated['project']['voice_pronunciation_stale'])
        self.assertTrue(self.call(route + '/takes')[1]['takes'][0]['stale'])
        self.assertEqual(self.call(route + '/takes/' + original_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 409)
        self.assertEqual(self.binary(original_take['audio_url'])[1], original_bytes)
        self.assertEqual(master.read_bytes(), original_bytes)
        self.assertEqual(self.call(route + '/jobs/' + operation)[1]['stale'], True)
        status, restored_glossary = self.call(glossary_route, {'entries': [entry]}, 'PUT')
        self.assertEqual(status, 200, restored_glossary)
        self.assertFalse(restored_glossary['project']['voice_pronunciation_stale'])
        status, restored = self.call(route + '/takes/' + original_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, restored)
        self.assertTrue(restored['reused'])
        self.assertEqual(len(self.fake.jobs), 1, 'A glossary edit or rollback never silently starts synthesis.')

    def test_pronunciation_performance_revision_and_text_rebase_preserve_both_forms(self):
        project, folder, route = self.project()
        display = 'Adélaïde holds a brush.\n\nThe studio tools guide our attention.'
        self.change_script(folder, display)
        entry = {'id': str(uuid.uuid4()), 'display': 'Adélaïde', 'spoken': 'Ah day la eed',
                 'enabled': True, 'auditioned': False}
        glossary_route = route.removesuffix('/voice') + '/pronunciation'
        self.assertEqual(self.call(glossary_route, {'entries': [entry]}, 'PUT')[0], 200)
        source_operation, _ = self.completed_operation(project, route)
        source_native = copy.deepcopy(self.fake.jobs[f'studio:{project["id"]}:{source_operation}'])
        performance_id = str(uuid.uuid4())
        status, performance = self.call(route + '/jobs/' + source_operation + '/regenerate', {
            'operation_id': performance_id, 'paragraph_id': 'p2', 'settings': {'preset': 'index_tense_subtle', 'speed': .95}}, 'POST')
        self.assertEqual(status, 202, performance)
        self.assertEqual(performance['job']['text'], display.replace(entry['display'], entry['spoken']))
        self.complete_revision(project, route, performance_id)
        performance_take = self.prepare_audio(route, performance_id)
        self.assertEqual(self.call(route + '/takes/' + performance_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 200)
        revised_display = display + '\n\nLook again at Adélaïde and the light.'
        self.change_script(folder, revised_display)
        plan = self.prepare(route)
        rebase_id = str(uuid.uuid4())
        status, rebase = self.call(route + '/jobs/' + performance_id + '/rebase', {
            'operation_id': rebase_id, 'plan_id': plan['plan_id']}, 'POST')
        self.assertEqual(status, 202, rebase)
        self.assertEqual(rebase['job']['text'], revised_display.replace(entry['display'], entry['spoken']))
        self.complete_revision(project, route, rebase_id)
        rebased_take = self.prepare_audio(route, rebase_id)
        status, adopted = self.call(route + '/takes/' + rebased_take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        self.assertEqual(adopted['project']['package']['script'], revised_display)
        self.assertEqual(adopted['project']['voice_manifest']['pronunciation']['display_text'], revised_display)
        self.assertEqual(self.fake.jobs[f'studio:{project["id"]}:{source_operation}'], source_native)

    def test_pronunciation_expansion_limit_and_unreviewed_text_stop_before_native_submission(self):
        project, folder, route = self.project()
        text = ' '.join(['A'] * 12)
        self.change_script(folder, text)
        entry = {'id': str(uuid.uuid4()), 'display': 'A', 'spoken': 'B' * 180, 'enabled': True, 'auditioned': False}
        before = self.snapshots(folder)
        status, rejected = self.call(route.removesuffix('/voice') + '/pronunciation', {'entries': [entry]}, 'PUT')
        self.assertEqual(status, 400, rejected)
        self.assertIn('2,000 spoken Unicode characters', rejected['detail'])
        self.assertEqual(self.snapshots(folder), before)
        self.assertEqual(self.fake.plan_requests, [])
        self.assertEqual(self.fake.jobs, {})

    def test_preparing_the_same_master_reuses_only_an_existing_valid_take(self):
        project, folder, route = self.project()
        operation, _ = self.completed_operation(project, route)
        before = self.snapshots(folder)
        first = self.prepare_audio(route, operation)
        again = self.prepare_audio(route, operation)
        self.assertEqual(first['take_id'], again['take_id'])
        self.assertTrue(again.get('cache_reused'))
        status, history = self.call(route + '/takes')
        self.assertEqual(status, 200, history)
        self.assertEqual(len(history['takes']), 1)
        self.assertEqual(self.snapshots(folder), before)
        self.assertGreaterEqual(len(self.fake.audio_reads), 1)

    def test_take_history_restores_previous_master_and_refuses_a_take_for_new_text(self):
        project, folder, route = self.project()
        first_operation, _ = self.completed_operation(project, route)
        first = self.prepare_audio(route, first_operation)
        self.assertEqual(self.call(route + '/takes/' + first['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 200)
        with self.fake.lock:
            self.fake.next_audio = synthetic_wav(frequency=260)
        second_operation, _ = self.completed_operation(project, route)
        second = self.prepare_audio(route, second_operation)
        self.assertNotEqual(second['take_id'], first['take_id'])
        status, changed = self.call(route + '/takes/' + second['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, changed)
        status, restored = self.call(route + '/takes/' + first['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, restored)
        self.assertEqual(restored['project']['voice_take_id'], first['take_id'])
        self.assertEqual(self.binary(first['audio_url'])[1], SYNTHETIC_WAV)
        stored = json.loads((folder / 'project.json').read_text())
        stored['package']['script'] = SCRIPT + ' This newer text has different words.'
        (folder / 'project.json').write_text(json.dumps(stored), encoding='utf8')
        before = self.snapshots(folder)
        status, rejected = self.call(route + '/takes/' + second['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 409, rejected)
        self.assertEqual(self.snapshots(folder), before)
        status, history = self.call(route + '/takes')
        self.assertEqual(status, 200, history)
        self.assertTrue(all(take['stale'] for take in history['takes']))

    def test_adopting_a_take_preserves_independent_music_and_publishing_edits(self):
        project, folder, route = self.project()
        operation, _ = self.completed_operation(project, route)
        take = self.prepare_audio(route, operation)
        stored = json.loads((folder / 'project.json').read_text())
        stored['music_filename'] = 'independent-music.wav'
        stored['package']['metadata'] = {'title': 'An independently revised title'}
        (folder / 'project.json').write_text(json.dumps(stored), encoding='utf8')
        status, adopted = self.call(route + '/takes/' + take['take_id'] + '/adopt', {'auditioned': True}, 'POST')
        self.assertEqual(status, 200, adopted)
        self.assertEqual(adopted['project']['music_filename'], 'independent-music.wav')
        self.assertEqual(adopted['project']['package']['metadata']['title'], 'An independently revised title')

    def test_bad_or_changed_remote_audio_does_not_create_a_take_or_replace_media(self):
        project, folder, route = self.project()
        operation, _ = self.completed_operation(project, route)
        before = self.snapshots(folder)
        for payload in (b'NOT_A_WAVE_FILE', SYNTHETIC_WAV[:90], synthetic_wav(seconds=1)):
            with self.subTest(size=len(payload)):
                self.fake.audio_override = payload
                status, rejected = self.call(route + '/jobs/' + operation + '/prepare-audio', {}, 'POST')
                self.assertGreaterEqual(status, 400, rejected)
                self.assertEqual(self.snapshots(folder), before)
        self.fake.audio_override = None
        take = self.prepare_audio(route, operation)
        self.assertEqual(take['duration_seconds'], 4)

    def test_gpu_preflight_rejects_low_memory_and_unavailable_driver_before_submit(self):
        for mode in ('low-memory', 'unavailable'):
            with self.subTest(mode=mode):
                _, folder, route = self.project()
                plan = self.prepare(route)
                before = self.snapshots(folder)
                self.fake.preflight_mode = mode
                previous = len(self.fake.submit_requests)
                status, rejected = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
                self.assertGreaterEqual(status, 400, rejected)
                self.assertEqual(len(self.fake.submit_requests), previous)
                self.assertEqual(self.snapshots(folder), before)
                self.assertGreaterEqual(len(self.fake.preflight_requests), 1)
                self.fake.preflight_mode = 'ready'

    def test_gpu_preflight_accepts_a_warm_engine_without_requiring_free_memory_again(self):
        _, _, route = self.project()
        plan = self.prepare(route)
        self.fake.preflight_mode = 'warm'
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 202, submitted)
        self.assertGreaterEqual(len(self.fake.preflight_requests), 1)
        self.assertEqual(len(self.fake.submit_requests), 1)

    def test_gpu_preflight_releases_only_an_idle_previous_engine_before_retrying(self):
        _, _, route = self.project()
        plan = self.prepare(route)
        self.fake.preflight_mode = 'release-required'
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 202, submitted)
        self.assertEqual(self.fake.release_calls, 1)
        self.assertGreaterEqual(len(self.fake.preflight_requests), 2)
        self.assertEqual(len(self.fake.submit_requests), 1)

    def test_cancel_queued_job_is_owned_and_does_not_cancel_the_neighbouring_project(self):
        project, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        other, other_folder, other_route = self.project()
        other_plan = self.prepare(other_route)
        other_operation = str(uuid.uuid4())
        self.assertEqual(self.call(other_route + '/jobs', {'plan_id': other_plan['plan_id'], 'operation_id': other_operation}, 'POST')[0], 202)
        requests_before = list(self.fake.requests)
        self.assertEqual(self.call(other_route + '/jobs/' + operation + '/cancel', {}, 'POST')[0], 404)
        self.assertEqual(self.call(route + '/jobs/' + submitted['job']['id'] + '/cancel', {}, 'POST')[0], 404)
        self.assertEqual(self.call(route + '/jobs/' + operation + '/cancel', {'job_id': submitted['job']['id']}, 'POST')[0], 400)
        self.assertEqual(self.fake.requests, requests_before)
        before = self.snapshots(folder)
        neighbour_before = self.snapshots(other_folder)
        status, cancelled = self.call(route + '/jobs/' + operation + '/cancel', {}, 'POST')
        self.assertEqual(status, 200, cancelled)
        self.assertEqual(cancelled['status'], 'cancelled')
        self.assertEqual(cancelled['job']['status'], 'cancelled')
        self.assertFalse(cancelled['waiting_stopped'])
        self.assertEqual(self.fake.cancel_requests[-1]['body'], {'external_request_id': f'studio:{project["id"]}:{operation}'})
        self.assertEqual(self.fake.cancel_requests[-1]['job_id'], submitted['job']['id'])
        self.assertEqual(self.fake.jobs[f'studio:{other["id"]}:{other_operation}']['status'], 'queued')
        self.assertEqual(self.snapshots(folder), before)
        self.assertEqual(self.snapshots(other_folder), neighbour_before)
        self.assertNotIn('PRIVATE_EVENT_PATH', json.dumps(cancelled))
        self.assertNotIn('model-progress-path', json.dumps(cancelled))

    def test_active_cancellation_is_not_confirmed_until_worker_reports_cancelled_and_progress_is_sanitized(self):
        project, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        self.assertEqual(self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')[0], 202)
        with self.fake.lock:
            job = self.fake.jobs[f'studio:{project["id"]}:{operation}']
            job['status'] = 'running'
            self.fake.event(job, 'starting')
            self.fake.event(job, 'model_loading', warm_start=False)
            self.fake.event(job, 'model_loaded', warm_start=False)
            self.fake.event(job, 'paragraph', paragraph_id='p1', completed_passages=0, total_passages=1)
        before = self.snapshots(folder)
        status, progress = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, progress)
        events = progress['job']['events']
        self.assertEqual(events[-1]['phase'], 'paragraph')
        self.assertEqual(events[-1]['paragraph_id'], 'p1')
        self.assertEqual(events[-1]['total_passages'], 1)
        self.assertTrue(all(event.get('progress') is None for event in events))
        self.assertEqual([event['seq'] for event in events], sorted(event['seq'] for event in events))
        self.assertTrue(all(event['job_id'] == job['id'] for event in events))
        self.assertNotIn('PRIVATE_EVENT_PATH', json.dumps(progress))
        edited = json.loads((folder / 'project.json').read_text())
        edited['package']['script'] = SCRIPT + ' A newer saved script must not prevent cancellation of the earlier job.'
        (folder / 'project.json').write_text(json.dumps(edited), encoding='utf8')
        before = self.snapshots(folder)
        status, requested = self.call(route + '/jobs/' + operation + '/cancel', {}, 'POST')
        self.assertIn(status, (200, 202), requested)
        self.assertEqual(requested['status'], 'cancel_requested')
        self.assertEqual(requested['job']['status'], 'cancel_requested')
        self.assertFalse(requested['waiting_stopped'])
        self.assertEqual(requested['job']['events'][-1]['phase'], 'cancel_requested')
        self.assertEqual(self.snapshots(folder), before)
        with self.fake.lock:
            job['status'] = 'cancelled'
            self.fake.event(job, 'cancelled')
        status, confirmed = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, confirmed)
        self.assertEqual(confirmed['status'], 'cancelled')
        self.assertEqual(confirmed['job']['events'][-1]['phase'], 'cancelled')
        self.assertEqual(self.snapshots(folder), before)

    def test_cancel_of_completed_job_keeps_its_adopted_master_and_project(self):
        project, folder, route = self.project()
        operation, _ = self.completed_operation(project, route)
        take = self.prepare_audio(route, operation)
        self.assertEqual(self.call(route + '/takes/' + take['take_id'] + '/adopt', {'auditioned': True}, 'POST')[0], 200)
        before = self.snapshots(folder)
        wav_before = self.binary(take['audio_url'])[1]
        status, terminal = self.call(route + '/jobs/' + operation + '/cancel', {}, 'POST')
        self.assertEqual(status, 200, terminal)
        self.assertEqual(terminal['status'], 'completed')
        self.assertFalse(terminal['waiting_stopped'])
        self.assertEqual(self.snapshots(folder), before)
        self.assertEqual(self.binary(take['audio_url'])[1], wav_before)
        status, state = self.call(route + '/state')
        self.assertEqual(status, 200, state)
        self.assertEqual(state['takes'][0]['take_id'], take['take_id'])
        self.assertTrue(state['takes'][0]['adopted'])

    def test_lost_cancel_response_does_not_claim_confirmation_and_poll_reconciles_the_result(self):
        project, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        before = self.snapshots(folder)
        self.fake.drop_cancellations = 3
        status, uncertain = self.call(route + '/jobs/' + operation + '/cancel', {}, 'POST')
        self.assertGreaterEqual(status, 400, uncertain)
        self.assertNotEqual(uncertain['status'], 'cancelled')
        self.assertNotEqual(uncertain['job']['status'], 'cancelled')
        self.assertIn(uncertain['status'], ('queued', 'running', 'cancel_requested', 'cancellation_unconfirmed'))
        self.assertFalse(uncertain['waiting_stopped'])
        persisted = json.loads((folder / 'voice' / 'operations' / (operation + '.json')).read_text())
        self.assertNotEqual(persisted['status'], 'cancelled')
        self.assertEqual(len(self.fake.submit_requests), 1)
        self.assertTrue(all(call['job_id'] == submitted['job']['id'] for call in self.fake.cancel_requests))
        self.assertEqual(self.snapshots(folder), before)
        status, blocked = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        self.assertEqual(status, 409, blocked)
        self.assertEqual(len(self.fake.submit_requests), 1)
        status, reconciled = self.call(route + '/jobs/' + operation)
        self.assertEqual(status, 200, reconciled)
        self.assertEqual(reconciled['status'], 'cancelled')
        self.assertFalse(reconciled['waiting_stopped'])
        self.assertEqual(self.snapshots(folder), before)

    def test_latest_plan_survives_state_reload_after_an_earlier_operation_finished(self):
        project, _, route = self.project()
        operation, submitted = self.completed_operation(project, route)
        latest = self.prepare(route, engine='cosyvoice')
        self.assertNotEqual(latest['plan_id'], submitted['plan_id'])
        status, restored = self.call(route + '/state')
        self.assertEqual(status, 200, restored)
        self.assertEqual(restored['operation']['operation_id'], operation)
        self.assertEqual(restored['operation']['plan_id'], submitted['plan_id'])
        self.assertEqual(restored['plan']['plan_id'], latest['plan_id'])

    def test_cancel_owned_job_still_works_after_selected_voice_changes_in_the_same_data_directory(self):
        project, folder, route = self.project()
        plan = self.prepare(route)
        operation = str(uuid.uuid4())
        status, submitted = self.call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': operation}, 'POST')
        self.assertEqual(status, 202, submitted)
        selected_voice = str(uuid.uuid4())
        self.addCleanup(self.call, '/api/settings', {'myvoice_voice_id': VOICE_ID}, 'PUT')
        status, configured = self.call('/api/settings', {'myvoice_voice_id': selected_voice}, 'PUT')
        self.assertEqual(status, 200, configured)
        before = self.snapshots(folder)
        requests_before = len(self.fake.requests)
        status, cancelled = self.call(route + '/jobs/' + operation + '/cancel', {}, 'POST')
        self.assertEqual(status, 200, cancelled)
        self.assertEqual(cancelled['status'], 'cancelled')
        self.assertEqual(cancelled['job']['voice_id'], VOICE_ID)
        self.assertTrue(cancelled['stale'])
        self.assertFalse(cancelled['waiting_stopped'])
        self.assertFalse(any(path.startswith('/api/integration/voices/')
                             for _, path in self.fake.requests[requests_before:]))
        self.assertEqual(self.call('/api/settings')[1]['myvoice_voice_id'], selected_voice)
        self.assertEqual(self.fake.cancel_requests[-1]['body'], {'external_request_id': f'studio:{project["id"]}:{operation}'})
        self.assertEqual(self.snapshots(folder), before)


if __name__ == '__main__':
    unittest.main()
