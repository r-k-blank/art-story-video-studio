"""Opt-in real local TTS QA; never part of the routine test runner.

Uses the installed MyVoice models and a COPY of the selected reference. It
creates isolated Studio/MyVoice data and prepares an audition take, without
claiming human approval, adopting audio or publishing anything.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run', action='store_true', help='Run the real GPU test using installed models.')
    parser.add_argument('--myvoice-root', default='D:/MyVoice')
    args = parser.parse_args()
    if not args.run:
        parser.error('This optional test requires --run; it allocates the local GPU.')
    studio = Path(__file__).resolve().parents[1]
    myvoice = Path(args.myvoice_root).resolve()
    voice_id = '664d5833-ce69-44d0-bbab-35e0771f2987'
    source = myvoice / 'data' / 'voices' / voice_id / 'reference.wav'
    original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    output = studio / 'build' / 'qa-voice' / datetime.now(timezone.utc).strftime('gpu-smoke-%Y%m%d-%H%M%S')
    output.mkdir(parents=True, exist_ok=False)
    data = output / 'myvoice-data'
    studio_data = output / 'studio-data'
    os.environ['MYVOICE_DATA'] = str(data)
    for key in ('HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_DATASETS_OFFLINE'):
        os.environ[key] = '1'
    sys.path.insert(0, str(myvoice))
    from myvoice.gpu_resources import gpu_preflight
    from myvoice.server import Application, Server
    preflight = gpu_preflight('indextts')
    if not preflight['ready']:
        print(json.dumps({'status': 'not_run', 'reason': 'insufficient_free_vram', 'preflight': preflight}), flush=True)
        return 0
    app = Application(data=data)
    server = Server(('127.0.0.1', 0), app)
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
    thread.start()
    voice_folder = app.store.folder('voices', voice_id)
    voice_folder.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, voice_folder / 'reference.wav')
    metadata = json.loads((source.parent / 'metadata.json').read_text(encoding='utf-8'))
    app.store.save('voices', {'id': voice_id, 'name': 'Joseff - isolated integration QA', 'duration': metadata['duration']})
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
    environment = {**os.environ, 'PORT': str(port), 'ART_VIDEO_DATA_DIR': str(studio_data),
                   'ART_VIDEO_MYVOICE_DIR': str(myvoice), 'ART_VIDEO_MYVOICE_VOICE_ID': voice_id,
                   'OLLAMA_URL': 'http://127.0.0.1:1'}
    for name in ('OPENAI_API_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'NODE_OPTIONS'):
        environment.pop(name, None)
    log = (output / 'studio.log').open('w', encoding='utf-8')
    process = subprocess.Popen(['node', 'node_modules/tsx/dist/cli.mjs', 'server.ts'], cwd=studio, env=environment,
        stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    base = f'http://127.0.0.1:{port}'
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    token = None
    def call(route, body=None, method='GET'):
        headers = {'X-Studio-Token': token} if token else {}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode('utf-8'); headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(base + route, data=payload, method=method, headers=headers)
        try:
            with opener.open(request, timeout=75) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise RuntimeError(error.read().decode('utf-8', errors='replace')) from error
    result = {'qa_only': True, 'human_auditioned': False, 'adopted': False, 'preflight': preflight}
    try:
        for _ in range(150):
            try:
                with opener.open(base, timeout=1) as response: html = response.read().decode('utf-8')
                token = re.search(r'name="studio-token" content="([a-f0-9]+)"', html).group(1)
                break
            except OSError:
                if process.poll() is not None: raise RuntimeError('The isolated Studio server exited.')
                time.sleep(.1)
        if not token: raise RuntimeError('The isolated Studio server did not start.')
        project = call('/api/projects', {'artist': 'Isolated local voice QA', 'artwork_title': 'Synthetic observation',
            'requested_seconds': 30, 'image_rights_confirmed': True}, 'POST')
        folder = studio_data / 'projects' / project['id']
        file = folder / 'project.json'
        project = json.loads(file.read_text(encoding='utf-8'))
        script = ('Follow the painted hand toward the brush and the easel.\n\n'
                  'A small detail can change how you read the whole scene.')
        project['package'] = {'status': 'editor_approved', 'script': script,
            'story': {'narrative_beats': [
                {'role': 'hook', 'excerpt': 'Follow the painted hand toward the brush and the easel.'},
                {'role': 'detail', 'excerpt': 'A small detail can change how you read the whole scene.'}]},
            'visual_beats': [], 'metadata': {}}
        # Fixture approval is confined to this disposable QA project. This is
        # neither editorial approval nor adoption in a user's real project.
        file.write_text(json.dumps(project), encoding='utf-8')
        before = file.read_bytes()
        route = f'/api/projects/{project["id"]}/voice'
        plan = call(route + '/plan', {'engine': 'indextts', 'mode': 'narrative',
            'profile_id': 'joseff_documentary_v1', 'intensity': 'calm', 'speed': 1.0, 'pause_ms': 200}, 'POST')
        assert plan['pace'] == {'speed': 1.0, 'pause_ms': 200}, 'The saved voice plan must match the MyVoice native pace.'
        assert plan['direction']['intensity'] == 'calm', 'The audition must retain the calm native MyVoice preset.'
        assert plan['direction']['story_alignment'] == 'exact', 'Narrative emphasis must match the exact story beats.'
        assert all(abs(row['speed'] - 1.0) < 1e-9 and row['preset'] == 'index_calm' for row in plan['plan']['paragraphs']), 'Each canonical passage must retain the native calm voice controls.'
        assert len(plan['plan']['paragraphs']) == 2, 'This audition must exercise a pause between two canonical passages.'
        import uuid
        operation = call(route + '/jobs', {'plan_id': plan['plan_id'], 'operation_id': str(uuid.uuid4())}, 'POST')
        started = time.monotonic(); last_phase = None
        while operation['status'] in ('queued', 'running', 'submitting'):
            events = operation.get('job', {}).get('events', [])
            phase = events[-1]['phase'] if events else operation['status']
            if phase != last_phase:
                print(json.dumps({'phase': phase, 'elapsed_seconds': round(time.monotonic() - started, 1)}), flush=True)
                last_phase = phase
            if time.monotonic() - started > 480: raise TimeoutError('The QA synthesis exceeded eight minutes.')
            time.sleep(1)
            operation = call(route + '/jobs/' + operation['operation_id'])
        if operation['status'] != 'completed': raise RuntimeError(json.dumps(operation))
        prepared = call(route + '/jobs/' + operation['operation_id'] + '/prepare-audio', {}, 'POST')
        take = prepared['take']
        with opener.open(urllib.request.Request(base + take['audio_url'], headers={'X-Studio-Token': token}), timeout=30) as response:
            audio = response.read(100 * 1024 * 1024 + 1)
        assert hashlib.sha256(audio).hexdigest() == take['sha256']
        assert file.read_bytes() == before, 'Preparing an audition take changed the project.'
        assert hashlib.sha256(source.read_bytes()).hexdigest() == original_hash, 'The original reference changed.'
        audition = output / 'joseff-audition.wav'; audition.write_bytes(audio)
        result.update(status='completed', elapsed_seconds=round(time.monotonic() - started, 2),
            take=take, audition_file=str(audition), voice_pace=plan['pace'], voice_profile=plan['direction']['profile_id'],
            voice_intensity=plan['direction']['intensity'], native_presets=[row['preset'] for row in plan['plan']['paragraphs']],
            original_reference_sha256=original_hash,
            original_reference_unchanged=True, project_unchanged=True, events=operation['job'].get('events', []))
        print(json.dumps({'status': 'completed', 'duration_seconds': take['duration_seconds'], 'audition_file': str(audition), 'adopted': False}), flush=True)
    except BaseException as error:
        result.update(status='failed', error=str(error))
        raise
    finally:
        (output / 'report.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
        if process.poll() is None:
            if os.name == 'nt':
                subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            else: process.terminate()
            process.wait(timeout=20)
        log.close()
        server.shutdown(); thread.join(timeout=5); server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
