import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

BACKEND_DIR = Path(__file__).resolve().parents[1]
if "main" not in sys.modules:
    os.environ["DATABASE_URL"] = ""
    _test_db_dir = tempfile.TemporaryDirectory(prefix="vidyut-startup-tests-")
    os.environ["DB_FILE"] = os.path.join(_test_db_dir.name, "test.db")
    os.environ["AUTH_SECRET"] = "unit-test-secret-with-at-least-32-characters"

sys.path.insert(0, str(BACKEND_DIR))

import main


class StartupResilienceTests(unittest.TestCase):
    def test_auth_sqlite_connection_uses_bounded_lock_wait_and_safe_home_journal(self):
        with tempfile.TemporaryDirectory(prefix="vidyut-sqlite-lock-tests-") as db_dir:
            db_file = os.path.join(db_dir, "test.db")
            with patch.object(main, "USE_POSTGRES", False), patch.object(main, "DB_FILE", db_file):
                conn = main.get_conn()
                try:
                    self.assertEqual(conn.execute("PRAGMA busy_timeout").fetchone()[0], 10000)
                    self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
                finally:
                    conn.close()

        self.assertEqual(main._sqlite_journal_mode("/home/site/wwwroot/hms.db"), "DELETE")

    def test_import_main_is_non_blocking_and_tolerates_missing_optional_libs(self):
        env = os.environ.copy()
        env.update({
            "ENV": "production",
            "DATABASE_URL": "postgresql://postgres:postgres@127.0.0.1:1/vidyut_unreachable",
            "AUTH_SECRET": "prod-test-secret-with-at-least-32-characters",
            "FACE_ENCRYPTION_KEY": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            "BEACON_HMAC_SECRETS_JSON": "{}",
            "CORS_ORIGINS": "https://svnitcampus.in",
        })
        script = (
            "import sys, time; "
            "sys.modules['botocore'] = None; "
            "sys.modules['botocore.exceptions'] = None; "
            "sys.modules['boto3'] = None; "
            "sys.modules['firebase_admin'] = None; "
            "t0 = time.monotonic(); "
            "import main; "
            "elapsed = time.monotonic() - t0; "
            "assert main._DB_INITIALIZED is False; "
            "assert main.pg_pool is None; "
            "assert main.PG_CONNECT_TIMEOUT_SECONDS == 8; "
            "print(f'OK:{elapsed:.3f}')"
        )
        completed = subprocess.run(
            [sys.executable, "-c", script],
            cwd=str(BACKEND_DIR),
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        self.assertIn("OK:", completed.stdout)

    def test_postgres_connect_timeout_and_ddl_lock_timeouts_and_warning_resilience(self):
        executed = []
        pool_kwargs = {}

        class FakePool:
            def __init__(self, **kwargs):
                pool_kwargs.update(kwargs)

        class FakeCursor:
            def __init__(self):
                self._rows = []
                self.description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)
                self.description = []
                if "ENABLE ROW LEVEL SECURITY" in sql or "CREATE INDEX IF NOT EXISTS idx_users_upper_id" in sql:
                    raise RuntimeError("canceling statement due to lock timeout")
                if "information_schema.columns" in sql:
                    self._rows = []
                elif "information_schema.table_constraints" in sql:
                    self._rows = []
                elif "LIMIT 0" in sql:
                    self.description = [("college_id",), ("user_id",), ("timezone",), ("wing",)]
                    self._rows = []
                else:
                    self._rows = []

            def fetchone(self):
                return self._rows[0] if self._rows else None

            def fetchall(self):
                return list(self._rows)

            def close(self):
                pass

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                executed.append("COMMIT")

            def rollback(self):
                executed.append("ROLLBACK")

            def close(self):
                executed.append("CLOSE")

        fake_conn = FakeConn()
        mock_psycopg2 = MagicMock()
        mock_psycopg2.pool.ThreadedConnectionPool.side_effect = lambda **kw: FakePool(**kw)

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "DATABASE_URL", "postgres://user:pass@db.example.com:5432/postgres"),
            patch.object(main, "pg_pool", None),
            patch.object(main, "psycopg2", mock_psycopg2),
            patch.object(main, "RealDictCursor", object()),
        ):
            pool = main._ensure_pg_pool()
            self.assertIsNotNone(pool)
            self.assertEqual(pool_kwargs.get("connect_timeout"), 8)
            main.pg_pool = None

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=fake_conn),
            patch.object(main, "_DB_INITIALIZED", False),
            self.assertLogs(main.logger, level="WARNING") as captured_logs,
        ):
            main.init_db()

        self.assertIn("SET lock_timeout = '10s'", executed)
        self.assertIn("SET statement_timeout = '60s'", executed)
        lock_idx = executed.index("SET lock_timeout = '10s'")
        stmt_idx = executed.index("SET statement_timeout = '60s'")
        create_users_idx = next(i for i, q in enumerate(executed) if q.startswith("CREATE TABLE IF NOT EXISTS users"))
        self.assertLess(lock_idx, create_users_idx)
        self.assertLess(stmt_idx, create_users_idx)
        self.assertTrue(any("Non-critical startup DDL skipped" in msg for msg in captured_logs.output))

    def test_init_db_records_sanitized_non_critical_failure_and_completes(self):
        executed = []

        class FakeCursor:
            description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)
                if "SELECT broken startup ddl" in sql:
                    raise RuntimeError(
                        "connection failed for postgresql://alice:secret@db.example.com:5432/app"
                    )

            def fetchone(self):
                return None

            def fetchall(self):
                return []

            def close(self):
                pass

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                executed.append("COMMIT")

            def rollback(self):
                executed.append("ROLLBACK")

            def close(self):
                executed.append("CLOSE")

        def run_one_failing_non_critical_step(conn):
            self.assertFalse(
                main._exec_non_critical_ddl(
                    conn,
                    "SELECT broken startup ddl",
                    "test.non_critical_ddl",
                )
            )

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=FakeConn()),
            patch.object(main, "_run_init_db", side_effect=run_one_failing_non_critical_step),
            patch.object(main._attendance_v2_module, "_sync_v2_rls"),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            previous_attempts = main.DB_INIT_ATTEMPTS
            with self.assertLogs(main.logger, level="WARNING"):
                main.init_db()

            self.assertTrue(main._DB_INITIALIZED)
            self.assertEqual(main.DB_INIT_STAGE, "complete")
            self.assertEqual(main.DB_INIT_ATTEMPTS, previous_attempts + 1)
            self.assertIn("test.non_critical_ddl", main.DB_INIT_ERROR)
            self.assertIn("RuntimeError", main.DB_INIT_ERROR)
            self.assertNotIn("secret", main.DB_INIT_ERROR)
            self.assertNotIn("db.example.com", main.DB_INIT_ERROR)
            self.assertIn("ROLLBACK TO SAVEPOINT vidyut_non_critical_ddl", executed)

    def test_init_db_aborts_when_postgres_advisory_lock_times_out(self):
        executed = []

        class FakeCursor:
            description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)
                if "SELECT pg_advisory_xact_lock" in sql:
                    raise RuntimeError("canceling statement due to statement timeout")

            def fetchone(self):
                return None

            def fetchall(self):
                return []

            def close(self):
                pass

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                executed.append("COMMIT")

            def rollback(self):
                executed.append("ROLLBACK")

            def close(self):
                executed.append("CLOSE")

        run_init_db = MagicMock()
        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=FakeConn()),
            patch.object(main, "_run_init_db", run_init_db),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            with self.assertRaisesRegex(RuntimeError, "statement timeout"):
                main.init_db()

            self.assertFalse(main._DB_INITIALIZED)
            self.assertEqual(main.DB_INIT_STAGE, "failed:init_db_advisory_lock")
            self.assertIn("init_db_advisory_lock", main.DB_INIT_ERROR)
            self.assertFalse(run_init_db.called)
            self.assertNotIn("schema_migrations", main.DB_INIT_STAGE)

    def test_init_db_records_outer_exception_with_failing_stage(self):
        executed = []

        class FakeCursor:
            description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)

            def fetchone(self):
                return None

            def fetchall(self):
                return []

            def close(self):
                pass

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                executed.append("COMMIT")

            def rollback(self):
                executed.append("ROLLBACK")

            def close(self):
                executed.append("CLOSE")

        def fail_during_seed(_conn):
            main._set_db_init_stage("seed_hostel:Test Hostel")
            raise RuntimeError("seed failed")

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=FakeConn()),
            patch.object(main, "_run_init_db", side_effect=fail_during_seed),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            with self.assertRaisesRegex(RuntimeError, "seed failed"):
                main.init_db()

        self.assertEqual(main.DB_INIT_STAGE, "failed:seed_hostel:Test Hostel")
        self.assertIn("seed_hostel:Test Hostel: RuntimeError: seed failed", main.DB_INIT_ERROR)
        self.assertIn("ROLLBACK", executed)

    def test_init_db_current_schema_stamp_skips_migrations_immediately(self):
        executed = []

        class FakeCursor:
            description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)

            def fetchone(self):
                if "SELECT schema_version FROM vidyut_schema_state" in executed[-1]:
                    return {"schema_version": main._attendance_v2_module.SCHEMA_VERSION}
                return None

            def fetchall(self):
                return []

            def close(self):
                pass

        class FakeConn:
            def cursor(self):
                return FakeCursor()

            def commit(self):
                executed.append("COMMIT")

            def rollback(self):
                executed.append("ROLLBACK")

            def close(self):
                executed.append("CLOSE")

        run_init_db = MagicMock()
        sync_v2 = MagicMock()
        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=FakeConn()),
            patch.object(main, "_run_init_db", run_init_db),
            patch.object(main._attendance_v2_module, "_sync_v2_rls", sync_v2),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            started = time.monotonic()
            main.init_db()
            elapsed = time.monotonic() - started
            self.assertTrue(main._DB_INITIALIZED)

        self.assertLess(elapsed, 0.2)
        self.assertEqual(main.DB_INIT_STAGE, "complete")
        self.assertFalse(run_init_db.called)
        self.assertFalse(sync_v2.called)
        self.assertFalse(any("pg_advisory_xact_lock" in sql for sql in executed))
        self.assertTrue(any("CREATE TABLE IF NOT EXISTS vidyut_schema_state" in sql for sql in executed))

    def test_health_endpoint_responds_immediately_while_background_db_init_is_slow(self):
        gate = threading.Event()
        init_started = threading.Event()

        def slow_init():
            init_started.set()
            gate.wait(timeout=2.0)

        async def exercise_lifespan_and_health():
            started = time.monotonic()
            sent = []

            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}

            async def send(message):
                sent.append(message)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": "/api/health",
                "raw_path": b"/api/health",
                "query_string": b"",
                "headers": [(b"host", b"localhost:8000")],
                "client": ("127.0.0.1", 12345),
                "server": ("127.0.0.1", 8000),
            }

            async with main.app.router.lifespan_context(main.app):
                lifespan_elapsed = time.monotonic() - started
                await main.app(scope, receive, send)
                request_elapsed = time.monotonic() - started
                self.assertTrue(init_started.wait(timeout=1.0))
                gate.set()
                return lifespan_elapsed, request_elapsed, sent

        with (
            patch.object(main, "_DB_INITIALIZED", False),
            patch.object(main, "ensure_db_initialized", side_effect=slow_init),
        ):
            lifespan_elapsed, request_elapsed, sent = asyncio.run(exercise_lifespan_and_health())

        self.assertLess(lifespan_elapsed, 1.5)
        self.assertLess(request_elapsed, 1.5)
        start_msg = next(msg for msg in sent if msg["type"] == "http.response.start")
        body_msg = next(msg for msg in sent if msg["type"] == "http.response.body")
        self.assertEqual(start_msg["status"], 200)
        payload = json.loads(body_msg["body"].decode("utf-8"))
        self.assertEqual(payload["status"], "ok")
        self.assertIn("db_init_stage", payload)
        self.assertIn("db_init_error", payload)
        self.assertIn("db_init_attempts", payload)

    def test_init_db_restores_tenant_context_and_skips_redundant_postgres_ddl(self):
        executed = []
        active_college_id = ["SVNIT"]

        core_tables = {
            "users", "classroom_sessions", "classroom_attendance",
            "classroom_beacon_settings", "beacon_hardware_nodes", "departments",
            "clubs", "events", "complaints", "notices", "ads",
            "event_photo_albums", "student_profile_requests",
            "student_password_reset_requests", "tenants",
            "academic_year_rollovers", "hostels", "academic_config",
            "attendance_sessions", "attendance_records", "attendance_challenges",
            "attendance_logs", "warden_test_overrides", "leave_passes",
            "pass_scans", "webauthn_credentials", "webauthn_challenges",
            "push_subscriptions", "device_push_tokens", "notification_outbox",
            "rate_limit_buckets", "login_lockouts", "revoked_tokens",
            "security_audit_logs", "account_deletion_requests",
        }
        v2_tables = set(main._attendance_v2_module.TABLES.keys())
        tenant_key_columns = {
            "users": "user_id",
            "departments": "id",
            "clubs": "club_id",
            "events": "event_id",
            "complaints": "ticket_id",
            "notices": "notice_id",
            "ads": "ad_id",
            "event_photo_albums": "album_id",
            "student_profile_requests": "request_id",
            "student_password_reset_requests": "request_id",
            "attendance_sessions": "session_id",
            "attendance_records": "record_id",
            "attendance_challenges": "nonce",
            "attendance_logs": "log_id",
            "warden_test_overrides": "override_id",
            "leave_passes": "pass_id",
            "pass_scans": "scan_id",
            "webauthn_credentials": "credential_id",
            "webauthn_challenges": "challenge_id",
            "push_subscriptions": "endpoint",
            "device_push_tokens": "token_id",
            "notification_outbox": "notification_id",
            "hostels": "hostel_id",
            "academic_year_rollovers": "academic_year",
            "security_audit_logs": "log_id",
            "account_deletion_requests": "request_id",
            "classroom_sessions": "id",
            "classroom_attendance": "id",
            "beacon_hardware_nodes": "mac_address",
        }
        all_tables = core_tables | v2_tables
        global_tables = {"tenants", "rate_limit_buckets", "login_lockouts", "revoked_tokens"}
        tenant_tables = all_tables - global_tables

        existing_columns = {
            t: {"college_id": "NO"} for t in tenant_tables
        }
        existing_columns["tenants"] = {"college_id": "NO", "razorpay_customer_id": "NO", "timezone": "NO"}
        existing_columns["users"].update({
            col: "NO" for col in (
                "user_id", "division", "wing", "guardian_phone",
                "guardian_whatsapp_consent", "biometric_status",
                "biometric_cred_id", "device_hardware_id", "device_token_hash",
                "face_reference_encrypted", "face_embedding_encrypted",
                "face_embedding_model", "device_public_key", "face_enrolled_at",
                "enroll_window_until", "consent_withdrawn_at", "ble_roll_id",
                "managed_by", "password_reset_required",
                "attendance_report_email", "attendance_report_email_verified",
            )
        })
        existing_columns["hostels"].update({
            col: "NO" for col in (
                "attendance_start_time", "attendance_end_time",
                "attendance_test_mode", "geofence_latitude",
                "geofence_longitude", "geofence_radius_m",
                "geofence_max_accuracy_m", "wing_beacons_json",
            )
        })
        existing_columns["leave_passes"].update({
            col: "NO" for col in (
                "parent_phone", "reviewed_by", "review_remark", "student_name",
                "wing", "room", "phone", "leave_type", "reason", "from_date",
                "to_date", "days_count", "qr_token", "expected_return_time",
                "actual_return_at", "return_status", "return_beacon_id", "approved_by",
                "exit_scanned_at", "return_scanned_at",
            )
        })
        existing_columns["attendance_sessions"].update({
            col: "NO" for col in (
                "hostel_key", "session_date", "session_secret",
                "geofence_latitude", "geofence_longitude",
                "geofence_radius_m", "geofence_max_accuracy_m",
            )
        })
        existing_columns["attendance_records"]["exception_reason"] = "NO"
        existing_columns["complaints"]["wing"] = "NO"
        existing_columns["attendance_v2_beacons"].update({
            "beacon_code": "NO", "signing_secret_enc": "NO",
            "hostel_block": "NO", "wing_name": "NO",
        })
        existing_columns["attendance_v2_hostel_wing_members"]["hostel_block"] = "NO"
        existing_columns["attendance_v2_sessions"].update({
            "beacon_ids_json": "NO", "hostel_block": "NO", "department": "NO",
            "year": "NO", "division": "NO", "ble_nonce": "NO", "ble_nonce_expires_at": "NO",
        })
        existing_columns["attendance_v2_student_devices"]["ble_secret_enc"] = "NO"
        existing_columns["attendance_v2_student_devices"]["embedding_model"] = "NO"
        existing_columns["attendance_v2_enrollment_windows"]["campaign_id"] = "NO"

        existing_indexes = {f"idx_{t}_college_id" for t in tenant_tables} | {
            "idx_classroom_sessions_college_started", "idx_classroom_attendance_college_session",
            "idx_users_upper_id", "idx_users_lower_email", "idx_users_role_hostel",
            "idx_users_device_token_hash", "idx_complaints_student",
            "idx_complaints_hostel", "idx_complaints_cat", "idx_events_date_status",
            "idx_events_club", "idx_notices_status", "idx_event_albums_event",
            "idx_profile_requests_hostel_status", "idx_profile_requests_student_status",
            "idx_profile_requests_tenant_hostel_status", "idx_profile_requests_tenant_student_status",
            "idx_attendance_logs_hostel_date_student", "idx_leave_passes_student",
            "idx_leave_passes_hostel", "idx_attendance_expiry",
            "idx_attendance_hostel_status", "idx_attendance_hostel_history",
            "idx_attendance_student", "idx_webauthn_credentials_user",
            "idx_webauthn_challenges_user", "idx_complaints_college_created_at_desc",
            "idx_notices_college_created_at_desc", "idx_events_college_date_desc",
            "idx_leave_passes_college_created_at_desc",
            "idx_attendance_records_college_session_student",
            "idx_security_audit_logs_college_created_at_desc",
            "idx_users_college_role_user",
            "idx_attendance_v2_beacons_owner", "idx_attendance_v2_beacons_code",
            "idx_attendance_v2_courses_faculty", "idx_attendance_v2_enrollments_student",
            "idx_attendance_v2_wing_student", "idx_attendance_v2_sessions_expiry",
            "idx_attendance_v2_session_roster_student", "idx_attendance_v2_records_student",
            "idx_attendance_v2_staff_email", "idx_attendance_v2_report_email_expiry",
            "idx_attendance_v2_enrollment_campaigns_status",
            "idx_attendance_v2_enrollment_campaign_students",
            "idx_attendance_v2_single_open_enrollment_campaign",
            "idx_attendance_v2_student_devices_pubkey",
        }

        class SnapshotCursor:
            def __init__(self):
                self._rows = []
                self.description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)
                is_v2_query = "attendance_v2_%" in sql or (bool(params) and "attendance_v2_%" in params)
                self.description = []
                if "set_config('app.college_id'" in sql:
                    active_college_id[0] = params[0] if params else ""
                    self._rows = [{"set_config": active_college_id[0]}]
                elif sql.startswith("INSERT INTO tenants") or sql.startswith("INSERT INTO users"):
                    if not active_college_id[0]:
                        raise RuntimeError("new row violates row-level security policy")
                    self._rows = []
                elif "FROM information_schema.tables" in sql:
                    if is_v2_query:
                        self._rows = [{"table_name": t} for t in sorted(v2_tables)]
                    else:
                        self._rows = [{"table_name": t} for t in sorted(all_tables)]
                elif "FROM information_schema.columns" in sql:
                    source = v2_tables if is_v2_query else all_tables
                    self._rows = [
                        {"table_name": t, "column_name": c, "is_nullable": n}
                        for t in sorted(source)
                        for c, n in sorted(existing_columns.get(t, {}).items())
                    ]
                elif "FROM information_schema.table_constraints" in sql:
                    self._rows = [
                        {"table_name": t, "column_name": col}
                        for t in sorted(tenant_tables)
                        for col in ("college_id", tenant_key_columns.get(t, "id"))
                    ]
                elif "FROM pg_indexes" in sql:
                    self._rows = [{"indexname": idx} for idx in sorted(existing_indexes)]
                elif "FROM pg_class" in sql:
                    source = v2_tables if is_v2_query else all_tables
                    self._rows = [
                        {"relname": t, "relrowsecurity": True, "relforcerowsecurity": True}
                        for t in sorted(source)
                    ]
                elif "FROM pg_trigger" in sql:
                    source = v2_tables if is_v2_query else tenant_tables
                    self._rows = [
                        {"table_name": t, "trigger_name": f"{t}_set_college_id"}
                        for t in sorted(source)
                    ]
                elif "FROM pg_policies" in sql:
                    if is_v2_query:
                        self._rows = [
                            {"tablename": t, "policyname": f"{t}_tenant_isolation"}
                            for t in sorted(v2_tables)
                        ]
                    else:
                        self._rows = [
                            {"tablename": t, "policyname": f"{t}_tenant_isolation"}
                            for t in sorted(tenant_tables)
                        ] + [
                            {"tablename": t, "policyname": f"{t}_backend_only"}
                            for t in sorted(global_tables)
                        ]
                elif "FROM pg_proc" in sql:
                    self._rows = [{"?column?": 1}]
                elif "SELECT 1 FROM attendance_v2_beacons" in sql:
                    self._rows = [{"?column?": 1}]
                else:
                    self._rows = []

            def fetchone(self):
                return self._rows[0] if self._rows else None

            def fetchall(self):
                return list(self._rows)

            def close(self):
                pass

        class SnapshotConn:
            def cursor(self):
                return SnapshotCursor()

            def commit(self):
                executed.append("COMMIT")
                active_college_id[0] = ""

            def rollback(self):
                executed.append("ROLLBACK")
                active_college_id[0] = ""

            def close(self):
                executed.append("CLOSE")

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=SnapshotConn()),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            main.init_db()
            self.assertTrue(main._DB_INITIALIZED)

        self.assertIn("ALTER TABLE attendance_v2_beacons ADD COLUMN room_secret_enc TEXT NOT NULL DEFAULT ''", executed)
        self.assertIn("ALTER TABLE attendance_v2_sessions ADD COLUMN session_nonce TEXT NOT NULL DEFAULT ''", executed)
        self.assertIn(
            "UPDATE attendance_v2_beacons SET room_secret_enc = signing_secret_enc WHERE COALESCE(room_secret_enc, '') = '' AND COALESCE(signing_secret_enc, '') != ''",
            executed,
        )
        self.assertFalse(any("ENABLE ROW LEVEL SECURITY" in sql for sql in executed))
        self.assertFalse(any("DROP TRIGGER" in sql for sql in executed))
        self.assertFalse(any("DROP POLICY" in sql for sql in executed))
        self.assertFalse(any(
            sql.startswith("CREATE TABLE IF NOT EXISTS")
            and "vidyut_schema_state" not in sql
            for sql in executed
        ))

    def test_init_db_survives_lock_timeout_when_backfill_columns_not_yet_added(self):
        executed = []
        active_college_id = ["SVNIT"]
        v2_tables = set(main._attendance_v2_module.TABLES.keys())
        core_tables = {
            "users", "classroom_sessions", "classroom_attendance",
            "classroom_beacon_settings", "beacon_hardware_nodes", "departments",
            "clubs", "events", "complaints", "notices", "ads",
            "event_photo_albums", "student_profile_requests",
            "student_password_reset_requests", "tenants",
            "academic_year_rollovers", "hostels", "academic_config",
            "attendance_sessions", "attendance_records", "attendance_challenges",
            "attendance_logs", "warden_test_overrides", "leave_passes",
            "pass_scans", "webauthn_credentials", "webauthn_challenges",
            "push_subscriptions", "device_push_tokens", "notification_outbox",
            "rate_limit_buckets", "login_lockouts", "revoked_tokens",
            "security_audit_logs", "account_deletion_requests",
        }
        all_tables = core_tables | v2_tables
        global_tables = {"tenants", "rate_limit_buckets", "login_lockouts", "revoked_tokens"}
        tenant_tables = all_tables - global_tables
        tenant_key_columns = {
            "users": "user_id", "departments": "id", "clubs": "club_id",
            "events": "event_id", "complaints": "ticket_id", "notices": "notice_id",
            "ads": "ad_id", "event_photo_albums": "album_id",
            "student_profile_requests": "request_id", "student_password_reset_requests": "request_id",
            "attendance_sessions": "session_id", "attendance_records": "record_id",
            "attendance_challenges": "nonce", "attendance_logs": "log_id",
            "warden_test_overrides": "override_id", "leave_passes": "pass_id",
            "pass_scans": "scan_id", "webauthn_credentials": "credential_id",
            "webauthn_challenges": "challenge_id", "push_subscriptions": "endpoint",
            "device_push_tokens": "token_id", "notification_outbox": "notification_id",
            "hostels": "hostel_id", "academic_year_rollovers": "academic_year",
            "security_audit_logs": "log_id", "account_deletion_requests": "request_id",
            "classroom_sessions": "id", "classroom_attendance": "id",
            "beacon_hardware_nodes": "mac_address",
        }
        existing_columns = {t: {"college_id": "NO"} for t in tenant_tables}
        existing_columns["tenants"] = {"college_id": "NO", "razorpay_customer_id": "NO", "timezone": "NO"}
        existing_columns["users"].update({
            col: "NO" for col in (
                "user_id", "division", "wing", "guardian_phone", "guardian_whatsapp_consent",
                "biometric_status", "biometric_cred_id", "device_hardware_id", "device_token_hash",
                "face_reference_encrypted", "face_embedding_encrypted", "face_embedding_model",
                "device_public_key", "face_enrolled_at", "enroll_window_until", "consent_withdrawn_at",
                "password_reset_required", "attendance_report_email", "attendance_report_email_verified",
            )
        })
        existing_columns["attendance_v2_beacons"].update({
            "beacon_code": "NO", "signing_secret_enc": "NO", "hostel_block": "NO", "wing_name": "NO",
        })
        existing_columns["attendance_v2_sessions"].update({
            "beacon_ids_json": "NO", "hostel_block": "NO", "department": "NO",
            "year": "NO", "division": "NO", "ble_nonce": "NO", "ble_nonce_expires_at": "NO",
        })
        existing_columns["attendance_v2_student_devices"]["ble_secret_enc"] = "NO"
        existing_columns["attendance_v2_student_devices"]["embedding_model"] = "NO"
        existing_columns["attendance_v2_enrollment_windows"]["campaign_id"] = "NO"
        existing_columns["attendance_v2_hostel_wing_members"]["hostel_block"] = "NO"

        class LockedMigrationCursor:
            def __init__(self):
                self._rows = []
                self.description = []

            def execute(self, query, params=()):
                sql = " ".join(query.strip().split())
                executed.append(sql)
                is_v2_query = "attendance_v2_%" in sql or (bool(params) and "attendance_v2_%" in params)
                self.description = []
                if "ADD COLUMN ble_roll_id" in sql or "ADD COLUMN managed_by" in sql or "ADD COLUMN room_secret_enc" in sql:
                    raise RuntimeError("canceling statement due to lock timeout")
                if "WHERE COALESCE(room_secret_enc" in sql or "WHERE role = 'Student' AND (ble_roll_id" in sql:
                    raise AssertionError(f"Unsafe backfill executed without column: {sql}")
                if "set_config('app.college_id'" in sql:
                    active_college_id[0] = params[0] if params else ""
                    self._rows = [{"set_config": active_college_id[0]}]
                elif "FROM information_schema.tables" in sql:
                    source = v2_tables if is_v2_query else all_tables
                    self._rows = [{"table_name": t} for t in sorted(source)]
                elif "FROM information_schema.columns" in sql:
                    source = v2_tables if is_v2_query else all_tables
                    self._rows = [
                        {"table_name": t, "column_name": c, "is_nullable": n}
                        for t in sorted(source)
                        for c, n in sorted(existing_columns.get(t, {}).items())
                    ]
                elif "FROM information_schema.table_constraints" in sql:
                    self._rows = [
                        {"table_name": t, "column_name": col}
                        for t in sorted(tenant_tables)
                        for col in ("college_id", tenant_key_columns.get(t, "id"))
                    ]
                elif "FROM pg_indexes" in sql:
                    self._rows = []
                elif "FROM pg_class" in sql:
                    source = v2_tables if is_v2_query else all_tables
                    self._rows = [
                        {"relname": t, "relrowsecurity": True, "relforcerowsecurity": True}
                        for t in sorted(source)
                    ]
                elif "FROM pg_trigger" in sql:
                    source = v2_tables if is_v2_query else tenant_tables
                    self._rows = [
                        {"table_name": t, "trigger_name": f"{t}_set_college_id"}
                        for t in sorted(source)
                    ]
                elif "FROM pg_policies" in sql:
                    source = v2_tables if is_v2_query else tenant_tables
                    self._rows = [
                        {"tablename": t, "policyname": f"{t}_tenant_isolation"}
                        for t in sorted(source)
                    ] + ([] if is_v2_query else [
                        {"tablename": t, "policyname": f"{t}_backend_only"}
                        for t in sorted(global_tables)
                    ])
                elif "FROM pg_proc" in sql:
                    self._rows = [{"?column?": 1}]
                else:
                    self._rows = []

            def fetchone(self):
                return self._rows[0] if self._rows else None

            def fetchall(self):
                return list(self._rows)

            def close(self):
                pass

        class LockedMigrationConn:
            def cursor(self):
                return LockedMigrationCursor()

            def commit(self):
                executed.append("COMMIT")
                active_college_id[0] = ""

            def rollback(self):
                executed.append("ROLLBACK")
                active_college_id[0] = ""

            def close(self):
                executed.append("CLOSE")

        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=LockedMigrationConn()),
            patch.object(main, "_DB_INITIALIZED", False),
        ):
            main.init_db()
            self.assertTrue(main._DB_INITIALIZED)

        self.assertIn("ALTER TABLE attendance_v2_sessions ADD COLUMN session_nonce TEXT NOT NULL DEFAULT ''", executed)

    def test_row_value_helpers_handle_short_tuples_and_missing_keys_and_db_exec_empty_params(self):
        v2_module = main._attendance_v2_module
        self.assertEqual(main._row_field(("tbl",), "table_name", 0), "tbl")
        self.assertIsNone(main._row_field(("tbl",), "column_name", 1))
        self.assertEqual(main._row_field(("tbl",), "is_nullable", 2, "YES"), "YES")
        self.assertIsNone(main._row_field({"table_name": "tbl"}, "column_name", 1))
        self.assertEqual(v2_module._v2_row_value(("tbl",), "table_name", 0), "tbl")
        self.assertIsNone(v2_module._v2_row_value(("tbl",), "column_name", 1))
        self.assertFalse(v2_module._v2_row_value(("tbl",), "relrowsecurity", 1, False))
        self.assertIsNone(v2_module._v2_row_value({"relname": "tbl"}, "relrowsecurity", 1))

        recorded_calls = []

        class InspectCursor:
            def execute(self, query, params=None):
                recorded_calls.append((query, params))

        class InspectConn:
            def cursor(self):
                return InspectCursor()

        with patch.object(main, "USE_POSTGRES", True):
            main.db_exec(InspectConn(), "SELECT 1 WHERE x = ?", ())
            main.db_exec(InspectConn(), "SELECT table_name FROM t WHERE table_name LIKE ?", ("attendance_v2_%",))

        self.assertEqual(recorded_calls[0], ("SELECT 1 WHERE x = %s", None))
        self.assertEqual(
            recorded_calls[1],
            ("SELECT table_name FROM t WHERE table_name LIKE %s", ("attendance_v2_%",)),
        )

    def test_pg_and_v2_schema_snapshots_rollback_savepoint_and_return_none_on_error(self):
        executed = []
        v2_module = main._attendance_v2_module

        class FailingSnapshotCursor:
            description = []

            def execute(self, query, params=None):
                sql = " ".join(query.strip().split())
                executed.append((sql, params))
                self.description = []
                if "FROM information_schema.tables" in sql:
                    raise IndexError("tuple index out of range")
                if "LIMIT 0" in sql:
                    self.description = [("college_id",), ("user_id",), ("timezone",), ("wing",)]
                self._rows = []

            def fetchone(self):
                return self._rows[0] if self._rows else None

            def fetchall(self):
                return list(self._rows)

            def close(self):
                pass

        class FailingSnapshotConn:
            def cursor(self):
                return FailingSnapshotCursor()

            def commit(self):
                executed.append(("COMMIT", None))

            def rollback(self):
                executed.append(("ROLLBACK", None))

            def close(self):
                executed.append(("CLOSE", None))

        backend = {
            "USE_POSTGRES": True,
            "db_exec": main.db_exec,
            "ACTIVE_COLLEGE_ID": main.ACTIVE_COLLEGE_ID,
            "_set_db_init_stage": main._set_db_init_stage,
            "_record_db_init_error": main._record_db_init_error,
            "_sanitize_db_init_error": main._sanitize_db_init_error,
        }
        conn = FailingSnapshotConn()
        with patch.object(main, "USE_POSTGRES", True), self.assertLogs(main.logger, level="WARNING") as main_logs:
            self.assertIsNone(main._pg_schema_snapshot(conn))
        with patch.object(main, "USE_POSTGRES", True), self.assertLogs(v2_module.logger, level="WARNING") as v2_logs:
            self.assertIsNone(v2_module._v2_pg_schema_snapshot(conn, backend))

        sqls = [entry[0] for entry in executed]
        self.assertIn("ROLLBACK TO SAVEPOINT vidyut_pg_schema_snapshot", sqls)
        self.assertIn("ROLLBACK TO SAVEPOINT vidyut_v2_schema_snapshot", sqls)
        self.assertTrue(any("PostgreSQL schema snapshot skipped" in msg for msg in main_logs.output))
        self.assertTrue(any("Attendance-v2 schema snapshot skipped" in msg for msg in v2_logs.output))

        executed.clear()
        with (
            patch.object(main, "USE_POSTGRES", True),
            patch.object(main, "get_conn", return_value=FailingSnapshotConn()),
            patch.object(main, "_DB_INITIALIZED", False),
            patch.object(main, "DB_INIT_ERROR", None),
            self.assertLogs(main.logger, level="WARNING"),
        ):
            main.init_db()
            self.assertTrue(main._DB_INITIALIZED)
            self.assertEqual(main.DB_INIT_STAGE, "complete")

        fallback_sqls = [entry[0] for entry in executed]
        self.assertIn("ROLLBACK TO SAVEPOINT vidyut_pg_schema_snapshot", fallback_sqls)
        self.assertIn("ROLLBACK TO SAVEPOINT vidyut_v2_schema_snapshot", fallback_sqls)
        self.assertTrue(any(sql.startswith("CREATE TABLE IF NOT EXISTS users") for sql in fallback_sqls))
        self.assertTrue(any(sql.startswith("CREATE TABLE IF NOT EXISTS attendance_v2_beacons") for sql in fallback_sqls))


if __name__ == "__main__":
    unittest.main()
