import base64
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import unittest
import zlib
from datetime import timedelta
from types import SimpleNamespace

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import FastAPI, HTTPException
from starlette.requests import Request

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import attendance_v2


def _b64url_nopad(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


class _DictCursor:
    def __init__(self, rows):
        self._rows = rows

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)


class _TestConn:
    def __init__(self, raw_conn: sqlite3.Connection):
        self._raw = raw_conn

    def exec(self, query: str, params=()):
        cur = self._raw.execute(query, params)
        if cur.description is None:
            return _DictCursor([])
        cols = [col[0] for col in cur.description]
        return _DictCursor([dict(zip(cols, row)) for row in cur.fetchall()])

    def commit(self):
        self._raw.commit()

    def rollback(self):
        self._raw.rollback()

    def close(self):
        pass


class EcdsaDeviceKeyFlowTests(unittest.TestCase):
    def setUp(self):
        self.raw_conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn = _TestConn(self.raw_conn)
        self.college_id = "TEST_COLLEGE"
        self.student_id = "STU001"
        self.fernet = Fernet(Fernet.generate_key())

        self.raw_conn.executescript(
            """
            CREATE TABLE users (
                college_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                role TEXT NOT NULL,
                full_name TEXT DEFAULT '',
                biometric_cred_id TEXT DEFAULT '',
                device_token_hash TEXT DEFAULT '',
                biometric_status TEXT DEFAULT '',
                enroll_window_until INTEGER DEFAULT 0
            );
            CREATE TABLE webauthn_challenges (
                college_id TEXT NOT NULL,
                challenge_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                purpose TEXT NOT NULL,
                challenge TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );
            """
        )
        for ddl in attendance_v2.TABLES.values():
            self.raw_conn.execute(ddl)

        now = attendance_v2._now()
        expires_at = (now + timedelta(minutes=10)).isoformat(timespec="seconds")

        self.raw_conn.execute(
            "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, ?, 'Student', 'Test Student')",
            (self.college_id, self.student_id),
        )
        self.raw_conn.execute(
            "INSERT INTO attendance_v2_enrollment_windows (college_id, student_id, approved_by, expires_at, campaign_id) VALUES (?, ?, 'STAFF1', ?, '')",
            (self.college_id, self.student_id, expires_at),
        )

        self.beacon_code = "AABBCCDD"
        self.beacon_secret = b"B" * 32
        signing_secret_enc = self.fernet.encrypt(self.beacon_secret.hex().encode("ascii")).decode("ascii")
        self.raw_conn.execute(
            """
            INSERT INTO attendance_v2_beacons
                (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor, min_rssi,
                 beacon_code, signing_secret_enc, hostel_block, wing_name, is_active, created_at)
            VALUES (?, ?, 'BEA-1', 'Room 101', 'CLASS', 'FAC1', '00000000-0000-0000-0000-000000000001',
                    1, 1, -80, ?, ?, '', '', 1, ?)
            """,
            (self.college_id, self.college_id, self.beacon_code, signing_secret_enc, now.isoformat(timespec="seconds")),
        )
        self.raw_conn.execute(
            "INSERT INTO attendance_v2_courses (college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at) VALUES (?, ?, 'CRS-1', 'CS101', 'Intro CS', 'FAC1', 'BEA-1', ?)",
            (self.college_id, self.college_id, now.isoformat(timespec="seconds")),
        )
        self.raw_conn.execute(
            "INSERT INTO attendance_v2_course_enrollments (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at) VALUES (?, ?, 'ENR-1', 'CRS-1', ?, '101', 'Test Student', ?)",
            (self.college_id, self.college_id, self.student_id, now.isoformat(timespec="seconds")),
        )
        self.session_nonce = "session_nonce_utf8_challenge_123456"
        self.raw_conn.execute(
            """
            INSERT INTO attendance_v2_sessions
                (college_id, tenant_id, id, scope, course_id, department, year, division,
                 wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status,
                 expires_at, current_nonce, nonce_expires_at, ble_nonce, ble_nonce_expires_at, created_at)
            VALUES (?, ?, 'SES-1', 'CLASS', 'CRS-1', '', '', '', '', '', 'BEA-1', '["BEA-1"]', 'FAC1', 'OPEN',
                    ?, ?, ?, 'deadbeef', ?, ?)
            """,
            (
                self.college_id,
                self.college_id,
                expires_at,
                self.session_nonce,
                expires_at,
                expires_at,
                now.isoformat(timespec="seconds"),
            ),
        )
        self.raw_conn.commit()

        import numpy as np
        dummy_embedding = np.ones(128, dtype=np.float32).tobytes()
        encrypted_embedding = self.fernet.encrypt(dummy_embedding).decode("ascii")

        backend = {
            "ACTIVE_COLLEGE_ID": SimpleNamespace(get=lambda: self.college_id),
            "DB_INTEGRITY_ERRORS": (sqlite3.IntegrityError,),
            "get_conn": lambda: self.conn,
            "db_exec": lambda conn, query, params=(): conn.exec(query, params),
            "expected_webauthn_origin": lambda request, for_credential_verification=False: ("http://localhost", "localhost"),
            "_compute_enrollment_embedding": lambda _img: encrypted_embedding,
            "_embedding_cipher": lambda: self.fernet,
            "_beacon_signing_cipher": lambda: self.fernet,
            "_verify_embedding": lambda _cand, _ref: True,
            "invalidate_user_cache": lambda _uid: None,
        }

        self.app = FastAPI()
        self.app.state.attendance_v2_backend = backend
        self.app.include_router(attendance_v2.router)

    def tearDown(self):
        self.raw_conn.close()

    def _make_request(self, path: str) -> Request:
        req = Request(
            {
                "type": "http",
                "method": "POST",
                "path": path,
                "headers": [],
                "query_string": b"",
                "app": self.app,
            }
        )
        req.state.college_id = self.college_id
        req.state.user = {"user_id": self.student_id, "role": "Student", "full_name": "Test Student"}
        req.state.tenant = {"modules": {"class_attendance": True, "hostel_attendance": True}}
        return req

    def _rotating_beacon_uuid(self) -> str:
        slot = int(attendance_v2._now().timestamp() // 30)
        sig = hmac.new(
            self.beacon_secret,
            f"{self.beacon_code}:{slot}".encode("ascii"),
            hashlib.sha256,
        ).digest()[:8]
        compact = f"{self.beacon_code}{slot:08x}{sig.hex()}"
        return f"{compact[0:8]}-{compact[8:12]}-{compact[12:16]}-{compact[16:20]}-{compact[20:32]}"

    def test_student_open_sessions_accepts_same_origin_get_without_origin_header(self):
        request = self._make_request("/api/attendance-v2/student/open-sessions")
        request.state.tenant["primary_domain"] = "portal.example.edu"

        sessions = attendance_v2.student_open_sessions(request)

        self.assertEqual(len(sessions), 1)
        self.assertEqual(sessions[0]["rp_id"], "portal.example.edu")

    def test_ecdsa_spki_b64url_and_utf8_der_signature_enrollment_and_checkin(self):
        private_key = ec.generate_private_key(ec.SECP256R1())
        spki_der = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        spki_b64url = _b64url_nopad(spki_der)
        key_id = hashlib.sha256(spki_der).hexdigest()[:32]

        # 1. Enrollment complete with UTF-8 challenge signed in ASN.1 DER Base64URL
        enrollment_nonce = base64.b64encode(f"enroll:{key_id}".encode("utf-8")).decode("ascii")
        enroll_sig = _b64url_nopad(
            private_key.sign(enrollment_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        )

        enroll_body = attendance_v2.RegistrationInput(
            challenge_id=key_id,
            credential={
                "id": "vidyut-enroll-test",
                "key_id": key_id,
                "public_key_spki_b64": spki_b64url,
                "signature": enroll_sig,
                "enrollment_nonce": enrollment_nonce,
                "type": "ecdsa-device-key",
            },
            reference_image_base64="A" * 128,
        )
        enroll_resp = attendance_v2.complete_device_enrollment(
            enroll_body,
            self._make_request("/api/attendance-v2/device/enrollment/complete"),
        )
        self.assertTrue(enroll_resp.get("success"))
        self.assertTrue(enroll_resp.get("device_locked"))

        # 2. Check-in with UTF-8 session_nonce signed in ASN.1 DER Base64URL
        checkin_sig = _b64url_nopad(
            private_key.sign(self.session_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        )
        beacon_uuid = self._rotating_beacon_uuid()
        checkin_body = attendance_v2.CheckInInput(
            session_id="SES-1",
            session_nonce=self.session_nonce,
            credential={
                "id": "vidyut-enroll-test",
                "key_id": key_id,
                "signature": checkin_sig,
                "type": "ecdsa-device-key",
            },
            uuid=beacon_uuid,
            major=1,
            minor=1,
            rssi=-60,
            live_image_base64="A" * 128,
        )
        checkin_resp = attendance_v2.check_in(
            checkin_body,
            self._make_request("/api/attendance-v2/check-in"),
        )
        self.assertTrue(checkin_resp.get("success"))
        self.assertEqual(checkin_resp.get("status"), "PRESENT")

        # 3. Mismatched key_id returns 403
        mismatch_body = attendance_v2.CheckInInput(
            session_id="SES-1",
            session_nonce=self.session_nonce,
            credential={
                "id": "vidyut-enroll-test",
                "key_id": "wrong-key-id",
                "signature": checkin_sig,
                "type": "ecdsa-device-key",
            },
            uuid=beacon_uuid,
            major=1,
            minor=1,
            rssi=-60,
            live_image_base64="A" * 128,
        )
        with self.assertRaises(HTTPException) as ctx:
            attendance_v2.check_in(
                mismatch_body,
                self._make_request("/api/attendance-v2/check-in"),
            )
        self.assertEqual(ctx.exception.status_code, 403)

    def test_alphanumeric_roll_number_issues_reverse_ble_token_and_completes_checkin(self):
        roll_number = "U26CE011"
        expected_roll_id = zlib.crc32(roll_number.encode("utf-8")) & 0xFFFFFFFF
        self.assertEqual(expected_roll_id, 2504661646)

        # Update enrolled student row to use alphanumeric roll_number
        self.raw_conn.execute(
            "UPDATE attendance_v2_course_enrollments SET roll_no = ? WHERE id = 'ENR-1'",
            (roll_number,),
        )
        self.raw_conn.commit()

        # Enroll ECDSA device key + ECDH BLE key agreement public key
        private_key = ec.generate_private_key(ec.SECP256R1())
        spki_der = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        spki_b64url = _b64url_nopad(spki_der)
        key_id = hashlib.sha256(spki_der).hexdigest()[:32]

        ble_client_key = ec.generate_private_key(ec.SECP256R1())
        ble_pub_b64 = base64.b64encode(
            ble_client_key.public_key().public_bytes(
                encoding=serialization.Encoding.DER,
                format=serialization.PublicFormat.SubjectPublicKeyInfo,
            )
        ).decode("ascii")

        enrollment_nonce = base64.b64encode(f"enroll:{key_id}".encode("utf-8")).decode("ascii")
        enroll_sig = _b64url_nopad(
            private_key.sign(enrollment_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        )
        enroll_resp = attendance_v2.complete_device_enrollment(
            attendance_v2.RegistrationInput(
                challenge_id=key_id,
                credential={
                    "id": "vidyut-enroll-alpha",
                    "key_id": key_id,
                    "public_key_spki_b64": spki_b64url,
                    "signature": enroll_sig,
                    "enrollment_nonce": enrollment_nonce,
                    "type": "ecdsa-device-key",
                },
                reference_image_base64="A" * 128,
                ble_public_key=ble_pub_b64,
            ),
            self._make_request("/api/attendance-v2/device/enrollment/complete"),
        )
        self.assertTrue(enroll_resp.get("success"))
        self.assertTrue(enroll_resp.get("reverse_ble_enabled"))

        resync_nonce = "a" * 64
        resync_challenge = f"device-enrollment-resync:{self.student_id}:{key_id}:{resync_nonce}"
        resync_signature = _b64url_nopad(
            private_key.sign(resync_challenge.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        )
        resync_resp = attendance_v2.resync_student_device_enrollment(
            attendance_v2.DeviceEnrollmentResyncInput(
                key_id=key_id,
                nonce=resync_nonce,
                signature=resync_signature,
            ),
            self._make_request("/api/student/device-enrollment"),
        )
        self.assertTrue(resync_resp["device_bound"])
        self.assertEqual(resync_resp["approved_device_key_id"], key_id)

        with self.assertRaises(HTTPException):
            attendance_v2.resync_student_device_enrollment(
                attendance_v2.DeviceEnrollmentResyncInput(
                    key_id="wrong-device-key",
                    nonce=resync_nonce,
                    signature=resync_signature,
                ),
                self._make_request("/api/student/device-enrollment"),
            )

        # Recover wrapped BLE HMAC secret as Android HardwareAuthPlugin does
        ephemeral_pub = serialization.load_der_public_key(
            base64.b64decode(enroll_resp["ble_key_ephemeral_public_key"])
        )
        shared = ble_client_key.exchange(ec.ECDH(), ephemeral_pub)
        wrapping_key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=base64.b64decode(enroll_resp["ble_key_salt"]),
            info=b"vidyut-attendance-ble-key-v1",
        ).derive(shared)
        ble_secret = AESGCM(wrapping_key).decrypt(
            base64.b64decode(enroll_resp["ble_key_nonce"]),
            base64.b64decode(enroll_resp["ble_key_ciphertext"]),
            b"vidyut-attendance-ble-key-v1",
        )

        # 1. Issue Android Reverse-BLE nonce for alphanumeric roll_number="U26CE011"
        checkin_sig = _b64url_nopad(
            private_key.sign(self.session_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        )
        android_token = attendance_v2.issue_android_ble_nonce(
            "SES-1",
            attendance_v2.ReverseBleCheckInInput(
                session_nonce=self.session_nonce,
                credential={
                    "id": "vidyut-enroll-alpha",
                    "key_id": key_id,
                    "signature": checkin_sig,
                    "type": "ecdsa-device-key",
                },
                live_image_base64="A" * 128,
            ),
            self._make_request("/api/attendance/sessions/SES-1/android-ble-nonce"),
        )
        self.assertTrue(android_token.get("success"))
        self.assertEqual(android_token.get("roll_id"), expected_roll_id)

        # 2. Issue iOS Reverse-BLE token with a freshly captured image and verify stored roll_id & TTL <= 15s
        ios_token = attendance_v2.issue_ios_ble_token(
            "SES-1",
            attendance_v2.ReverseBleCheckInInput(
                session_nonce=self.session_nonce,
                credential={
                    "id": "vidyut-enroll-alpha",
                    "key_id": key_id,
                    "signature": checkin_sig,
                    "type": "ecdsa-device-key",
                },
                live_image_base64="B" * 128,
                liveness={"blink_ear_curve": [0.35, 0.12, 0.34], "rgb_reflection_delta": 0.08},
            ),
            self._make_request("/api/attendance/sessions/SES-1/ios-ble-token"),
        )
        self.assertTrue(ios_token.get("success"))
        self.assertEqual(ios_token.get("roll_id"), expected_roll_id)
        self.assertTrue(ios_token.get("attendance_token"))
        self.assertLessEqual(
            ios_token["expires_at"] - int(attendance_v2._now().timestamp()),
            16,
        )

        # Replaying identical face image bytes must be rejected
        with self.assertRaises(HTTPException) as replay_err:
            attendance_v2.issue_ios_ble_token(
                "SES-1",
                attendance_v2.ReverseBleCheckInInput(
                    session_nonce=self.session_nonce,
                    credential={
                        "id": "vidyut-enroll-alpha",
                        "key_id": key_id,
                        "signature": checkin_sig,
                        "type": "ecdsa-device-key",
                    },
                    live_image_base64="A" * 128,
                ),
                self._make_request("/api/attendance/sessions/SES-1/ios-ble-token"),
            )
        self.assertEqual(replay_err.exception.status_code, 403)

        # Flat blink EAR liveness curve must be rejected
        with self.assertRaises(HTTPException) as liveness_err:
            attendance_v2.issue_android_ble_nonce(
                "SES-1",
                attendance_v2.ReverseBleCheckInInput(
                    session_nonce=self.session_nonce,
                    credential={
                        "id": "vidyut-enroll-alpha",
                        "key_id": key_id,
                        "signature": checkin_sig,
                        "type": "ecdsa-device-key",
                    },
                    live_image_base64="C" * 128,
                    liveness={"blink_ear_curve": [0.25, 0.25, 0.25], "rgb_reflection_delta": 0.05},
                ),
                self._make_request("/api/attendance/sessions/SES-1/android-ble-nonce"),
            )
        self.assertEqual(liveness_err.exception.status_code, 403)

        # 3. Verify ESP32 Reverse-BLE batch matches deterministic roll_id
        nonce_bytes = bytes.fromhex(android_token["session_nonce"])
        proof = hmac.new(
            ble_secret,
            nonce_bytes + expected_roll_id.to_bytes(4, "big"),
            hashlib.sha256,
        ).digest()[:8]
        raw_records_json = json.dumps([
            {
                "student_roll_id": expected_roll_id,
                "rssi": -62,
                "session_nonce": android_token["session_nonce"],
                "proof": proof.hex(),
            }
        ])
        batch_sig = hmac.new(
            self.beacon_secret,
            raw_records_json.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        batch_req = self._make_request("/api/attendance/esp32-batch")
        batch_req.state.user = {"user_id": "FAC1", "role": "Faculty", "full_name": "Faculty"}
        batch_resp = attendance_v2._process_reverse_ble_batch(
            attendance_v2.ReverseBleBatchInput(
                batch_id="BATCH-" + ("a" * 16),
                session_id="SES-1",
                beacon_id="BEA-1",
                raw_records_json=raw_records_json,
                esp32_batch_signature=batch_sig,
            ),
            batch_req,
        )
        self.assertTrue(batch_resp.get("success"))
        self.assertEqual(batch_resp.get("accepted"), 1)
        self.assertEqual(batch_resp.get("rejected"), [])

        # 4. Complete /check-in for alphanumeric roll_number="U26CE011"
        checkin_resp = attendance_v2.check_in(
            attendance_v2.CheckInInput(
                session_id="SES-1",
                session_nonce=self.session_nonce,
                credential={
                    "id": "vidyut-enroll-alpha",
                    "key_id": key_id,
                    "signature": checkin_sig,
                    "type": "ecdsa-device-key",
                },
                uuid=self._rotating_beacon_uuid(),
                major=1,
                minor=1,
                rssi=-60,
                live_image_base64="A" * 128,
            ),
            self._make_request("/api/attendance-v2/check-in"),
        )
        self.assertTrue(checkin_resp.get("success"))
        self.assertEqual(checkin_resp.get("status"), "PRESENT")
