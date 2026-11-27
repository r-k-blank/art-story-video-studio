"""Experimental depth map for the 2.5D parallax (SH2-04).

Model: Depth Anything V2 Small, Apache-2.0 (the Base/Large/Giant checkpoints
are CC-BY-NC-4.0 and are never used), as the ONNX export published by
onnx-community, pinned to one revision and verified by SHA-256. It is
downloaded on first use into the Studio's model folder and runs on the CPU
with onnxruntime. DepthFlow (AGPL-3.0) is not used.
"""
from __future__ import annotations

import hashlib
import os
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np

MODEL = {
    "name": "depth-anything-v2-small",
    "license": "Apache-2.0",
    "repository": "onnx-community/depth-anything-v2-small",
    "revision": "4472b7362082ad9968fee890ca0f1e5aca36b93d",
    "file": "onnx/model_quantized.onnx",
    "sha256": "fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d",
    "bytes": 27258801,
}
MODEL_URL = f"https://huggingface.co/{MODEL['repository']}/resolve/{MODEL['revision']}/{MODEL['file']}"
INPUT_SIDE = 518
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_model(models_dir: str, opener: Callable[[str], Any] | None = None) -> Path:
    """The verified model file, downloading it once if needed."""
    folder = Path(models_dir) / MODEL["name"] / MODEL["revision"][:12]
    target = folder / "model_quantized.onnx"
    if target.exists() and target.stat().st_size == MODEL["bytes"] and _sha256(target) == MODEL["sha256"]:
        return target
    folder.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".download-", dir=folder)
    try:
        digest, size = hashlib.sha256(), 0
        with os.fdopen(handle, "wb") as output, (opener or urllib.request.urlopen)(MODEL_URL) as response:
            for chunk in iter(lambda: response.read(1 << 20), b""):
                size += len(chunk)
                if size > MODEL["bytes"]:
                    raise ValueError("The depth model download is larger than the pinned file.")
                digest.update(chunk)
                output.write(chunk)
        if size != MODEL["bytes"] or digest.hexdigest() != MODEL["sha256"]:
            raise ValueError("The downloaded depth model does not match its pinned SHA-256; it was discarded.")
        os.replace(temporary, target)
        return target
    finally:
        if os.path.exists(temporary):
            os.remove(temporary)


def _input_tensor(image: np.ndarray) -> np.ndarray:
    height, width = image.shape[:2]
    scale = INPUT_SIDE / max(height, width)
    # The ViT patch size is 14; both sides are multiples of it.
    new_w, new_h = (max(14, int(round(side * scale / 14)) * 14) for side in (width, height))
    rgb = cv2.cvtColor(cv2.resize(image, (new_w, new_h), interpolation=cv2.INTER_CUBIC), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    return ((rgb - MEAN) / STD).transpose(2, 0, 1)[None].astype(np.float32)


def estimate_depth(image_path: str, output_path: str, models_dir: str, session_factory: Callable[[str], Any] | None = None) -> dict[str, Any]:
    """Relative depth (1 = near, 0 = far) at the image's size, saved as a 16-bit PNG."""
    started = time.monotonic()
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"Could not decode image: {image_path}")
    if session_factory is None:
        import onnxruntime
        model = ensure_model(models_dir)
        session = onnxruntime.InferenceSession(str(model), providers=["CPUExecutionProvider"])
    else:
        session = session_factory(models_dir)
    name = session.get_inputs()[0].name
    prediction = np.asarray(session.run(None, {name: _input_tensor(image)})[0], dtype=np.float32).squeeze()
    if prediction.ndim != 2 or not np.isfinite(prediction).all():
        raise ValueError("The depth model returned an invalid depth map.")
    # The model predicts relative inverse depth: larger values are nearer.
    low, high = np.percentile(prediction, [2, 98])
    depth = np.clip((prediction - low) / max(1e-6, high - low), 0, 1)
    depth = cv2.resize(depth, (image.shape[1], image.shape[0]), interpolation=cv2.INTER_LINEAR)
    temporary = str(output_path) + ".tmp.png"
    if not cv2.imwrite(temporary, np.rint(depth * 65535).astype(np.uint16)):
        raise ValueError("The depth map could not be written.")
    os.replace(temporary, output_path)
    return {"depth_path": str(output_path), "width": int(image.shape[1]), "height": int(image.shape[0]),
            "model": {key: MODEL[key] for key in ("name", "license", "repository", "revision", "sha256")},
            "seconds": round(time.monotonic() - started, 2), "device": "cpu"}
