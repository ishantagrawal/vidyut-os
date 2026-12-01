import asyncio
import io
import os
import sys
import tempfile
import time
import unittest

if "main" not in sys.modules:
    os.environ["DATABASE_URL"] = ""
    _test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-scale-tests-")
    os.environ["DB_FILE"] = os.path.join(_test_db_dir.name, "test.db")
    os.environ["AUTH_SECRET"] = "unit-test-secret-with-at-least-32-characters"

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers
from starlette.requests import Request

import attendance_v2
import main

main.init_db()


def _make_request(path="/api/auth/me", method="GET", headers=None, user=None):
    scope_headers = [(b"host", b"api.svnitcampus.in")]
    for k, v in (headers or {}).items():
        scope_headers.append((k.lower().encode("ascii"), v.encode("utf-8")))
    req = Request(
        {
            "type": "http",
            "method": method,
            "scheme": "https",
            "path": path,
            "query_string": b"",
            "server": ("api.svnitcampus.in", 443),
            "client": ("198.51.100.10", 12345),
            "headers": scope_headers,
            "app": main.app,
        }
    )
    base_tenant = main.get_tenant_by_id("SVNIT") or {"college_id": "SVNIT", "modules": {}}
    req.state.college_id = "SVNIT"
    req.state.tenant = {
        **base_tenant,
        "modules": {
            **base_tenant.get("modules", {}),
            "class_attendance": True,
            "hostel_attendance": True,
        },
    }
    if user is not None:
        req.state.user = user
    return req


def _insert_user(
    user_id: str,
    *,
    role: str = "Student",
    hostel_block: str = "Bhabha Bhavan",
    wing: str = "Wing A",
    room: str = "101",
    department: str = "CSE",
    year: str = "2",
    division: str = "A",
    device_token_hash: str = "",
    college_id: str = "SVNIT",
):
    conn = main.get_conn()
    ble_roll_id = main.compute_ble_roll_id(user_id) if role == "Student" else 0
    try:
        main.db_exec(
            conn,
            """
            INSERT INTO users
                (college_id, user_id, password, full_name, role, hostel_block, wing, room,
                 department, year, division, email, password_reset_required, ble_roll_id,
                 biometric_status, device_token_hash)
            VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
            """,
            (
                college_id,
                user_id,
                f"Test {user_id}",
                role,
                hostel_block,
                wing,
                room,
                department,
                year,
                division,
                f"{user_id.lower()}@svnit.ac.in",
                ble_roll_id,
                "Locked" if device_token_hash else "Unenrolled",
                device_token_hash,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    main.invalidate_user_cache(user_id)
    return main.get_account_by_id(user_id)


def _cleanup_user(user_id: str, college_id: str = "SVNIT"):
    conn = main.get_conn()
    try:
        for table, col in (
            ("security_audit_logs", "target_id"),
            ("security_audit_logs", "actor_id"),
            ("users", "user_id"),
        ):
            main.db_exec(
                conn,
                f"DELETE FROM {table} WHERE college_id = ? AND UPPER({col}) = ?",
                (college_id, user_id.upper()),
            )
        conn.commit()
    finally:
        conn.close()
    main.invalidate_user_cache(user_id)


class ScaleAndRollIdTests(unittest.TestCase):
    def setUp(self):
        self._ctx = main.ACTIVE_COLLEGE_ID.set("SVNIT")
        main._HOT_READ_CACHE.invalidate_prefix(None)

    def tearDown(self):
        main._HOT_READ_CACHE.invalidate_prefix(None)
        main.ACTIVE_COLLEGE_ID.reset(self._ctx)

    def test_sanitize_and_auth_me_and_bootstrap_include_nonzero_roll_id(self):
        uid = "U26ROLL01"
        user = _insert_user(uid)
        self.addCleanup(_cleanup_user, uid)

        me_res = main.get_current_account(_make_request("/api/auth/me", user=user))
        me_user = me_res["user"]
        self.assertTrue(isinstance(me_user["roll_id"], int))
        self.assertTrue(1 <= me_user["roll_id"] <= 0xFFFFFFFF)
        self.assertEqual(me_user["roll_id"], me_user["ble_roll_id"])
        self.assertEqual(me_user["roll_id"], main.compute_ble_roll_id(uid))

        boot_res = main.portal_bootstrap(_make_request("/api/portal/bootstrap", user=user))
        boot_user = boot_res["user"]
        self.assertEqual(boot_user["roll_id"], me_user["roll_id"])
        self.assertEqual(boot_user["ble_roll_id"], me_user["ble_roll_id"])

    def test_dean_csv_batch_assigns_deterministic_roll_id_and_lists_students(self):
        dean_id = "DEANSCALE01"
        dean = _insert_user(dean_id, role="Dean", hostel_block="All")
        self.addCleanup(_cleanup_user, dean_id)

        students = ["U26CSV101", "U26CSV102", "22019999"]
        for sid in students:
            self.addCleanup(_cleanup_user, sid)

        csv_body = (
            "roll_no,name,department,year,division,hostel_block,wing,room,phone\n"
            "U26CSV101,Aarav Shah,CSE,2,A,Bhabha Bhavan,Wing A,101,9999990001\n"
            "U26CSV102,Diya Patel,ECE,2,A,Day Scholar,N/A,N/A,9999990002\n"
            "22019999,Numeric Student,MECH,3,B,Bhabha Bhavan,Wing B,204,9999990003\n"
        )
        upload = UploadFile(
            file=io.BytesIO(csv_body.encode("utf-8")),
            filename="students.csv",
            headers=Headers({"content-type": "text/csv"}),
        )
        res = asyncio.run(
            main.import_onboarding_students(
                _make_request("/api/dean/students/csv", method="POST", user=dean),
                file=upload,
            )
        )
        accounts = res["accounts"]
        self.assertEqual(len(accounts), 3)
        by_id = {row["user_id"]: row for row in accounts}
        self.assertEqual(by_id["22019999"]["roll_id"], 22019999)
        self.assertEqual(by_id["U26CSV101"]["roll_id"], main.compute_ble_roll_id("U26CSV101"))
        self.assertTrue(1 <= by_id["U26CSV102"]["ble_roll_id"] <= 0xFFFFFFFF)

        listed = main.list_onboarding_students(
            _make_request("/api/onboarding/students", user=dean),
            q="U26CSV101",
            limit=10,
            offset=0,
        )
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["roll_id"], main.compute_ble_roll_id("U26CSV101"))

    def test_warden_and_dean_device_reset_rbac_and_audit_log(self):
        warden_a_id = "WARDEN_BHABHA"
        dean_id = "DEANRESET01"
        st_same = "U26DEV_SAME"
        st_other = "U26DEV_OTHER"
        warden_a = _insert_user(warden_a_id, role="Warden", hostel_block="Bhabha Bhavan")
        dean = _insert_user(dean_id, role="Dean", hostel_block="All")
        _insert_user(st_same, hostel_block="Bhabha Bhavan", device_token_hash="tok-hash-1")
        _insert_user(st_other, hostel_block="Tagore Bhavan", device_token_hash="tok-hash-2")
        for uid in (warden_a_id, dean_id, st_same, st_other):
            self.addCleanup(_cleanup_user, uid)

        # Cross-hostel reset blocked for Warden
        with self.assertRaises(HTTPException) as ctx:
            attendance_v2.reset_device_lock(
                st_other,
                _make_request(f"/api/attendance-v2/device/reset/{st_other}", method="POST", user=warden_a),
            )
        self.assertEqual(ctx.exception.status_code, 403)

        # Own-hostel reset allowed for Warden and logged
        ok_res = attendance_v2.reset_device_lock(
            st_same,
            _make_request(f"/api/attendance-v2/device/reset/{st_same}", method="POST", user=warden_a),
        )
        self.assertTrue(ok_res["success"])

        # Dean can reset any student in college
        dean_res = attendance_v2.reset_device_lock(
            st_other,
            _make_request(f"/api/attendance-v2/device/reset/{st_other}", method="POST", user=dean),
        )
        self.assertTrue(dean_res["success"])

        conn = main.get_conn()
        try:
            audit_rows = main.db_exec(
                conn,
                "SELECT event_type, target_id FROM security_audit_logs WHERE college_id = 'SVNIT' AND target_id IN (?, ?)",
                (st_same, st_other),
            ).fetchall()
            self.assertEqual(len(audit_rows), 2)
            self.assertTrue(all(r["event_type"] == "DEVICE_LOCK_RESET" for r in audit_rows))
        finally:
            conn.close()

    def test_hot_read_ttl_cache_and_invalidation(self):
        dean_id = "DEANCACHE01"
        dean = _insert_user(dean_id, role="Dean", hostel_block="All")
        self.addCleanup(_cleanup_user, dean_id)

        # 1. Tenant public config cached under ("public_tenant", "SVNIT")
        t1 = main.get_public_tenant_config()
        self.assertEqual(t1["college_id"], "SVNIT")
        self.assertIsNotNone(main._HOT_READ_CACHE.get(("public_tenant", "SVNIT")))

        # 2. Notices cache + write invalidation
        n1 = main.get_notices(_make_request("/api/notices", user=dean))
        self.assertIsInstance(n1, list)
        self.assertIsNotNone(main._HOT_READ_CACHE.get(("notices", "SVNIT", "ADMIN")))

        prop = main.propose_notice(
            main.NoticeCreateReq(
                club_id=dean_id,
                title="Scale Cache Test Notice",
                message="Testing TTL cache invalidation",
                target_branch="All",
                target_year="All",
            ),
            _make_request("/api/notices/propose", method="POST", user=dean),
        )
        notice_id = prop["notice_id"]
        self.addCleanup(
            lambda: main.delete_notice(
                _make_request("/api/notices/delete", method="POST", user=dean),
                notice_id=notice_id,
            )
        )
        self.assertIsNone(main._HOT_READ_CACHE.get(("notices", "SVNIT", "ADMIN")))

    def test_esp32_active_session_poll_caches_and_invalidates_on_beacon_update(self):
        dean_id = "DEANESP32CACHE"
        dean = _insert_user(dean_id, role="Dean", hostel_block="All")
        self.addCleanup(_cleanup_user, dean_id)

        create_bcn = attendance_v2.create_beacon(
            attendance_v2.BeaconInput(
                name="Room-Cache-101",
                scope="CLASS",
                min_rssi=-72,
                is_active=True,
            ),
            _make_request("/api/attendance-v2/beacons", method="POST", user=dean),
        )
        beacon_id = create_bcn["id"]
        secret = bytes.fromhex(create_bcn["provisioning_secret"])

        def _cleanup_beacon():
            conn = main.get_conn()
            try:
                main.db_exec(
                    conn,
                    "DELETE FROM attendance_v2_beacons WHERE college_id = 'SVNIT' AND id = ?",
                    (beacon_id,),
                )
                conn.commit()
            finally:
                conn.close()

        self.addCleanup(_cleanup_beacon)

        ts = str(int(time.time()))
        sig = attendance_v2._esp32_session_poll_signature(secret, beacon_id, ts)
        poll_res = attendance_v2.get_esp32_active_session(
            _make_request(
                "/api/attendance/esp32-active-session",
                headers={"X-Vidyut-Timestamp": ts, "X-Vidyut-Signature": sig},
            ),
            beacon_id=beacon_id,
        )
        self.assertFalse(poll_res["active"])
        self.assertIsNotNone(main._HOT_READ_CACHE.get(("esp32_session", "SVNIT", beacon_id)))

        # Beacon update invalidates ESP32 cache cleanly
        attendance_v2.update_beacon(
            beacon_id,
            attendance_v2.BeaconInput(
                name="Room-Cache-101-Updated",
                scope="CLASS",
                min_rssi=-70,
                is_active=True,
            ),
            _make_request(f"/api/attendance-v2/beacons/{beacon_id}", method="PATCH", user=dean),
        )
        self.assertIsNone(main._HOT_READ_CACHE.get(("esp32_session", "SVNIT", beacon_id)))


if __name__ == "__main__":
    unittest.main()
