"""3-stage commercially free CPU face pipeline: YuNet + MiniFASNetV2 + SFace."""

from __future__ import annotations

import logging
import math
import os
import threading
from pathlib import Path
from typing import Any, Optional

import cv2
import numpy as np
from fastapi import HTTPException

logger = logging.getLogger(__name__)

FACE_EMBEDDING_MODEL_VERSION = "sface_yunet_v1"

YUNET_MODEL_FILENAME = "face_detection_yunet_2023mar.onnx"
MINIFASNET_MODEL_FILENAME = "minifasnet_v2.onnx"
SFACE_MODEL_FILENAME = "face_recognition_sface_2021dec.onnx"

DEFAULT_FACE_DETECTION_MIN_CONFIDENCE = 0.85
DEFAULT_FACE_SPOOF_MIN_SCORE = 0.78
DEFAULT_FACE_MATCH_MIN_SIMILARITY = 0.40

SPOOF_REJECT_DETAIL = "Spoof or screen reflection detected — use live camera"

# Canonical 5-point ArcFace / OpenCV SFace destination coordinates on 112x112 BGR crop.
_SFACE_REFERENCE_5PTS = np.array(
    [
        [38.2946, 51.6963],
        [73.5318, 51.5014],
        [56.0252, 71.7366],
        [41.5493, 92.3655],
        [70.7299, 92.2041],
    ],
    dtype=np.float32,
)

_YUNET_LOCK = threading.Lock()


def get_face_detection_min_confidence() -> float:
    raw = str(os.getenv("FACE_DETECTION_MIN_CONFIDENCE") or "").strip()
    if not raw:
        return DEFAULT_FACE_DETECTION_MIN_CONFIDENCE
    try:
        val = float(raw)
        return val if 0.0 < val <= 1.0 else DEFAULT_FACE_DETECTION_MIN_CONFIDENCE
    except ValueError:
        return DEFAULT_FACE_DETECTION_MIN_CONFIDENCE


def get_face_spoof_min_score() -> float:
    raw = str(os.getenv("FACE_SPOOF_MIN_SCORE") or "").strip()
    if not raw:
        return DEFAULT_FACE_SPOOF_MIN_SCORE
    try:
        val = float(raw)
        return val if 0.0 <= val <= 1.0 else DEFAULT_FACE_SPOOF_MIN_SCORE
    except ValueError:
        return DEFAULT_FACE_SPOOF_MIN_SCORE


def get_face_match_min_similarity() -> float:
    raw = str(os.getenv("FACE_MATCH_MIN_SIMILARITY") or "").strip()
    if not raw:
        return DEFAULT_FACE_MATCH_MIN_SIMILARITY
    try:
        val = float(raw)
        return val if -1.0 <= val <= 1.0 else DEFAULT_FACE_MATCH_MIN_SIMILARITY
    except ValueError:
        return DEFAULT_FACE_MATCH_MIN_SIMILARITY


def resolve_model_path(
    filename: str,
    *,
    env_var: Optional[str] = None,
    label: Optional[str] = None,
) -> Path:
    """Resolve an ONNX model file across env override and deployment candidate directories."""
    model_label = label or filename
    if env_var:
        env_path = str(os.getenv(env_var) or "").strip()
        if env_path:
            env_candidate = Path(env_path).expanduser()
            if env_candidate.is_file():
                return env_candidate
            logger.warning(
                "Configured %s does not exist (%s); falling back to bundled model paths.",
                env_var,
                env_path,
            )
    base_dir = Path(__file__).resolve().parent
    candidates = [
        base_dir / "models" / filename,
        base_dir / "frontend" / "public" / "models" / filename,
        Path("/home/site/wwwroot/models") / filename,
        Path("/home/site/wwwroot/frontend/public/models") / filename,
        Path.cwd() / "models" / filename,
        base_dir.parent / "frontend" / "public" / "models" / filename,
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    logger.error(
        "The %s model is unavailable; none of the candidate paths exist: %s",
        model_label,
        [str(path) for path in candidates],
    )
    return candidates[0]


def _valid_batch_dim(dim: Any) -> bool:
    return dim in (1, None) or isinstance(dim, str)


def load_onnx_session(
    model_path: Path,
    *,
    model_label: str,
    expected_input_tail: tuple[int, ...],
    expected_output_tail: tuple[int, ...],
    is_production: bool = False,
):
    """Load and validate an ONNX Runtime CPU session for a face pipeline model."""
    try:
        import onnxruntime as ort
    except ImportError as error:
        logger.exception("Could not import onnxruntime for the %s model.", model_label)
        detail = (
            "The face verification runtime is unavailable."
            if is_production
            else f"The face verification runtime is unavailable ({type(error).__name__}: {error})."
        )
        raise HTTPException(status_code=503, detail=detail) from error

    if not model_path.is_file():
        logger.error("The %s model file is missing at %s", model_label, model_path)
        detail = (
            f"The {model_label} model is unavailable."
            if is_production
            else f"The {model_label} model is unavailable (FileNotFoundError: missing {model_path}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)

    try:
        session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    except Exception as error:
        logger.exception("Could not load the %s model at %s", model_label, model_path)
        detail = (
            f"The {model_label} model is unavailable."
            if is_production
            else f"The {model_label} model is unavailable ({type(error).__name__}: {error}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail) from error

    inputs = session.get_inputs()
    outputs = session.get_outputs()
    in_shape = tuple(inputs[0].shape) if inputs else ()
    out_shape = tuple(outputs[0].shape) if outputs else ()
    valid_input = (
        len(inputs) == 1
        and len(in_shape) == len(expected_input_tail) + 1
        and _valid_batch_dim(in_shape[0])
        and in_shape[1:] == expected_input_tail
    )
    valid_output = (
        len(outputs) == 1
        and len(out_shape) == len(expected_output_tail) + 1
        and _valid_batch_dim(out_shape[0])
        and out_shape[1:] == expected_output_tail
    )
    if not valid_input or not valid_output:
        logger.error(
            "Unsupported %s model format at %s (inputs=%s, outputs=%s)",
            model_label,
            model_path,
            [(meta.name, meta.shape) for meta in inputs],
            [(meta.name, meta.shape) for meta in outputs],
        )
        detail = (
            f"The {model_label} model has an unsupported format."
            if is_production
            else f"The {model_label} model has an unsupported format [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)
    return session


def load_yunet_detector(
    model_path: Path,
    *,
    conf_threshold: Optional[float] = None,
    is_production: bool = False,
):
    """Create an OpenCV YuNet FaceDetectorYN instance."""
    if not model_path.is_file():
        logger.error("The YuNet face detector model file is missing at %s", model_path)
        detail = (
            "The face detection model is unavailable."
            if is_production
            else f"The face detection model is unavailable (FileNotFoundError: missing {model_path}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)
    threshold = get_face_detection_min_confidence() if conf_threshold is None else float(conf_threshold)
    try:
        return cv2.FaceDetectorYN.create(
            str(model_path),
            "",
            (320, 320),
            score_threshold=threshold,
            nms_threshold=0.3,
            top_k=5000,
        )
    except Exception as error:
        logger.exception("Could not load the YuNet face detector at %s", model_path)
        detail = (
            "The face detection model is unavailable."
            if is_production
            else f"The face detection model is unavailable ({type(error).__name__}: {error}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail) from error


def load_sface_recognizer(model_path: Path, *, is_production: bool = False):
    """Create an OpenCV FaceRecognizerSF instance for 5-point alignCrop."""
    if not model_path.is_file():
        logger.error("The SFace model file is missing at %s", model_path)
        detail = (
            "The face alignment model is unavailable."
            if is_production
            else f"The face alignment model is unavailable (FileNotFoundError: missing {model_path}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)
    try:
        return cv2.FaceRecognizerSF.create(str(model_path), "")
    except Exception as error:
        logger.exception("Could not load OpenCV FaceRecognizerSF at %s", model_path)
        detail = (
            "The face alignment model is unavailable."
            if is_production
            else f"The face alignment model is unavailable ({type(error).__name__}: {error}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail) from error


def detect_primary_face(
    image_bgr: np.ndarray,
    *,
    detector: Any,
    conf_threshold: Optional[float] = None,
) -> np.ndarray:
    """Detect exactly one primary face above conf_threshold using YuNet."""
    if image_bgr is None or image_bgr.ndim != 3 or image_bgr.shape[2] != 3:
        raise HTTPException(status_code=400, detail="A valid color camera frame is required.")
    height, width = image_bgr.shape[:2]
    threshold = get_face_detection_min_confidence() if conf_threshold is None else float(conf_threshold)

    with _YUNET_LOCK:
        detector.setInputSize((int(width), int(height)))
        _, faces = detector.detect(image_bgr)

    if faces is None or len(faces) == 0:
        raise HTTPException(
            status_code=400,
            detail="No face detected in frame. Center your face in clear lighting and try again.",
        )

    arr = np.asarray(faces, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[None, :]
    if arr.shape[1] < 15:
        raise HTTPException(status_code=503, detail="Face detector returned an unexpected output shape.")

    valid = [row for row in arr if math.isfinite(float(row[14])) and float(row[14]) >= threshold]
    if len(valid) == 0:
        raise HTTPException(
            status_code=400,
            detail="No face detected with sufficient confidence. Center your face in clear lighting and try again.",
        )
    if len(valid) > 1:
        raise HTTPException(
            status_code=400,
            detail="Multiple faces detected in frame. Ensure only you are in view and try again.",
        )
    return valid[0].copy()


def _similarity_transform_5pts(src_pts: np.ndarray, dst_pts: np.ndarray) -> Optional[np.ndarray]:
    """Compute exact 2D Umeyama least-squares similarity transform (2x3) from 5 landmarks."""
    src = np.asarray(src_pts, dtype=np.float64)
    dst = np.asarray(dst_pts, dtype=np.float64)
    if src.shape != (5, 2) or dst.shape != (5, 2):
        return None
    src_mean = src.mean(axis=0)
    dst_mean = dst.mean(axis=0)
    src_demean = src - src_mean
    dst_demean = dst - dst_mean
    src_var = float(np.mean(np.sum(src_demean ** 2, axis=1)))
    if not math.isfinite(src_var) or src_var <= 1e-8:
        return None
    cov = (dst_demean.T @ src_demean) / float(src.shape[0])
    u, singular_vals, vt = np.linalg.svd(cov)
    sign_diag = np.ones(2, dtype=np.float64)
    if np.linalg.det(cov) < 0:
        sign_diag[1] = -1.0
    rot = u @ np.diag(sign_diag) @ vt
    scale = float(np.sum(singular_vals * sign_diag) / src_var)
    if not math.isfinite(scale) or scale <= 0.0:
        return None
    trans = dst_mean - scale * (rot @ src_mean)
    mat = np.zeros((2, 3), dtype=np.float32)
    mat[:, :2] = (scale * rot).astype(np.float32)
    mat[:, 2] = trans.astype(np.float32)
    return mat


def align_face_crop(
    image_bgr: np.ndarray,
    face_row: np.ndarray,
    *,
    recognizer: Any = None,
) -> np.ndarray:
    """Align and crop the detected face to 112x112 BGR using 5 YuNet landmarks."""
    face_vec = np.asarray(face_row, dtype=np.float32).reshape(-1)
    if recognizer is not None:
        aligned = recognizer.alignCrop(image_bgr, face_vec)
        if aligned is not None and aligned.shape == (112, 112, 3):
            return aligned

    src_pts = face_vec[4:14].reshape(5, 2).astype(np.float32)
    warp_mat = _similarity_transform_5pts(src_pts, _SFACE_REFERENCE_5PTS)
    if warp_mat is None:
        x, y, w, h = [int(round(v)) for v in face_vec[:4]]
        src_h, src_w = image_bgr.shape[:2]
        x1 = max(0, x)
        y1 = max(0, y)
        x2 = min(src_w, max(x1 + 1, x + max(w, 1)))
        y2 = min(src_h, max(y1 + 1, y + max(h, 1)))
        return cv2.resize(image_bgr[y1:y2, x1:x2], (112, 112), interpolation=cv2.INTER_LINEAR)
    return cv2.warpAffine(
        image_bgr,
        warp_mat,
        (112, 112),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
    )


def preprocess_spoof_patch(
    image_bgr: np.ndarray,
    bbox_xywh: np.ndarray | tuple[float, float, float, float],
    *,
    scale: float = 2.7,
    target_size: tuple[int, int] = (80, 80),
) -> np.ndarray:
    """Crop bbox with 2.7x scale margin around center, resize to 80x80 BGR [0, 1] NCHW."""
    src_h, src_w = image_bgr.shape[:2]
    x, y, raw_w, raw_h = [float(v) for v in bbox_xywh[:4]]
    box_w = max(raw_w, 1.0)
    box_h = max(raw_h, 1.0)

    eff_scale = min((src_h - 1) / box_h, (src_w - 1) / box_w, float(scale))
    eff_scale = max(eff_scale, 1.0)
    new_w = box_w * eff_scale
    new_h = box_h * eff_scale

    center_x = x + box_w / 2.0
    center_y = y + box_h / 2.0
    left = center_x - new_w / 2.0
    top = center_y - new_h / 2.0
    right = center_x + new_w / 2.0
    bottom = center_y + new_h / 2.0

    if left < 0.0:
        right -= left
        left = 0.0
    if top < 0.0:
        bottom -= top
        top = 0.0
    if right > src_w - 1:
        left -= right - (src_w - 1)
        right = float(src_w - 1)
    if bottom > src_h - 1:
        top -= bottom - (src_h - 1)
        bottom = float(src_h - 1)

    x1 = max(0, int(round(left)))
    y1 = max(0, int(round(top)))
    x2 = min(src_w, max(x1 + 1, int(round(right)) + 1))
    y2 = min(src_h, max(y1 + 1, int(round(bottom)) + 1))

    patch = image_bgr[y1:y2, x1:x2]
    resized = cv2.resize(patch, target_size, interpolation=cv2.INTER_LINEAR)
    tensor_hwc = resized.astype(np.float32) / 255.0
    return np.transpose(tensor_hwc, (2, 0, 1))[None, ...].astype(np.float32)


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=1, keepdims=True)
    exp_vals = np.exp(shifted)
    return exp_vals / np.sum(exp_vals, axis=1, keepdims=True)


def check_passive_liveness(
    image_bgr: np.ndarray,
    face_row: np.ndarray,
    *,
    session: Any,
    min_score: Optional[float] = None,
) -> float:
    """Run MiniFASNetV2 anti-spoofing and reject spoofed frames with HTTP 403."""
    tensor = preprocess_spoof_patch(image_bgr, face_row[:4], scale=2.7, target_size=(80, 80))
    input_name = session.get_inputs()[0].name
    output_name = session.get_outputs()[0].name
    outputs = session.run([output_name], {input_name: tensor})
    logits = np.asarray(outputs[0], dtype=np.float32)
    if logits.shape != (1, 3) or not np.isfinite(logits).all():
        raise HTTPException(status_code=503, detail="The anti-spoofing model returned an invalid prediction.")

    probs = _softmax(logits)[0]
    p_print = float(probs[1])
    p_replay = float(probs[2])
    liveness_score = 1.0 - (p_print + p_replay)

    threshold = get_face_spoof_min_score() if min_score is None else float(min_score)
    if not math.isfinite(liveness_score) or liveness_score < threshold:
        raise HTTPException(status_code=403, detail=SPOOF_REJECT_DETAIL)
    return liveness_score


def preprocess_sface_aligned(aligned_bgr_112: np.ndarray) -> np.ndarray:
    """Format an aligned 112x112 BGR crop into SFace NCHW float32 RGB [0, 255] tensor."""
    if aligned_bgr_112 is None or aligned_bgr_112.shape != (112, 112, 3):
        raise HTTPException(status_code=400, detail="An aligned 112x112 BGR face crop is required.")
    rgb = cv2.cvtColor(aligned_bgr_112, cv2.COLOR_BGR2RGB).astype(np.float32)
    return np.transpose(rgb, (2, 0, 1))[None, ...].astype(np.float32)


def extract_sface_embedding(aligned_bgr_112: np.ndarray, *, session: Any) -> np.ndarray:
    """Extract a 128-D L2-normalized embedding from an aligned 112x112 crop via SFace ONNX."""
    tensor = preprocess_sface_aligned(aligned_bgr_112)
    input_name = session.get_inputs()[0].name
    output_name = session.get_outputs()[0].name
    outputs = session.run([output_name], {input_name: tensor})
    embeddings = np.asarray(outputs[0], dtype=np.float32)
    if embeddings.shape != (1, 128) or not np.isfinite(embeddings).all():
        raise HTTPException(status_code=503, detail="The SFace model did not produce a valid 128D vector.")
    vector = embeddings[0].copy()
    norm = float(np.linalg.norm(vector))
    if not math.isfinite(norm) or norm <= 0.0:
        raise HTTPException(status_code=400, detail="A usable aligned face crop is required for verification.")
    vector /= norm
    return vector


def cosine_similarity(vec_a: np.ndarray, vec_b: np.ndarray) -> float:
    """Compute cosine similarity between two 128-D vectors."""
    a = np.asarray(vec_a, dtype=np.float32)
    b = np.asarray(vec_b, dtype=np.float32)
    norm_a = float(np.linalg.norm(a))
    norm_b = float(np.linalg.norm(b))
    if not (math.isfinite(norm_a) and math.isfinite(norm_b) and norm_a > 0.0 and norm_b > 0.0):
        return -1.0
    sim = float(np.dot(a, b) / (norm_a * norm_b))
    return sim if math.isfinite(sim) else -1.0
