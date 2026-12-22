import hashlib
import hmac
import io
import json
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
_test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-beacon-provisioning-")
os.environ.setdefault("DB_FILE", os.path.join(_test_db_dir.name, "test.db"))
os.environ.setdefault("AUTH_SECRET", "unit-test-secret-with-at-least-32-characters")

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import attendance_v2
import main


@pytest.fixture
def provisioning_db(tmp_path, monkeypatch):
    database = tmp_path / "provisioning.sqlite"

    def connect():
        conn = sqlite3.connect(database)
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS classroom_beacon_settings (
                college_id TEXT PRIMARY KEY, active_secret_enc TEXT NOT NULL,
                previous_secret_enc TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS beacon_hardware_nodes (
                college_id TEXT NOT NULL, mac_address TEXT NOT NULL, room_id TEXT NOT NULL,
                node_mode TEXT NOT NULL, firmware_version TEXT NOT NULL DEFAULT '',
                last_provisioned_at TEXT NOT NULL DEFAULT '', last_reset_at TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                PRIMARY KEY (college_id, mac_address)
            );
            CREATE TABLE IF NOT EXISTS security_audit_logs (
                college_id TEXT NOT NULL, log_id TEXT NOT NULL, event_type TEXT NOT NULL,
                actor_id TEXT NOT NULL, target_id TEXT NOT NULL, client_ip TEXT NOT NULL,
                details TEXT NOT NULL, created_at TEXT NOT NULL
            );
            """
        )
        conn.commit()
        return conn

    monkeypatch.setattr(main, "get_conn", connect)
    monkeypatch.setattr(main, "CLASSROOM_BEACON_HMAC_SECRET", "beacon-test-secret-that-is-at-least-32-chars")
    token = main.ACTIVE_COLLEGE_ID.set("TEST-COLLEGE")
    yield connect
    main.ACTIVE_COLLEGE_ID.reset(token)


def admin_request(role="BeaconManager"):
    return Request({
        "type": "http",
        "method": "GET",
        "path": "/api/admin/beacon-provisioning-bundle",
        "headers": [(b"host", b"portal.example.edu")],
        "query_string": b"",
        "client": ("127.0.0.1", 1234),
        "state": {"user": {"user_id": "ADMIN-1", "role": role, "full_name": "Beacon Admin"}},
    })


def test_bundle_generates_and_encrypts_tenant_secret(provisioning_db):
    bundle = main.get_beacon_provisioning_bundle(admin_request())
    assert len(bundle["hmac_secret"]) >= 32
    assert bundle["previous_hmac_secret"] == ""
    assert bundle["college_id"] == "TEST-COLLEGE"
    assert bundle["inventory"] == []

    conn = provisioning_db()
    try:
        row = conn.execute(
            "SELECT active_secret_enc FROM classroom_beacon_settings WHERE college_id = ?",
            ("TEST-COLLEGE",),
        ).fetchone()
        assert row["active_secret_enc"] != bundle["hmac_secret"]
        assert main._beacon_signing_cipher().decrypt(row["active_secret_enc"].encode()).decode() == bundle["hmac_secret"]
    finally:
        conn.close()


def test_hardware_registration_updates_provision_and_reset_times(provisioning_db):
    request = admin_request()
    registered = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="LHC-101",
            mac_address="AA:BB:CC:DD:EE:FF",
            node_mode="classroom",
            firmware_version="1.1.0",
            event="provisioned",
        ),
        request,
    )
    assert registered["success"] is True
    assert registered["last_provisioned_at"]

    reset = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="LHC-101",
            mac_address="AA:BB:CC:DD:EE:FF",
            node_mode="classroom",
            firmware_version="1.1.0",
            event="reset",
        ),
        request,
    )
    assert reset["last_provisioned_at"] == registered["last_provisioned_at"]
    assert reset["last_reset_at"]

    conn = provisioning_db()
    try:
        assert conn.execute("SELECT COUNT(*) FROM beacon_hardware_nodes").fetchone()[0] == 1
    finally:
        conn.close()


def test_admin_command_signature_binds_operation_arguments_and_rotation_preserves_old_key(provisioning_db):
    request = admin_request()
    main.get_beacon_provisioning_bundle(request)
    before = main.get_beacon_provisioning_bundle(request)
    signed = main.sign_beacon_admin_command(
        main.BeaconAdminCommandReq(op="SET_ROOM_ID", room_id="LHC-202"),
        request,
    )["signed_payload"]
    expected_signature = hmac.new(
        before["hmac_secret"].encode(),
        f"ADMIN:SET_ROOM_ID:{signed['nonce']}".encode(),
        hashlib.sha256,
    ).hexdigest()
    assert signed["signature"] == expected_signature
    assert signed["nonce"].endswith(
        hashlib.sha256(b"SET_ROOM_ID:LHC-202").hexdigest()[:16]
    )
    assert not signed["nonce"].endswith(
        hashlib.sha256(b"SET_ROOM_ID:LHC-203").hexdigest()[:16]
    )
    assert signed["expires_at"] > int(datetime.now(timezone.utc).timestamp())

    rotated = main.sign_beacon_admin_command(
        main.BeaconAdminCommandReq(op="ROTATE_SECRET"),
        request,
    )["signed_payload"]
    after = main.get_beacon_provisioning_bundle(request)
    assert after["hmac_secret"] == rotated["new_secret"]
    assert after["previous_hmac_secret"] == before["hmac_secret"]
    assert hmac.new(
        before["hmac_secret"].encode(),
        f"ADMIN:ROTATE_SECRET:{rotated['nonce']}".encode(),
        hashlib.sha256,
    ).hexdigest() in rotated["signature"].split(",")


def test_provisioning_bundle_rejects_non_admin_roles(provisioning_db):
    with pytest.raises(HTTPException) as error:
        main.get_beacon_provisioning_bundle(admin_request("Student"))
    assert error.value.status_code == 403


def test_firmware_metadata_loads_latest_manifest_from_r2(provisioning_db, monkeypatch):
    manifest = {
        "version": "1.2.0",
        "files": {
            "firmware.bin": {
                "size_bytes": 4,
                "sha256": hashlib.sha256(b"test").hexdigest(),
            }
        },
    }

    class FakeR2Client:
        def get_object(self, **kwargs):
            assert kwargs == {
                "Bucket": "test-bucket",
                "Key": "firmware/classroom/manifest.json",
            }
            return {"Body": io.BytesIO(json.dumps(manifest).encode())}

    from pathlib import Path
    orig_is_file = Path.is_file
    monkeypatch.setattr(
        Path,
        "is_file",
        lambda self: False if self.name == "manifest.json" else orig_is_file(self),
    )
    monkeypatch.setattr(main.r2_storage, "is_r2_configured", lambda: True)
    monkeypatch.setattr(main.r2_storage, "r2_config", lambda: {"bucket_name": "test-bucket"})
    monkeypatch.setattr(main.r2_storage, "get_r2_client", lambda: FakeR2Client())
    monkeypatch.setattr(
        main.r2_storage,
        "resolve_object_url",
        lambda object_key: f"https://firmware.example/{object_key}",
    )

    metadata = main._classroom_firmware_metadata(admin_request())
    assert metadata["available"] is True
    assert metadata["version"] == "1.2.0"
    assert metadata["files"]["firmware.bin"]["sha256"] == hashlib.sha256(b"test").hexdigest()


def test_register_classroom_hardware_auto_upserts_attendance_v2_beacon(provisioning_db):
    conn = main.get_conn()
    try:
        conn.executescript(attendance_v2.TABLES["attendance_v2_beacons"])
        conn.commit()
    finally:
        conn.close()

    request = admin_request("Dean")
    request.scope["app"] = main.app
    request.state.user = {"user_id": "DEAN1", "role": "Dean"}
    request.state.college_id = "TEST"
    request.state.tenant = {"modules": {"class_attendance": True}}

    result = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="Room-1",
            mac_address="AA:BB:CC:DD:EE:01",
            node_mode="classroom",
            firmware_version="1.2.0",
            event="provisioned",
        ),
        request,
    )
    assert result["success"] is True
    assert result["classroom_beacon_id"] == "BCN-HW-AABBCCDDEE01"

    original_app_state = getattr(request.app.state, "attendance_v2_backend", None)
    request.app.state.attendance_v2_backend = {
        "ACTIVE_COLLEGE_ID": main.ACTIVE_COLLEGE_ID,
        "get_conn": main.get_conn,
        "db_exec": main.db_exec,
    }
    try:
        beacons = attendance_v2.list_beacons(request, scope="CLASS")
    finally:
        request.app.state.attendance_v2_backend = original_app_state

    assert len(beacons) == 1
    assert beacons[0]["id"] == "BCN-HW-AABBCCDDEE01"
    assert beacons[0]["name"] == "Room-1"
    assert beacons[0]["scope"] == "CLASS"
    assert beacons[0]["is_active"] == 1
    assert beacons[0]["is_provisioned"] is True

    # Re-registering the same room does not duplicate rows
    second = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="Room-1",
            mac_address="AA:BB:CC:DD:EE:01",
            node_mode="classroom",
            firmware_version="1.2.1",
            event="provisioned",
        ),
        request,
    )
    assert second["classroom_beacon_id"] == "BCN-HW-AABBCCDDEE01"
    assert second["is_active"] is True
    assert second["beacon_code"] == result["beacon_code"]
    assert len(second["beacon_code"]) >= 6
    assert second["signing_secret"] == result["signing_secret"]
    assert len(second["tenant_hmac_key"]) >= 32
    assert isinstance(second["epoch_sec"], int) and second["epoch_sec"] > 1_700_000_000

    # Re-provisioning reactivates a previously deactivated beacon automatically
    conn = main.get_conn()
    try:
        conn.execute(
            "UPDATE attendance_v2_beacons SET is_active = 0 WHERE id = ?",
            ("BCN-HW-AABBCCDDEE01",),
        )
        conn.commit()
    finally:
        conn.close()
    reactivated = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="Room-1",
            mac_address="AA:BB:CC:DD:EE:01",
            node_mode="classroom",
            firmware_version="1.2.2",
            event="provisioned",
        ),
        request,
    )
    assert reactivated["is_active"] is True
    request.app.state.attendance_v2_backend = {
        "ACTIVE_COLLEGE_ID": main.ACTIVE_COLLEGE_ID,
        "get_conn": main.get_conn,
        "db_exec": main.db_exec,
    }
    try:
        refreshed = attendance_v2.list_beacons(request, scope="CLASS")
    finally:
        request.app.state.attendance_v2_backend = original_app_state
    assert refreshed[0]["is_active"] == 1


def test_start_session_is_idempotent_within_ten_minutes(provisioning_db):
    conn = main.get_conn()
    try:
        for ddl in attendance_v2.TABLES.values():
            conn.executescript(ddl)
        for idx in attendance_v2.INDEXES:
            conn.executescript(idx)
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                user_id TEXT NOT NULL,
                college_id TEXT NOT NULL,
                full_name TEXT NOT NULL DEFAULT '',
                role TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL DEFAULT '',
                department TEXT NOT NULL DEFAULT '',
                year TEXT NOT NULL DEFAULT '',
                division TEXT NOT NULL DEFAULT '',
                hostel_block TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'ACTIVE',
                PRIMARY KEY (college_id, user_id)
            );
            """
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO users
            (user_id, college_id, full_name, role, email, password_hash, department, year, division)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("FAC1", "TEST-COLLEGE", "Prof. Sharma", "Faculty", "fac1@test.edu", "hash", "CSE", "TY", "A"),
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO users
            (user_id, college_id, full_name, role, email, password_hash, department, year, division)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("STU1", "TEST-COLLEGE", "Aarav Student", "Student", "stu1@test.edu", "hash", "CSE", "TY", "A"),
        )
        conn.commit()
    finally:
        conn.close()

    request = admin_request("Dean")
    request.scope["app"] = main.app
    request.state.user = {"user_id": "DEAN1", "role": "Dean"}
    request.state.college_id = "TEST"
    request.state.tenant = {"modules": {"class_attendance": True}}

    hw = main.register_beacon_hardware(
        main.BeaconHardwareRegistrationReq(
            room_id="Room-101",
            mac_address="AA:BB:CC:DD:EE:02",
            node_mode="classroom",
            firmware_version="1.2.0",
            event="provisioned",
        ),
        request,
    )

    faculty_req = admin_request("Faculty")
    faculty_req.scope["app"] = main.app
    faculty_req.state.user = {"user_id": "FAC1", "role": "Faculty", "name": "Prof. Sharma", "department": "CSE"}
    faculty_req.state.college_id = "TEST"
    faculty_req.state.tenant = {"modules": {"class_attendance": True}}

    original_app_state = getattr(faculty_req.app.state, "attendance_v2_backend", None)
    faculty_req.app.state.attendance_v2_backend = {
        "ACTIVE_COLLEGE_ID": main.ACTIVE_COLLEGE_ID,
        "get_conn": main.get_conn,
        "db_exec": main.db_exec,
        "_beacon_signing_cipher": main._beacon_signing_cipher,
    }
    try:
        course = attendance_v2.create_course(
            attendance_v2.CourseInput(
                code="CS301",
                title="Operating Systems",
                default_beacon_id=hw["classroom_beacon_id"],
            ),
            faculty_req,
        )
        first = attendance_v2.start_session(
            attendance_v2.SessionInput(
                scope="CLASS",
                beacon_id=hw["classroom_beacon_id"],
                course_id=course["id"],
                department="CSE",
                year="TY",
                division="A",
            ),
            faculty_req,
        )
        second = attendance_v2.start_session(
            attendance_v2.SessionInput(
                scope="CLASS",
                beacon_id=hw["classroom_beacon_id"],
                course_id=course["id"],
                department="CSE",
                year="TY",
                division="A",
            ),
            faculty_req,
        )
    finally:
        faculty_req.app.state.attendance_v2_backend = original_app_state

    assert first["id"] == second["id"]
    conn = main.get_conn()
    try:
        rows = conn.execute(
            "SELECT id FROM attendance_v2_sessions WHERE college_id = ? AND course_id = ? AND status = 'OPEN'",
            ("TEST-COLLEGE", course["id"]),
        ).fetchall()
    finally:
        conn.close()
    assert len(rows) == 1


