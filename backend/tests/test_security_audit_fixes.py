import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

if "main" not in sys.modules:
    os.environ["DATABASE_URL"] = ""
    _test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-sec-audit-")
    os.environ["DB_FILE"] = os.path.join(_test_db_dir.name, "test.db")
    os.environ["AUTH_SECRET"] = "unit-test-secret-with-at-least-32-characters"

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from fastapi import HTTPException
from starlette.requests import Request

import main

main.init_db()


def _make_request(path="/api/auth/login", headers=None, client_host="10.0.0.5", user=None):
    req = Request(
        {
            "type": "http",
            "method": "POST",
            "scheme": "https",
            "path": path,
            "query_string": b"",
            "server": ("api.svnitcampus.in", 443),
            "client": (client_host, 12345),
            "headers": headers or [(b"host", b"api.svnitcampus.in")],
        }
    )
    if user is not None:
        req.state.user = user
    return req


class SecurityAuditFixesTests(unittest.TestCase):
    def setUp(self):
        self._ctx = main.ACTIVE_COLLEGE_ID.set("SVNIT")

    def tearDown(self):
        main.ACTIVE_COLLEGE_ID.reset(self._ctx)

    def test_extract_client_ip_prefers_cloudflare_then_azure_and_rightmost_xff(self):
        req_cf_v4 = _make_request(
            headers=[
                (b"x-forwarded-for", b"1.1.1.1, 203.0.113.10"),
                (b"x-azure-clientip", b"198.51.100.42"),
                (b"cf-connecting-ip", b"203.0.113.88"),
            ]
        )
        self.assertEqual(main._extract_client_ip(req_cf_v4), "203.0.113.88")

        req_cf_v6 = _make_request(
            headers=[
                (b"x-azure-clientip", b"198.51.100.42"),
                (b"cf-connecting-ip", b"2001:0db8::1"),
            ]
        )
        self.assertEqual(main._extract_client_ip(req_cf_v6), "2001:db8::1")

        req_bad_cf = _make_request(
            headers=[
                (b"cf-connecting-ip", b"not-an-ip;drop table"),
                (b"x-azure-clientip", b"198.51.100.42"),
            ]
        )
        self.assertEqual(main._extract_client_ip(req_bad_cf), "198.51.100.42")

        req_xff = _make_request(
            headers=[(b"x-forwarded-for", b"9.9.9.9, 198.51.100.77")],
            client_host="10.0.0.5",
        )
        self.assertEqual(main._extract_client_ip(req_xff), "198.51.100.77")

    def test_db_backed_login_lockout_blocks_after_threshold(self):
        req = _make_request(headers=[(b"x-azure-clientip", b"198.51.100.99")])
        key = main.password_login_key(req, "LOCKEDUSER")
        main.clear_password_login_failures(key)
        for _ in range(8):
            main.record_password_login_failure(key)
        self.assertGreater(main.password_login_retry_after(key), 0)
        main.clear_password_login_failures(key)
        self.assertEqual(main.password_login_retry_after(key), 0)

    def test_sanitize_user_dict_strips_secrets_and_adds_safe_booleans(self):
        raw = {
            "user_id": "U24CS001",
            "role": "Student",
            "password": "pbkdf2_sha256$600000$abc$def",
            "dob": "2006-01-01",
            "face_reference_encrypted": "enc-ref",
            "face_embedding_encrypted": "",
            "device_public_key": "pub-key",
            "device_token_hash": "hash",
            "biometric_cred_id": "cred",
            "device_hardware_id": "hw",
        }
        sanitized = main._sanitize_user_dict(raw)
        for hidden in (
            "password",
            "dob",
            "face_reference_encrypted",
            "face_embedding_encrypted",
            "device_public_key",
            "device_token_hash",
            "biometric_cred_id",
            "device_hardware_id",
        ):
            self.assertNotIn(hidden, sanitized)
        self.assertTrue(sanitized["has_face_reference"])
        self.assertFalse(sanitized["has_face_embedding"])
        self.assertTrue(sanitized["has_device_bound"])

    def test_club_event_notice_and_complaint_idor_blocked(self):
        conn = main.get_conn()
        main.upsert_club(conn, ("ACM", "ACM", "Mission", "Adv", "Coord", "", "", "", "[]", "[]"))
        main.upsert_club(conn, ("IEEE", "IEEE", "Mission", "Adv", "Coord", "", "", "", "[]", "[]"))
        conn.commit()
        conn.close()

        student_req = _make_request(user={"user_id": "U24CS010", "role": "Student", "full_name": "Student"})
        with self.assertRaises(HTTPException) as ctx:
            main.update_club_info(
                main.ClubUpdateInfoReq(club_id="ACM", mission="Hijack", extra_dean_info=""),
                student_req,
            )
        self.assertEqual(ctx.exception.status_code, 403)

        ieee_req = _make_request(user={"user_id": "IEEE", "role": "ClubOrganizer", "full_name": "IEEE"})
        with self.assertRaises(HTTPException) as ctx2:
            main.add_club_member(
                main.ClubMemberAddReq(club_id="ACM", name="X", roll="U24CS001", position="Mem"),
                ieee_req,
            )
        self.assertEqual(ctx2.exception.status_code, 403)

        with self.assertRaises(HTTPException) as ctx3:
            main.propose_event(
                main.EventRequisitionReq(
                    club_id="ACM",
                    title="Evt",
                    date="2026-12-02",
                    start_time="10:00",
                    end_time="12:00",
                    venue="Hall",
                ),
                student_req,
            )
        self.assertEqual(ctx3.exception.status_code, 403)

        with self.assertRaises(HTTPException) as ctx4:
            main.propose_notice(
                main.NoticeCreateReq(
                    club_id="ACM",
                    title="Notice",
                    message="Body",
                    target_branch="All",
                    target_year="All",
                ),
                student_req,
            )
        self.assertEqual(ctx4.exception.status_code, 403)

        with self.assertRaises(HTTPException) as ctx5:
            main.staff_resolve(
                main.StaffResolveReq(ticket_id="TKT-NONEXISTENT", status="Completed"),
                student_req,
            )
        self.assertEqual(ctx5.exception.status_code, 403)

    def test_javascript_urls_rejected_and_events_pdf_escaped(self):
        acm_req = _make_request(user={"user_id": "ACM", "role": "ClubOrganizer", "full_name": "ACM"})
        with self.assertRaises(HTTPException) as ctx:
            main.add_club_gallery(
                main.ClubGalleryAddReq(
                    club_id="ACM",
                    media_type="Photo",
                    media_url="javascript:alert(1)",
                    caption="XSS",
                ),
                acm_req,
            )
        self.assertEqual(ctx.exception.status_code, 400)

        def cleanup_event():
            c = main.get_conn()
            main.db_exec(c, "DELETE FROM events WHERE college_id = ? AND event_id = ?", ("SVNIT", "EVT-XSS1"))
            c.commit()
            c.close()

        self.addCleanup(cleanup_event)
        conn = main.get_conn()
        main.db_exec(conn, "DELETE FROM events WHERE college_id = ? AND event_id = ?", ("SVNIT", "EVT-XSS1"))
        main.db_exec(
            conn,
            """
            INSERT INTO events
                (college_id, event_id, club_id, title, date, start_time, end_time, venue, status, submitted_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            ("SVNIT", "EVT-XSS1", "ACM", "<script>alert(1)</script>", "2026-12-01", "10:00", "11:00", "<img src=x onerror=alert(1)>", "Approved", "ACM"),
        )
        conn.commit()
        conn.close()

        dean_req = _make_request(user={"user_id": "DEAN", "role": "Dean", "full_name": "Dean"})
        resp = main.export_events_pdf(year="2026", club_id="All", request=dean_req)
        body = resp.body.decode("utf-8")
        self.assertNotIn("<script>alert(1)</script>", body)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", body)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt;", body)

        resp_xss_param = main.export_events_pdf(year="<script>", club_id="All", request=dean_req)
        self.assertIn("&lt;script&gt;", resp_xss_param.body.decode("utf-8"))
        self.assertNotIn("(<script>)", resp_xss_param.body.decode("utf-8"))

    def test_logout_revokes_token_and_account_deletion_purges_biometrics(self):
        def cleanup_user():
            c = main.get_conn()
            main.db_exec(c, "DELETE FROM account_deletion_requests WHERE college_id = ? AND user_id = ?", ("SVNIT", "DELUSER1"))
            main.db_exec(c, "DELETE FROM security_audit_logs WHERE college_id = ? AND actor_id = ?", ("SVNIT", "DELUSER1"))
            main.db_exec(c, "DELETE FROM users WHERE college_id = ? AND user_id = ?", ("SVNIT", "DELUSER1"))
            c.commit()
            c.close()
            main.invalidate_user_cache("DELUSER1")

        self.addCleanup(cleanup_user)
        pw_hash = main.hash_password("SecurePass!234")
        conn = main.get_conn()
        main.upsert_user(
            conn,
            (
                "DELUSER1", pw_hash, "Delete Student", "Student", "Resident",
                "SVNIT", "Hostel A", "1st Year", "101", "9876543210",
                "deluser1@svnit.ac.in", "CSE", "", "Wing A",
            ),
        )
        main.db_exec(
            conn,
            "UPDATE users SET face_reference_encrypted = 'enc', device_public_key = 'pub', biometric_status = 'Locked' WHERE college_id = ? AND user_id = ?",
            ("SVNIT", "DELUSER1"),
        )
        conn.commit()
        conn.close()
        main.invalidate_user_cache("DELUSER1")

        account = main.get_account_by_id("DELUSER1")
        token = main.create_session_token("DELUSER1", "SVNIT", account["password"])

        logout_req = _make_request(
            path="/api/auth/logout",
            headers=[(b"host", b"api.svnitcampus.in"), (b"authorization", f"Bearer {token}".encode())],
            user=account,
        )
        res = main.logout_session(logout_req)
        self.assertTrue(res["success"])

        with self.assertRaises(HTTPException) as ctx:
            main.account_from_bearer(logout_req)
        self.assertEqual(ctx.exception.status_code, 401)

        token2 = main.create_session_token("DELUSER1", "SVNIT", account["password"])
        del_req = _make_request(
            path="/api/account/deletion-request",
            headers=[(b"host", b"api.svnitcampus.in"), (b"authorization", f"Bearer {token2}".encode())],
            user=account,
        )
        del_res = main.request_account_deletion(
            main.AccountDeletionReq(current_password="SecurePass!234", reason="Graduated"),
            del_req,
        )
        self.assertEqual(del_res["status"], "Submitted")

        updated = main.get_account_by_id("DELUSER1")
        self.assertEqual(updated["face_reference_encrypted"], "")
        self.assertEqual(updated["device_public_key"], "")
        self.assertEqual(updated["biometric_status"], "Unenrolled")
        with self.assertRaises(HTTPException) as ctx2:
            main.account_from_bearer(del_req)
        self.assertEqual(ctx2.exception.status_code, 401)

    def test_production_mode_blocks_test_mode_and_hides_onnx_paths(self):
        warden_req = _make_request(user={"user_id": "WARDEN1", "role": "Warden", "hostel_block": "Hostel A"})
        with patch.object(main, "IS_PRODUCTION", True):
            with self.assertRaises(HTTPException) as ctx:
                main.update_warden_attendance_config(
                    main.AttendanceConfigReq(start_time="21:00", end_time="22:00", test_mode=True),
                    warden_req,
                )
            self.assertEqual(ctx.exception.status_code, 403)

            main._face_embedding_session.cache_clear()
            with patch.object(Path, "is_file", return_value=False):
                with self.assertRaises(HTTPException) as ctx2:
                    main._face_embedding_session()
            self.assertEqual(ctx2.exception.status_code, 503)
            self.assertNotIn("FileNotFoundError", ctx2.exception.detail)
            self.assertNotIn("[path=", ctx2.exception.detail)
            main._face_embedding_session.cache_clear()


if __name__ == "__main__":
    unittest.main()
