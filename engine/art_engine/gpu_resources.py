"""Stdlib-only cooperative GPU ownership shared by Studio and MyVoice.

Contract 1 intentionally serializes all local CUDA work through one slot. The
physical device UUID is reported separately; CUDA ordinal remapping cannot
accidentally create two independent locks for the same physical GPU.
Keep this file identical to Studio's art_engine/gpu_resources.py.
"""
import argparse
import csv
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time

CONTRACT_VERSION = 1
RESOURCE = 'cuda'
MINIMUM_FREE_MIB = {'indextts': 4096, 'cosyvoice': 3072}


class ResourceBusy(RuntimeError):
    pass


class ResourceCancelled(RuntimeError):
    pass


class GPUUnavailable(RuntimeError):
    pass


def lock_directory(explicit=None, env=None):
    env = os.environ if env is None else env
    configured = explicit if explicit is not None else env.get('ART_VIDEO_GPU_LOCK_DIR')
    if configured is not None:
        if not isinstance(configured, (str, os.PathLike)) or not str(configured) or '\0' in str(configured):
            raise ValueError('Invalid GPU resource directory.')
        directory = Path(configured)
        if not directory.is_absolute():
            raise ValueError('GPU resource directory must be absolute.')
    else:
        base = Path(env.get('LOCALAPPDATA') or (Path.home() / '.cache'))
        directory = base / 'ArtStorySharedRuntime' / 'gpu'
    return directory.resolve()


class GPULease:
    """A kernel-owned, non-inheritable file lock; metadata is never authority."""
    def __init__(self, directory=None, resource=RESOURCE):
        if resource != RESOURCE:
            raise ValueError('Only the shared cuda resource is supported.')
        self.directory = lock_directory(directory)
        self.resource = resource
        self.file = None

    def acquire(self, timeout=30, cancel=None):
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or not 0 <= timeout <= 900:
            raise ValueError('Invalid GPU resource timeout.')
        if self.file is not None:
            return self
        self.directory.mkdir(parents=True, exist_ok=True)
        file = (self.directory / 'cuda.lock').open('a+b')
        os.set_inheritable(file.fileno(), False)
        if file.seek(0, os.SEEK_END) == 0:
            file.write(b'\0')
            file.flush()
        deadline = time.monotonic() + timeout
        try:
            while True:
                if cancel is not None and cancel.is_set():
                    raise ResourceCancelled('Asteptarea resursei GPU a fost oprita.')
                file.seek(0)
                try:
                    if os.name == 'nt':
                        import msvcrt
                        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.file = file
                    return self
                except OSError:
                    if time.monotonic() >= deadline:
                        raise ResourceBusy('Resursa GPU este ocupata de o alta operatie locala. Reincearca dupa finalizarea ei.')
                    if cancel is not None:
                        cancel.wait(min(.05, max(0, deadline - time.monotonic())))
                    else:
                        time.sleep(min(.05, max(0, deadline - time.monotonic())))
        except BaseException:
            file.close()
            raise

    def release(self):
        file, self.file = self.file, None
        if file is None:
            return
        try:
            file.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(file.fileno(), fcntl.LOCK_UN)
        finally:
            file.close()
        # Never unlink: an existing opener must keep referring to this inode.

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *_):
        self.release()


def gpu_preflight(engine, *, env=None, runner=None):
    """Read driver memory figures without importing torch or allocating CUDA."""
    if engine not in MINIMUM_FREE_MIB:
        raise ValueError('Preflight supports IndexTTS and CosyVoice only.')
    env = os.environ if env is None else env
    visible = env.get('CUDA_VISIBLE_DEVICES')
    if visible is not None and (not visible.strip() or visible.strip() == '-1'):
        raise GPUUnavailable('Sinteza IndexTTS/CosyVoice necesita CUDA; GPU-ul este ascuns prin CUDA_VISIBLE_DEVICES.')
    command = ['nvidia-smi', '--query-gpu=index,uuid,memory.free,memory.total', '--format=csv,noheader,nounits']
    try:
        result = (runner or subprocess.run)(command, capture_output=True, text=True,
            encoding='utf-8', errors='replace', timeout=5,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        if result.returncode != 0 or len(result.stdout.encode('utf-8')) > 65536:
            raise ValueError()
        devices = []
        for row in csv.reader(result.stdout.splitlines()):
            if len(row) != 4:
                raise ValueError()
            index, identifier, free, total = [value.strip() for value in row]
            if not index.isdigit() or not re.fullmatch(r'GPU-[A-Za-z0-9-]{1,100}', identifier):
                raise ValueError()
            free, total = int(free), int(total)
            if free < 0 or total <= 0 or free > total:
                raise ValueError()
            devices.append({'index': int(index), 'uuid': identifier, 'free_mib': free, 'total_mib': total})
        if not devices:
            raise ValueError()
        selected = devices[0]
        if visible is not None:
            first = visible.split(',')[0].strip()
            if first.isdigit():
                selected = next(device for device in devices if device['index'] == int(first))
            elif first.startswith('GPU-'):
                matches = [device for device in devices if device['uuid'].startswith(first)]
                if len(matches) != 1:
                    raise ValueError()
                selected = matches[0]
            else:
                raise ValueError()
        minimum = MINIMUM_FREE_MIB[engine]
        return {'contract_version': CONTRACT_VERSION, 'resource': RESOURCE,
                'engine': engine, 'ready': selected['free_mib'] >= minimum,
                'physical_device': {'index': selected['index'], 'uuid': selected['uuid']},
                'free_mib': selected['free_mib'], 'total_mib': selected['total_mib'],
                'required_free_mib': minimum, 'cold_start': True}
    except (OSError, ValueError, StopIteration, subprocess.SubprocessError) as error:
        raise GPUUnavailable('GPU-ul CUDA si memoria libera nu au putut fi verificate prin nvidia-smi. Verifica driverul NVIDIA.') from error


def require_gpu(engine):
    report = gpu_preflight(engine)
    if not report['ready']:
        raise GPUUnavailable(f"Memorie video insuficienta pentru {engine}: {report['free_mib']} MiB liberi; sunt necesari cel putin {report['required_free_mib']} MiB. Elibereaza sarcinile GPU si reincearca.")
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description='Cooperative local CUDA ownership, protocol 1')
    subparsers = parser.add_subparsers(dest='command', required=True)
    hold = subparsers.add_parser('hold')
    hold.add_argument('--resource', default=RESOURCE, choices=[RESOURCE])
    hold.add_argument('--lock-dir')
    hold.add_argument('--timeout-seconds', type=float, default=30)
    probe = subparsers.add_parser('preflight')
    probe.add_argument('--engine', choices=sorted(MINIMUM_FREE_MIB), required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == 'preflight':
            report = gpu_preflight(args.engine)
            print(json.dumps(report), flush=True)
            return 0 if report['ready'] else 3
        lease = GPULease(args.lock_dir, args.resource).acquire(args.timeout_seconds)
        try:
            print(json.dumps({'event': 'acquired', 'contract_version': CONTRACT_VERSION, 'resource': RESOURCE}), flush=True)
            # The owning Node process closes stdin on completion; an abrupt
            # parent exit also closes its pipe, releasing this helper's lease.
            while sys.stdin.buffer.read(4096):
                pass
        finally:
            lease.release()
        return 0
    except ResourceBusy:
        print(json.dumps({'event': 'error', 'code': 'resource_busy', 'resource': RESOURCE}), flush=True)
        return 2
    except (GPUUnavailable, ValueError):
        print(json.dumps({'event': 'error', 'code': 'gpu_unavailable', 'resource': RESOURCE}), flush=True)
        return 3


if __name__ == '__main__':
    raise SystemExit(main())
