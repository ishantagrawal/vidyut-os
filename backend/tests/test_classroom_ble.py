import hashlib
import hmac
import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi import HTTPException
from starlette.requests import Request

os.environ.setdefault("DATABASE_URL", "")
_test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-classroom-ble-")
os.environ.setdefault("DB_FILE", os.path.join(_test_db_dir.name, "test.db"))
os.environ.setdefault("AUTH_SECRET", "unit-test-secret-with-at-least-32-characters")

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import main


SECRET = "classroom-test-secret-with-at-least-32-characters"
SESSION_ID = "0123456789abcdef"


@pytest.fixture
def classroom_db(tmp_path, monkeypatch):
    database = tmp_path / "classroom.sqlite"

    def connect():
        conn = sqlite3.connect(database)
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS classroom_sessions (
                id TEXT PRIMARY KEY, college_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE,
                room_id TEXT NOT NULL, course_code TEXT NOT NULL, section TEXT NOT NULL,
                faculty_id TEXT NOT NULL, faculty_name TEXT NOT NULL, started_at TEXT NOT NULL,
                ended_at TEXT, status TEXT NOT NULL, total_packets INTEGER NOT NULL,
                verified_count INTEGER NOT NULL, flagged_count INTEGER NOT NULL, synced_at TEXT
            );
            CREATE TABLE IF NOT EXISTS classroom_attendance (
                id TEXT PRIMARY KEY, college_id TEXT NOT NULL, session_id TEXT NOT NULL,
                roll_no TEXT NOT NULL, device_key_hash TEXT NOT NULL, rssi INTEGER NOT NULL,
                beacon_sig TEXT NOT NULL, verified INTEGER NOT NULL, flag_reason TEXT NOT NULL,
                recorded_at TEXT NOT NULL, UNIQUE(session_id, roll_no)
            );
            CREATE TABLE IF NOT EXISTS attendance_v2_courses (
                college_id TEXT NOT NULL, id TEXT NOT NULL, code TEXT NOT NULL,
                title TEXT NOT NULL, faculty_id TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS classroom_beacon_settings (
                college_id TEXT PRIMARY KEY, active_secret_enc TEXT NOT NULL,
                previous_secret_enc TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "INSERT OR REPLACE INTO classroom_beacon_settings "
            "(college_id, active_secret_enc, previous_secret_enc, updated_at) VALUES (?, ?, '', '')",
            ("TEST", main._beacon_signing_cipher().encrypt(SECRET.encode("utf-8")).decode("ascii")),
        )
        conn.commit()
        return conn

    monkeypatch.setattr(main, "get_conn", connect)
    monkeypatch.setattr(main, "CLASSROOM_BEACON_HMAC_SECRET", SECRET)
    monkeypatch.setattr(main, "send_push_notification", lambda *args, **kwargs: True)
    token = main.ACTIVE_COLLEGE_ID.set("TEST")
    yield
    main.ACTIVE_COLLEGE_ID.reset(token)


def request_for(role="Faculty", user_id="FAC-1"):
    request = Request({
        "type": "http",
        "method": "POST",
        "path": "/api/classroom-attendance/sync-batch",
        "headers": [],
        "query_string": b"",
        "state": {"user": {"role": role, "user_id": user_id, "full_name": "Faculty Member"}},
    })
    return request


def signed_record(roll_no, device_hash, session_id=SESSION_ID, signature_override=None):
    roll = roll_no.encode("ascii")
    payload = (
        roll.ljust(16, b"\0")
        + bytes.fromhex(device_hash)
        + bytes.fromhex(session_id)
        + bytes.fromhex("aabbccdd")
        + (17).to_bytes(2, "little")
        + (-55).to_bytes(1, "big", signed=True)
        + b"\0"
    )
    signature = hmac.new(SECRET.encode(), payload, hashlib.sha256).digest()[:16]
    return {
        "roll_no": roll_no,
        "device_key_hash": device_hash,
        "session_id": session_id,
        "rolling_nonce": "aabbccdd",
        "offset_sec": 17,
        "rssi": -55,
        "flags": 0,
        "record_payload": payload.hex(),
        "beacon_sig": (signature_override or signature).hex(),
    }


def batch(records, session_id=SESSION_ID, room_id="LHC-101", course_code="CS101", section="A", started_at=None):
    now = started_at or datetime.now(timezone.utc).isoformat()
    return {
        "session_id": session_id,
        "room_id": room_id,
        "course_code": course_code,
        "section": section,
        "started_at": now,
        "ended_at": now,
        "records": records,
    }


def test_faculty_ticket_is_offline_verifiable(classroom_db):
    response = main.get_classroom_beacon_ticket(request_for())
    expected = hmac.new(
        SECRET.encode(),
        f"{response['faculty_id']}:{response['expires_at']}".encode(),
        hashlib.sha256,
    ).hexdigest()
    assert response["faculty_hmac_ticket"] == expected
    assert response["expires_at"] > response["issued_at"]
    assert response["assigned_courses"] == []


def test_sync_accepts_signed_record_and_resync_is_idempotent(classroom_db):
    payload = batch([signed_record("U123456", "11" * 16)])
    first = main.sync_classroom_attendance_batch(payload, request_for())
    second = main.sync_classroom_attendance_batch(payload, request_for())
    assert first["verified_count"] == 1
    assert first["flagged_count"] == 0
    assert second["idempotent"] is True
    assert second["verified_count"] == 1


def test_sync_rejects_tampered_signature(classroom_db):
    tampered = signed_record("U123456", "11" * 16, signature_override=b"\0" * 16)
    with pytest.raises(HTTPException) as error:
        main.sync_classroom_attendance_batch(batch([tampered]), request_for())
    assert error.value.status_code == 400


def test_sync_flags_device_shared_by_multiple_roll_numbers(classroom_db):
    records = [
        signed_record("U123456", "22" * 16),
        signed_record("U654321", "22" * 16),
    ]
    response = main.sync_classroom_attendance_batch(batch(records), request_for())
    assert response["verified_count"] == 1
    assert response["flagged_count"] == 1
    conn = main.get_conn()
    try:
        row = conn.execute(
            "SELECT verified, flag_reason FROM classroom_attendance WHERE roll_no = ?",
            ("U654321",),
        ).fetchone()
        assert row["verified"] == 0
        assert row["flag_reason"] == "duplicate_device"
    finally:
        conn.close()


def test_faculty_and_student_reports_return_synced_records(classroom_db):
    main.sync_classroom_attendance_batch(
        batch([signed_record("U123456", "33" * 16)]),
        request_for(),
    )
    faculty = main.get_faculty_classroom_sessions(request_for())
    student_request = request_for(role="Student", user_id="U123456")
    student = main.get_student_classroom_attendance(student_request)
    assert faculty["sessions"][0]["session_id"] == SESSION_ID
    assert student["summary"]["verified_count"] == 1
    assert student["records"][0]["course_code"] == "CS101"


def test_sync_deduplicates_overlap_students_across_sibling_beacons(classroom_db):
    session_a = "aaaa111122223333"
    session_b = "bbbb444455556666"
    session_other_course = "cccc777788889999"
    started = "2026-12-06T09:00:00+00:00"

    res_a = main.sync_classroom_attendance_batch(
        batch(
            [
                signed_record("U123456", "11" * 16, session_id=session_a),
                signed_record("U222222", "22" * 16, session_id=session_a),
            ],
            session_id=session_a,
            room_id="LHC-101-A",
            course_code="CS101",
            section="A",
            started_at=started,
        ),
        request_for(user_id="FAC-1"),
    )
    assert res_a["verified_count"] == 2
    assert res_a["deduplicated_count"] == 0

    res_b = main.sync_classroom_attendance_batch(
        batch(
            [
                signed_record("U123456", "11" * 16, session_id=session_b),
                signed_record("U333333", "33" * 16, session_id=session_b),
            ],
            session_id=session_b,
            room_id="LHC-101-B",
            course_code="cs101",
            section="a",
            started_at=started,
        ),
        request_for(user_id="FAC-1"),
    )
    assert res_b["verified_count"] == 1
    assert res_b["flagged_count"] == 0
    assert res_b["deduplicated_count"] == 1

    conn = main.get_conn()
    try:
        dup_row = conn.execute(
            "SELECT verified, flag_reason FROM classroom_attendance WHERE session_id = ? AND roll_no = ?",
            (session_b, "U123456"),
        ).fetchone()
        assert dup_row["verified"] == 0
        assert dup_row["flag_reason"] == "duplicate_sibling_beacon"
    finally:
        conn.close()

    student_report = main.get_student_classroom_attendance(request_for(role="Student", user_id="U123456"))
    assert student_report["summary"]["verified_count"] == 1
    assert len(student_report["records"]) == 1

    # Different course on the same day is NOT treated as sibling overlap
    res_other = main.sync_classroom_attendance_batch(
        batch(
            [signed_record("U123456", "11" * 16, session_id=session_other_course)],
            session_id=session_other_course,
            room_id="LHC-101-B",
            course_code="CS102",
            section="A",
            started_at=started,
        ),
        request_for(user_id="FAC-1"),
    )
    assert res_other["verified_count"] == 1
    assert res_other["deduplicated_count"] == 0


def test_rbac_restrictions_for_classroom_and_beacon_routes(classroom_db):
    for role in ("Student", "Warden", "Gate Security"):
        with pytest.raises(HTTPException) as ticket_err:
            main.get_classroom_beacon_ticket(request_for(role=role, user_id="USR-1"))
        assert ticket_err.value.status_code == 403

        with pytest.raises(HTTPException) as sync_err:
            main.sync_classroom_attendance_batch(batch([]), request_for(role=role, user_id="USR-1"))
        assert sync_err.value.status_code == 403

        with pytest.raises(HTTPException) as admin_err:
            main.sign_beacon_admin_command(
                main.BeaconAdminCommandReq(op="RESET_SESSION"),
                request_for(role=role, user_id="USR-1"),
            )
        assert admin_err.value.status_code == 403

    with pytest.raises(HTTPException) as faculty_admin_err:
        main.sign_beacon_admin_command(
            main.BeaconAdminCommandReq(op="RESET_SESSION"),
            request_for(role="Faculty", user_id="FAC-1"),
        )
    assert faculty_admin_err.value.status_code == 403


def test_unset_firebase_and_r2_fallbacks_are_safe_noops(monkeypatch):
    monkeypatch.delenv("FIREBASE_SERVICE_ACCOUNT_JSON", raising=False)
    for var in (
        "R2_ENDPOINT_URL",
        "R2_ACCOUNT_ID",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "R2_BUCKET_NAME",
    ):
        monkeypatch.delenv(var, raising=False)

    assert main.send_push_notification("U123456", "Title", "Body") is False
    apk_resp = main.get_latest_apk_endpoint()
    assert apk_resp["configured"] is False
    assert apk_resp["download_url"] is None
    presign_resp = main.presign_r2_upload(
        main.PresignUploadReq(scope="student_photo", filename="avatar.jpg"),
        request_for(role="Student", user_id="U123456"),
    )
    assert presign_resp["configured"] is False
    assert presign_resp["upload_url"] is None


def test_health_endpoint_returns_ok_and_timestamp():
    health = main.health_check()
    assert health["ok"] is True
    assert isinstance(health["ts"], int)
    assert health["ts"] > 1_700_000_000

