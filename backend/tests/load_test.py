"""
Safe 3,000-Student Virtual Load Test for Vidyut OS (Locust)
===========================================================

WARNING — STAGING / DEDICATED TEST TENANT ONLY:
Never run this against live student records or svnitcampus.in!
This script refuses to start unless LOAD_TEST_BASE_URL and LOAD_TEST_COLLEGE_ID
explicitly point to a local/staging instance and a dedicated test tenant.

Usage (500 concurrent virtual users out of a 3,000-student pool):
  1. Install Locust into your backend venv (outside prod requirements):
       pip install locust
  2. Prepare a dedicated test tenant (e.g., TEST3K) with 3,000 synthetic students:
       LOAD_TEST_COLLEGE_ID=TEST3K
       LOAD_TEST_STUDENT_PREFIX=U26LOAD
       LOAD_TEST_PASSWORD=<staging-test-password>
  3. (Optional) Configure an active test ESP32 beacon for signed poll/batch tests:
       LOAD_TEST_BEACON_ID=BCN_TEST_01
       LOAD_TEST_BEACON_SECRET_HEX=<64-hex-char-secret>
       LOAD_TEST_SESSION_ID=<open-session-id>
       LOAD_TEST_SESSION_NONCE_HEX=<8-hex-char-nonce>
  4. Run headless load test (500 concurrent users, ramp 25/s, 3 minutes):
       set LOAD_TEST_BASE_URL=https://vidyut-staging.azurewebsites.net
       set LOAD_TEST_DOMAIN=staging-test.example.edu
       set LOAD_TEST_COLLEGE_ID=TEST3K
       locust -f backend/tests/load_test.py --headless -u 500 -r 25 -t 3m --host %LOAD_TEST_BASE_URL%
"""

import hashlib
import hmac
import os
import random
import time

try:
    from locust import HttpUser, between, events, task
    _HAS_LOCUST = True
except ImportError:
    _HAS_LOCUST = False

    class HttpUser:  # pragma: no cover - allows pytest collection without locust installed
        pass

    def between(min_wait, max_wait):
        return (min_wait, max_wait)

    def task(weight=1):
        def decorator(fn):
            return fn
        return decorator

    class _NoopEvent:
        @staticmethod
        def add_listener(fn):
            return fn

    class _NoopEvents:
        test_start = _NoopEvent()

    events = _NoopEvents()


BASE_URL = os.getenv("LOAD_TEST_BASE_URL", "").strip()
CAMPUS_DOMAIN = os.getenv("LOAD_TEST_DOMAIN", "staging-test.example.edu").strip()
COLLEGE_ID = os.getenv("LOAD_TEST_COLLEGE_ID", "").strip().upper()
STUDENT_PREFIX = os.getenv("LOAD_TEST_STUDENT_PREFIX", "U26LOAD").strip().upper()
STUDENT_POOL_SIZE = max(1, int(os.getenv("LOAD_TEST_STUDENT_COUNT", "3000")))
TEST_PASSWORD = os.getenv("LOAD_TEST_PASSWORD", "").strip()

BEACON_ID = os.getenv("LOAD_TEST_BEACON_ID", "").strip()
BEACON_SECRET_HEX = os.getenv("LOAD_TEST_BEACON_SECRET_HEX", "").strip()
SESSION_ID = os.getenv("LOAD_TEST_SESSION_ID", "").strip()
SESSION_NONCE_HEX = os.getenv("LOAD_TEST_SESSION_NONCE_HEX", "").strip()


@events.test_start.add_listener
def _validate_non_prod_target(environment, **_kwargs):
    target_host = (environment.host or BASE_URL or "").lower()
    if not target_host or "svnitcampus.in" in target_host or COLLEGE_ID in {"", "SVNIT"}:
        raise RuntimeError(
            "REFUSING TO RUN: Set a non-production --host / LOAD_TEST_BASE_URL and a dedicated "
            "LOAD_TEST_COLLEGE_ID (never 'SVNIT' or 'svnitcampus.in')."
        )


def _sign_esp32_poll(secret_bytes: bytes, beacon_id: str, timestamp: str) -> str:
    payload = f"POLL|{beacon_id}|{timestamp}".encode("utf-8")
    return hmac.new(secret_bytes, payload, hashlib.sha256).hexdigest()


class VirtualStudentUser(HttpUser):
    wait_time = between(1.5, 4.5)
    weight = 10

    def on_start(self):
        self.token = ""
        idx = random.randint(1, STUDENT_POOL_SIZE)
        self.roll_no = f"{STUDENT_PREFIX}{idx:04d}"
        if TEST_PASSWORD:
            res = self.client.post(
                "/api/auth/login",
                headers={"X-Campus-Domain": CAMPUS_DOMAIN},
                json={"username": self.roll_no, "password": TEST_PASSWORD},
                name="/api/auth/login",
            )
            if res.status_code == 200:
                self.token = (res.json() or {}).get("token", "")

    def _auth_headers(self):
        headers = {"X-Campus-Domain": CAMPUS_DOMAIN}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    @task(2)
    def fetch_public_tenant(self):
        self.client.get("/api/tenant", headers={"X-Campus-Domain": CAMPUS_DOMAIN}, name="/api/tenant")

    @task(4)
    def fetch_bootstrap(self):
        if not self.token:
            return
        self.client.get("/api/portal/bootstrap", headers=self._auth_headers(), name="/api/portal/bootstrap")

    @task(3)
    def fetch_events_and_notices(self):
        self.client.get("/api/unicore/events", headers=self._auth_headers(), name="/api/unicore/events")
        if self.token:
            self.client.get("/api/notices", headers=self._auth_headers(), name="/api/notices")

    @task(5)
    def poll_open_sessions(self):
        if not self.token:
            return
        self.client.get(
            "/api/attendance-v2/student/open-sessions",
            headers=self._auth_headers(),
            name="/api/attendance-v2/student/open-sessions",
        )


class VirtualEsp32Scanner(HttpUser):
    wait_time = between(3.0, 5.0)
    weight = 1

    @task(3)
    def poll_active_session(self):
        if not (BEACON_ID and BEACON_SECRET_HEX):
            return
        secret = bytes.fromhex(BEACON_SECRET_HEX)
        ts = str(int(time.time()))
        sig = _sign_esp32_poll(secret, BEACON_ID, ts)
        self.client.get(
            f"/api/attendance/esp32-active-session?beacon_id={BEACON_ID}",
            headers={
                "X-Campus-Domain": CAMPUS_DOMAIN,
                "X-Vidyut-Timestamp": ts,
                "X-Vidyut-Signature": sig,
            },
            name="/api/attendance/esp32-active-session",
        )

    @task(1)
    def upload_reverse_ble_batch(self):
        if not (BEACON_ID and BEACON_SECRET_HEX and SESSION_ID and SESSION_NONCE_HEX):
            return
        secret = bytes.fromhex(BEACON_SECRET_HEX)
        ts = str(int(time.time()))
        sample_roll_id = random.randint(100001, 100001 + STUDENT_POOL_SIZE)
        sightings = [
            {"roll_id": sample_roll_id, "rssi": -64, "token_prefix_hex": "00112233"}
        ]
        # Note: real ESP32 packet HMAC includes canonical payload signing; this staging
        # request exercises connection pooling, validation, and rate limits safely.
        self.client.post(
            "/api/attendance/esp32-batch",
            headers={"X-Campus-Domain": CAMPUS_DOMAIN},
            json={
                "beacon_id": BEACON_ID,
                "session_id": SESSION_ID,
                "session_nonce": SESSION_NONCE_HEX,
                "uploaded_at": int(ts),
                "sightings": sightings,
            },
            name="/api/attendance/esp32-batch",
        )
