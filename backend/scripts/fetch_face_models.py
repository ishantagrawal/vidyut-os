"""Download commercially free face pipeline ONNX models into backend/models/."""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import tempfile
from pathlib import Path
from typing import Callable, Iterable
from urllib.request import Request, urlopen

DEFAULT_MODELS_DIR = Path(__file__).resolve().parent.parent / "models"

MODELS = {
    "face_detection_yunet_2023mar.onnx": {
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "sha256": None,
        "license": "MIT",
    },
    "face_recognition_sface_2021dec.onnx": {
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
        "sha256": None,
        "license": "Apache-2.0",
    },
    "minifasnet_v2.onnx": {
        "url": "https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/resolve/main/minifasnet_v2.onnx",
        "sha256": "d7b3cd9ba8a7ceb13baa8c4720902e27ca3112eff52f926c08804af6b6eecc7b",
        "license": "Apache-2.0",
    },
}


def compute_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest().lower()


def _download_to_path(url: str, destination: Path, timeout: float = 120.0) -> None:
    request = Request(url, headers={"User-Agent": "vidyut-model-fetcher/1.0"})
    with urlopen(request, timeout=timeout) as response, destination.open("wb") as out:
        shutil.copyfileobj(response, out)


def ensure_face_models(
    models_dir: Path | str | None = None,
    *,
    force: bool = False,
    names: Iterable[str] | None = None,
    downloader: Callable[[str, Path], None] = _download_to_path,
) -> dict[str, Path]:
    """Ensure YuNet, SFace, and MiniFASNetV2 ONNX models exist and match checksums."""
    target_dir = Path(models_dir) if models_dir is not None else DEFAULT_MODELS_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    selected = list(names) if names is not None else list(MODELS.keys())
    resolved: dict[str, Path] = {}

    for filename in selected:
        if filename not in MODELS:
            raise KeyError(f"Unknown face model artifact: {filename}")
        spec = MODELS[filename]
        dest = target_dir / filename
        expected_sha = spec["sha256"]

        if not force and dest.is_file() and dest.stat().st_size > 0:
            if not expected_sha or compute_sha256(dest) == expected_sha.lower():
                resolved[filename] = dest
                continue

        fd, tmp_name = tempfile.mkstemp(prefix=f".{filename}.", suffix=".part", dir=str(target_dir))
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            downloader(spec["url"], tmp_path)
            if not tmp_path.is_file() or tmp_path.stat().st_size == 0:
                raise RuntimeError(f"Downloaded empty file for {filename} from {spec['url']}")
            if expected_sha:
                actual_sha = compute_sha256(tmp_path)
                if actual_sha != expected_sha.lower():
                    raise ValueError(
                        f"SHA-256 mismatch for {filename}: expected {expected_sha.lower()}, got {actual_sha}"
                    )
            os.replace(tmp_path, dest)
            resolved[filename] = dest
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

    return resolved


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Download Vidyut OS face recognition & anti-spoofing ONNX models.")
    parser.add_argument(
        "--models-dir",
        type=Path,
        default=DEFAULT_MODELS_DIR,
        help="Target directory for ONNX models (default: backend/models).",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download models even if already present and valid.",
    )
    args = parser.parse_args(argv)
    paths = ensure_face_models(args.models_dir, force=args.force)
    for name, path in paths.items():
        print(f"OK {name} -> {path} ({path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
