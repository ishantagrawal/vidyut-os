import asyncio
import base64
import hashlib
import hmac
import json
import os
import sqlite3
import sys
from datetime import timedelta
from types import SimpleNamespace

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import BackgroundTasks, FastAPI, HTTPException
from starlette.requests import Request

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
import attendance_v2


COLLEGE_ID = "TEST-COLLEGE"
SESSION_ID = "SES-REVERSE-BEACON"
STUDENT_ID = "STU-101"
ROLL_NO = "101"
FACULTY_ID = "FAC-1"
ROOM_CODE = "Room-101"
ROOM_SECRET = b"R" * 32
STUDENT_BLE_SECRET = b"S" * 32
BLE_NONCE = "deadbeef"


class _Cursor:
    def __init__(self, cursor):
        self._cursor = cursor
        self.rowcount = cursor.rowcount

    def fetchone(self):
        row = self._cursor.fetchone()
        return dict(row) if row is not None else None

    def fetchall(self):
        return [dict(row) for row in self._cursor.fetchall()]


class _Connection:
    def __init__(self, connection):
        self._connection = connection

    def exec(self, query, params=()):
        return _Cursor(self._connection.execute(query, params))

    def commit(self):
        self._connection.commit()

    def rollback(self):
        self._connection.rollback()

    def close(self):
        pass


@pytest.fixture
def reverse_beacon():
    raw_connection = sqlite3.connect(":memory:")
    raw_connection.row_factory = sqlite3.Row
    for ddl in attendance_v2.TABLES.values():
        raw_connection.execute(ddl)
    raw_connection.execute(
        """
        CREATE TABLE users (
            college_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
            full_name TEXT NOT NULL DEFAULT ''
        )
        """
    )

    now = attendance_v2._now()
    created_at = (now - timedelta(minutes=1)).isoformat(timespec="seconds")
    expires_at = (now + timedelta(minutes=10)).isoformat(timespec="seconds")
    fernet = Fernet(Fernet.generate_key())
    encrypted_secret = fernet.encrypt(ROOM_SECRET.hex().encode("ascii")).decode("ascii")
    encrypted_student_ble_secret = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by)
        VALUES (?, ?, 'KEY-DEFAULT', 'pubkey-placeholder', 'encrypted-reference', ?, ?, 'FAC-1')
        """,
        (COLLEGE_ID, STUDENT_ID, encrypted_student_ble_secret, created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_beacons
            (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor,
             min_rssi, beacon_code, signing_secret_enc, room_secret_enc, hostel_block,
             wing_name, is_active, created_at)
        VALUES (?, ?, 'BEACON-1', ?, 'CLASS', ?, 'uuid-1', 1, 1, -80,
                'AABBCCDD', ?, ?, '', '', 1, ?)
        """,
        (
            COLLEGE_ID, COLLEGE_ID, ROOM_CODE, FACULTY_ID,
            encrypted_secret, encrypted_secret, created_at,
        ),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_courses
            (college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at)
        VALUES (?, ?, 'COURSE-1', 'CS101', 'Computer Science', ?, 'BEACON-1', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, FACULTY_ID, created_at),
    )
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, ?, 'Faculty', 'Faculty One')",
        (COLLEGE_ID, FACULTY_ID),
    )
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, ?, 'Student', 'Student One')",
        (COLLEGE_ID, STUDENT_ID),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_course_enrollments
            (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at)
        VALUES (?, ?, 'ENROLLMENT-1', 'COURSE-1', ?, ?, 'Student One', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, STUDENT_ID, ROLL_NO, created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_sessions
            (college_id, tenant_id, id, scope, course_id, department, year, division,
             wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status,
             expires_at, current_nonce, nonce_expires_at, ble_nonce, ble_nonce_expires_at,
             session_nonce, created_at)
        VALUES (?, ?, ?, 'CLASS', 'COURSE-1', '', '', '', '', '', 'BEACON-1',
                '[\"BEACON-1\"]', ?, 'OPEN', ?, 'current', ?, 'deadbeef', ?,
                'session-nonce-for-testing', ?)
        """,
        (
            COLLEGE_ID, COLLEGE_ID, SESSION_ID, FACULTY_ID,
            expires_at, expires_at, expires_at, created_at,
        ),
    )
    raw_connection.commit()
    connection = _Connection(raw_connection)
    backend = {
        "ACTIVE_COLLEGE_ID": SimpleNamespace(get=lambda: COLLEGE_ID),
        "get_conn": lambda: connection,
        "db_exec": lambda conn, query, params=(): conn.exec(query, params),
        "_beacon_signing_cipher": lambda: fernet,
        "_embedding_cipher": lambda: fernet,
        "expected_webauthn_origin": lambda _request: ("https://portal.example.edu", "portal.example.edu"),
    }
    app = FastAPI()
    app.state.attendance_v2_backend = backend
    request = Request({
        "type": "http",
        "method": "POST",
        "path": "/api/attendance-v2/faculty/sync-esp-batch",
        "headers": [],
        "query_string": b"",
        "app": app,
    })
    request.state.college_id = COLLEGE_ID
    request.state.user = {"user_id": FACULTY_ID, "role": "Faculty"}
    request.state.tenant = {"modules": {"class_attendance": True}}
    yield raw_connection, request, created_at, now
    raw_connection.close()


def _signed_body(detections, *, session_id=SESSION_ID, started_at=None):
    body = attendance_v2.SyncEspBatchInput(
        session_id=session_id,
        room_code=ROOM_CODE,
        started_at=started_at,
        session_nonce="session-nonce-for-testing",
        esp_batch_sig="0" * 64,
        detections=detections,
    )
    body.esp_batch_sig = attendance_v2._reverse_beacon_batch_signature(
        ROOM_SECRET, body.room_code, body.session_nonce, body.detections
    )
    return body


def _ble_proof(roll_id: int, ble_nonce: str = BLE_NONCE, ble_secret: bytes = STUDENT_BLE_SECRET) -> str:
    return hmac.new(
        ble_secret,
        bytes.fromhex(ble_nonce) + int(roll_id).to_bytes(4, "big"),
        hashlib.sha256,
    ).hexdigest()[:16]


def _detection(now, *, rssi=-60, ble_roll_id=101, ble_nonce=BLE_NONCE, ble_proof=None):
    proof = _ble_proof(ble_roll_id, ble_nonce) if ble_proof is None else ble_proof
    return attendance_v2.EspReverseBeaconDetection(
        student_id=STUDENT_ID,
        roll_no=ROLL_NO,
        ble_roll_id=ble_roll_id,
        ble_nonce=ble_nonce,
        ble_proof=proof,
        rssi=rssi,
        captured_at=now.isoformat(timespec="seconds"),
    )


def test_syncs_signed_enrolled_detection(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    result = attendance_v2.sync_esp_reverse_beacon_batch(
        _signed_body([_detection(now)]), request
    )

    assert result == {
        "synced_count": 1,
        "skipped_count": 0,
        "already_present_count": 0,
        "session_id": SESSION_ID,
    }
    row = raw_connection.execute(
        "SELECT status, method, measured_rssi FROM attendance_v2_records WHERE session_id = ?",
        (SESSION_ID,),
    ).fetchone()
    assert tuple(row) == ("PRESENT", "ESP_REVERSE_BEACON", -60)


def test_rejects_invalid_batch_signature(reverse_beacon):
    _raw_connection, request, _created_at, now = reverse_beacon
    body = _signed_body([_detection(now)])
    body.esp_batch_sig = "0" * 64

    with pytest.raises(HTTPException) as error:
        attendance_v2.sync_esp_reverse_beacon_batch(body, request)

    assert error.value.status_code == 403


def test_skips_rssi_below_minus_80(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    result = attendance_v2.sync_esp_reverse_beacon_batch(
        _signed_body([_detection(now, rssi=-81)]), request
    )

    assert result["skipped_count"] == 1
    assert result["synced_count"] == 0
    assert raw_connection.execute(
        "SELECT COUNT(*) FROM attendance_v2_records WHERE session_id = ?",
        (SESSION_ID,),
    ).fetchone()[0] == 0


def test_firmware_formatted_batch_matches_backend_signature(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    detection = attendance_v2.EspReverseBeaconDetection(
        student_id="",
        roll_no="",
        ble_roll_id=101,
        ble_nonce="a1b2c3d4",
        ble_proof="0123456789abcdef",
        rssi=-60,
        device_sig="",
        captured_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
    )
    firmware_json = (
        '{"detections":[{"ble_nonce":"a1b2c3d4","ble_proof":"0123456789abcdef",'
        '"ble_roll_id":101,"captured_at":"' + detection.captured_at + '",'
        '"device_sig":"","roll_no":"","rssi":-60,"student_id":""}],'
        '"room_code":"Room-101","session_nonce":"session-nonce-for-testing"}'
    )
    expected_signature = hmac.new(
        ROOM_SECRET, firmware_json.encode("utf-8"), hashlib.sha256
    ).hexdigest()

    raw_connection.execute(
        "UPDATE attendance_v2_beacons SET room_secret_enc = '' WHERE id = 'BEACON-1'"
    )
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        beacon = attendance_v2._beacon(conn, backend, "BEACON-1")
        secret = attendance_v2._ensure_room_secret(conn, backend, beacon)
        conn.commit()
    finally:
        conn.close()

    assert secret == ROOM_SECRET
    assert attendance_v2._reverse_beacon_batch_signature(
        secret, ROOM_CODE, "session-nonce-for-testing", [detection]
    ) == expected_signature


def test_offline_resync_is_idempotent(reverse_beacon):
    raw_connection, request, created_at, now = reverse_beacon
    body = _signed_body(
        [_detection(now)],
        session_id=None,
        started_at=created_at,
    )

    first = attendance_v2.sync_esp_reverse_beacon_batch(body, request)
    second = attendance_v2.sync_esp_reverse_beacon_batch(body, request)

    assert first["synced_count"] == 1
    assert second["synced_count"] == 0
    assert second["already_present_count"] == 1
    assert raw_connection.execute(
        "SELECT COUNT(*) FROM attendance_v2_records WHERE session_id = ?",
        (SESSION_ID,),
    ).fetchone()[0] == 1


def test_faculty_session_start_returns_signed_activation(reverse_beacon):
    raw_connection, request, _created_at, _now = reverse_beacon
    raw_connection.execute(
        "DELETE FROM attendance_v2_sessions WHERE college_id = ? AND id = ?",
        (COLLEGE_ID, SESSION_ID),
    )
    raw_connection.commit()
    session_input = attendance_v2.SessionInput(
        scope="CLASS",
        beacon_id="BEACON-1",
        course_id="COURSE-1",
    )

    response = attendance_v2.start_session(
        session_input,
        request,
    )

    assert response["id"] == response["session_id"]
    assert response["beacon_id"] == "BEACON-1"
    assert response["room_code"] == ROOM_CODE
    assert response["session_nonce"]
    assert response["ble_nonce"]
    assert response["started_at"]
    assert response["room_sig"] == attendance_v2._reverse_beacon_activation_signature(
        ROOM_SECRET,
        response["session_id"],
        ROOM_CODE,
        response["session_nonce"],
        response["expires_at"],
        response["ble_nonce"],
        response["started_at"],
    )
    assert response["activation_sig"] == response["room_sig"]
    required_fields = {
        "session_id",
        "room_code",
        "beacon_id",
        "session_nonce",
        "ble_nonce",
        "expires_at",
        "room_sig",
        "activation_sig",
    }
    assert required_fields.issubset(response["activation"])
    assert all(response[field] == response["activation"][field] for field in required_fields)

    retry = attendance_v2.start_session(session_input, request)
    assert retry["session_id"] == response["session_id"]
    assert retry["room_sig"] == response["room_sig"]
    assert retry["idempotent"] is True


def test_student_open_sessions_includes_room_and_session_nonce(reverse_beacon):
    _raw_connection, faculty_request, _created_at, _now = reverse_beacon
    request = Request({
        "type": "http",
        "method": "GET",
        "path": "/api/attendance-v2/student/open-sessions",
        "headers": [],
        "query_string": b"",
        "app": faculty_request.app,
    })
    request.state.user = {"user_id": STUDENT_ID, "role": "Student", "full_name": "Student One"}
    request.state.tenant = {
        "modules": {"class_attendance": True},
        "primary_domain": "portal.example.edu",
    }

    sessions = attendance_v2.student_open_sessions(request)

    assert len(sessions) == 1
    assert sessions[0]["room_code"] == ROOM_CODE
    assert sessions[0]["session_nonce"] == "session-nonce-for-testing"


def test_faculty_active_sessions_include_signed_activation_and_live_count(reverse_beacon):
    raw_connection, request, created_at, _now = reverse_beacon
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_records
            (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, marked_at)
        VALUES (?, 'REC-PRESENT', ?, ?, ?, 'PRESENT', 'ESP_REVERSE_BEACON', -60, ?)
        """,
        (COLLEGE_ID, SESSION_ID, STUDENT_ID, ROLL_NO, created_at),
    )
    raw_connection.commit()

    sessions = attendance_v2.faculty_active_sessions(request)

    assert len(sessions) == 1
    session = sessions[0]
    assert session["session_id"] == SESSION_ID
    assert session["course_id"] == "COURSE-1"
    assert session["course_code"] == "CS101"
    assert session["course_title"] == "Computer Science"
    assert session["beacon_id"] == "BEACON-1"
    assert session["room_code"] == ROOM_CODE
    assert session["session_nonce"] == "session-nonce-for-testing"
    assert session["created_at"] == created_at
    assert session["expires_at"]
    assert session["present_count"] == 1
    assert session["room_sig"]
    assert session["activation_sig"] == session["room_sig"]


def test_close_session_returns_session_id_and_present_count(reverse_beacon, monkeypatch):
    raw_connection, request, created_at, _now = reverse_beacon
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_records
            (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, marked_at)
        VALUES (?, 'REC-PRESENT', ?, ?, ?, 'PRESENT', 'ESP_REVERSE_BEACON', -60, ?)
        """,
        (COLLEGE_ID, SESSION_ID, STUDENT_ID, ROLL_NO, created_at),
    )
    raw_connection.commit()
    monkeypatch.setattr(attendance_v2, "_report_data", lambda *_args: None)

    result = attendance_v2.close_session(SESSION_ID, request, BackgroundTasks())

    assert result["success"] is True
    assert result["session_id"] == SESSION_ID
    assert result["status"] == "CLOSED"
    assert result["present_count"] == 1


def test_verifies_optional_bound_student_device_signature(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    private_key = ec.generate_private_key(ec.SECP256R1())
    public_key = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    fernet = request.app.state.attendance_v2_backend["_embedding_cipher"]()
    encrypted_ble_secret = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    raw_connection.execute(
        """
        INSERT OR REPLACE INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by)
        VALUES (?, ?, 'KEY-1', ?, 'encrypted-reference', ?, ?, 'FAC-1')
        """,
        (
            COLLEGE_ID, STUDENT_ID, base64.b64encode(public_key).decode("ascii"),
            encrypted_ble_secret, now.isoformat(timespec="seconds"),
        ),
    )
    detection = _detection(now)
    message = "|".join((
        SESSION_ID,
        "session-nonce-for-testing",
        STUDENT_ID,
        ROLL_NO,
        str(detection.rssi),
        detection.captured_at,
    ))
    signature = private_key.sign(message.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    detection.device_sig = base64.urlsafe_b64encode(signature).rstrip(b"=").decode("ascii")

    result = attendance_v2.sync_esp_reverse_beacon_batch(
        _signed_body([detection]), request
    )

    assert result["synced_count"] == 1
    assert result["skipped_count"] == 0


def test_newly_onboarded_faculty_endpoints_return_clean_empty_state():
    raw_connection = sqlite3.connect(":memory:")
    raw_connection.row_factory = sqlite3.Row
    for ddl in attendance_v2.TABLES.values():
        raw_connection.execute(ddl)
    raw_connection.execute(
        """
        CREATE TABLE users (
            college_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
            full_name TEXT NOT NULL DEFAULT '', department TEXT NOT NULL DEFAULT '',
            year TEXT NOT NULL DEFAULT '', division TEXT NOT NULL DEFAULT '',
            hostel_block TEXT NOT NULL DEFAULT '', room TEXT NOT NULL DEFAULT '',
            wing TEXT NOT NULL DEFAULT '',
            attendance_report_email TEXT NOT NULL DEFAULT '',
            attendance_report_email_verified INTEGER NOT NULL DEFAULT 0
        )
        """
    )
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, ?, 'Faculty', 'New Faculty')",
        (COLLEGE_ID, FACULTY_ID),
    )
    raw_connection.commit()
    connection = _Connection(raw_connection)
    backend = {
        "ACTIVE_COLLEGE_ID": SimpleNamespace(get=lambda: COLLEGE_ID),
        "get_conn": lambda: connection,
        "db_exec": lambda conn, query, params=(): conn.exec(query, params),
        "get_tenant_by_id": lambda _cid: {"college_name": "Test College", "timezone": "Asia/Kolkata"},
    }
    app = FastAPI()
    app.state.attendance_v2_backend = backend
    request = Request({
        "type": "http",
        "method": "GET",
        "path": "/api/attendance-v2/courses",
        "headers": [],
        "query_string": b"",
        "app": app,
    })
    request.state.college_id = COLLEGE_ID
    request.state.user = {"user_id": FACULTY_ID, "role": "Faculty"}
    request.state.tenant = {"modules": {"class_attendance": True}, "timezone": "Asia/Kolkata"}

    try:
        assert attendance_v2.list_courses(request) == []
        assert attendance_v2.list_beacons(request, scope="CLASS") == []
        assert attendance_v2.attendance_class_groups(request) == []
        assert attendance_v2.faculty_active_sessions(request) == []
        assert attendance_v2.list_open_sessions(request, scope="CLASS") == []
        assert attendance_v2.get_report_email(request) == {"email": "", "verified": False}
        assert attendance_v2.list_daily_report_sessions(request, scope="CLASS", date="2026-12-08") == []
    finally:
        raw_connection.close()


def test_faculty_active_sessions_and_reports_tolerate_deleted_beacon(reverse_beacon):
    raw_connection, request, created_at, _now = reverse_beacon
    raw_connection.execute("ALTER TABLE users ADD COLUMN attendance_report_email TEXT NOT NULL DEFAULT ''")
    raw_connection.execute("ALTER TABLE users ADD COLUMN attendance_report_email_verified INTEGER NOT NULL DEFAULT 0")
    raw_connection.execute("DELETE FROM attendance_v2_beacons WHERE id = 'BEACON-1'")
    raw_connection.commit()

    assert attendance_v2.faculty_active_sessions(request) == []
    report = attendance_v2._report_data(
        _Connection(raw_connection),
        {
            **request.app.state.attendance_v2_backend,
            "get_tenant_by_id": lambda _cid: {"college_name": "Test College", "timezone": "UTC"},
        },
        dict(raw_connection.execute("SELECT * FROM attendance_v2_sessions WHERE id = ?", (SESSION_ID,)).fetchone()),
    )
    assert report is not None
    assert report["beacon_name"] == "BEACON-1"


def test_complete_session_marks_remaining_absent_and_is_idempotent(reverse_beacon, monkeypatch):
    raw_connection, request, created_at, now = reverse_beacon
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, 'STU-102', 'Student', 'Student Two')",
        (COLLEGE_ID,),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_course_enrollments
            (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at)
        VALUES (?, ?, 'ENROLLMENT-2', 'COURSE-1', 'STU-102', '102', 'Student Two', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, created_at),
    )
    private_key = ec.generate_private_key(ec.SECP256R1())
    public_key = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    fernet = request.app.state.attendance_v2_backend["_embedding_cipher"]()
    encrypted_ble_secret = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    raw_connection.execute(
        """
        INSERT OR REPLACE INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by)
        VALUES (?, ?, 'KEY-1', ?, 'encrypted-reference', ?, ?, 'FAC-1')
        """,
        (
            COLLEGE_ID, STUDENT_ID, base64.b64encode(public_key).decode("ascii"),
            encrypted_ble_secret, now.isoformat(timespec="seconds"),
        ),
    )
    raw_connection.commit()
    monkeypatch.setattr(attendance_v2, "_report_data", lambda *_args: None)

    detection = _detection(now)
    message = "|".join((
        SESSION_ID,
        "session-nonce-for-testing",
        STUDENT_ID,
        ROLL_NO,
        str(detection.rssi),
        detection.captured_at,
    ))
    signature = private_key.sign(message.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    detection.device_sig = base64.urlsafe_b64encode(signature).rstrip(b"=").decode("ascii")

    body = attendance_v2.CompleteSessionInput(
        session_id=SESSION_ID,
        room_code=ROOM_CODE,
        session_nonce="session-nonce-for-testing",
        esp_batch_sig=attendance_v2._reverse_beacon_batch_signature(
            ROOM_SECRET, ROOM_CODE, "session-nonce-for-testing", [detection]
        ),
        beacons_mask=7,
        detections=[detection],
    )

    first = attendance_v2.complete_reverse_beacon_session(
        SESSION_ID, body, request, BackgroundTasks()
    )
    assert first["success"] is True
    assert first["idempotent"] is False
    assert first["status"] == "COMPLETED"
    assert first["present_count"] == 1
    assert first["absent_count"] == 1
    assert first["beacons_mask"] == 7

    # Offline retry must remain idempotent and never create duplicate rows.
    second = attendance_v2.complete_reverse_beacon_session(
        SESSION_ID, body, request, BackgroundTasks()
    )
    assert second["success"] is True
    assert second["idempotent"] is True
    assert second["status"] == "COMPLETED"
    assert second["present_count"] == 1
    assert second["absent_count"] == 1
    assert raw_connection.execute(
        "SELECT COUNT(*) FROM attendance_v2_records WHERE session_id = ?",
        (SESSION_ID,),
    ).fetchone()[0] == 2
    assert raw_connection.execute(
        "SELECT status FROM attendance_v2_sessions WHERE id = ?",
        (SESSION_ID,),
    ).fetchone()[0] == "COMPLETED"


def test_complete_session_enforces_faculty_ownership_and_ecdsa_signature(reverse_beacon, monkeypatch):
    raw_connection, request, _created_at, now = reverse_beacon
    monkeypatch.setattr(attendance_v2, "_report_data", lambda *_args: None)

    other_faculty_request = Request({
        "type": "http",
        "method": "POST",
        "path": f"/api/attendance/sessions/{SESSION_ID}/complete",
        "headers": [],
        "query_string": b"",
        "app": request.app,
    })
    other_faculty_request.state.college_id = COLLEGE_ID
    other_faculty_request.state.user = {"user_id": "FAC-OTHER", "role": "Faculty"}
    other_faculty_request.state.tenant = {"modules": {"class_attendance": True}}

    empty_body = attendance_v2.CompleteSessionInput(session_id=SESSION_ID)
    with pytest.raises(HTTPException) as owner_err:
        attendance_v2.complete_reverse_beacon_session(
            SESSION_ID, empty_body, other_faculty_request, BackgroundTasks()
        )
    assert owner_err.value.status_code == 403

    # Submitting detections without esp_batch_sig must be rejected with 403.
    fernet = request.app.state.attendance_v2_backend["_embedding_cipher"]()
    encrypted_ble_secret = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    private_key = ec.generate_private_key(ec.SECP256R1())
    public_key = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    raw_connection.execute(
        """
        INSERT OR REPLACE INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by)
        VALUES (?, ?, 'KEY-1', ?, 'encrypted-reference', ?, ?, 'FAC-1')
        """,
        (
            COLLEGE_ID, STUDENT_ID, base64.b64encode(public_key).decode("ascii"),
            encrypted_ble_secret, now.isoformat(timespec="seconds"),
        ),
    )
    raw_connection.commit()

    bad_det = _detection(now)
    bad_det.device_sig = base64.urlsafe_b64encode(b"bad-sig" * 8).rstrip(b"=").decode("ascii")
    unsigned_batch_body = attendance_v2.CompleteSessionInput(
        session_id=SESSION_ID,
        room_code=ROOM_CODE,
        session_nonce="session-nonce-for-testing",
        detections=[bad_det],
    )
    with pytest.raises(HTTPException) as unsigned_err:
        attendance_v2.complete_reverse_beacon_session(
            SESSION_ID, unsigned_batch_body, request, BackgroundTasks()
        )
    assert unsigned_err.value.status_code == 403

    # Even with a valid esp_batch_sig, an invalid per-student ECDSA device_sig or BLE proof must skip the detection.
    bad_det.ble_proof = "0" * 16
    bad_body = attendance_v2.CompleteSessionInput(
        session_id=SESSION_ID,
        room_code=ROOM_CODE,
        session_nonce="session-nonce-for-testing",
        esp_batch_sig=attendance_v2._reverse_beacon_batch_signature(
            ROOM_SECRET, ROOM_CODE, "session-nonce-for-testing", [bad_det]
        ),
        detections=[bad_det],
    )
    result = attendance_v2.complete_reverse_beacon_session(
        SESSION_ID, bad_body, request, BackgroundTasks()
    )
    assert result["status"] == "COMPLETED"
    assert result["present_count"] == 0
    assert result["absent_count"] == 1
    assert result["skipped_count"] == 1


def test_start_session_supports_10_minute_duration(reverse_beacon):
    raw_connection, request, _created_at, _now = reverse_beacon
    raw_connection.execute(
        "DELETE FROM attendance_v2_sessions WHERE college_id = ? AND id = ?",
        (COLLEGE_ID, SESSION_ID),
    )
    raw_connection.commit()
    response = attendance_v2.start_session(
        attendance_v2.SessionInput(
            scope="CLASS",
            beacon_id="BEACON-1",
            course_id="COURSE-1",
            duration_minutes=10,
        ),
        request,
    )
    assert response["status"] == "OPEN"
    assert response["expires_at"]
    started = attendance_v2._parse_time(response["started_at"])
    expires = attendance_v2._parse_time(response["expires_at"])
    assert int((expires - started).total_seconds()) == 600


def test_unsigned_detection_without_ble_proof_is_skipped(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    unsigned_det = attendance_v2.EspReverseBeaconDetection(
        student_id=STUDENT_ID,
        roll_no=ROLL_NO,
        rssi=-60,
        captured_at=now.isoformat(timespec="seconds"),
    )
    result = attendance_v2.sync_esp_reverse_beacon_batch(
        _signed_body([unsigned_det]), request
    )
    assert result["synced_count"] == 0
    assert result["skipped_count"] == 1


def test_ios_ble_token_is_single_use_and_atomically_consumed(reverse_beacon):
    raw_connection, request, created_at, now = reverse_beacon
    raw_connection.execute(
        "UPDATE attendance_v2_student_devices SET ble_secret_enc = '' WHERE college_id = ? AND student_id = ?",
        (COLLEGE_ID, STUDENT_ID),
    )
    raw_token = b"\xaa\xbb\xcc\xdd\x11\x22\x33\x44"
    token_hash = hashlib.sha256(raw_token).hexdigest()
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_ios_ble_tokens
            (college_id, token_hash, session_id, student_id, roll_id, expires_at, created_at)
        VALUES (?, ?, ?, ?, '101', ?, ?)
        """,
        (
            COLLEGE_ID,
            token_hash,
            SESSION_ID,
            STUDENT_ID,
            (now + timedelta(seconds=15)).isoformat(timespec="seconds"),
            created_at,
        ),
    )
    raw_connection.commit()

    ios_det = _detection(now, ble_proof=raw_token.hex())
    first = attendance_v2.sync_esp_reverse_beacon_batch(_signed_body([ios_det]), request)
    assert first["synced_count"] == 1
    row = raw_connection.execute(
        "SELECT consumed_at FROM attendance_v2_ios_ble_tokens WHERE token_hash = ?",
        (token_hash,),
    ).fetchone()
    assert row["consumed_at"]

    # Token cannot be replayed once consumed (even if student record were removed)
    raw_connection.execute(
        "DELETE FROM attendance_v2_records WHERE session_id = ? AND student_id = ?",
        (SESSION_ID, STUDENT_ID),
    )
    raw_connection.commit()
    replay = attendance_v2.sync_esp_reverse_beacon_batch(_signed_body([ios_det]), request)
    assert replay["synced_count"] == 0
    assert replay["skipped_count"] == 1


def test_same_seat_relay_pair_logs_audit_warning_without_dropping(reverse_beacon):
    raw_connection, request, created_at, now = reverse_beacon
    fernet = request.app.state.attendance_v2_backend["_embedding_cipher"]()
    encrypted_student_ble_secret = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, 'STU-102', 'Student', 'Student Two')",
        (COLLEGE_ID,),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_course_enrollments
            (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at)
        VALUES (?, ?, 'ENROLLMENT-2', 'COURSE-1', 'STU-102', '102', 'Student Two', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by)
        VALUES (?, 'STU-102', 'KEY-102', 'pubkey-102', 'encrypted-reference', ?, ?, 'FAC-1')
        """,
        (COLLEGE_ID, encrypted_student_ble_secret, created_at),
    )
    raw_connection.commit()

    det1 = _detection(now, rssi=-61, ble_roll_id=101)
    det2 = attendance_v2.EspReverseBeaconDetection(
        student_id="STU-102",
        roll_no="102",
        ble_roll_id=102,
        ble_nonce=BLE_NONCE,
        ble_proof=_ble_proof(102, BLE_NONCE),
        rssi=-61,
        captured_at=(now + timedelta(seconds=3)).isoformat(timespec="seconds"),
    )
    result = attendance_v2.sync_esp_reverse_beacon_batch(_signed_body([det1, det2]), request)
    assert result["synced_count"] == 2
    audits = raw_connection.execute(
        "SELECT reason, actor_id FROM attendance_v2_record_audit WHERE session_id = ?",
        (SESSION_ID,),
    ).fetchall()
    assert len(audits) == 1
    assert "RELAY_SUSPECT_PAIR" in audits[0]["reason"]
    assert audits[0]["actor_id"] == "SYSTEM_RELAY_GUARD"


def test_ensure_session_nonce_keeps_valid_nonce_above_30s_and_rotates_with_120s_ttl(reverse_beacon):
    raw_connection, request, _created_at, now = reverse_beacon
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        unrotated = attendance_v2._ensure_session_nonce(conn, backend, {
            "id": SESSION_ID,
            "status": "OPEN",
            "expires_at": (now + timedelta(minutes=10)).isoformat(timespec="seconds"),
            "current_nonce": "stable-nonce-value-123456",
            "nonce_expires_at": (now + timedelta(seconds=60)).isoformat(timespec="seconds"),
        })
        assert unrotated["current_nonce"] == "stable-nonce-value-123456"

        rotated = attendance_v2._ensure_session_nonce(conn, backend, {
            "id": SESSION_ID,
            "status": "OPEN",
            "expires_at": (now + timedelta(minutes=10)).isoformat(timespec="seconds"),
            "current_nonce": "expiring-soon-nonce-12345",
            "nonce_expires_at": (now + timedelta(seconds=15)).isoformat(timespec="seconds"),
        })
        assert rotated["current_nonce"] != "expiring-soon-nonce-12345"
        ttl_s = (attendance_v2._parse_time(rotated["nonce_expires_at"]) - now).total_seconds()
        assert 115 <= ttl_s <= 125
    finally:
        conn.close()


def _post_json_asgi(app, path: str, payload: dict) -> tuple[int, dict]:
    raw_body = json.dumps(payload).encode("utf-8")
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": [
            (b"host", b"localhost"),
            (b"content-type", b"application/json"),
            (b"content-length", str(len(raw_body)).encode("ascii")),
        ],
        "client": ("127.0.0.1", 50000),
        "server": ("localhost", 80),
        "state": {},
    }
    sent = False
    status_code = 500
    chunks: list[bytes] = []

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": raw_body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        nonlocal status_code
        if message["type"] == "http.response.start":
            status_code = int(message["status"])
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    asyncio.run(app(scope, receive, send))
    body = json.loads(b"".join(chunks).decode("utf-8")) if chunks else {}
    return status_code, body


def test_android_ble_nonce_endpoint_e2e_creates_missing_replay_table_without_500():
    import numpy as np

    raw_connection = sqlite3.connect(":memory:", check_same_thread=False)
    raw_connection.row_factory = sqlite3.Row
    for ddl in attendance_v2.TABLES.values():
        raw_connection.execute(ddl)
    # Simulate an unmigrated database where attendance_v2_face_replay_hashes does not yet exist.
    raw_connection.execute("DROP TABLE attendance_v2_face_replay_hashes")
    raw_connection.execute("DROP TABLE attendance_v2_ios_ble_tokens")
    raw_connection.execute(
        "CREATE TABLE users (college_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, full_name TEXT NOT NULL DEFAULT '')"
    )
    raw_connection.execute(
        "INSERT INTO users (college_id, user_id, role, full_name) VALUES (?, ?, 'Student', 'Student One')",
        (COLLEGE_ID, STUDENT_ID),
    )

    now = attendance_v2._now()
    created_at = now.isoformat(timespec="seconds")
    fernet = Fernet(Fernet.generate_key())
    session_nonce = "challenge-nonce-e2e-123456"
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_beacons
            (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor, min_rssi,
             is_active, beacon_code, signing_secret_enc, created_at)
        VALUES (?, ?, 'BEACON-1', ?, 'CLASS', ?, '00000000-0000-0000-0000-000000000000', 1, 1, -78, 1, ?, ?, ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, ROOM_CODE, FACULTY_ID, ROOM_CODE, fernet.encrypt(ROOM_SECRET.hex().encode()).decode(), created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_courses
            (college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at)
        VALUES (?, ?, 'COURSE-1', 'CS101', 'Systems', ?, 'BEACON-1', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, FACULTY_ID, created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_course_enrollments
            (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at)
        VALUES (?, ?, 'ENR-1', 'COURSE-1', ?, 'U26CE011', 'Student One', ?)
        """,
        (COLLEGE_ID, COLLEGE_ID, STUDENT_ID, created_at),
    )
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_sessions
            (college_id, tenant_id, id, scope, course_id, beacon_id, beacon_ids_json,
             created_by, status, expires_at, current_nonce, nonce_expires_at,
             ble_nonce, ble_nonce_expires_at, session_nonce, created_at)
        VALUES (?, ?, ?, 'CLASS', 'COURSE-1', 'BEACON-1', '["BEACON-1"]', ?, 'OPEN', ?, ?, ?, ?, ?, 'ses-nonce-e2e-0001', ?)
        """,
        (
            COLLEGE_ID,
            COLLEGE_ID,
            SESSION_ID,
            FACULTY_ID,
            (now + timedelta(minutes=10)).isoformat(timespec="seconds"),
            session_nonce,
            (now + timedelta(seconds=120)).isoformat(timespec="seconds"),
            BLE_NONCE,
            (now + timedelta(minutes=10)).isoformat(timespec="seconds"),
            created_at,
        ),
    )

    private_key = ec.generate_private_key(ec.SECP256R1())
    spki_der = private_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    spki_b64 = base64.b64encode(spki_der).decode("ascii")
    key_id = hashlib.sha256(spki_der).hexdigest()[:32]
    ref_vec = np.ones(128, dtype=np.float32)
    ref_enc = fernet.encrypt(ref_vec.tobytes()).decode("ascii")
    ble_secret_enc = fernet.encrypt(STUDENT_BLE_SECRET).decode("ascii")
    raw_connection.execute(
        """
        INSERT INTO attendance_v2_student_devices
            (college_id, student_id, webauthn_credential_id, public_key_cbor,
             reference_face_embedding_enc, embedding_model, ble_secret_enc, locked_at, approved_by)
        VALUES (?, ?, ?, ?, ?, 'sface_yunet_v1', ?, ?, ?)
        """,
        (COLLEGE_ID, STUDENT_ID, key_id, spki_b64, ref_enc, ble_secret_enc, created_at, FACULTY_ID),
    )
    raw_connection.commit()

    app = FastAPI()

    @app.middleware("http")
    async def attach_test_context(request, call_next):
        request.state.college_id = COLLEGE_ID
        request.state.user = {"user_id": STUDENT_ID, "role": "Student", "roll_number": "U26CE011"}
        request.state.tenant = {"modules": {"class_attendance": True}}
        return await call_next(request)

    app.include_router(attendance_v2.reverse_ble_router)
    app.state.attendance_v2_backend = {
        "ACTIVE_COLLEGE_ID": SimpleNamespace(get=lambda: COLLEGE_ID),
        "get_conn": lambda: _Connection(raw_connection),
        "db_exec": lambda conn, query, params=(): conn.exec(query, params),
        "_embedding_cipher": lambda: fernet,
        "_compute_enrollment_embedding": lambda _img: ref_enc,
        "_verify_embedding": lambda _cand, _ref: True,
    }

    sig = base64.urlsafe_b64encode(
        private_key.sign(session_nonce.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    ).rstrip(b"=").decode("ascii")
    payload = {
        "session_nonce": session_nonce,
        "credential": {
            "id": key_id,
            "key_id": key_id,
            "signature": sig,
            "type": "ecdsa-device-key",
        },
        "live_image_base64": "D" * 160,
    }

    try:
        status, body = _post_json_asgi(
            app,
            f"/api/attendance/sessions/{SESSION_ID}/android-ble-nonce",
            payload,
        )
        assert status == 200
        assert body["success"] is True
        assert body["ble_nonce"] == BLE_NONCE
        assert body["session_nonce"] == BLE_NONCE
        assert isinstance(body["ble_roll_id"], int) and body["ble_roll_id"] > 0
        assert body["roll_id"] == body["ble_roll_id"]

        # Exact same live_image_base64 replay is cleanly rejected with 403, never 500.
        replay_status, _replay_body = _post_json_asgi(
            app,
            f"/api/attendance/sessions/{SESSION_ID}/android-ble-nonce",
            payload,
        )
        assert replay_status == 403
    finally:
        raw_connection.close()


def test_override_attendance_allows_omitted_reason_and_audits_default_faculty_mark(reverse_beacon):
    raw_connection, request, _created_at, _now = reverse_beacon
    marked = attendance_v2.override_attendance(
        SESSION_ID,
        attendance_v2.OverrideInput(student_id=STUDENT_ID, status="PRESENT"),
        request,
    )
    assert marked["success"] is True
    assert marked["status"] == "PRESENT"
    assert marked["method"] == "MANUAL_OVERRIDE"

    record = raw_connection.execute(
        "SELECT override_reason FROM attendance_v2_records WHERE session_id = ? AND student_id = ?",
        (SESSION_ID, STUDENT_ID),
    ).fetchone()
    assert record["override_reason"] == "Faculty manual mark"
    audit = raw_connection.execute(
        "SELECT reason, actor_id, created_at FROM attendance_v2_record_audit WHERE session_id = ? AND student_id = ?",
        (SESSION_ID, STUDENT_ID),
    ).fetchone()
    assert audit["reason"] == "Faculty manual mark"
    assert audit["actor_id"] == FACULTY_ID
    assert audit["created_at"]
