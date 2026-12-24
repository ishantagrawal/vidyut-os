import base64
import hashlib
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import cv2
import numpy as np
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI, HTTPException
from starlette.requests import Request

os.environ.setdefault("DATABASE_URL", "")
_test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-face-pipeline-")
os.environ.setdefault("DB_FILE", os.path.join(_test_db_dir.name, "test.db"))
os.environ.setdefault("AUTH_SECRET", "unit-test-secret-with-at-least-32-characters")

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

import attendance_v2  # noqa: E402
import face_pipeline  # noqa: E402
import fetch_face_models  # noqa: E402
import main  # noqa: E402


def _b64url_nopad(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _encode_jpeg_data_url(image_bgr: np.ndarray) -> str:
    ok, encoded = cv2.imencode(".jpg", image_bgr)
    assert ok
    return "data:image/jpeg;base64," + base64.b64encode(encoded).decode("ascii")


def _make_fake_session(input_shape, output_shape, run_fn):
    input_meta = SimpleNamespace(name="input", shape=input_shape)
    output_meta = SimpleNamespace(name="output", shape=output_shape)
    return SimpleNamespace(
        get_inputs=lambda: [input_meta],
        get_outputs=lambda: [output_meta],
        run=lambda output_names, feeds: [run_fn(feeds["input"])],
    )


class _SqliteCompatConnection:
    def __init__(self, raw_conn):
        self.raw_conn = raw_conn

    def exec(self, query, params=()):
        return self.raw_conn.execute(query, params)

    def commit(self):
        self.raw_conn.commit()

    def rollback(self):
        self.raw_conn.rollback()

    def close(self):
        pass


class FaceRecognitionPipelineTests(unittest.TestCase):
    def tearDown(self):
        main._clear_face_model_caches()

    def _sample_face_row(self, score: float = 0.94) -> np.ndarray:
        # [x, y, w, h, re_x, re_y, le_x, le_y, nt_x, nt_y, rmc_x, rmc_y, lmc_x, lmc_y, score]
        return np.array(
            [110.0, 90.0, 100.0, 120.0, 135.0, 135.0, 185.0, 135.0, 160.0, 165.0, 140.0, 190.0, 180.0, 190.0, score],
            dtype=np.float32,
        )

    def test_yunet_rejects_missing_low_confidence_and_multiple_faces(self):
        frame = np.full((320, 320, 3), 120, dtype=np.uint8)

        empty_detector = MagicMock()
        empty_detector.detect.return_value = (1, None)
        with self.assertRaises(HTTPException) as no_face:
            face_pipeline.detect_primary_face(frame, detector=empty_detector)
        self.assertEqual(no_face.exception.status_code, 400)
        empty_detector.setInputSize.assert_called_once_with((320, 320))

        low_conf_detector = MagicMock()
        low_conf_detector.detect.return_value = (1, np.array([self._sample_face_row(score=0.72)], dtype=np.float32))
        with self.assertRaises(HTTPException) as low_face:
            face_pipeline.detect_primary_face(frame, detector=low_conf_detector)
        self.assertEqual(low_face.exception.status_code, 400)

        multi_detector = MagicMock()
        multi_detector.detect.return_value = (
            1,
            np.array([self._sample_face_row(0.95), self._sample_face_row(0.91)], dtype=np.float32),
        )
        with self.assertRaises(HTTPException) as multi_face:
            face_pipeline.detect_primary_face(frame, detector=multi_detector)
        self.assertEqual(multi_face.exception.status_code, 400)

    def test_yunet_5_point_alignment_produces_aligned_112x112_crop(self):
        frame = np.zeros((320, 320, 3), dtype=np.uint8)
        # Rotate + scale canonical SFace 5-point landmarks to simulate a tilted face pose.
        angle = np.deg2rad(18.0)
        scale = 1.6
        rot = scale * np.array(
            [[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]],
            dtype=np.float32,
        )
        offset = np.array([75.0, 50.0], dtype=np.float32)
        src_pts = (face_pipeline._SFACE_REFERENCE_5PTS @ rot.T) + offset
        re_pt = (int(round(src_pts[0, 0])), int(round(src_pts[0, 1])))
        le_pt = (int(round(src_pts[1, 0])), int(round(src_pts[1, 1])))
        cv2.circle(frame, re_pt, 5, (0, 255, 0), -1)
        cv2.circle(frame, le_pt, 5, (0, 0, 255), -1)
        face_row = np.array(
            [
                90.0, 80.0, 120.0, 140.0,
                *src_pts.reshape(-1).tolist(),
                0.96,
            ],
            dtype=np.float32,
        )

        # Verify recognizer.alignCrop path when OpenCV FaceRecognizerSF is available.
        mock_recognizer = MagicMock()
        sentinel_crop = np.full((112, 112, 3), 77, dtype=np.uint8)
        mock_recognizer.alignCrop.return_value = sentinel_crop
        aligned_via_cv = face_pipeline.align_face_crop(frame, face_row, recognizer=mock_recognizer)
        self.assertTrue(np.array_equal(aligned_via_cv, sentinel_crop))
        mock_recognizer.alignCrop.assert_called_once()

        # Verify fallback affine 5-landmark similarity transform places landmarks at SFace eye targets.
        aligned_via_affine = face_pipeline.align_face_crop(frame, face_row, recognizer=None)
        self.assertEqual(aligned_via_affine.shape, (112, 112, 3))
        right_eye_pixel = aligned_via_affine[52, 38]
        left_eye_pixel = aligned_via_affine[52, 74]
        self.assertGreater(int(right_eye_pixel[1]), 200)
        self.assertGreater(int(left_eye_pixel[2]), 200)

    def test_minifasnet_2_7x_crop_normalization_and_spoof_rejection(self):
        frame = np.full((480, 640, 3), 128, dtype=np.uint8)
        face_row = self._sample_face_row(score=0.95)
        captured_tensors = []

        def live_run(tensor):
            captured_tensors.append(tensor)
            return np.array([[-1.0, 4.0, -1.0]], dtype=np.float32)

        live_session = _make_fake_session((1, 3, 80, 80), (1, 3), live_run)
        score = face_pipeline.check_passive_liveness(frame, face_row, session=live_session)
        self.assertGreater(score, 0.78)
        self.assertEqual(len(captured_tensors), 1)
        tensor = captured_tensors[0]
        self.assertEqual(tensor.shape, (1, 3, 80, 80))
        self.assertEqual(tensor.dtype, np.float32)
        self.assertGreaterEqual(float(tensor.min()), 0.0)
        self.assertLessEqual(float(tensor.max()), 255.0)

        # Print attack or screen replay below FACE_SPOOF_MIN_SCORE (0.78) raises 403.
        spoof_session = _make_fake_session(
            (1, 3, 80, 80),
            (1, 3),
            lambda _tensor: np.array([[2.5, -1.0, 1.5]], dtype=np.float32),
        )
        with self.assertRaises(HTTPException) as spoof_err:
            face_pipeline.check_passive_liveness(frame, face_row, session=spoof_session)
        self.assertEqual(spoof_err.exception.status_code, 403)
        self.assertEqual(spoof_err.exception.detail, "Spoof or screen reflection detected — use live camera")

    def test_full_3_stage_pipeline_enrollment_and_cosine_matching(self):
        frame = np.full((320, 320, 3), 160, dtype=np.uint8)
        image_b64 = _encode_jpeg_data_url(frame)
        face_row = self._sample_face_row(score=0.93)

        detector = MagicMock()
        detector.detect.return_value = (1, np.array([face_row], dtype=np.float32))
        spoof_session = _make_fake_session(
            (1, 3, 80, 80),
            (1, 3),
            lambda _t: np.array([[-2.0, 5.0, -2.0]], dtype=np.float32),
        )
        base_vec = np.zeros((1, 128), dtype=np.float32)
        base_vec[0, 0] = 3.0
        base_vec[0, 1] = 4.0
        sface_session = _make_fake_session((1, 3, 112, 112), (1, 128), lambda _t: base_vec.copy())

        with (
            patch.object(main, "_face_detector", return_value=detector),
            patch.object(main, "_face_spoof_session", return_value=spoof_session),
            patch.object(main, "_face_recognizer_sf", side_effect=HTTPException(status_code=503, detail="mocked")),
            patch.object(main, "_face_embedding_session", return_value=sface_session),
        ):
            encrypted = main._compute_enrollment_embedding(image_b64)
            self.assertTrue(main._verify_face_image(image_b64, encrypted_reference := main._encrypt_face_reference(image_b64)))
            self.assertTrue(encrypted_reference)

        vector = np.frombuffer(main._embedding_cipher().decrypt(encrypted.encode("ascii")), dtype=np.float32)
        self.assertEqual(vector.shape, (128,))
        self.assertAlmostEqual(float(np.linalg.norm(vector)), 1.0, places=5)

        # Identical or >= 0.40 cosine similarity matches; < 0.40 rejects.
        self.assertTrue(main._verify_embedding(vector.tolist(), encrypted))
        borderline_match = np.zeros(128, dtype=np.float32)
        borderline_match[0] = 0.50
        borderline_match[2] = float(np.sqrt(1.0 - 0.50 ** 2))  # dot with [0.6, 0.8, 0...] = 0.30 -> fail
        self.assertFalse(main._verify_embedding(borderline_match.tolist(), encrypted))
        good_match = np.zeros(128, dtype=np.float32)
        good_match[0] = 0.80
        good_match[2] = 0.60  # dot with [0.6, 0.8, 0...] = 0.48 >= 0.40 -> pass
        self.assertTrue(main._verify_embedding(good_match.tolist(), encrypted))

    def test_missing_or_corrupt_models_surface_503_and_respect_production_flag(self):
        main._clear_face_model_caches()
        with tempfile.TemporaryDirectory(prefix="vidyut-bad-sface-") as tmpdir:
            missing = Path(tmpdir) / "missing.onnx"
            with patch.dict(os.environ, {"FACE_EMBEDDING_MODEL_PATH": str(missing)}):
                with patch.object(Path, "is_file", return_value=False):
                    with self.assertRaises(HTTPException) as ctx:
                        main._face_embedding_session()
            self.assertEqual(ctx.exception.status_code, 503)
            self.assertIn("FileNotFoundError", ctx.exception.detail)
            self.assertIn("[path=", ctx.exception.detail)

            main._clear_face_model_caches()
            corrupt = Path(tmpdir) / "corrupt.onnx"
            corrupt.write_bytes(b"corrupt onnx bytes")
            with patch.dict(os.environ, {"FACE_EMBEDDING_MODEL_PATH": str(corrupt)}):
                with self.assertRaises(HTTPException) as ctx2:
                    main._face_embedding_session()
            self.assertEqual(ctx2.exception.status_code, 503)
            self.assertIn(f"[path={corrupt}]", ctx2.exception.detail)

            main._clear_face_model_caches()
            with patch.object(main, "IS_PRODUCTION", True):
                with patch.object(Path, "is_file", return_value=False):
                    with self.assertRaises(HTTPException) as prod_ctx:
                        main._face_embedding_session()
            self.assertEqual(prod_ctx.exception.status_code, 503)
            self.assertNotIn("[path=", prod_ctx.exception.detail)
            self.assertNotIn("FileNotFoundError", prod_ctx.exception.detail)

    def test_model_fetcher_verifies_sha256_and_skips_valid_files_offline(self):
        with tempfile.TemporaryDirectory(prefix="vidyut-fetch-models-") as tmpdir:
            target = Path(tmpdir)
            good_payloads = {
                fetch_face_models.MODELS["face_detection_yunet_2023mar.onnx"]["url"]: b"yunet-bytes",
                fetch_face_models.MODELS["face_recognition_sface_2021dec.onnx"]["url"]: b"sface-bytes",
                fetch_face_models.MODELS["minifasnet_v2.onnx"]["url"]: b"bad-minifasnet-bytes",
            }

            def bad_downloader(url, dest):
                dest.write_bytes(good_payloads[url])

            with self.assertRaises(ValueError):
                fetch_face_models.ensure_face_models(target, downloader=bad_downloader)
            self.assertFalse((target / "minifasnet_v2.onnx").exists())

            expected_sha = fetch_face_models.MODELS["minifasnet_v2.onnx"]["sha256"]
            valid_bytes = b"verified-minifasnet-bytes"
            with patch.dict(
                fetch_face_models.MODELS["minifasnet_v2.onnx"],
                {"sha256": hashlib.sha256(valid_bytes).hexdigest()},
            ):
                good_payloads[fetch_face_models.MODELS["minifasnet_v2.onnx"]["url"]] = valid_bytes
                calls = []

                def tracking_downloader(url, dest):
                    calls.append(url)
                    dest.write_bytes(good_payloads[url])

                resolved = fetch_face_models.ensure_face_models(target, downloader=tracking_downloader)
                self.assertEqual(set(resolved.keys()), set(fetch_face_models.MODELS.keys()))
                self.assertEqual(len(calls), 1)  # yunet and sface were already downloaded above

                # Second call skips all 3 files without network downloads.
                calls.clear()
                fetch_face_models.ensure_face_models(target, downloader=tracking_downloader)
                self.assertEqual(calls, [])
            self.assertEqual(len(expected_sha), 64)

    def test_legacy_mobilefacenet_embedding_requires_1tap_reenrollment_without_vector_comparison(self):
        raw_conn = sqlite3.connect(":memory:")
        raw_conn.row_factory = sqlite3.Row
        conn = _SqliteCompatConnection(raw_conn)
        fernet = Fernet(Fernet.generate_key())
        college_id = "TEST"
        student_id = "STU-MIGRATE-1"
        now = datetime.now(timezone.utc)
        expires_at = (now + timedelta(minutes=10)).isoformat(timespec="seconds")

        raw_conn.execute(
            "CREATE TABLE users (college_id TEXT, user_id TEXT, role TEXT, biometric_status TEXT, "
            "biometric_cred_id TEXT, device_token_hash TEXT, face_embedding_encrypted TEXT, "
            "face_embedding_model TEXT, enroll_window_until INTEGER)"
        )
        for tbl in (
            "attendance_v2_student_devices",
            "attendance_v2_enrollment_windows",
            "attendance_v2_enrollment_campaigns",
            "attendance_v2_courses",
            "attendance_v2_course_enrollments",
            "attendance_v2_sessions",
            "attendance_v2_beacons",
            "attendance_v2_records",
            "attendance_v2_ios_ble_tokens",
            "attendance_v2_face_replay_hashes",
            "attendance_v2_record_audit",
        ):
            raw_conn.execute(attendance_v2.TABLES[tbl])

        raw_conn.execute(
            "INSERT INTO users VALUES (?, ?, 'Student', 'Locked', '', '', 'legacy-vec', 'qualcomm-mobilefacenet-v0.67.0', 0)",
            (college_id, student_id),
        )
        raw_conn.execute(
            "INSERT INTO attendance_v2_beacons (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor, "
            "beacon_code, signing_secret_enc, is_active, created_at) VALUES (?, ?, 'BEA-1', 'Room-1', 'CLASS', 'FAC1', "
            "'00000000-0000-0000-0000-000000000001', 1, 1, 'AABBCCDD', 'sec', 1, ?)",
            (college_id, college_id, now.isoformat(timespec="seconds")),
        )
        raw_conn.execute(
            "INSERT INTO attendance_v2_courses (college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at) "
            "VALUES (?, ?, 'CRS-1', 'CS101', 'Systems', 'FAC1', 'BEA-1', ?)",
            (college_id, college_id, now.isoformat(timespec="seconds")),
        )
        raw_conn.execute(
            "INSERT INTO attendance_v2_course_enrollments (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at) "
            "VALUES (?, ?, 'ENR-1', 'CRS-1', ?, '22CE001', 'Migrating Student', ?)",
            (college_id, college_id, student_id, now.isoformat(timespec="seconds")),
        )
        session_nonce = "session_nonce_migrate_1234567890"
        raw_conn.execute(
            "INSERT INTO attendance_v2_sessions (college_id, tenant_id, id, scope, course_id, department, year, division, "
            "wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status, expires_at, current_nonce, "
            "nonce_expires_at, ble_nonce, ble_nonce_expires_at, created_at) "
            "VALUES (?, ?, 'SES-1', 'CLASS', 'CRS-1', '', '', '', '', '', 'BEA-1', '[\"BEA-1\"]', 'FAC1', 'OPEN', ?, ?, ?, 'deadbeef', ?, ?)",
            (college_id, college_id, expires_at, session_nonce, expires_at, expires_at, now.isoformat(timespec="seconds")),
        )

        private_key = ec.generate_private_key(ec.SECP256R1())
        spki_der = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        spki_b64url = _b64url_nopad(spki_der)
        key_id = hashlib.sha256(spki_der).hexdigest()[:32]
        legacy_enc = fernet.encrypt(np.ones(128, dtype=np.float32).tobytes()).decode("ascii")
        ble_secret_enc = fernet.encrypt(b"S" * 32).decode("ascii")

        raw_conn.execute(
            "INSERT INTO attendance_v2_student_devices (college_id, student_id, webauthn_credential_id, public_key_cbor, "
            "sign_count, reference_face_embedding_enc, embedding_model, ble_secret_enc, locked_at, approved_by) "
            "VALUES (?, ?, ?, ?, 0, ?, 'mobilefacenet', ?, ?, 'STAFF-1')",
            (college_id, student_id, key_id, spki_b64url, legacy_enc, ble_secret_enc, now.isoformat(timespec="seconds")),
        )
        raw_conn.commit()

        verify_calls = []
        sface_vec = np.zeros(128, dtype=np.float32)
        sface_vec[0] = 1.0
        sface_enc = fernet.encrypt(sface_vec.tobytes()).decode("ascii")

        app = FastAPI()
        app.state.attendance_v2_backend = {
            "ACTIVE_COLLEGE_ID": SimpleNamespace(get=lambda: college_id),
            "FACE_EMBEDDING_MODEL_VERSION": "sface_yunet_v1",
            "DB_INTEGRITY_ERRORS": (sqlite3.IntegrityError,),
            "get_conn": lambda: conn,
            "db_exec": lambda c, q, p=(): c.exec(q, p),
            "_embedding_cipher": lambda: fernet,
            "_compute_enrollment_embedding": lambda _img: sface_enc,
            "_verify_embedding": lambda cand, ref: verify_calls.append((cand, ref)) or True,
            "invalidate_user_cache": lambda _uid: None,
        }
        req = Request({"type": "http", "method": "POST", "path": "/api/attendance-v2/device/status", "headers": [], "query_string": b"", "app": app})
        req.state.college_id = college_id
        req.state.user = {"user_id": student_id, "role": "Student", "full_name": "Migrating Student"}
        req.state.tenant = {"modules": {"class_attendance": True, "hostel_attendance": True}}

        status = attendance_v2.device_status(req)
        self.assertTrue(status["device_locked"])
        self.assertEqual(status["embedding_model"], "mobilefacenet")
        self.assertTrue(status["face_reenrollment_required"])

        sig = _b64url_nopad(private_key.sign(session_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256())))
        with self.assertRaises(HTTPException) as token_err:
            attendance_v2.issue_android_ble_nonce(
                "SES-1",
                attendance_v2.ReverseBleCheckInInput(
                    session_nonce=session_nonce,
                    credential={"id": "k1", "key_id": key_id, "signature": sig, "type": "ecdsa-device-key"},
                    live_image_base64="A" * 160,
                ),
                req,
            )
        self.assertEqual(token_err.exception.status_code, 409)
        self.assertIn("re-enrollment", token_err.exception.detail.lower())
        self.assertEqual(verify_calls, [])

        # 1-tap re-enrollment upgrades embedding_model to sface_yunet_v1 using bound ECDSA device key.
        reenroll_challenge = f"face-reenroll:{student_id}:{key_id}:nonce1234567890"
        reenroll_sig = _b64url_nopad(private_key.sign(reenroll_challenge.encode("utf-8"), ec.ECDSA(hashes.SHA256())))
        upgraded = attendance_v2.face_reenroll_device(
            attendance_v2.FaceReenrollInput(
                challenge=reenroll_challenge,
                credential={"id": "k1", "key_id": key_id, "signature": reenroll_sig, "type": "ecdsa-device-key"},
                reference_image_base64="B" * 160,
            ),
            req,
        )
        self.assertTrue(upgraded["success"])
        self.assertEqual(upgraded["embedding_model"], "sface_yunet_v1")
        self.assertFalse(upgraded["face_reenrollment_required"])

        updated_status = attendance_v2.device_status(req)
        self.assertEqual(updated_status["embedding_model"], "sface_yunet_v1")
        self.assertFalse(updated_status["face_reenrollment_required"])

        # Subsequent check-in token issuance succeeds now that embedding_model matches sface_yunet_v1.
        issued = attendance_v2.issue_android_ble_nonce(
            "SES-1",
            attendance_v2.ReverseBleCheckInInput(
                session_nonce=session_nonce,
                credential={"id": "k1", "key_id": key_id, "signature": sig, "type": "ecdsa-device-key"},
                live_image_base64="C" * 160,
            ),
            req,
        )
        self.assertTrue(issued["success"])
        self.assertEqual(len(verify_calls), 1)
        raw_conn.close()
