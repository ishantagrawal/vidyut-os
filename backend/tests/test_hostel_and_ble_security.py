import asyncio
import base64
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import attendance_v2  # noqa: E402
import main  # noqa: E402


class _AsgiResponse:
    def __init__(self, status_code: int, body: bytes, headers: list[tuple[bytes, bytes]]):
        self.status_code = status_code
        self.content = body
        self.headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in headers}

    def json(self) -> Any:
        return json.loads(self.content.decode("utf-8")) if self.content else None


class _AsgiClient:
    """Minimal dependency-free ASGI client exercising real FastAPI routes and middleware."""

    def __init__(self, app):
        self.app = app

    def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: Any = None,
    ) -> _AsgiResponse:
        path, _, query = url.partition("?")
        raw_body = json.dumps(json_body).encode("utf-8") if json_body is not None else b""
        req_headers = {
            "host": "localhost",
            **(headers or {}),
        }
        if json_body is not None:
            req_headers.setdefault("content-type", "application/json")
            req_headers["content-length"] = str(len(raw_body))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": query.encode("ascii"),
            "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in req_headers.items()],
            "client": ("127.0.0.1", 50000),
            "server": ("localhost", 80),
            "state": {},
        }

        sent_body = False
        status_code = 500
        resp_headers: list[tuple[bytes, bytes]] = []
        chunks: list[bytes] = []

        async def receive():
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": raw_body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal status_code, resp_headers
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
                resp_headers = list(message.get("headers") or [])
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))

        asyncio.run(self.app(scope, receive, send))
        return _AsgiResponse(status_code, b"".join(chunks), resp_headers)

    def get(self, url: str, *, headers: dict[str, str] | None = None) -> _AsgiResponse:
        return self.request("GET", url, headers=headers)

    def post(
        self,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        json: Any = None,
    ) -> _AsgiResponse:
        return self.request("POST", url, headers=headers, json_body=json)


TEST_PW_HASH = main.hash_password("SecTestPass@2026!")


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _spki_b64url(private_key: ec.EllipticCurvePrivateKey) -> str:
    der = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return _b64url(der)


def _sign_ecdsa(private_key: ec.EllipticCurvePrivateKey, message: str) -> str:
    sig = private_key.sign(message.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    return _b64url(sig)


def _upsert_user(
    conn,
    *,
    user_id: str,
    role: str,
    full_name: str,
    hostel_block: str = "Gajjar Bhawan",
    wing: str = "A Wing",
    room: str = "101",
    department: str = "CSE",
    year: str = "3rd Year",
    division: str = "A",
    institute_id: str = "",
    ble_roll_id: int = 0,
    college_id: str = "SVNIT",
):
    pw_hash = TEST_PW_HASH
    main.db_exec(
        conn,
        """
        INSERT INTO users (
            user_id, password, full_name, role, authority_title, institute_id,
            hostel_block, year, division, room, phone, email, department, dob,
            wing, guardian_phone, guardian_whatsapp_consent, college_id,
            biometric_status, ble_roll_id
        ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, '9876543210', '', ?, '2004-01-01', ?, '9876543200', 1, ?, 'Pending', ?)
        ON CONFLICT(user_id) DO UPDATE SET
            role = excluded.role,
            full_name = excluded.full_name,
            hostel_block = excluded.hostel_block,
            wing = excluded.wing,
            room = excluded.room,
            department = excluded.department,
            year = excluded.year,
            division = excluded.division,
            institute_id = excluded.institute_id,
            college_id = excluded.college_id,
            ble_roll_id = excluded.ble_roll_id
        """,
        (
            user_id,
            pw_hash,
            full_name,
            role,
            institute_id or user_id,
            hostel_block,
            year,
            division,
            room,
            department,
            wing,
            college_id,
            ble_roll_id,
        ),
    )


def _auth_headers(user_id: str, college_id: str = "SVNIT") -> dict[str, str]:
    token = main.create_session_token(
        user_id,
        college_id=college_id,
        password_hash=TEST_PW_HASH,
    )
    return {
        "Authorization": f"Bearer {token}",
        "X-College-Id": college_id,
    }


@pytest.fixture()
def security_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "hostel_ble_security.db"
    monkeypatch.setattr(main, "USE_POSTGRES", False)
    monkeypatch.setattr(main, "DB_FILE", str(db_file))
    main._RATE_LIMIT_STATE.clear()
    with main._USER_AUTH_CACHE_LOCK:
        main._USER_AUTH_CACHE.clear()
    with main._TENANT_CACHE_LOCK:
        main._TENANT_CACHE.clear()
    main.init_db()
    college_token = main.ACTIVE_COLLEGE_ID.set("SVNIT")

    conn = main.get_conn()
    try:
        modules_json = json.dumps({
            "grievances": True,
            "mess_pulse": False,
            "event_radar": True,
            "gate_outpass": True,
            "attendance": True,
            "class_attendance": True,
            "hostel_attendance": True,
            "parent_alerts": True,
        })
        main.db_exec(
            conn,
            "UPDATE tenants SET modules_json = ?, enabled = 1 WHERE college_id = 'SVNIT'",
            (modules_json,),
        )
        conn.commit()
        _upsert_user(
            conn,
            user_id="U23CS001",
            role="Student",
            full_name="Aarav Mehta",
            hostel_block="Gajjar Bhawan",
            wing="A Wing",
            room="A-101",
            ble_roll_id=1001,
        )
        _upsert_user(
            conn,
            user_id="U23CS002",
            role="Student",
            full_name="Neha Joshi",
            hostel_block="Gajjar Bhawan",
            wing="B Wing",
            room="B-202",
            ble_roll_id=1002,
        )
        _upsert_user(
            conn,
            user_id="WARDEN_GB",
            role="Warden",
            full_name="Dr. Ramesh Desai",
            hostel_block="Gajjar Bhawan",
            wing="",
            room="",
        )
        _upsert_user(
            conn,
            user_id="WARDEN_OTHER",
            role="Warden",
            full_name="Dr. Sonal Kulkarni",
            hostel_block="Bhabha Bhawan",
            wing="",
            room="",
        )
        _upsert_user(
            conn,
            user_id="GUARD_GATE1",
            role="Gate Security",
            full_name="Raghavendra Singh",
            hostel_block="",
            wing="",
            room="",
        )
        _upsert_user(
            conn,
            user_id="FAC_CSE01",
            role="Faculty",
            full_name="Prof. Vikram Shah",
            hostel_block="",
            wing="",
            room="",
            department="CSE",
        )
        _upsert_user(
            conn,
            user_id="ONBOARD_01",
            role="StudentOnboarding",
            full_name="Onboarding Admin",
            hostel_block="",
            wing="",
            room="",
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO hostels (college_id, hostel_id, name, wings_json, enabled)
            VALUES ('SVNIT', 'gajjar', 'Gajjar Bhawan', '["A Wing", "B Wing", "C Wing"]', 1)
            """,
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO hostels (college_id, hostel_id, name, wings_json, enabled)
            VALUES ('SVNIT', 'bhabha', 'Bhabha Bhawan', '["A Wing", "B Wing"]', 1)
            """,
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO attendance_v2_beacons (
                college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor,
                min_rssi, beacon_code, signing_secret_enc, room_secret_enc, hostel_block,
                wing_name, is_active, created_at
            ) VALUES (
                'SVNIT', 'SVNIT', 'BCN_CLASS_101', 'C-101 Smart Hall', 'CLASS', 'FAC_CSE01',
                '11111111-1111-1111-1111-111111111101', 1, 101, -76, 'SVNIT-C101',
                '', '', '', '', 1, ?
            )
            """,
            (datetime.now(timezone.utc).isoformat(),),
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO attendance_v2_courses (
                college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at
            ) VALUES ('SVNIT', 'SVNIT', 'CRS_CS301', 'CS301', 'Distributed Systems', 'FAC_CSE01', 'BCN_CLASS_101', ?)
            """,
            (datetime.now(timezone.utc).isoformat(),),
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO attendance_v2_course_enrollments (
                college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at
            ) VALUES ('SVNIT', 'SVNIT', 'ENR_1', 'CRS_CS301', 'U23CS001', 'U23CS001', 'Aarav Mehta', ?)
            """,
            (datetime.now(timezone.utc).isoformat(),),
        )
        main.db_exec(
            conn,
            """
            INSERT OR IGNORE INTO attendance_v2_course_enrollments (
                college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at
            ) VALUES ('SVNIT', 'SVNIT', 'ENR_2', 'CRS_CS301', 'U23CS002', 'U23CS002', 'Neha Joshi', ?)
            """,
            (datetime.now(timezone.utc).isoformat(),),
        )
        conn.commit()
    finally:
        conn.close()

    with main._TENANT_CACHE_LOCK:
        main._TENANT_CACHE.clear()
    yield _AsgiClient(main.app)

    main.ACTIVE_COLLEGE_ID.reset(college_token)


def test_cross_student_idor_and_role_guards(security_env: _AsgiClient):
    client = security_env
    s1 = _auth_headers("U23CS001")
    s2 = _auth_headers("U23CS002")

    now = datetime.now(timezone.utc)
    create_outpass = client.post(
        "/api/outpasses",
        headers=s1,
        json={
            "pass_type": "outstation",
            "destination": "VR Surat",
            "purpose": "Stationery",
            "departure_at": (now + timedelta(minutes=5)).isoformat(),
            "return_at": (now + timedelta(hours=3)).isoformat(),
        },
    )
    assert create_outpass.status_code == 200
    pass_id = create_outpass.json()["outpass"]["pass_id"]

    # Student 2 cannot query Student 1's outpasses or QR
    assert client.get("/api/outpasses?student_id=U23CS001", headers=s2).status_code == 403
    assert client.get(f"/api/outpasses/{pass_id}/qr", headers=s2).status_code == 403

    # Student cannot call Warden / Gate Security / Faculty / Onboarding routes
    assert (
        client.post(
            "/api/outpasses/review",
            headers=s2,
            json={"pass_id": pass_id, "decision": "approve"},
        ).status_code
        == 403
    )
    assert client.post(f"/api/hostel/passes/{pass_id}/scan", headers=s2, json={}).status_code == 403

    # Student 2 cannot file or filter complaints as Student 1
    assert (
        client.post(
            "/api/complaints",
            headers=s2,
            json={
                "student_id": "U23CS001",
                "category": "Plumbing",
                "summary": "Spoofed",
                "description": "Trying IDOR",
            },
        ).status_code
        == 403
    )
    assert client.get("/api/complaints?student_id=U23CS001", headers=s2).status_code == 403

    c1 = client.post(
        "/api/complaints",
        headers=s1,
        json={
            "category": "Electrical",
            "summary": "Ceiling fan sparking",
            "description": "Room A-101 ceiling fan issue",
        },
    )
    assert c1.status_code == 200
    ticket_id = c1.json()["ticket"]["ticket_id"]

    # Student 2 cannot verify or change status of Student 1's complaint
    assert (
        client.post(
            "/api/complaints/student-verify",
            headers=s2,
            json={"ticket_id": ticket_id, "satisfied": True},
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/hostel/complaints/{ticket_id}/status",
            headers=s1,
            json={"status": "IN_PROGRESS"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/complaints/update",
            headers=s1,
            json={"ticket_id": ticket_id, "status": "RESOLVED"},
        ).status_code
        == 403
    )

    # Student cannot start/complete faculty sessions or reset device locks
    assert (
        client.post(
            "/api/attendance-v2/sessions",
            headers=s1,
            json={"scope": "CLASS", "beacon_id": "BCN_CLASS_101", "course_id": "CRS_CS301"},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/attendance/sessions/fake_sess_1/complete",
            headers=s1,
            json={"detections": []},
        ).status_code
        == 403
    )
    assert client.post("/api/attendance-v2/device/reset/U23CS002", headers=s1).status_code == 403


def test_hostel_qr_outpass_signed_payload_and_single_scan_transitions(security_env: _AsgiClient):
    client = security_env
    s1 = _auth_headers("U23CS001")
    warden_gb = _auth_headers("WARDEN_GB")
    warden_bb = _auth_headers("WARDEN_OTHER")
    guard = _auth_headers("GUARD_GATE1")

    now = datetime.now(timezone.utc)
    created = client.post(
        "/api/outpasses",
        headers=s1,
        json={
            "pass_type": "outstation",
            "destination": "Vadodara",
            "purpose": "Family visit",
            "departure_at": (now + timedelta(minutes=2)).isoformat(),
            "return_at": (now + timedelta(hours=6)).isoformat(),
        },
    )
    assert created.status_code == 200
    pass_id = created.json()["outpass"]["pass_id"]

    # Unapproved pass cannot be scanned at gate
    assert client.post(f"/api/hostel/passes/{pass_id}/scan", headers=guard, json={}).status_code == 409

    # Cross-hostel warden cannot approve Gajjar Bhawan pass
    assert (
        client.post(
            "/api/outpasses/review",
            headers=warden_bb,
            json={"pass_id": pass_id, "decision": "approve"},
        ).status_code
        == 403
    )

    # Owning warden approves pass
    approved = client.post(
        "/api/outpasses/review",
        headers=warden_gb,
        json={"pass_id": pass_id, "decision": "approve"},
    )
    assert approved.status_code == 200

    # Advance departure window so pass is active right now
    conn = main.get_conn()
    try:
        main.db_exec(
            conn,
            "UPDATE leave_passes SET departure_at = ? WHERE college_id = 'SVNIT' AND pass_id = ?",
            ((now - timedelta(minutes=10)).isoformat(), pass_id),
        )
        conn.commit()
    finally:
        conn.close()

    # Student fetches time-bound signed QR payload
    qr_res = client.get(f"/api/outpasses/{pass_id}/qr", headers=s1)
    assert qr_res.status_code == 200
    qr_data = qr_res.json()
    qr_payload = qr_data["qr_payload"]
    assert qr_payload["pass_id"] == pass_id
    assert qr_payload["roll_no"] == "U23CS001"
    assert qr_payload["valid_until"]
    assert qr_payload["sig"]

    # Tampered signature rejected
    tampered = dict(qr_payload, sig="0" * len(qr_payload["sig"]))
    assert (
        client.post(
            f"/api/hostel/passes/{pass_id}/scan",
            headers=guard,
            json={"qr_payload": tampered},
        ).status_code
        == 403
    )

    # Cross-hostel warden cannot scan Gajjar Bhawan pass
    assert (
        client.post(
            f"/api/hostel/passes/{pass_id}/scan",
            headers=warden_bb,
            json={"qr_payload": qr_payload},
        ).status_code
        == 403
    )

    # First scan: records EXIT (`exit_scanned_at`)
    scan_exit = client.post(
        f"/api/hostel/passes/{pass_id}/scan",
        headers=guard,
        json={"qr_payload": qr_payload},
    )
    assert scan_exit.status_code == 200
    exit_body = scan_exit.json()
    assert exit_body["scan_stage"] == "EXIT"
    assert exit_body["exit_scanned_at"]
    assert exit_body["return_scanned_at"] == ""

    # Second scan: records RETURN (`return_scanned_at`) and closes pass
    scan_return = client.post(
        f"/api/hostel/passes/{pass_id}/scan",
        headers=guard,
        json={"qr_payload": qr_payload},
    )
    assert scan_return.status_code == 200
    ret_body = scan_return.json()
    assert ret_body["scan_stage"] == "RETURN"
    assert ret_body["exit_scanned_at"] == exit_body["exit_scanned_at"]
    assert ret_body["return_scanned_at"]
    assert ret_body["status"] == "Closed"

    # Third scan on closed pass rejected (409)
    assert (
        client.post(
            f"/api/hostel/passes/{pass_id}/scan",
            headers=guard,
            json={"qr_payload": qr_payload},
        ).status_code
        == 409
    )

    # Expired pass cannot be scanned (simulate expiry after approval)
    expired_create = client.post(
        "/api/outpasses",
        headers=s1,
        json={
            "pass_type": "outstation",
            "destination": "Citylight",
            "purpose": "Bank",
            "departure_at": (now + timedelta(minutes=5)).isoformat(),
            "return_at": (now + timedelta(hours=2)).isoformat(),
        },
    )
    assert expired_create.status_code == 200
    exp_id = expired_create.json()["outpass"]["pass_id"]
    assert (
        client.post(
            "/api/outpasses/review",
            headers=warden_gb,
            json={"pass_id": exp_id, "decision": "approve"},
        ).status_code
        == 200
    )
    conn = main.get_conn()
    try:
        main.db_exec(
            conn,
            "UPDATE leave_passes SET departure_at = ?, return_at = ? WHERE college_id = 'SVNIT' AND pass_id = ?",
            (
                (now - timedelta(hours=5)).isoformat(),
                (now - timedelta(hours=1)).isoformat(),
                exp_id,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    assert client.post(f"/api/hostel/passes/{exp_id}/scan", headers=guard, json={}).status_code == 403


def test_hostel_wing_complaints_transitions_and_filtering(security_env: _AsgiClient):
    client = security_env
    s1 = _auth_headers("U23CS001")
    s2 = _auth_headers("U23CS002")
    warden_gb = _auth_headers("WARDEN_GB")
    warden_bb = _auth_headers("WARDEN_OTHER")

    t1 = client.post(
        "/api/complaints",
        headers=s1,
        json={
            "category": "Wi-Fi",
            "summary": "AP down in A Wing",
            "description": "No 5GHz signal outside A-101",
        },
    )
    t2 = client.post(
        "/api/complaints",
        headers=s2,
        json={
            "category": "Water",
            "summary": "Cooler leak in B Wing",
            "description": "Water pooling near B-202",
        },
    )
    assert t1.status_code == 200 and t1.json()["ticket"]["status"] == "SUBMITTED"
    assert t2.status_code == 200 and t2.json()["ticket"]["status"] == "SUBMITTED"
    ticket1 = t1.json()["ticket"]["ticket_id"]

    # Cross-hostel warden cannot update Gajjar Bhawan ticket
    assert (
        client.post(
            f"/api/hostel/complaints/{ticket1}/status",
            headers=warden_bb,
            json={"status": "IN_PROGRESS"},
        ).status_code
        == 403
    )

    # Invalid status value -> 400
    assert (
        client.post(
            f"/api/hostel/complaints/{ticket1}/status",
            headers=warden_gb,
            json={"status": "BOGUS_STATE"},
        ).status_code
        == 400
    )

    # SUBMITTED -> IN_PROGRESS -> RESOLVED
    prog = client.post(
        f"/api/hostel/complaints/{ticket1}/status",
        headers=warden_gb,
        json={"status": "IN_PROGRESS", "staff_remark": "Technician dispatched"},
    )
    assert prog.status_code == 200
    assert prog.json()["ticket"]["status"] == "IN_PROGRESS"

    res = client.post(
        f"/api/hostel/complaints/{ticket1}/status",
        headers=warden_gb,
        json={"status": "RESOLVED", "staff_remark": "Access point replaced"},
    )
    assert res.status_code == 200
    assert res.json()["ticket"]["status"] == "RESOLVED"

    # Backward transition RESOLVED -> IN_PROGRESS rejected (409)
    assert (
        client.post(
            f"/api/hostel/complaints/{ticket1}/status",
            headers=warden_gb,
            json={"status": "IN_PROGRESS"},
        ).status_code
        == 409
    )

    # Warden wing + status filtering (case-insensitive)
    wing_a = client.get("/api/complaints?wing=a%20wing&status=resolved", headers=warden_gb)
    assert wing_a.status_code == 200
    wing_a_ids = [item["ticket_id"] for item in wing_a.json()]
    assert wing_a_ids == [ticket1]

    # Student read-only status tracking reflects RESOLVED status
    mine = client.get("/api/complaints", headers=s1)
    assert mine.status_code == 200
    mine_tickets = {item["ticket_id"]: item for item in mine.json()}
    assert ticket1 in mine_tickets
    assert mine_tickets[ticket1]["status"] == "RESOLVED"
    assert len(mine_tickets) == 1


def test_strict_one_to_one_ecdsa_device_key_binding(security_env: _AsgiClient, monkeypatch: pytest.MonkeyPatch):
    client = security_env
    s1 = _auth_headers("U23CS001")
    s2 = _auth_headers("U23CS002")
    onboard = _auth_headers("ONBOARD_01")

    monkeypatch.setitem(
        main.app.state.attendance_v2_backend,
        "_compute_enrollment_embedding",
        lambda _img: "mock-encrypted-embedding",
    )

    # Open onboarding windows for both students
    assert (
        client.post(
            "/api/attendance-v2/device/enrollment/open",
            headers=onboard,
            json={"student_id": "U23CS001", "duration_seconds": 300},
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/attendance-v2/device/enrollment/open",
            headers=onboard,
            json={"student_id": "U23CS002", "duration_seconds": 300},
        ).status_code
        == 200
    )

    key1 = ec.generate_private_key(ec.SECP256R1())
    key1_spki_b64url = _spki_b64url(key1)
    key1_spki_std = base64.b64encode(
        key1.public_key().public_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
    ).decode("ascii")

    enroll1 = client.post(
        "/api/attendance-v2/device/enrollment/complete",
        headers=s1,
        json={
            "challenge_id": "ecdsa-enroll-1",
            "reference_image_base64": "A" * 120,
            "credential": {
                "type": "ecdsa-device-key",
                "key_id": "android-key-u23cs001-a",
                "public_key_spki_b64": key1_spki_b64url,
                "enrollment_nonce": "nonce-u23cs001-1",
                "signature": _sign_ecdsa(key1, "nonce-u23cs001-1"),
            },
        },
    )
    assert enroll1.status_code == 200

    # Student 1 cannot re-bind a second key without admin/warden reset (blocked both at window open & complete)
    assert (
        client.post(
            "/api/attendance-v2/device/enrollment/open",
            headers=onboard,
            json={"student_id": "U23CS001", "duration_seconds": 300, "allow_relock": False},
        ).status_code
        == 409
    )
    key2 = ec.generate_private_key(ec.SECP256R1())
    re_enroll_same_student = client.post(
        "/api/attendance-v2/device/enrollment/complete",
        headers=s1,
        json={
            "challenge_id": "ecdsa-enroll-1b",
            "reference_image_base64": "A" * 120,
            "credential": {
                "type": "ecdsa-device-key",
                "key_id": "android-key-u23cs001-b",
                "public_key_spki_b64": _spki_b64url(key2),
                "enrollment_nonce": "nonce-u23cs001-2",
                "signature": _sign_ecdsa(key2, "nonce-u23cs001-2"),
            },
        },
    )
    assert re_enroll_same_student.status_code in {403, 409}

    # Student 2 cannot bind Student 1's ECDSA public key (even standard base64 encoded)
    dup_pubkey = client.post(
        "/api/attendance-v2/device/enrollment/complete",
        headers=s2,
        json={
            "challenge_id": "ecdsa-enroll-2-dup-key",
            "reference_image_base64": "A" * 120,
            "credential": {
                "type": "ecdsa-device-key",
                "key_id": "android-key-u23cs002-x",
                "public_key_spki_b64": key1_spki_std,
                "enrollment_nonce": "nonce-u23cs002-1",
                "signature": _sign_ecdsa(key1, "nonce-u23cs002-1"),
            },
        },
    )
    assert dup_pubkey.status_code == 409

    # Student 2 cannot reuse Student 1's key_id even with a distinct key
    dup_key_id = client.post(
        "/api/attendance-v2/device/enrollment/complete",
        headers=s2,
        json={
            "challenge_id": "ecdsa-enroll-2-dup-id",
            "reference_image_base64": "A" * 120,
            "credential": {
                "type": "ecdsa-device-key",
                "key_id": "android-key-u23cs001-a",
                "public_key_spki_b64": _spki_b64url(key2),
                "enrollment_nonce": "nonce-u23cs002-2",
                "signature": _sign_ecdsa(key2, "nonce-u23cs002-2"),
            },
        },
    )
    assert dup_key_id.status_code == 409

    # Warden/Onboarding reset clears device lock so Student 1 can enroll replacement key2
    assert client.post("/api/attendance-v2/device/reset/U23CS001", headers=onboard).status_code == 200
    assert (
        client.post(
            "/api/attendance-v2/device/enrollment/open",
            headers=onboard,
            json={"student_id": "U23CS001", "duration_seconds": 300},
        ).status_code
        == 200
    )
    enroll_after_reset = client.post(
        "/api/attendance-v2/device/enrollment/complete",
        headers=s1,
        json={
            "challenge_id": "ecdsa-enroll-1-reset",
            "reference_image_base64": "A" * 120,
            "credential": {
                "type": "ecdsa-device-key",
                "key_id": "android-key-u23cs001-b",
                "public_key_spki_b64": _spki_b64url(key2),
                "enrollment_nonce": "nonce-u23cs001-3",
                "signature": _sign_ecdsa(key2, "nonce-u23cs001-3"),
            },
        },
    )
    assert enroll_after_reset.status_code == 200


def test_out_of_window_ble_timestamp_replay_rejected(security_env: _AsgiClient):
    client = security_env
    faculty = _auth_headers("FAC_CSE01")

    # Bind distinct ECDSA keys & BLE HMAC secrets into attendance_v2_student_devices for U23CS001 and U23CS002
    key1 = ec.generate_private_key(ec.SECP256R1())
    key2 = ec.generate_private_key(ec.SECP256R1())
    ble_secret_1 = b"B" * 32
    ble_secret_2 = b"C" * 32
    conn = main.get_conn()
    try:
        for sid, key, kid, ble_sec in (
            ("U23CS001", key1, "kid-replay-1", ble_secret_1),
            ("U23CS002", key2, "kid-replay-2", ble_secret_2),
        ):
            enc_ble = main._embedding_cipher().encrypt(ble_sec).decode("ascii")
            main.db_exec(
                conn,
                """
                INSERT INTO attendance_v2_student_devices (
                    college_id, student_id, webauthn_credential_id, public_key_cbor,
                    sign_count, reference_face_embedding_enc, ble_secret_enc, locked_at, approved_by
                ) VALUES ('SVNIT', ?, ?, ?, 0, 'mock-emb', ?, ?, 'ONBOARD_01')
                """,
                (sid, kid, _spki_b64url(key), enc_ble, datetime.now(timezone.utc).isoformat()),
            )
        conn.commit()
    finally:
        conn.close()

    # Start classroom session (duration_minutes=10)
    started = client.post(
        "/api/attendance-v2/sessions",
        headers=faculty,
        json={
            "scope": "CLASS",
            "beacon_id": "BCN_CLASS_101",
            "course_id": "CRS_CS301",
            "duration_minutes": 10,
        },
    )
    assert started.status_code == 200
    sess = started.json()
    session_id = sess["id"]
    session_nonce = sess["session_nonce"]
    ble_nonce = sess["ble_nonce"]
    room_code = sess["room_code"]
    session_start = datetime.fromisoformat(sess["started_at"].replace("Z", "+00:00"))
    session_expires = datetime.fromisoformat(sess["expires_at"].replace("Z", "+00:00"))

    conn = main.get_conn()
    try:
        bcn = main.db_exec(
            conn,
            "SELECT room_secret_enc FROM attendance_v2_beacons WHERE college_id = 'SVNIT' AND id = 'BCN_CLASS_101'",
        ).fetchone()
        room_secret = bytes.fromhex(
            main._beacon_signing_cipher().decrypt(bcn["room_secret_enc"].encode("ascii")).decode("ascii")
        )
    finally:
        conn.close()

    import hashlib as _hashlib
    import hmac as _hmac
    import attendance_v2 as _av2

    def make_signed_det(student_id: str, ble_roll_id: int, key: ec.EllipticCurvePrivateKey, ble_sec: bytes, captured_at: str):
        message = "|".join(
            (session_id, session_nonce, student_id, student_id, "-65", captured_at)
        )
        proof = _hmac.new(
            ble_sec,
            bytes.fromhex(ble_nonce) + int(ble_roll_id).to_bytes(4, "big"),
            _hashlib.sha256,
        ).hexdigest()[:16]
        return {
            "student_id": student_id,
            "roll_no": student_id,
            "ble_roll_id": ble_roll_id,
            "ble_nonce": ble_nonce,
            "ble_proof": proof,
            "rssi": -65,
            "captured_at": captured_at,
            "device_sig": _sign_ecdsa(key, message),
        }

    # Replay timestamps outside session window (all properly signed by student device keys):
    # 1) before session_start, 2) after session_expires, 3) future skew > 30s
    stale_before = (session_start - timedelta(minutes=2)).isoformat()
    stale_after_exp = (session_expires + timedelta(minutes=1)).isoformat()
    future_skew = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
    valid_in_window = (session_start + timedelta(seconds=1)).isoformat()

    detections = [
        make_signed_det("U23CS001", 1001, key1, ble_secret_1, stale_before),
        make_signed_det("U23CS001", 1001, key1, ble_secret_1, stale_after_exp),
        make_signed_det("U23CS002", 1002, key2, ble_secret_2, future_skew),
        make_signed_det("U23CS001", 1001, key1, ble_secret_1, valid_in_window),
    ]
    esp_batch_sig = _av2._reverse_beacon_batch_signature(
        room_secret,
        room_code,
        session_nonce,
        [_av2.EspReverseBeaconDetection(**d) for d in detections],
    )

    # Unsigned complete payload with detections must be rejected (403)
    unsigned_res = client.post(
        f"/api/attendance/sessions/{session_id}/complete",
        headers=faculty,
        json={"session_id": session_id, "beacons_mask": 0b111, "detections": detections},
    )
    assert unsigned_res.status_code == 403

    # Submit stale / out-of-window packets + 1 valid packet for U23CS001, and only future-skew for U23CS002
    res = client.post(
        f"/api/attendance/sessions/{session_id}/complete",
        headers=faculty,
        json={
            "session_id": session_id,
            "room_code": room_code,
            "session_nonce": session_nonce,
            "esp_batch_sig": esp_batch_sig,
            "beacons_mask": 0b111,
            "detections": detections,
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["skipped_count"] >= 3
    assert body["present_count"] == 1
    assert body["absent_count"] == 1

    conn = main.get_conn()
    try:
        rows = main.db_exec(
            conn,
            "SELECT student_id, status FROM attendance_v2_records WHERE college_id = 'SVNIT' AND session_id = ?",
            (session_id,),
        ).fetchall()
        statuses = {row["student_id"]: row["status"] for row in rows}
        assert statuses["U23CS001"] == "PRESENT"
        assert statuses["U23CS002"] == "ABSENT"
    finally:
        conn.close()
