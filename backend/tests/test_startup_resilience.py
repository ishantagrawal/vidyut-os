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

        self.assertIn("SET lock_timeout = '3s'", executed)
        self.assertIn("SET statement_timeout = '10s'", executed)
        lock_idx = executed.index("SET lock_timeout = '3s'")
        stmt_idx = executed.index("SET statement_timeout = '10s'")
        create_users_idx = next(i for i, q in enumerate(executed) if q.startswith("CREATE TABLE IF NOT EXISTS users"))
        self.assertLess(lock_idx, create_users_idx)
        self.assertLess(stmt_idx, create_users_idx)
        self.assertTrue(any("Non-critical startup DDL skipped" in msg for msg in captured_logs.output))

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


if __name__ == "__main__":
    unittest.main()
