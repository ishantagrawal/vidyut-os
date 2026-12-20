import os
import hmac
import hashlib
import base64
import asyncio
import csv
import contextvars
import ipaddress
import json
import logging
import math
import random
import re
import secrets
import sqlite3
import string
import threading
import time
import uuid
import zlib
import io
from io import BytesIO
from contextlib import asynccontextmanager
from functools import lru_cache
from html import escape as html_escape
from pathlib import Path
from datetime import datetime, time as datetime_time, timedelta, timezone
from typing import Any, Optional, List, Dict
from urllib.parse import urlencode, urlparse
from urllib.error import HTTPError, URLError
from urllib.request import Request as URLRequest, urlopen
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
try:
    from . import r2_storage
except ImportError:
    import r2_storage
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import (
    AuthenticatorAttachment,
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)
from fastapi import Body, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.exceptions import InvalidSignature
try:
    from botocore.exceptions import BotoCoreError
except ImportError:
    class BotoCoreError(Exception):
        pass

try:
    import psycopg2
    from psycopg2 import pool
    from psycopg2.extras import RealDictCursor
except ImportError:
    psycopg2 = None
    pool = None
    RealDictCursor = None

DB_INTEGRITY_ERRORS = (sqlite3.IntegrityError,)
if psycopg2 is not None:
    DB_INTEGRITY_ERRORS += (psycopg2.IntegrityError,)

_DB_INIT_LOCK = threading.Lock()
_DB_INIT_STATE_LOCK = threading.Lock()
_DB_INITIALIZED = False
_DB_INIT_RUNNING = False
_DB_INIT_LAST_TRIGGER = 0.0
DB_INIT_STAGE = "not_started"
DB_INIT_ERROR = None
DB_INIT_ATTEMPTS = 0


def _sanitize_db_init_error(exc: Exception) -> str:
    message = str(exc)
    message = re.sub(r"\b[a-z][a-z0-9+.-]*://[^\s'\"<>]+", "[redacted-uri]", message, flags=re.IGNORECASE)
    message = re.sub(
        r"(?i)\b(password|passwd|passfile|user|username|token|secret|credential)\s*(=|:)\s*"
        r"('[^']*'|\"[^\"]*\"|[^\s,;]+)",
        r"\1\2[redacted]",
        message,
    )
    message = " ".join(message.split())[:240]
    return f"{type(exc).__name__}: {message}"[:300]


def _set_db_init_stage(stage: str) -> None:
    global DB_INIT_STAGE
    with _DB_INIT_STATE_LOCK:
        DB_INIT_STAGE = stage


def _record_db_init_error(stage: str, exc: Exception, *, critical: bool = False) -> None:
    global DB_INIT_STAGE, DB_INIT_ERROR
    sanitized_error = f"{stage}: {_sanitize_db_init_error(exc)}"
    with _DB_INIT_STATE_LOCK:
        if DB_INIT_ERROR is None or critical:
            DB_INIT_ERROR = sanitized_error[:360]
        if critical:
            DB_INIT_STAGE = f"failed:{stage}"


def _run_scheduled_db_init() -> None:
    global _DB_INIT_RUNNING
    try:
        ensure_db_initialized()
    except Exception as exc:
        logger.warning("Scheduled database initialization failed: %s", _sanitize_db_init_error(exc))
    finally:
        with _DB_INIT_STATE_LOCK:
            _DB_INIT_RUNNING = False


def _maybe_schedule_db_init() -> None:
    global _DB_INIT_RUNNING, _DB_INIT_LAST_TRIGGER
    now = time.monotonic()
    with _DB_INIT_STATE_LOCK:
        if _DB_INITIALIZED or _DB_INIT_RUNNING or now - _DB_INIT_LAST_TRIGGER < 15:
            return
        _DB_INIT_LAST_TRIGGER = now
        _DB_INIT_RUNNING = True
    try:
        threading.Thread(target=_run_scheduled_db_init, name="db-init-retry", daemon=True).start()
    except Exception:
        with _DB_INIT_STATE_LOCK:
            _DB_INIT_RUNNING = False
        raise


async def _background_startup_init():
    retry_delays = (5, 10, 15, 20, 30, 30, 30, 60, 60)
    for attempt in range(len(retry_delays) + 1):
        try:
            await asyncio.to_thread(ensure_db_initialized)
            logger.info("Background startup database initialization completed.")
            return
        except Exception as exc:
            logger.warning(
                "Background startup database initialization attempt %s deferred (%s): %s",
                attempt + 1,
                type(exc).__name__,
                _sanitize_db_init_error(exc),
            )
            if attempt < len(retry_delays):
                await asyncio.sleep(retry_delays[attempt])


@asynccontextmanager
async def app_lifespan(application: FastAPI):
    init_task = asyncio.create_task(_background_startup_init())
    task = asyncio.create_task(attendance_expiry_worker())
    application.state.db_init_task = init_task
    application.state.attendance_expiry_task = task
    try:
        yield
    finally:
        for background_task in (init_task, task):
            background_task.cancel()
            try:
                await background_task
            except asyncio.CancelledError:
                pass


ENVIRONMENT = os.getenv("ENV", os.getenv("ENVIRONMENT", "development")).strip().lower()
IS_PRODUCTION = ENVIRONMENT == "production"
REQUIRED_PRODUCTION_ENV = ("DATABASE_URL", "FACE_ENCRYPTION_KEY", "BEACON_HMAC_SECRETS_JSON")
if IS_PRODUCTION:
    missing_environment = [name for name in REQUIRED_PRODUCTION_ENV if not os.getenv(name, "").strip()]
    if not (os.getenv("JWT_SECRET") or os.getenv("AUTH_SECRET")):
        missing_environment.append("JWT_SECRET (or AUTH_SECRET)")
    if missing_environment:
        raise RuntimeError(
            "Missing required production environment variables: "
            + ", ".join(missing_environment)
        )

app = FastAPI(
    title="svnitcampus - Production Backend",
    lifespan=app_lifespan,
    docs_url=None if IS_PRODUCTION else "/docs",
    redoc_url=None if IS_PRODUCTION else "/redoc",
    openapi_url=None if IS_PRODUCTION else "/openapi.json",
)
logger = logging.getLogger(__name__)

# Compress payloads > 500 bytes by ~80% for fast campus Wi-Fi transfer
app.add_middleware(GZipMiddleware, minimum_size=500)

AUTH_SECRET = (os.getenv("JWT_SECRET") or os.getenv("AUTH_SECRET") or "").strip()
if AUTH_SECRET and len(AUTH_SECRET) < 32:
    raise RuntimeError("AUTH_SECRET must contain at least 32 characters.")
if not AUTH_SECRET and IS_PRODUCTION:
    raise RuntimeError("AUTH_SECRET must be configured when DATABASE_URL is set.")
AUTH_SECRET = AUTH_SECRET or secrets.token_urlsafe(48)
CLASSROOM_BEACON_HMAC_SECRET = (
    os.getenv("CLASSROOM_BEACON_HMAC_SECRET", "").strip() or AUTH_SECRET
)
if len(CLASSROOM_BEACON_HMAC_SECRET) < 32:
    raise RuntimeError("CLASSROOM_BEACON_HMAC_SECRET must contain at least 32 characters.")
FACE_ENCRYPTION_KEY = os.getenv("FACE_ENCRYPTION_KEY", "").strip()
BEACON_HMAC_SECRETS_JSON = os.getenv("BEACON_HMAC_SECRETS_JSON", "").strip()
try:
    BEACON_HMAC_SECRETS = json.loads(BEACON_HMAC_SECRETS_JSON or "{}")
except json.JSONDecodeError as error:
    raise RuntimeError("BEACON_HMAC_SECRETS_JSON must be valid JSON.") from error
if not isinstance(BEACON_HMAC_SECRETS, dict):
    raise RuntimeError("BEACON_HMAC_SECRETS_JSON must be a JSON object.")
DEFAULT_ADMIN_PASS = ""
PASSWORD_HASH_PREFIX = "pbkdf2_sha256$"
PASSWORD_HASH_ITERATIONS = 600_000
PASSWORD_MIN_LENGTH = 12
TEMPORARY_PASSWORD_LENGTH = 10
FACE_EMBEDDING_MODEL_VERSION = "qualcomm-mobilefacenet-v0.67.0"
TENANT_MODULE_DEFAULTS = {
    "grievances": False,
    "mess_pulse": False,
    "event_radar": False,
    "gate_outpass": False,
    "attendance": False,
    "class_attendance": False,
    "hostel_attendance": False,
    "parent_alerts": False,
}
UNAVAILABLE_TENANT_MODULES = {"mess_pulse"}


def normalize_tenant_modules(modules):
    source = modules if isinstance(modules, dict) else {}
    return {
        module: module not in UNAVAILABLE_TENANT_MODULES and source.get(module) is True
        for module in TENANT_MODULE_DEFAULTS
    }


STAFF_LOGIN_ROLES = {
    "Dean",
    "Founder",
    "Faculty",
    "faculty",
    "admin",
    "Admin",
    "Warden",
    "ClubOrganizer",
    "Staff",
    "GateSecurity",
    "Gate Security",
    "Student",
    "StudentOnboarding",
    "BeaconManager",
}
PASSWORD_LOGIN_FAILURES: Dict[str, tuple] = {}
PASSWORD_LOGIN_FAILURES_LOCK = threading.Lock()

# RAM Cache for Bearer token user lookup (eliminates redundant DB hit on every API call)
_USER_AUTH_CACHE: Dict[tuple, tuple] = {}
_USER_AUTH_CACHE_LOCK = threading.Lock()
USER_CACHE_TTL = 60.0
ACTIVE_COLLEGE_ID = contextvars.ContextVar("active_college_id", default="SVNIT")
_TENANT_CACHE: Dict[str, tuple] = {}
_TENANT_DOMAIN_CACHE: Dict[str, tuple] = {}
_TENANT_CACHE_LOCK = threading.Lock()
TENANT_CACHE_TTL = 30.0


def _invalidate_tenant_cache(college_id: str) -> None:
    normalized_id = college_id.strip().upper()
    with _TENANT_CACHE_LOCK:
        _TENANT_CACHE.pop(normalized_id, None)
        stale_domains = [
            domain
            for domain, (_, cached_college_id) in _TENANT_DOMAIN_CACHE.items()
            if cached_college_id == normalized_id
        ]
        for domain in stale_domains:
            _TENANT_DOMAIN_CACHE.pop(domain, None)
    hot_cache = globals().get("_HOT_READ_CACHE")
    if hot_cache is not None:
        hot_cache.invalidate_prefix(("public_tenant", normalized_id))

CORS_ORIGINS_REQUIRED = (
    "https://svnitcampus.in",
    "https://www.svnitcampus.in",
    "https://localhost",
    "capacitor://localhost",
)
CORS_ORIGINS_DEFAULT = [
    *CORS_ORIGINS_REQUIRED,
    "https://api.svnitcampus.in",
    "https://direct-api.svnitcampus.in",
    "https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net",
    "https://vidyut-api-f4fwggave3epbgan.indiasouthcentral-01.azurewebsites.net",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]
_configured_cors_origins = os.getenv("CORS_ORIGINS", "").strip()
CORS_ORIGINS = (
    [origin.strip().rstrip("/") for origin in _configured_cors_origins.split(",") if origin.strip()]
    if _configured_cors_origins
    else list(CORS_ORIGINS_DEFAULT)
)
if IS_PRODUCTION and not _configured_cors_origins:
    raise RuntimeError("CORS_ORIGINS must be configured in production.")
if not CORS_ORIGINS:
    raise RuntimeError("CORS_ORIGINS must contain at least one origin.")
for _origin in CORS_ORIGINS:
    if _origin == "*":
        raise RuntimeError("Wildcard '*' is not allowed in CORS_ORIGINS.")
    _parsed_origin = urlparse(_origin)
    if (
        not _parsed_origin.scheme
        or not _parsed_origin.netloc
        or _parsed_origin.path not in ("", "/")
        or _parsed_origin.query
        or _parsed_origin.fragment
    ):
        raise RuntimeError(f"Invalid CORS origin: {_origin}")

for _required_origin in CORS_ORIGINS_REQUIRED:
    if _required_origin not in CORS_ORIGINS:
        CORS_ORIGINS.append(_required_origin)

CORS_ORIGIN_REGEX = (
    os.getenv("CORS_ORIGIN_REGEX", "").strip()
    or r"^https://[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:workers\.dev|pages\.dev|vercel\.app)$"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_origin_regex=CORS_ORIGIN_REGEX,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

RATE_LIMITS = {
    "/api/login": (10, 60),
    "/api/auth/login": (10, 60),
    "/api/auth/password-reset-requests": (5, 300),
    "/api/auth/password": (10, 300),
    "/api/auth/": (20, 60),
    "/api/biometric/register": (5, 300),
    "/api/attendance/enroll-biometric": (10, 300),
    "/api/attendance/verify-identity": (12, 60),
    "/api/leave/mark-return": (12, 60),
    "/api/attendance-v2/device/enrollment/complete": (10, 300),
    "/api/attendance-v2/check-in": (20, 60),
    "/api/dean/staff/csv": (10, 300),
    "/api/dean/students/csv": (10, 300),
    "/api/onboarding/students/csv": (10, 300),
    "/api/attendance-v2/admin/staff/csv": (10, 300),
}
_RATE_LIMIT_STATE = {}
_RATE_LIMIT_LOCK = threading.Lock()


def _normalize_ip_token(raw_value: str) -> str:
    candidate = str(raw_value or "").strip()
    if not candidate:
        return ""
    # Strip IPv4 :port if present (e.g. 203.0.113.10:54321)
    if candidate.count(":") == 1 and "." in candidate:
        candidate = candidate.split(":", 1)[0].strip()
    if candidate.startswith("[") and "]" in candidate:
        candidate = candidate[1:candidate.index("]")]
    return candidate if len(candidate) <= 64 else ""


def _valid_ip_address(raw_value: str) -> str:
    candidate = _normalize_ip_token(raw_value)
    if not candidate:
        return ""
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return ""


def _extract_client_ip(request: Optional[Request]) -> str:
    if request is None:
        return "unknown"
    cf_ip = _valid_ip_address(request.headers.get("cf-connecting-ip", ""))
    if cf_ip:
        return cf_ip
    azure_ip = _valid_ip_address(request.headers.get("x-azure-clientip", ""))
    if azure_ip:
        return azure_ip
    forwarded_for = request.headers.get("x-forwarded-for", "").strip()
    if forwarded_for:
        # Never trust the leftmost client-supplied X-Forwarded-For entry; take the
        # rightmost address appended by the platform proxy.
        hops = [_valid_ip_address(part) for part in forwarded_for.split(",")]
        hops = [hop for hop in hops if hop]
        if hops:
            return hops[-1]
    real_ip = _valid_ip_address(request.headers.get("x-real-ip", ""))
    if real_ip:
        return real_ip
    client_host = request.client.host if request.client and request.client.host else ""
    return _valid_ip_address(client_host) or client_host or "unknown"


def _rate_limit_rule_for_path(path: str):
    if path.startswith("/api/attendance/sessions/") and (
        path.endswith("/ios-ble-token") or path.endswith("/android-ble-nonce")
    ):
        return "/api/attendance/sessions/ble-token", (20, 60)
    if path.startswith("/api/attendance-v2/courses/") and path.endswith("/students/csv"):
        return "/api/attendance-v2/courses/students/csv", (10, 300)
    for prefix, config in RATE_LIMITS.items():
        if path.startswith(prefix):
            return prefix, config
    return None, None


def _check_shared_rate_limit(bucket_key: str, limit: int, window: int) -> bool:
    now = time.time()
    try:
        conn = get_conn()
    except Exception:
        return True
    try:
        if USE_POSTGRES:
            row = db_exec(
                conn,
                """
                INSERT INTO rate_limit_buckets (bucket_key, window_start, count)
                VALUES (?, ?, 1)
                ON CONFLICT (bucket_key) DO UPDATE SET
                    count = CASE
                        WHEN rate_limit_buckets.window_start + ? <= ? THEN 1
                        ELSE rate_limit_buckets.count + 1
                    END,
                    window_start = CASE
                        WHEN rate_limit_buckets.window_start + ? <= ? THEN ?
                        ELSE rate_limit_buckets.window_start
                    END
                RETURNING count
                """,
                (bucket_key, now, window, now, window, now, now),
            ).fetchone()
            conn.commit()
            return int(row["count"]) <= limit if row else True
        row = db_exec(
            conn,
            "SELECT window_start, count FROM rate_limit_buckets WHERE bucket_key = ?",
            (bucket_key,),
        ).fetchone()
        if not row or float(row["window_start"]) + window <= now:
            db_exec(
                conn,
                """
                INSERT INTO rate_limit_buckets (bucket_key, window_start, count)
                VALUES (?, ?, 1)
                ON CONFLICT (bucket_key) DO UPDATE SET window_start = excluded.window_start, count = 1
                """,
                (bucket_key, now),
            )
            conn.commit()
            return True
        new_count = int(row["count"]) + 1
        db_exec(
            conn,
            "UPDATE rate_limit_buckets SET count = ? WHERE bucket_key = ?",
            (new_count, bucket_key),
        )
        conn.commit()
        return new_count <= limit
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        return True
    finally:
        conn.close()


@app.middleware("http")
async def rate_limit_sensitive_routes(request: Request, call_next):
    rule_key, limit_config = _rate_limit_rule_for_path(request.url.path)
    if limit_config and request.method != "OPTIONS":
        limit, window = limit_config
        client_ip = _extract_client_ip(request)
        identity = f"ip:{client_ip}"
        if not request.url.path.startswith("/api/auth/"):
            authorization = request.headers.get("authorization", "")
            scheme, _, token = authorization.partition(" ")
            claims = verify_session_token(token) if scheme.lower() == "bearer" and token else None
            if claims:
                identity = f"user:{claims[1]}:{claims[0]}"
        bucket_key = hashlib.sha256(f"{rule_key}:{identity}".encode("utf-8")).hexdigest()
        allowed = await asyncio.to_thread(_check_shared_rate_limit, bucket_key, limit, window)
        if not allowed:
            return JSONResponse(status_code=429, content={"detail": "Too many requests. Try again later."})
    return await call_next(request)

DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
DB_FILE = os.getenv("DB_FILE", "hms.db")
USE_POSTGRES = bool(DATABASE_URL and psycopg2 is not None)

# =====================================================================
# PERSISTENT POSTGRESQL CONNECTION POOL & DROP-IN WRAPPER
# =====================================================================
PG_POOL_SIZE = 8
PG_POOL_MAX_OVERFLOW = 12
PG_POOL_RECYCLE_SECONDS = 240
PG_CONNECT_TIMEOUT_SECONDS = 8
_PG_CONN_CREATED_AT: Dict[int, float] = {}
_PG_POOL_LOCK = threading.Lock()
_PG_POOL_INIT_LOCK = threading.Lock()
pg_pool = None


def _mark_pg_conn_created(raw_conn) -> None:
    if raw_conn is None:
        return
    with _PG_POOL_LOCK:
        _PG_CONN_CREATED_AT.setdefault(id(raw_conn), time.monotonic())


def _is_pg_conn_expired(raw_conn) -> bool:
    if raw_conn is None:
        return True
    now = time.monotonic()
    with _PG_POOL_LOCK:
        created_at = _PG_CONN_CREATED_AT.get(id(raw_conn))
        if created_at is None:
            _PG_CONN_CREATED_AT[id(raw_conn)] = now
            return False
        return (now - created_at) >= PG_POOL_RECYCLE_SECONDS


def _forget_pg_conn(raw_conn) -> None:
    if raw_conn is None:
        return
    with _PG_POOL_LOCK:
        _PG_CONN_CREATED_AT.pop(id(raw_conn), None)


def _discard_pg_conn(connection_pool, raw_conn) -> None:
    if raw_conn is None:
        return
    _forget_pg_conn(raw_conn)
    if connection_pool is not None:
        try:
            connection_pool.putconn(raw_conn, close=True)
            return
        except Exception:
            pass
    try:
        raw_conn.close()
    except Exception:
        pass


def _normalize_postgres_url(raw_url: str) -> str:
    if raw_url.startswith("postgres://"):
        return raw_url.replace("postgres://", "postgresql://", 1)
    return raw_url


def _sqlite_journal_mode(db_file: str) -> str:
    db_path = str(db_file).replace("\\", "/")
    if not db_path.startswith("/"):
        db_path = f"{os.getcwd().replace(os.sep, '/')}/{db_path}"
    return "DELETE" if db_path.startswith("/home/") else "WAL"


def _ensure_pg_pool():
    global pg_pool
    if not USE_POSTGRES or pg_pool is not None:
        return pg_pool
    with _PG_POOL_INIT_LOCK:
        if pg_pool is not None:
            return pg_pool
        _db_url = _normalize_postgres_url(DATABASE_URL)
        try:
            pg_pool = psycopg2.pool.ThreadedConnectionPool(
                minconn=1,
                maxconn=PG_POOL_SIZE + PG_POOL_MAX_OVERFLOW,
                dsn=_db_url,
                cursor_factory=RealDictCursor,
                connect_timeout=PG_CONNECT_TIMEOUT_SECONDS,
                keepalives=1,
                keepalives_idle=15,
                keepalives_interval=5,
                keepalives_count=3,
            )
            logger.info(
                "PostgreSQL ThreadedConnectionPool initialized (1-%s connections, connect_timeout=%ss, pre-ping + 240s recycle)",
                PG_POOL_SIZE + PG_POOL_MAX_OVERFLOW,
                PG_CONNECT_TIMEOUT_SECONDS,
            )
        except Exception as e:
            logger.warning("Connection pool init fallback (%s)", type(e).__name__)
            pg_pool = None
        return pg_pool


class PooledConnection:
    """
    Wraps a pooled psycopg2 connection so calling conn.close() returns
    the connection to the pool in 0ms instead of closing the socket.
    """
    def __init__(self, raw_conn, connection_pool):
        self._conn = raw_conn
        self._pool = connection_pool
        self._closed = False
        _mark_pg_conn_created(raw_conn)

    def cursor(self, *args, **kwargs):
        return self._conn.cursor(*args, **kwargs)

    def commit(self):
        return self._conn.commit()

    def rollback(self):
        return self._conn.rollback()

    def close(self):
        if not self._closed and self._conn is not None:
            self._closed = True
            if getattr(self._conn, "closed", 0) != 0 or _is_pg_conn_expired(self._conn):
                _discard_pg_conn(self._pool, self._conn)
                return
            try:
                self._conn.rollback()
                self._pool.putconn(self._conn)
            except Exception:
                _discard_pg_conn(self._pool, self._conn)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if exc_type:
            self.rollback()
        self.close()

    def __getattr__(self, name):
        return getattr(self._conn, name)


def get_conn():
    if USE_POSTGRES:
        active_pool = pg_pool if pg_pool is not None else _ensure_pg_pool()
        if active_pool is not None:
            for _attempt in range(3):
                raw_conn = None
                try:
                    raw_conn = active_pool.getconn()
                    if getattr(raw_conn, "closed", 0) != 0 or _is_pg_conn_expired(raw_conn):
                        _discard_pg_conn(active_pool, raw_conn)
                        raw_conn = None
                        continue
                    cursor = raw_conn.cursor()
                    cursor.execute(
                        "SELECT 1 AS alive, set_config('app.college_id', %s, true) AS active_college_id",
                        (ACTIVE_COLLEGE_ID.get(),),
                    )
                    cursor.close()
                    return PooledConnection(raw_conn, active_pool)
                except Exception as e:
                    _discard_pg_conn(active_pool, raw_conn)
                    logger.warning("Pooled database pre-ping failed; replacing connection: %s", e)
        url = _normalize_postgres_url(DATABASE_URL)
        raw_conn = psycopg2.connect(
            url,
            cursor_factory=RealDictCursor,
            connect_timeout=PG_CONNECT_TIMEOUT_SECONDS,
            keepalives=1,
            keepalives_idle=15,
            keepalives_interval=5,
            keepalives_count=3,
        )
        cursor = raw_conn.cursor()
        cursor.execute(
            "SELECT set_config('app.college_id', %s, true)",
            (ACTIVE_COLLEGE_ID.get(),),
        )
        cursor.close()
        return raw_conn

    # Keep SQLite off WAL on App Service's shared /home storage.
    conn = sqlite3.connect(DB_FILE, check_same_thread=False, timeout=20.0)
    conn.row_factory = sqlite3.Row
    journal_mode = _sqlite_journal_mode(DB_FILE)
    conn.execute("PRAGMA busy_timeout=10000;")
    conn.execute(f"PRAGMA journal_mode={journal_mode};")
    conn.execute(f"PRAGMA synchronous={'FULL' if journal_mode == 'DELETE' else 'NORMAL'};")
    conn.execute("PRAGMA cache_size=-64000;")
    return conn


def db_exec(conn, query: str, params: tuple = ()):
    cur = conn.cursor()
    if USE_POSTGRES:
        query = query.replace("?", "%s")
        cur.execute(query, params or None)
    else:
        cur.execute(query, params)
    return cur


def db_fetchone(conn, query: str, params: tuple = ()):
    cursor = db_exec(conn, query, params)
    try:
        return cursor.fetchone()
    finally:
        cursor.close()


def invalidate_user_cache(user_id: Optional[str] = None):
    with _USER_AUTH_CACHE_LOCK:
        if user_id:
            uid = user_id.strip().upper()
            keys = [key for key in _USER_AUTH_CACHE if key[1] == uid]
            for key in keys:
                _USER_AUTH_CACHE.pop(key, None)
        else:
            _USER_AUTH_CACHE.clear()


def create_session_token(
    user_id: str,
    college_id: Optional[str] = None,
    password_hash: Optional[str] = None,
) -> str:
    exp = int(time.time()) + 86400 * 7
    college = (college_id or ACTIVE_COLLEGE_ID.get()).upper()
    if password_hash is None:
        payload = f"{user_id.upper()}:{college}:{exp}"
    else:
        fingerprint = hmac.new(
            AUTH_SECRET.encode(), password_hash.encode(), hashlib.sha256
        ).hexdigest()
        payload = f"{user_id.upper()}:{college}:{fingerprint}:{exp}"
    sig = hmac.new(AUTH_SECRET.encode(), payload.encode(), hashlib.sha256).hexdigest()
    raw = f"{payload}:{sig}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def verify_session_token(token: str) -> Optional[tuple]:
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        parts = raw.split(":")
        if len(parts) == 3:
            user_id, exp_str, sig = parts
            college_id = "SVNIT"
            payload = f"{user_id}:{exp_str}"
            password_fingerprint = None
        elif len(parts) == 4:
            user_id, college_id, exp_str, sig = parts
            payload = f"{user_id}:{college_id}:{exp_str}"
            password_fingerprint = None
        elif len(parts) == 5:
            user_id, college_id, password_fingerprint, exp_str, sig = parts
            payload = f"{user_id}:{college_id}:{password_fingerprint}:{exp_str}"
        else:
            return None
        if int(exp_str) < int(time.time()):
            return None
        expected_sig = hmac.new(
            AUTH_SECRET.encode(), payload.encode(), hashlib.sha256
        ).hexdigest()
        if hmac.compare_digest(sig, expected_sig):
            return user_id.upper(), college_id.upper(), password_fingerprint
    except Exception:
        return None
    return None


def _hash_password_value(password: str) -> str:
    salt = secrets.token_bytes(16)
    derived = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, PASSWORD_HASH_ITERATIONS
    )
    return (
        f"{PASSWORD_HASH_PREFIX}{PASSWORD_HASH_ITERATIONS}$"
        f"{base64.urlsafe_b64encode(salt).decode()}$"
        f"{base64.urlsafe_b64encode(derived).decode()}"
    )


def hash_password(password: str) -> str:
    if not isinstance(password, str) or not PASSWORD_MIN_LENGTH <= len(password) <= 128:
        raise HTTPException(status_code=400, detail="Passwords must be between 12 and 128 characters.")
    return _hash_password_value(password)


def hash_temporary_password(password: str) -> str:
    if not isinstance(password, str) or len(password) != TEMPORARY_PASSWORD_LENGTH:
        raise HTTPException(
            status_code=400,
            detail=f"Temporary passwords must be exactly {TEMPORARY_PASSWORD_LENGTH} characters.",
        )
    return _hash_password_value(password)


def generate_temporary_password() -> str:
    alphabet = string.ascii_letters + string.digits
    characters = [
        secrets.choice(string.ascii_lowercase),
        secrets.choice(string.ascii_uppercase),
        secrets.choice(string.digits),
    ]
    characters.extend(
        secrets.choice(alphabet)
        for _ in range(TEMPORARY_PASSWORD_LENGTH - len(characters))
    )
    for index in range(len(characters) - 1, 0, -1):
        swap_index = secrets.randbelow(index + 1)
        characters[index], characters[swap_index] = characters[swap_index], characters[index]
    return "".join(characters)


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        prefix, iterations_text, salt_text, expected_text = stored_hash.split("$", 3)
        iterations = int(iterations_text)
        if prefix != "pbkdf2_sha256" or not 100_000 <= iterations <= 1_000_000:
            return False
        salt = base64.urlsafe_b64decode(salt_text.encode())
        expected = base64.urlsafe_b64decode(expected_text.encode())
        actual = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt, iterations
        )
        return hmac.compare_digest(actual, expected)
    except (AttributeError, TypeError, ValueError):
        return False


def password_login_key(request: Request, username: str) -> str:
    client_ip = _extract_client_ip(request)
    value = f"{ACTIVE_COLLEGE_ID.get()}:{client_ip}:{username.upper()}"
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _recover_conn_after_error(conn, owns_conn: bool) -> None:
    try:
        conn.rollback()
        if not owns_conn:
            _apply_postgres_session_context(conn)
    except Exception:
        pass


def password_login_retry_after(key: str, conn=None) -> int:
    now = time.time()
    owns_conn = conn is None
    if owns_conn:
        try:
            conn = get_conn()
        except Exception:
            return 0
    try:
        row = db_exec(
            conn,
            "SELECT failures, blocked_until, last_attempt FROM login_lockouts WHERE lockout_key = ?",
            (key,),
        ).fetchone()
        if not row:
            return 0
        if now - float(row["last_attempt"] or 0) >= 15 * 60:
            db_exec(conn, "DELETE FROM login_lockouts WHERE lockout_key = ?", (key,))
            if owns_conn:
                conn.commit()
            return 0
        blocked_until = float(row["blocked_until"] or 0)
        if blocked_until > now:
            return max(1, int(blocked_until - now))
        return 0
    except Exception:
        _recover_conn_after_error(conn, owns_conn)
        return 0
    finally:
        if owns_conn:
            conn.close()


def record_password_login_failure(key: str, conn=None) -> int:
    now = time.time()
    owns_conn = conn is None
    if owns_conn:
        try:
            conn = get_conn()
        except Exception:
            return 0
    try:
        row = db_exec(
            conn,
            "SELECT failures, blocked_until, last_attempt FROM login_lockouts WHERE lockout_key = ?",
            (key,),
        ).fetchone()
        failures = int(row["failures"] or 0) if row else 0
        last_attempt = float(row["last_attempt"] or 0) if row else now
        if row and now - last_attempt >= 15 * 60:
            failures = 0
        failures += 1
        blocked_until = now + 15 * 60 if failures >= 8 else 0.0
        db_exec(
            conn,
            """
            INSERT INTO login_lockouts (lockout_key, failures, blocked_until, last_attempt)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (lockout_key) DO UPDATE SET
                failures = excluded.failures,
                blocked_until = excluded.blocked_until,
                last_attempt = excluded.last_attempt
            """,
            (key, failures, blocked_until, now),
        )
        db_exec(conn, "DELETE FROM login_lockouts WHERE last_attempt < ?", (now - 15 * 60,))
        if owns_conn:
            conn.commit()
        return max(1, int(blocked_until - now)) if blocked_until > now else 0
    except Exception:
        _recover_conn_after_error(conn, owns_conn)
        return 0
    finally:
        if owns_conn:
            conn.close()


def clear_password_login_failures(key: str, conn=None):
    owns_conn = conn is None
    if owns_conn:
        try:
            conn = get_conn()
        except Exception:
            return
    try:
        db_exec(conn, "DELETE FROM login_lockouts WHERE lockout_key = ?", (key,))
        if owns_conn:
            conn.commit()
    except Exception:
        _recover_conn_after_error(conn, owns_conn)
    finally:
        if owns_conn:
            conn.close()


_SENSITIVE_USER_COLUMNS = frozenset(
    {
        "password",
        "dob",
        "face_reference_encrypted",
        "face_embedding_encrypted",
        "device_token_hash",
        "device_public_key",
        "biometric_cred_id",
        "device_hardware_id",
    }
)


def compute_ble_roll_id(roll_number: object = "", explicit_ble_roll_id: object = None) -> int:
    if explicit_ble_roll_id is not None and not isinstance(explicit_ble_roll_id, bool):
        raw_explicit = str(explicit_ble_roll_id).strip()
        if raw_explicit.isascii() and raw_explicit.isdigit():
            val = int(raw_explicit, 10)
            if 1 <= val <= 0xFFFFFFFF:
                return val
    normalized = str(roll_number or "").strip().upper()
    if not normalized:
        return 0
    if normalized.isascii() and normalized.isdigit():
        val = int(normalized, 10)
        if 1 <= val <= 0xFFFFFFFF:
            return val
    return (zlib.crc32(normalized.encode("utf-8")) & 0xFFFFFFFF) or 1


class _TTLCache:
    def __init__(self, maxsize: int = 512):
        self._lock = threading.Lock()
        self._data: Dict[object, tuple] = {}
        self._maxsize = maxsize

    def get(self, key: object):
        now = time.monotonic()
        with self._lock:
            entry = self._data.get(key)
            if not entry:
                return None
            expires_at, value = entry
            if expires_at <= now:
                self._data.pop(key, None)
                return None
            return value

    def set(self, key: object, value, ttl_seconds: float):
        now = time.monotonic()
        with self._lock:
            if len(self._data) >= self._maxsize and key not in self._data:
                expired = [k for k, (exp, _) in self._data.items() if exp <= now]
                for k in expired:
                    self._data.pop(k, None)
                if len(self._data) >= self._maxsize:
                    self._data.pop(next(iter(self._data)), None)
            self._data[key] = (now + ttl_seconds, value)

    def invalidate_prefix(self, *prefix_parts: object):
        with self._lock:
            if not prefix_parts or prefix_parts == (None,):
                self._data.clear()
                return
            if len(prefix_parts) == 1 and isinstance(prefix_parts[0], tuple):
                prefix_parts = prefix_parts[0]
            n = len(prefix_parts)
            doomed = [
                k for k in self._data
                if (len(prefix_parts) == 1 and k == prefix_parts[0])
                or (isinstance(k, tuple) and len(k) >= n and k[:n] == prefix_parts)
            ]
            for k in doomed:
                self._data.pop(k, None)


_HOT_READ_CACHE = _TTLCache(maxsize=1024)


def _sanitize_user_dict(row) -> dict:
    raw = dict(row)
    sanitized = {
        key: value
        for key, value in raw.items()
        if key not in _SENSITIVE_USER_COLUMNS
    }
    sanitized["has_face_reference"] = bool(raw.get("face_reference_encrypted"))
    sanitized["has_face_embedding"] = bool(raw.get("face_embedding_encrypted"))
    sanitized["has_device_bound"] = bool(
        raw.get("device_token_hash")
        or raw.get("biometric_cred_id")
        or raw.get("device_public_key")
    )
    if str(raw.get("role") or "").strip().casefold() == "student":
        roll_id = compute_ble_roll_id(
            raw.get("roll_number") or raw.get("roll_no") or raw.get("user_id"),
            raw.get("ble_roll_id") or raw.get("roll_id"),
        )
        if roll_id:
            sanitized["roll_id"] = roll_id
            sanitized["ble_roll_id"] = roll_id
    return sanitized


def _is_valid_https_url(value: str) -> bool:
    try:
        parsed = urlparse((value or "").strip())
        return (
            parsed.scheme == "https"
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None
            and (parsed.port is None or 1 <= parsed.port <= 65535)
        )
    except ValueError:
        return False


def _require_roles(request: Optional[Request], *roles: str) -> dict:
    account = getattr(getattr(request, "state", None), "user", None)
    if not account:
        raise HTTPException(status_code=401, detail="Please sign in to continue.")
    allowed = {role.casefold() for role in roles}
    if str(account.get("role") or "").strip().casefold() not in allowed:
        raise HTTPException(status_code=403, detail="You are not authorized to perform this action.")
    return account


def _record_security_audit(
    conn,
    event_type: str,
    actor_id: str,
    target_id: str = "",
    client_ip: str = "",
    details: str = "",
) -> None:
    college_id = ACTIVE_COLLEGE_ID.get()
    if not college_id or college_id == "*":
        college_id = "SYSTEM"
    try:
        db_exec(
            conn,
            """
            INSERT INTO security_audit_logs
                (college_id, log_id, event_type, actor_id, target_id, client_ip, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                college_id,
                f"SEC-{uuid.uuid4().hex[:16].upper()}",
                event_type[:64],
                str(actor_id or "")[:64],
                str(target_id or "")[:64],
                str(client_ip or "")[:64],
                str(details or "")[:300],
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        )
    except Exception:
        logger.warning("Could not write security audit log for %s", event_type)


def upsert_user(conn, u: tuple):
    if USE_POSTGRES:
        db_exec(
            conn,
            """
            INSERT INTO users (user_id, password, full_name, role, authority_title, institute_id, hostel_block, year, room, phone, email, department, dob, wing, college_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT (college_id, user_id) DO UPDATE SET
                password = CASE
                    WHEN EXCLUDED.password = '' THEN users.password
                    ELSE EXCLUDED.password
                END,
                full_name = EXCLUDED.full_name,
                role = EXCLUDED.role,
                authority_title = EXCLUDED.authority_title,
                hostel_block = EXCLUDED.hostel_block,
                phone = EXCLUDED.phone,
                email = EXCLUDED.email,
                department = EXCLUDED.department
            """,
            (*u, ACTIVE_COLLEGE_ID.get()),
        )
    else:
        existing = db_exec(
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), u[0].upper()),
        ).fetchone()
        if existing:
            db_exec(
                conn,
                """
                UPDATE users SET
                    password = CASE WHEN ? = '' THEN password ELSE ? END,
                    full_name = ?, role = ?, authority_title = ?, hostel_block = ?, phone = ?, email = ?, department = ?
                WHERE college_id = ? AND UPPER(user_id) = ?
                """,
                (u[1], u[1], u[2], u[3], u[4], u[6], u[9], u[10], u[11], ACTIVE_COLLEGE_ID.get(), u[0].upper()),
            )
        else:
            db_exec(
                conn,
                """
                INSERT INTO users (user_id, password, full_name, role, authority_title, institute_id, hostel_block, year, room, phone, email, department, dob, wing, college_id)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (*u, ACTIVE_COLLEGE_ID.get()),
            )
    invalidate_user_cache(u[0])


def upsert_club(conn, c: tuple):
    if USE_POSTGRES:
        db_exec(
            conn,
            """
            INSERT INTO clubs (club_id, name, mission, faculty_advisor, head_coordinator, extra_dean_info, banner_url, logo_url, members, gallery)
            VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT (college_id, club_id) DO UPDATE SET
                name = EXCLUDED.name,
                mission = EXCLUDED.mission,
                faculty_advisor = CASE WHEN clubs.faculty_advisor IS NULL OR clubs.faculty_advisor = '' THEN EXCLUDED.faculty_advisor ELSE clubs.faculty_advisor END,
                head_coordinator = CASE WHEN clubs.head_coordinator IS NULL OR clubs.head_coordinator = '' THEN EXCLUDED.head_coordinator ELSE clubs.head_coordinator END
            """,
            c,
        )
    else:
        existing = db_exec(conn, "SELECT club_id FROM clubs WHERE UPPER(club_id) = ?", (c[0].upper(),)).fetchone()
        if not existing:
            db_exec(
                conn,
                """
                INSERT INTO clubs
                    (club_id, name, mission, faculty_advisor, head_coordinator, extra_dean_info, banner_url, logo_url, members, gallery)
                VALUES (?,?,?,?,?,?,?,?,?,?)
                """,
                c,
            )
        else:
            db_exec(
                conn,
                "UPDATE clubs SET name = ?, mission = ?, faculty_advisor = ?, head_coordinator = ? WHERE UPPER(club_id) = ?",
                (c[1], c[2], c[3], c[4], c[0].upper()),
            )


def _row_field(row, key: str, index: int = 0, default=None):
    if row is None:
        return default
    if isinstance(row, dict) or hasattr(row, "get"):
        if key in row:
            return row[key]
        return default
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        pass
    if isinstance(row, (tuple, list)):
        return row[index] if -len(row) <= index < len(row) else default
    return default


def _ensure_postgres_composite_primary_key(conn, table_name: str, preferred_key_column: str) -> None:
    """Upgrade a tenant table's primary key to (college_id, <key>) after checking live columns."""
    column_rows = db_exec(
        conn,
        """
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = ?
        """,
        (table_name,),
    ).fetchall()
    existing_columns = {
        str(_row_field(row, "column_name", 0) or "").strip()
        for row in column_rows
    }

    pk_rows = db_exec(
        conn,
        """
        SELECT tc.constraint_name, kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_schema = kcu.constraint_schema
         AND tc.constraint_name = kcu.constraint_name
         AND tc.table_schema = kcu.table_schema
         AND tc.table_name = kcu.table_name
        WHERE tc.table_schema = current_schema()
          AND tc.table_name = ?
          AND tc.constraint_type = 'PRIMARY KEY'
        ORDER BY kcu.ordinal_position
        """,
        (table_name,),
    ).fetchall()

    pk_constraint_name = None
    existing_pk_columns: List[str] = []
    for row in pk_rows:
        constraint_name = _row_field(row, "constraint_name", 0)
        column_name = _row_field(row, "column_name", 1)
        if constraint_name and not pk_constraint_name:
            pk_constraint_name = str(constraint_name)
        if column_name:
            existing_pk_columns.append(str(column_name))

    non_tenant_pk_columns = [
        col for col in existing_pk_columns if col != "college_id" and col in existing_columns
    ]
    if preferred_key_column in existing_columns:
        target_key_columns = [preferred_key_column]
    elif non_tenant_pk_columns:
        target_key_columns = non_tenant_pk_columns
    elif "id" in existing_columns:
        target_key_columns = ["id"]
    else:
        target_key_columns = []

    if (
        "college_id" not in existing_columns
        or not target_key_columns
        or any(col not in existing_columns for col in target_key_columns)
    ):
        logger.warning(
            "Skipping composite primary key migration for %s: college_id_exists=%s target_keys=%s",
            table_name,
            "college_id" in existing_columns,
            target_key_columns or [preferred_key_column],
        )
        return

    desired_pk_columns = ["college_id", *target_key_columns]
    if existing_pk_columns == desired_pk_columns:
        return

    if pk_constraint_name:
        escaped_constraint = pk_constraint_name.replace('"', '""')
        db_exec(conn, f'ALTER TABLE {table_name} DROP CONSTRAINT IF EXISTS "{escaped_constraint}"')
    else:
        db_exec(conn, f"ALTER TABLE {table_name} DROP CONSTRAINT IF EXISTS {table_name}_pkey")
    pk_columns_sql = ", ".join(desired_pk_columns)
    db_exec(conn, f"ALTER TABLE {table_name} ADD PRIMARY KEY ({pk_columns_sql})")


def _apply_postgres_ddl_timeouts(conn) -> None:
    if not USE_POSTGRES:
        return
    db_exec(conn, "SET lock_timeout = '10s'")
    db_exec(conn, "SET statement_timeout = '60s'")


def _apply_postgres_session_context(conn, college_id: Optional[str] = None) -> None:
    if not USE_POSTGRES:
        return
    target_college_id = ACTIVE_COLLEGE_ID.get() if college_id is None else college_id
    db_exec(conn, "SELECT set_config('app.college_id', ?, true)", (target_college_id,))


def _reset_postgres_ddl_timeouts(conn) -> None:
    if not USE_POSTGRES:
        return
    try:
        db_exec(conn, "RESET lock_timeout")
        db_exec(conn, "RESET statement_timeout")
    except Exception:
        pass


def _exec_non_critical_callable(conn, fn, description: str) -> bool:
    label = description or "startup step"
    _set_db_init_stage(label)
    if USE_POSTGRES:
        try:
            db_exec(conn, "SAVEPOINT vidyut_non_critical_ddl")
            fn()
            db_exec(conn, "RELEASE SAVEPOINT vidyut_non_critical_ddl")
            return True
        except Exception as exc:
            _record_db_init_error(label, exc)
            logger.warning("Non-critical startup DDL skipped (%s): %s", label, _sanitize_db_init_error(exc))
            try:
                db_exec(conn, "ROLLBACK TO SAVEPOINT vidyut_non_critical_ddl")
                db_exec(conn, "RELEASE SAVEPOINT vidyut_non_critical_ddl")
            except Exception:
                try:
                    conn.rollback()
                    _apply_postgres_ddl_timeouts(conn)
                    _apply_postgres_session_context(conn)
                except Exception:
                    pass
            return False
    try:
        fn()
        return True
    except Exception as exc:
        _record_db_init_error(label, exc)
        logger.warning("Non-critical startup DDL skipped (%s): %s", label, _sanitize_db_init_error(exc))
        return False


def _exec_non_critical_ddl(conn, query: str, description: str = "") -> bool:
    label = description or query.strip().splitlines()[0][:80]
    return _exec_non_critical_callable(conn, lambda: db_exec(conn, query), label)


def _exec_init_step(conn, fn, description: str) -> bool:
    if USE_POSTGRES:
        return _exec_non_critical_callable(conn, fn, description)
    fn()
    return True


def _pg_schema_snapshot(conn) -> Optional[dict]:
    if not USE_POSTGRES:
        return {}
    try:
        db_exec(conn, "SAVEPOINT vidyut_pg_schema_snapshot")
        tables = {
            table_name
            for row in db_exec(
                conn,
                "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
            ).fetchall()
            if (table_name := str(_row_field(row, "table_name", 0) or "").strip())
        }
        if not tables:
            db_exec(conn, "RELEASE SAVEPOINT vidyut_pg_schema_snapshot")
            return {
                "tables": set(),
                "columns": {},
                "primary_keys": {},
                "indexes": set(),
                "rls": {},
                "triggers": set(),
                "policies": set(),
                "has_set_college_fn": False,
            }
        columns: Dict[str, Dict[str, str]] = {}
        for row in db_exec(
            conn,
            "SELECT table_name, column_name, is_nullable "
            "FROM information_schema.columns WHERE table_schema = current_schema()",
        ).fetchall():
            table_name = str(_row_field(row, "table_name", 0) or "").strip()
            column_name = str(_row_field(row, "column_name", 1) or "").strip()
            is_nullable = str(_row_field(row, "is_nullable", 2, "") or "").strip()
            if table_name and column_name:
                columns.setdefault(table_name, {})[column_name] = is_nullable
        primary_keys: Dict[str, List[str]] = {}
        for row in db_exec(
            conn,
            """
            SELECT tc.table_name, kcu.column_name
            FROM information_schema.table_constraints tc
            JOIN information_schema.key_column_usage kcu
              ON tc.constraint_schema = kcu.constraint_schema
             AND tc.constraint_name = kcu.constraint_name
             AND tc.table_schema = kcu.table_schema
             AND tc.table_name = kcu.table_name
            WHERE tc.table_schema = current_schema()
              AND tc.constraint_type = 'PRIMARY KEY'
            ORDER BY tc.table_name, kcu.ordinal_position
            """,
        ).fetchall():
            table_name = str(_row_field(row, "table_name", 0) or "").strip()
            column_name = str(_row_field(row, "column_name", 1) or "").strip()
            if table_name and column_name:
                primary_keys.setdefault(table_name, []).append(column_name)
        indexes = {
            idx_name
            for row in db_exec(
                conn,
                "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()",
            ).fetchall()
            if (idx_name := str(_row_field(row, "indexname", 0) or "").strip())
        }
        rls: Dict[str, tuple[bool, bool]] = {}
        for row in db_exec(
            conn,
            """
            SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
            """,
        ).fetchall():
            table_name = str(_row_field(row, "relname", 0) or "").strip()
            if table_name:
                rls[table_name] = (
                    bool(_row_field(row, "relrowsecurity", 1, False)),
                    bool(_row_field(row, "relforcerowsecurity", 2, False)),
                )
        triggers = {
            (table_name, trigger_name)
            for row in db_exec(
                conn,
                """
                SELECT c.relname AS table_name, t.tgname AS trigger_name
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = current_schema() AND NOT t.tgisinternal
                """,
            ).fetchall()
            if (
                (table_name := str(_row_field(row, "table_name", 0) or "").strip())
                and (trigger_name := str(_row_field(row, "trigger_name", 1) or "").strip())
            )
        }
        policies = {
            (table_name, policy_name)
            for row in db_exec(
                conn,
                "SELECT tablename, policyname FROM pg_policies WHERE schemaname = current_schema()",
            ).fetchall()
            if (
                (table_name := str(_row_field(row, "tablename", 0) or "").strip())
                and (policy_name := str(_row_field(row, "policyname", 1) or "").strip())
            )
        }
        has_set_college_fn = bool(
            db_exec(
                conn,
                """
                SELECT 1
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = current_schema() AND p.proname = 'set_active_college_id'
                LIMIT 1
                """,
            ).fetchone()
        )
        db_exec(conn, "RELEASE SAVEPOINT vidyut_pg_schema_snapshot")
        return {
            "tables": tables,
            "columns": columns,
            "primary_keys": primary_keys,
            "indexes": indexes,
            "rls": rls,
            "triggers": triggers,
            "policies": policies,
            "has_set_college_fn": has_set_college_fn,
        }
    except Exception as exc:
        logger.warning(
            "PostgreSQL schema snapshot skipped (%s); falling back to DDL.",
            _sanitize_db_init_error(exc),
        )
        try:
            db_exec(conn, "ROLLBACK TO SAVEPOINT vidyut_pg_schema_snapshot")
            db_exec(conn, "RELEASE SAVEPOINT vidyut_pg_schema_snapshot")
        except Exception:
            try:
                conn.rollback()
                _apply_postgres_ddl_timeouts(conn)
                _apply_postgres_session_context(conn)
            except Exception:
                pass
        return None


def _extract_index_ddl_target(sql: str) -> tuple[Optional[str], Optional[str]]:
    match = re.match(
        r"^\s*(CREATE(?:\s+UNIQUE)?\s+INDEX(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+INDEX(?:\s+IF\s+EXISTS)?)\s+([a-zA-Z0-9_]+)",
        sql,
        re.IGNORECASE,
    )
    if not match:
        return None, None
    action = "DROP" if match.group(1).upper().startswith("DROP") else "CREATE"
    return action, match.group(2)


def ensure_db_initialized() -> bool:
    global _DB_INITIALIZED
    if _DB_INITIALIZED:
        return True
    with _DB_INIT_LOCK:
        if _DB_INITIALIZED:
            return True
        init_db()
        _DB_INITIALIZED = True
        return True


def _schema_stamp_is_current(conn, schema_version: str) -> bool:
    row = db_fetchone(
        conn,
        "SELECT schema_version FROM vidyut_schema_state WHERE id = ?",
        ("current",),
    )
    return bool(row and _row_field(row, "schema_version") == schema_version)


def init_db():
    global _DB_INITIALIZED, _DB_INIT_RUNNING, DB_INIT_ATTEMPTS, DB_INIT_ERROR, DB_INIT_STAGE
    with _DB_INIT_STATE_LOCK:
        DB_INIT_ATTEMPTS += 1
        DB_INIT_ERROR = None
        DB_INIT_STAGE = "connecting"
        _DB_INIT_RUNNING = True
    conn = None
    try:
        conn = get_conn()
        _set_db_init_stage("connection_ready")
        v2_module = globals().get("_attendance_v2_module")
        if v2_module is None:
            raise RuntimeError("Attendance schema module is not loaded.")
        schema_version = v2_module.SCHEMA_VERSION
        if USE_POSTGRES:
            _set_db_init_stage("postgres_session_setup")
            _apply_postgres_ddl_timeouts(conn)
            conn.commit()
            _apply_postgres_ddl_timeouts(conn)
            _apply_postgres_session_context(conn)
        _set_db_init_stage("schema_state_check")
        db_exec(
            conn,
            """
            CREATE TABLE IF NOT EXISTS vidyut_schema_state (
                id TEXT PRIMARY KEY,
                schema_version TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """,
        )
        if _schema_stamp_is_current(conn, schema_version):
            conn.commit()
            with _DB_INIT_STATE_LOCK:
                _DB_INITIALIZED = True
                DB_INIT_STAGE = "complete"
            return
        if USE_POSTGRES:
            _set_db_init_stage("init_db_advisory_lock")
            db_exec(conn, "SELECT pg_advisory_xact_lock(84729103)")
            if _schema_stamp_is_current(conn, schema_version):
                conn.commit()
                with _DB_INIT_STATE_LOCK:
                    _DB_INITIALIZED = True
                    DB_INIT_STAGE = "complete"
                return
        _set_db_init_stage("schema_migrations")
        _run_init_db(conn)
        _set_db_init_stage("attendance_v2_migrations")
        v2_module._sync_v2_rls(conn, globals())
        if DB_INIT_ERROR is None:
            _set_db_init_stage("schema_state_stamp")
            db_exec(
                conn,
                """
                INSERT INTO vidyut_schema_state (id, schema_version, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET
                    schema_version = excluded.schema_version,
                    updated_at = excluded.updated_at
                """,
                ("current", schema_version, datetime.now(timezone.utc).isoformat()),
            )
        _set_db_init_stage("commit")
        conn.commit()
        with _DB_INIT_STATE_LOCK:
            _DB_INITIALIZED = True
            DB_INIT_STAGE = "complete"
    except Exception as exc:
        _record_db_init_error(DB_INIT_STAGE or "init_db", exc, critical=True)
        try:
            if conn is not None:
                conn.rollback()
        except Exception:
            pass
        raise
    finally:
        if conn is not None:
            _reset_postgres_ddl_timeouts(conn)
            conn.close()
        with _DB_INIT_STATE_LOCK:
            _DB_INIT_RUNNING = False


def _table_columns(conn, pg_columns: Dict[str, Dict[str, str]], has_pg_snapshot: bool, table_name: str) -> set:
    if has_pg_snapshot and table_name in pg_columns:
        return set(pg_columns[table_name])
    return {column[0] for column in db_exec(conn, f"SELECT * FROM {table_name} LIMIT 0").description}


def _run_index_ddl(conn, pg_indexes: set, has_pg_snapshot: bool, idx_sql: str) -> None:
    if has_pg_snapshot:
        action, idx_name = _extract_index_ddl_target(idx_sql)
        if action == "CREATE" and idx_name in pg_indexes:
            return
        if action == "DROP" and idx_name not in pg_indexes:
            return
    _exec_non_critical_ddl(conn, idx_sql)


def _run_init_db(conn):
    pg_snapshot = (_pg_schema_snapshot(conn) or {}) if USE_POSTGRES else {}
    pg_tables = pg_snapshot.get("tables", set())
    pg_columns = pg_snapshot.get("columns", {})
    pg_primary_keys = pg_snapshot.get("primary_keys", {})
    pg_indexes = pg_snapshot.get("indexes", set())
    pg_rls = pg_snapshot.get("rls", {})
    pg_triggers = pg_snapshot.get("triggers", set())
    pg_policies = pg_snapshot.get("policies", set())
    has_pg_snapshot = bool(USE_POSTGRES and pg_tables)
    ddl_changed = False

    core_tables = (
        ("users", '''
        CREATE TABLE IF NOT EXISTS users (
            user_id TEXT PRIMARY KEY,
            password TEXT,
            full_name TEXT,
            role TEXT,
            authority_title TEXT,
            institute_id TEXT,
            hostel_block TEXT,
            year TEXT,
            division TEXT NOT NULL DEFAULT '',
            room TEXT,
            phone TEXT,
            email TEXT,
            department TEXT,
            dob TEXT,
            wing TEXT,
            guardian_phone TEXT,
            guardian_whatsapp_consent INTEGER NOT NULL DEFAULT 0
        )
    '''),
        ("classroom_sessions", '''
        CREATE TABLE IF NOT EXISTS classroom_sessions (
            id TEXT PRIMARY KEY,
            college_id TEXT NOT NULL,
            session_id TEXT NOT NULL UNIQUE,
            room_id TEXT NOT NULL,
            course_code TEXT NOT NULL,
            section TEXT NOT NULL DEFAULT '',
            faculty_id TEXT NOT NULL,
            faculty_name TEXT NOT NULL DEFAULT '',
            started_at TEXT NOT NULL,
            ended_at TEXT,
            status TEXT NOT NULL DEFAULT 'active',
            total_packets INTEGER NOT NULL DEFAULT 0,
            verified_count INTEGER NOT NULL DEFAULT 0,
            flagged_count INTEGER NOT NULL DEFAULT 0,
            synced_at TEXT
        )
    '''),
        ("classroom_attendance", '''
        CREATE TABLE IF NOT EXISTS classroom_attendance (
            id TEXT PRIMARY KEY,
            college_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            roll_no TEXT NOT NULL,
            device_key_hash TEXT NOT NULL,
            rssi INTEGER NOT NULL,
            beacon_sig TEXT NOT NULL,
            verified INTEGER NOT NULL DEFAULT 0,
            flag_reason TEXT NOT NULL DEFAULT '',
            recorded_at TEXT NOT NULL,
            UNIQUE(session_id, roll_no)
        )
    '''),
        ("classroom_beacon_settings", '''
        CREATE TABLE IF NOT EXISTS classroom_beacon_settings (
            college_id TEXT PRIMARY KEY,
            active_secret_enc TEXT NOT NULL,
            previous_secret_enc TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        )
    '''),
        ("beacon_hardware_nodes", '''
        CREATE TABLE IF NOT EXISTS beacon_hardware_nodes (
            college_id TEXT NOT NULL,
            mac_address TEXT NOT NULL,
            room_id TEXT NOT NULL,
            node_mode TEXT NOT NULL,
            firmware_version TEXT NOT NULL DEFAULT '',
            last_provisioned_at TEXT NOT NULL DEFAULT '',
            last_reset_at TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (college_id, mac_address)
        )
    '''),
        ("departments", '''
        CREATE TABLE IF NOT EXISTS departments (
            id TEXT PRIMARY KEY,
            title TEXT,
            type TEXT,
            hostel_block TEXT,
            icon TEXT
        )
    '''),
        ("clubs", '''
        CREATE TABLE IF NOT EXISTS clubs (
            club_id TEXT PRIMARY KEY,
            name TEXT,
            mission TEXT,
            faculty_advisor TEXT,
            head_coordinator TEXT,
            extra_dean_info TEXT,
            banner_url TEXT,
            logo_url TEXT,
            members TEXT,
            gallery TEXT
        )
    '''),
        ("events", '''
        CREATE TABLE IF NOT EXISTS events (
            event_id TEXT PRIMARY KEY,
            club_id TEXT,
            title TEXT,
            date TEXT,
            start_time TEXT,
            end_time TEXT,
            venue TEXT,
            status TEXT,
            submitted_by TEXT,
            description TEXT,
            budget TEXT,
            funding_source TEXT,
            chief_guest TEXT,
            expected_attendance TEXT,
            logistics_needs TEXT,
            image_url TEXT,
            registration_link TEXT,
            custom_fields TEXT,
            rsvps TEXT,
            feedbacks TEXT,
            ai_audit TEXT
        )
    '''),
        ("complaints", '''
        CREATE TABLE IF NOT EXISTS complaints (
            ticket_id TEXT PRIMARY KEY,
            student_id TEXT,
            student_name TEXT,
            hostel_block TEXT,
            room TEXT,
            year TEXT,
            department TEXT,
            category TEXT,
            summary TEXT,
            description TEXT,
            status TEXT,
            routed_to TEXT,
            staff_remark TEXT,
            created_at TEXT,
            resolved_at TEXT,
            wing TEXT
        )
    '''),
        ("notices", '''
        CREATE TABLE IF NOT EXISTS notices (
            notice_id TEXT PRIMARY KEY,
            club_id TEXT,
            title TEXT,
            message TEXT,
            target_branch TEXT,
            target_year TEXT,
            image_url TEXT,
            registration_link TEXT,
            custom_fields TEXT,
            status TEXT,
            created_at TEXT
        )
    '''),
        ("ads", '''
        CREATE TABLE IF NOT EXISTS ads (
            ad_id TEXT PRIMARY KEY,
            sponsor_tag TEXT,
            title TEXT,
            subtitle TEXT,
            badge_text TEXT,
            cta_text TEXT,
            target_url TEXT,
            image_url TEXT,
            bg_gradient TEXT,
            created_at TEXT,
            expires_at TEXT
        )
    '''),
        ("event_photo_albums", '''
        CREATE TABLE IF NOT EXISTS event_photo_albums (
            album_id TEXT PRIMARY KEY,
            event_id TEXT NOT NULL,
            club_id TEXT NOT NULL,
            album_url TEXT NOT NULL,
            caption TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    '''),
        ("student_profile_requests", '''
        CREATE TABLE IF NOT EXISTS student_profile_requests (
            request_id TEXT PRIMARY KEY,
            student_id TEXT NOT NULL,
            hostel_block TEXT NOT NULL,
            requested_changes TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at TEXT NOT NULL,
            reviewed_at TEXT NOT NULL,
            reviewed_by TEXT NOT NULL,
            review_remark TEXT NOT NULL
        )
    '''),
        ("student_password_reset_requests", '''
        CREATE TABLE IF NOT EXISTS student_password_reset_requests (
            request_id TEXT PRIMARY KEY,
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            student_id TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'Pending',
            created_at TEXT NOT NULL,
            handled_at TEXT NOT NULL DEFAULT '',
            handled_by TEXT NOT NULL DEFAULT ''
        )
    '''),
        ("tenants", '''
        CREATE TABLE IF NOT EXISTS tenants (
            college_id TEXT PRIMARY KEY,
            college_name TEXT NOT NULL,
            primary_domain TEXT NOT NULL UNIQUE,
            allowed_email_domain TEXT NOT NULL,
            timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
            logo_url TEXT NOT NULL DEFAULT '',
            razorpay_customer_id TEXT NOT NULL DEFAULT '',
            modules_json TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        )
    '''),
        ("academic_year_rollovers", '''
        CREATE TABLE IF NOT EXISTS academic_year_rollovers (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            academic_year TEXT NOT NULL,
            promoted_counts_json TEXT NOT NULL,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, academic_year)
        )
    '''),
        ("hostels", '''
        CREATE TABLE IF NOT EXISTS hostels (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            hostel_id TEXT NOT NULL,
            name TEXT NOT NULL,
            wings_json TEXT NOT NULL DEFAULT '[]',
            wing_beacons_json TEXT NOT NULL DEFAULT '{}',
            enabled INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (college_id, hostel_id)
        )
    '''),
        ("academic_config", '''
        CREATE TABLE IF NOT EXISTS academic_config (
            college_id TEXT NOT NULL PRIMARY KEY,
            departments_json TEXT NOT NULL DEFAULT '[]',
            years_json TEXT NOT NULL DEFAULT '[]',
            divisions_json TEXT NOT NULL DEFAULT '[]'
        )
    '''),
        ("attendance_sessions", '''
        CREATE TABLE IF NOT EXISTS attendance_sessions (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            session_id TEXT NOT NULL,
            hostel_block TEXT NOT NULL,
            hostel_key TEXT NOT NULL DEFAULT '',
            session_date TEXT NOT NULL DEFAULT '',
            started_by TEXT NOT NULL,
            started_at TEXT NOT NULL,
            closes_at TEXT NOT NULL,
            session_secret TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            PRIMARY KEY (college_id, session_id)
        )
    '''),
        ("attendance_records", '''
        CREATE TABLE IF NOT EXISTS attendance_records (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            record_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            student_id TEXT NOT NULL,
            status TEXT NOT NULL,
            method TEXT NOT NULL,
            marked_at TEXT NOT NULL,
            exception_reason TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (college_id, record_id),
            UNIQUE (college_id, session_id, student_id)
        )
    '''),
        ("attendance_challenges", '''
        CREATE TABLE IF NOT EXISTS attendance_challenges (
            college_id TEXT NOT NULL,
            nonce TEXT NOT NULL,
            student_id TEXT NOT NULL,
            colors_json TEXT NOT NULL,
            gesture TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            consumed_at TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (college_id, nonce)
        )
    '''),
        ("attendance_logs", '''
        CREATE TABLE IF NOT EXISTS attendance_logs (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            log_id TEXT NOT NULL,
            student_id TEXT NOT NULL,
            student_name TEXT NOT NULL DEFAULT '',
            hostel_block TEXT NOT NULL,
            wing TEXT NOT NULL DEFAULT '',
            room TEXT NOT NULL DEFAULT '',
            date TEXT NOT NULL,
            time TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            wing_beacon_id TEXT NOT NULL DEFAULT '',
            rssi INTEGER,
            verified_method TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (college_id, log_id)
        )
    '''),
        ("warden_test_overrides", '''
        CREATE TABLE IF NOT EXISTS warden_test_overrides (
            college_id TEXT NOT NULL,
            override_id TEXT NOT NULL,
            student_id TEXT NOT NULL,
            wing TEXT NOT NULL,
            enabled_by TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            PRIMARY KEY (college_id, override_id)
        )
    '''),
        ("leave_passes", '''
        CREATE TABLE IF NOT EXISTS leave_passes (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            pass_id TEXT NOT NULL,
            student_id TEXT NOT NULL,
            hostel_block TEXT NOT NULL,
            pass_type TEXT NOT NULL,
            destination TEXT NOT NULL,
            purpose TEXT NOT NULL,
            departure_at TEXT NOT NULL,
            return_at TEXT NOT NULL,
            status TEXT NOT NULL,
            warden_id TEXT NOT NULL DEFAULT '',
            reviewed_at TEXT NOT NULL DEFAULT '',
            reviewed_by TEXT NOT NULL DEFAULT '',
            review_remark TEXT NOT NULL DEFAULT '',
            qr_secret TEXT NOT NULL,
            parent_alert_status TEXT NOT NULL DEFAULT 'queued',
            parent_phone TEXT NOT NULL DEFAULT '',
            student_name TEXT NOT NULL DEFAULT '',
            wing TEXT NOT NULL DEFAULT '',
            room TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            leave_type TEXT NOT NULL DEFAULT '',
            reason TEXT NOT NULL DEFAULT '',
            from_date TEXT NOT NULL DEFAULT '',
            to_date TEXT NOT NULL DEFAULT '',
            days_count INTEGER NOT NULL DEFAULT 0,
            qr_token TEXT NOT NULL DEFAULT '',
            expected_return_time TEXT NOT NULL DEFAULT '22:00',
            actual_return_at TEXT NOT NULL DEFAULT '',
            return_status TEXT NOT NULL DEFAULT 'Not Returned',
            return_beacon_id TEXT NOT NULL DEFAULT '',
            approved_by TEXT NOT NULL DEFAULT 'Chief Warden',
            exit_scanned_at TEXT NOT NULL DEFAULT '',
            return_scanned_at TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, pass_id)
        )
    '''),
        ("pass_scans", '''
        CREATE TABLE IF NOT EXISTS pass_scans (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            scan_id TEXT NOT NULL,
            pass_id TEXT NOT NULL,
            student_id TEXT NOT NULL,
            direction TEXT NOT NULL,
            scanned_by TEXT NOT NULL,
            scanned_at TEXT NOT NULL,
            PRIMARY KEY (college_id, scan_id),
            UNIQUE (college_id, pass_id, direction)
        )
    '''),
        ("webauthn_credentials", '''
        CREATE TABLE IF NOT EXISTS webauthn_credentials (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            credential_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            public_key TEXT NOT NULL,
            sign_count INTEGER NOT NULL DEFAULT 0,
            transports TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, credential_id)
        )
    '''),
        ("webauthn_challenges", '''
        CREATE TABLE IF NOT EXISTS webauthn_challenges (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            challenge_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            challenge TEXT NOT NULL,
            purpose TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            PRIMARY KEY (college_id, challenge_id)
        )
    '''),
        ("push_subscriptions", '''
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            endpoint TEXT NOT NULL,
            user_id TEXT NOT NULL,
            subscription_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, endpoint)
        )
    '''),
        ("device_push_tokens", '''
        CREATE TABLE IF NOT EXISTS device_push_tokens (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            token_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            fcm_token TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT 'android',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (college_id, token_id),
            UNIQUE (college_id, user_id, fcm_token)
        )
    '''),
        ("notification_outbox", '''
        CREATE TABLE IF NOT EXISTS notification_outbox (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            notification_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (college_id, notification_id)
        )
    '''),
        ("rate_limit_buckets", '''
        CREATE TABLE IF NOT EXISTS rate_limit_buckets (
            bucket_key TEXT PRIMARY KEY,
            window_start DOUBLE PRECISION NOT NULL,
            count INTEGER NOT NULL
        )
    '''),
        ("login_lockouts", '''
        CREATE TABLE IF NOT EXISTS login_lockouts (
            lockout_key TEXT PRIMARY KEY,
            failures INTEGER NOT NULL DEFAULT 0,
            blocked_until DOUBLE PRECISION NOT NULL DEFAULT 0,
            last_attempt DOUBLE PRECISION NOT NULL DEFAULT 0
        )
    '''),
        ("revoked_tokens", '''
        CREATE TABLE IF NOT EXISTS revoked_tokens (
            token_hash TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL,
            revoked_at TEXT NOT NULL
        )
    '''),
        ("security_audit_logs", '''
        CREATE TABLE IF NOT EXISTS security_audit_logs (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            log_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            target_id TEXT NOT NULL DEFAULT '',
            client_ip TEXT NOT NULL DEFAULT '',
            details TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, log_id)
        )
    '''),
        ("account_deletion_requests", '''
        CREATE TABLE IF NOT EXISTS account_deletion_requests (
            college_id TEXT NOT NULL DEFAULT 'SVNIT',
            request_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            role TEXT NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'Pending',
            requested_at TEXT NOT NULL,
            PRIMARY KEY (college_id, request_id)
        )
    '''),
    )
    for table_name, ddl in core_tables:
        if not has_pg_snapshot or table_name not in pg_tables:
            if not _exec_init_step(conn, lambda statement=ddl: db_exec(conn, statement), f"create_table:{table_name}"):
                continue
            if has_pg_snapshot:
                ddl_changed = True
    _run_index_ddl(conn, pg_indexes, has_pg_snapshot, "CREATE INDEX IF NOT EXISTS idx_classroom_sessions_college_started ON classroom_sessions (college_id, started_at)")
    _run_index_ddl(conn, pg_indexes, has_pg_snapshot, "CREATE INDEX IF NOT EXISTS idx_classroom_attendance_college_session ON classroom_attendance (college_id, session_id)")
    if USE_POSTGRES:
        if not has_pg_snapshot or "razorpay_customer_id" not in pg_columns.get("tenants", {}):
            _exec_non_critical_ddl(
                conn,
                "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS razorpay_customer_id TEXT NOT NULL DEFAULT ''",
                "tenants.razorpay_customer_id",
            )
            ddl_changed = True
    else:
        tenant_columns = {
            column["name"]
            for column in db_exec(conn, "PRAGMA table_info(tenants)").fetchall()
        }
        if "razorpay_customer_id" not in tenant_columns:
            db_exec(
                conn,
                "ALTER TABLE tenants ADD COLUMN razorpay_customer_id TEXT NOT NULL DEFAULT ''",
            )

    tenant_tables = {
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
    for table_name, key_column in tenant_tables.items():
        if USE_POSTGRES:
            if has_pg_snapshot and table_name in pg_columns:
                nullable_val = pg_columns[table_name].get("college_id")
                college_id_col = {"is_nullable": nullable_val} if nullable_val is not None else None
            else:
                college_id_col = db_fetchone(
                    conn,
                    "SELECT is_nullable FROM information_schema.columns "
                    "WHERE table_schema = 'public' AND table_name = ? AND column_name = 'college_id'",
                    (table_name,),
                )
            if not college_id_col:
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS college_id TEXT",
                    f"{table_name}.add_college_id",
                )
                ddl_changed = True
            if not college_id_col or str(college_id_col.get("is_nullable") or "").upper() != "NO":
                _exec_non_critical_ddl(
                    conn,
                    f"UPDATE {table_name} SET college_id = 'SVNIT' WHERE college_id IS NULL",
                    f"{table_name}.backfill_college_id",
                )
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {table_name} ALTER COLUMN college_id SET NOT NULL",
                    f"{table_name}.college_id_not_null",
                )
                ddl_changed = True
            existing_pk = pg_primary_keys.get(table_name, [])
            table_cols = pg_columns.get(table_name, {})
            pk_already_valid = (
                has_pg_snapshot
                and table_name in pg_tables
                and existing_pk
                and existing_pk[0] == "college_id"
                and (key_column not in table_cols or existing_pk == ["college_id", key_column])
            )
            if not pk_already_valid:
                _exec_non_critical_callable(
                    conn,
                    lambda tn=table_name, kc=key_column: _ensure_postgres_composite_primary_key(conn, tn, kc),
                    f"{table_name}.composite_pk",
                )
                ddl_changed = True
            _run_index_ddl(
                conn,
                pg_indexes,
                has_pg_snapshot,
                f"CREATE INDEX IF NOT EXISTS idx_{table_name}_college_id ON {table_name} (college_id)",
            )
        else:
            columns = {
                column[0]
                for column in db_exec(conn, f"SELECT * FROM {table_name} LIMIT 0").description
            }
            if "college_id" not in columns:
                db_exec(
                    conn,
                    f"ALTER TABLE {table_name} ADD COLUMN college_id TEXT NOT NULL DEFAULT 'SVNIT'",
                )

    if USE_POSTGRES:
        if not has_pg_snapshot or not pg_snapshot.get("has_set_college_fn"):
            _exec_non_critical_ddl(
                conn,
                """
                CREATE OR REPLACE FUNCTION set_active_college_id() RETURNS trigger AS $$
                BEGIN
                    NEW.college_id := current_setting('app.college_id', true);
                    IF NEW.college_id IS NULL OR NEW.college_id = '' THEN
                        RAISE EXCEPTION 'Missing tenant context';
                    END IF;
                    RETURN NEW;
                END;
                $$ LANGUAGE plpgsql
                """,
                "set_active_college_id function",
            )
            ddl_changed = True
        for table_name in (*tenant_tables, "academic_config", "classroom_beacon_settings"):
            trigger_name = f"{table_name}_set_college_id"
            if not has_pg_snapshot or (table_name, trigger_name) not in pg_triggers:
                _exec_non_critical_ddl(
                    conn,
                    f"DROP TRIGGER IF EXISTS {trigger_name} ON {table_name}",
                    f"{table_name}.drop_trigger",
                )
                _exec_non_critical_ddl(
                    conn,
                    f"""
                    CREATE TRIGGER {trigger_name}
                    BEFORE INSERT ON {table_name}
                    FOR EACH ROW EXECUTE FUNCTION set_active_college_id()
                    """,
                    f"{table_name}.create_trigger",
                )
                ddl_changed = True
            rls_enabled, rls_forced = pg_rls.get(table_name, (False, False))
            if not has_pg_snapshot or not rls_enabled:
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {table_name} ENABLE ROW LEVEL SECURITY",
                    f"{table_name}.enable_rls",
                )
                ddl_changed = True
            if not has_pg_snapshot or not rls_forced:
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {table_name} FORCE ROW LEVEL SECURITY",
                    f"{table_name}.force_rls",
                )
                ddl_changed = True
            policy_name = f"{table_name}_tenant_isolation"
            if not has_pg_snapshot or (table_name, policy_name) not in pg_policies:
                _exec_non_critical_ddl(
                    conn,
                    f"DROP POLICY IF EXISTS {policy_name} ON {table_name}",
                    f"{table_name}.drop_policy",
                )
                _exec_non_critical_ddl(
                    conn,
                    f"""
                    CREATE POLICY {policy_name} ON {table_name}
                    USING (
                        college_id = current_setting('app.college_id', true)
                        OR current_setting('app.college_id', true) = '*'
                    )
                    WITH CHECK (
                        college_id = current_setting('app.college_id', true)
                        OR current_setting('app.college_id', true) = '*'
                    )
                    """,
                    f"{table_name}.create_policy",
                )
                ddl_changed = True
        for global_table in ("tenants", "rate_limit_buckets", "login_lockouts", "revoked_tokens"):
            rls_enabled, rls_forced = pg_rls.get(global_table, (False, False))
            if not has_pg_snapshot or not rls_enabled:
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {global_table} ENABLE ROW LEVEL SECURITY",
                    f"{global_table}.enable_rls",
                )
                ddl_changed = True
            if not has_pg_snapshot or not rls_forced:
                _exec_non_critical_ddl(
                    conn,
                    f"ALTER TABLE {global_table} FORCE ROW LEVEL SECURITY",
                    f"{global_table}.force_rls",
                )
                ddl_changed = True
            policy_name = f"{global_table}_backend_only"
            if not has_pg_snapshot or (global_table, policy_name) not in pg_policies:
                _exec_non_critical_ddl(
                    conn,
                    f"DROP POLICY IF EXISTS {policy_name} ON {global_table}",
                    f"{global_table}.drop_policy",
                )
                _exec_non_critical_ddl(
                    conn,
                    f"""
                    CREATE POLICY {policy_name} ON {global_table}
                    USING (NULLIF(current_setting('app.college_id', true), '') IS NOT NULL)
                    WITH CHECK (NULLIF(current_setting('app.college_id', true), '') IS NOT NULL)
                    """,
                    f"{global_table}.create_policy",
                )
                ddl_changed = True
        if not has_pg_snapshot or ddl_changed:
            _exec_non_critical_ddl(
                conn,
                """
                DO $$
                BEGIN
                    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon';
                        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon';
                    END IF;
                    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated';
                        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated';
                    END IF;
                END
                $$
                """,
                "revoke anon/authenticated",
            )

    default_modules = dict(TENANT_MODULE_DEFAULTS)
    _exec_init_step(
        conn,
        lambda: db_exec(
            conn,
            """
            INSERT INTO tenants
                (college_id, college_name, primary_domain, allowed_email_domain, timezone, logo_url, modules_json, enabled, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (college_id) DO NOTHING
            """,
            (
                "SVNIT",
                "Sardar Vallabhbhai National Institute of Technology",
                os.getenv("SVNIT_PRIMARY_DOMAIN", "svnitcampus.in").strip().lower(),
                "svnit.ac.in",
                "Asia/Kolkata",
                "",
                json.dumps(default_modules),
                1,
                datetime.now().isoformat(timespec="seconds"),
            ),
        ),
        "seed_tenant",
    )

    user_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "users")
    added_user_columns = set()
    for column_name, column_definition in (
        ("division", "TEXT NOT NULL DEFAULT ''"),
        ("wing", "TEXT"),
        ("guardian_phone", "TEXT"),
        ("guardian_whatsapp_consent", "INTEGER NOT NULL DEFAULT 0"),
        ("biometric_status", "TEXT NOT NULL DEFAULT 'Unenrolled'"),
        ("biometric_cred_id", "TEXT NOT NULL DEFAULT ''"),
        ("device_hardware_id", "TEXT NOT NULL DEFAULT ''"),
        ("device_token_hash", "TEXT NOT NULL DEFAULT ''"),
        ("face_reference_encrypted", "TEXT NOT NULL DEFAULT ''"),
        ("face_embedding_encrypted", "TEXT NOT NULL DEFAULT ''"),
        ("face_embedding_model", "TEXT NOT NULL DEFAULT ''"),
        ("device_public_key", "TEXT NOT NULL DEFAULT ''"),
        ("face_enrolled_at", "TEXT NOT NULL DEFAULT ''"),
        ("enroll_window_until", "INTEGER NOT NULL DEFAULT 0"),
        ("consent_withdrawn_at", "TEXT NOT NULL DEFAULT ''"),
        ("ble_roll_id", "INTEGER NOT NULL DEFAULT 0"),
    ):
        if column_name not in user_columns:
            if _exec_non_critical_ddl(conn, f"ALTER TABLE users ADD COLUMN {column_name} {column_definition}", f"users.{column_name}"):
                added_user_columns.add(column_name)
    if "ble_roll_id" in user_columns or "ble_roll_id" in added_user_columns:
        def _backfill_missing_ble_roll_ids():
            missing_roll_students = db_exec(
                conn,
                "SELECT college_id, user_id FROM users WHERE role = 'Student' AND (ble_roll_id IS NULL OR ble_roll_id = 0)",
            ).fetchall()
            for row in missing_roll_students:
                computed_roll = compute_ble_roll_id(row["user_id"])
                if computed_roll:
                    db_exec(
                        conn,
                        "UPDATE users SET ble_roll_id = ? WHERE college_id = ? AND UPPER(user_id) = ?",
                        (computed_roll, row["college_id"], str(row["user_id"]).upper()),
                    )

        _exec_non_critical_callable(conn, _backfill_missing_ble_roll_ids, "users.ble_roll_id_backfill")
    has_managed_by = "managed_by" in user_columns
    if not has_managed_by:
        has_managed_by = _exec_non_critical_ddl(conn, "ALTER TABLE users ADD COLUMN managed_by TEXT NOT NULL DEFAULT ''", "users.managed_by")
    if "password_reset_required" not in user_columns:
        if _exec_non_critical_ddl(conn, "ALTER TABLE users ADD COLUMN password_reset_required INTEGER NOT NULL DEFAULT 0", "users.password_reset_required"):
            _exec_non_critical_callable(
                conn,
                lambda: db_exec(conn, "UPDATE users SET password_reset_required = 1 WHERE role = 'Student'"),
                "users.password_reset_required_backfill",
            )
    if "attendance_report_email" not in user_columns:
        _exec_non_critical_ddl(conn, "ALTER TABLE users ADD COLUMN attendance_report_email TEXT NOT NULL DEFAULT ''", "users.attendance_report_email")
    if "attendance_report_email_verified" not in user_columns:
        _exec_non_critical_ddl(conn, "ALTER TABLE users ADD COLUMN attendance_report_email_verified INTEGER NOT NULL DEFAULT 0", "users.attendance_report_email_verified")
    if has_managed_by:
        def _backfill_staff_owners():
            warden_rows = db_exec(
                conn,
                "SELECT user_id, hostel_block FROM users WHERE role = 'Warden' AND college_id = ?",
                (ACTIVE_COLLEGE_ID.get(),),
            ).fetchall()
            unowned_staff = db_exec(
                conn,
                "SELECT user_id, hostel_block FROM users WHERE role = 'Staff' AND college_id = ? AND (managed_by IS NULL OR managed_by = '')",
                (ACTIVE_COLLEGE_ID.get(),),
            ).fetchall()
            for warden in warden_rows:
                prefix = re.sub(r"[^A-Z0-9]+", "_", warden["user_id"].upper()).strip("_") + "_"
                for staff in unowned_staff:
                    if (
                        str(staff["hostel_block"] or "").casefold()
                        == str(warden["hostel_block"] or "").casefold()
                        and staff["user_id"].upper().startswith(prefix)
                    ):
                        db_exec(
                            conn,
                            "UPDATE users SET managed_by = ? WHERE UPPER(user_id) = ? AND (managed_by IS NULL OR managed_by = '')",
                            (warden["user_id"], staff["user_id"].upper()),
                        )

        _exec_non_critical_callable(conn, _backfill_staff_owners, "users.managed_by_backfill")
    hostel_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "hostels")
    for column_name, column_definition in (
        ("attendance_start_time", "TEXT NOT NULL DEFAULT '21:00'"),
        ("attendance_end_time", "TEXT NOT NULL DEFAULT '22:00'"),
        ("attendance_test_mode", "INTEGER NOT NULL DEFAULT 0"),
        ("geofence_latitude", "REAL"),
        ("geofence_longitude", "REAL"),
        ("geofence_radius_m", "INTEGER NOT NULL DEFAULT 150"),
        ("geofence_max_accuracy_m", "INTEGER NOT NULL DEFAULT 100"),
        ("wing_beacons_json", "TEXT NOT NULL DEFAULT '{}'"),
    ):
        if column_name not in hostel_columns:
            _exec_non_critical_ddl(conn, f"ALTER TABLE hostels ADD COLUMN {column_name} {column_definition}", f"hostels.{column_name}")
    tenant_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "tenants")
    if "timezone" not in tenant_columns:
        _exec_non_critical_ddl(conn, "ALTER TABLE tenants ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata'", "tenants.timezone")
    pass_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "leave_passes")
    for column_name, column_definition in (
        ("parent_phone", "TEXT NOT NULL DEFAULT ''"),
        ("reviewed_by", "TEXT NOT NULL DEFAULT ''"),
        ("review_remark", "TEXT NOT NULL DEFAULT ''"),
        ("student_name", "TEXT NOT NULL DEFAULT ''"),
        ("wing", "TEXT NOT NULL DEFAULT ''"),
        ("room", "TEXT NOT NULL DEFAULT ''"),
        ("phone", "TEXT NOT NULL DEFAULT ''"),
        ("leave_type", "TEXT NOT NULL DEFAULT ''"),
        ("reason", "TEXT NOT NULL DEFAULT ''"),
        ("from_date", "TEXT NOT NULL DEFAULT ''"),
        ("to_date", "TEXT NOT NULL DEFAULT ''"),
        ("days_count", "INTEGER NOT NULL DEFAULT 0"),
        ("qr_token", "TEXT NOT NULL DEFAULT ''"),
        ("expected_return_time", "TEXT NOT NULL DEFAULT '22:00'"),
        ("actual_return_at", "TEXT NOT NULL DEFAULT ''"),
        ("return_status", "TEXT NOT NULL DEFAULT 'Not Returned'"),
        ("return_beacon_id", "TEXT NOT NULL DEFAULT ''"),
        ("approved_by", "TEXT NOT NULL DEFAULT 'Chief Warden'"),
        ("exit_scanned_at", "TEXT NOT NULL DEFAULT ''"),
        ("return_scanned_at", "TEXT NOT NULL DEFAULT ''"),
    ):
        if column_name not in pass_columns:
            _exec_non_critical_ddl(conn, f"ALTER TABLE leave_passes ADD COLUMN {column_name} {column_definition}", f"leave_passes.{column_name}")
    session_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "attendance_sessions")
    for column_name, column_definition in (
        ("hostel_key", "TEXT NOT NULL DEFAULT ''"),
        ("session_date", "TEXT NOT NULL DEFAULT ''"),
        ("session_secret", "TEXT NOT NULL DEFAULT ''"),
        ("geofence_latitude", "REAL"),
        ("geofence_longitude", "REAL"),
        ("geofence_radius_m", "INTEGER NOT NULL DEFAULT 0"),
        ("geofence_max_accuracy_m", "INTEGER NOT NULL DEFAULT 0"),
    ):
        if column_name not in session_columns:
            _exec_non_critical_ddl(conn, f"ALTER TABLE attendance_sessions ADD COLUMN {column_name} {column_definition}", f"attendance_sessions.{column_name}")
    attendance_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "attendance_records")
    if "exception_reason" not in attendance_columns:
        _exec_non_critical_ddl(conn, "ALTER TABLE attendance_records ADD COLUMN exception_reason TEXT NOT NULL DEFAULT ''", "attendance_records.exception_reason")
    complaint_columns = _table_columns(conn, pg_columns, has_pg_snapshot, "complaints")
    if "wing" not in complaint_columns:
        _exec_non_critical_ddl(conn, "ALTER TABLE complaints ADD COLUMN wing TEXT", "complaints.wing")
    _exec_init_step(
        conn,
        lambda: db_exec(
            conn,
            "UPDATE users SET password = '' "
            "WHERE password IS NOT NULL AND password != '' "
            "AND password NOT LIKE ?",
            (f"{PASSWORD_HASH_PREFIX}%",),
        ),
        "users.password_hash_cleanup",
    )

    # High-Speed B-Tree & Expression Indexes (accelerates UPPER/LOWER filters)
    indexes = [
        "CREATE INDEX IF NOT EXISTS idx_users_upper_id ON users (UPPER(user_id))",
        "CREATE INDEX IF NOT EXISTS idx_users_lower_email ON users (LOWER(email))",
        "CREATE INDEX IF NOT EXISTS idx_users_role_hostel ON users (role, LOWER(hostel_block))",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_device_token_hash "
        "ON users (college_id, device_token_hash) WHERE device_token_hash != ''",
        "CREATE INDEX IF NOT EXISTS idx_complaints_student ON complaints (UPPER(student_id), created_at)",
        "CREATE INDEX IF NOT EXISTS idx_complaints_hostel ON complaints (LOWER(hostel_block), created_at)",
        "CREATE INDEX IF NOT EXISTS idx_complaints_cat ON complaints (UPPER(category), LOWER(routed_to))",
        "CREATE INDEX IF NOT EXISTS idx_events_date_status ON events (date, status)",
        "CREATE INDEX IF NOT EXISTS idx_events_club ON events (UPPER(club_id))",
        "CREATE INDEX IF NOT EXISTS idx_notices_status ON notices (status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_event_albums_event ON event_photo_albums (event_id, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_profile_requests_hostel_status ON student_profile_requests (LOWER(hostel_block), status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_profile_requests_student_status ON student_profile_requests (UPPER(student_id), status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_profile_requests_tenant_hostel_status ON student_profile_requests (college_id, LOWER(hostel_block), status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_profile_requests_tenant_student_status ON student_profile_requests (college_id, UPPER(student_id), status, created_at)",
    ]
    for idx_sql in indexes:
        _run_index_ddl(conn, pg_indexes, has_pg_snapshot, idx_sql)
    for idx_sql in (
        "DROP INDEX IF EXISTS idx_attendance_hostel_day",
        "CREATE INDEX IF NOT EXISTS idx_attendance_logs_hostel_date_student "
        "ON attendance_logs (college_id, LOWER(hostel_block), date, UPPER(student_id))",
        "CREATE INDEX IF NOT EXISTS idx_leave_passes_student ON leave_passes (college_id, UPPER(student_id), created_at)",
        "CREATE INDEX IF NOT EXISTS idx_leave_passes_hostel ON leave_passes (college_id, LOWER(hostel_block), status, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_attendance_expiry ON attendance_sessions (college_id, status, closes_at)",
        "CREATE INDEX IF NOT EXISTS idx_attendance_hostel_status ON attendance_sessions (college_id, LOWER(hostel_block), status, closes_at)",
        "CREATE INDEX IF NOT EXISTS idx_attendance_hostel_history ON attendance_sessions (college_id, LOWER(hostel_block), started_at)",
        "CREATE INDEX IF NOT EXISTS idx_attendance_student ON attendance_records (college_id, UPPER(student_id), marked_at)",
        "CREATE INDEX IF NOT EXISTS idx_webauthn_credentials_user ON webauthn_credentials (college_id, UPPER(user_id))",
        "CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_user ON webauthn_challenges (college_id, UPPER(user_id), purpose, expires_at)",
        "CREATE INDEX IF NOT EXISTS idx_complaints_college_created_at_desc ON complaints (college_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_notices_college_created_at_desc ON notices (college_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_events_college_date_desc ON events (college_id, date DESC)",
        "CREATE INDEX IF NOT EXISTS idx_leave_passes_college_created_at_desc ON leave_passes (college_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_attendance_records_college_session_student ON attendance_records (college_id, session_id, student_id)",
        "CREATE INDEX IF NOT EXISTS idx_security_audit_logs_college_created_at_desc ON security_audit_logs (college_id, created_at DESC)",
        "CREATE INDEX IF NOT EXISTS idx_users_college_role_user ON users (college_id, role, UPPER(user_id))",
    ):
        _run_index_ddl(conn, pg_indexes, has_pg_snapshot, idx_sql)

    seed_svnit_defaults = not bool(
        db_fetchone(
            conn,
            "SELECT 1 FROM users WHERE college_id = 'SVNIT' LIMIT 1",
        )
    )
    default_users = [
        ("FOUNDER", DEFAULT_ADMIN_PASS, "Founder & Ad Admin", "Founder", "Platform Creator & Sponsor Manager", "SVNIT", "All", "-", "Admin", "+91-7906771779", "founder@svnit.ac.in", "Platform Admin", "10072007", ""),
        ("DEAN", DEFAULT_ADMIN_PASS, "Dr. Shweta Shah (Dean SW Office)", "Dean", "Dean Student Welfare (SVNIT)", "SVNIT", "All", "-", "SAC / Admin Block", "0261-2201500", "dean_sw@svnit.ac.in", "Office of Dean Student Welfare", "", ""),
        ("CW_GAJJAR", DEFAULT_ADMIN_PASS, "Gajjar Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Gajjar Bhawan", "-", "Warden Office", "0261-2201659", "warden_gajjar@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_BHABHA", DEFAULT_ADMIN_PASS, "Bhabha Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Bhabha Bhawan", "-", "Warden Office", "0261-2201790", "warden_bhabha@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_MTB", DEFAULT_ADMIN_PASS, "Mother Teresa Bhawan Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Mother Teresa Bhawan", "-", "Warden Office", "0261-2201967", "warden_mtb@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_SVB", DEFAULT_ADMIN_PASS, "Swami Vivekananda Bhawan Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Swami Vivekananda Bhawan", "-", "Warden Office", "0261-2201657", "warden_svb@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_NEHRU", DEFAULT_ADMIN_PASS, "Nehru Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Nehru Bhawan", "-", "Warden Office", "0261-2201703", "warden_nehru@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_TAGORE", DEFAULT_ADMIN_PASS, "Tagore Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Tagore Bhawan", "-", "Warden Office", "0261-2201707", "warden_tagore@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_SARABHAI", DEFAULT_ADMIN_PASS, "Sarabhai Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Sarabhai Bhawan", "-", "Warden Office", "0261-2201793", "warden_sarabhai@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_RAMAN", DEFAULT_ADMIN_PASS, "Raman Bhawan Chief Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Raman Bhawan", "-", "Warden Office", "0261-2201789", "warden_raman@svnit.ac.in", "Hostel Administration", "", ""),
        ("CW_ABVB", DEFAULT_ADMIN_PASS, "Atal Bihari Vajpayee Bhawan Warden Office", "Warden", "Chief Warden / Hostel Office", "SVNIT", "Atal Bihari Vajpayee Bhawan", "-", "Warden Office", "0261-2201880", "warden_abvb@svnit.ac.in", "Hostel Administration", "", ""),
        ("ELECTRICITY", DEFAULT_ADMIN_PASS, "Electrical Maintenance (Central)", "Staff", "Central Department Portal", "SVNIT", "All", "-", "Estate Electrical Wing", "0261-2201555", "electricity@svnit.ac.in", "ELECTRICITY", "", ""),
        ("CCC_LAN", DEFAULT_ADMIN_PASS, "CCC / Internet / LAN (Central)", "Staff", "Central Department Portal", "SVNIT", "All", "-", "Central Computer Centre", "0261-2201566", "ccc_lan@svnit.ac.in", "CCC_LAN", "", ""),
        ("WATER_PLUMBING", DEFAULT_ADMIN_PASS, "Water Cooler & Plumbing (Central)", "Staff", "Central Department Portal", "SVNIT", "All", "-", "Estate Civil & Water Wing", "0261-2201570", "plumbing@svnit.ac.in", "WATER_PLUMBING", "", ""),
        ("CARPENTRY", DEFAULT_ADMIN_PASS, "Carpentry & Furniture (Central)", "Staff", "Central Department Portal", "SVNIT", "All", "-", "Estate Maintenance Wing", "0261-2201575", "carpentry@svnit.ac.in", "CARPENTRY", "", "")
    ]
    for u in (default_users if seed_svnit_defaults else ()):
        _exec_init_step(conn, lambda user=u: upsert_user(conn, user), f"seed_user:{u[0]}")
    for user_id, role, environment_key in (
        ("FOUNDER", "Founder", "FOUNDER_INITIAL_PASSWORD"),
        ("DEAN", "Dean", "DEAN_INITIAL_PASSWORD"),
    ) if seed_svnit_defaults else ():
        initial_password = os.getenv(environment_key, "")
        account = db_exec(
            conn,
            "SELECT password FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = ?",
            ("SVNIT", user_id, role),
        ).fetchone()
        if initial_password:
            if not PASSWORD_MIN_LENGTH <= len(initial_password) <= 128:
                raise RuntimeError(f"{environment_key} must contain 12 to 128 characters.")
            if account and not account["password"]:
                _exec_init_step(
                    conn,
                    lambda: db_exec(
                        conn,
                        "UPDATE users SET password = ? "
                        "WHERE college_id = ? AND UPPER(user_id) = ? AND role = ? "
                        "AND (password IS NULL OR password = '')",
                        (hash_password(initial_password), "SVNIT", user_id, role),
                    ),
                    f"seed_initial_password:{user_id}",
                )
                invalidate_user_cache(user_id)
            account = db_exec(
                conn,
                "SELECT password FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = ?",
                ("SVNIT", user_id, role),
            ).fetchone()
        if (
            os.getenv("DATABASE_URL", "").strip()
            and (not account or not str(account["password"] or "").startswith(PASSWORD_HASH_PREFIX))
        ):
            logger.warning(
                "%s is not configured; %s account password login is unavailable until it is set.",
                environment_key,
                role,
            )
    warden_hostels = (
        db_exec(
            conn,
            "SELECT DISTINCT hostel_block FROM users WHERE college_id = ? AND role = 'Warden' "
            "AND hostel_block IS NOT NULL AND hostel_block NOT IN ('', 'All')",
            (ACTIVE_COLLEGE_ID.get(),),
        ).fetchall()
        if seed_svnit_defaults
        else ()
    )
    for row in warden_hostels:
        hostel_name = row["hostel_block"]
        _exec_init_step(
            conn,
            lambda name=hostel_name: db_exec(
                conn,
                """
                INSERT INTO hostels (hostel_id, name, wings_json, enabled)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (college_id, hostel_id) DO NOTHING
                """,
                (
                    re.sub(r"[^A-Z0-9]+", "_", name.strip().upper()).strip("_"),
                    name,
                    json.dumps([f"Wing {letter}" for letter in "ABCDEFGH"]),
                    1,
                ),
            ),
            f"seed_hostel:{hostel_name}",
        )
    if ACTIVE_COLLEGE_ID.get().casefold() == "svnit":
        if seed_svnit_defaults:
            for hostel_name in (
                "Gajjar Bhawan",
                "Bhabha Bhawan",
                "Swami Vivekananda Bhawan",
                "Mother Teresa Bhawan",
                "Nehru Bhawan",
                "Tagore Bhawan",
                "Raman Bhawan",
                "Sarabhai Bhawan",
            ):
                _exec_init_step(
                    conn,
                    lambda name=hostel_name: db_exec(
                        conn,
                        """
                        INSERT INTO hostels (hostel_id, name, wings_json, enabled)
                        VALUES (?, ?, ?, 1)
                        ON CONFLICT (college_id, hostel_id) DO NOTHING
                        """,
                        (
                            re.sub(r"[^A-Z0-9]+", "_", name.strip().upper()).strip("_"),
                            name,
                            json.dumps([f"Wing {letter}" for letter in "ABCDEFGH"]),
                        ),
                    ),
                    f"seed_hostel:{hostel_name}",
                )
        _exec_init_step(
            conn,
            lambda: db_exec(
                conn,
                """
                UPDATE users
                SET hostel_block = 'Gajjar Bhawan', wing = 'Wing D',
                    authority_title = 'Verified Resident'
                WHERE college_id = 'SVNIT' AND UPPER(user_id) = 'U26CE011'
                  AND LOWER(COALESCE(hostel_block, '')) = 'day scholar'
                  AND UPPER(COALESCE(room, '')) = 'D-315'
                """,
            ),
            "seed_svnit_resident",
        )

    official_svnit_clubs = [
        ("ACM", "ACM Student Chapter SVNIT", "Official Association for Computing Machinery chapter at SVNIT fostering competitive programming, open-source development, AI/ML research, and flagship hackathons like HackDotSlash.", "Dr. Dipti P. Rana & Dr. Mukesh A. Zaveri (DoCSE)", "Student Chairperson — ACM SVNIT", "Annual flagship events: DotSlash Hackathon, CodeSprint, Epiphany & CS Winter of Code."),
        ("DRISHTI", "DRISHTI — Revolutionary Innovation & Robotics Club", "SVNIT's premier technical hobby and robotics innovation lab building autonomous rovers, drones, IoT systems, and competing in national competitions including Robocon.", "Dr. A. D. Darji (DoECE) & Dr. R. N. Patel (DoME)", "Head Coordinator — Team DRISHTI", "Operates out of the DRISHTI Innovation Lab; conducts fresher technical mentorship & workshops."),
        ("GDSC", "Google Developer Student Clubs (GDSC SVNIT)", "University developer community powered by Google Developers focusing on Web, Android, Flutter, Cloud Computing, Machine Learning, and Solution Challenge projects.", "Dr. Bhavesh N. Gohil (DoCSE)", "GDSC Lead — SVNIT Surat", "Conducts Google Cloud Study Jams, DevFest Campus Sessions, and Android Bootcamps."),
        ("CHRD", "CHRD — Center for Human Resource Development", "The official cultural society of SVNIT nurturing talent across Music, Dance (Nritya), Dramatics (Kirdaar), and Fine Arts (Aakriti), and spearheading cultural nights during Sparsh.", "Dr. S. R. Patel & SAC Cultural Committee", "General Secretary (Cultural) / CHRD Convener", "Wings: Raag (Music), Nritya (Dance), Kirdaar (Drama), and Aakriti (Fine Arts)."),
        ("LAC", "LAC — Literary & Debating Club", "Official literary, parliamentary debating, quizzing, creative writing, and public speaking society of SVNIT Surat.", "Dr. Urvashi Kaushal (DoHSS)", "Convener — Literary & Debating Club", "Organises SVNIT Parliamentary Debate, Model United Nations (MUN), and LitFest."),
        ("SCOSH", "SCOSH — Society for Cultivation of Science & Humanities", "Dedicated to cultivating scientific temperament, astronomy observation, research symposia, and interdisciplinary science quizzing across campus.", "Dr. Vipul Kheraj (Department of Physics)", "Convener — SCOSH SVNIT", "Organises InQuest, Night Sky Stargazing Sessions, and National Science Day Conclave."),
        ("SAE", "SAE Collegiate Club — Motorsports & Automotive", "Society of Automotive Engineers chapter designing and fabricating All-Terrain Vehicles (Baja SAE), Formula-style race cars (Phoenix Racing), and Aero Design prototypes.", "Dr. R. D. Shah & Dr. J. V. Menghani (DoME)", "Captain — SAE SVNIT / Phoenix Racing", "Represents SVNIT at SAE BAJA, SUPRA SAEINDIA, and Efficycle competitions."),
        ("CES", "CES — Civil Engineering Society", "Departmental technical society of the Department of Civil Engineering organising Kaizen (Annual Civil Techfest), site visits, AutoCAD/STAAD workshops, and industry lectures.", "Dr. G. J. Joshi & Dr. Kashyap A. Patel (DoCE)", "Student President — CES SVNIT", "Flagship Conclave: Kaizen — Civil Engineering Annual Symposium."),
        ("EES", "EES — Electrical Engineering Society", "Official student chapter of the Department of Electrical Engineering conducting power systems workshops, EV seminars, PCB design bootcamps, and Urja tech events.", "Dr. Sabha Raj Arya & Dr. Basant Kumar (DoEE)", "President — Electrical Engineering Society", "Conducts technical workshops on MATLAB/Simulink, Embedded Systems, and Smart Grids."),
        ("ISF", "ISF — IETE Students' Forum (ECE)", "Institution of Electronics and Telecommunication Engineers student chapter at SVNIT focusing on VLSI, Embedded Systems, Signal Processing, and 5G/IoT innovation.", "Dr. P. N. Patel & Dr. J. N. Sarvaiya (DoECE)", "Chairperson — ISF SVNIT", "Hosts VLSI & Arduino hardware hackathons and electronics design contests."),
        ("CHES", "ChES — Chemical Engineering Society (AIChE)", "Official Chemical Engineering Society and AIChE student chapter promoting process simulation, green energy research, Chem-E-Car, and Siphon (Annual Chemical Techfest).", "Dr. V. N. Lad & Dr. Mausumi Mukhopadhyay (DoChE)", "President — ChES SVNIT", "Flagship Event: Siphon — Annual Chemical Engineering Festival."),
        ("CEV", "CEV — Cutting Edge Visionaries", "Techno-managerial, finance, entrepreneurship, stock market literacy, and startup incubation society of SVNIT Surat.", "Dr. R. K. Jana (DoMS / Applied Math)", "Chief Coordinator — Cutting Edge Visionaries", "Conducts Case Study Competitions, FinStreet Sessions, and Startup Pitching."),
        ("RENESA", "Renesa — Official Campus Media & Magazine", "The official student media body, journalism society, and monthly newsletter/magazine publication house of SVNIT Surat.", "Dr. Urvashi Kaushal (Chief Editor / Faculty Advisor)", "Editor-in-Chief — Renesa SVNIT", "Publishes official campus editions, interviews, and event coverage."),
        ("MALANG", "Malang — Dramatics & Street Play Society", "Official theatre, Nukkad Natak (street play), and stage acting troupe of SVNIT performing social-awareness plays across national collegiate festivals.", "SAC Cultural Faculty Coordinator", "Head Coordinator — Malang SVNIT", "Performs Nukkad Natak, Stage Plays, and Mime at Sparsh and IIT/NIT fests."),
        ("NSS", "NSS & Nirvaan — National Service Scheme SVNIT", "Official community service, blood donation, campus cleanliness, tree plantation, and rural outreach unit of SVNIT Surat.", "Dr. R. N. Patel (NSS Programme Coordinator)", "Student Head — NSS SVNIT Unit", "Organises Blood Donation Camps, Cloth Drives, and Village Education Drives.")
    ]

    for cid, cname, cmission, cadvisor, chead, cextra in (
        official_svnit_clubs if seed_svnit_defaults else ()
    ):
        _exec_init_step(
            conn,
            lambda values=(cid, cname, cmission, cadvisor, chead, cextra): upsert_club(
                conn, (*values, "", "", json.dumps([]), json.dumps([]))
            ),
            f"seed_club:{cid}",
        )
        _exec_init_step(
            conn,
            lambda club_id=cid, club_name=cname: upsert_user(
                conn,
                (club_id, DEFAULT_ADMIN_PASS, club_name, "ClubOrganizer", f"Official Club Portal ({club_id})", "SVNIT", "All", "-", "SAC Office", "0261-2201500", f"{club_id.lower()}@svnit.ac.in", "Student Activity Centre (SAC)", "", "")
            ),
            f"seed_club_user:{cid}",
        )

    default_depts = [
        ("ELECTRICITY", "Electrical Maintenance (Central)", "Central", "All", "⚡"),
        ("CCC_LAN", "CCC / Internet / LAN (Central)", "Central", "All", "🌐"),
        ("WATER_PLUMBING", "Water Cooler & Plumbing (Central)", "Central", "All", "🚰"),
        ("CARPENTRY", "Carpentry & Furniture (Central)", "Central", "All", "🪚")
    ]
    for d in (default_depts if seed_svnit_defaults else ()):
        if USE_POSTGRES:
            _exec_init_step(
                conn,
                lambda department=d: db_exec(
                    conn,
                    "INSERT INTO departments (id, title, type, hostel_block, icon) VALUES (?,?,?,?,?) ON CONFLICT (college_id, id) DO NOTHING",
                    department,
                ),
                f"seed_department:{d[0]}",
            )
        else:
            db_exec(
                conn,
                "INSERT INTO departments (id, title, type, hostel_block, icon) VALUES (?,?,?,?,?) ON CONFLICT (id) DO NOTHING",
                d,
            )

    return


def get_tenant_by_id(college_id: str, fresh: bool = False):
    normalized_id = college_id.strip().upper()
    now = time.time()
    if not fresh:
        with _TENANT_CACHE_LOCK:
            cached = _TENANT_CACHE.get(normalized_id)
            if cached and cached[0] > now:
                return cached[1]

    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM tenants WHERE UPPER(college_id) = ? AND enabled = 1",
            (normalized_id,),
        ).fetchone()
        tenant = dict(row) if row else None
        if tenant:
            tenant["modules"] = normalize_tenant_modules(
                json.loads(tenant.get("modules_json") or "{}")
            )
            with _TENANT_CACHE_LOCK:
                _TENANT_CACHE[normalized_id] = (now + 30.0, tenant)
        return tenant
    finally:
        conn.close()


def email_domain_matches_tenant(domain: str, allowed_domain: str) -> bool:
    normalized_domain = domain.strip().lower().rstrip(".")
    normalized_allowed = allowed_domain.strip().lower().lstrip("@").rstrip(".")
    return bool(
        normalized_domain
        and normalized_allowed
        and (
            normalized_domain == normalized_allowed
            or normalized_domain.endswith(f".{normalized_allowed}")
        )
    )


def normalized_college_email(email: Optional[str], default_local_part: str) -> str:
    tenant = get_tenant_by_id(ACTIVE_COLLEGE_ID.get())
    if not tenant:
        raise HTTPException(status_code=404, detail="This college is not enabled.")
    normalized = (email or f"{default_local_part}@{tenant['allowed_email_domain']}").strip().lower()
    local_part, separator, domain = normalized.partition("@")
    if (
        not separator
        or not re.fullmatch(r"[a-z0-9._%+-]+", local_part)
        or not email_domain_matches_tenant(domain, tenant["allowed_email_domain"])
    ):
        raise HTTPException(
            status_code=400,
            detail=f"Use an email address from @{tenant['allowed_email_domain']} or one of its subdomains.",
        )
    return normalized


_TENANT_HOST_PREFIXES = ("www.", "api.", "edge-api.", "direct-api.")
_INFRA_HOST_EXACT = frozenset({"localhost", "127.0.0.1", "::1", "hms-enterprise-mqvx.onrender.com"})
_INFRA_HOST_SUFFIXES = (".azurewebsites.net", ".vercel.app", ".pages.dev", ".workers.dev")


def _normalize_tenant_host(raw_host: str) -> str:
    host = str(raw_host or "").strip().lower().rstrip(".")
    if not host:
        return ""
    if host.startswith("[") and "]" in host:
        host = host[1:host.index("]")]
    elif ":" in host and host.count(":") == 1:
        host = host.split(":", 1)[0].strip()
    host = host.rstrip(".")
    for prefix in _TENANT_HOST_PREFIXES:
        if host.startswith(prefix) and len(host) > len(prefix):
            host = host[len(prefix):]
            break
    return host


def _is_infrastructure_tenant_host(host: str) -> bool:
    normalized = _normalize_tenant_host(host)
    if not normalized:
        return False
    if normalized in _INFRA_HOST_EXACT:
        return True
    return any(normalized.endswith(suffix) for suffix in _INFRA_HOST_SUFFIXES)


def _lookup_college_id_for_domain(normalized_domain: str) -> Optional[str]:
    if not normalized_domain:
        return None
    now = time.time()
    with _TENANT_CACHE_LOCK:
        cached = _TENANT_DOMAIN_CACHE.get(normalized_domain)
        if cached and cached[0] > now:
            return cached[1]
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT college_id FROM tenants WHERE LOWER(primary_domain) = LOWER(?) AND enabled = 1",
            (normalized_domain,),
        ).fetchone()
        if row:
            college_id = str(row["college_id"]).upper()
            with _TENANT_CACHE_LOCK:
                _TENANT_DOMAIN_CACHE[normalized_domain] = (now + TENANT_CACHE_TTL, college_id)
            return college_id
    finally:
        conn.close()
    return None


def _resolve_college_id_for_domain(domain: str, fallback_domains: tuple = ()) -> str:
    normalized_domain = _normalize_tenant_host(domain)
    if _is_infrastructure_tenant_host(normalized_domain):
        normalized_domain = "svnitcampus.in"
    college_id = _lookup_college_id_for_domain(normalized_domain)
    if college_id:
        return college_id
    if normalized_domain in fallback_domains:
        now = time.time()
        with _TENANT_CACHE_LOCK:
            _TENANT_DOMAIN_CACHE[normalized_domain] = (now + TENANT_CACHE_TTL, "SVNIT")
        return "SVNIT"
    raise HTTPException(status_code=404, detail="This college domain is not configured.")


def resolve_tenant_id(request: Request) -> str:
    fallback_domains = ("svnitcampus.in", "api.svnitcampus.in", "hms-enterprise-mqvx.onrender.com")
    x_campus_domain = _normalize_tenant_host(request.headers.get("x-campus-domain", ""))
    x_forwarded_host = _normalize_tenant_host(
        request.headers.get("x-forwarded-host", "").split(",")[0]
    )
    origin = request.headers.get("origin", "").strip()
    origin_host = _normalize_tenant_host(urlparse(origin).hostname or "") if origin else ""
    referer = request.headers.get("referer", "").strip()
    referer_host = _normalize_tenant_host(urlparse(referer).hostname or "") if referer else ""
    host_header = _normalize_tenant_host(
        request.headers.get("host", "") or (request.url.hostname or "")
    )

    if origin_host and not _is_infrastructure_tenant_host(origin_host):
        registered_origin_college = _lookup_college_id_for_domain(origin_host)
        if registered_origin_college:
            return registered_origin_college

    if x_campus_domain:
        return _resolve_college_id_for_domain(x_campus_domain, fallback_domains=fallback_domains)

    candidates = [
        host
        for host in (x_forwarded_host, origin_host, referer_host, host_header)
        if host
    ]
    for candidate in candidates:
        if not _is_infrastructure_tenant_host(candidate):
            return _resolve_college_id_for_domain(candidate, fallback_domains=fallback_domains)
    for candidate in candidates:
        return _resolve_college_id_for_domain(candidate, fallback_domains=fallback_domains)
    return _resolve_college_id_for_domain("svnitcampus.in", fallback_domains=fallback_domains)


class PasswordLoginReq(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)

class PasswordResetRequestReq(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    turnstile_token: Optional[str] = Field(default="", max_length=2048)

class AccountDeletionReq(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    reason: Optional[str] = Field(default="", max_length=500)

class StaffPasswordSetReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)

class PasswordChangeReq(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=PASSWORD_MIN_LENGTH, max_length=128)

class DeanStaffCreateReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    full_name: str = Field(min_length=1, max_length=160)
    role: str = Field(min_length=1, max_length=40)
    email: Optional[str] = Field(default="", max_length=254)
    department: Optional[str] = Field(default="", max_length=120)
    hostel_block: Optional[str] = Field(default="All", max_length=160)
    phone: Optional[str] = Field(default="", max_length=40)

class DeanStaffEditReq(BaseModel):
    full_name: str = Field(min_length=1, max_length=160)
    email: Optional[str] = Field(default="", max_length=254)
    department: Optional[str] = Field(default="", max_length=120)
    hostel_block: Optional[str] = Field(default="All", max_length=160)
    phone: Optional[str] = Field(default="", max_length=40)

class StudentAccountCreateReq(BaseModel):
    roll_no: str = Field(min_length=1, max_length=64)
    full_name: str = Field(min_length=1, max_length=160)
    department: str = Field(min_length=1, max_length=120)
    year: Optional[str] = Field(default="", max_length=40)
    division: Optional[str] = Field(default="", max_length=80)
    hostel_block: Optional[str] = Field(default="", max_length=160)
    wing: Optional[str] = Field(default="", max_length=80)
    room: Optional[str] = Field(default="", max_length=40)
    phone: Optional[str] = Field(default="", max_length=40)
    email: Optional[str] = Field(default="", max_length=254)
    guardian_phone: Optional[str] = Field(default="", max_length=40)

class StudentProfileReq(BaseModel):
    hostel_block: str = Field(min_length=1, max_length=160)
    wing: Optional[str] = Field(default="", max_length=80)
    room: Optional[str] = Field(default="", max_length=40)
    phone: str = Field(min_length=1, max_length=40)

class CreateDepartmentReq(BaseModel):
    dept_id: Optional[str] = Field(default=None, max_length=64)
    name: Optional[str] = Field(default=None, max_length=160)
    title: Optional[str] = Field(default=None, max_length=160)
    dept_type: str = Field(default="Central", max_length=40)
    hostel_block: Optional[str] = Field(default="All", max_length=160)
    icon: Optional[str] = Field(default="🛠️", max_length=16)
    email: Optional[str] = Field(default=None, max_length=254)

class ClubCreateReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=160)
    email: Optional[str] = Field(default=None, max_length=254)
    mission: Optional[str] = Field(default="", max_length=2000)
    faculty_advisor: Optional[str] = Field(default="", max_length=160)
    head_coordinator: Optional[str] = Field(default="", max_length=160)

class WardenCreateReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    hostel_block: str = Field(min_length=1, max_length=160)
    email: Optional[str] = Field(default=None, max_length=254)
    phone: Optional[str] = Field(default="0261-2201600", max_length=40)

class StudentManualAddReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    full_name: str = Field(min_length=1, max_length=160)
    hostel_block: str = Field(min_length=1, max_length=160)
    wing: Optional[str] = Field(default="Wing A", max_length=80)
    room: str = Field(min_length=1, max_length=40)
    department: str = Field(min_length=1, max_length=120)
    year: Optional[str] = Field(default="1st Year", max_length=40)
    dob: Optional[str] = Field(default="", max_length=40)
    phone: Optional[str] = Field(default="", max_length=40)
    guardian_phone: Optional[str] = Field(default="", max_length=40)
    email: Optional[str] = Field(default="", max_length=254)

class WardenStudentUpdateReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    hostel_block: str = Field(min_length=1, max_length=160)
    wing: Optional[str] = Field(default="", max_length=80)
    room: Optional[str] = Field(default="", max_length=40)
    full_name: Optional[str] = Field(default=None, max_length=160)
    department: Optional[str] = Field(default=None, max_length=120)
    year: Optional[str] = Field(default=None, max_length=40)
    phone: Optional[str] = Field(default="", max_length=40)
    guardian_phone: Optional[str] = Field(default="", max_length=40)

class ComplaintCreateReq(BaseModel):
    student_id: Optional[str] = Field(default="", max_length=64)
    category: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=2000)

class StaffResolveReq(BaseModel):
    ticket_id: str = Field(min_length=1, max_length=64)
    status: Optional[str] = Field(default="Awaiting Confirmation", max_length=60)
    staff_remark: Optional[str] = Field(default="", max_length=1000)
    remark: Optional[str] = Field(default="", max_length=1000)

class StudentVerifyReq(BaseModel):
    ticket_id: str = Field(min_length=1, max_length=64)
    satisfied: bool

class ClubUpdateInfoReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    mission: str = Field(min_length=1, max_length=2000)
    extra_dean_info: str = Field(default="", max_length=2000)
    faculty_advisor: Optional[str] = Field(default=None, max_length=160)
    head_coordinator: Optional[str] = Field(default=None, max_length=160)
    banner_url: Optional[str] = Field(default=None, max_length=2048)
    logo_url: Optional[str] = Field(default=None, max_length=2048)

class ClubMemberAddReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=160)
    roll: str = Field(min_length=1, max_length=64)
    position: str = Field(min_length=1, max_length=120)
    phone: Optional[str] = Field(default="", max_length=40)
    year: Optional[str] = Field(default="", max_length=40)
    department: Optional[str] = Field(default="", max_length=120)

class ClubMemberRemoveReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    index: int = Field(ge=0, le=5000)

class ClubGalleryAddReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    media_type: str = Field(min_length=1, max_length=40)
    media_url: str = Field(min_length=1, max_length=2048)
    caption: str = Field(min_length=1, max_length=300)

class EventRequisitionReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=200)
    date: str = Field(min_length=1, max_length=40)
    start_time: str = Field(min_length=1, max_length=20)
    end_time: str = Field(min_length=1, max_length=20)
    venue: str = Field(min_length=1, max_length=200)
    submitted_by: Optional[str] = Field(default="", max_length=160)
    description: Optional[str] = Field(default="", max_length=4000)
    budget: Optional[str] = Field(default="", max_length=120)
    funding_source: Optional[str] = Field(default="", max_length=160)
    chief_guest: Optional[str] = Field(default="", max_length=300)
    expected_attendance: Optional[str] = Field(default="", max_length=80)
    logistics_needs: Optional[str] = Field(default="", max_length=1000)
    image_url: Optional[str] = Field(default="", max_length=2048)
    registration_link: Optional[str] = Field(default="", max_length=2048)
    custom_fields: Optional[List[Dict[str, str]]] = []

class EventRsvpReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    student_id: Optional[str] = Field(default="", max_length=64)

class EventFeedbackReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    rating: int = Field(ge=1, le=5)
    review: str = Field(min_length=1, max_length=2000)

class EventPhotoAlbumReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    album_url: str = Field(min_length=1, max_length=2048)
    caption: str = Field(min_length=1, max_length=120)

class StudentProfileChangeReq(BaseModel):
    hostel_block: Optional[str] = Field(default=None, max_length=160)
    room: Optional[str] = Field(default=None, max_length=40)
    wing: Optional[str] = Field(default=None, max_length=80)
    phone: Optional[str] = Field(default=None, max_length=40)

class ProfileRequestReviewReq(BaseModel):
    request_id: str = Field(min_length=1, max_length=64)
    decision: str = Field(min_length=1, max_length=20)
    remark: Optional[str] = Field(default="", max_length=500)

class NoticeCreateReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=200)
    message: str = Field(min_length=1, max_length=4000)
    target_branch: str = Field(default="All Branches", max_length=120)
    target_year: str = Field(default="All Years", max_length=80)
    image_url: Optional[str] = Field(default="", max_length=2048)
    attachment_base64: Optional[str] = Field(default="", max_length=8_000_000)
    attachment_content_type: Optional[str] = Field(default="application/octet-stream", max_length=120)
    attachment_filename: Optional[str] = Field(default="attachment", max_length=160)
    registration_link: Optional[str] = Field(default="", max_length=2048)
    custom_fields: Optional[List[Dict[str, str]]] = []


class DevicePushTokenReq(BaseModel):
    token: str = Field(min_length=10, max_length=4096)
    platform: Optional[str] = Field(default="android", max_length=32)


class PresignUploadReq(BaseModel):
    scope: str = Field(min_length=1, max_length=40)
    filename: str = Field(min_length=1, max_length=160)
    content_type: Optional[str] = Field(default="application/octet-stream", max_length=120)

class AdCreateReq(BaseModel):
    sponsor_tag: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    subtitle: str = Field(min_length=1, max_length=300)
    badge_text: Optional[str] = Field(default="", max_length=40)
    cta_text: Optional[str] = Field(default="Learn more", max_length=40)
    target_url: str = Field(min_length=1, max_length=2048)
    image_url: Optional[str] = Field(default="", max_length=2048)
    bg_gradient: Optional[str] = Field(
        default="linear-gradient(135deg, #002970 0%, #0284C7 100%)",
        max_length=100,
    )
    days_valid: int = Field(default=15, ge=1, le=365)

class TenantCreateReq(BaseModel):
    college_id: str
    college_name: str
    primary_domain: str
    allowed_email_domain: str
    timezone: str = "Asia/Kolkata"
    initial_dean_id: str
    initial_dean_name: str
    initial_dean_email: str
    initial_dean_password: Optional[str] = ""
    logo_url: Optional[str] = ""
    modules: Optional[Dict[str, bool]] = None

class TenantModulesReq(BaseModel):
    modules: Dict[str, bool]

class AcademicYearRolloverReq(BaseModel):
    academic_year: str = Field(min_length=4, max_length=20)

class RazorpayCustomerIdReq(BaseModel):
    razorpay_customer_id: str = Field(default="", max_length=80)

class HostelConfigReq(BaseModel):
    name: str
    wings: Optional[List[str]] = None

class AcademicConfigReq(BaseModel):
    departments: List[str] = Field(default_factory=list)
    years: List[str] = Field(default_factory=list)
    divisions: List[str] = Field(default_factory=list)

class AttendanceConfigReq(BaseModel):
    start_time: str
    end_time: str
    wing_beacons: Optional[Dict[str, str]] = None
    test_mode: Optional[bool] = None

class GateSecurityCreateReq(BaseModel):
    user_id: str
    full_name: str
    email: str
    phone: Optional[str] = ""

class OutpassCreateReq(BaseModel):
    pass_type: str
    destination: str
    purpose: str
    departure_at: str
    return_at: str

class OutpassReviewReq(BaseModel):
    pass_id: str
    decision: str
    departure_at: Optional[str] = None
    return_at: Optional[str] = None
    remark: Optional[str] = ""

class GateScanReq(BaseModel):
    code: str
    direction: str


class HostelPassScanReq(BaseModel):
    qr_payload: Optional[Any] = None
    code: Optional[str] = None


class HostelComplaintStatusReq(BaseModel):
    status: str = Field(min_length=1, max_length=60)
    staff_remark: Optional[str] = Field(default="", max_length=1000)
    remark: Optional[str] = Field(default="", max_length=1000)

class AttendanceExceptionReq(BaseModel):
    session_id: str
    student_id: str
    reason: str
    status: str = "Present"

class WebAuthnChallengeReq(BaseModel):
    challenge_id: str
    credential: Dict
    qr_code: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    accuracy_m: Optional[float] = None

class AttendanceOptionsReq(BaseModel):
    session_id: str
    qr_code: str
    latitude: float
    longitude: float
    accuracy_m: float

class AttendanceStartReq(BaseModel):
    hostel_block: Optional[str] = None

class BiometricUnlockReq(BaseModel):
    student_id: str

class BiometricEnrollReq(BaseModel):
    challenge_id: str
    credential: Dict
    device_hardware_id: str
    biometric_cred_id: Optional[str] = None

class AttendanceBeaconOptionsReq(BaseModel):
    biometric_cred_id: str
    device_hardware_id: str
    wing_beacon_id: str
    rssi: int
    simulated: bool = False

class AttendanceBeaconMarkReq(AttendanceBeaconOptionsReq):
    challenge_id: str
    credential: Dict

class DeviceBindingRegisterReq(BaseModel):
    # Ignore obsolete device metadata while requiring the current enrollment
    # images and cryptographic binding fields.
    model_config = {"extra": "ignore"}

    device_binding_token: str
    reference_image_base64: str = Field(min_length=100, max_length=6_000_000)
    embedding_image_base64: str = Field(min_length=100, max_length=1_000_000)
    consent_confirmed: bool
    device_public_key: str = Field(min_length=80, max_length=4096)

class DeviceBeaconMarkReq(BaseModel):
    model_config = {"extra": "forbid"}

    device_binding_token: str
    wing_beacon_id: str
    rssi: int
    raw_rotating_payload_hex: str = Field(default="", max_length=512)
    rssi_samples: List[int] = Field(default_factory=list, min_length=3, max_length=20)
    simulated: bool = False
    embedding: List[float] = Field(min_length=128, max_length=128)
    challenge_nonce: str = Field(min_length=20, max_length=128)
    blink_ear_curve: List[float] = Field(min_length=3, max_length=120)
    yaw_delta: float
    head_gesture: str
    rgb_reflection_delta: float
    rgb_reflection_samples: List[List[float]] = Field(min_length=2, max_length=2)
    signed_timestamp: int
    signature: str = Field(min_length=80, max_length=1024)

class LeaveApplyReq(BaseModel):
    leave_type: str
    from_date: str
    to_date: str
    destination: str
    reason: str
    parent_phone: str = ""
    expected_return_time: Optional[str] = None

class LeaveActionReq(BaseModel):
    pass_id: str
    status: str
    warden_remark: str = ""

class LeaveReturnOptionsReq(BaseModel):
    pass_id: str
    biometric_cred_id: str
    device_hardware_id: str
    wing_beacon_id: str
    rssi: int
    simulated: bool = False

class LeaveReturnMarkReq(LeaveReturnOptionsReq):
    challenge_id: str
    credential: Dict

class DeviceLeaveReturnReq(BaseModel):
    model_config = {"extra": "forbid"}

    pass_id: str
    device_binding_token: str
    wing_beacon_id: str
    rssi: int
    simulated: bool = False
    live_image_base64: str = Field(min_length=100, max_length=6_000_000)


def is_tenant_email(email: str) -> bool:
    if email.count("@") != 1:
        return False
    local_part, domain = email.rsplit("@", 1)
    if not local_part or any(character.isspace() for character in local_part):
        return False
    tenant = get_tenant_by_id(ACTIVE_COLLEGE_ID.get())
    return bool(tenant and email_domain_matches_tenant(domain, tenant["allowed_email_domain"]))


def get_account_by_id(user_id: str, conn=None):
    uid = user_id.strip().upper()
    cache_key = (ACTIVE_COLLEGE_ID.get(), uid)
    now = time.time()
    with _USER_AUTH_CACHE_LOCK:
        cached = _USER_AUTH_CACHE.get(cache_key)
        if cached and cached[0] > now:
            return cached[1]

    owns_conn = conn is None
    if owns_conn:
        conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), uid),
        ).fetchone()
    finally:
        if owns_conn:
            conn.close()
    if row:
        account_dict = dict(row)
        with _USER_AUTH_CACHE_LOCK:
            _USER_AUTH_CACHE[cache_key] = (now + USER_CACHE_TTL, account_dict)
        return account_dict
    return None


def _link_attendance_v2_student(conn, student_id: str):
    linker = globals().get("_attendance_v2_link_student_records")
    if linker:
        linker(conn, ACTIVE_COLLEGE_ID.get(), student_id)


def _is_token_revoked(token: str) -> bool:
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    try:
        conn = get_conn()
    except Exception:
        return False
    try:
        row = db_exec(
            conn,
            "SELECT 1 FROM revoked_tokens WHERE token_hash = ? AND expires_at >= ?",
            (token_hash, int(time.time())),
        ).fetchone()
        return bool(row)
    except Exception:
        return False
    finally:
        conn.close()


def account_from_bearer(request: Request):
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    if scheme.lower() != "bearer" or not credential:
        raise HTTPException(status_code=401, detail="Please sign in to continue.")

    token_claims = verify_session_token(credential)
    if token_claims:
        token_user_id, token_college_id, token_password_fingerprint = token_claims
        if token_college_id != ACTIVE_COLLEGE_ID.get().upper():
            raise HTTPException(status_code=403, detail="This session belongs to a different college.")
        if _is_token_revoked(credential):
            raise HTTPException(status_code=401, detail="This session has been signed out. Please sign in again.")
        account = get_account_by_id(token_user_id)
        if account:
            if account.get("role") in STAFF_LOGIN_ROLES and not str(account.get("password") or "").startswith(PASSWORD_HASH_PREFIX):
                raise HTTPException(
                    status_code=401,
                    detail="This account needs a password set by its administrator. Contact your college office.",
                )
            if token_password_fingerprint is None:
                raise HTTPException(status_code=401, detail="Please sign in again with your username and password.")
            expected_fingerprint = hmac.new(
                AUTH_SECRET.encode(),
                (account.get("password") or "").encode(),
                hashlib.sha256,
            ).hexdigest()
            if not hmac.compare_digest(token_password_fingerprint, expected_fingerprint):
                raise HTTPException(status_code=401, detail="Password changed. Please sign in again.")
            return account

    raise HTTPException(status_code=401, detail="Invalid or expired session. Please sign in again.")


def _is_event_completed(event: Dict) -> bool:
    status = str(event["status"]).strip().lower()
    if status == "completed":
        return True
    if status != "approved":
        return False

    try:
        scheduled_end = datetime.fromisoformat(
            f"{event['date']}T{event['end_time']}"
        ).replace(tzinfo=timezone(timedelta(hours=5, minutes=30)))
    except (KeyError, TypeError, ValueError):
        return False
    return scheduled_end <= datetime.now(timezone(timedelta(hours=5, minutes=30)))


def _event_feedback_without_identity(feedbacks: List[Dict]) -> List[Dict]:
    return [
        {"rating": item.get("rating"), "review": item.get("review", "")}
        for item in feedbacks
        if isinstance(item, dict)
    ]


def module_for_api_path(path: str) -> Optional[str]:
    if path.startswith(("/api/complaints", "/api/departments")):
        return "grievances"
    if path.startswith(("/api/unicore/", "/api/notices")):
        return "event_radar"
    if (
        path.startswith(("/api/attendance/", "/api/biometric/"))
        or path in {
            "/api/warden/unlock-biometric",
            "/api/warden/attendance-config",
        }
    ):
        return "attendance"
    if path.startswith("/api/attendance-v2/courses") or path == "/api/attendance-v2/student/class-summary":
        return "class_attendance"
    if (
        path.startswith(("/api/attendance-v2/hostel", "/api/attendance-v2/device"))
        or path == "/api/attendance-v2/student/hostel-history"
    ):
        return "hostel_attendance"
    if path.startswith(("/api/outpasses", "/api/leave")):
        return "gate_outpass"
    return None


def require_tenant_module(path: str, tenant: dict) -> None:
    module = module_for_api_path(path)
    if module and tenant.get("modules", {}).get(module) is not True:
        raise HTTPException(
            status_code=404,
            detail="This module is not enabled for your college.",
        )


def _prepare_api_request_sync(request: Request, is_open_path: bool):
    if not USE_POSTGRES and not _DB_INITIALIZED:
        ensure_db_initialized()
    college_id = resolve_tenant_id(request)
    tenant = get_tenant_by_id(college_id)
    if not tenant:
        raise HTTPException(status_code=404, detail="This college is not enabled.")
    ACTIVE_COLLEGE_ID.set(college_id)
    if is_open_path:
        return college_id, college_id, tenant, None

    account = account_from_bearer(request)
    if request.url.path.startswith("/api/founder/") and account["role"] != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    active_college_id = "*" if request.url.path.startswith("/api/founder/tenants") else college_id
    ACTIVE_COLLEGE_ID.set(active_college_id)

    require_tenant_module(request.url.path, tenant)
    if account.get("college_id") != college_id:
        raise HTTPException(status_code=403, detail="This account does not belong to this college.")

    if account.get("password_reset_required") and request.url.path not in {
        "/api/auth/me",
        "/api/auth/password",
        "/api/auth/logout",
    }:
        raise HTTPException(
            status_code=428,
            detail={
                "code": "PASSWORD_CHANGE_REQUIRED",
                "message": "Change your temporary password before continuing.",
            },
        )
    return college_id, active_college_id, tenant, account


@app.middleware("http")
async def require_authentication(request: Request, call_next):
    if request.url.path == "/api/health":
        return await call_next(request)
    open_paths = {
        "/api/login",
        "/api/auth/login",
        "/api/auth/password-reset-requests",
        "/api/hostels",
        "/api/hostels/config",
        "/api/tenant",
        "/api/app/latest-apk",
        "/api/attendance/esp32-batch",
        "/api/attendance/esp32-active-session",
    }
    if not request.url.path.startswith("/api/") or request.method == "OPTIONS":
        return await call_next(request)
    tenant_token = ACTIVE_COLLEGE_ID.set("SVNIT")
    try:
        is_open_path = request.url.path in open_paths
        college_id, active_college_id, tenant, account = await asyncio.to_thread(
            _prepare_api_request_sync,
            request,
            is_open_path,
        )
        ACTIVE_COLLEGE_ID.set(active_college_id)
        request.state.college_id = college_id
        request.state.tenant = tenant
        if account is not None:
            request.state.user = account
        if request.url.path.startswith("/api/attendance-v2/"):
            _maybe_schedule_db_init()
        return await call_next(request)
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    finally:
        ACTIVE_COLLEGE_ID.reset(tenant_token)


@app.get("/")
def root():
    return {
        "status": "online",
        "app": "svnitcampus",
        "database_mode": "Cloud PostgreSQL (Pooled)" if USE_POSTGRES else "Local SQLite (WAL)"
    }


@app.get("/api/health")
def health_check():
    _maybe_schedule_db_init()
    with _DB_INIT_STATE_LOCK:
        db_init_stage = DB_INIT_STAGE
        db_init_error = DB_INIT_ERROR
        db_init_attempts = DB_INIT_ATTEMPTS
    return {
        "ok": True,
        "ts": int(time.time()),
        "status": "ok",
        "app": "svnitcampus",
        "database_mode": "Cloud PostgreSQL (Pooled)" if USE_POSTGRES else "Local SQLite (WAL)",
        "db_initialized": _DB_INITIALIZED,
        "db_init_stage": db_init_stage,
        "db_init_error": db_init_error,
        "db_init_attempts": db_init_attempts,
    }


@app.get("/api/founder/tenants")
def list_tenants(request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    conn = get_conn()
    try:
        rows = db_exec(conn, "SELECT * FROM tenants ORDER BY college_name").fetchall()
        account_counts = {
            row["college_id"]: dict(row)
            for row in db_exec(
                conn,
                """
                SELECT college_id,
                    SUM(CASE WHEN UPPER(role) = 'STUDENT' THEN 1 ELSE 0 END) AS student_count,
                    SUM(CASE WHEN UPPER(role) IN ('DEAN', 'STUDENTONBOARDING', 'BEACONMANAGER') THEN 1 ELSE 0 END) AS main_account_count
                FROM users
                GROUP BY college_id
                """,
            ).fetchall()
        }
        result = []
        for row in rows:
            item = dict(row)
            counts = account_counts.get(item["college_id"], {})
            item["student_count"] = counts.get("student_count", 0)
            item["main_account_count"] = counts.get("main_account_count", 0)
            item["modules"] = normalize_tenant_modules(
                json.loads(row["modules_json"] or "{}")
            )
            result.append(item)
        return result
    finally:
        conn.close()


def _razorpay_get_json(resource: str, params: Dict[str, str], key_id: str, key_secret: str) -> Dict:
    query = urlencode(params)
    url = f"https://api.razorpay.com/v1/{resource}?{query}"
    authorization = base64.b64encode(f"{key_id}:{key_secret}".encode("utf-8")).decode("ascii")
    request = URLRequest(
        url,
        headers={"Authorization": f"Basic {authorization}", "Accept": "application/json"},
        method="GET",
    )
    try:
        with urlopen(request, timeout=10) as response:
            raw = response.read(2_000_001)
    except HTTPError as error:
        logger.warning("Razorpay billing request failed with status %s.", error.code)
        raise HTTPException(
            status_code=502,
            detail="Razorpay could not provide billing status. Check the server credentials and try again.",
        ) from error
    except URLError as error:
        logger.warning("Razorpay billing service is unavailable: %s", error.reason)
        raise HTTPException(
            status_code=502,
            detail="Razorpay is unavailable. Try loading billing status again later.",
        ) from error
    except TimeoutError as error:
        logger.warning("Razorpay billing request timed out.")
        raise HTTPException(
            status_code=502,
            detail="Razorpay did not respond in time. Try loading billing status again later.",
        ) from error
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=502, detail="Razorpay returned an oversized billing response.")
    try:
        payload = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=502, detail="Razorpay returned an invalid billing response.") from error
    if not isinstance(payload, dict):
        raise HTTPException(status_code=502, detail="Razorpay returned an invalid billing response.")
    return payload


def _razorpay_list_subscriptions(key_id: str, key_secret: str):
    items = []
    skip = 0
    for _ in range(20):
        payload = _razorpay_get_json(
            "subscriptions",
            {"count": "100", "skip": str(skip)},
            key_id,
            key_secret,
        )
        batch = payload.get("items")
        if not isinstance(batch, list):
            raise HTTPException(status_code=502, detail="Razorpay returned an invalid subscription list.")
        items.extend(item for item in batch if isinstance(item, dict))
        if len(batch) < 100:
            return items, True
        skip += len(batch)
    return items, False


def _razorpay_iso_date(value):
    try:
        timestamp = int(value)
    except (TypeError, ValueError):
        return None
    if timestamp <= 0:
        return None
    try:
        return datetime.fromtimestamp(timestamp, timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


@app.put("/api/founder/tenants/{college_id}/razorpay-customer")
def update_founder_tenant_razorpay_customer(
    college_id: str,
    req: RazorpayCustomerIdReq,
    request: Request,
):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    if not get_tenant_by_id(normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    customer_id = req.razorpay_customer_id.strip()
    if customer_id and not re.fullmatch(r"cust_[A-Za-z0-9]{14}", customer_id):
        raise HTTPException(status_code=422, detail="Enter a valid Razorpay customer ID.")
    conn = get_conn()
    try:
        result = db_exec(
            conn,
            "UPDATE tenants SET razorpay_customer_id = ? WHERE college_id = ?",
            (customer_id, normalized_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="College not found.")
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()
    _invalidate_tenant_cache(normalized_id)
    return {"success": True, "razorpay_customer_id": customer_id}


@app.get("/api/founder/tenants/{college_id}/billing-status")
def get_founder_tenant_billing_status(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    tenant = get_tenant_by_id(normalized_id, fresh=True)
    if not tenant:
        raise HTTPException(status_code=404, detail="College not found.")
    customer_id = str(tenant.get("razorpay_customer_id") or "")
    key_id = os.getenv("RAZORPAY_KEY_ID", "").strip()
    key_secret = os.getenv("RAZORPAY_KEY_SECRET", "").strip()
    if not key_id or not key_secret:
        return {
            "status": "not_configured",
            "message": "Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the backend environment.",
            "razorpay_customer_id": customer_id,
            "subscriptions": [],
            "invoices": [],
        }
    if not customer_id:
        return {
            "status": "missing_customer_id",
            "message": "Add this college’s Razorpay Customer ID to load its billing status.",
            "razorpay_customer_id": "",
            "subscriptions": [],
            "invoices": [],
        }

    all_subscriptions, scan_complete = _razorpay_list_subscriptions(key_id, key_secret)
    subscriptions = [
        {
            "id": item.get("id"),
            "status": item.get("status"),
            "plan_id": item.get("plan_id"),
            "charge_at": _razorpay_iso_date(item.get("charge_at")),
            "current_end": _razorpay_iso_date(item.get("current_end")),
            "paid_count": item.get("paid_count"),
            "total_count": item.get("total_count"),
            "created_at": _razorpay_iso_date(item.get("created_at")),
        }
        for item in all_subscriptions
        if item.get("customer_id") == customer_id
    ]
    subscriptions.sort(key=lambda item: item["created_at"] or "", reverse=True)

    invoice_payload = _razorpay_get_json(
        "invoices",
        {"customer_id": customer_id, "count": "100"},
        key_id,
        key_secret,
    )
    invoice_items = invoice_payload.get("items")
    if not isinstance(invoice_items, list):
        raise HTTPException(status_code=502, detail="Razorpay returned an invalid invoice list.")
    invoices = [
        {
            "id": item.get("id"),
            "invoice_number": item.get("invoice_number") or item.get("receipt"),
            "status": item.get("status"),
            "amount": item.get("amount"),
            "amount_paid": item.get("amount_paid"),
            "amount_due": item.get("amount_due"),
            "currency": item.get("currency"),
            "date": _razorpay_iso_date(item.get("date")),
            "paid_at": _razorpay_iso_date(item.get("paid_at")),
            "expire_by": _razorpay_iso_date(item.get("expire_by")),
        }
        for item in invoice_items
        if isinstance(item, dict) and item.get("customer_id") == customer_id
    ]
    invoices.sort(key=lambda item: item["date"] or "", reverse=True)
    return {
        "status": "ready",
        "razorpay_customer_id": customer_id,
        "subscription_scan_complete": scan_complete,
        "subscriptions": subscriptions[:10],
        "invoices": invoices[:10],
    }


def _tenant_main_account_id(prefix: str, college_id: str) -> str:
    digest = hashlib.sha256(college_id.encode("utf-8")).hexdigest()[:10].upper()
    return f"{prefix}_{college_id[:25]}_{digest}"


@app.post("/api/founder/tenants")
def create_tenant(req: TenantCreateReq, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    if not USE_POSTGRES:
        raise HTTPException(
            status_code=503,
            detail="Tenant provisioning requires the shared PostgreSQL database with row-level security.",
        )

    college_id = req.college_id.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", college_id):
        raise HTTPException(status_code=400, detail="Use a 2–40 character college ID with letters, numbers, - or _.")
    college_name = req.college_name.strip()
    if not college_name or len(college_name) > 160:
        raise HTTPException(status_code=400, detail="Enter a college name up to 160 characters.")
    college_timezone = req.timezone.strip()
    try:
        ZoneInfo(college_timezone)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Enter a valid IANA time zone.") from error

    supplied_domain = req.primary_domain.strip().lower()
    parsed_domain = urlparse(supplied_domain if "://" in supplied_domain else f"//{supplied_domain}")
    domain = (parsed_domain.hostname or "").rstrip(".")
    try:
        supplied_port = parsed_domain.port
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Enter the approved custom domain without a path or port.") from error
    if (
        not domain
        or parsed_domain.path not in {"", "/"}
        or supplied_port is not None
        or parsed_domain.username is not None
        or parsed_domain.password is not None
        or parsed_domain.query
        or parsed_domain.fragment
        or (parsed_domain.scheme and parsed_domain.scheme != "https")
        or domain in {"localhost", "svnitcampus.in", "api.svnitcampus.in"}
        or not re.fullmatch(r"(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", domain)
    ):
        raise HTTPException(status_code=400, detail="Enter the approved custom domain without a path or port.")

    allowed_domain = req.allowed_email_domain.strip().lower().lstrip("@").rstrip(".")
    if not re.fullmatch(r"(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", allowed_domain):
        raise HTTPException(status_code=400, detail="Enter a valid approved email domain.")
    dean_id = req.initial_dean_id.strip().upper()
    dean_name = req.initial_dean_name.strip()
    dean_email = req.initial_dean_email.strip().lower()
    dean_temporary_password = generate_temporary_password()
    dean_local_part, separator, dean_email_domain = dean_email.partition("@")
    if (
        not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", dean_id)
        or not dean_name
        or len(dean_name) > 160
        or not separator
        or not re.fullmatch(r"[a-z0-9._%+-]+", dean_local_part)
        or not email_domain_matches_tenant(dean_email_domain, allowed_domain)
    ):
        raise HTTPException(status_code=400, detail="Provide an initial Dean account using the approved college email domain.")
    if req.logo_url:
        logo_url = urlparse(req.logo_url.strip())
        if logo_url.scheme != "https" or not logo_url.netloc:
            raise HTTPException(status_code=400, detail="College logo URL must use HTTPS.")

    modules = dict(TENANT_MODULE_DEFAULTS)
    if req.modules is not None:
        unknown = set(req.modules) - set(modules)
        if unknown:
            raise HTTPException(status_code=400, detail=f"Unknown module: {sorted(unknown)[0]}.")
        modules.update(req.modules)

    conn = get_conn()
    initial_accounts = []
    try:
        db_exec(
            conn,
            """
            INSERT INTO tenants
                (college_id, college_name, primary_domain, allowed_email_domain, timezone, logo_url, modules_json, enabled, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                college_id,
                college_name,
                domain,
                allowed_domain,
                college_timezone,
                (req.logo_url or "").strip(),
                json.dumps(modules),
                1,
                datetime.now().isoformat(timespec="seconds"),
            ),
        )
        db_exec(conn, "SELECT set_config('app.college_id', ?, true)", (college_id,))
        college_token = ACTIVE_COLLEGE_ID.set(college_id)
        try:
            account_specs = [
                (dean_id, dean_name, "Dean", f"Dean Student Welfare ({college_name})", dean_email, "Student Welfare", dean_temporary_password),
                (
                    _tenant_main_account_id("ONB", college_id),
                    f"Student Onboarding Staff ({college_name})",
                    "StudentOnboarding",
                    "Student Onboarding Staff",
                    "",
                    "Student Onboarding",
                    generate_temporary_password(),
                ),
                (
                    _tenant_main_account_id("BCN", college_id),
                    f"Beacon Manager ({college_name})",
                    "BeaconManager",
                    "Beacon Manager",
                    "",
                    "Beacon Management",
                    generate_temporary_password(),
                ),
            ]
            for account_id, name, role, title, email, department, temporary_password in account_specs:
                upsert_user(
                    conn,
                    (
                        account_id,
                        hash_temporary_password(temporary_password),
                        name,
                        role,
                        title,
                        college_id,
                        "All",
                        "-",
                        "Administration",
                        "",
                        email,
                        department,
                        "",
                        "",
                    ),
                )
                db_exec(
                    conn,
                    "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                    (college_id, account_id),
                )
                initial_accounts.append(
                    {
                        "user_id": account_id,
                        "full_name": name,
                        "role": role,
                        "temporary_password": temporary_password,
                    }
                )
        finally:
            ACTIVE_COLLEGE_ID.reset(college_token)
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    except Exception as error:
        conn.rollback()
        if psycopg2 is not None and isinstance(error, psycopg2.IntegrityError):
            raise HTTPException(
                status_code=409,
                detail="That college ID or custom domain is already configured.",
            ) from error
        logger.exception("Could not provision college tenant %s", college_id)
        raise
    finally:
        conn.close()
    _invalidate_tenant_cache(college_id)
    return {
        "success": True,
        "college_id": college_id,
        "domain": domain,
        "initial_dean_id": dean_id,
        "temporary_password": dean_temporary_password,
        "accounts": initial_accounts,
        "modules": modules,
    }


@app.get("/api/founder/tenants/{college_id}/accounts")
def list_founder_tenant_accounts(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    if not get_tenant_by_id(normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT user_id, full_name, role, email, phone, hostel_block, department,
                   password, password_reset_required
            FROM users
            WHERE college_id = ? AND role IN ('Dean', 'StudentOnboarding', 'BeaconManager')
            ORDER BY role, full_name, user_id
            """,
            (normalized_id,),
        ).fetchall()
        return [
            {
                "user_id": row["user_id"],
                "full_name": row["full_name"],
                "role": row["role"],
                "email": row["email"],
                "phone": row["phone"],
                "hostel_block": row["hostel_block"],
                "department": row["department"],
                "has_password": str(row["password"] or "").startswith(PASSWORD_HASH_PREFIX),
                "password_reset_required": bool(row["password_reset_required"]),
                "can_manage": True,
            }
            for row in rows
        ]
    finally:
        conn.close()


@app.post("/api/founder/tenants/{college_id}/accounts/provision")
def provision_founder_tenant_accounts(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    tenant = get_tenant_by_id(normalized_id, fresh=True)
    if not tenant:
        raise HTTPException(status_code=404, detail="College not found.")
    account_specs = (
        ("StudentOnboarding", "ONB", f"Student Onboarding Staff ({tenant['college_name']})", "Student Onboarding"),
        ("BeaconManager", "BCN", f"Beacon Manager ({tenant['college_name']})", "Beacon Management"),
    )
    college_token = ACTIVE_COLLEGE_ID.set(normalized_id)
    conn = get_conn()
    created = []
    try:
        for role, prefix, full_name, department in account_specs:
            user_id = _tenant_main_account_id(prefix, normalized_id)
            existing = db_exec(
                conn,
                "SELECT role FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
                (normalized_id, user_id),
            ).fetchone()
            if existing:
                if existing["role"] != role:
                    raise HTTPException(status_code=409, detail=f"Generated account ID {user_id} is already in use.")
                continue
            temporary_password = generate_temporary_password()
            upsert_user(
                conn,
                (
                    user_id,
                    hash_temporary_password(temporary_password),
                    full_name,
                    role,
                    "Student Onboarding Staff" if role == "StudentOnboarding" else "Beacon Manager",
                    normalized_id,
                    "All",
                    "-",
                    "Administration",
                    "",
                    "",
                    department,
                    "",
                    "",
                ),
            )
            db_exec(
                conn,
                "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (normalized_id, user_id),
            )
            created.append(
                {
                    "user_id": user_id,
                    "full_name": full_name,
                    "role": role,
                    "temporary_password": temporary_password,
                }
            )
        conn.commit()
        return {"success": True, "accounts": created}
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Could not provision college administrator accounts.") from error
    finally:
        conn.close()
        ACTIVE_COLLEGE_ID.reset(college_token)


@app.put("/api/founder/tenants/{college_id}/accounts/password")
def reset_founder_tenant_account_password(
    college_id: str,
    req: StaffPasswordSetReq,
    request: Request,
):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    if not get_tenant_by_id(normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    user_id = _validate_account_id(req.user_id, "account ID")
    temporary_password = generate_temporary_password()
    conn = get_conn()
    try:
        result = db_exec(
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ?
              AND role IN ('Dean', 'StudentOnboarding', 'BeaconManager')
            """,
            (hash_temporary_password(temporary_password), normalized_id, user_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="College administrator account not found.")
        conn.commit()
        invalidate_user_cache(user_id)
        return {"success": True, "temporary_password": temporary_password}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.put("/api/founder/tenants/{college_id}/modules")
def update_tenant_modules(college_id: str, req: TenantModulesReq, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    allowed_modules = {
        "grievances",
        "mess_pulse",
        "event_radar",
        "gate_outpass",
        "attendance",
        "class_attendance",
        "hostel_attendance",
        "parent_alerts",
    }
    if set(req.modules) != allowed_modules or not all(isinstance(value, bool) for value in req.modules.values()):
        raise HTTPException(status_code=400, detail="Provide a boolean value for every supported module.")
    if req.modules["mess_pulse"]:
        raise HTTPException(status_code=400, detail="Mess Pulse is not available yet.")
    conn = get_conn()
    try:
        cursor = db_exec(
            conn,
            "UPDATE tenants SET modules_json = ? WHERE UPPER(college_id) = ?",
            (json.dumps(req.modules), college_id.strip().upper()),
        )
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="College not found.")
        conn.commit()
    finally:
        conn.close()
    _invalidate_tenant_cache(college_id)
    return {"success": True, "modules": req.modules}


@app.get("/api/dean/hostels")
def list_hostel_configuration(request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT hostels.hostel_id, hostels.name, hostels.wings_json, hostels.enabled,
                   users.user_id AS warden_id, users.email AS warden_email, users.phone AS warden_phone
            FROM hostels
            LEFT JOIN users ON users.role = 'Warden'
                AND LOWER(users.hostel_block) = LOWER(hostels.name)
            ORDER BY hostels.name
            """,
        ).fetchall()
        return [
            {
                **dict(row),
                "wings": json.loads(row["wings_json"] or "[]"),
            }
            for row in rows
        ]
    finally:
        conn.close()


def _clean_academic_options(values: List[str], label: str, max_length: int) -> List[str]:
    cleaned = []
    seen = set()
    if len(values) > 100:
        raise HTTPException(status_code=400, detail=f"Configure no more than 100 {label}.")
    for raw_value in values:
        value = str(raw_value or "").strip()
        if not value:
            continue
        if len(value) > max_length:
            raise HTTPException(status_code=400, detail=f"Each {label[:-1]} must be at most {max_length} characters.")
        normalized = value.casefold()
        if normalized not in seen:
            seen.add(normalized)
            cleaned.append(value)
    return cleaned


@app.get("/api/academic/config")
def get_academic_configuration(request: Request):
    if request.state.user.get("role") not in {"Dean", "StudentOnboarding", "Faculty"}:
        raise HTTPException(status_code=403, detail="Academic configuration access is required.")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT departments_json, years_json, divisions_json FROM academic_config WHERE college_id = ?",
            (college_id,),
        ).fetchone()
        configured = {
            "departments": json.loads(row["departments_json"] or "[]") if row else [],
            "years": json.loads(row["years_json"] or "[]") if row else [],
            "divisions": json.loads(row["divisions_json"] or "[]") if row else [],
        }
        if row:
            return configured
        legacy_rows = db_exec(
            conn,
            """
            SELECT department, year, division FROM users
            WHERE college_id = ? AND role IN ('Student', 'Faculty')
            """,
            (college_id,),
        ).fetchall()
        for field, column in (
            ("departments", "department"),
            ("years", "year"),
            ("divisions", "division"),
        ):
            seen = {value.casefold() for value in configured[field]}
            for legacy_row in legacy_rows:
                value = str(legacy_row[column] or "").strip()
                if value and value.casefold() not in seen:
                    configured[field].append(value)
                    seen.add(value.casefold())
        return configured
    finally:
        conn.close()


@app.post("/api/dean/academic-config")
def save_academic_configuration(req: AcademicConfigReq, request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    options = {
        "departments": _clean_academic_options(req.departments, "departments", 120),
        "years": _clean_academic_options(req.years, "academic years", 80),
        "divisions": _clean_academic_options(req.divisions, "divisions", 80),
    }
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO academic_config (college_id, departments_json, years_json, divisions_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (college_id) DO UPDATE SET
                departments_json = EXCLUDED.departments_json,
                years_json = EXCLUDED.years_json,
                divisions_json = EXCLUDED.divisions_json
            """,
            (
                college_id,
                json.dumps(options["departments"]),
                json.dumps(options["years"]),
                json.dumps(options["divisions"]),
            ),
        )
        conn.commit()
        return {"success": True, **options}
    finally:
        conn.close()


@app.post("/api/dean/hostels")
def save_hostel_configuration(req: HostelConfigReq, request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    name = req.name.strip()
    if not name or len(name) > 100 or name.casefold() == "day scholar":
        raise HTTPException(status_code=400, detail="Enter a valid hostel name.")
    wings = req.wings or [f"Wing {letter}" for letter in "ABCDEFGH"]
    wings = list(dict.fromkeys(wing.strip() for wing in wings if wing.strip()))
    if not wings or len(wings) > 30 or any(len(wing) > 40 for wing in wings):
        raise HTTPException(status_code=400, detail="A hostel must have 1–30 valid wings.")
    hostel_id = re.sub(r"[^A-Z0-9]+", "_", name.upper()).strip("_")
    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO hostels (hostel_id, name, wings_json, enabled)
            VALUES (?, ?, ?, 1)
            ON CONFLICT (college_id, hostel_id)
            DO UPDATE SET name = EXCLUDED.name, wings_json = EXCLUDED.wings_json, enabled = 1
            """,
            (hostel_id, name, json.dumps(wings)),
        )
        conn.commit()
    finally:
        conn.close()
    _HOT_READ_CACHE.invalidate_prefix(("public_tenant", ACTIVE_COLLEGE_ID.get()))
    return {"success": True, "hostel_id": hostel_id, "name": name, "wings": wings}


def list_warden_profile_requests(conn, hostel_block: str):
    rows = db_exec(
        conn,
        """
        SELECT profile_requests.*, users.full_name, users.room AS current_room,
               users.wing AS current_wing, users.phone AS current_phone
        FROM student_profile_requests AS profile_requests
        JOIN users ON users.college_id = profile_requests.college_id
                  AND UPPER(users.user_id) = UPPER(profile_requests.student_id)
        WHERE profile_requests.college_id = ?
          AND users.college_id = ?
          AND (
              LOWER(COALESCE(profile_requests.hostel_block, '')) = LOWER(?)
              OR LOWER(COALESCE(users.hostel_block, '')) = LOWER(?)
          )
          AND profile_requests.status = 'Pending'
        ORDER BY profile_requests.created_at ASC
        """,
        (ACTIVE_COLLEGE_ID.get(), ACTIVE_COLLEGE_ID.get(), hostel_block, hostel_block),
    ).fetchall()
    return [
        {**dict(row), "requested_changes": json.loads(row["requested_changes"] or "{}")}
        for row in rows
    ]


# =====================================================================
# UNIFIED SINGLE-ROUNDTRIP BOOTSTRAP ENDPOINT
# =====================================================================
@app.get("/api/portal/bootstrap")
def portal_bootstrap(request: Request, hostel_block: str = "All"):
    """
    Fetches all portal data in 1 pooled connection instead of 6 parallel HTTP calls.
    """
    account = request.state.user
    role = account["role"]
    uid = account["user_id"].upper()
    if role == "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff do not use the campus portal bootstrap.")
    if role == "Warden":
        h_block = str(account.get("hostel_block") or "").strip()
        if not h_block or h_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
    else:
        h_block = account.get("hostel_block") or hostel_block or "All"

    conn = get_conn()
    try:
        # 1. Complaints
        base_query = """
            SELECT complaints.*,
                   COALESCE(NULLIF(complaints.wing, ''), users.wing, '') AS resolved_wing,
                   COALESCE(users.phone, '') AS student_phone
            FROM complaints
            LEFT JOIN users
              ON users.college_id = complaints.college_id
             AND UPPER(users.user_id) = UPPER(complaints.student_id)
        """
        college_id = ACTIVE_COLLEGE_ID.get()
        if role == "Student":
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.student_id) = ? ORDER BY complaints.created_at DESC",
                (college_id, uid),
            ).fetchall()
        elif role == "Warden":
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND LOWER(complaints.hostel_block) = LOWER(?) ORDER BY complaints.created_at DESC",
                (college_id, h_block),
            ).fetchall()
        elif role == "Staff":
            dept_key = (account.get("department") or uid).strip().upper()
            dept_row = db_exec(
                conn,
                "SELECT * FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row:
                c_rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND (UPPER(complaints.category) = ? OR LOWER(complaints.routed_to) = LOWER(?)) ORDER BY complaints.created_at DESC",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                c_rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.category) = ? ORDER BY complaints.created_at DESC",
                    (college_id, dept_key),
                ).fetchall()
        elif role in {"Dean", "Founder"}:
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? ORDER BY complaints.created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            c_rows = []

        complaints = []
        for r in c_rows:
            item = dict(r)
            item["wing"] = item.pop("resolved_wing", item.get("wing") or "")
            item["phone"] = item.pop("student_phone", item.get("phone") or "")
            item["student_phone"] = item["phone"]
            complaints.append(item)

        # 2. Departments
        if h_block and h_block not in {"All", "Day Scholar"}:
            d_rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ? AND (departments.type = 'Central' OR LOWER(departments.hostel_block) = LOWER(?))",
                (college_id, h_block),
            ).fetchall()
        else:
            d_rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ?",
                (college_id,),
            ).fetchall()
        departments = [dict(r) for r in d_rows]

        # 3. Events
        e_rows = db_exec(conn, "SELECT * FROM events WHERE college_id = ? ORDER BY date DESC", (college_id,)).fetchall()
        album_rows = db_exec(
            conn,
            "SELECT album_id, event_id, album_url, caption, created_at FROM event_photo_albums WHERE college_id = ? ORDER BY created_at DESC",
            (college_id,),
        ).fetchall()
        albums_by_event: Dict[str, List[Dict]] = {}
        for album_row in album_rows:
            album = dict(album_row)
            albums_by_event.setdefault(album["event_id"], []).append(album)

        events = []
        for r in e_rows:
            d = dict(r)
            d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
            d["rsvps"] = json.loads(d["rsvps"] or "[]")
            raw_feedbacks = json.loads(d["feedbacks"] or "[]")
            d["feedback_submitted"] = (
                role == "Student"
                and any(
                    str(item.get("student_id", "")).upper() == uid
                    for item in raw_feedbacks
                    if isinstance(item, dict)
                )
            )
            d["is_completed"] = _is_event_completed(d)
            d["feedbacks"] = _event_feedback_without_identity(raw_feedbacks)
            d["ai_audit"] = json.loads(d["ai_audit"] or "{}") if d["ai_audit"] else None
            d["photo_albums"] = albums_by_event.get(d["event_id"], [])
            events.append(d)

        # 4. Clubs
        cl_rows = db_exec(conn, "SELECT * FROM clubs WHERE college_id = ? ORDER BY club_id ASC", (college_id,)).fetchall()
        clubs = []
        for r in cl_rows:
            d = dict(r)
            d["members"] = json.loads(d["members"] or "[]")
            d["gallery"] = json.loads(d["gallery"] or "[]")
            clubs.append(d)

        # 5. Notices
        if role == "ClubOrganizer":
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND UPPER(club_id) = ? ORDER BY created_at DESC",
                (college_id, uid),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND status = 'Approved' ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        notices = []
        for r in n_rows:
            d = dict(r)
            d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
            notices.append(d)

        # 7. Hostel Students (for Warden / Dean / Founder)
        students = []
        if role in {"Warden", "Dean", "Founder"}:
            if role == "Warden" and h_block != "All":
                s_rows = db_exec(
                    conn,
                    "SELECT * FROM users WHERE college_id = ? AND role = 'Student' "
                    "AND LOWER(hostel_block) = LOWER(?) ORDER BY user_id ASC",
                    (college_id, h_block),
                ).fetchall()
            else:
                s_rows = db_exec(
                    conn,
                    "SELECT * FROM users WHERE college_id = ? AND role = 'Student' ORDER BY user_id ASC",
                    (college_id,),
                ).fetchall()
            students = [_sanitize_user_dict(r) for r in s_rows]

        hostel_rows = db_exec(
            conn,
            "SELECT hostel_id, name, wings_json, wing_beacons_json, attendance_test_mode FROM hostels WHERE college_id = ? AND enabled = 1 ORDER BY name",
            (college_id,),
        ).fetchall()
        hostels = [
            {
                "hostel_id": row["hostel_id"],
                "name": row["name"],
                "wings": json.loads(row["wings_json"] or "[]"),
                "wing_beacons": json.loads(row["wing_beacons_json"] or "{}"),
                "attendance_test_mode": bool(row["attendance_test_mode"]),
            }
            for row in hostel_rows
        ]
        tenant = request.state.tenant
        portal_user_row = db_exec(
            conn,
            """
            SELECT user_id, full_name, role, authority_title, institute_id, hostel_block,
                   year, room, phone, email, department, wing, guardian_phone,
                   guardian_whatsapp_consent, biometric_status, biometric_cred_id,
                   device_token_hash, device_public_key, face_reference_encrypted,
                   face_embedding_encrypted, enroll_window_until, ble_roll_id
            FROM users
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (college_id, uid),
        ).fetchone()
        portal_user = _sanitize_user_dict(portal_user_row) if portal_user_row else {}

        profile_requests = (
            list_warden_profile_requests(conn, h_block)
            if role == "Warden"
            else []
        )

        leave_pass_rows = []
        if role == "Student":
            leave_pass_rows = db_exec(
                conn,
                "SELECT * FROM leave_passes WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC LIMIT 100",
                (ACTIVE_COLLEGE_ID.get(), uid),
            ).fetchall()
        elif role == "Warden":
            leave_pass_rows = db_exec(
                conn,
                """
                SELECT * FROM leave_passes
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
                  AND status IN ('Pending', 'Pending Warden Approval', 'Approved')
                ORDER BY created_at DESC
                """,
                (ACTIVE_COLLEGE_ID.get(), h_block),
            ).fetchall()
        elif role == "Dean":
            if h_block and h_block.casefold() != "all":
                leave_pass_rows = db_exec(
                    conn,
                    "SELECT * FROM leave_passes WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) ORDER BY created_at DESC LIMIT 500",
                    (ACTIVE_COLLEGE_ID.get(), h_block),
                ).fetchall()
            else:
                leave_pass_rows = db_exec(
                    conn,
                    "SELECT * FROM leave_passes WHERE college_id = ? ORDER BY created_at DESC LIMIT 500",
                    (ACTIVE_COLLEGE_ID.get(),),
                ).fetchall()
        leave_passes = []
        for row in leave_pass_rows:
            item = sanitized_pass(row, include_parent_phone=role in {"Warden", "Dean"})
            leave_passes.append(item)

        local_today = datetime.now(ZoneInfo(tenant["timezone"])).date().isoformat()
        if role == "Student":
            attendance_rows = db_exec(
                conn,
                """
                SELECT * FROM attendance_logs
                WHERE college_id = ? AND UPPER(student_id) = ?
                ORDER BY date DESC, time DESC LIMIT 30
                """,
                (ACTIVE_COLLEGE_ID.get(), uid),
            ).fetchall()
        elif role == "Warden":
            attendance_rows = db_exec(
                conn,
                """
                SELECT * FROM attendance_logs
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) AND date = ?
                ORDER BY time DESC
                """,
                (ACTIVE_COLLEGE_ID.get(), h_block, local_today),
            ).fetchall()
        elif role == "Dean":
            if h_block and h_block.casefold() != "all":
                attendance_rows = db_exec(
                    conn,
                    """
                    SELECT * FROM attendance_logs
                    WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) AND date = ?
                    ORDER BY time DESC
                    """,
                    (ACTIVE_COLLEGE_ID.get(), h_block, local_today),
                ).fetchall()
            else:
                attendance_rows = db_exec(
                    conn,
                    "SELECT * FROM attendance_logs WHERE college_id = ? AND date = ? ORDER BY time DESC",
                    (ACTIVE_COLLEGE_ID.get(), local_today),
                ).fetchall()
        else:
            attendance_rows = []
        attendance_logs = [dict(row) for row in attendance_rows]
        ads = []
        if role == "Student":
            ads = [
                dict(row)
                for row in db_exec(
                    conn,
                    """
                    SELECT college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                           target_url, image_url, bg_gradient, created_at, expires_at
                    FROM ads
                    WHERE college_id = ? AND expires_at > ?
                    ORDER BY created_at DESC
                    """,
                    (
                        ACTIVE_COLLEGE_ID.get(),
                        datetime.now().isoformat(timespec="seconds"),
                    ),
                ).fetchall()
            ]
        if not tenant["modules"].get("grievances", False):
            complaints = []
            departments = []
        if not tenant["modules"].get("event_radar", False):
            events = []
            clubs = []
            notices = []
        if not tenant["modules"].get("gate_outpass", False):
            leave_passes = []
        if not tenant["modules"].get("attendance", False):
            attendance_logs = []
        return {
            "complaints": complaints,
            "departments": departments,
            "events": events,
            "clubs": clubs,
            "notices": notices,
            "ads": ads,
            "students": students,
            "user": portal_user,
            "profile_requests": profile_requests,
            "leave_passes": leave_passes,
            "attendance_logs": attendance_logs,
            "tenant": {
                "college_id": tenant["college_id"],
                "college_name": tenant["college_name"],
                "logo_url": tenant["logo_url"],
                "modules": tenant["modules"],
            },
            "hostels": hostels,
        }
    finally:
        conn.close()


def _verify_turnstile_token(token: str, client_ip: str = "") -> bool:
    secret_key = os.environ.get("TURNSTILE_SECRET_KEY", "").strip()
    if not secret_key:
        return True
    if not (token or "").strip():
        return False
    form_data = urlencode({
        "secret": secret_key,
        "response": token.strip(),
        "remoteip": client_ip,
    }).encode("utf-8")
    req = URLRequest(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        data=form_data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urlopen(req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
            return bool(payload.get("success"))
    except (HTTPError, URLError, ValueError, OSError):
        return False


def _revoke_session_token(conn, token: str) -> None:
    if not token:
        return
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    expires_at = int(time.time()) + 86400 * 7
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        parts = raw.split(":")
        if len(parts) >= 3:
            expires_at = int(parts[-2])
    except Exception:
        pass
    db_exec(
        conn,
        """
        INSERT INTO revoked_tokens (token_hash, expires_at, revoked_at)
        VALUES (?, ?, ?)
        ON CONFLICT (token_hash) DO NOTHING
        """,
        (token_hash, expires_at, datetime.now(timezone.utc).isoformat(timespec="seconds")),
    )


def _audit_auth_event(
    event_type: str,
    actor_id: str,
    request: Request,
    target_id: str = "",
    details: str = "",
    conn=None,
) -> None:
    owns_conn = conn is None
    if owns_conn:
        try:
            conn = get_conn()
        except Exception:
            return
    try:
        _record_security_audit(
            conn,
            event_type,
            actor_id,
            target_id=target_id,
            client_ip=_extract_client_ip(request),
            details=details,
        )
        if owns_conn:
            conn.commit()
    except Exception:
        _recover_conn_after_error(conn, owns_conn)
    finally:
        if owns_conn:
            conn.close()


@app.post("/api/login", include_in_schema=False)
@app.post("/api/auth/login")
def password_login(req: PasswordLoginReq, request: Request):
    username = req.username.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", username) or len(req.password) > 128:
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    failure_key = password_login_key(request, username)
    conn = get_conn()
    try:
        retry_after = password_login_retry_after(failure_key, conn=conn)
        if retry_after:
            _audit_auth_event("LOGIN_LOCKED", username, request, conn=conn)
            conn.commit()
            raise HTTPException(
                status_code=429,
                detail="Too many sign-in attempts. Try again later.",
                headers={"Retry-After": str(retry_after)},
            )

        account = get_account_by_id(username, conn=conn)
        if (
            not account
            or account.get("role") not in STAFF_LOGIN_ROLES
            or not verify_password(req.password, account.get("password") or "")
        ):
            retry_after = record_password_login_failure(failure_key, conn=conn)
            _audit_auth_event("LOGIN_FAILED", username, request, conn=conn)
            conn.commit()
            if retry_after:
                raise HTTPException(
                    status_code=429,
                    detail="Too many sign-in attempts. Try again later.",
                    headers={"Retry-After": str(retry_after)},
                )
            raise HTTPException(status_code=401, detail="Invalid username or password.")

        clear_password_login_failures(failure_key, conn=conn)
        _audit_auth_event(
            "LOGIN_SUCCESS",
            account["user_id"],
            request,
            details=f"role={account.get('role', '')}",
            conn=conn,
        )
        conn.commit()
    except HTTPException:
        raise
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        conn.close()

    user = _sanitize_user_dict(account)
    token = create_session_token(
        user["user_id"], user.get("college_id"), account.get("password") or ""
    )
    return {"success": True, "user": user, "token": token}


@app.post("/api/auth/password-reset-requests")
def create_password_reset_request(req: PasswordResetRequestReq, request: Request):
    if not _verify_turnstile_token(req.turnstile_token or "", _extract_client_ip(request)):
        raise HTTPException(status_code=400, detail="Verification challenge failed. Please try again.")
    username = req.username.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", username):
        return {
            "success": True,
            "message": "If the student account exists, Student Onboarding Staff will review the request.",
        }
    conn = get_conn()
    try:
        student = db_exec(
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (ACTIVE_COLLEGE_ID.get(), username),
        ).fetchone()
        if student:
            pending = db_exec(
                conn,
                """
                SELECT request_id FROM student_password_reset_requests
                WHERE college_id = ? AND UPPER(student_id) = ? AND status = 'Pending'
                LIMIT 1
                """,
                (ACTIVE_COLLEGE_ID.get(), username),
            ).fetchone()
            if not pending:
                db_exec(
                    conn,
                    """
                    INSERT INTO student_password_reset_requests
                        (request_id, college_id, student_id, status, created_at)
                    VALUES (?, ?, ?, 'Pending', ?)
                    """,
                    (
                        secrets.token_urlsafe(18),
                        ACTIVE_COLLEGE_ID.get(),
                        student["user_id"],
                        datetime.now().isoformat(timespec="seconds"),
                    ),
                )
                _record_security_audit(
                    conn,
                    "PASSWORD_RESET_REQUESTED",
                    username,
                    target_id=student["user_id"],
                    client_ip=_extract_client_ip(request),
                )
                conn.commit()
        return {
            "success": True,
            "message": "If the student account exists, Student Onboarding Staff will review the request.",
        }
    finally:
        conn.close()


@app.put("/api/auth/password")
def change_password(req: PasswordChangeReq, request: Request):
    account = request.state.user
    if not verify_password(req.current_password, account.get("password") or ""):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    if req.current_password == req.new_password:
        raise HTTPException(status_code=400, detail="Choose a new password different from your current password.")

    password_hash = hash_password(req.new_password)
    conn = get_conn()
    try:
        db_exec(
            conn,
            "UPDATE users SET password = ?, password_reset_required = 0 WHERE college_id = ? AND UPPER(user_id) = ?",
            (password_hash, ACTIVE_COLLEGE_ID.get(), str(account["user_id"]).upper()),
        )
        _record_security_audit(
            conn,
            "PASSWORD_CHANGED",
            str(account["user_id"]),
            target_id=str(account["user_id"]),
            client_ip=_extract_client_ip(request),
        )
        conn.commit()
    finally:
        conn.close()
    invalidate_user_cache(account["user_id"])
    updated = get_account_by_id(account["user_id"])
    user = _sanitize_user_dict(updated)
    token = create_session_token(
        user["user_id"], user.get("college_id"), updated.get("password") or ""
    )
    return {"success": True, "user": user, "token": token}


@app.post("/api/auth/logout")
def logout_session(request: Request):
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    token = credential if scheme.lower() == "bearer" and credential else ""
    account = request.state.user
    conn = get_conn()
    try:
        _revoke_session_token(conn, token)
        _record_security_audit(
            conn,
            "LOGOUT",
            str(account["user_id"]),
            client_ip=_extract_client_ip(request),
        )
        conn.commit()
    finally:
        conn.close()
    return {"success": True}


@app.post("/api/account/deletion-request")
def request_account_deletion(req: AccountDeletionReq, request: Request):
    account = request.state.user
    if not verify_password(req.current_password, account.get("password") or ""):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    uid = str(account["user_id"]).upper()
    college_id = ACTIVE_COLLEGE_ID.get()
    request_id = f"DEL-{uuid.uuid4().hex[:12].upper()}"
    reason = (req.reason or "").strip()[:500]
    now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    token = credential if scheme.lower() == "bearer" and credential else ""
    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO account_deletion_requests
                (college_id, request_id, user_id, role, reason, status, requested_at)
            VALUES (?, ?, ?, ?, ?, 'Submitted', ?)
            """,
            (college_id, request_id, uid, str(account.get("role") or ""), reason, now_iso),
        )
        db_exec(
            conn,
            """
            UPDATE users
            SET face_reference_encrypted = '',
                face_embedding_encrypted = '',
                face_embedding_model = '',
                face_enrolled_at = '',
                biometric_cred_id = '',
                device_hardware_id = '',
                device_token_hash = '',
                device_public_key = '',
                biometric_status = 'Unenrolled'
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (college_id, uid),
        )
        _revoke_session_token(conn, token)
        _record_security_audit(
            conn,
            "ACCOUNT_DELETION_REQUESTED",
            uid,
            target_id=uid,
            client_ip=_extract_client_ip(request),
            details=request_id,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    invalidate_user_cache(uid)
    return {
        "success": True,
        "request_id": request_id,
        "status": "Submitted",
        "message": "Your deletion request has been recorded, biometric bindings purged, and current session signed out.",
    }


@app.get("/api/staff/accounts")
def list_staff_accounts(request: Request):
    caller = request.state.user
    caller_role = caller.get("role")
    if caller_role not in {"Dean", "Founder"}:
        raise HTTPException(status_code=403, detail="Staff account management access is required.")
    conn = get_conn()
    try:
        if caller_role == "Founder":
            query = "SELECT user_id, full_name, role, email, phone, hostel_block, department, password, managed_by, password_reset_required FROM users WHERE college_id = ? AND role = 'Dean'"
            params = (ACTIVE_COLLEGE_ID.get(),)
        elif caller_role == "Dean":
            query = """
                SELECT user_id, full_name, role, email, phone, hostel_block, department, password, managed_by,
                       password_reset_required
                FROM users
                WHERE college_id = ? AND (
                    role IN ('Faculty', 'Warden', 'StudentOnboarding', 'ClubOrganizer', 'GateSecurity', 'Gate Security')
                    OR (role = 'Staff' AND (hostel_block IS NULL OR hostel_block = '' OR LOWER(hostel_block) = 'all'))
                )
            """
            params = (ACTIVE_COLLEGE_ID.get(),)
        rows = db_exec(conn, query + " ORDER BY role, full_name, user_id", params).fetchall()
        return [
            {
                "user_id": row["user_id"],
                "full_name": row["full_name"],
                "role": row["role"],
                "email": row["email"],
                "phone": row["phone"],
                "hostel_block": row["hostel_block"],
                "department": row["department"],
                "has_password": str(row["password"] or "").startswith(PASSWORD_HASH_PREFIX),
                "password_reset_required": bool(row["password_reset_required"]),
                "can_manage": can_manage_staff_account(caller, row),
            }
            for row in rows
        ]
    finally:
        conn.close()


@app.put("/api/staff/accounts/password")
def set_staff_account_password(req: StaffPasswordSetReq, request: Request):
    caller = request.state.user
    caller_role = caller.get("role")
    if caller_role not in {"Dean", "Founder"}:
        raise HTTPException(status_code=403, detail="Staff account management access is required.")
    user_id = req.user_id.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", user_id):
        raise HTTPException(status_code=400, detail="Enter a valid staff account ID.")
    conn = get_conn()
    try:
        target = db_exec(
            conn,
            "SELECT role, hostel_block, managed_by, full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), user_id),
        ).fetchone()
        if not target or target["role"] not in STAFF_LOGIN_ROLES or target["role"] in {"Student", "Founder"}:
            raise HTTPException(status_code=404, detail="Staff account not found.")
        if not can_manage_staff_account(caller, target):
            raise HTTPException(status_code=403, detail="You are not allowed to manage this staff account.")
        temporary_password = generate_temporary_password()
        db_exec(
            conn,
            "UPDATE users SET password = ?, password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
            (hash_temporary_password(temporary_password), ACTIVE_COLLEGE_ID.get(), user_id),
        )
        _record_security_audit(
            conn,
            "STAFF_PASSWORD_RESET",
            str(caller["user_id"]),
            target_id=user_id,
            client_ip=_extract_client_ip(request),
            details=f"role={target['role']}",
        )
        conn.commit()
        invalidate_user_cache(user_id)
        return {
            "success": True,
            "user_id": user_id,
            "full_name": target["full_name"],
            "phone": target["phone"],
            "temporary_password": temporary_password,
            "message": f"Temporary password generated for {user_id}.",
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


def can_manage_staff_account(caller, target) -> bool:
    target = dict(target)
    caller_role = caller.get("role")
    target_role = target.get("role")
    if caller_role == "Founder":
        return target_role in {"Dean", "StudentOnboarding", "BeaconManager"}
    if caller_role == "Dean":
        if target_role in {
            "Faculty", "Warden", "StudentOnboarding", "ClubOrganizer",
            "GateSecurity", "Gate Security",
        }:
            return True
        return (
            target_role == "Staff"
            and str(target.get("hostel_block") or "").strip().casefold() in {"", "all"}
        )
    return False


@app.put("/api/dean/staff/{user_id}")
def update_dean_staff_account(user_id: str, req: DeanStaffEditReq, request: Request):
    caller = request.state.user
    if caller.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    account_id = _validate_account_id(user_id, "staff username")
    full_name = req.full_name.strip()
    email = str(req.email or "").strip().lower()
    department = str(req.department or "").strip()
    hostel_block = str(req.hostel_block or "").strip()
    phone = str(req.phone or "").strip()
    if not full_name:
        raise HTTPException(status_code=400, detail="Enter a staff name.")
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid staff email address.")
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid phone number.")

    conn = get_conn()
    try:
        target = db_exec(
            conn,
            "SELECT user_id, full_name, role, email, phone, department, hostel_block, managed_by FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), account_id),
        ).fetchone()
        if not target or not can_manage_staff_account(caller, target):
            raise HTTPException(status_code=404, detail="Staff account not found.")
        if target["role"] == "Warden" and (not hostel_block or hostel_block.casefold() == "all"):
            raise HTTPException(status_code=400, detail="Choose a specific hostel block for this Warden.")
        if email:
            duplicate = db_exec(
                conn,
                "SELECT 1 FROM users WHERE college_id = ? AND LOWER(email) = LOWER(?) AND UPPER(user_id) != ?",
                (ACTIVE_COLLEGE_ID.get(), email, account_id),
            ).fetchone()
            if duplicate:
                raise HTTPException(status_code=409, detail="That email is already assigned to another account.")
        db_exec(
            conn,
            """
            UPDATE users SET full_name = ?, email = ?, phone = ?, department = ?, hostel_block = ?
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (full_name, email, phone, department, hostel_block, ACTIVE_COLLEGE_ID.get(), account_id),
        )
        _record_security_audit(
            conn,
            "STAFF_UPDATED",
            str(caller["user_id"]),
            target_id=account_id,
            client_ip=_extract_client_ip(request),
            details=f"role={target['role']}",
        )
        conn.commit()
        invalidate_user_cache(account_id)
        return {
            "success": True,
            "user_id": account_id,
            "full_name": full_name,
            "role": target["role"],
            "email": email,
            "phone": phone,
            "department": department,
            "hostel_block": hostel_block,
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _validate_account_id(value: str, label: str) -> str:
    account_id = str(value or "").strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", account_id):
        raise HTTPException(status_code=400, detail=f"Enter a valid {label} using 2–40 letters, numbers, - or _.")
    return account_id


def _create_dean_staff_account(conn, values: dict, actor_id: str) -> dict:
    user_id = _validate_account_id(values.get("user_id"), "staff username")
    full_name = str(values.get("full_name") or "").strip()
    role = str(values.get("role") or "").strip()
    if not full_name or len(full_name) > 160:
        raise HTTPException(status_code=400, detail="Enter a staff name up to 160 characters.")
    if role not in {"Faculty", "Warden", "Staff", "StudentOnboarding", "GateSecurity"}:
        raise HTTPException(status_code=400, detail="Choose a supported staff role.")
    department = str(values.get("department") or "").strip()
    hostel_block = str(values.get("hostel_block") or "All").strip() or "All"
    if role == "Warden" and (not hostel_block or hostel_block.casefold() == "all"):
        raise HTTPException(status_code=400, detail="Choose a specific hostel block for a Warden.")
    email = str(values.get("email") or "").strip().lower()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid staff email address.")
    phone = str(values.get("phone") or "").strip()
    title = {
        "Faculty": "Faculty",
        "Warden": "Warden",
        "Staff": "Central Staff",
        "StudentOnboarding": "Student Onboarding Staff",
        "GateSecurity": "Gate Security",
    }[role]
    temporary_password = generate_temporary_password()
    db_exec(
        conn,
        """
        INSERT INTO users
            (user_id, password, full_name, role, authority_title, institute_id, hostel_block,
             year, room, phone, email, department, dob, wing, college_id, password_reset_required)
        VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, '', '', ?, 1)
        """,
        (
            user_id, hash_temporary_password(temporary_password), full_name, role, title,
            ACTIVE_COLLEGE_ID.get(), hostel_block, phone, email, department,
            ACTIVE_COLLEGE_ID.get(),
        ),
    )
    invalidate_user_cache(user_id)
    return {
        "user_id": user_id,
        "full_name": full_name,
        "role": role,
        "phone": phone,
        "temporary_password": temporary_password,
    }


@app.post("/api/dean/staff")
def create_dean_staff_account(req: DeanStaffCreateReq, request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    conn = get_conn()
    try:
        account = _create_dean_staff_account(conn, req.model_dump(), request.state.user["user_id"])
        _record_security_audit(
            conn,
            "STAFF_CREATED",
            str(request.state.user["user_id"]),
            target_id=str(account.get("user_id") or ""),
            client_ip=_extract_client_ip(request),
            details=f"role={account.get('role', '')}",
        )
        conn.commit()
        return {"success": True, **account}
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That username is already in use.") from error
    finally:
        conn.close()


def _import_dean_staff_accounts_sync(raw: bytes, actor_user_id: str) -> dict:
    try:
        rows = list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))))
    except (UnicodeDecodeError, csv.Error) as error:
        raise HTTPException(status_code=400, detail="Upload a valid UTF-8 CSV.") from error
    required = {"user_id", "full_name", "role"}
    headers = {str(key or "").strip().lower() for key in (rows[0].keys() if rows else [])}
    if not rows or not required.issubset(headers) or len(rows) > 500:
        raise HTTPException(
            status_code=400,
            detail="CSV must contain user_id,full_name,role and no more than 500 staff rows.",
        )
    conn = get_conn()
    created = []
    try:
        for row_number, raw_row in enumerate(rows, start=2):
            values = {str(key or "").strip().lower(): str(value or "").strip() for key, value in raw_row.items()}
            try:
                created.append(_create_dean_staff_account(conn, values, actor_user_id))
            except HTTPException as error:
                raise HTTPException(
                    status_code=error.status_code,
                    detail=f"CSV row {row_number}: {error.detail}",
                ) from error
        conn.commit()
        return {"success": True, "accounts": created}
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="A staff username is already in use; no CSV rows were imported.") from error
    finally:
        conn.close()


@app.post("/api/dean/staff/csv")
async def import_dean_staff_accounts(request: Request, file: UploadFile = File(...)):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    raw = await file.read(2_000_001)
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=413, detail="Staff CSV must be no larger than 2 MB.")
    return await asyncio.to_thread(_import_dean_staff_accounts_sync, raw, request.state.user["user_id"])


def _create_or_update_student_account(
    conn,
    values: dict,
    existing_by_uid: Optional[dict] = None,
    link_v2: bool = True,
) -> dict:
    user_id = _validate_account_id(values.get("roll_no"), "student roll number")
    full_name = str(values.get("full_name") or "").strip()
    department = str(values.get("department") or "").strip()
    if not full_name or len(full_name) > 160:
        raise HTTPException(status_code=400, detail="Enter a student name up to 160 characters.")
    if not department or len(department) > 120:
        raise HTTPException(status_code=400, detail="Enter the student's department.")
    email = str(values.get("email") or "").strip().lower()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid student email address.")
    fields = {
        "hostel_block": str(values.get("hostel_block") or "").strip(),
        "year": str(values.get("year") or "").strip(),
        "division": str(values.get("division") or "").strip(),
        "room": str(values.get("room") or "").strip(),
        "phone": str(values.get("phone") or "").strip(),
        "wing": str(values.get("wing") or "").strip(),
        "guardian_phone": str(values.get("guardian_phone") or "").strip(),
    }
    if len(fields["division"]) > 80:
        raise HTTPException(status_code=400, detail="Enter a division up to 80 characters.")
    college_id = ACTIVE_COLLEGE_ID.get()
    if existing_by_uid is not None:
        existing = existing_by_uid.get(user_id)
    else:
        existing = db_exec(
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        ).fetchone()
    ble_roll_id = compute_ble_roll_id(
        user_id,
        (dict(existing).get("ble_roll_id") if existing else None),
    )
    temporary_password = None
    if existing:
        if existing["role"] != "Student":
            raise HTTPException(status_code=409, detail="That roll number belongs to a non-student account.")
        password_hash = str(existing["password"] or "")
        if not password_hash.startswith(PASSWORD_HASH_PREFIX):
            temporary_password = generate_temporary_password()
            password_hash = hash_temporary_password(temporary_password)
        db_exec(
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = CASE WHEN ? = 1 THEN 1 ELSE password_reset_required END,
                full_name = ?, department = ?,
                hostel_block = CASE WHEN ? = '' THEN hostel_block ELSE ? END,
                year = CASE WHEN ? = '' THEN year ELSE ? END,
                division = CASE WHEN ? = '' THEN division ELSE ? END,
                room = CASE WHEN ? = '' THEN room ELSE ? END,
                phone = CASE WHEN ? = '' THEN phone ELSE ? END,
                wing = CASE WHEN ? = '' THEN wing ELSE ? END,
                guardian_phone = CASE WHEN ? = '' THEN guardian_phone ELSE ? END,
                email = CASE WHEN ? = '' THEN email ELSE ? END,
                ble_roll_id = CASE WHEN ble_roll_id IS NULL OR ble_roll_id = 0 THEN ? ELSE ble_roll_id END
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (
                password_hash, 1 if temporary_password else 0, full_name, department,
                fields["hostel_block"], fields["hostel_block"], fields["year"], fields["year"],
                fields["division"], fields["division"],
                fields["room"], fields["room"], fields["phone"], fields["phone"],
                fields["wing"], fields["wing"], fields["guardian_phone"], fields["guardian_phone"],
                email, email, ble_roll_id, college_id, user_id,
            ),
        )
    else:
        temporary_password = generate_temporary_password()
        db_exec(
            conn,
            """
            INSERT INTO users
                (user_id, password, full_name, role, authority_title, institute_id, hostel_block,
                 year, division, room, phone, email, department, dob, wing, guardian_phone, college_id,
                 password_reset_required, ble_roll_id)
            VALUES (?, ?, ?, 'Student', 'Student', ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, 1, ?)
            """,
            (
                user_id, hash_temporary_password(temporary_password), full_name, college_id,
                fields["hostel_block"], fields["year"], fields["division"], fields["room"], fields["phone"],
                email, department, fields["wing"], fields["guardian_phone"], college_id, ble_roll_id,
            ),
        )
    if link_v2:
        _link_attendance_v2_student(conn, user_id)
    invalidate_user_cache(user_id)
    _HOT_READ_CACHE.invalidate_prefix(("v2_class_groups", college_id))
    result = {
        "user_id": user_id,
        "full_name": full_name,
        "department": department,
        "division": fields["division"] or (existing["division"] if existing else ""),
        "phone": fields["phone"] or (dict(existing).get("phone", "") if existing else ""),
        "roll_id": ble_roll_id,
        "ble_roll_id": ble_roll_id,
    }
    if temporary_password:
        result["temporary_password"] = temporary_password
    return result


@app.get("/api/onboarding/students")
def list_onboarding_students(
    request: Request,
    q: str = "",
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    conn = get_conn()
    try:
        search = f"%{q.strip().upper()}%"
        rows = db_exec(
            conn,
            """
            SELECT user_id, full_name, department, year, division, hostel_block, wing, room, email,
                   password, password_reset_required, ble_roll_id, biometric_status,
                   biometric_cred_id, device_public_key, device_token_hash
            FROM users WHERE college_id = ? AND role = 'Student'
              AND (? = '%%' OR UPPER(user_id) LIKE ? OR UPPER(full_name) LIKE ? OR UPPER(department) LIKE ?
                   OR UPPER(year) LIKE ? OR UPPER(division) LIKE ? OR UPPER(hostel_block) LIKE ? OR UPPER(wing) LIKE ?)
            ORDER BY user_id LIMIT ? OFFSET ?
            """,
            (
                ACTIVE_COLLEGE_ID.get(), search, search, search, search, search,
                search, search, search, limit, offset,
            ),
        ).fetchall()
        results = []
        for row in rows:
            roll_id = compute_ble_roll_id(row["user_id"], row["ble_roll_id"])
            results.append(
                {
                    "user_id": row["user_id"],
                    "full_name": row["full_name"],
                    "department": row["department"],
                    "year": row["year"],
                    "division": row["division"],
                    "hostel_block": row["hostel_block"],
                    "wing": row["wing"],
                    "room": row["room"],
                    "email": row["email"],
                    "roll_id": roll_id,
                    "ble_roll_id": roll_id,
                    "biometric_status": row["biometric_status"],
                    "has_device_bound": bool(
                        row["device_token_hash"] or row["biometric_cred_id"] or row["device_public_key"]
                    ),
                    "has_password": str(row["password"] or "").startswith(PASSWORD_HASH_PREFIX),
                    "password_reset_required": bool(row["password_reset_required"]),
                }
            )
        return results
    finally:
        conn.close()


def _year_rollover_counts(conn, college_id: str) -> Dict[str, int]:
    rows = db_exec(
        conn,
        """
        SELECT TRIM(COALESCE(year, '')) AS academic_year, COUNT(*) AS student_count
        FROM users
        WHERE college_id = ? AND role = 'Student'
        GROUP BY TRIM(COALESCE(year, ''))
        """,
        (college_id,),
    ).fetchall()
    counts = {str(row["academic_year"]): int(row["student_count"]) for row in rows}
    known_years = {"1", "2", "3", "4"}
    return {
        "year_1": counts.get("1", 0),
        "year_2": counts.get("2", 0),
        "year_3": counts.get("3", 0),
        "year_4_unchanged": counts.get("4", 0),
        "other_unchanged": sum(count for year, count in counts.items() if year not in known_years),
    }


@app.get("/api/onboarding/year-rollover/preview")
def preview_onboarding_year_rollover(request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        history_rows = db_exec(
            conn,
            """
            SELECT academic_year, promoted_counts_json, created_by, created_at
            FROM academic_year_rollovers
            WHERE college_id = ?
            ORDER BY created_at DESC
            LIMIT 10
            """,
            (college_id,),
        ).fetchall()
        history = []
        for row in history_rows:
            history.append({
                "academic_year": row["academic_year"],
                "promoted_counts": json.loads(row["promoted_counts_json"] or "{}"),
                "created_by": row["created_by"],
                "created_at": row["created_at"],
            })
        return {
            "counts": _year_rollover_counts(conn, college_id),
            "history": history,
        }
    finally:
        conn.close()


@app.post("/api/onboarding/year-rollover")
def apply_onboarding_year_rollover(req: AcademicYearRolloverReq, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    college_id = ACTIVE_COLLEGE_ID.get()
    academic_year = req.academic_year.strip().upper()
    if not academic_year:
        raise HTTPException(status_code=422, detail="Enter an academic year label.")
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT 1 FROM academic_year_rollovers WHERE college_id = ? AND academic_year = ?",
            (college_id, academic_year),
        ).fetchone()
        if existing:
            raise HTTPException(
                status_code=409,
                detail="A year rollover has already been completed for this academic year.",
            )

        counts = _year_rollover_counts(conn, college_id)
        db_exec(
            conn,
            """
            UPDATE users
            SET year = CASE TRIM(COALESCE(year, ''))
                WHEN '1' THEN '2'
                WHEN '2' THEN '3'
                WHEN '3' THEN '4'
                ELSE year
            END
            WHERE college_id = ? AND role = 'Student'
              AND TRIM(COALESCE(year, '')) IN ('1', '2', '3')
            """,
            (college_id,),
        )
        promoted_counts = {
            "year_1_to_2": counts["year_1"],
            "year_2_to_3": counts["year_2"],
            "year_3_to_4": counts["year_3"],
            "year_4_unchanged": counts["year_4_unchanged"],
            "other_unchanged": counts["other_unchanged"],
        }
        db_exec(
            conn,
            """
            INSERT INTO academic_year_rollovers
                (college_id, academic_year, promoted_counts_json, created_by, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                college_id,
                academic_year,
                json.dumps(promoted_counts),
                str(request.state.user.get("user_id") or ""),
                datetime.now(timezone.utc).isoformat(),
            ),
        )
        conn.commit()
        return {
            "success": True,
            "academic_year": academic_year,
            "promoted_counts": promoted_counts,
            "promoted_total": counts["year_1"] + counts["year_2"] + counts["year_3"],
        }
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(
            status_code=409,
            detail="A year rollover has already been completed for this academic year.",
        ) from error
    finally:
        conn.close()


@app.post("/api/onboarding/students")
def create_onboarding_student(req: StudentAccountCreateReq, request: Request):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    conn = get_conn()
    try:
        account = _create_or_update_student_account(conn, req.model_dump())
        conn.commit()
        return {"success": True, "account": account}
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That roll number is already in use.") from error
    finally:
        conn.close()


def _import_onboarding_students_sync(raw: bytes, college_id: str) -> dict:
    try:
        rows = list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))))
    except (UnicodeDecodeError, csv.Error) as error:
        raise HTTPException(status_code=400, detail="Upload a valid UTF-8 CSV.") from error
    headers = {str(key or "").strip().lower() for key in (rows[0].keys() if rows else [])}
    if not rows or not {"roll_no", "name", "department"}.issubset(headers) or len(rows) > 1000:
        raise HTTPException(
            status_code=400,
            detail="CSV must contain roll_no,name,department and no more than 1,000 student rows.",
        )
    conn = get_conn()
    accounts = []
    try:
        existing_rows = db_exec(
            conn,
            "SELECT user_id, role, password, division, ble_roll_id, phone FROM users WHERE college_id = ?",
            (college_id,),
        ).fetchall()
        existing_by_uid = {
            str(r["user_id"]).strip().upper(): dict(r)
            for r in existing_rows
        }
        link_v2 = len(rows) <= 200
        for row_number, raw_row in enumerate(rows, start=2):
            values = {str(key or "").strip().lower(): str(value or "").strip() for key, value in raw_row.items()}
            values["full_name"] = values.get("name", "")
            try:
                account = _create_or_update_student_account(
                    conn,
                    values,
                    existing_by_uid=existing_by_uid,
                    link_v2=link_v2,
                )
                existing_by_uid[account["user_id"]] = {
                    "user_id": account["user_id"],
                    "role": "Student",
                    "password": PASSWORD_HASH_PREFIX,
                    "division": account.get("division", ""),
                    "ble_roll_id": account.get("ble_roll_id", 0),
                    "phone": account.get("phone", ""),
                }
                accounts.append(account)
            except HTTPException as error:
                raise HTTPException(
                    status_code=error.status_code,
                    detail=f"CSV row {row_number}: {error.detail}",
                ) from error
        if not link_v2:
            for acc in accounts:
                _link_attendance_v2_student(conn, acc["user_id"])
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("v2_class_groups", college_id))
        return {"success": True, "accounts": accounts}
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="A roll number is already in use; no CSV rows were imported.") from error
    finally:
        conn.close()


@app.post("/api/onboarding/students/csv")
@app.post("/api/dean/students/csv")
async def import_onboarding_students(request: Request, file: UploadFile = File(...)):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    raw = await file.read(2_000_001)
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=413, detail="Student CSV must be no larger than 2 MB.")
    college_id = ACTIVE_COLLEGE_ID.get()
    return await asyncio.to_thread(_import_onboarding_students_sync, raw, college_id)


@app.put("/api/onboarding/students/{user_id}/password")
def reset_onboarding_student_password(user_id: str, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    student_id = _validate_account_id(user_id, "student roll number")
    temporary_password = generate_temporary_password()
    conn = get_conn()
    try:
        result = db_exec(
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (hash_temporary_password(temporary_password), ACTIVE_COLLEGE_ID.get(), student_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="Student account not found.")
        student = db_exec(
            conn,
            "SELECT full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), student_id),
        ).fetchone()
        conn.commit()
        invalidate_user_cache(student_id)
        return {
            "success": True,
            "user_id": student_id,
            "full_name": student["full_name"],
            "phone": student["phone"],
            "temporary_password": temporary_password,
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/onboarding/password-reset-requests")
def list_onboarding_password_reset_requests(request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT r.request_id, r.student_id, r.status, r.created_at, u.full_name,
                   u.department, u.year, u.division, u.phone
            FROM student_password_reset_requests r
            LEFT JOIN users u
              ON u.college_id = r.college_id AND UPPER(u.user_id) = UPPER(r.student_id)
            WHERE r.college_id = ? AND r.status = 'Pending'
            ORDER BY r.created_at ASC
            LIMIT 500
            """,
            (ACTIVE_COLLEGE_ID.get(),),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@app.post("/api/onboarding/password-reset-requests/{request_id}/issue")
def issue_requested_student_password(request_id: str, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    conn = get_conn()
    try:
        select_query = """
            SELECT student_id FROM student_password_reset_requests
            WHERE college_id = ? AND request_id = ? AND status = 'Pending'
        """
        if USE_POSTGRES:
            select_query += " FOR UPDATE"
        reset_request = db_exec(
            conn, select_query, (ACTIVE_COLLEGE_ID.get(), request_id)
        ).fetchone()
        if not reset_request:
            raise HTTPException(status_code=404, detail="Pending password reset request not found.")
        student_id = str(reset_request["student_id"]).upper()
        temporary_password = generate_temporary_password()
        updated = db_exec(
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (hash_temporary_password(temporary_password), ACTIVE_COLLEGE_ID.get(), student_id),
        )
        if updated.rowcount != 1:
            raise HTTPException(status_code=404, detail="Student account not found.")
        student = db_exec(
            conn,
            "SELECT full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), student_id),
        ).fetchone()
        db_exec(
            conn,
            """
            UPDATE student_password_reset_requests
            SET status = 'Issued', handled_at = ?, handled_by = ?
            WHERE college_id = ? AND request_id = ? AND status = 'Pending'
            """,
            (
                datetime.now().isoformat(timespec="seconds"),
                request.state.user["user_id"],
                ACTIVE_COLLEGE_ID.get(),
                request_id,
            ),
        )
        _record_security_audit(
            conn,
            "PASSWORD_RESET_ISSUED",
            str(request.state.user["user_id"]),
            target_id=student_id,
            client_ip=_extract_client_ip(request),
            details=request_id,
        )
        conn.commit()
        invalidate_user_cache(student_id)
        return {
            "success": True,
            "user_id": student_id,
            "full_name": student["full_name"],
            "phone": student["phone"],
            "temporary_password": temporary_password,
        }
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/auth/me")
def get_current_account(request: Request):
    user = _sanitize_user_dict(request.state.user)
    tenant = request.state.tenant
    return {
        "success": True,
        "user": user,
        "tenant": {
            "college_id": tenant["college_id"],
            "college_name": tenant["college_name"],
            "primary_domain": tenant["primary_domain"],
        },
    }


@app.get("/api/hostels")
def get_hostels():
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT name FROM hostels WHERE enabled = 1 ORDER BY name",
        ).fetchall()
        if rows:
            return [row["name"] for row in rows]
        rows = db_exec(
            conn,
            "SELECT DISTINCT hostel_block AS name FROM users WHERE role = 'Warden' AND hostel_block IS NOT NULL AND hostel_block NOT IN ('', 'All') ORDER BY hostel_block",
        ).fetchall()
        return [row["name"] for row in rows]
    finally:
        conn.close()


@app.get("/api/tenant")
def get_public_tenant_config():
    college_id = ACTIVE_COLLEGE_ID.get()
    cache_key = ("public_tenant", college_id)
    cached = _HOT_READ_CACHE.get(cache_key)
    if cached is not None:
        return cached
    tenant = get_tenant_by_id(college_id)
    if not tenant:
        raise HTTPException(status_code=404, detail="This college domain is not configured.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT hostel_id, name, wings_json FROM hostels WHERE enabled = 1 ORDER BY name",
        ).fetchall()
        hostel_config = [
            {
                "hostel_id": row["hostel_id"],
                "name": row["name"],
                "wings": json.loads(row["wings_json"] or "[]"),
            }
            for row in rows
        ]
        hostels = [hostel["name"] for hostel in hostel_config]
        if not hostels:
            fallback_rows = db_exec(
                conn,
                "SELECT DISTINCT hostel_block AS name FROM users "
                "WHERE role = 'Warden' AND hostel_block IS NOT NULL "
                "AND hostel_block NOT IN ('', 'All') ORDER BY hostel_block",
            ).fetchall()
            hostels = [row["name"] for row in fallback_rows]
    finally:
        conn.close()
    payload = {
        "college_id": tenant["college_id"],
        "college_name": tenant["college_name"],
        "allowed_email_domain": tenant["allowed_email_domain"],
        "timezone": tenant["timezone"],
        "logo_url": tenant["logo_url"],
        "modules": tenant["modules"],
        "hostels": hostels,
        "hostel_config": hostel_config,
    }
    _HOT_READ_CACHE.set(cache_key, payload, 15.0)
    return payload


@app.get("/api/hostels/config")
def get_hostel_config():
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT hostel_id, name, wings_json FROM hostels WHERE enabled = 1 ORDER BY name",
        ).fetchall()
        return [
            {
                "hostel_id": row["hostel_id"],
                "name": row["name"],
                "wings": json.loads(row["wings_json"] or "[]"),
            }
            for row in rows
        ]
    finally:
        conn.close()


def configured_wings(hostel_block: str) -> List[str]:
    if not hostel_block or hostel_block.strip().casefold() == "day scholar":
        return []
    row = get_hostel_config_by_name(hostel_block)
    return json.loads(row["wings_json"] or "[]") if row else []


def get_hostel_config_by_name(hostel_block: str):
    conn = get_conn()
    try:
        return db_exec(
            conn,
            "SELECT * FROM hostels WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)",
            (ACTIVE_COLLEGE_ID.get(), hostel_block.strip()),
        ).fetchone()
    finally:
        conn.close()


def parse_clock_time(value: str, field_name: str) -> datetime_time:
    try:
        return datetime.strptime(value, "%H:%M").time()
    except (TypeError, ValueError) as error:
        raise HTTPException(status_code=400, detail=f"Enter {field_name} as a 24-hour time (HH:MM).") from error


def attendance_config_for_hostel(hostel_block: str):
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            """
            SELECT name, wings_json, attendance_start_time, attendance_end_time,
                   attendance_test_mode, geofence_latitude,
                   geofence_longitude, geofence_radius_m, geofence_max_accuracy_m,
                   wing_beacons_json
            FROM hostels
            WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)
            """,
            (ACTIVE_COLLEGE_ID.get(), hostel_block.strip()),
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


@app.get("/api/warden/attendance-config")
def get_warden_attendance_config(request: Request):
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel attendance settings.")
    config = attendance_config_for_hostel(warden.get("hostel_block", ""))
    if not config:
        raise HTTPException(status_code=404, detail="Your assigned hostel is not configured.")
    return {
        "hostel_block": config["name"],
        "wings": json.loads(config["wings_json"] or "[]"),
        "start_time": config["attendance_start_time"],
        "end_time": config["attendance_end_time"],
        "test_mode": bool(config["attendance_test_mode"]),
        "wing_beacons": json.loads(config["wing_beacons_json"] or "{}"),
    }


@app.put("/api/warden/attendance-config")
def update_warden_attendance_config(req: AttendanceConfigReq, request: Request):
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel attendance settings.")
    if IS_PRODUCTION and req.test_mode:
        raise HTTPException(status_code=403, detail="Test mode cannot be enabled in production.")
    start_time = parse_clock_time(req.start_time, "start time")
    end_time = parse_clock_time(req.end_time, "end time")
    if start_time == end_time:
        raise HTTPException(status_code=400, detail="Attendance start and end times must be different.")
    conn = get_conn()
    try:
        check_warden_hostel(warden, warden.get("hostel_block", ""))
        hostel = db_exec(
            conn,
            "SELECT wings_json, wing_beacons_json, attendance_test_mode FROM hostels WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)",
            (ACTIVE_COLLEGE_ID.get(), warden["hostel_block"].strip()),
        ).fetchone()
        if not hostel:
            raise HTTPException(status_code=404, detail="Your assigned hostel is not configured.")
        if req.wing_beacons is None:
            wing_beacons = json.loads(hostel["wing_beacons_json"] or "{}")
        else:
            configured_wings_for_hostel = set(json.loads(hostel["wings_json"] or "[]"))
            wing_beacons = {}
            for wing, beacon_id in req.wing_beacons.items():
                normalized_wing = wing.strip()
                normalized_beacon = beacon_id.strip()
                if normalized_wing not in configured_wings_for_hostel:
                    raise HTTPException(status_code=400, detail=f"{normalized_wing} is not configured for this hostel.")
                if normalized_beacon and not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", normalized_beacon):
                    raise HTTPException(status_code=400, detail="Beacon IDs may contain letters, numbers, dots, underscores, colons, and hyphens.")
                if normalized_beacon:
                    wing_beacons[normalized_wing] = normalized_beacon
        updated = db_exec(
            conn,
            """
            UPDATE hostels SET attendance_start_time = ?, attendance_end_time = ?,
            wing_beacons_json = ?, attendance_test_mode = ?
            WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)
            """,
            (
                req.start_time,
                req.end_time,
                json.dumps(wing_beacons),
                int(req.test_mode) if req.test_mode is not None else int(hostel["attendance_test_mode"] or 0),
                ACTIVE_COLLEGE_ID.get(),
                warden["hostel_block"].strip(),
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=404, detail="Your assigned hostel is not configured.")
        conn.commit()
        return {"success": True, "message": "Attendance hours and wing beacons saved."}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


def parse_aware_datetime(value: str, field_name: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (TypeError, ValueError) as error:
        raise HTTPException(status_code=400, detail=f"Enter a valid {field_name} date and time.") from error
    if parsed.tzinfo is None:
        raise HTTPException(status_code=400, detail=f"{field_name.capitalize()} must include its time-zone offset.")
    return parsed.astimezone(timezone.utc)


def validate_pass_times(pass_type: str, departure_at: datetime, return_at: datetime, tenant_timezone: str):
    now = datetime.now(timezone.utc)
    if departure_at <= now or return_at <= departure_at:
        raise HTTPException(status_code=400, detail="Choose a future departure and a later return time.")
    if pass_type == "day":
        local_zone = ZoneInfo(tenant_timezone)
        if departure_at.astimezone(local_zone).date() != return_at.astimezone(local_zone).date():
            raise HTTPException(status_code=400, detail="A day outpass must depart and return on the same college-local date.")
    elif pass_type == "outstation":
        if return_at - departure_at > timedelta(days=30):
            raise HTTPException(status_code=400, detail="Outstation outpasses cannot exceed 30 days.")
    else:
        raise HTTPException(status_code=400, detail="Choose Day or Outstation.")


def expected_webauthn_origin(request: Request, *, for_credential_verification=False):
    origin = request.headers.get("origin", "").strip()
    parsed = urlparse(origin)
    tenant_domain = str(request.state.tenant["primary_domain"]).lower()
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in {"https", "http"} or not host or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise HTTPException(status_code=400, detail="A valid portal origin is required for passkey verification.")
    if request.headers.get("x-vidyut-app-platform", "").strip().lower() == "android":
        if parsed.scheme != "https" or host != "localhost":
            raise HTTPException(status_code=403, detail="Android passkeys must use the secure Vidyut app origin.")
        fingerprints = [
            item.strip() for item in os.getenv("ANDROID_WEBAUTHN_CERT_SHA256", "").split(",")
            if item.strip()
        ]
        if not fingerprints:
            raise HTTPException(
                status_code=503,
                detail="Android passkeys are not configured. Add the APK signing certificate fingerprint to ANDROID_WEBAUTHN_CERT_SHA256.",
            )
        android_origins = []
        for fingerprint in fingerprints:
            compact = fingerprint.replace(":", "").replace("-", "").strip().upper()
            if not re.fullmatch(r"[A-F0-9]{64}", compact):
                raise HTTPException(
                    status_code=503,
                    detail="ANDROID_WEBAUTHN_CERT_SHA256 must contain colon-separated SHA-256 certificate fingerprints.",
                )
            apk_key_hash = base64.urlsafe_b64encode(bytes.fromhex(compact)).decode("ascii").rstrip("=")
            android_origins.append(f"android:apk-key-hash:{apk_key_hash}")
        rp_id = tenant_domain
        return (android_origins if for_credential_verification else origin.rstrip("/")), rp_id
    is_localhost = host == "localhost"
    if not is_localhost and (parsed.scheme != "https" or host != tenant_domain):
        raise HTTPException(status_code=403, detail="Passkeys must be used from this college's secure portal domain.")
    rp_id = "localhost" if is_localhost else tenant_domain
    return origin.rstrip("/"), rp_id


def close_expired_attendance_sessions():
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn = get_conn()
    closed_count = 0
    try:
        suffix = " FOR UPDATE" if USE_POSTGRES else ""
        active_college_id = ACTIVE_COLLEGE_ID.get()
        tenant_filter = "" if active_college_id == "*" else "college_id = ? AND "
        params = (now,) if active_college_id == "*" else (active_college_id, now)
        sessions = db_exec(
            conn,
            f"SELECT * FROM attendance_sessions WHERE {tenant_filter}status = 'Open' AND closes_at <= ?{suffix}",
            params,
        ).fetchall()
        for session in sessions:
            if USE_POSTGRES:
                db_exec(
                    conn,
                    "SELECT set_config('app.college_id', ?, true)",
                    (session["college_id"],),
                )
            updated = db_exec(
                conn,
                "UPDATE attendance_sessions SET status = 'Closed' WHERE college_id = ? AND session_id = ? AND status = 'Open'",
                (session["college_id"], session["session_id"]),
            )
            if updated.rowcount == 0:
                continue
            students = db_exec(
                conn,
                "SELECT user_id FROM users WHERE college_id = ? AND role = 'Student' AND LOWER(hostel_block) = LOWER(?)",
                (session["college_id"], session["hostel_block"]),
            ).fetchall()
            for student in students:
                db_exec(
                    conn,
                    """
                    INSERT INTO attendance_records
                        (college_id, record_id, session_id, student_id, status, method, marked_at, exception_reason)
                    VALUES (?, ?, ?, ?, 'Absent', 'automatic', ?, '')
                    ON CONFLICT (college_id, session_id, student_id) DO NOTHING
                    """,
                    (
                        session["college_id"],
                        f"AR-{uuid.uuid4().hex[:16].upper()}",
                        session["session_id"],
                        student["user_id"],
                        now,
                    ),
                )
            closed_count += 1
        conn.commit()
        return closed_count
    except Exception:
        conn.rollback()
        logger.exception("Could not close expired attendance sessions")
        raise
    finally:
        conn.close()


async def attendance_expiry_worker():
    tenant_token = ACTIVE_COLLEGE_ID.set("*")
    try:
        while True:
            await asyncio.sleep(30)
            try:
                await asyncio.to_thread(close_expired_attendance_sessions)
            except Exception:
                logger.exception("Attendance expiry worker failed; it will retry")
    finally:
        ACTIVE_COLLEGE_ID.reset(tenant_token)


def sanitized_pass(row, include_parent_phone: bool = False):
    item = dict(row)
    item.pop("qr_secret", None)
    item.pop("qr_token", None)
    if not include_parent_phone:
        item.pop("parent_phone", None)
    if item.get("actual_return_at") and item.get("to_date"):
        try:
            actual_return = datetime.strptime(item["actual_return_at"], "%Y-%m-%d %H:%M")
            deadline = datetime.strptime(
                f"{item['to_date']} {item.get('expected_return_time') or '22:00'}",
                "%Y-%m-%d %H:%M",
            )
            minutes = int(abs((actual_return - deadline).total_seconds()) // 60)
            hours, remaining_minutes = divmod(minutes, 60)
            if actual_return < deadline:
                item["return_timing"] = (
                    f"Early by {hours} hr{'s' if hours != 1 else ''} "
                    f"{remaining_minutes} min{'s' if remaining_minutes != 1 else ''}"
                    if hours else f"Early by {remaining_minutes} min{'s' if remaining_minutes != 1 else ''}"
                )
            elif actual_return > deadline:
                item["return_timing"] = (
                    f"Late by {hours} hr{'s' if hours != 1 else ''} "
                    f"{remaining_minutes} min{'s' if remaining_minutes != 1 else ''}"
                    if hours else f"Late by {remaining_minutes} min{'s' if remaining_minutes != 1 else ''}"
                )
            else:
                item["return_timing"] = "Returned on time"
        except (TypeError, ValueError):
            item["return_timing"] = ""
    return item


def pass_qr_code(pass_id: str, secret: str, now: Optional[datetime] = None) -> str:
    timestamp = now or datetime.now(timezone.utc)
    time_slot = int(timestamp.timestamp() // 30)
    payload = f"{pass_id}.{time_slot}"
    signature = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{signature}"


def build_signed_outpass_qr_payload(pass_row) -> Dict[str, str]:
    pass_id = str(pass_row["pass_id"] or "")
    roll_no = str(pass_row["student_id"] or "").strip().upper()
    valid_until = str(pass_row["return_at"] or "")
    secret = str(pass_row["qr_secret"] or "") or AUTH_SECRET
    canonical = f"{pass_id}|{roll_no}|{valid_until}"
    sig = hmac.new(secret.encode("utf-8"), canonical.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "pass_id": pass_id,
        "roll_no": roll_no,
        "valid_until": valid_until,
        "sig": sig,
    }


def verify_signed_outpass_qr_payload(pass_row, payload_or_code: Any, now: Optional[datetime] = None) -> bool:
    current = now or datetime.now(timezone.utc)
    if isinstance(payload_or_code, str):
        raw_text = payload_or_code.strip()
        if raw_text.startswith("{"):
            try:
                payload_or_code = json.loads(raw_text)
            except json.JSONDecodeError:
                return False
        else:
            return verify_pass_qr_code(pass_row, raw_text, current)
    if not isinstance(payload_or_code, dict):
        return False
    pass_id = str(payload_or_code.get("pass_id") or "").strip()
    roll_no = str(payload_or_code.get("roll_no") or "").strip().upper()
    valid_until = str(payload_or_code.get("valid_until") or "").strip()
    sig = str(payload_or_code.get("sig") or "").strip().lower()
    if (
        not pass_id
        or pass_id != str(pass_row["pass_id"] or "")
        or roll_no != str(pass_row["student_id"] or "").strip().upper()
        or valid_until != str(pass_row["return_at"] or "")
        or not re.fullmatch(r"[0-9a-f]{64}", sig)
    ):
        return False
    try:
        expiry = parse_aware_datetime(valid_until, "valid_until")
    except HTTPException:
        return False
    if current > expiry:
        return False
    expected = build_signed_outpass_qr_payload(pass_row)["sig"]
    return hmac.compare_digest(sig, expected)


def verify_pass_qr_code(pass_row, code: str, now: Optional[datetime] = None) -> bool:
    try:
        pass_id, slot, signature = code.split(".", 2)
        if pass_id != pass_row["pass_id"] or int(slot) != int((now or datetime.now(timezone.utc)).timestamp() // 30):
            return False
    except (ValueError, TypeError):
        return False
    expected = pass_qr_code(pass_id, pass_row["qr_secret"], now).rsplit(".", 1)[1]
    return hmac.compare_digest(signature, expected)


def attendance_qr_code(session_id: str, secret: str, now: Optional[datetime] = None) -> str:
    timestamp = now or datetime.now(timezone.utc)
    time_slot = int(timestamp.timestamp() // 30)
    payload = f"{session_id}.{time_slot}"
    signature = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{signature}"


def verify_attendance_qr_code(session_row, code: str, now: Optional[datetime] = None) -> bool:
    try:
        session_id, slot, signature = code.split(".", 2)
        timestamp = now or datetime.now(timezone.utc)
        closes_at = parse_aware_datetime(session_row["closes_at"], "session close")
        if (
            session_id != session_row["session_id"]
            or timestamp >= closes_at
            or int(slot) != int(timestamp.timestamp() // 30)
        ):
            return False
    except (ValueError, TypeError):
        return False
    expected = attendance_qr_code(session_id, session_row["session_secret"], now).rsplit(".", 1)[1]
    return hmac.compare_digest(signature, expected)


@app.post("/api/leave/apply")
def apply_digital_leave(req: LeaveApplyReq, request: Request):
    student_account = request.state.user
    if student_account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can apply for leave.")
    leave_type = req.leave_type.strip().casefold()
    if leave_type in {"day", "day outpass", "day out-pass"}:
        normalized_type, pass_type = "Day Outpass", "day"
    elif leave_type in {"home", "home leave"}:
        normalized_type, pass_type = "Home Leave", "outstation"
    else:
        raise HTTPException(status_code=400, detail="Choose Day Outpass or Home Leave.")
    destination = req.destination.strip()
    reason = req.reason.strip()
    parent_phone = req.parent_phone.strip()
    if not destination or len(destination) > 160:
        raise HTTPException(status_code=400, detail="Enter a destination of 1 to 160 characters.")
    if not reason or len(reason) > 500:
        raise HTTPException(status_code=400, detail="Enter a reason of 1 to 500 characters.")
    if parent_phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", parent_phone):
        raise HTTPException(status_code=400, detail="Enter a valid parent or guardian mobile number.")
    try:
        from_date = datetime.strptime(req.from_date, "%Y-%m-%d").date()
        to_date = datetime.strptime(req.to_date, "%Y-%m-%d").date()
    except (TypeError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Choose valid start and end dates.") from error
    if to_date < from_date:
        raise HTTPException(status_code=400, detail="The end date must be on or after the start date.")
    days_count = (to_date - from_date).days + 1
    if pass_type == "day" and days_count != 1:
        raise HTTPException(status_code=400, detail="A Day Outpass must start and end on the same date.")
    if pass_type == "outstation" and days_count > 30:
        raise HTTPException(status_code=400, detail="Home Leave cannot exceed 30 calendar days.")
    expected_return_time = (req.expected_return_time or ("22:00" if pass_type == "day" else "21:00")).strip()
    parse_clock_time(expected_return_time, "expected return time")
    zone = ZoneInfo(request.state.tenant["timezone"])
    today = datetime.now(zone).date()
    if from_date < today:
        raise HTTPException(status_code=400, detail="Leave cannot start on a date in the past.")

    conn = get_conn()
    try:
        student = db_exec(
            conn,
            """
            SELECT user_id, full_name, hostel_block, wing, room, phone, guardian_phone,
                   guardian_whatsapp_consent
            FROM users
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (ACTIVE_COLLEGE_ID.get(), student_account["user_id"].upper()),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student profile not found.")
        if not student["hostel_block"] or student["hostel_block"].strip().casefold() == "day scholar":
            raise HTTPException(status_code=403, detail="Digital leave passes are available only to hostel residents.")
        effective_parent_phone = parent_phone or student["guardian_phone"] or ""
        departure = datetime.combine(from_date, datetime_time.min, tzinfo=zone).astimezone(timezone.utc)
        returned = datetime.combine(to_date, datetime_time(23, 59, 59), tzinfo=zone).astimezone(timezone.utc)
        pass_id = f"OP-{uuid.uuid4().hex[:16].upper()}"
        alert_status = "not_sent"
        db_exec(
            conn,
            """
            INSERT INTO leave_passes
                (college_id, pass_id, student_id, student_name, hostel_block, wing, room,
                 phone, parent_phone, leave_type, reason, from_date, to_date, days_count,
                 pass_type, destination, purpose, departure_at, return_at, status, qr_secret,
                 qr_token, parent_alert_status, expected_return_time, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                    'Pending Warden Approval', ?, '', ?, ?, ?)
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                pass_id,
                student["user_id"],
                student["full_name"] or student["user_id"],
                student["hostel_block"],
                student["wing"] or "",
                student["room"] or "",
                student["phone"] or "",
                effective_parent_phone,
                normalized_type,
                reason,
                from_date.isoformat(),
                to_date.isoformat(),
                days_count,
                pass_type,
                destination,
                reason,
                departure.isoformat(timespec="seconds"),
                returned.isoformat(timespec="seconds"),
                "",
                alert_status,
                expected_return_time,
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        )
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (ACTIVE_COLLEGE_ID.get(), pass_id),
        ).fetchone()
        return {"success": True, "leave_pass": sanitized_pass(row)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/leave/action")
def action_digital_leave(req: LeaveActionReq, request: Request):
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    status = req.status.strip().casefold()
    if status not in {"approved", "rejected"}:
        raise HTTPException(status_code=400, detail="Choose Approved or Rejected.")
    remark = req.warden_remark.strip()
    if len(remark) > 500:
        raise HTTPException(status_code=400, detail="Warden remark cannot exceed 500 characters.")
    conn = get_conn()
    try:
        suffix = " FOR UPDATE" if USE_POSTGRES else ""
        leave_pass = db_exec(
            conn,
            f"""
            SELECT * FROM leave_passes
            WHERE college_id = ? AND pass_id = ?{suffix}
            """,
            (ACTIVE_COLLEGE_ID.get(), req.pass_id),
        ).fetchone()
        if not leave_pass:
            raise HTTPException(status_code=404, detail="Leave pass not found.")
        if not leave_pass["leave_type"]:
            raise HTTPException(status_code=409, detail="This request is not a digital leave pass.")
        if warden.get("role") == "Warden" and str(leave_pass["hostel_block"] or "").casefold() != str(warden.get("hostel_block") or "").casefold():
            raise HTTPException(status_code=403, detail="You can review leave passes only for your assigned hostel.")
        if leave_pass["status"] not in {"Pending", "Pending Warden Approval"}:
            raise HTTPException(status_code=409, detail="This leave pass has already been reviewed.")
        final_status = "Approved" if status == "approved" else "Rejected"
        approved_by = str(
            warden.get("full_name") or warden.get("name") or warden.get("user_id") or "Chief Warden"
        ).strip()
        reviewed_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        updated = db_exec(
            conn,
            """
            UPDATE leave_passes
            SET status = ?, warden_id = ?, reviewed_at = ?, reviewed_by = ?,
                review_remark = ?, return_status = ?,
                approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END
            WHERE college_id = ? AND pass_id = ?
              AND status IN ('Pending', 'Pending Warden Approval')
            """,
            (
                final_status,
                warden["user_id"],
                reviewed_at,
                warden["user_id"],
                remark,
                "Currently Out" if final_status == "Approved" else "Not Returned",
                final_status,
                approved_by,
                ACTIVE_COLLEGE_ID.get(),
                req.pass_id,
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=409, detail="This leave pass has already been reviewed.")
        if final_status == "Approved":
            student = db_exec(
                conn,
                """
                SELECT user_id, full_name, hostel_block, wing, room
                FROM users
                WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
                """,
                (ACTIVE_COLLEGE_ID.get(), leave_pass["student_id"].upper()),
            ).fetchone()
            if not student:
                raise HTTPException(status_code=404, detail="The student record for this pass no longer exists.")
            if leave_pass["from_date"] and leave_pass["to_date"]:
                first_date = datetime.strptime(leave_pass["from_date"], "%Y-%m-%d").date()
                last_date = datetime.strptime(leave_pass["to_date"], "%Y-%m-%d").date()
            else:
                zone = ZoneInfo(request.state.tenant["timezone"])
                first_date = parse_aware_datetime(leave_pass["departure_at"], "departure").astimezone(zone).date()
                last_date = parse_aware_datetime(leave_pass["return_at"], "return").astimezone(zone).date()
            if last_date < first_date or (last_date - first_date).days > 30:
                raise HTTPException(status_code=400, detail="The stored leave dates are invalid.")
            current_date = first_date
            while current_date <= last_date:
                date_text = current_date.isoformat()
                existing = db_exec(
                    conn,
                    """
                    SELECT log_id FROM attendance_logs
                    WHERE college_id = ? AND UPPER(student_id) = ? AND date = ?
                    LIMIT 1
                    """,
                    (ACTIVE_COLLEGE_ID.get(), student["user_id"].upper(), date_text),
                ).fetchone()
                if existing:
                    db_exec(
                        conn,
                        """
                        UPDATE attendance_logs
                        SET status = 'On Approved Leave', verified_method = 'warden_approved_leave',
                            wing_beacon_id = '', rssi = NULL
                        WHERE college_id = ? AND log_id = ?
                        """,
                        (ACTIVE_COLLEGE_ID.get(), existing["log_id"]),
                    )
                else:
                    db_exec(
                        conn,
                        """
                        INSERT INTO attendance_logs
                            (college_id, log_id, student_id, student_name, hostel_block, wing, room,
                             date, time, status, wing_beacon_id, rssi, verified_method)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'On Approved Leave', '', NULL, 'warden_approved_leave')
                        """,
                        (
                            ACTIVE_COLLEGE_ID.get(),
                            f"AL-{uuid.uuid4().hex[:16].upper()}",
                            student["user_id"],
                            student["full_name"] or student["user_id"],
                            student["hostel_block"],
                            student["wing"] or "",
                            student["room"] or "",
                            date_text,
                        ),
                    )
                current_date += timedelta(days=1)
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (ACTIVE_COLLEGE_ID.get(), req.pass_id),
        ).fetchone()
        send_push_notification(
            leave_pass["student_id"],
            f"Leave Pass {final_status}",
            f"Your leave pass ({req.pass_id}) has been {final_status.lower()}.",
            data={"type": "leave_pass", "pass_id": req.pass_id, "status": final_status},
            college_id=ACTIVE_COLLEGE_ID.get(),
        )
        return {"success": True, "leave_pass": sanitized_pass(row)}
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This leave pass was already reviewed.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


_VIDYUT_BEACON_ID_PATTERN = re.compile(r"VIDYUT-[A-Za-z0-9_-]+-[A-Fa-f0-9]{8}")


def is_valid_vidyut_beacon_id(beacon_id: str) -> bool:
    return bool(_VIDYUT_BEACON_ID_PATTERN.fullmatch(beacon_id))


def leave_return_challenge_purpose(leave_pass, request_body) -> str:
    challenge_context = {
        "college_id": ACTIVE_COLLEGE_ID.get(),
        "student_id": leave_pass["student_id"].upper(),
        "pass_id": leave_pass["pass_id"],
        "biometric_cred_id": request_body.biometric_cred_id,
        "device_hardware_id": request_body.device_hardware_id,
        "wing_beacon_id": request_body.wing_beacon_id,
        "rssi": request_body.rssi,
        "simulated": request_body.simulated,
    }
    digest = hashlib.sha256(
        json.dumps(challenge_context, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return f"leave-return:{leave_pass['pass_id']}:{digest}"


def validate_leave_return_request(conn, request_body, request: Request, for_update: bool = False):
    account = request.state.user
    pass_suffix = " FOR UPDATE" if USE_POSTGRES and for_update else ""
    leave_pass = db_exec(
        conn,
        f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{pass_suffix}",
        (ACTIVE_COLLEGE_ID.get(), request_body.pass_id),
    ).fetchone()
    if not leave_pass:
        raise HTTPException(status_code=404, detail="Leave pass not found.")
    if not leave_pass["leave_type"]:
        raise HTTPException(status_code=409, detail="Return tracking is available only for digital leave passes.")
    if leave_pass["student_id"].upper() != account["user_id"].upper():
        raise HTTPException(status_code=403, detail="This leave pass belongs to another student.")
    if leave_pass["status"] != "Approved":
        raise HTTPException(status_code=409, detail="Only Warden-approved leave passes can be used to confirm a return.")
    if leave_pass["actual_return_at"]:
        raise HTTPException(status_code=409, detail="This leave pass already has a verified return.")

    student = student_biometric_record(conn, account["user_id"], for_update=for_update)
    if not student:
        raise HTTPException(status_code=404, detail="Student profile not found.")
    if hasattr(request_body, "device_binding_token"):
        verify_device_binding(student, request_body.device_binding_token)
    elif (
        student["biometric_status"] != "Locked"
        or not student["biometric_cred_id"]
        or request_body.biometric_cred_id != student["biometric_cred_id"]
        or not student["device_hardware_id"]
        or request_body.device_hardware_id != student["device_hardware_id"]
    ):
        raise HTTPException(
            status_code=403,
            detail="This device does not match the Warden-enrolled device binding.",
        )
    if not -127 <= request_body.rssi <= 0:
        raise HTTPException(status_code=400, detail="Beacon RSSI must be between -127 and 0 dBm.")
    if request_body.rssi <= -80:
        raise HTTPException(status_code=403, detail="The beacon signal is too weak for return verification.")

    hostel = attendance_config_for_hostel(student["hostel_block"] or "")
    if not hostel:
        raise HTTPException(status_code=404, detail="Your hostel does not have attendance settings.")
    if not student["wing"]:
        raise HTTPException(status_code=409, detail="Your Warden must assign your hostel wing before return verification.")
    expected_beacon = json.loads(hostel["wing_beacons_json"] or "{}").get(student["wing"])
    if not expected_beacon:
        raise HTTPException(status_code=409, detail=f"Your Warden has not configured the {student['wing']} beacon yet.")
    if request_body.wing_beacon_id != expected_beacon:
        raise HTTPException(status_code=403, detail="The detected beacon does not match your assigned hostel wing.")
    if not is_valid_vidyut_beacon_id(request_body.wing_beacon_id):
        raise HTTPException(status_code=403, detail="The beacon identity is not a valid Vidyut beacon.")
    wing_id = request_body.wing_beacon_id.split("-", 2)[1]
    secret = BEACON_HMAC_SECRETS.get(wing_id)
    if not isinstance(secret, str) or not any(
        hmac.compare_digest(
            request_body.wing_beacon_id.rsplit("-", 1)[-1].lower(),
            hmac.new(secret.encode(), f"{wing_id}:{slot}".encode(), hashlib.sha256).hexdigest()[:8].lower(),
        )
        for slot in (int(time.time() // 600) - 1, int(time.time() // 600), int(time.time() // 600) + 1)
    ):
        raise HTTPException(status_code=403, detail="The beacon signature is invalid or expired.")
    if request_body.simulated:
        raise HTTPException(status_code=403, detail="Simulated BLE return verification is not available to students.")
    zone = ZoneInfo(request.state.tenant["timezone"])
    if leave_pass["from_date"] and datetime.now(zone).date().isoformat() < leave_pass["from_date"]:
        raise HTTPException(status_code=403, detail="Return verification is not available before the approved leave starts.")
    return leave_pass, student


@app.post("/api/leave/mark-return/options")
def leave_return_options(req: LeaveReturnOptionsReq, request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can confirm their return.")
    origin, rp_id = expected_webauthn_origin(request)
    del origin
    conn = get_conn()
    try:
        leave_pass, student = validate_leave_return_request(conn, req, request)
        credential = db_exec(
            conn,
            """
            SELECT credential_id FROM webauthn_credentials
            WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?
            """,
            (ACTIVE_COLLEGE_ID.get(), student["biometric_cred_id"], account["user_id"].upper()),
        ).fetchone()
        if not credential:
            raise HTTPException(status_code=409, detail="Your locked device passkey is missing. Ask your Warden to unlock enrollment again.")
        options = generate_authentication_options(
            rp_id=rp_id,
            allow_credentials=[PublicKeyCredentialDescriptor(id=base64url_to_bytes(credential["credential_id"]))],
            user_verification=UserVerificationRequirement.REQUIRED,
        )
        challenge_id = create_webauthn_challenge(
            conn,
            account["user_id"],
            leave_return_challenge_purpose(leave_pass, req),
            options.challenge,
        )
        conn.commit()
        return {"challenge_id": challenge_id, "options": json.loads(options_to_json(options))}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/leave/mark-return")
def mark_leave_return(req: DeviceLeaveReturnReq, request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can confirm their return.")
    conn = get_conn()
    try:
        leave_pass, student = validate_leave_return_request(conn, req, request, for_update=True)
        if not student["face_reference_encrypted"] or not _verify_face_image(req.live_image_base64, student["face_reference_encrypted"]):
            raise HTTPException(status_code=403, detail="Server-side liveness and face verification failed.")
        req.live_image_base64 = ""

        zone = ZoneInfo(request.state.tenant["timezone"])
        now_str = datetime.now(zone).strftime("%Y-%m-%d %H:%M")
        deadline = datetime.strptime(
            f"{leave_pass['to_date']} {leave_pass['expected_return_time'] or '22:00'}",
            "%Y-%m-%d %H:%M",
        )
        actual = datetime.strptime(now_str, "%Y-%m-%d %H:%M")
        if actual < deadline:
            return_status = "Returned Early"
        elif actual == deadline:
            return_status = "Returned On Time"
        else:
            return_status = "Returned Late"
        updated = db_exec(
            conn,
            """
            UPDATE leave_passes
            SET actual_return_at = ?, return_status = ?, return_beacon_id = ?
            WHERE college_id = ? AND pass_id = ? AND status = 'Approved'
              AND actual_return_at = ''
            """,
            (
                now_str,
                return_status,
                req.wing_beacon_id,
                ACTIVE_COLLEGE_ID.get(),
                req.pass_id,
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=409, detail="This leave pass already has a verified return.")
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (ACTIVE_COLLEGE_ID.get(), req.pass_id),
        ).fetchone()
        return {"success": True, "leave_pass": sanitized_pass(row)}
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This leave pass already has a verified return.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def verify_attendance_location(session_row, latitude: Optional[float], longitude: Optional[float], accuracy_m: Optional[float]):
    session_row = dict(session_row)
    center_lat = session_row.get("geofence_latitude")
    center_lon = session_row.get("geofence_longitude")
    if center_lat is None or center_lon is None:
        raise HTTPException(status_code=503, detail="This roll call has no configured hostel geofence.")
    if latitude is None or longitude is None or accuracy_m is None:
        raise HTTPException(status_code=400, detail="Allow location access to mark attendance.")
    if (
        not math.isfinite(latitude)
        or not math.isfinite(longitude)
        or not math.isfinite(accuracy_m)
        or not -90 <= latitude <= 90
        or not -180 <= longitude <= 180
        or accuracy_m <= 0
    ):
        raise HTTPException(status_code=400, detail="Your browser returned invalid location data.")
    max_accuracy = int(session_row.get("geofence_max_accuracy_m") or 0)
    if accuracy_m > max_accuracy:
        raise HTTPException(
            status_code=403,
            detail=f"GPS accuracy is too low ({round(accuracy_m)} m). Move to an open area and try again; the limit is {max_accuracy} m.",
        )
    earth_radius_m = 6_371_000
    lat1, lat2 = math.radians(latitude), math.radians(float(center_lat))
    delta_lat = lat2 - lat1
    delta_lon = math.radians(float(center_lon) - longitude)
    haversine = (
        math.sin(delta_lat / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin(delta_lon / 2) ** 2
    )
    haversine = min(1.0, max(0.0, haversine))
    distance_m = earth_radius_m * 2 * math.atan2(math.sqrt(haversine), math.sqrt(1 - haversine))
    if distance_m > int(session_row.get("geofence_radius_m") or 0):
        raise HTTPException(status_code=403, detail="You are outside the configured hostel attendance area.")


def sanitized_attendance_session(row):
    item = dict(row)
    item.pop("session_secret", None)
    item.pop("hostel_key", None)
    item.pop("geofence_latitude", None)
    item.pop("geofence_longitude", None)
    return item


@app.post("/api/outpasses")
def create_outpass(req: OutpassCreateReq, request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can request an outpass.")
    if len(req.destination.strip()) > 160 or len(req.purpose.strip()) > 500:
        raise HTTPException(status_code=400, detail="Destination or purpose is too long.")
    if not req.destination.strip() or not req.purpose.strip():
        raise HTTPException(status_code=400, detail="Destination and purpose are required.")
    tenant = request.state.tenant
    departure = parse_aware_datetime(req.departure_at, "departure")
    returned = parse_aware_datetime(req.return_at, "return")
    pass_type = req.pass_type.strip().lower()
    validate_pass_times(pass_type, departure, returned, tenant["timezone"])

    conn = get_conn()
    try:
        profile = db_exec(
            conn,
            """
            SELECT hostel_block, guardian_phone, guardian_whatsapp_consent
            FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (ACTIVE_COLLEGE_ID.get(), student["user_id"].upper()),
        ).fetchone()
        if not profile:
            raise HTTPException(status_code=404, detail="Student profile not found.")
        if not profile["hostel_block"] or profile["hostel_block"].strip().casefold() == "day scholar":
            raise HTTPException(status_code=403, detail="Outpasses are available only to hostel residents.")
        pass_id = f"OP-{uuid.uuid4().hex[:16].upper()}"
        alert_enabled = bool(tenant["modules"].get("parent_alerts", False))
        has_consent = bool(profile["guardian_whatsapp_consent"])
        parent_phone = (profile["guardian_phone"] or "") if alert_enabled and has_consent else ""
        if not alert_enabled:
            alert_status = "disabled"
        elif not has_consent:
            alert_status = "not_consented"
        elif not parent_phone:
            alert_status = "no_contact"
        else:
            alert_status = "pending_review"
        db_exec(
            conn,
            """
            INSERT INTO leave_passes
                (college_id, pass_id, student_id, hostel_block, pass_type, destination, purpose,
                 departure_at, return_at, status, qr_secret, parent_alert_status,
                 parent_phone, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?)
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                pass_id,
                student["user_id"],
                profile["hostel_block"],
                pass_type,
                req.destination.strip(),
                req.purpose.strip(),
                departure.isoformat(timespec="seconds"),
                returned.isoformat(timespec="seconds"),
                secrets.token_urlsafe(32),
                alert_status,
                parent_phone,
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        )
        conn.commit()
        row = db_exec(conn, "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?", (ACTIVE_COLLEGE_ID.get(), pass_id)).fetchone()
        return {"success": True, "outpass": sanitized_pass(row)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/outpasses")
def list_outpasses(
    request: Request,
    status: Optional[str] = Query(default=None),
    student_id: Optional[str] = Query(default=None),
):
    account = request.state.user
    conn = get_conn()
    try:
        if account["role"] == "Student":
            if student_id and student_id.strip().upper() != str(account["user_id"]).upper():
                raise HTTPException(status_code=403, detail="Students can only view their own outpasses.")
            rows = db_exec(
                conn,
                "SELECT * FROM leave_passes WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC LIMIT 100",
                (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
            ).fetchall()
        elif account["role"] in {"Warden", "Dean"}:
            if account["role"] == "Warden":
                query = "SELECT * FROM leave_passes WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)"
                params = [ACTIVE_COLLEGE_ID.get(), account.get("hostel_block", "")]
            else:
                query = "SELECT * FROM leave_passes WHERE college_id = ?"
                params = [ACTIVE_COLLEGE_ID.get()]
            if status:
                if status.casefold() == "pending":
                    query += " AND status IN ('Pending', 'Pending Warden Approval')"
                else:
                    query += " AND LOWER(status) = LOWER(?)"
                    params.append(status)
            query += " ORDER BY created_at DESC LIMIT 200"
            rows = db_exec(conn, query, tuple(params)).fetchall()
        elif account["role"] == "Gate Security":
            rows = db_exec(
                conn,
                """
                SELECT * FROM leave_passes
                WHERE college_id = ? AND status = 'Approved' AND return_at >= ?
                ORDER BY departure_at ASC LIMIT 200
                """,
                (ACTIVE_COLLEGE_ID.get(), datetime.now(timezone.utc).isoformat(timespec="seconds")),
            ).fetchall()
        else:
            raise HTTPException(status_code=403, detail="You cannot view outpasses.")
        return {"outpasses": [sanitized_pass(row) for row in rows]}
    finally:
        conn.close()


@app.post("/api/outpasses/review")
def review_outpass(req: OutpassReviewReq, request: Request):
    reviewer = request.state.user
    if reviewer.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    decision = req.decision.strip().lower()
    if decision not in {"approve", "reject"}:
        raise HTTPException(status_code=400, detail="Decision must be approve or reject.")
    if len((req.remark or "").strip()) > 500:
        raise HTTPException(status_code=400, detail="Review remark is too long.")

    conn = get_conn()
    try:
        suffix = " FOR UPDATE" if USE_POSTGRES else ""
        outpass = db_exec(
            conn,
            f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}",
            (ACTIVE_COLLEGE_ID.get(), req.pass_id),
        ).fetchone()
        if not outpass:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if reviewer["role"] == "Warden" and outpass["hostel_block"].casefold() != str(reviewer.get("hostel_block", "")).casefold():
            raise HTTPException(status_code=403, detail="This outpass belongs to a different hostel.")
        if outpass["status"] not in {"Pending", "Pending Warden Approval"}:
            raise HTTPException(status_code=409, detail="This outpass has already been reviewed.")

        departure = parse_aware_datetime(req.departure_at, "departure") if req.departure_at else parse_aware_datetime(outpass["departure_at"], "departure")
        returned = parse_aware_datetime(req.return_at, "return") if req.return_at else parse_aware_datetime(outpass["return_at"], "return")
        if decision == "approve":
            validate_pass_times(outpass["pass_type"], departure, returned, request.state.tenant["timezone"])
        status = "Approved" if decision == "approve" else "Rejected"
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        updated = db_exec(
            conn,
            """
            UPDATE leave_passes
            SET status = ?, departure_at = ?, return_at = ?, warden_id = ?,
                reviewed_at = ?, reviewed_by = ?, review_remark = ?
            WHERE college_id = ? AND pass_id = ? AND status IN ('Pending', 'Pending Warden Approval')
            """,
            (
                status,
                departure.isoformat(timespec="seconds"),
                returned.isoformat(timespec="seconds"),
                reviewer["user_id"],
                now,
                reviewer["user_id"],
                (req.remark or "").strip(),
                ACTIVE_COLLEGE_ID.get(),
                req.pass_id,
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=409, detail="This outpass has already been reviewed.")
        if decision == "approve" and outpass["parent_phone"] and outpass["parent_alert_status"] == "pending_review":
            notification_id = f"NT-{uuid.uuid4().hex[:16].upper()}"
            payload = {
                "to": outpass["parent_phone"],
                "message": (
                    f"Outpass for {outpass['student_id']} was approved. "
                    f"Departure: {departure.isoformat(timespec='minutes')}; "
                    f"return: {returned.isoformat(timespec='minutes')}."
                ),
                "pass_id": outpass["pass_id"],
            }
            db_exec(
                conn,
                """
                INSERT INTO notification_outbox
                    (college_id, notification_id, user_id, channel, payload_json, status, attempts,
                     last_error, created_at, updated_at)
                VALUES (?, ?, ?, 'whatsapp', ?, 'queued', 0, '', ?, ?)
                """,
                (
                    ACTIVE_COLLEGE_ID.get(),
                    notification_id,
                    outpass["student_id"],
                    json.dumps(payload),
                    now,
                    now,
                ),
            )
            db_exec(
                conn,
                "UPDATE leave_passes SET parent_alert_status = 'queued' WHERE college_id = ? AND pass_id = ?",
                (ACTIVE_COLLEGE_ID.get(), req.pass_id),
            )
        elif decision == "reject" and outpass["parent_phone"]:
            db_exec(
                conn,
                "UPDATE leave_passes SET parent_alert_status = 'not_sent' WHERE college_id = ? AND pass_id = ?",
                (ACTIVE_COLLEGE_ID.get(), req.pass_id),
            )
        conn.commit()
        updated = db_exec(conn, "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?", (ACTIVE_COLLEGE_ID.get(), req.pass_id)).fetchone()
        send_push_notification(
            outpass["student_id"],
            f"Outpass {status}",
            f"Your gate outpass ({req.pass_id}) was {status.lower()}.",
            data={"type": "outpass", "pass_id": req.pass_id, "status": status},
            college_id=ACTIVE_COLLEGE_ID.get(),
        )
        return {"success": True, "outpass": sanitized_pass(updated)}
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This outpass was already reviewed.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/outpasses/{pass_id}/qr")
def get_outpass_qr(pass_id: str, request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only the student who owns the pass can access its QR.")
    conn = get_conn()
    try:
        row = db_exec(conn, "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?", (ACTIVE_COLLEGE_ID.get(), pass_id)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if account["role"] == "Student" and row["student_id"].upper() != account["user_id"].upper():
            raise HTTPException(status_code=403, detail="This outpass belongs to another student.")
        if row["leave_type"]:
            raise HTTPException(status_code=410, detail="Digital leave passes use the live visual approval card, not a QR code.")
        if row["status"] != "Approved":
            raise HTTPException(status_code=409, detail="Only approved outpasses have a QR code.")
        now = datetime.now(timezone.utc)
        departure = parse_aware_datetime(row["departure_at"], "departure")
        returned = parse_aware_datetime(row["return_at"], "return")
        if now < departure or now > returned:
            raise HTTPException(status_code=403, detail="The pass QR is available only during its approved validity window.")
        qr_payload = build_signed_outpass_qr_payload(row)
        return {
            "pass_id": row["pass_id"],
            "roll_no": qr_payload["roll_no"],
            "valid_until": qr_payload["valid_until"],
            "qr_payload": qr_payload,
            "code": pass_qr_code(row["pass_id"], row["qr_secret"], now),
            "rotates_in_seconds": 30 - int(now.timestamp()) % 30,
        }
    finally:
        conn.close()


@app.post("/api/hostel/passes/{pass_id}/scan")
def scan_hostel_pass(
    pass_id: str,
    request: Request,
    req: Optional[HostelPassScanReq] = Body(default=None),
):
    actor = _require_roles(request, "Warden", "Gate Security", "Dean")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        suffix = " FOR UPDATE" if USE_POSTGRES else ""
        row = db_exec(
            conn,
            f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}",
            (college_id, pass_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if actor.get("role") == "Warden":
            check_warden_hostel(actor, row["hostel_block"])
        if str(row["status"] or "") in {"Closed", "Completed"} or (
            str(row["exit_scanned_at"] or "") and str(row["return_scanned_at"] or "")
        ):
            raise HTTPException(status_code=409, detail="This outpass is already closed after exit and return scans.")
        if str(row["status"] or "") != "Approved":
            raise HTTPException(status_code=409, detail="Only approved outpasses can be scanned at the gate.")

        now = datetime.now(timezone.utc)
        departure = parse_aware_datetime(row["departure_at"], "departure")
        returned = parse_aware_datetime(row["return_at"], "return")
        if now > returned:
            raise HTTPException(status_code=403, detail="This outpass has expired.")
        if now < departure:
            raise HTTPException(status_code=403, detail="This scan is before the approved departure time.")

        if req is not None and (req.qr_payload is not None or (req.code or "").strip()):
            presented = req.qr_payload if req.qr_payload is not None else req.code
            if not verify_signed_outpass_qr_payload(row, presented, now):
                raise HTTPException(status_code=403, detail="Outpass QR signature is invalid, tampered, or expired.")

        now_iso = now.isoformat(timespec="seconds")
        existing_exit = str(row["exit_scanned_at"] or "").strip()
        existing_return = str(row["return_scanned_at"] or "").strip()
        if not existing_exit:
            updated = db_exec(
                conn,
                """
                UPDATE leave_passes
                SET exit_scanned_at = ?
                WHERE college_id = ? AND pass_id = ? AND status = 'Approved'
                  AND COALESCE(exit_scanned_at, '') = ''
                """,
                (now_iso, college_id, pass_id),
            )
            if updated.rowcount == 0:
                raise HTTPException(status_code=409, detail="This pass has already been scanned out.")
            db_exec(
                conn,
                """
                INSERT INTO pass_scans (college_id, scan_id, pass_id, student_id, direction, scanned_by, scanned_at)
                VALUES (?, ?, ?, ?, 'OUT', ?, ?)
                ON CONFLICT (college_id, pass_id, direction) DO NOTHING
                """,
                (
                    college_id,
                    f"GS-{uuid.uuid4().hex[:16].upper()}",
                    pass_id,
                    row["student_id"],
                    actor["user_id"],
                    now_iso,
                ),
            )
            conn.commit()
            return {
                "success": True,
                "scan_stage": "EXIT",
                "direction": "OUT",
                "pass_id": pass_id,
                "student_id": row["student_id"],
                "exit_scanned_at": now_iso,
                "return_scanned_at": "",
                "status": "Approved",
            }

        if not existing_return:
            updated = db_exec(
                conn,
                """
                UPDATE leave_passes
                SET return_scanned_at = ?, actual_return_at = ?, return_status = 'Returned', status = 'Closed'
                WHERE college_id = ? AND pass_id = ? AND status = 'Approved'
                  AND COALESCE(exit_scanned_at, '') != '' AND COALESCE(return_scanned_at, '') = ''
                """,
                (now_iso, now_iso, college_id, pass_id),
            )
            if updated.rowcount == 0:
                raise HTTPException(status_code=409, detail="This outpass is already closed.")
            db_exec(
                conn,
                """
                INSERT INTO pass_scans (college_id, scan_id, pass_id, student_id, direction, scanned_by, scanned_at)
                VALUES (?, ?, ?, ?, 'RETURN', ?, ?)
                ON CONFLICT (college_id, pass_id, direction) DO NOTHING
                """,
                (
                    college_id,
                    f"GS-{uuid.uuid4().hex[:16].upper()}",
                    pass_id,
                    row["student_id"],
                    actor["user_id"],
                    now_iso,
                ),
            )
            conn.commit()
            return {
                "success": True,
                "scan_stage": "RETURN",
                "direction": "RETURN",
                "pass_id": pass_id,
                "student_id": row["student_id"],
                "exit_scanned_at": existing_exit,
                "return_scanned_at": now_iso,
                "status": "Closed",
            }

        raise HTTPException(status_code=409, detail="This outpass is already closed after exit and return scans.")
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This gate scan was already recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/outpasses/scan")
def scan_outpass(req: GateScanReq, request: Request):
    guard = request.state.user
    if guard.get("role") != "Gate Security":
        raise HTTPException(status_code=403, detail="Gate Security access is required.")
    direction = req.direction.strip().upper()
    if direction not in {"OUT", "RETURN"}:
        raise HTTPException(status_code=400, detail="Scan direction must be OUT or RETURN.")
    try:
        pass_id, _, _ = req.code.split(".", 2)
    except ValueError as error:
        raise HTTPException(status_code=400, detail="This is not a valid outpass QR code.") from error
    conn = get_conn()
    try:
        suffix = " FOR UPDATE" if USE_POSTGRES else ""
        row = db_exec(conn, f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}", (ACTIVE_COLLEGE_ID.get(), pass_id)).fetchone()
        if not row or row["leave_type"] or row["status"] != "Approved" or not verify_pass_qr_code(row, req.code):
            raise HTTPException(status_code=403, detail="Outpass QR is invalid, expired, or not approved.")
        now = datetime.now(timezone.utc)
        if now < parse_aware_datetime(row["departure_at"], "departure") or now > parse_aware_datetime(row["return_at"], "return"):
            raise HTTPException(status_code=403, detail="This scan is outside the approved time window.")
        scans = db_exec(conn, "SELECT direction FROM pass_scans WHERE college_id = ? AND pass_id = ?", (ACTIVE_COLLEGE_ID.get(), pass_id)).fetchall()
        scanned_directions = {scan["direction"] for scan in scans}
        if direction == "OUT" and scanned_directions:
            raise HTTPException(status_code=409, detail="This pass has already been scanned out.")
        if direction == "RETURN" and "OUT" not in scanned_directions:
            raise HTTPException(status_code=409, detail="The student must be scanned out before returning.")
        if direction == "RETURN" and "RETURN" in scanned_directions:
            raise HTTPException(status_code=409, detail="This pass has already been scanned back in.")
        db_exec(
            conn,
            """
            INSERT INTO pass_scans (college_id, scan_id, pass_id, student_id, direction, scanned_by, scanned_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                f"GS-{uuid.uuid4().hex[:16].upper()}",
                pass_id,
                row["student_id"],
                direction,
                guard["user_id"],
                now.isoformat(timespec="seconds"),
            ),
        )
        conn.commit()
        return {"success": True, "direction": direction, "student_id": row["student_id"], "scanned_at": now.isoformat(timespec="seconds")}
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This gate scan was already recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def create_webauthn_challenge(conn, user_id: str, purpose: str, challenge: bytes):
    now = datetime.now(timezone.utc)
    db_exec(
        conn,
        "DELETE FROM webauthn_challenges WHERE college_id = ? AND UPPER(user_id) = ? AND expires_at <= ?",
        (ACTIVE_COLLEGE_ID.get(), user_id.upper(), now.isoformat(timespec="seconds")),
    )
    challenge_id = f"WC-{uuid.uuid4().hex[:16].upper()}"
    db_exec(
        conn,
        """
        INSERT INTO webauthn_challenges
            (college_id, challenge_id, user_id, challenge, purpose, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            ACTIVE_COLLEGE_ID.get(),
            challenge_id,
            user_id,
            bytes_to_base64url(challenge),
            purpose,
            (now + timedelta(minutes=5)).isoformat(timespec="seconds"),
        ),
    )
    return challenge_id


def student_biometric_record(conn, user_id: str, for_update: bool = False):
    suffix = " FOR UPDATE" if USE_POSTGRES and for_update else ""
    return db_exec(
        conn,
        f"""
        SELECT user_id, full_name, role, hostel_block, wing, room, phone,
               biometric_status, biometric_cred_id, device_hardware_id,
               device_token_hash, face_reference_encrypted, face_embedding_encrypted,
               face_embedding_model, device_public_key, face_enrolled_at,
               enroll_window_until
        FROM users
        WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'{suffix}
        """,
        (ACTIVE_COLLEGE_ID.get(), user_id.strip().upper()),
    ).fetchone()


def require_enrollment_window(student):
    if (
        student["biometric_status"] != "Enrollment Unlocked"
        or int(student["enroll_window_until"] or 0) < int(time.time())
    ):
        raise HTTPException(
            status_code=403,
            detail="Ask your Warden to unlock the 2-minute enrollment window first.",
        )


@app.get("/api/attendance/biometric-status")
def get_student_biometric_status(request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their biometric enrollment status.")
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"])
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        return {
            "biometric_status": student["biometric_status"],
            "biometric_cred_id": student["biometric_cred_id"],
            "enroll_window_until": int(student["enroll_window_until"] or 0),
            "face_enrolled": bool(
                student["face_reference_encrypted"]
                and student["face_embedding_encrypted"]
                and student["face_embedding_model"] == FACE_EMBEDDING_MODEL_VERSION
            ),
            "embedding_enrolled": bool(
                student["face_embedding_encrypted"]
                and student["face_embedding_model"] == FACE_EMBEDDING_MODEL_VERSION
            ),
        }
    finally:
        conn.close()


def _decode_face_image(
    image_base64: str,
    minimum_size: int = 160,
    maximum_size: int = 4096,
    require_square: bool = False,
):
    encoded_image = image_base64.strip()
    if encoded_image.startswith("data:"):
        header, separator, encoded_image = encoded_image.partition(",")
        if not separator or not header.startswith(("data:image/jpeg", "data:image/png", "data:image/webp")):
            raise HTTPException(status_code=400, detail="Provide a supported JPEG, PNG, or WebP face image.")
    try:
        image_bytes = base64.b64decode(encoded_image, validate=True)
    except (ValueError, base64.binascii.Error) as error:
        raise HTTPException(status_code=400, detail="The face image is not valid base64.") from error
    if not image_bytes or len(image_bytes) > 4 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Face images must be smaller than 4 MB.")
    try:
        import cv2
        import numpy as np
    except ImportError as error:
        raise HTTPException(status_code=503, detail="Server-side face verification dependencies are unavailable.") from error
    image_stream = BytesIO(image_bytes)
    try:
        image = cv2.imdecode(np.frombuffer(image_stream.getbuffer(), dtype=np.uint8), cv2.IMREAD_COLOR)
    except cv2.error as error:
        raise HTTPException(status_code=400, detail="The uploaded face image could not be decoded.") from error
    finally:
        image_stream.close()
    if image is None:
        raise HTTPException(status_code=400, detail="The uploaded face image could not be decoded.")
    height, width = image.shape[:2]
    if (
        width < minimum_size
        or height < minimum_size
        or width > maximum_size
        or height > maximum_size
        or (require_square and width != height)
    ):
        dimensions = (
            f"{minimum_size}"
            if minimum_size == maximum_size
            else f"{minimum_size} and {maximum_size}"
        )
        shape = "square and " if require_square else ""
        raise HTTPException(
            status_code=400,
            detail=f"Face images must be {shape}between {dimensions} pixels per side.",
        )
    return image


def _face_reference_cipher():
    key = FACE_ENCRYPTION_KEY
    if not key:
        key_material = hashlib.sha256(
            b"hms-face-reference-v1:" + AUTH_SECRET.encode("utf-8")
        ).digest()
        key = base64.urlsafe_b64encode(key_material).decode("ascii")
    try:
        return Fernet(key.encode("ascii"))
    except (ValueError, UnicodeEncodeError) as error:
        raise HTTPException(status_code=503, detail="Face reference encryption is not configured correctly.") from error


def _encrypt_face_reference(image_base64: str) -> str:
    image = _decode_face_image(image_base64)
    try:
        import cv2
        import numpy as np
        try:
            success, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 90])
        except cv2.error as error:
            raise HTTPException(status_code=400, detail="The face reference could not be normalized.") from error
        if not success:
            raise HTTPException(status_code=400, detail="The face reference could not be normalized.")
        encrypted = _face_reference_cipher().encrypt(np.asarray(encoded).tobytes())
        return encrypted.decode("ascii")
    finally:
        del image


def _embedding_cipher():
    return _face_reference_cipher()


@lru_cache(maxsize=1)
def _beacon_signing_cipher():
    key_material = hashlib.sha256(
        b"vidyut-attendance-beacon-signing-v1:" + AUTH_SECRET.encode("utf-8")
    ).digest()
    return Fernet(base64.urlsafe_b64encode(key_material))


def _resolve_face_embedding_model_path() -> Path:
    env_path = str(os.getenv("FACE_EMBEDDING_MODEL_PATH") or "").strip()
    if env_path:
        env_candidate = Path(env_path).expanduser()
        if env_candidate.is_file():
            return env_candidate
        logger.warning(
            "Configured FACE_EMBEDDING_MODEL_PATH does not exist (%s); falling back to bundled model paths.",
            env_path,
        )
    base_dir = Path(__file__).resolve().parent
    candidates = [
        base_dir / "models" / "mobilefacenet.onnx",
        base_dir / "frontend" / "public" / "models" / "mobilefacenet.onnx",
        Path("/home/site/wwwroot/models/mobilefacenet.onnx"),
        Path("/home/site/wwwroot/frontend/public/models/mobilefacenet.onnx"),
        Path.cwd() / "models" / "mobilefacenet.onnx",
        base_dir.parent / "frontend" / "public" / "models" / "mobilefacenet.onnx",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    logger.error(
        "The shared MobileFaceNet model is unavailable; none of the candidate paths exist: %s",
        [str(path) for path in candidates],
    )
    return candidates[0]


@lru_cache(maxsize=1)
def _face_embedding_session():
    try:
        import onnxruntime as ort
    except ImportError as error:
        logger.exception("Could not import onnxruntime for the shared MobileFaceNet model.")
        detail = (
            "The shared face embedding runtime is unavailable."
            if IS_PRODUCTION
            else f"The shared face embedding runtime is unavailable ({type(error).__name__}: {error})."
        )
        raise HTTPException(status_code=503, detail=detail) from error
    model_path = _resolve_face_embedding_model_path()
    if not model_path.is_file():
        logger.error("The shared MobileFaceNet model file is missing at %s", model_path)
        detail = (
            "The shared MobileFaceNet model is unavailable."
            if IS_PRODUCTION
            else f"The shared MobileFaceNet model is unavailable (FileNotFoundError: missing {model_path}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)
    try:
        session = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    except Exception as error:
        logger.exception("Could not load the shared MobileFaceNet model at %s", model_path)
        detail = (
            "The shared MobileFaceNet model is unavailable."
            if IS_PRODUCTION
            else f"The shared MobileFaceNet model is unavailable ({type(error).__name__}: {error}) [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail) from error
    inputs = session.get_inputs()
    outputs = session.get_outputs()
    if (
        len(inputs) != 2
        or any(tuple(input_meta.shape) != (1, 3, 112, 112) for input_meta in inputs)
        or len(outputs) != 1
        or tuple(outputs[0].shape) != (2, 128)
    ):
        logger.error(
            "Unsupported MobileFaceNet model format at %s (inputs=%s, outputs=%s)",
            model_path,
            [(meta.name, meta.shape) for meta in inputs],
            [(meta.name, meta.shape) for meta in outputs],
        )
        detail = (
            "The shared MobileFaceNet model has an unsupported format."
            if IS_PRODUCTION
            else f"The shared MobileFaceNet model has an unsupported format [path={model_path}]."
        )
        raise HTTPException(status_code=503, detail=detail)
    return session


def _compute_enrollment_embedding(aligned_image_base64: str) -> str:
    image = vector = None
    try:
        image = _decode_face_image(
            aligned_image_base64,
            minimum_size=112,
            maximum_size=112,
            require_square=True,
        )
        import cv2
        import numpy as np
        rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        tensor = np.transpose(rgb, (2, 0, 1))[None, ...]
        session = _face_embedding_session()
        feeds = {input_meta.name: tensor for input_meta in session.get_inputs()}
        outputs = session.run([session.get_outputs()[0].name], feeds)
        embeddings = np.asarray(outputs[0], dtype=np.float32)
        if embeddings.shape != (2, 128) or not np.isfinite(embeddings).all():
            raise HTTPException(status_code=503, detail="The enrollment model did not produce valid 128D vectors.")
        vector = embeddings[0].copy()
        norm = float(np.linalg.norm(vector))
        if not math.isfinite(norm) or norm <= 0:
            raise HTTPException(status_code=400, detail="A usable aligned face crop is required for enrollment.")
        vector /= norm
        return _embedding_cipher().encrypt(vector.tobytes()).decode("ascii")
    finally:
        image = None
        vector = None


def _verify_embedding(embedding, encrypted_reference: str) -> bool:
    reference_bytes = b""
    candidate = reference = None
    try:
        import numpy as np
        candidate = np.asarray(embedding, dtype=np.float32)
        if candidate.shape != (128,) or not np.isfinite(candidate).all():
            raise HTTPException(status_code=400, detail="Embedding must contain exactly 128 finite numbers.")
        candidate_norm = float(np.linalg.norm(candidate))
        if not 0.95 <= candidate_norm <= 1.05:
            raise HTTPException(status_code=400, detail="Embedding L2 norm is invalid.")
        reference_bytes = _embedding_cipher().decrypt(encrypted_reference.encode("ascii"))
        reference = np.frombuffer(reference_bytes, dtype=np.float32)
        if reference.shape != (128,) or not np.isfinite(reference).all():
            raise HTTPException(status_code=503, detail="The enrolled face vector is unavailable.")
        reference_norm = float(np.linalg.norm(reference))
        if reference_norm == 0:
            raise HTTPException(status_code=503, detail="The enrolled face vector is invalid.")
        distance = 1.0 - float(np.dot(candidate, reference) / (candidate_norm * reference_norm))
        return math.isfinite(distance) and distance <= 0.30
    except InvalidToken as error:
        raise HTTPException(status_code=503, detail="The enrolled face vector is unavailable.") from error
    finally:
        candidate = None
        reference = None
        reference_bytes = b""


def _verify_face_image(live_image_base64: str, encrypted_reference: str) -> bool:
    live_image = reference_image = None
    reference_bytes = b""
    try:
        live_image = _decode_face_image(live_image_base64)
        reference_bytes = _face_reference_cipher().decrypt(encrypted_reference.encode("ascii"))
        import cv2
        import numpy as np
        reference_image = cv2.imdecode(np.frombuffer(reference_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
        if reference_image is None:
            raise HTTPException(status_code=503, detail="The enrolled face reference could not be read.")
        from deepface import DeepFace
        result = DeepFace.verify(
            img1_path=live_image,
            img2_path=reference_image,
            model_name="Facenet",
            distance_metric="cosine",
            enforce_detection=True,
        )
        return bool(result.get("verified"))
    except InvalidToken as error:
        logger.exception("Could not decrypt a stored face reference.")
        raise HTTPException(status_code=503, detail="The enrolled face reference is unavailable.") from error
    except ImportError as error:
        raise HTTPException(status_code=503, detail="Server-side face verification dependencies are unavailable.") from error
    except ValueError:
        return False
    except HTTPException:
        raise
    except Exception as error:
        logger.exception("Server-side face verification failed.")
        raise HTTPException(status_code=503, detail="Server-side face verification is temporarily unavailable.") from error
    finally:
        live_image = None
        reference_image = None
        reference_bytes = b""


@app.post("/api/warden/unlock-biometric")
@app.post("/api/onboarding/unlock-biometric")
def unlock_student_biometric(req: BiometricUnlockReq, request: Request):
    onboarding_staff = request.state.user
    if onboarding_staff.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Only Student Onboarding Staff can unlock device enrollment.")
    student_id = req.student_id.strip().upper()
    if not student_id or len(student_id) > 64:
        raise HTTPException(status_code=400, detail="Enter a valid student account ID.")
    conn = get_conn()
    try:
        student = student_biometric_record(conn, student_id, for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        until = int(time.time()) + 120
        db_exec(
            conn,
            "DELETE FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), student_id),
        )
        if student["biometric_cred_id"]:
            db_exec(
                conn,
                "DELETE FROM webauthn_credentials "
                "WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?",
                (ACTIVE_COLLEGE_ID.get(), student["biometric_cred_id"], student_id),
            )
        db_exec(
            conn,
            """
            INSERT INTO attendance_v2_enrollment_windows
                (college_id, student_id, approved_by, expires_at, campaign_id)
            VALUES (?, ?, ?, ?, '')
            ON CONFLICT (college_id, student_id) DO UPDATE SET
                approved_by = excluded.approved_by, expires_at = excluded.expires_at,
                campaign_id = ''
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                student["user_id"],
                onboarding_staff["user_id"],
                datetime.fromtimestamp(until, timezone.utc).isoformat(),
            ),
        )
        db_exec(
            conn,
            """
            UPDATE users
            SET biometric_status = 'Enrollment Unlocked', biometric_cred_id = '',
                device_hardware_id = '', device_token_hash = '',
                face_reference_encrypted = '', face_embedding_encrypted = '',
                face_embedding_model = '',
                device_public_key = '', face_enrolled_at = '', enroll_window_until = ?
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (until, ACTIVE_COLLEGE_ID.get(), student_id),
        )
        conn.commit()
        invalidate_user_cache(student_id)
        return {
            "success": True,
            "student_id": student_id,
            "biometric_status": "Enrollment Unlocked",
            "enroll_window_until": until,
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/biometric/register")
def register_device_binding(req: DeviceBindingRegisterReq, request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register a device binding.")
    if req.consent_confirmed is not True:
        raise HTTPException(status_code=400, detail="Confirm face verification consent before enrolling.")
    token = req.device_binding_token.strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise HTTPException(status_code=400, detail="The device binding token must be a 256-bit hexadecimal token.")
    token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
    try:
        public_key = serialization.load_der_public_key(base64.b64decode(req.device_public_key))
    except (ValueError, TypeError, base64.binascii.Error) as error:
        raise HTTPException(status_code=400, detail="The device public key is invalid.") from error
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or public_key.curve.name != "secp256r1":
        raise HTTPException(status_code=400, detail="Only a P-256 device public key is supported.")
    encrypted_reference = _encrypt_face_reference(req.reference_image_base64)
    encrypted_embedding = _compute_enrollment_embedding(req.embedding_image_base64)
    req.reference_image_base64 = ""
    req.embedding_image_base64 = ""
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        db_exec(
            conn,
            """
            UPDATE users
            SET biometric_status = 'Locked', device_token_hash = ?,
                biometric_cred_id = '', device_hardware_id = '',
                face_reference_encrypted = ?, face_embedding_encrypted = ?,
                face_embedding_model = ?, device_public_key = ?,
                face_enrolled_at = ?, enroll_window_until = 0
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
              AND biometric_status = 'Enrollment Unlocked' AND enroll_window_until >= ?
            """,
            (
                token_hash,
                encrypted_reference,
                encrypted_embedding,
                FACE_EMBEDDING_MODEL_VERSION,
                req.device_public_key,
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
                ACTIVE_COLLEGE_ID.get(),
                account["user_id"].upper(),
                int(time.time()),
            ),
        )
        conn.commit()
        invalidate_user_cache(account["user_id"])
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{ACTIVE_COLLEGE_ID.get()}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                logger.warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
        return {
            "success": True,
            "biometric_status": "Locked",
            "enroll_window_until": 0,
            "device_binding_ready": True,
            "face_enrolled": True,
            "embedding_enrolled": True,
        }
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This device binding is already registered to another student.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.delete("/api/biometric/revoke-and-delete")
def revoke_and_delete_biometric(request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can withdraw their biometric consent.")
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        deleted_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        db_exec(
            conn,
            """
            UPDATE users
            SET biometric_status = 'Not Enrolled',
                biometric_cred_id = '', device_hardware_id = '',
                device_token_hash = '', face_reference_encrypted = '',
                face_embedding_encrypted = '', face_embedding_model = '',
                device_public_key = '',
                face_enrolled_at = '', enroll_window_until = 0,
                consent_withdrawn_at = ?
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (deleted_at, ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
        )
        conn.commit()
        invalidate_user_cache(account["user_id"])
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{ACTIVE_COLLEGE_ID.get()}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                logger.warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
        return {"success": True, "biometric_status": "Not Enrolled", "consent_withdrawn_at": deleted_at}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/attendance/enroll-biometric/options")
def biometric_enrollment_options(request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can enroll a device passkey.")
    origin, rp_id = expected_webauthn_origin(request)
    del origin
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        options = generate_registration_options(
            rp_id=rp_id,
            rp_name=request.state.tenant["college_name"],
            user_name=account.get("email") or account["user_id"],
            user_id=hashlib.sha256(
                f"{request.state.college_id}:{account['user_id'].upper()}".encode()
            ).digest(),
            user_display_name=account.get("full_name") or account["user_id"],
            authenticator_selection=AuthenticatorSelectionCriteria(
                authenticator_attachment=AuthenticatorAttachment.PLATFORM,
                resident_key=ResidentKeyRequirement.PREFERRED,
                user_verification=UserVerificationRequirement.REQUIRED,
            ),
        )
        challenge_id = create_webauthn_challenge(
            conn, account["user_id"], "biometric_enrollment", options.challenge
        )
        conn.commit()
        return {
            "challenge_id": challenge_id,
            "options": json.loads(options_to_json(options)),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/attendance/enroll-biometric")
def enroll_student_biometric(req: BiometricEnrollReq, request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can enroll a device passkey.")
    origin, rp_id = expected_webauthn_origin(request, for_credential_verification=True)
    hardware_id = req.device_hardware_id.strip()
    if not re.fullmatch(r"[A-Za-z0-9._:-]{16,128}", hardware_id):
        raise HTTPException(status_code=400, detail="This browser has an invalid device binding. Refresh and try again.")
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        challenge = db_exec(
            conn,
            """
            SELECT * FROM webauthn_challenges
            WHERE college_id = ? AND challenge_id = ? AND UPPER(user_id) = ?
              AND purpose = 'biometric_enrollment' AND expires_at > ?
            """,
            (ACTIVE_COLLEGE_ID.get(), req.challenge_id, account["user_id"].upper(), now),
        ).fetchone()
        if not challenge:
            raise HTTPException(status_code=400, detail="Passkey enrollment challenge is missing or expired. Ask your Warden to unlock enrollment again.")
        try:
            verified = verify_registration_response(
                credential=req.credential,
                expected_challenge=base64url_to_bytes(challenge["challenge"]),
                expected_rp_id=rp_id,
                expected_origin=origin,
                require_user_verification=True,
            )
        except (WebAuthnException, ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail="Device passkey enrollment could not be verified.") from error
        if not verified.user_verified:
            raise HTTPException(status_code=403, detail="Your device did not verify your identity.")
        credential_id = bytes_to_base64url(verified.credential_id)
        if req.biometric_cred_id and req.biometric_cred_id != credential_id:
            raise HTTPException(status_code=400, detail="The submitted credential does not match the verified device passkey.")
        existing = db_exec(
            conn,
            "SELECT user_id FROM webauthn_credentials WHERE college_id = ? AND credential_id = ?",
            (ACTIVE_COLLEGE_ID.get(), credential_id),
        ).fetchone()
        if existing and existing["user_id"].upper() != account["user_id"].upper():
            raise HTTPException(status_code=409, detail="This device passkey is already assigned to another account.")
        transports = req.credential.get("response", {}).get("transports", [])
        transports = [item for item in transports if item in {"ble", "internal", "nfc", "usb", "hybrid"}]
        db_exec(
            conn,
            """
            INSERT INTO webauthn_credentials
                (college_id, credential_id, user_id, public_key, sign_count, transports, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (college_id, credential_id) DO UPDATE SET
                public_key = excluded.public_key,
                sign_count = excluded.sign_count,
                transports = excluded.transports
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                credential_id,
                account["user_id"],
                bytes_to_base64url(verified.credential_public_key),
                verified.sign_count,
                json.dumps(transports),
                now,
            ),
        )
        updated = db_exec(
            conn,
            """
            UPDATE users
            SET biometric_status = 'Locked', biometric_cred_id = ?,
                device_hardware_id = ?, enroll_window_until = 0
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
              AND biometric_status = 'Enrollment Unlocked' AND enroll_window_until >= ?
            """,
            (credential_id, hardware_id, ACTIVE_COLLEGE_ID.get(), account["user_id"].upper(), int(time.time())),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=403, detail="Enrollment window expired. Ask your Warden to unlock it again.")
        db_exec(
            conn,
            "DELETE FROM webauthn_challenges WHERE college_id = ? AND challenge_id = ?",
            (ACTIVE_COLLEGE_ID.get(), req.challenge_id),
        )
        conn.commit()
        invalidate_user_cache(account["user_id"])
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{ACTIVE_COLLEGE_ID.get()}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                logger.warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
        return {
            "success": True,
            "biometric_status": "Locked",
            "biometric_cred_id": credential_id,
            "enroll_window_until": 0,
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def check_warden_hostel(account, hostel_block: str):
    assigned_hostel = str(account.get("hostel_block") or "")
    if account["role"] == "Warden" and assigned_hostel.casefold() != hostel_block.casefold():
        raise HTTPException(status_code=403, detail="You can manage attendance only for your assigned hostel.")


def attendance_window_date(hostel, timezone_name: str, now: Optional[datetime] = None) -> str:
    zone = ZoneInfo(timezone_name)
    local_now = (now or datetime.now(timezone.utc)).astimezone(zone)
    start_time = parse_clock_time(hostel["attendance_start_time"], "attendance start time")
    end_time = parse_clock_time(hostel["attendance_end_time"], "attendance end time")
    if start_time == end_time:
        raise HTTPException(status_code=409, detail="The attendance time window is not configured correctly.")
    current_time = local_now.time().replace(tzinfo=None)
    overnight = end_time <= start_time
    if overnight:
        within_window = current_time >= start_time or current_time < end_time
        window_date = local_now.date() if current_time >= start_time else local_now.date() - timedelta(days=1)
    else:
        within_window = start_time <= current_time < end_time
        window_date = local_now.date()
    if not within_window:
        raise HTTPException(
            status_code=403,
            detail=f"Attendance can only be marked between {start_time.strftime('%H:%M')} and {end_time.strftime('%H:%M')} college-local time.",
        )
    return window_date.isoformat()


def verify_attendance_beacon(student, req, hostel, _request=None):
    del _request
    if not -127 <= req.rssi <= 0:
        raise HTTPException(status_code=400, detail="Beacon RSSI must be between -127 and 0 dBm.")
    if str(student["hostel_block"] or "").casefold() == "day scholar":
        raise HTTPException(status_code=403, detail="Beacon attendance is available only to hostel residents.")
    if str(student["wing"] or "") == "":
        raise HTTPException(status_code=409, detail="Your Warden must assign your hostel wing before attendance.")
    if student["biometric_status"] != "Locked":
        raise HTTPException(status_code=403, detail="Ask your Warden to unlock and complete device enrollment first.")
    if (
        not student["biometric_cred_id"]
        or req.biometric_cred_id != student["biometric_cred_id"]
        or not student["device_hardware_id"]
        or req.device_hardware_id != student["device_hardware_id"]
    ):
        raise HTTPException(
            status_code=403,
            detail="Hardware or Fingerprint mismatch! Device is locked to your registered fingerprint",
        )
    wing_beacons = json.loads(hostel["wing_beacons_json"] or "{}")
    expected_beacon = wing_beacons.get(student["wing"])
    if not expected_beacon:
        raise HTTPException(status_code=409, detail=f"Your Warden has not configured the {student['wing']} beacon yet.")
    if req.wing_beacon_id != expected_beacon:
        raise HTTPException(status_code=403, detail="The detected beacon does not match your assigned hostel wing.")
    if req.simulated and not bool(hostel.get("attendance_test_mode")):
        raise HTTPException(status_code=403, detail="Simulated BLE attendance is disabled by your Warden.")


def verify_device_binding(student, device_binding_token: str):
    token = (device_binding_token or "").strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise HTTPException(status_code=403, detail="This device has no valid enrolled binding. Ask your Warden to unlock enrollment.")
    token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
    if (
        student["biometric_status"] != "Locked"
        or not student["device_token_hash"]
        or not hmac.compare_digest(token_hash, student["device_token_hash"])
    ):
        raise HTTPException(status_code=403, detail="Device binding does not match the Warden-enrolled device.")


def verify_device_beacon(student, req, hostel):
    if len(req.rssi_samples) < 3 or any(not -127 <= sample <= 0 for sample in req.rssi_samples):
        raise HTTPException(status_code=400, detail="At least three valid beacon RSSI samples are required.")
    if any(sample > -40 or sample < -90 for sample in req.rssi_samples):
        raise HTTPException(status_code=403, detail="Beacon RSSI samples are outside the trusted proximity range.")
    if len(set(req.rssi_samples)) == 1:
        raise HTTPException(status_code=403, detail="Beacon samples are too static to verify a live advertisement.")
    if not -127 <= req.rssi <= 0:
        raise HTTPException(status_code=400, detail="Beacon RSSI must be between -127 and 0 dBm.")
    if req.rssi <= -80:
        raise HTTPException(status_code=403, detail="The beacon signal is too weak for attendance verification.")
    if str(student["hostel_block"] or "").casefold() == "day scholar":
        raise HTTPException(status_code=403, detail="Beacon attendance is available only to hostel residents.")
    if not student["wing"]:
        raise HTTPException(status_code=409, detail="Your Warden must assign your hostel wing before attendance.")
    verify_device_binding(student, req.device_binding_token)
    expected_beacon = json.loads(hostel["wing_beacons_json"] or "{}").get(student["wing"])
    if not expected_beacon:
        raise HTTPException(status_code=409, detail=f"Your Warden has not configured the {student['wing']} beacon yet.")
    if req.wing_beacon_id != expected_beacon:
        raise HTTPException(status_code=403, detail="The detected beacon does not match your assigned hostel wing.")
    if not is_valid_vidyut_beacon_id(req.wing_beacon_id):
        raise HTTPException(status_code=403, detail="The beacon identity is not a valid Vidyut beacon.")
    wing_id = req.wing_beacon_id.split("-", 2)[1]
    secret = BEACON_HMAC_SECRETS.get(wing_id)
    if not isinstance(secret, str) or not secret:
        raise HTTPException(status_code=403, detail="The beacon is not registered for this wing.")
    valid_name = any(hmac.compare_digest(
        req.wing_beacon_id.rsplit("-", 1)[-1].lower(),
        hmac.new(secret.encode("utf-8"), f"{wing_id}:{slot}".encode("utf-8"), hashlib.sha256).hexdigest()[:8].lower(),
    ) for slot in (int(time.time() // 600) - 1, int(time.time() // 600), int(time.time() // 600) + 1))
    payload = req.raw_rotating_payload_hex.strip().lower()
    if payload and (len(payload) not in (8, 16) or not re.fullmatch(r"[0-9a-f]+", payload)):
        raise HTTPException(status_code=400, detail="The rotating beacon payload must be 4 or 8 bytes of hexadecimal data.")
    valid_payload = not payload or any(hmac.compare_digest(
        payload,
        hmac.new(secret.encode("utf-8"), str(slot).encode("ascii"), hashlib.sha256).hexdigest()[:len(payload)],
    ) for slot in (int(time.time() // 60) - 1, int(time.time() // 60), int(time.time() // 60) + 1))
    if not valid_name or not valid_payload:
        raise HTTPException(status_code=403, detail="The beacon signature is invalid or expired.")
    if req.simulated:
        if IS_PRODUCTION:
            raise HTTPException(status_code=403, detail="Simulated attendance is disabled in production.")
        conn = get_conn()
        try:
            override = db_fetchone(
                conn,
                """
                SELECT 1 FROM warden_test_overrides
                WHERE college_id = ? AND UPPER(student_id) = ? AND LOWER(wing) = LOWER(?)
                  AND expires_at > ?
                """,
                (ACTIVE_COLLEGE_ID.get(), student["user_id"].upper(), student["wing"],
                 datetime.now(timezone.utc).isoformat()),
            )
        finally:
            conn.close()
        if not override:
            raise HTTPException(status_code=403, detail="Test mode requires an active Warden override for this student.")


def verify_device_signature(student, req):
    if not student["device_public_key"]:
        raise HTTPException(status_code=401, detail="This device has no registered hardware signing key.")
    if abs(int(time.time()) - req.signed_timestamp) > 30:
        raise HTTPException(status_code=401, detail="The device attendance signature has expired.")
    canonical = json.dumps({
        "student_id": student["user_id"].upper(),
        "timestamp": req.signed_timestamp,
        "challenge_nonce": req.challenge_nonce,
        "beacon_payload": req.raw_rotating_payload_hex.lower(),
        "embedding": req.embedding,
    }, sort_keys=True, separators=(",", ":"))
    try:
        public_key = serialization.load_der_public_key(base64.b64decode(student["device_public_key"]))
        signature = base64.b64decode(req.signature, validate=True)
        public_key.verify(signature, canonical.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
    except (ValueError, TypeError, base64.binascii.Error, InvalidSignature) as error:
        raise HTTPException(status_code=401, detail="The device attendance signature is invalid.") from error


def attendance_beacon_challenge_purpose(student, req, attendance_date: str) -> str:
    challenge_context = {
        "college_id": ACTIVE_COLLEGE_ID.get(),
        "student_id": student["user_id"].upper(),
        "date": attendance_date,
        "biometric_cred_id": req.biometric_cred_id,
        "device_hardware_id": req.device_hardware_id,
        "wing_beacon_id": req.wing_beacon_id,
        "rssi": req.rssi,
        "simulated": req.simulated,
    }
    digest = hashlib.sha256(
        json.dumps(challenge_context, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return f"beacon-attendance:{attendance_date}:{digest}"


@app.post("/api/attendance/mark/options")
def attendance_beacon_mark_options(req: AttendanceBeaconOptionsReq, request: Request):
    del req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@app.get("/api/attendance/challenge")
def attendance_challenge(request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can request an attendance challenge.")
    nonce = secrets.token_urlsafe(32)
    colors = [random.choice(["#00FFFF", "#FFBF00", "#FF00FF", "#00FF66"]), random.choice(["#FFBF00", "#00FFFF", "#3366FF", "#FF3366"])]
    while colors[1] == colors[0]:
        colors[1] = random.choice(["#00FFFF", "#FFBF00", "#FF00FF", "#00FF66", "#3366FF", "#FF3366"])
    gesture = random.choice(["TILT_LEFT", "TILT_RIGHT", "NOD"])
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=30)
    conn = get_conn()
    try:
        db_exec(conn, "DELETE FROM attendance_challenges WHERE college_id = ? AND (expires_at <= ? OR consumed_at <> '')",
                (ACTIVE_COLLEGE_ID.get(), datetime.now(timezone.utc).isoformat()))
        db_exec(conn, """
            INSERT INTO attendance_challenges
                (college_id, nonce, student_id, colors_json, gesture, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (ACTIVE_COLLEGE_ID.get(), nonce, account["user_id"].upper(), json.dumps(colors),
              gesture, expires_at.isoformat(timespec="seconds")))
        conn.commit()
        return {"challenge_nonce": nonce, "colors": colors, "gesture": gesture, "expires_at": expires_at.isoformat()}
    finally:
        conn.close()


@app.post("/api/attendance/mark")
def mark_beacon_attendance(req: DeviceBeaconMarkReq, request: Request):
    del req, request
    raise HTTPException(
        status_code=410,
        detail="Client-only attendance checks are disabled. Use server-side face verification.",
    )


@app.post("/api/attendance/verify-identity")
def verify_identity_and_mark_attendance(req: DeviceBeaconMarkReq, request: Request):
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can mark attendance.")
    conn = get_conn()
    try:
        student = student_biometric_record(conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        hostel = attendance_config_for_hostel(student["hostel_block"] or "")
        if not hostel:
            raise HTTPException(status_code=404, detail="Your hostel does not have attendance settings.")
        verify_device_beacon(student, req, hostel)
        if student["face_embedding_model"] != FACE_EMBEDDING_MODEL_VERSION:
            raise HTTPException(
                status_code=409,
                detail="Face enrollment must be refreshed for the current model. Ask your Warden to unlock enrollment.",
            )
        if not student["face_embedding_encrypted"]:
            raise HTTPException(status_code=403, detail="Enroll face verification during the Warden-authorized setup window.")
        challenge = db_fetchone(
            conn,
            """SELECT colors_json, gesture, expires_at FROM attendance_challenges
               WHERE college_id = ? AND nonce = ? AND UPPER(student_id) = ?
                 AND consumed_at = ''""",
            (ACTIVE_COLLEGE_ID.get(), req.challenge_nonce, student["user_id"].upper()),
        )
        if not challenge or datetime.fromisoformat(challenge["expires_at"]) <= datetime.now(timezone.utc):
            raise HTTPException(status_code=403, detail="The attendance liveness challenge is missing or expired.")
        if req.head_gesture != challenge["gesture"] or req.yaw_delta < 0.08:
            raise HTTPException(status_code=401, detail="The required head gesture was not completed.")
        reflection_samples = req.rgb_reflection_samples
        if (
            len(reflection_samples) != 2
            or any(len(sample) != 3 or any(not math.isfinite(value) for value in sample) for sample in reflection_samples)
            or not math.isfinite(req.rgb_reflection_delta)
            or req.rgb_reflection_delta < 0.08
        ):
            raise HTTPException(status_code=401, detail="The screen-flash reflection could not be verified.")
        expected_colors = json.loads(challenge["colors_json"])
        expected_delta = []
        for color in expected_colors:
            rgb = [int(color[index:index + 2], 16) / 255 for index in (1, 3, 5)]
            total = sum(rgb) or 1
            expected_delta.append([channel / total for channel in rgb])
        expected_vector = [expected_delta[0][index] - expected_delta[1][index] for index in range(3)]
        observed_vector = [reflection_samples[0][index] - reflection_samples[1][index] for index in range(3)]
        if sum(left * right for left, right in zip(expected_vector, observed_vector)) <= 0:
            raise HTTPException(status_code=401, detail="The screen-flash reflection does not match the challenge colors.")
        if min(req.blink_ear_curve) >= 0.20:
            raise HTTPException(status_code=401, detail="A complete blink was not detected.")
        verify_device_signature(student, req)
        attendance_date = attendance_window_date(hostel, request.state.tenant["timezone"])
        now_utc = datetime.now(timezone.utc).isoformat(timespec="seconds")
        session = db_exec(
            conn,
            """
            SELECT session_id FROM attendance_sessions
            WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
              AND session_date = ? AND status = 'Open' AND closes_at > ?
            ORDER BY started_at DESC LIMIT 1
            """,
            (ACTIVE_COLLEGE_ID.get(), student["hostel_block"], attendance_date, now_utc),
        ).fetchone()
        if not session:
            raise HTTPException(status_code=409, detail="Your Warden has not started an active roll call for this hostel.")
        identity_verified = _verify_embedding(req.embedding, student["face_embedding_encrypted"])
        if not identity_verified:
            raise HTTPException(
                status_code=401,
                detail="Biometric 3D Mesh Mismatch: Face does not match enrolled resident",
            )
        local_now = datetime.now(timezone.utc).astimezone(ZoneInfo(request.state.tenant["timezone"]))
        log_id = f"AL-{uuid.uuid4().hex[:16].upper()}"
        db_exec(
            conn,
            """
            INSERT INTO attendance_records
                (college_id, record_id, session_id, student_id, status, method, marked_at)
            VALUES (?, ?, ?, ?, 'Present', 'BLE + server-side Facenet verification', ?)
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                f"AR-{uuid.uuid4().hex[:16].upper()}",
                session["session_id"],
                student["user_id"],
                local_now.isoformat(timespec="seconds"),
            ),
        )
        db_exec(
            conn,
            """
            INSERT INTO attendance_logs
                (college_id, log_id, student_id, student_name, hostel_block, wing, room,
                 date, time, status, wing_beacon_id, rssi, verified_method)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Present (Server Face Verification + Beacon)', ?, ?, 'device_token_ble_facenet_server')
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                log_id,
                student["user_id"],
                student["full_name"] or student["user_id"],
                student["hostel_block"],
                student["wing"] or "",
                student["room"] or "",
                attendance_date,
                local_now.strftime("%H:%M:%S"),
                req.wing_beacon_id,
                req.rssi,
            ),
        )
        conn.commit()
        db_exec(conn, "UPDATE attendance_challenges SET consumed_at = ? WHERE college_id = ? AND nonce = ?",
                (now_utc, ACTIVE_COLLEGE_ID.get(), req.challenge_nonce))
        conn.commit()
        return {
            "success": True,
            "attendance_log": {
                "college_id": ACTIVE_COLLEGE_ID.get(),
                "log_id": log_id,
                "student_id": student["user_id"],
                "student_name": student["full_name"] or student["user_id"],
                "hostel_block": student["hostel_block"],
                "wing": student["wing"] or "",
                "room": student["room"] or "",
                "date": attendance_date,
                "time": local_now.strftime("%H:%M:%S"),
                "status": "Present (Server Face Verification + Beacon)",
                "wing_beacon_id": req.wing_beacon_id,
                "rssi": req.rssi,
                "verified_method": "device_token_ble_facenet_server",
            },
        }
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Today's attendance has already been recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/attendance/passkeys/register/options")
def passkey_registration_options(request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register attendance passkeys.")
    origin, rp_id = expected_webauthn_origin(request)
    del origin
    conn = get_conn()
    try:
        options = generate_registration_options(
            rp_id=rp_id,
            rp_name=request.state.tenant["college_name"],
            user_name=student.get("email") or student["user_id"],
            user_id=hashlib.sha256(
                f"{request.state.college_id}:{student['user_id'].upper()}".encode()
            ).digest(),
            user_display_name=student.get("full_name") or student["user_id"],
            authenticator_selection=AuthenticatorSelectionCriteria(
                resident_key=ResidentKeyRequirement.PREFERRED,
                user_verification=UserVerificationRequirement.REQUIRED,
            ),
        )
        challenge_id = create_webauthn_challenge(conn, student["user_id"], "registration", options.challenge)
        conn.commit()
        return {"challenge_id": challenge_id, "options": json.loads(options_to_json(options))}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.post("/api/attendance/passkeys/register/verify")
def passkey_registration_verify(req: WebAuthnChallengeReq, request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register attendance passkeys.")
    origin, rp_id = expected_webauthn_origin(request, for_credential_verification=True)
    conn = get_conn()
    try:
        challenge = db_exec(
            conn,
            """
            SELECT * FROM webauthn_challenges
            WHERE college_id = ? AND challenge_id = ? AND UPPER(user_id) = ? AND purpose = 'registration' AND expires_at > ?
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                req.challenge_id,
                student["user_id"].upper(),
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        ).fetchone()
        if not challenge:
            raise HTTPException(status_code=400, detail="Passkey challenge is missing or expired. Please try again.")
        try:
            verified = verify_registration_response(
                credential=req.credential,
                expected_challenge=base64url_to_bytes(challenge["challenge"]),
                expected_rp_id=rp_id,
                expected_origin=origin,
                require_user_verification=True,
            )
        except (WebAuthnException, ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail="Passkey registration could not be verified.") from error
        if not verified.user_verified:
            raise HTTPException(status_code=403, detail="Your device did not verify your identity.")
        credential_id = bytes_to_base64url(verified.credential_id)
        existing = db_exec(
            conn,
            "SELECT user_id FROM webauthn_credentials WHERE college_id = ? AND credential_id = ?",
            (ACTIVE_COLLEGE_ID.get(), credential_id),
        ).fetchone()
        if existing and existing["user_id"].upper() != student["user_id"].upper():
            raise HTTPException(status_code=409, detail="This passkey is already registered to another account.")
        transports = req.credential.get("response", {}).get("transports", [])
        transports = [item for item in transports if item in {"ble", "internal", "nfc", "usb", "hybrid"}]
        db_exec(
            conn,
            """
            INSERT INTO webauthn_credentials
                (college_id, credential_id, user_id, public_key, sign_count, transports, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (college_id, credential_id) DO UPDATE SET
                public_key = excluded.public_key,
                sign_count = excluded.sign_count,
                transports = excluded.transports
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                credential_id,
                student["user_id"],
                bytes_to_base64url(verified.credential_public_key),
                verified.sign_count,
                json.dumps(transports),
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        )
        db_exec(conn, "DELETE FROM webauthn_challenges WHERE college_id = ? AND challenge_id = ?", (ACTIVE_COLLEGE_ID.get(), req.challenge_id))
        conn.commit()
        return {"success": True, "credential_id": credential_id}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/attendance/passkeys")
def list_attendance_passkeys(request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can manage attendance passkeys.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT credential_id, transports, created_at
            FROM webauthn_credentials WHERE college_id = ? AND UPPER(user_id) = ?
            ORDER BY created_at DESC
            """,
            (ACTIVE_COLLEGE_ID.get(), student["user_id"].upper()),
        ).fetchall()
        return {"passkeys": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.delete("/api/attendance/passkeys/{credential_id}")
def delete_attendance_passkey(credential_id: str, request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can manage attendance passkeys.")
    conn = get_conn()
    try:
        result = db_exec(
            conn,
            "DELETE FROM webauthn_credentials WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), credential_id, student["user_id"].upper()),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Passkey not found.")
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@app.post("/api/attendance/sessions")
def start_attendance_session(req: AttendanceStartReq, request: Request):
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    hostel_block = (req.hostel_block or warden.get("hostel_block") or "").strip()
    if not hostel_block or hostel_block.casefold() == "all":
        raise HTTPException(status_code=400, detail="Choose a specific hostel for roll call.")
    check_warden_hostel(warden, hostel_block)
    zone = ZoneInfo(request.state.tenant["timezone"])
    now = datetime.now(timezone.utc)
    local_now = now.astimezone(zone)

    conn = get_conn()
    try:
        hostel = db_exec(
            conn,
            """
            SELECT name, attendance_start_time, attendance_end_time, geofence_latitude,
                   geofence_longitude, geofence_radius_m, geofence_max_accuracy_m
            FROM hostels
            WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)
            """,
            (ACTIVE_COLLEGE_ID.get(), hostel_block),
        ).fetchone()
        if not hostel:
            raise HTTPException(status_code=404, detail="This hostel is not configured for the college.")
        start_time = parse_clock_time(hostel["attendance_start_time"], "attendance start time")
        end_time = parse_clock_time(hostel["attendance_end_time"], "attendance end time")
        if start_time == end_time:
            raise HTTPException(status_code=409, detail="The attendance time window is not configured correctly.")
        current_time = local_now.time().replace(tzinfo=None)
        overnight = end_time <= start_time
        if overnight:
            within_window = current_time >= start_time or current_time < end_time
            window_date = local_now.date() if current_time >= start_time else local_now.date() - timedelta(days=1)
            close_date = window_date + timedelta(days=1)
        else:
            within_window = start_time <= current_time < end_time
            window_date = local_now.date()
            close_date = window_date
        if not within_window:
            raise HTTPException(
                status_code=403,
                detail=f"Attendance can only be started between {start_time.strftime('%H:%M')} and {end_time.strftime('%H:%M')} college-local time.",
            )
        close_at = datetime.combine(close_date, end_time, tzinfo=zone).astimezone(timezone.utc)
        students = db_exec(
            conn,
            "SELECT COUNT(*) AS count FROM users WHERE college_id = ? AND role = 'Student' AND LOWER(hostel_block) = LOWER(?)",
            (ACTIVE_COLLEGE_ID.get(), hostel["name"]),
        ).fetchone()
        if not students or students["count"] == 0:
            raise HTTPException(status_code=409, detail="There are no student residents assigned to this hostel.")
        session_id = f"AS-{uuid.uuid4().hex[:16].upper()}"
        normalized_hostel = hostel["name"].strip().casefold()
        local_date = window_date.isoformat()
        db_exec(
            conn,
            """
            INSERT INTO attendance_sessions
                (college_id, session_id, hostel_block, hostel_key, session_date, started_by,
                 started_at, closes_at, session_secret, status, geofence_latitude,
                 geofence_longitude, geofence_radius_m, geofence_max_accuracy_m)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, ?)
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                session_id,
                hostel["name"],
                normalized_hostel,
                local_date,
                warden["user_id"],
                now.isoformat(timespec="microseconds"),
                close_at.isoformat(timespec="seconds"),
                secrets.token_urlsafe(32),
                hostel["geofence_latitude"],
                hostel["geofence_longitude"],
                hostel["geofence_radius_m"],
                hostel["geofence_max_accuracy_m"],
            ),
        )
        conn.commit()
        row = db_exec(conn, "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?", (ACTIVE_COLLEGE_ID.get(), session_id)).fetchone()
        return {"success": True, "session": sanitized_attendance_session(row), "resident_count": students["count"]}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/attendance/sessions")
def list_attendance_sessions(request: Request, hostel_block: Optional[str] = Query(default=None)):
    account = request.state.user
    if account.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    selected_hostel = (hostel_block or account.get("hostel_block") or "").strip()
    if account["role"] == "Warden":
        selected_hostel = account.get("hostel_block", "")
    close_expired_attendance_sessions()
    conn = get_conn()
    try:
        if selected_hostel and selected_hostel.casefold() != "all":
            rows = db_exec(
                conn,
                "SELECT * FROM attendance_sessions WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) ORDER BY started_at DESC LIMIT 50",
                (ACTIVE_COLLEGE_ID.get(), selected_hostel),
            ).fetchall()
        else:
            rows = db_exec(conn, "SELECT * FROM attendance_sessions WHERE college_id = ? ORDER BY started_at DESC LIMIT 100", (ACTIVE_COLLEGE_ID.get(),)).fetchall()
        return {"sessions": [sanitized_attendance_session(row) for row in rows]}
    finally:
        conn.close()


@app.get("/api/attendance/sessions/{session_id}/qr")
def get_attendance_session_qr(session_id: str, request: Request):
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    conn = get_conn()
    try:
        row = db_exec(conn, "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?", (ACTIVE_COLLEGE_ID.get(), session_id)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        check_warden_hostel(warden, row["hostel_block"])
        if row["status"] != "Open":
            raise HTTPException(status_code=409, detail="This roll call is closed.")
        now = datetime.now(timezone.utc)
        code = attendance_qr_code(session_id, row["session_secret"], now)
        origin, _ = expected_webauthn_origin(request)
        return {
            "code": code,
            "url": f"{origin}/?attendance={code}",
            "rotates_in_seconds": 30 - int(now.timestamp()) % 30,
            "closes_at": row["closes_at"],
        }
    finally:
        conn.close()


@app.get("/api/attendance/sessions/{session_id}")
def get_attendance_session(session_id: str, request: Request):
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    close_expired_attendance_sessions()
    conn = get_conn()
    try:
        session = db_exec(conn, "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?", (ACTIVE_COLLEGE_ID.get(), session_id)).fetchone()
        if not session:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        check_warden_hostel(warden, session["hostel_block"])
        rows = db_exec(
            conn,
            """
            SELECT ar.student_id, u.full_name, ar.status, ar.method, ar.marked_at, ar.exception_reason
            FROM attendance_records ar
            LEFT JOIN users u ON u.college_id = ar.college_id AND UPPER(u.user_id) = UPPER(ar.student_id)
            WHERE ar.college_id = ? AND ar.session_id = ?
            ORDER BY LOWER(COALESCE(u.full_name, ar.student_id))
            """,
            (ACTIVE_COLLEGE_ID.get(), session_id),
        ).fetchall()
        return {"session": sanitized_attendance_session(session), "records": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.post("/api/attendance/sessions/{session_id}/mark/options")
def attendance_mark_options(session_id: str, req: AttendanceOptionsReq, request: Request):
    del session_id, req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@app.post("/api/attendance/sessions/{session_id}/mark")
def mark_attendance(session_id: str, req: WebAuthnChallengeReq, request: Request):
    del session_id, req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@app.post("/api/attendance/exceptions")
def record_attendance_exception(req: AttendanceExceptionReq, request: Request):
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    reason = req.reason.strip()
    status = req.status.strip().title()
    if not reason or len(reason) > 500:
        raise HTTPException(status_code=400, detail="Provide a reason of 1 to 500 characters.")
    if status not in {"Present", "Absent", "Excused"}:
        raise HTTPException(status_code=400, detail="Status must be Present, Absent, or Excused.")
    conn = get_conn()
    try:
        session = db_exec(conn, "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?", (ACTIVE_COLLEGE_ID.get(), req.session_id)).fetchone()
        if not session:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        check_warden_hostel(warden, session["hostel_block"])
        student_row = db_exec(
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student' AND LOWER(hostel_block) = LOWER(?)",
            (ACTIVE_COLLEGE_ID.get(), req.student_id.upper(), session["hostel_block"]),
        ).fetchone()
        if not student_row:
            raise HTTPException(status_code=404, detail="Student is not assigned to this hostel.")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        db_exec(
            conn,
            """
            INSERT INTO attendance_records
                (college_id, record_id, session_id, student_id, status, method, marked_at, exception_reason)
            VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)
            ON CONFLICT (college_id, session_id, student_id) DO UPDATE SET
                status = excluded.status,
                method = 'manual',
                marked_at = excluded.marked_at,
                exception_reason = excluded.exception_reason
            """,
            (
                ACTIVE_COLLEGE_ID.get(),
                f"AR-{uuid.uuid4().hex[:16].upper()}",
                req.session_id,
                student_row["user_id"],
                status,
                now,
                reason,
            ),
        )
        conn.commit()
        return {"success": True, "student_id": student_row["user_id"], "status": status, "reason": reason}
    finally:
        conn.close()


@app.get("/api/attendance/mine")
def my_attendance(request: Request):
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their attendance.")
    close_expired_attendance_sessions()
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT s.session_id, s.hostel_block, s.session_date, s.status AS session_status,
                   s.closes_at, ar.status, ar.method, ar.marked_at, ar.exception_reason
            FROM attendance_sessions s
            LEFT JOIN attendance_records ar
                ON ar.college_id = s.college_id AND ar.session_id = s.session_id AND UPPER(ar.student_id) = ?
            WHERE s.college_id = ? AND LOWER(s.hostel_block) = LOWER(
                (SELECT hostel_block FROM users WHERE college_id = s.college_id AND UPPER(user_id) = ? AND role = 'Student')
            )
            ORDER BY s.started_at DESC LIMIT 100
            """,
            (student["user_id"].upper(), ACTIVE_COLLEGE_ID.get(), student["user_id"].upper()),
        ).fetchall()
        return {"attendance": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.put("/api/profile")
def update_student_profile(req: StudentProfileReq, request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only student profiles can be updated here.")
    conn = get_conn()
    existing = db_exec(
        conn,
        "SELECT hostel_block, wing, room, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
        (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
    ).fetchone()
    if not existing:
        conn.close()
        raise HTTPException(status_code=404, detail="Student record not found.")
    needs_setup = (
        not existing["hostel_block"]
        or not existing["phone"]
        or (
            (existing["hostel_block"] or "").strip().lower() != "day scholar"
            and (not existing["wing"] or not existing["room"])
        )
    )
    if not needs_setup:
        conn.close()
        raise HTTPException(status_code=403, detail="Use a warden-approved profile change request to update your details.")

    hostel = req.hostel_block.strip()
    phone = req.phone.strip()
    if not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        conn.close()
        raise HTTPException(status_code=400, detail="Enter a valid 10-digit mobile number.")

    if hostel.lower() == "day scholar":
        hostel = "Day Scholar"
        wing = "N/A"
        room = "N/A"
        title = "Day Scholar"
    else:
        wing = (req.wing or "").strip()
        room = (req.room or "").strip()
        if wing not in configured_wings(hostel):
            conn.close()
            raise HTTPException(status_code=400, detail="Select a wing configured for your hostel.")
        if not room or len(room) > 20:
            conn.close()
            raise HTTPException(status_code=400, detail="Enter a valid room number.")
        title = "Verified Resident"

    uid = account["user_id"].upper()
    db_exec(
        conn,
        "UPDATE users SET hostel_block = ?, wing = ?, room = ?, phone = ?, authority_title = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (hostel, wing, room, phone, title, ACTIVE_COLLEGE_ID.get(), uid)
    )
    updated = db_exec(conn, "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?", (ACTIVE_COLLEGE_ID.get(), uid)).fetchone()
    conn.commit()
    conn.close()
    invalidate_user_cache(uid)
    user = _sanitize_user_dict(updated)
    return {"success": True, "user": user}


@app.get("/api/profile/requests")
def get_student_profile_requests(request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their profile requests.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT * FROM student_profile_requests WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC",
            (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
        ).fetchall()
        profile = dict(db_exec(
            conn,
            "SELECT user_id, full_name, role, authority_title, institute_id, hostel_block, wing, room, phone, guardian_phone, guardian_whatsapp_consent, year, department, email FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
        ).fetchone())
        return {
            "requests": [
            {**dict(row), "requested_changes": json.loads(row["requested_changes"] or "{}")}
            for row in rows
            ],
            "profile": profile,
        }
    finally:
        conn.close()


@app.post("/api/profile/requests")
def create_student_profile_request(req: StudentProfileChangeReq, request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only students can request profile changes.")

    conn = get_conn()
    try:
        student = db_exec(
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")

        changes = {}
        requested_hostel = (req.hostel_block or student["hostel_block"] or "").strip()
        if requested_hostel.casefold() == "day scholar":
            requested_hostel = "Day Scholar"
            requested_wing = "N/A"
            requested_room = "N/A"
        else:
            hostel_config = get_hostel_config_by_name(requested_hostel)
            if not hostel_config:
                raise HTTPException(status_code=400, detail="Select a configured destination hostel.")
            requested_hostel = hostel_config["name"]
            requested_wing = (req.wing or (student["wing"] if requested_hostel.casefold() == str(student["hostel_block"] or "").casefold() else "") or "").strip()
            requested_room = (req.room or (student["room"] if requested_hostel.casefold() == str(student["hostel_block"] or "").casefold() else "") or "").strip()
            if requested_wing not in json.loads(hostel_config["wings_json"] or "[]"):
                raise HTTPException(status_code=400, detail="Select a wing configured for the destination hostel.")
            if not requested_room or len(requested_room) > 20:
                raise HTTPException(status_code=400, detail="Enter a valid room number.")
        if requested_hostel.casefold() != str(student["hostel_block"] or "").casefold():
            changes["hostel_block"] = requested_hostel
            changes["wing"] = requested_wing
            changes["room"] = requested_room
        if req.room is not None:
            room = req.room.strip()
            if requested_hostel.casefold() != "day scholar" and (not room or len(room) > 20):
                raise HTTPException(status_code=400, detail="Enter a valid room number.")
            if requested_hostel.casefold() != "day scholar" and room != (student["room"] or ""):
                changes["room"] = room
        if req.wing is not None:
            wing = req.wing.strip()
            if requested_hostel.casefold() != "day scholar" and wing not in configured_wings(requested_hostel):
                raise HTTPException(status_code=400, detail="Select a wing configured for your hostel.")
            if requested_hostel.casefold() == "day scholar":
                raise HTTPException(status_code=400, detail="Day Scholars do not have a hostel wing.")
            if requested_hostel.casefold() == str(student["hostel_block"] or "").casefold() and wing != (student["wing"] or ""):
                changes["wing"] = wing
        if req.phone is not None:
            phone = req.phone.strip()
            if not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
                raise HTTPException(status_code=400, detail="Enter a valid mobile number.")
            if phone != (student["phone"] or ""):
                changes["phone"] = phone
        if not changes:
            raise HTTPException(status_code=400, detail="Enter at least one profile change that differs from your current information.")

        pending = db_exec(
            conn,
            "SELECT request_id FROM student_profile_requests WHERE college_id = ? AND UPPER(student_id) = ? AND status = 'Pending' LIMIT 1",
            (ACTIVE_COLLEGE_ID.get(), account["user_id"].upper()),
        ).fetchone()
        if pending:
            raise HTTPException(status_code=409, detail="You already have a pending profile change request.")

        request_id = f"PR-{uuid.uuid4().hex[:12].upper()}"
        created_at = datetime.now().isoformat(timespec="seconds")
        routing_hostel = str(student["hostel_block"] or "").strip()
        if not routing_hostel or routing_hostel.casefold() == "day scholar":
            routing_hostel = requested_hostel
        db_exec(
            conn,
            "INSERT INTO student_profile_requests (request_id, student_id, hostel_block, requested_changes, status, created_at, reviewed_at, reviewed_by, review_remark, college_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (request_id, student["user_id"], routing_hostel, json.dumps(changes), "Pending", created_at, "", "", "", ACTIVE_COLLEGE_ID.get()),
        )
        conn.commit()
        return {
            "success": True,
            "request": {
                "request_id": request_id,
                "student_id": student["user_id"],
                "hostel_block": routing_hostel,
                "requested_changes": changes,
                "status": "Pending",
                "created_at": created_at,
            },
        }
    finally:
        conn.close()


@app.get("/api/warden/profile-requests")
def get_warden_profile_requests(request: Request):
    account = request.state.user
    if account["role"] != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can review student profile requests.")
    conn = get_conn()
    try:
        return list_warden_profile_requests(conn, account["hostel_block"])
    finally:
        conn.close()


@app.post("/api/warden/profile-requests/review")
def review_student_profile_request(req: ProfileRequestReviewReq, request: Request):
    account = request.state.user
    if account["role"] != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can review student profile requests.")
    decision = req.decision.strip().lower()
    if decision not in {"approved", "rejected"}:
        raise HTTPException(status_code=400, detail="Choose approve or reject.")

    conn = get_conn()
    try:
        row = db_exec(
            conn,
            """
            SELECT profile_requests.*
            FROM student_profile_requests AS profile_requests
            JOIN users ON users.college_id = profile_requests.college_id
                      AND UPPER(users.user_id) = UPPER(profile_requests.student_id)
            WHERE profile_requests.college_id = ?
              AND users.college_id = ?
              AND profile_requests.request_id = ?
              AND (
                  LOWER(COALESCE(profile_requests.hostel_block, '')) = LOWER(?)
                  OR LOWER(COALESCE(users.hostel_block, '')) = LOWER(?)
              )
            """,
            (ACTIVE_COLLEGE_ID.get(), ACTIVE_COLLEGE_ID.get(), req.request_id, account["hostel_block"], account["hostel_block"]),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Profile request not found for your hostel.")
        if row["status"] != "Pending":
            raise HTTPException(status_code=409, detail="This profile request has already been reviewed.")

        changes = json.loads(row["requested_changes"] or "{}")
        if decision == "approved":
            allowed_fields = {"hostel_block", "room", "wing", "phone", "guardian_phone", "guardian_whatsapp_consent"}
            if not changes or not set(changes).issubset(allowed_fields):
                raise HTTPException(status_code=400, detail="This profile request contains invalid changes.")
            if "hostel_block" in changes:
                target_hostel = str(changes["hostel_block"]).strip()
                if target_hostel.casefold() == "day scholar":
                    changes.update({"hostel_block": "Day Scholar", "wing": "N/A", "room": "N/A"})
                else:
                    hostel_config = get_hostel_config_by_name(target_hostel)
                    if not hostel_config:
                        raise HTTPException(status_code=400, detail="The requested destination hostel is no longer configured.")
                    target_hostel = hostel_config["name"]
                    if changes.get("wing") not in json.loads(hostel_config["wings_json"] or "[]"):
                        raise HTTPException(status_code=400, detail="The requested wing is not configured in the destination hostel.")
                    if not str(changes.get("room") or "").strip() or len(str(changes["room"])) > 20:
                        raise HTTPException(status_code=400, detail="The requested room number is invalid.")
                    changes["hostel_block"] = target_hostel
            if "phone" in changes and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", str(changes["phone"])):
                raise HTTPException(status_code=400, detail="The requested mobile number is invalid.")
            if changes.get("guardian_phone") and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", str(changes["guardian_phone"])):
                raise HTTPException(status_code=400, detail="The requested guardian number is invalid.")
            columns = ", ".join(f"{field} = ?" for field in changes)
            db_exec(
                conn,
                f"UPDATE users SET {columns} WHERE college_id = ? AND UPPER(user_id) = ?",
                (*changes.values(), ACTIVE_COLLEGE_ID.get(), row["student_id"].upper()),
            )
            if set(changes) & {"hostel_block", "wing", "room"}:
                _link_attendance_v2_student(conn, row["student_id"])

        reviewed_at = datetime.now().isoformat(timespec="seconds")
        db_exec(
            conn,
            "UPDATE student_profile_requests SET status = ?, reviewed_at = ?, reviewed_by = ?, review_remark = ? WHERE college_id = ? AND request_id = ?",
            (decision.title(), reviewed_at, account["user_id"], (req.remark or "").strip()[:500], ACTIVE_COLLEGE_ID.get(), req.request_id),
        )
        conn.commit()
        if decision == "approved":
            invalidate_user_cache(row["student_id"])
        return {"success": True, "status": decision.title(), "request_id": req.request_id}
    finally:
        conn.close()


@app.get("/api/ads")
def get_ads():
    return []


def _founder_tenant_ad_scope(college_id: str, request: Request) -> str:
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    if not get_tenant_by_id(normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    return normalized_id


def _is_valid_ad_https_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
        return (
            parsed.scheme == "https"
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None
            and (parsed.port is None or 1 <= parsed.port <= 65535)
        )
    except ValueError:
        return False


@app.get("/api/founder/tenants/{college_id}/ads")
def list_founder_tenant_ads(college_id: str, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                   target_url, image_url, bg_gradient, created_at, expires_at
            FROM ads WHERE college_id = ?
            ORDER BY created_at DESC
            """,
            (normalized_id,),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@app.post("/api/founder/tenants/{college_id}/ads")
def create_founder_tenant_ad(college_id: str, req: AdCreateReq, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    sponsor_tag = req.sponsor_tag.strip()
    title = req.title.strip()
    subtitle = req.subtitle.strip()
    cta_text = (req.cta_text or "Learn more").strip()
    target_url = req.target_url.strip()
    image_url = (req.image_url or "").strip()
    if not sponsor_tag or not title or not subtitle or not cta_text:
        raise HTTPException(status_code=400, detail="Sponsor, title, description, and button label are required.")
    if not _is_valid_ad_https_url(target_url) or (image_url and not _is_valid_ad_https_url(image_url)):
        raise HTTPException(status_code=400, detail="Ad links and images must use valid HTTPS URLs.")
    gradient = (req.bg_gradient or "").strip()
    if not re.fullmatch(
        r"linear-gradient\(135deg,\s*#[0-9a-fA-F]{6}\s+0%,\s*#[0-9a-fA-F]{6}\s+100%\)",
        gradient,
    ):
        raise HTTPException(status_code=400, detail="Choose a supported two-color banner gradient.")
    now = datetime.now()
    expires_at = now + timedelta(days=req.days_valid)
    ad_id = f"AD-{secrets.token_urlsafe(12)}"
    college_token = ACTIVE_COLLEGE_ID.set(normalized_id)
    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO ads
                (college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                 target_url, image_url, bg_gradient, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                normalized_id,
                ad_id,
                sponsor_tag,
                title,
                subtitle,
                (req.badge_text or "").strip(),
                cta_text,
                target_url,
                image_url,
                gradient,
                now.isoformat(timespec="seconds"),
                expires_at.isoformat(timespec="seconds"),
            ),
        )
        conn.commit()
        return {"success": True, "ad_id": ad_id}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
        ACTIVE_COLLEGE_ID.reset(college_token)


@app.delete("/api/founder/tenants/{college_id}/ads/{ad_id}")
def delete_founder_tenant_ad(college_id: str, ad_id: str, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    conn = get_conn()
    try:
        result = db_exec(
            conn,
            "DELETE FROM ads WHERE college_id = ? AND ad_id = ?",
            (normalized_id, ad_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="College ad not found.")
        conn.commit()
        return {"success": True}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/departments")
def get_departments(request: Request, hostel_block: str = "All"):
    account = request.state.user
    if account["role"] in {"Student", "Warden", "Staff"}:
        hostel_block = account["hostel_block"] or "All"
    return list_departments(hostel_block)


def list_departments(hostel_block: str = "All"):
    conn = get_conn()
    try:
        college_id = ACTIVE_COLLEGE_ID.get()
        if hostel_block and hostel_block not in {"All", "Day Scholar"}:
            rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ? AND (departments.type = 'Central' OR LOWER(departments.hostel_block) = LOWER(?))",
                (college_id, hostel_block),
            ).fetchall()
        else:
            rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ?",
                (college_id,),
            ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@app.post("/api/departments")
@app.post("/api/departments/create")
def create_department(req: CreateDepartmentReq, request: Request):
    account = request.state.user
    if account["role"] not in {"Dean", "Warden"}:
        raise HTTPException(status_code=403, detail="Dean or Warden access is required.")
    raw_name = (req.name or req.title or "").strip()
    if not raw_name:
        raise HTTPException(status_code=400, detail="Department name is required.")
    did = (req.dept_id or raw_name).strip().upper().replace(" ", "_").replace("/", "")
    dept_type = "Hostel" if account["role"] == "Warden" else req.dept_type
    h_block = account["hostel_block"] if account["role"] == "Warden" else req.hostel_block if dept_type == "Hostel" else "All"
    if account["role"] == "Warden":
        warden_prefix = re.sub(r"[^A-Z0-9]+", "_", account["user_id"].upper()).strip("_")
        if not did.startswith(f"{warden_prefix}_"):
            did = f"{warden_prefix}_{did}"

    email = normalized_college_email(req.email, did.lower())
    pwd = ""
    display_title = f"{raw_name} ({h_block})" if dept_type == "Hostel" and h_block != "All" and h_block.lower() not in raw_name.lower() else raw_name

    conn = get_conn()
    existing = db_exec(conn, "SELECT * FROM departments WHERE UPPER(id) = ?", (did,)).fetchone()
    if existing:
        db_exec(
            conn,
            "UPDATE departments SET title = ?, type = ?, hostel_block = ?, icon = ? WHERE UPPER(id) = ?",
            (display_title, dept_type, h_block, req.icon or "🛠️", did)
        )
    else:
        db_exec(
            conn,
            "INSERT INTO departments (id, title, type, hostel_block, icon) VALUES (?, ?, ?, ?, ?)",
            (did, display_title, dept_type, h_block, req.icon or "🛠️")
        )

    upsert_user(
        conn,
        (did, pwd, display_title, "Staff", f"Department Portal ({h_block})", ACTIVE_COLLEGE_ID.get(), h_block, "-", "Maintenance Wing", "0261-2201500", email, did, "", "")
    )
    if account["role"] == "Warden":
        db_exec(
            conn,
            "UPDATE users SET managed_by = ? WHERE college_id = ? AND UPPER(user_id) = ?",
            (account["user_id"].upper(), ACTIVE_COLLEGE_ID.get(), did.upper()),
        )
    conn.commit()
    conn.close()
    return {
        "success": True,
        "message": f"Department '{display_title}' saved. Set its password in Staff account access.",
        "departments": list_departments()
    }


@app.get("/api/dean/wardens")
def get_wardens(request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT * FROM users WHERE college_id = ? AND role = 'Warden'",
            (ACTIVE_COLLEGE_ID.get(),),
        ).fetchall()
        return [_sanitize_user_dict(r) for r in rows]
    finally:
        conn.close()


@app.post("/api/dean/update-warden")
@app.post("/api/dean/create-warden")
def create_or_update_warden(req: WardenCreateReq, request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    uid = _validate_account_id(req.user_id, "Warden username")
    hostel_block = req.hostel_block.strip()
    if not hostel_block or hostel_block.casefold() == "all":
        raise HTTPException(status_code=400, detail="Choose a specific hostel block for this Warden.")
    full_name = f"{hostel_block} Warden Office"
    email = (req.email or "").strip().lower()
    phone = (req.phone or "").strip()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid Warden email address.")
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), uid),
        ).fetchone()
        if existing and existing["role"] != "Warden":
            raise HTTPException(status_code=409, detail="That username belongs to a different role.")
        temporary_password = None
        if not existing:
            created = _create_dean_staff_account(
                conn,
                {
                    "user_id": uid, "full_name": full_name, "role": "Warden",
                    "email": email, "department": "Hostel Office",
                    "hostel_block": hostel_block, "phone": phone,
                },
                request.state.user["user_id"],
            )
            temporary_password = created["temporary_password"]
        else:
            if not str(existing["password"] or "").startswith(PASSWORD_HASH_PREFIX):
                temporary_password = generate_temporary_password()
            password = hash_temporary_password(temporary_password) if temporary_password else existing["password"]
            db_exec(
                conn,
                """
                UPDATE users SET password = ?, password_reset_required = CASE WHEN ? = 1 THEN 1 ELSE password_reset_required END,
                    full_name = ?, hostel_block = ?, phone = ?, email = ?, department = 'Hostel Office'
                WHERE college_id = ? AND UPPER(user_id) = ?
                """,
                (
                    password, 1 if temporary_password else 0, full_name, hostel_block,
                    phone, email, ACTIVE_COLLEGE_ID.get(), uid,
                ),
            )
        conn.commit()
        invalidate_user_cache(uid)
        response = {"success": True, "message": f"Warden account {uid} is ready."}
        if temporary_password:
            response["temporary_password"] = temporary_password
        return response
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That Warden username is already in use.") from error
    finally:
        conn.close()


@app.get("/api/dean/gate-security")
def list_gate_security(request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT user_id, full_name, email, phone FROM users WHERE college_id = ? AND role = 'GateSecurity' ORDER BY full_name",
            (ACTIVE_COLLEGE_ID.get(),),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@app.post("/api/dean/gate-security")
def create_gate_security(req: GateSecurityCreateReq, request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    user_id = req.user_id.strip().upper()
    full_name = req.full_name.strip()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", user_id):
        raise HTTPException(status_code=400, detail="Use a 2–40 character staff ID with letters, numbers, - or _.")
    if not full_name or len(full_name) > 160:
        raise HTTPException(status_code=400, detail="Enter the security staff member's name.")
    email = normalized_college_email(req.email, user_id.lower())
    phone = (req.phone or "").strip()
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid mobile number.")
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), user_id),
        ).fetchone()
        if existing and existing["role"] != "GateSecurity":
            raise HTTPException(status_code=409, detail="That username belongs to a different role.")
        temporary_password = None
        account_password = ""
        if not existing or not str(existing["password"] or "").startswith(PASSWORD_HASH_PREFIX):
            temporary_password = generate_temporary_password()
            account_password = hash_temporary_password(temporary_password)
        upsert_user(
            conn,
            (
                user_id,
                account_password,
                full_name,
                "GateSecurity",
                "Gate Security",
                ACTIVE_COLLEGE_ID.get(),
                "All",
                "",
                "",
                phone,
                email,
                "Gate Security",
                "",
                "",
            ),
        )
        if temporary_password:
            db_exec(
                conn,
                "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (ACTIVE_COLLEGE_ID.get(), user_id),
            )
        conn.commit()
        invalidate_user_cache(user_id)
        result = {"success": True, "message": f"Gate Security account configured for {full_name}."}
        if temporary_password:
            result["temporary_password"] = temporary_password
        return result
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That Gate Security username is already in use.") from error
    finally:
        conn.close()


@app.post("/api/unicore/clubs/create")
@app.post("/api/founder/create-club")
@app.post("/api/dean/create-club")
def create_club(req: ClubCreateReq, request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    cid = req.club_id.strip().upper().replace(" ", "_")
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", cid):
        raise HTTPException(status_code=400, detail="Enter a valid club account ID.")
    email = (req.email or "").strip().lower()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid club contact email.")
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), cid),
        ).fetchone()
        if existing and existing["role"] != "ClubOrganizer":
            raise HTTPException(status_code=409, detail="That account ID belongs to a different role.")
        temporary_password = None
        account_password = ""
        if not existing or not str(existing["password"] or "").startswith(PASSWORD_HASH_PREFIX):
            temporary_password = generate_temporary_password()
            account_password = hash_temporary_password(temporary_password)
        upsert_club(
            conn,
            (
                cid,
                req.name.strip(),
                (req.mission or "").strip() or "Official Student Chapter & Society of SVNIT Surat.",
                (req.faculty_advisor or "").strip() or "SAC Faculty Advisor",
                (req.head_coordinator or "").strip() or "Student Convener",
                "", "", "", json.dumps([]), json.dumps([])
            )
        )
        upsert_user(
            conn,
            (cid, account_password, req.name.strip(), "ClubOrganizer", f"Club Portal ({cid})", ACTIVE_COLLEGE_ID.get(), "All", "-", "SAC Office", "0261-2201500", email, "Student Society", "", "")
        )
        if temporary_password:
            db_exec(
                conn,
                "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (ACTIVE_COLLEGE_ID.get(), cid),
            )
        conn.commit()
        invalidate_user_cache(cid)
        response = {"success": True, "message": f"Club '{req.name}' saved."}
        if temporary_password:
            response["temporary_password"] = temporary_password
        return response
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That club account ID is already in use.") from error
    finally:
        conn.close()


@app.get("/api/warden/students")
def get_hostel_students(
    request: Request,
    hostel_block: str = "All",
    limit: int = 500,
    offset: int = 0,
):
    account = request.state.user
    if account["role"] not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    if account["role"] == "Warden":
        hostel_block = account["hostel_block"]
    safe_limit = max(1, min(int(limit), 2000))
    safe_offset = max(0, int(offset))
    conn = get_conn()
    try:
        if hostel_block == "All":
            rows = db_exec(
                conn,
                "SELECT * FROM users WHERE college_id = ? AND role = 'Student' ORDER BY user_id ASC LIMIT ? OFFSET ?",
                (ACTIVE_COLLEGE_ID.get(), safe_limit, safe_offset),
            ).fetchall()
        else:
            rows = db_exec(
                conn,
                "SELECT * FROM users WHERE college_id = ? AND role = 'Student' "
                "AND LOWER(hostel_block) = LOWER(?) ORDER BY user_id ASC LIMIT ? OFFSET ?",
                (ACTIVE_COLLEGE_ID.get(), hostel_block, safe_limit, safe_offset),
            ).fetchall()
    finally:
        conn.close()
    return [_sanitize_user_dict(row) for row in rows]


@app.post("/api/warden/add-student")
def add_student_manual(req: StudentManualAddReq, request: Request):
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel residents.")
    uid = req.user_id.strip().upper()
    hostel_block = str(warden.get("hostel_block") or "").strip()
    if not hostel_block:
        raise HTTPException(status_code=403, detail="Your account is not assigned to a hostel.")
    wing = (req.wing or "Wing A").strip()
    room = req.room.strip()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9._-]{1,63}", uid):
        raise HTTPException(status_code=400, detail="Enter a valid student account ID.")
    if wing not in configured_wings(hostel_block):
        raise HTTPException(status_code=400, detail="Select a wing configured for your hostel.")
    if not room or len(room) > 20:
        raise HTTPException(status_code=400, detail="Enter a valid room number.")
    phone = (req.phone or "").strip()
    guardian_phone = (req.guardian_phone or "").strip()
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid student mobile number.")
    if guardian_phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", guardian_phone):
        raise HTTPException(status_code=400, detail="Enter a valid parent or guardian number.")
    tenant = get_tenant_by_id(ACTIVE_COLLEGE_ID.get())
    email = (req.email or f"{uid.lower()}@{tenant['allowed_email_domain']}").strip().lower()
    conn = get_conn()
    existing = db_exec(
        conn,
        "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (ACTIVE_COLLEGE_ID.get(), uid),
    ).fetchone()
    if not existing:
        conn.close()
        raise HTTPException(status_code=404, detail="Student account not found. Ask Student Onboarding Staff to create it first.")
    if existing["role"] != "Student":
        conn.close()
        raise HTTPException(status_code=409, detail="This username is not a student account.")
    current_hostel = str(existing["hostel_block"] or "").strip()
    if current_hostel and current_hostel.casefold() not in {"day scholar", hostel_block.casefold()}:
        conn.close()
        raise HTTPException(status_code=403, detail="This student is assigned to another hostel. Use the transfer workflow.")
    db_exec(
        conn,
        "UPDATE users SET full_name = ?, hostel_block = ?, wing = ?, room = ?, department = ?, year = ?, phone = ?, guardian_phone = ?, email = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (req.full_name.strip(), hostel_block, wing, room, req.department.strip(), (req.year or "1st Year").strip(), phone, guardian_phone, email, ACTIVE_COLLEGE_ID.get(), uid)
    )
    _link_attendance_v2_student(conn, uid)
    conn.commit()
    conn.close()
    invalidate_user_cache(uid)
    return {"success": True, "message": f"Student {req.full_name} ({uid}) assigned to {hostel_block}."}


@app.post("/api/warden/update-student")
def update_student_by_warden(req: WardenStudentUpdateReq, request: Request):
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel residents.")
    uid = req.user_id.strip().upper()
    new_hostel = req.hostel_block.strip()
    new_wing = (req.wing or "").strip()
    new_room = (req.room or "").strip()
    if new_hostel.lower() == "day scholar":
        new_hostel = "Day Scholar"
        new_wing = "N/A"
        new_room = "N/A"
    else:
        configured_hostel = get_hostel_config_by_name(new_hostel)
        if not configured_hostel:
            raise HTTPException(status_code=400, detail="Select a configured destination hostel.")
        new_hostel = configured_hostel["name"]
        if new_wing not in json.loads(configured_hostel["wings_json"] or "[]"):
            raise HTTPException(status_code=400, detail="Select a wing configured for the destination hostel.")
        if not new_room or len(new_room) > 20:
            raise HTTPException(status_code=400, detail="Enter a valid room number.")
    phone = (req.phone or "").strip()
    guardian_phone = (req.guardian_phone or "").strip()
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid student mobile number.")
    if guardian_phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", guardian_phone):
        raise HTTPException(status_code=400, detail="Enter a valid parent or guardian number.")
    conn = get_conn()
    existing = db_exec(
        conn,
        "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (ACTIVE_COLLEGE_ID.get(), uid),
    ).fetchone()
    if not existing:
        conn.close()
        raise HTTPException(status_code=404, detail="Student record not found.")
    if existing["role"] != "Student" or str(existing["hostel_block"] or "").casefold() != str(warden.get("hostel_block") or "").casefold():
        conn.close()
        raise HTTPException(status_code=403, detail="You can only manage students currently assigned to your hostel.")

    full_name = (req.full_name or existing["full_name"] or uid).strip()
    dept = (req.department or existing["department"] or "").strip()
    yr = (req.year or existing["year"] or "1st Year").strip()

    db_exec(
        conn,
        "UPDATE users SET full_name = ?, hostel_block = ?, wing = ?, room = ?, department = ?, year = ?, phone = ?, guardian_phone = ?, authority_title = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (full_name, new_hostel, new_wing, new_room, dept, yr, phone, guardian_phone, "Day Scholar" if new_hostel == "Day Scholar" else "Verified Resident", ACTIVE_COLLEGE_ID.get(), uid)
    )
    db_exec(
        conn,
        "UPDATE complaints SET hostel_block = ?, wing = ?, room = ?, student_name = ? WHERE college_id = ? AND UPPER(student_id) = ? AND status != 'Completed'",
        (new_hostel, new_wing, new_room, full_name, ACTIVE_COLLEGE_ID.get(), uid)
    )
    _link_attendance_v2_student(conn, uid)
    conn.commit()
    conn.close()
    invalidate_user_cache(uid)
    return {
        "success": True,
        "message": f"Updated {full_name} ({uid}) → {new_hostel} ({new_wing}, Room {new_room})."
    }


@app.post("/api/warden/upload-students")
@app.post("/api/founder/upload-students")
def upload_students_bulk(students: List[StudentManualAddReq], request: Request):
    account = request.state.user
    if account.get("role") != "Warden":
        raise HTTPException(
            status_code=403,
            detail="Only Student Onboarding Staff can create accounts; Wardens can update existing residents.",
        )
    added, updated = 0, 0
    conn = get_conn()
    try:
        hostel_block = str(account.get("hostel_block") or "").strip()
        if not hostel_block or hostel_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
        for s in students:
            uid = _validate_account_id(s.user_id, "student roll number")
            existing = db_exec(
                conn,
                "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
                (ACTIVE_COLLEGE_ID.get(), uid),
            ).fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail=f"Student {uid} is not in the directory. Ask Student Onboarding Staff to create the account first.")
            if existing["role"] != "Student":
                raise HTTPException(status_code=409, detail=f"Account {uid} is not a student.")
            current_hostel = str(existing["hostel_block"] or "").strip()
            if current_hostel and current_hostel.casefold() not in {"day scholar", hostel_block.casefold()}:
                raise HTTPException(status_code=403, detail=f"Student {uid} is assigned to another hostel.")
            db_exec(
                conn,
                """
                UPDATE users SET full_name = ?, hostel_block = ?, wing = ?, room = ?,
                    department = ?, year = ?, phone = ?, guardian_phone = ?
                WHERE college_id = ? AND UPPER(user_id) = ?
                """,
                (
                    s.full_name.strip(), hostel_block, (s.wing or "Wing A").strip(),
                    s.room.strip(), s.department.strip(), (s.year or "1st Year").strip(),
                    (s.phone or "").strip(), (s.guardian_phone or "").strip(),
                    ACTIVE_COLLEGE_ID.get(), uid,
                ),
            )
            _link_attendance_v2_student(conn, uid)
            updated += 1
        conn.commit()
        invalidate_user_cache()
        return {"success": True, "message": f"Bulk resident assignment complete: {updated} existing students updated."}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/complaints")
def get_complaints(
    request: Request,
    wing: str = "",
    category: str = "",
    hostel_block: str = "",
    status: str = "",
    student_id: str = "",
):
    account = _require_roles(request, "Student", "Staff", "Warden", "Dean", "Founder")
    role = account["role"]
    college_id = ACTIVE_COLLEGE_ID.get()
    if role == "Student" and student_id and student_id.strip().upper() != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="Students can only view their own complaints.")
    if role == "Warden":
        warden_hostel = str(account.get("hostel_block") or "").strip()
        if not warden_hostel or warden_hostel.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
        if hostel_block and hostel_block.strip().casefold() not in {"", "all", warden_hostel.casefold()}:
            raise HTTPException(status_code=403, detail="Wardens can only view complaints in their assigned hostel.")
    conn = get_conn()
    try:
        base_query = """
            SELECT complaints.*,
                   COALESCE(NULLIF(complaints.wing, ''), users.wing, '') AS resolved_wing,
                   COALESCE(users.phone, '') AS student_phone
            FROM complaints
            LEFT JOIN users
              ON users.college_id = complaints.college_id
             AND UPPER(users.user_id) = UPPER(complaints.student_id)
        """
        if role == "Student":
            rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.student_id) = ? ORDER BY complaints.created_at DESC",
                (college_id, account["user_id"].upper()),
            ).fetchall()
        elif role == "Staff":
            dept_key = (account["department"] or account["user_id"]).strip().upper()
            dept_row = db_exec(
                conn,
                "SELECT * FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row:
                rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND (UPPER(complaints.category) = ? OR LOWER(complaints.routed_to) = LOWER(?)) ORDER BY complaints.created_at DESC",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.category) = ? ORDER BY complaints.created_at DESC",
                    (college_id, dept_key),
                ).fetchall()
        elif role == "Warden":
            rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND LOWER(complaints.hostel_block) = LOWER(?) ORDER BY complaints.created_at DESC",
                (college_id, account["hostel_block"]),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? ORDER BY complaints.created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            rows = []
    finally:
        conn.close()

    matched = [dict(r) for r in rows]
    for item in matched:
        item["wing"] = item.pop("resolved_wing", item.get("wing") or "")
        item["phone"] = item.pop("student_phone", item.get("phone") or "")
        item["student_phone"] = item["phone"]

    if hostel_block and hostel_block.strip().casefold() != "all":
        hb_key = hostel_block.strip().casefold()
        matched = [c for c in matched if str(c.get("hostel_block") or "").strip().casefold() == hb_key]
    if wing and wing.strip().casefold() != "all":
        wing_key = wing.strip().casefold()
        matched = [c for c in matched if str(c.get("wing") or "").strip().casefold() == wing_key]
    if category and category.strip().casefold() != "all":
        cat_key = category.strip().casefold()
        matched = [c for c in matched if (c.get("category") or "").casefold() == cat_key or (c.get("routed_to") or "").casefold() == cat_key]
    if status and status.strip().casefold() != "all":
        st_key = status.strip().casefold()
        matched = [c for c in matched if str(c.get("status") or "").strip().casefold() == st_key]
    return matched


@app.post("/api/complaints")
def create_complaint(req: ComplaintCreateReq, request: Request):
    account = _require_roles(request, "Student")
    if req.student_id and req.student_id.strip().upper() != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="Students can only create complaints for their own account.")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        student = db_exec(
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (college_id, account["user_id"].upper()),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student not found")
        if (student["hostel_block"] or "").strip().lower() == "day scholar":
            raise HTTPException(status_code=403, detail="Hostel complaints are only available for Hostel Residents.")
        dept_obj = db_exec(
            conn,
            "SELECT * FROM departments WHERE college_id = ? AND (UPPER(id) = ? OR LOWER(title) = LOWER(?))",
            (college_id, req.category.upper(), req.category),
        ).fetchone()
        routed_title = dept_obj["title"] if dept_obj else req.category
        cat_id = dept_obj["id"] if dept_obj else req.category.upper()
        ticket_id = f"TKT-{uuid.uuid4().hex[:12].upper()}"
        created_at = datetime.now().strftime("%Y-%m-%d, %I:%M %p")
        db_exec(
            conn,
            "INSERT INTO complaints (college_id, ticket_id, student_id, student_name, hostel_block, room, year, department, category, summary, description, status, routed_to, staff_remark, created_at, resolved_at, wing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                college_id, ticket_id, student["user_id"], student["full_name"], student["hostel_block"],
                student["room"], student["year"], student["department"], cat_id, req.summary,
                req.description, "SUBMITTED", routed_title, "", created_at, "", student["wing"] or "",
            ),
        )
        conn.commit()
        send_push_notification(
            cat_id,
            "New Complaint Assigned",
            f"{req.summary[:100]} ({student['hostel_block']} {student['room'] or ''})".strip(),
            data={"type": "complaint_assigned", "ticket_id": ticket_id, "category": cat_id},
            college_id=college_id,
        )
        return {
            "success": True,
            "ticket": {
                "ticket_id": ticket_id,
                "summary": req.summary,
                "status": "SUBMITTED",
                "wing": student["wing"] or "",
                "hostel_block": student["hostel_block"],
            },
        }
    finally:
        conn.close()


_ALLOWED_COMPLAINT_STATUSES = frozenset(
    {
        "SUBMITTED",
        "IN_PROGRESS",
        "RESOLVED",
        "Pending",
        "In Progress",
        "Awaiting Confirmation",
        "Completed",
        "Reopened",
        "Rejected",
    }
)

_COMPLAINT_TRANSITIONS = {
    "SUBMITTED": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "PENDING": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "REOPENED": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "IN_PROGRESS": {"RESOLVED", "Awaiting Confirmation", "Completed", "Rejected"},
    "IN PROGRESS": {"RESOLVED", "Awaiting Confirmation", "Completed", "Rejected"},
    "AWAITING CONFIRMATION": {"RESOLVED", "Completed", "Rejected"},
}


def _apply_complaint_status_update(
    *,
    ticket_id: str,
    status: str,
    remark: str,
    request: Request,
):
    account = _require_roles(request, "Warden", "Dean", "Founder", "Staff")
    normalized_target = (status or "RESOLVED").strip()
    if normalized_target not in _ALLOWED_COMPLAINT_STATUSES:
        raise HTTPException(status_code=400, detail="Unsupported complaint status.")
    resolved_at = datetime.now().strftime("%Y-%m-%d, %I:%M %p")
    college_id = ACTIVE_COLLEGE_ID.get()

    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        role = account.get("role")
        if role == "Warden":
            if str(existing["hostel_block"] or "").casefold() != str(account.get("hostel_block") or "").casefold():
                raise HTTPException(status_code=403, detail="You can only update complaints in your assigned hostel.")
        elif role == "Staff":
            dept_key = str(account.get("department") or account.get("user_id") or "").strip().upper()
            dept_row = db_exec(
                conn,
                "SELECT title FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            allowed_titles = {dept_key.casefold()}
            if dept_row and dept_row["title"]:
                allowed_titles.add(str(dept_row["title"]).casefold())
            cat_val = str(existing["category"] or "").strip().casefold()
            routed_val = str(existing["routed_to"] or "").strip().casefold()
            if cat_val not in allowed_titles and routed_val not in allowed_titles:
                raise HTTPException(status_code=403, detail="You can only update complaints routed to your department.")

        current_key = str(existing["status"] or "SUBMITTED").strip().upper()
        allowed_next = _COMPLAINT_TRANSITIONS.get(current_key, set())
        if normalized_target not in allowed_next:
            raise HTTPException(
                status_code=409,
                detail=f"Cannot transition complaint from {existing['status']} to {normalized_target}.",
            )

        db_exec(
            conn,
            "UPDATE complaints SET status = ?, staff_remark = ?, resolved_at = ? WHERE college_id = ? AND ticket_id = ?",
            (normalized_target, remark, resolved_at, college_id, ticket_id),
        )
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if existing["student_id"]:
            send_push_notification(
                str(existing["student_id"]),
                f"Complaint {normalized_target}",
                f"Ticket {ticket_id} is now {normalized_target}.",
                data={"type": "complaint_update", "ticket_id": ticket_id, "status": normalized_target},
                college_id=college_id,
            )
        return {"success": True, "ticket": dict(row) if row else {}}
    finally:
        conn.close()


@app.post("/api/complaints/update")
@app.post("/api/complaints/staff-resolve")
def staff_resolve(req: StaffResolveReq, request: Request):
    return _apply_complaint_status_update(
        ticket_id=req.ticket_id.strip(),
        status=(req.status or "Awaiting Confirmation").strip(),
        remark=(req.staff_remark or req.remark or "").strip(),
        request=request,
    )


@app.post("/api/hostel/complaints/{ticket_id}/status")
def update_hostel_complaint_status(ticket_id: str, req: HostelComplaintStatusReq, request: Request):
    return _apply_complaint_status_update(
        ticket_id=ticket_id.strip(),
        status=req.status.strip(),
        remark=(req.staff_remark or req.remark or "").strip(),
        request=request,
    )


@app.post("/api/complaints/student-verify")
def student_verify(req: StudentVerifyReq, request: Request):
    student = _require_roles(request, "Student")
    college_id = ACTIVE_COLLEGE_ID.get()
    new_status = "RESOLVED" if req.satisfied else "Reopened"
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, req.ticket_id),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        if str(existing["student_id"] or "").upper() != str(student["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only verify your own complaints.")
        db_exec(
            conn,
            "UPDATE complaints SET status = ? WHERE college_id = ? AND ticket_id = ? AND UPPER(student_id) = ?",
            (new_status, college_id, req.ticket_id, str(student["user_id"]).upper()),
        )
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ? AND UPPER(student_id) = ?",
            (college_id, req.ticket_id, str(student["user_id"]).upper()),
        ).fetchone()
        return {"success": True, "ticket": dict(row) if row else {}}
    finally:
        conn.close()


@app.get("/api/complaints/export-pdf", response_class=HTMLResponse)
def export_pdf(hostel_block: str = "All", request: Request = None):
    account = _require_roles(request, "Warden", "Dean", "Founder", "Staff")
    role = account.get("role")
    college_id = ACTIVE_COLLEGE_ID.get()
    if role == "Warden":
        hostel_block = account.get("hostel_block") or ""
        if not hostel_block or hostel_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
    conn = get_conn()
    try:
        if role == "Staff":
            dept_key = str(account.get("department") or account.get("user_id") or "").strip().upper()
            dept_row = db_exec(
                conn,
                "SELECT title FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row and dept_row["title"]:
                rows = db_exec(
                    conn,
                    "SELECT * FROM complaints WHERE college_id = ? AND (UPPER(category) = ? OR LOWER(routed_to) = LOWER(?))",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                rows = db_exec(
                    conn,
                    "SELECT * FROM complaints WHERE college_id = ? AND UPPER(category) = ?",
                    (college_id, dept_key),
                ).fetchall()
        elif hostel_block != "All":
            rows = db_exec(
                conn,
                "SELECT * FROM complaints WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)",
                (college_id, hostel_block),
            ).fetchall()
        else:
            rows = db_exec(
                conn,
                "SELECT * FROM complaints WHERE college_id = ?",
                (college_id,),
            ).fetchall()
    finally:
        conn.close()
    tr_html = "".join([
        f"<tr><td>{html_escape(str(c['ticket_id'] or ''))}</td><td>{html_escape(str(c['student_name'] or ''))} ({html_escape(str(c['student_id'] or ''))})</td><td>{html_escape(str(c['hostel_block'] or ''))} ({html_escape(str(c['room'] or ''))})</td><td>{html_escape(str(c['routed_to'] or ''))}</td><td>{html_escape(str(c['summary'] or ''))}</td><td>{html_escape(str(c['status'] or ''))}</td><td>{html_escape(str(c['created_at'] or ''))}</td></tr>"
        for c in rows
    ])
    html = f"""
    <html><head><title>SVNIT Grievance Report</title>
    <style>body{{font-family:'Inter',Arial,sans-serif;padding:30px;color:#111827;}} table{{width:100%;border-collapse:collapse;margin-top:20px;}} th,td{{border:1px solid #d1d5db;padding:10px;text-align:left;font-size:13px;}} th{{background:#f3f4f6;}}</style>
    </head><body onload="window.print()">
    <h2>Sardar Vallabhbhai National Institute of Technology, Surat</h2>
    <h3>Official Hostel Grievance Audit Report</h3>
    <p><strong>Hostel Scope:</strong> {html_escape(hostel_block)} | <strong>Total Tickets:</strong> {len(rows)} | <strong>Generated:</strong> {datetime.now().strftime('%Y-%m-%d %H:%M')}</p>
    <table><thead><tr><th>Ticket ID</th><th>Resident</th><th>Hostel & Room</th><th>Department</th><th>Summary</th><th>Status</th><th>Timestamp</th></tr></thead>
    <tbody>{tr_html}</tbody></table></body></html>
    """
    return HTMLResponse(content=html)


@app.get("/api/unicore/events/export-pdf", response_class=HTMLResponse)
def export_events_pdf(year: str = "2026", club_id: str = "All", request: Request = None):
    _require_roles(request, "Dean", "Founder", "Staff")
    safe_year = html_escape(year)
    safe_club_id = html_escape(club_id)
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND date LIKE ? AND (status = 'Approved' OR status = 'Completed')",
            (ACTIVE_COLLEGE_ID.get(), f"{year}%"),
        ).fetchall()
    finally:
        conn.close()
    if club_id != "All":
        rows = [e for e in rows if str(e["club_id"] or "").upper() == club_id.upper()]
    club_counts = {}
    for e in rows:
        club_counts[e["club_id"]] = club_counts.get(e["club_id"], 0) + 1
    summary_rows = "".join([
        f"<tr><td><strong>{html_escape(str(cid or ''))}</strong></td><td>{cnt} Events Conducted</td></tr>"
        for cid, cnt in club_counts.items()
    ])
    event_rows = "".join([
        f"<tr><td>{html_escape(str(e['event_id'] or ''))}</td><td>{html_escape(str(e['club_id'] or ''))}</td><td>{html_escape(str(e['title'] or ''))}</td><td>{html_escape(str(e['date'] or ''))} ({html_escape(str(e['start_time'] or ''))}-{html_escape(str(e['end_time'] or ''))})</td><td>{html_escape(str(e['venue'] or ''))}</td><td>{len(json.loads(e['rsvps'] or '[]'))}</td><td>{html_escape(str(e['status'] or ''))}</td></tr>"
        for e in rows
    ])
    html = f"""
    <html><head><title>SVNIT Annual Club Events Report - {safe_year}</title>
    <style>body{{font-family:'Inter',Arial,sans-serif;padding:30px;color:#111827;}} table{{width:100%;border-collapse:collapse;margin-top:16px;margin-bottom:28px;}} th,td{{border:1px solid #d1d5db;padding:10px;text-align:left;font-size:13px;}} th{{background:#f3f4f6;}}</style>
    </head><body onload="window.print()">
    <h2>Sardar Vallabhbhai National Institute of Technology, Surat</h2>
    <h3>Office of the Dean Student Welfare — Annual Events Report ({safe_year})</h3>
    <p><strong>Total Approved / Completed Events in {safe_year}:</strong> {len(rows)} Events | <strong>Club Filter:</strong> {safe_club_id}</p>
    <h4>1. Club-Wise Event Breakdown</h4>
    <table><thead><tr><th>Club Chapter</th><th>Total Events Conducted</th></tr></thead><tbody>{summary_rows}</tbody></table>
    <h4>2. Complete Event Ledger</h4>
    <table><thead><tr><th>Event ID</th><th>Club</th><th>Event Title</th><th>Date & Time</th><th>Venue</th><th>Student RSVPs</th><th>Status</th></tr></thead>
    <tbody>{event_rows}</tbody></table></body></html>
    """
    return HTMLResponse(content=html)


def _require_club_owner_or_admin(request: Request, club_id: str) -> dict:
    account = _require_roles(request, "ClubOrganizer", "Dean", "Founder")
    target_club = (club_id or "").strip().upper()
    if account["role"] == "ClubOrganizer" and target_club != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="You can only manage your own club.")
    return account


def _require_https_url_if_present(value: Optional[str], label: str) -> str:
    cleaned = (value or "").strip()
    if cleaned and not _is_valid_https_url(cleaned):
        raise HTTPException(status_code=400, detail=f"{label} must be a valid https:// URL.")
    return cleaned


_ALLOWED_APPROVAL_ACTIONS = frozenset({"Approved", "Rejected", "Pending Dean Approval", "Completed"})


@app.get("/api/unicore/clubs")
def get_clubs():
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT * FROM clubs WHERE college_id = ? ORDER BY club_id ASC",
            (ACTIVE_COLLEGE_ID.get(),),
        ).fetchall()
    finally:
        conn.close()
    result = []
    for r in rows:
        d = dict(r)
        d["members"] = json.loads(d["members"] or "[]")
        d["gallery"] = json.loads(d["gallery"] or "[]")
        result.append(d)
    return result


@app.post("/api/unicore/clubs/update-info")
def update_club_info(req: ClubUpdateInfoReq, request: Request):
    _require_club_owner_or_admin(request, req.club_id)
    college_id = ACTIVE_COLLEGE_ID.get()
    club_key = req.club_id.strip().upper()
    _require_https_url_if_present(req.banner_url, "Banner URL")
    _require_https_url_if_present(req.logo_url, "Logo URL")
    conn = get_conn()
    try:
        existing = db_exec(
            conn,
            "SELECT 1 FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Club not found.")
        db_exec(
            conn,
            "UPDATE clubs SET mission = ?, extra_dean_info = ?, faculty_advisor = COALESCE(?, faculty_advisor), head_coordinator = COALESCE(?, head_coordinator) WHERE college_id = ? AND UPPER(club_id) = ?",
            (req.mission, req.extra_dean_info, req.faculty_advisor, req.head_coordinator, college_id, club_key),
        )
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        res = dict(row)
        res["members"] = json.loads(res["members"] or "[]")
        res["gallery"] = json.loads(res["gallery"] or "[]")
        return {"success": True, "club": res}
    finally:
        conn.close()


@app.post("/api/unicore/clubs/add-member")
def add_club_member(req: ClubMemberAddReq, request: Request):
    _require_club_owner_or_admin(request, req.club_id)
    college_id = ACTIVE_COLLEGE_ID.get()
    club_key = req.club_id.strip().upper()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        members = json.loads(row["members"] or "[]")
        members.append({
            "name": req.name.strip(),
            "roll": req.roll.strip().upper(),
            "position": req.position.strip(),
            "phone": (req.phone or "").strip(),
            "year": (req.year or "").strip(),
            "department": (req.department or "").strip(),
        })
        db_exec(
            conn,
            "UPDATE clubs SET members = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(members), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@app.post("/api/unicore/clubs/remove-member")
def remove_club_member(req: ClubMemberRemoveReq, request: Request):
    _require_club_owner_or_admin(request, req.club_id)
    college_id = ACTIVE_COLLEGE_ID.get()
    club_key = req.club_id.strip().upper()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        members = json.loads(row["members"] or "[]")
        if 0 <= req.index < len(members):
            members.pop(req.index)
        db_exec(
            conn,
            "UPDATE clubs SET members = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(members), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@app.post("/api/unicore/clubs/add-gallery")
def add_club_gallery(req: ClubGalleryAddReq, request: Request):
    _require_club_owner_or_admin(request, req.club_id)
    media_url = _require_https_url_if_present(req.media_url, "Media URL")
    if not media_url:
        raise HTTPException(status_code=400, detail="Media URL is required.")
    college_id = ACTIVE_COLLEGE_ID.get()
    club_key = req.club_id.strip().upper()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        gallery = json.loads(row["gallery"] or "[]")
        gallery.insert(0, {
            "media_type": req.media_type,
            "media_url": media_url,
            "caption": req.caption.strip(),
            "timestamp": datetime.now().strftime("%Y-%m-%d"),
        })
        db_exec(
            conn,
            "UPDATE clubs SET gallery = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(gallery), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@app.get("/api/unicore/events")
def get_events():
    college_id = ACTIVE_COLLEGE_ID.get()
    cache_key = ("events", college_id)
    cached = _HOT_READ_CACHE.get(cache_key)
    if cached is not None:
        return cached
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? ORDER BY date DESC",
            (college_id,),
        ).fetchall()
        album_rows = db_exec(
            conn,
            "SELECT album_id, event_id, album_url, caption, created_at FROM event_photo_albums WHERE college_id = ? ORDER BY created_at DESC",
            (college_id,),
        ).fetchall()
    finally:
        conn.close()

    albums_by_event: Dict[str, List[Dict]] = {}
    for album_row in album_rows:
        album = dict(album_row)
        albums_by_event.setdefault(album["event_id"], []).append(album)
    result = []
    for r in rows:
        d = dict(r)
        d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
        d["rsvps"] = json.loads(d["rsvps"] or "[]")
        d["feedbacks"] = _event_feedback_without_identity(json.loads(d["feedbacks"] or "[]"))
        d["is_completed"] = _is_event_completed(d)
        d["photo_albums"] = albums_by_event.get(d["event_id"], [])
        d["ai_audit"] = json.loads(d["ai_audit"] or "{}") if d["ai_audit"] else None
        result.append(d)
    _HOT_READ_CACHE.set(cache_key, result, 10.0)
    return result


@app.post("/api/unicore/events/propose")
def propose_event(req: EventRequisitionReq, request: Request):
    account = _require_club_owner_or_admin(request, req.club_id)
    image_url = _require_https_url_if_present(req.image_url, "Image URL")
    registration_link = _require_https_url_if_present(req.registration_link, "Registration URL")
    college_id = ACTIVE_COLLEGE_ID.get()
    club_key = str(account["user_id"]).upper() if account["role"] == "ClubOrganizer" else req.club_id.strip().upper()
    conn = get_conn()
    try:
        event_id = f"EVT-{uuid.uuid4().hex[:12].upper()}"
        db_exec(
            conn,
            """
            INSERT INTO events
                (college_id, event_id, club_id, title, date, start_time, end_time, venue, status, submitted_by,
                 description, budget, funding_source, chief_guest, expected_attendance, logistics_needs,
                 image_url, registration_link, custom_fields, rsvps, feedbacks, ai_audit)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                college_id, event_id, club_key, req.title, req.date, req.start_time, req.end_time, req.venue,
                "Pending Dean Approval", account["full_name"], req.description or "", req.budget or "Not Specified",
                req.funding_source or "Institute / Self", req.chief_guest or "None", req.expected_attendance or "100+",
                req.logistics_needs or "Standard Venue Setup", image_url, registration_link,
                json.dumps(req.custom_fields or []), json.dumps([]), json.dumps([]), json.dumps({}),
            ),
        )
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {"success": True, "event_id": event_id, "message": "Event proposal submitted to Dean for approval!"}
    finally:
        conn.close()


@app.post("/api/unicore/events/approve")
def approve_event(event_id: str = Query(...), action: str = Query(...), request: Request = None):
    _require_roles(request, "Dean", "Founder")
    if action not in _ALLOWED_APPROVAL_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported event approval status.")
    conn = get_conn()
    college_id = ACTIVE_COLLEGE_ID.get()
    try:
        result = db_exec(
            conn,
            "UPDATE events SET status = ? WHERE college_id = ? AND event_id = ?",
            (action, college_id, event_id),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Event not found.")
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {"success": True}
    finally:
        conn.close()


@app.post("/api/unicore/events/delete")
def delete_event(request: Request, event_id: str = Query(...)):
    account = _require_roles(request, "ClubOrganizer", "Dean", "Founder")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found.")
        if account["role"] == "ClubOrganizer" and str(row["club_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own club's events.")
        db_exec(conn, "DELETE FROM event_photo_albums WHERE college_id = ? AND event_id = ?", (college_id, event_id))
        db_exec(conn, "DELETE FROM events WHERE college_id = ? AND event_id = ?", (college_id, event_id))
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {"success": True, "message": "Event permanently deleted from everywhere."}
    finally:
        conn.close()


@app.post("/api/unicore/events/rsvp")
def rsvp_event(req: EventRsvpReq, request: Request):
    account = _require_roles(request, "Student")
    uid = account["user_id"].strip().upper()
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found")
        if str(row["status"] or "").strip() not in {"Approved", "Completed"}:
            raise HTTPException(status_code=409, detail="RSVP is only open for approved events.")
        rsvps = json.loads(row["rsvps"] or "[]")
        if uid in [x.upper() for x in rsvps]:
            rsvps = [x for x in rsvps if x.upper() != uid]
            attending = False
        else:
            rsvps.append(uid)
            attending = True
        db_exec(
            conn,
            "UPDATE events SET rsvps = ? WHERE college_id = ? AND event_id = ?",
            (json.dumps(rsvps), college_id, req.event_id),
        )
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {
            "success": True,
            "attending": attending,
            "rsvps": rsvps,
            "message": "RSVP Confirmed! You are marked as attending." if attending else "RSVP Cancelled.",
        }
    finally:
        conn.close()


@app.post("/api/unicore/events/feedback")
def submit_event_feedback(req: EventFeedbackReq, request: Request):
    account = _require_roles(request, "Student")
    if req.rating < 1 or req.rating > 5:
        raise HTTPException(status_code=400, detail="Choose a rating from 1 to 5.")
    review = req.review.strip()
    if not review or len(review) > 2000:
        raise HTTPException(status_code=400, detail="Feedback must be between 1 and 2,000 characters.")
    college_id = ACTIVE_COLLEGE_ID.get()

    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found")
        if not _is_event_completed(row):
            raise HTTPException(status_code=409, detail="Feedback is available after the event is completed.")
        feedbacks = json.loads(row["feedbacks"] or "[]")
        student_id = account["user_id"].upper()
        if any(str(feedback.get("student_id", "")).upper() == student_id for feedback in feedbacks if isinstance(feedback, dict)):
            raise HTTPException(status_code=409, detail="You have already submitted feedback for this event.")
        feedbacks.append({"student_id": student_id, "rating": req.rating, "review": review})
        all_r = [feedback["rating"] for feedback in feedbacks]
        avg_r = round(sum(all_r) / len(all_r), 1)
        rsvps = json.loads(row["rsvps"] or "[]")
        ai_audit = {"total_attendees": len(rsvps), "average_rating": avg_r, "sentiment": "Positive" if avg_r >= 4 else "Constructive"}
        db_exec(
            conn,
            "UPDATE events SET feedbacks = ?, ai_audit = ? WHERE college_id = ? AND event_id = ?",
            (json.dumps(feedbacks), json.dumps(ai_audit), college_id, req.event_id),
        )
        conn.commit()
        row = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        res = dict(row)
        res["custom_fields"] = json.loads(res["custom_fields"] or "[]")
        res["rsvps"] = json.loads(res["rsvps"] or "[]")
        res["feedbacks"] = _event_feedback_without_identity(json.loads(res["feedbacks"] or "[]"))
        res["ai_audit"] = json.loads(res["ai_audit"] or "{}")
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {"success": True, "event": res}
    finally:
        conn.close()


@app.post("/api/unicore/events/photo-albums")
def add_event_photo_album(req: EventPhotoAlbumReq, request: Request):
    account = _require_roles(request, "ClubOrganizer")

    album_url = req.album_url.strip()
    parsed_url = urlparse(album_url)
    if parsed_url.scheme != "https" or (parsed_url.hostname or "").lower() != "drive.google.com":
        raise HTTPException(status_code=400, detail="Use a secure Google Drive album link.")
    caption = req.caption.strip()
    if not caption or len(caption) > 120:
        raise HTTPException(status_code=400, detail="Enter an album caption up to 120 characters.")
    college_id = ACTIVE_COLLEGE_ID.get()

    conn = get_conn()
    try:
        event = db_exec(
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Event not found.")
        if str(event["club_id"]).upper() != account["user_id"].upper():
            raise HTTPException(status_code=403, detail="You can only add photos to your club's events.")
        if not _is_event_completed(event):
            raise HTTPException(status_code=409, detail="Photo albums can be published after the event is completed.")

        album = {
            "album_id": f"ALB-{uuid.uuid4().hex[:12].upper()}",
            "event_id": req.event_id,
            "album_url": album_url,
            "caption": caption,
            "created_at": datetime.now().isoformat(timespec="seconds"),
        }
        db_exec(
            conn,
            "INSERT INTO event_photo_albums (college_id, album_id, event_id, club_id, album_url, caption, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (college_id, album["album_id"], req.event_id, account["user_id"], album_url, caption, album["created_at"]),
        )
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("events", college_id))
        return {"success": True, "album": album}
    finally:
        conn.close()


@app.get("/api/notices")
def get_notices(request: Request):
    account = request.state.user
    role = account["role"]
    college_id = ACTIVE_COLLEGE_ID.get()
    if role == "ClubOrganizer":
        scope_key = f"CLUB:{account['user_id'].upper()}"
    elif role in {"Dean", "Founder"}:
        scope_key = "ADMIN"
    else:
        scope_key = "PUBLIC"
    cache_key = ("notices", college_id, scope_key)
    cached = _HOT_READ_CACHE.get(cache_key)
    if cached is not None:
        return cached
    conn = get_conn()
    try:
        if role == "ClubOrganizer":
            rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND UPPER(club_id) = ? ORDER BY created_at DESC",
                (college_id, account["user_id"].upper()),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND status = 'Approved' ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
    finally:
        conn.close()
    result = []
    for r in rows:
        d = dict(r)
        d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
        result.append(d)
    _HOT_READ_CACHE.set(cache_key, result, 10.0)
    return result


@app.post("/api/notices/propose")
def propose_notice(req: NoticeCreateReq, request: Request):
    account = _require_roles(request, "ClubOrganizer", "Dean", "Founder")
    image_url = _require_https_url_if_present(req.image_url, "Image URL")
    registration_link = _require_https_url_if_present(req.registration_link, "Registration URL")
    notice_id = f"NOT-{uuid.uuid4().hex[:12].upper()}"
    created_at = datetime.now().strftime("%Y-%m-%d")
    college_id = ACTIVE_COLLEGE_ID.get()
    if req.attachment_base64 and r2_storage.is_r2_configured():
        try:
            raw_b64 = req.attachment_base64.split(",", 1)[-1].strip()
            attachment_bytes = base64.b64decode(raw_b64, validate=True)
            safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", req.attachment_filename or "attachment")[:80]
            uploaded = r2_storage.upload_object(
                f"{college_id}/notices/{notice_id}/{safe_name}",
                attachment_bytes,
                content_type=req.attachment_content_type or "application/octet-stream",
            )
            if uploaded and uploaded.get("url"):
                image_url = uploaded["url"]
        except Exception as upload_err:
            logger.warning("R2 notice attachment upload skipped: %s", upload_err)
    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO notices
                (college_id, notice_id, club_id, title, message, target_branch, target_year, image_url,
                 registration_link, custom_fields, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                college_id, notice_id, str(account["user_id"]).upper(), req.title, req.message,
                req.target_branch, req.target_year, image_url,
                registration_link, json.dumps(req.custom_fields or []),
                "Pending Dean Approval", created_at,
            ),
        )
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("notices", college_id))
        return {"success": True, "notice_id": notice_id, "message": "Notice submitted to Dean for approval!"}
    finally:
        conn.close()


@app.post("/api/notices/approve")
def approve_notice(notice_id: str = Query(...), action: str = Query(...), request: Request = None):
    _require_roles(request, "Dean", "Founder")
    if action not in _ALLOWED_APPROVAL_ACTIONS:
        raise HTTPException(status_code=400, detail="Unsupported notice approval status.")
    conn = get_conn()
    college_id = ACTIVE_COLLEGE_ID.get()
    try:
        result = db_exec(
            conn,
            "UPDATE notices SET status = ? WHERE college_id = ? AND notice_id = ?",
            (action, college_id, notice_id),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Notice not found.")
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("notices", college_id))
        return {"success": True}
    finally:
        conn.close()


@app.post("/api/notices/delete")
def delete_notice(request: Request, notice_id: str = Query(...)):
    account = _require_roles(request, "ClubOrganizer", "Dean", "Founder")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM notices WHERE college_id = ? AND notice_id = ?",
            (college_id, notice_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Notice not found.")
        if account["role"] == "ClubOrganizer" and str(row["club_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own club's notices.")
        db_exec(conn, "DELETE FROM notices WHERE college_id = ? AND notice_id = ?", (college_id, notice_id))
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("notices", college_id))
        return {"success": True, "message": "Notice permanently deleted from everywhere."}
    finally:
        conn.close()


@app.post("/api/complaints/delete")
def delete_complaint(ticket_id: str = Query(...), request: Request = None):
    account = _require_roles(request, "Student", "Warden", "Dean", "Founder")
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        row = db_exec(
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        role = account["role"]
        if role == "Student" and str(row["student_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own complaints.")
        if role == "Warden" and str(row["hostel_block"] or "").casefold() != str(account.get("hostel_block") or "").casefold():
            raise HTTPException(status_code=403, detail="You can only delete complaints in your assigned hostel.")
        db_exec(conn, "DELETE FROM complaints WHERE college_id = ? AND ticket_id = ?", (college_id, ticket_id))
        conn.commit()
        return {"success": True, "message": "Complaint deleted."}
    finally:
        conn.close()


_FCM_TOKEN_CACHE: Dict[str, Any] = {"access_token": "", "expires_at": 0.0}
_FCM_TOKEN_LOCK = threading.Lock()


def _get_fcm_access_token(service_account: Dict[str, Any]) -> Optional[str]:
    now = time.time()
    with _FCM_TOKEN_LOCK:
        if _FCM_TOKEN_CACHE["access_token"] and now < float(_FCM_TOKEN_CACHE["expires_at"]) - 60:
            return _FCM_TOKEN_CACHE["access_token"]

    client_email = str(service_account.get("client_email") or "").strip()
    private_key_pem = str(service_account.get("private_key") or "").strip()
    token_uri = str(service_account.get("token_uri") or "https://oauth2.googleapis.com/token").strip()
    if not client_email or not private_key_pem:
        return None

    from cryptography.hazmat.primitives import hashes as crypto_hashes, serialization as crypto_serialization
    from cryptography.hazmat.primitives.asymmetric import padding as crypto_padding

    header_b64 = base64.urlsafe_b64encode(
        json.dumps({"alg": "RS256", "typ": "JWT"}).encode("utf-8")
    ).decode("ascii").rstrip("=")
    iat = int(now)
    claim_b64 = base64.urlsafe_b64encode(
        json.dumps(
            {
                "iss": client_email,
                "scope": "https://www.googleapis.com/auth/firebase.messaging",
                "aud": token_uri,
                "iat": iat,
                "exp": iat + 3600,
            }
        ).encode("utf-8")
    ).decode("ascii").rstrip("=")
    signing_input = f"{header_b64}.{claim_b64}".encode("ascii")
    private_key = crypto_serialization.load_pem_private_key(
        private_key_pem.encode("utf-8"),
        password=None,
    )
    signature = private_key.sign(signing_input, crypto_padding.PKCS1v15(), crypto_hashes.SHA256())
    jwt_assertion = f"{header_b64}.{claim_b64}." + base64.urlsafe_b64encode(signature).decode("ascii").rstrip("=")

    req = URLRequest(
        token_uri,
        data=urlencode(
            {
                "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
                "assertion": jwt_assertion,
            }
        ).encode("utf-8"),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urlopen(req, timeout=5) as resp:
        token_payload = json.loads(resp.read().decode("utf-8"))
    access_token = str(token_payload.get("access_token") or "")
    expires_in = int(token_payload.get("expires_in") or 3600)
    if access_token:
        with _FCM_TOKEN_LOCK:
            _FCM_TOKEN_CACHE["access_token"] = access_token
            _FCM_TOKEN_CACHE["expires_at"] = now + expires_in
    return access_token or None


def send_push_notification(
    user_id: str,
    title: str,
    body: str,
    data: Optional[Dict[str, Any]] = None,
    college_id: Optional[str] = None,
) -> bool:
    raw_sa = os.getenv("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
    if not raw_sa:
        logger.debug("FCM push no-op for %s: FIREBASE_SERVICE_ACCOUNT_JSON is not set.", user_id)
        return False

    target_college = (college_id or ACTIVE_COLLEGE_ID.get() or "SVNIT").strip().upper()
    target_user = str(user_id or "").strip().upper()
    if not target_user:
        return False

    try:
        service_account = json.loads(raw_sa)
        project_id = str(service_account.get("project_id") or "").strip()
        if not project_id:
            return False

        conn = get_conn()
        try:
            rows = db_exec(
                conn,
                "SELECT fcm_token FROM device_push_tokens WHERE college_id = ? AND UPPER(user_id) = ?",
                (target_college, target_user),
            ).fetchall()
        finally:
            conn.close()

        tokens = [str(r["fcm_token"]).strip() for r in rows if r and r["fcm_token"]]
        if not tokens:
            return False

        access_token = _get_fcm_access_token(service_account)
        if not access_token:
            return False

        endpoint = f"https://fcm.googleapis.com/v1/projects/{project_id}/messages:send"
        string_data = {str(k): str(v) for k, v in (data or {}).items() if v is not None}
        delivered = False
        for token in tokens:
            message_payload = {
                "message": {
                    "token": token,
                    "notification": {"title": title[:120], "body": body[:400]},
                    "data": string_data,
                    "android": {"priority": "high"},
                }
            }
            req = URLRequest(
                endpoint,
                data=json.dumps(message_payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            with urlopen(req, timeout=5) as resp:
                if 200 <= getattr(resp, "status", 200) < 300:
                    delivered = True
        return delivered
    except Exception as error:
        logger.warning("FCM push notification error for %s: %s", target_user, error)
        return False


@app.post("/api/devices/push-token")
def register_device_push_token(req: DevicePushTokenReq, request: Request):
    account = request.state.user
    college_id = ACTIVE_COLLEGE_ID.get()
    user_id = str(account["user_id"]).strip().upper()
    fcm_token = req.token.strip()
    platform = (req.platform or "android").strip().lower()[:32] or "android"
    if platform not in {"android", "ios", "web"}:
        platform = "android"
    token_id = hashlib.sha256(f"{user_id}:{fcm_token}".encode("utf-8")).hexdigest()[:32]
    updated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")

    conn = get_conn()
    try:
        db_exec(
            conn,
            """
            INSERT INTO device_push_tokens (college_id, token_id, user_id, fcm_token, platform, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (college_id, token_id) DO UPDATE SET
                platform = excluded.platform,
                updated_at = excluded.updated_at
            """,
            (college_id, token_id, user_id, fcm_token, platform, updated_at),
        )
        conn.commit()
        return {"success": True, "token_id": token_id, "platform": platform}
    finally:
        conn.close()


@app.get("/api/app/latest-apk")
def get_latest_apk_endpoint():
    download_url = r2_storage.get_latest_apk_download_url()
    if not download_url:
        return {
            "configured": False,
            "download_url": None,
            "detail": "Cloudflare R2 storage is not configured yet.",
        }
    return {
        "configured": True,
        "download_url": download_url,
    }


@app.post("/api/storage/presign-upload")
def presign_r2_upload(req: PresignUploadReq, request: Request):
    account = request.state.user
    allowed_scopes = {"student_photo", "student_document", "notice_attachment"}
    scope = req.scope.strip().lower()
    if scope not in allowed_scopes:
        raise HTTPException(status_code=400, detail="Unsupported upload scope.")
    if not r2_storage.is_r2_configured():
        return {
            "configured": False,
            "upload_url": None,
            "download_url": None,
            "detail": "Cloudflare R2 storage is not configured; using fallback storage.",
        }
    safe_name = re.sub(r"[^A-Za-z0-9._-]", "_", req.filename.strip())[:80] or "upload.bin"
    college_id = ACTIVE_COLLEGE_ID.get()
    user_id = str(account["user_id"]).strip().upper()
    object_key = f"{college_id}/{scope}/{user_id}/{uuid.uuid4().hex[:12]}-{safe_name}"
    presigned = r2_storage.generate_presigned_put_url(
        object_key,
        content_type=req.content_type or "application/octet-stream",
    )
    return {
        "configured": True,
        **presigned,
        "download_url": r2_storage.resolve_object_url(object_key),
    }


import importlib as _importlib

_attendance_v2_module_name = (
    f"{__package__}.attendance_v2" if __package__ else "attendance_v2"
)
_attendance_v2_module = _importlib.import_module(_attendance_v2_module_name)
_attendance_v2_module.install(app, globals())
_attendance_v2_link_student_records = (
    lambda conn, tenant_id, student_id: _attendance_v2_module.link_student_records(
        conn, globals(), tenant_id, student_id
    )
)
_attendance_v2_provision_approved_staff = (
    lambda conn, tenant_id, claims: _attendance_v2_module.create_approved_staff(
        conn, globals(), tenant_id, claims
    )
)


class BeaconHardwareRegistrationReq(BaseModel):
    room_id: str = Field(min_length=1, max_length=12)
    mac_address: str = Field(min_length=8, max_length=64)
    node_mode: str = Field(min_length=1, max_length=16)
    firmware_version: str = Field(default="", max_length=32)
    event: str = Field(default="provisioned", max_length=16)


class BeaconAdminCommandReq(BaseModel):
    op: str = Field(min_length=1, max_length=20)
    room_id: str = Field(default="", max_length=12)


def _beacon_provisioning_admin(request: Request) -> dict:
    return _require_roles(request, "admin", "dean", "beaconmanager")


def _get_or_create_classroom_beacon_secrets(conn, college_id: str) -> tuple[str, str]:
    row = db_fetchone(
        conn,
        "SELECT active_secret_enc, previous_secret_enc FROM classroom_beacon_settings WHERE college_id = ?",
        (college_id,),
    )
    if not row:
        active_secret = (
            os.getenv("CLASSROOM_BEACON_HMAC_SECRET", "").strip()
            or secrets.token_urlsafe(48)
        )
        encrypted = _beacon_signing_cipher().encrypt(active_secret.encode("utf-8")).decode("ascii")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        try:
            db_exec(
                conn,
                """
                INSERT INTO classroom_beacon_settings
                    (college_id, active_secret_enc, previous_secret_enc, updated_at)
                VALUES (?, ?, '', ?)
                """,
                (college_id, encrypted, now),
            )
            conn.commit()
            return active_secret, ""
        except DB_INTEGRITY_ERRORS:
            conn.rollback()
            row = db_fetchone(
                conn,
                "SELECT active_secret_enc, previous_secret_enc FROM classroom_beacon_settings WHERE college_id = ?",
                (college_id,),
            )
            if not row:
                raise
    try:
        cipher = _beacon_signing_cipher()
        active_secret = cipher.decrypt(row["active_secret_enc"].encode("ascii")).decode("utf-8")
        previous_secret = (
            cipher.decrypt(row["previous_secret_enc"].encode("ascii")).decode("utf-8")
            if row["previous_secret_enc"] else ""
        )
    except (InvalidToken, UnicodeDecodeError, KeyError) as error:
        logger.exception("Could not decrypt classroom beacon key for college %s.", college_id)
        raise HTTPException(status_code=503, detail="The classroom beacon key is unavailable.") from error
    if len(active_secret) < 32 or (previous_secret and len(previous_secret) < 32):
        raise HTTPException(status_code=503, detail="The stored classroom beacon key is invalid.")
    return active_secret, previous_secret


def _classroom_record_parts(
    record: Dict[str, Any], session_id: str, secret_candidates: Optional[List[str]] = None
) -> tuple:
    record_session = str(record.get("session_id") or session_id).strip().lower()
    roll_no = str(record.get("roll_no") or "").strip()
    device_hash = str(record.get("device_key_hash") or "").strip().lower()
    nonce = str(record.get("rolling_nonce") or "").strip().lower()
    signature = str(record.get("beacon_sig") or "").strip().lower()
    try:
        session_bytes = bytes.fromhex(record_session)
        device_bytes = bytes.fromhex(device_hash)
        nonce_bytes = bytes.fromhex(nonce)
        signature_bytes = bytes.fromhex(signature)
        offset_sec = int(record.get("offset_sec", 0))
        rssi = int(record.get("rssi", -127))
        flags = int(record.get("flags", 0))
        roll_bytes = roll_no.encode("ascii")
    except (TypeError, ValueError, UnicodeEncodeError) as error:
        raise HTTPException(status_code=400, detail="A classroom attendance record has invalid binary fields.") from error
    if (
        len(session_bytes) != 8
        or session_bytes.hex() != session_id.lower()
        or not 1 <= len(roll_bytes) <= 16
        or len(device_bytes) != 16
        or len(nonce_bytes) != 4
        or len(signature_bytes) != 16
        or not 0 <= offset_sec <= 65535
        or not -128 <= rssi <= 0
        or not 0 <= flags <= 255
    ):
        raise HTTPException(status_code=400, detail="A classroom attendance record has invalid field lengths or ranges.")
    payload = (
        roll_bytes.ljust(16, b"\0")
        + device_bytes
        + session_bytes
        + nonce_bytes
        + offset_sec.to_bytes(2, "little")
        + rssi.to_bytes(1, "big", signed=True)
        + flags.to_bytes(1, "big")
    )
    supplied_payload = record.get("record_payload")
    if supplied_payload:
        try:
            if bytes.fromhex(str(supplied_payload)) != payload:
                raise HTTPException(status_code=400, detail="Record fields do not match the binary attendance payload.")
        except ValueError as error:
            raise HTTPException(status_code=400, detail="The binary attendance payload is invalid.") from error
    candidates = secret_candidates or [CLASSROOM_BEACON_HMAC_SECRET]
    signature_valid = any(
        hmac.compare_digest(
            signature_bytes,
            hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).digest()[:16],
        )
        for secret in candidates
        if secret
    )
    if not signature_valid:
        raise HTTPException(status_code=400, detail=f"Invalid beacon signature for roll number {roll_no}.")
    return roll_no, device_hash, rssi, signature_bytes.hex(), record_session


def _classroom_faculty_account(request: Request) -> dict:
    account = _require_roles(request, "faculty", "admin", "dean")
    return account


def _classroom_firmware_metadata(request: Request) -> dict:
    firmware_root = Path(__file__).resolve().parent.parent / "frontend" / "public" / "firmware"
    manifest_path = firmware_root / "manifest.json"
    manifest = {}
    if manifest_path.is_file():
        try:
            with manifest_path.open("r", encoding="utf-8") as manifest_file:
                loaded = json.load(manifest_file)
            if isinstance(loaded, dict):
                manifest = loaded
        except (OSError, json.JSONDecodeError):
            logger.exception("Could not read the classroom firmware manifest.")

    filenames = {
        "bootloader": "bootloader.bin",
        "partitions": "partitions.bin",
        "boot_app0": "boot_app0.bin",
        "firmware": "firmware.bin",
    }
    configured_base = os.getenv("CLASSROOM_FIRMWARE_BASE_URL", "").strip().rstrip("/")
    r2_configured = r2_storage.is_r2_configured()
    if not manifest and r2_configured:
        try:
            config = r2_storage.r2_config()
            remote_manifest = r2_storage.get_r2_client().get_object(
                Bucket=config["bucket_name"],
                Key="firmware/classroom/manifest.json",
            )
            loaded = json.loads(remote_manifest["Body"].read().decode("utf-8"))
            if isinstance(loaded, dict):
                manifest = loaded
        except (BotoCoreError, ImportError, OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError):
            logger.exception("Could not load the classroom firmware manifest from R2.")
    if r2_configured:
        image_urls = {
            key: r2_storage.resolve_object_url(f"firmware/classroom/{filename}")
            for key, filename in filenames.items()
        }
        manifest_url = r2_storage.resolve_object_url("firmware/classroom/manifest.json")
    else:
        base_url = configured_base or "/firmware"
        image_urls = {key: f"{base_url}/{filename}" for key, filename in filenames.items()}
        manifest_url = f"{base_url}/manifest.json"
    local_images_available = all((firmware_root / name).is_file() for name in filenames.values())
    available = bool(manifest) and (r2_configured or local_images_available)
    return {
        **manifest,
        "available": available,
        "version": str(manifest.get("version") or os.getenv("CLASSROOM_FIRMWARE_VERSION", "1.2.0")),
        "manifest_url": manifest_url,
        "images": {
            key: {"filename": filename, "url": image_urls[key]}
            for key, filename in filenames.items()
        },
    }


@app.get("/api/admin/beacon-provisioning-bundle")
def get_beacon_provisioning_bundle(request: Request):
    _beacon_provisioning_admin(request)
    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        active_secret, previous_secret = _get_or_create_classroom_beacon_secrets(conn, college_id)
        inventory = db_exec(
            conn,
            """
            SELECT mac_address, room_id, node_mode, firmware_version,
                   last_provisioned_at, last_reset_at, updated_at
            FROM beacon_hardware_nodes
            WHERE college_id = ?
            ORDER BY node_mode, room_id, mac_address
            """,
            (college_id,),
        ).fetchall()
        beacon_meta_by_room = {}
        if _attendance_v2_beacons_table_exists(conn):
            for b_row in db_exec(
                conn,
                "SELECT id, name, beacon_code FROM attendance_v2_beacons WHERE college_id = ? AND scope = 'CLASS'",
                (college_id,),
            ).fetchall():
                room_key = str(b_row["name"] or "").strip().lower()
                if room_key:
                    beacon_meta_by_room[room_key] = {
                        "classroom_beacon_id": str(b_row["id"] or ""),
                        "beacon_code": str(b_row["beacon_code"] or ""),
                    }
        inventory_items = []
        for row in inventory:
            item = dict(row)
            meta = beacon_meta_by_room.get(str(item.get("room_id") or "").strip().lower(), {})
            item["beacon_code"] = meta.get("beacon_code", "")
            item["classroom_beacon_id"] = meta.get("classroom_beacon_id", "")
            inventory_items.append(item)
        return {
            "college_id": college_id,
            "hmac_secret": active_secret,
            "previous_hmac_secret": previous_secret,
            "epoch_sec": int(time.time()),
            "firmware": _classroom_firmware_metadata(request),
            "inventory": inventory_items,
        }
    finally:
        conn.close()


def _attendance_v2_beacons_table_exists(conn) -> bool:
    if USE_POSTGRES:
        row = db_fetchone(
            conn,
            "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'attendance_v2_beacons'",
        )
    else:
        row = db_fetchone(
            conn,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attendance_v2_beacons'",
        )
    return bool(row)


def _new_classroom_beacon_credentials(conn, college_id: str) -> tuple[str, str, str]:
    while True:
        beacon_code = secrets.token_hex(4).upper()
        exists = db_fetchone(
            conn,
            "SELECT 1 FROM attendance_v2_beacons WHERE college_id = ? AND beacon_code = ?",
            (college_id, beacon_code),
        )
        if not exists:
            break
    secret_hex = secrets.token_hex(32)
    encrypted = _beacon_signing_cipher().encrypt(secret_hex.encode("ascii")).decode("ascii")
    return beacon_code, encrypted, secret_hex


def _sync_provisioned_classroom_beacon(
    conn,
    *,
    college_id: str,
    tenant_id: str,
    room_id: str,
    mac_address: str,
    actor_user_id: str,
    now: str,
) -> tuple[Optional[str], str, str]:
    if not _attendance_v2_beacons_table_exists(conn):
        return None, "", ""
    mac_slug = re.sub(r"[^A-Z0-9]", "", mac_address.upper())[:16] or "NODE"
    hw_beacon_id = f"BCN-HW-{mac_slug}"
    existing = db_fetchone(
        conn,
        """
        SELECT id, beacon_code, signing_secret_enc
        FROM attendance_v2_beacons
        WHERE college_id = ? AND scope = 'CLASS' AND LOWER(name) = LOWER(?)
        """,
        (college_id, room_id),
    )
    if not existing:
        existing = db_fetchone(
            conn,
            """
            SELECT id, beacon_code, signing_secret_enc
            FROM attendance_v2_beacons
            WHERE college_id = ? AND id = ? AND scope = 'CLASS'
            """,
            (college_id, hw_beacon_id),
        )
    if existing:
        beacon_id = str(existing["id"])
        beacon_code = str(existing["beacon_code"] or "").strip()
        signing_secret_enc = str(existing["signing_secret_enc"] or "").strip()
        signing_secret = ""
        if beacon_code and signing_secret_enc:
            try:
                signing_secret = _beacon_signing_cipher().decrypt(signing_secret_enc.encode("ascii")).decode("ascii")
            except (InvalidToken, UnicodeDecodeError):
                signing_secret = ""
        if not beacon_code or not signing_secret_enc or not signing_secret:
            beacon_code, signing_secret_enc, signing_secret = _new_classroom_beacon_credentials(conn, college_id)
        db_exec(
            conn,
            """
            UPDATE attendance_v2_beacons
            SET name = ?, is_active = 1, beacon_code = ?, signing_secret_enc = ?,
                room_secret_enc = ?
            WHERE college_id = ? AND id = ?
            """,
            (room_id, beacon_code, signing_secret_enc, signing_secret_enc, college_id, beacon_id),
        )
        return beacon_id, beacon_code, signing_secret

    beacon_code, signing_secret_enc, signing_secret = _new_classroom_beacon_credentials(conn, college_id)
    db_exec(
        conn,
        """
        INSERT INTO attendance_v2_beacons
            (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor,
             min_rssi, beacon_code, signing_secret_enc, room_secret_enc, hostel_block, wing_name,
             is_active, created_at)
        VALUES (?, ?, ?, ?, 'CLASS', ?, ?, 1, 1, -78, ?, ?, ?, '', '', 1, ?)
        """,
        (
            college_id,
            tenant_id,
            hw_beacon_id,
            room_id,
            actor_user_id or "ADMIN",
            str(uuid.uuid4()),
            beacon_code,
            signing_secret_enc,
            signing_secret_enc,
            now,
        ),
    )
    return hw_beacon_id, beacon_code, signing_secret


@app.post("/api/admin/beacons/register-hardware")
def register_beacon_hardware(body: BeaconHardwareRegistrationReq, request: Request):
    actor = _beacon_provisioning_admin(request)
    room_id = body.room_id.strip()
    mac_address = body.mac_address.strip().upper()
    node_mode = body.node_mode.strip().lower()
    firmware_version = body.firmware_version.strip()
    event = body.event.strip().lower()
    valid_mac = bool(re.fullmatch(r"(?:[0-9A-F]{2}:){5}[0-9A-F]{2}", mac_address))
    valid_web_id = bool(re.fullmatch(r"WEB:[A-Z0-9._-]{8,60}", mac_address))
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,12}", room_id):
        raise HTTPException(status_code=422, detail="room_id must be 1 to 12 letters, numbers, dots, underscores, or hyphens.")
    if not (valid_mac or valid_web_id):
        raise HTTPException(status_code=422, detail="mac_address must be a hardware MAC address or a browser BLE device ID.")
    if node_mode not in {"classroom", "hostel"}:
        raise HTTPException(status_code=422, detail="node_mode must be classroom or hostel.")
    if event not in {"provisioned", "reset", "registered"}:
        raise HTTPException(status_code=422, detail="event must be provisioned, reset, or registered.")

    college_id = ACTIVE_COLLEGE_ID.get()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn = get_conn()
    try:
        active_secret, previous_secret = _get_or_create_classroom_beacon_secrets(conn, college_id)
        existing = db_fetchone(
            conn,
            """
            SELECT mac_address, last_provisioned_at, last_reset_at
            FROM beacon_hardware_nodes WHERE college_id = ? AND mac_address = ?
            """,
            (college_id, mac_address),
        )
        previous_provisioned = existing["last_provisioned_at"] if existing else ""
        previous_reset = existing["last_reset_at"] if existing else ""
        if existing:
            db_exec(
                conn,
                """
                UPDATE beacon_hardware_nodes
                SET room_id = ?, node_mode = ?, firmware_version = ?,
                    last_provisioned_at = ?, last_reset_at = ?, updated_at = ?
                WHERE college_id = ? AND mac_address = ?
                """,
                (
                    room_id,
                    node_mode,
                    firmware_version,
                    now if event == "provisioned" else previous_provisioned,
                    now if event == "reset" else previous_reset,
                    now,
                    college_id,
                    mac_address,
                ),
            )
        else:
            db_exec(
                conn,
                """
                INSERT INTO beacon_hardware_nodes
                    (college_id, mac_address, room_id, node_mode, firmware_version,
                     last_provisioned_at, last_reset_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    college_id,
                    mac_address,
                    room_id,
                    node_mode,
                    firmware_version,
                    now if event == "provisioned" else "",
                    now if event == "reset" else "",
                    now,
                    now,
                ),
            )
        classroom_beacon_id = None
        beacon_code = ""
        signing_secret = ""
        auto_activated = False
        if node_mode == "classroom" and event in {"provisioned", "registered"}:
            tenant_id = str(getattr(request.state, "college_id", None) or college_id).upper()
            classroom_beacon_id, beacon_code, signing_secret = _sync_provisioned_classroom_beacon(
                conn,
                college_id=college_id,
                tenant_id=tenant_id,
                room_id=room_id,
                mac_address=mac_address,
                actor_user_id=str(actor.get("user_id") or ""),
                now=now,
            )
            auto_activated = True
        elif node_mode == "hostel" and event in {"provisioned", "registered"} and _attendance_v2_beacons_table_exists(conn):
            db_exec(
                conn,
                """
                UPDATE attendance_v2_beacons
                SET is_active = 1
                WHERE college_id = ? AND scope = 'HOSTEL'
                  AND (LOWER(name) = LOWER(?) OR LOWER(wing_name) = LOWER(?))
                """,
                (college_id, room_id, room_id),
            )
            auto_activated = True
        _record_security_audit(
            conn,
            f"BEACON_HARDWARE_{event.upper()}",
            str(actor.get("user_id") or ""),
            target_id=mac_address,
            client_ip=_extract_client_ip(request),
            details=f"{node_mode}:{room_id}:{firmware_version}",
        )
        conn.commit()
        _HOT_READ_CACHE.invalidate_prefix(("v2_beacons", college_id))
        _HOT_READ_CACHE.invalidate_prefix(("v2_student_sessions", college_id))
        _HOT_READ_CACHE.invalidate_prefix(("esp32_beacon", college_id))
        _HOT_READ_CACHE.invalidate_prefix(("esp32_session", college_id))
        return {
            "success": True,
            "mac_address": mac_address,
            "room_id": room_id,
            "node_mode": node_mode,
            "firmware_version": firmware_version,
            "classroom_beacon_id": classroom_beacon_id,
            "is_active": auto_activated,
            "beacon_code": beacon_code,
            "signing_secret": signing_secret,
            "tenant_hmac_key": active_secret,
            "previous_tenant_hmac_key": previous_secret,
            "epoch_sec": int(time.time()),
            "last_provisioned_at": now if event == "provisioned" else (
                previous_provisioned
            ),
            "last_reset_at": now if event == "reset" else (
                previous_reset
            ),
        }
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Hardware inventory could not be updated.") from error
    finally:
        conn.close()


@app.post("/api/admin/beacons/sign-admin-command")
def sign_beacon_admin_command(body: BeaconAdminCommandReq, request: Request):
    actor = _beacon_provisioning_admin(request)
    op = body.op.strip().upper()
    if op not in {"RESET_SESSION", "SET_ROOM_ID", "ROTATE_SECRET"}:
        raise HTTPException(status_code=422, detail="Unsupported beacon admin command.")
    room_id = body.room_id.strip()
    if op == "SET_ROOM_ID" and not re.fullmatch(r"[A-Za-z0-9._-]{1,12}", room_id):
        raise HTTPException(status_code=422, detail="A valid room_id is required for SET_ROOM_ID.")

    college_id = ACTIVE_COLLEGE_ID.get()
    conn = get_conn()
    try:
        active_secret, previous_secret = _get_or_create_classroom_beacon_secrets(conn, college_id)
        signing_keys = [active_secret]
        parameter = ""
        signed_payload = {"op": op}
        if op == "SET_ROOM_ID":
            parameter = room_id
            signed_payload["room_id"] = room_id
        elif op == "ROTATE_SECRET":
            parameter = secrets.token_hex(32)
            previous_enc = _beacon_signing_cipher().encrypt(active_secret.encode("utf-8")).decode("ascii")
            active_enc = _beacon_signing_cipher().encrypt(parameter.encode("utf-8")).decode("ascii")
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            db_exec(
                conn,
                """
                UPDATE classroom_beacon_settings
                SET active_secret_enc = ?, previous_secret_enc = ?, updated_at = ?
                WHERE college_id = ?
                """,
                (active_enc, previous_enc, now, college_id),
            )
            conn.commit()
            signing_keys = [active_secret, previous_secret]
            signed_payload["new_secret"] = parameter
        payload_digest = hashlib.sha256(f"{op}:{parameter}".encode("utf-8")).hexdigest()[:16]
        expires_at = int(time.time()) + 120
        nonce = f"{expires_at}.{secrets.token_hex(8)}.{payload_digest}"
        message = f"ADMIN:{op}:{nonce}".encode("utf-8")
        signatures = []
        for key in signing_keys:
            if key:
                signature = hmac.new(key.encode("utf-8"), message, hashlib.sha256).hexdigest()
                if signature not in signatures:
                    signatures.append(signature)
        signed_payload["nonce"] = nonce
        signed_payload["signature"] = ",".join(signatures)
        signed_payload["expires_at"] = expires_at
        _record_security_audit(
            conn,
            f"BEACON_ADMIN_{op}",
            str(actor.get("user_id") or ""),
            target_id=college_id,
            client_ip=_extract_client_ip(request),
            details="Signed short-lived BLE admin command.",
        )
        conn.commit()
        return {"success": True, "signed_payload": signed_payload}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@app.get("/api/faculty/beacon-ticket")
def get_classroom_beacon_ticket(request: Request):
    account = _classroom_faculty_account(request)
    faculty_id = str(account.get("user_id") or "").strip().upper()
    issued_at = int(time.time())
    expires_at = issued_at + 12 * 60 * 60
    department = str(account.get("department") or "").strip()
    section = str(account.get("division") or "").strip()
    conn = get_conn()
    try:
        active_secret, previous_secret = _get_or_create_classroom_beacon_secrets(
            conn, ACTIVE_COLLEGE_ID.get()
        )
        ticket_message = f"{faculty_id}:{expires_at}".encode("utf-8")
        signatures = [
            hmac.new(key.encode("utf-8"), ticket_message, hashlib.sha256).hexdigest()
            for key in (active_secret, previous_secret)
            if key
        ]
        assigned_courses = [
            dict(row)
            for row in db_exec(
                conn,
                """
                SELECT id, code AS course_code, title
                FROM attendance_v2_courses
                WHERE college_id = ? AND UPPER(faculty_id) = ?
                ORDER BY code
                """,
                (ACTIVE_COLLEGE_ID.get(), faculty_id),
            ).fetchall()
        ]
    finally:
        conn.close()
    return {
        "faculty_id": faculty_id,
        "issued_at": issued_at,
        "expires_at": expires_at,
        "faculty_hmac_ticket": ",".join(signatures),
        "assigned_courses": assigned_courses,
        "assigned_sections": [section] if section else [],
        "department": department,
    }


@app.post("/api/classroom-attendance/sync-batch")
def sync_classroom_attendance_batch(payload: Dict[str, Any], request: Request):
    account = _classroom_faculty_account(request)
    session_id = str(payload.get("session_id") or "").strip().lower()
    room_id = str(payload.get("room_id") or "").strip()
    course_code = str(payload.get("course_code") or "").strip()
    section = str(payload.get("section") or "").strip()
    records = payload.get("records")
    if not re.fullmatch(r"[a-f0-9]{16}", session_id):
        raise HTTPException(status_code=400, detail="session_id must be an 8-byte hexadecimal token.")
    if not room_id or len(room_id) > 12 or not course_code or len(course_code) > 80:
        raise HTTPException(status_code=400, detail="A valid room_id and course_code are required.")
    if not isinstance(records, list) or len(records) > 2000:
        raise HTTPException(status_code=400, detail="records must be an array containing at most 2000 entries.")
    college_id = ACTIVE_COLLEGE_ID.get()
    secret_conn = get_conn()
    try:
        active_secret, previous_secret = _get_or_create_classroom_beacon_secrets(secret_conn, college_id)
    finally:
        secret_conn.close()
    validated = [
        _classroom_record_parts(item, session_id, [active_secret, previous_secret])
        for item in records
        if isinstance(item, dict)
    ]
    if len(validated) != len(records):
        raise HTTPException(status_code=400, detail="Every attendance record must be an object.")
    faculty_id = str(account.get("user_id") or "").strip().upper()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    ended_at = str(payload.get("ended_at") or now)
    started_at = str(payload.get("started_at") or ended_at)
    session_date = started_at.strip()[:10] if len(started_at.strip()) >= 10 else now[:10]
    conn = get_conn()
    push_rolls = []
    try:
        existing = db_fetchone(
            conn,
            "SELECT id, total_packets, verified_count, flagged_count, synced_at FROM classroom_sessions WHERE session_id = ? AND college_id = ?",
            (session_id, college_id),
        )
        if existing and existing["synced_at"]:
            return {
                "success": True,
                "idempotent": True,
                "session_id": session_id,
                "total_packets": existing["total_packets"],
                "verified_count": existing["verified_count"],
                "flagged_count": existing["flagged_count"],
                "deduplicated_count": 0,
            }
        if existing:
            raise HTTPException(status_code=409, detail="This classroom session is already being synchronized.")

        sibling_rows = db_exec(
            conn,
            """
            SELECT DISTINCT UPPER(TRIM(a.roll_no)) AS roll_no
            FROM classroom_attendance a
            JOIN classroom_sessions s
              ON s.college_id = a.college_id AND s.session_id = a.session_id
            WHERE a.college_id = ?
              AND a.verified = 1
              AND s.session_id <> ?
              AND UPPER(TRIM(s.course_code)) = ?
              AND UPPER(TRIM(s.section)) = ?
              AND UPPER(TRIM(s.faculty_id)) = ?
              AND SUBSTR(s.started_at, 1, 10) = ?
            """,
            (
                college_id,
                session_id,
                course_code.strip().upper(),
                section.strip().upper(),
                faculty_id.strip().upper(),
                session_date,
            ),
        ).fetchall()
        sibling_verified_rolls = {
            str(_row_field(row, "roll_no", 0) or "").strip().upper()
            for row in sibling_rows
            if _row_field(row, "roll_no", 0)
        }

        flagged_count = 0
        verified_count = 0
        deduplicated_count = 0
        seen_rolls = set()
        seen_devices = {}
        inserted_rolls = set()
        for roll_no, device_hash, rssi, signature, _ in validated:
            roll_key = roll_no.strip().upper()
            device_hash_key = device_hash.strip().lower()
            prior_roll = seen_devices.get(device_hash_key)
            prior_device = next((key for key, value in seen_devices.items() if value == roll_key), None)
            duplicate_device = (
                (prior_roll is not None and prior_roll != roll_key)
                or (prior_device is not None and prior_device != device_hash_key)
                or roll_key in seen_rolls
            )
            cross_session = db_fetchone(
                conn,
                """
                SELECT roll_no, device_key_hash FROM classroom_attendance
                WHERE college_id = ? AND session_id <> ? AND (LOWER(device_key_hash) = ? OR UPPER(roll_no) = ?)
                ORDER BY recorded_at DESC LIMIT 1
                """,
                (college_id, session_id, device_hash_key, roll_key),
            )
            if cross_session and (
                str(_row_field(cross_session, "roll_no", 0) or "").strip().upper() != roll_key
                or str(_row_field(cross_session, "device_key_hash", 1) or "").strip().lower() != device_hash_key
            ):
                duplicate_device = True
            duplicate_sibling = (not duplicate_device) and (roll_key in sibling_verified_rolls)
            if duplicate_device:
                flagged_count += 1
                is_verified = 0
                flag_reason = "duplicate_device"
            elif duplicate_sibling:
                deduplicated_count += 1
                is_verified = 0
                flag_reason = "duplicate_sibling_beacon"
            else:
                verified_count += 1
                is_verified = 1
                flag_reason = ""
            seen_rolls.add(roll_key)
            seen_devices[device_hash_key] = roll_key
            if roll_key not in inserted_rolls:
                inserted_rolls.add(roll_key)
                db_exec(
                    conn,
                    """
                    INSERT INTO classroom_attendance
                        (id, college_id, session_id, roll_no, device_key_hash, rssi, beacon_sig, verified, flag_reason, recorded_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        uuid.uuid4().hex,
                        college_id,
                        session_id,
                        roll_no,
                        device_hash_key,
                        rssi,
                        signature,
                        is_verified,
                        flag_reason,
                        now,
                    ),
                )
            if is_verified:
                push_rolls.append(roll_no)
        db_exec(
            conn,
            """
            INSERT INTO classroom_sessions
                (id, college_id, session_id, room_id, course_code, section, faculty_id, faculty_name,
                 started_at, ended_at, status, total_packets, verified_count, flagged_count, synced_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?, ?)
            """,
            (
                uuid.uuid4().hex,
                college_id,
                session_id,
                room_id,
                course_code,
                section,
                faculty_id,
                str(account.get("full_name") or ""),
                started_at,
                ended_at,
                len(validated),
                verified_count,
                flagged_count,
                now,
            ),
        )
        conn.commit()
    except HTTPException:
        conn.rollback()
        raise
    except DB_INTEGRITY_ERRORS as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="The classroom attendance batch conflicts with previously synchronized data.") from error
    finally:
        conn.close()
    for roll_no in push_rolls:
        send_push_notification(
            roll_no,
            "Class attendance confirmed",
            f"Your attendance for {course_code} in {room_id} was synchronized.",
            {"type": "classroom_attendance", "session_id": session_id},
            college_id=college_id,
        )
    return {
        "success": True,
        "idempotent": False,
        "session_id": session_id,
        "total_packets": len(validated),
        "verified_count": verified_count,
        "flagged_count": flagged_count,
        "deduplicated_count": deduplicated_count,
    }


@app.get("/api/faculty/classroom-sessions")
def get_faculty_classroom_sessions(request: Request):
    account = _classroom_faculty_account(request)
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT session_id, room_id, course_code, section, faculty_id, faculty_name,
                   started_at, ended_at, status, total_packets, verified_count, flagged_count, synced_at
            FROM classroom_sessions WHERE college_id = ? AND UPPER(faculty_id) = ?
            ORDER BY started_at DESC LIMIT 100
            """,
            (ACTIVE_COLLEGE_ID.get(), str(account.get("user_id") or "").upper()),
        ).fetchall()
        return {"sessions": [dict(row) for row in rows]}
    finally:
        conn.close()


@app.get("/api/faculty/classroom-sessions/{session_id}")
def get_faculty_classroom_session(session_id: str, request: Request):
    account = _classroom_faculty_account(request)
    conn = get_conn()
    try:
        session = db_fetchone(
            conn,
            "SELECT * FROM classroom_sessions WHERE college_id = ? AND session_id = ? AND UPPER(faculty_id) = ?",
            (ACTIVE_COLLEGE_ID.get(), session_id.lower(), str(account.get("user_id") or "").upper()),
        )
        if not session:
            raise HTTPException(status_code=404, detail="Classroom session not found.")
        records = db_exec(
            conn,
            """
            SELECT roll_no, device_key_hash, rssi, beacon_sig, verified, flag_reason, recorded_at
            FROM classroom_attendance WHERE college_id = ? AND session_id = ? ORDER BY roll_no
            """,
            (ACTIVE_COLLEGE_ID.get(), session_id.lower()),
        ).fetchall()
        return {"session": dict(session), "records": [dict(row) for row in records]}
    finally:
        conn.close()


@app.get("/api/student/classroom-attendance")
def get_student_classroom_attendance(request: Request):
    account = _require_roles(request, "student")
    roll_no = str(account.get("user_id") or "").strip().upper()
    conn = get_conn()
    try:
        rows = db_exec(
            conn,
            """
            SELECT a.session_id, a.roll_no, a.rssi, a.verified, a.recorded_at,
                   s.room_id, s.course_code, s.section, s.faculty_name, s.started_at
            FROM classroom_attendance a
            JOIN classroom_sessions s ON s.college_id = a.college_id AND s.session_id = a.session_id
            WHERE a.college_id = ? AND UPPER(a.roll_no) = ? AND a.verified = 1
            ORDER BY a.recorded_at DESC LIMIT 200
            """,
            (ACTIVE_COLLEGE_ID.get(), roll_no),
        ).fetchall()
        records = [dict(row) for row in rows]
        return {
            "records": records,
            "summary": {
                "verified_count": len(records),
                "course_count": len({row["course_code"] for row in records}),
            },
        }
    finally:
        conn.close()


def _resolve_frontend_dist_dir() -> Optional[Path]:
    here = Path(__file__).resolve().parent
    for candidate in (
        here / "frontend" / "dist",
        here.parent / "frontend" / "dist",
        Path("/home/site/wwwroot/frontend/dist"),
    ):
        if (candidate / "index.html").is_file():
            return candidate.resolve()
    return None


_FRONTEND_DIST_DIR = _resolve_frontend_dist_dir()
_NO_CACHE_HEADERS = {
    "Cache-Control": "no-cache, no-store, must-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
}


if _FRONTEND_DIST_DIR and (_FRONTEND_DIST_DIR / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=str(_FRONTEND_DIST_DIR / "assets")), name="frontend-assets")


def _serve_dist_file_or_index(rel_path: str = "") -> FileResponse:
    if not _FRONTEND_DIST_DIR:
        raise HTTPException(status_code=404, detail="Frontend bundle not available.")
    cleaned = rel_path.lstrip("/")
    if cleaned:
        target = (_FRONTEND_DIST_DIR / cleaned).resolve()
        if str(target).startswith(str(_FRONTEND_DIST_DIR) + os.sep) and target.is_file():
            is_hashed_asset = cleaned.startswith("assets/")
            headers = (
                {"Cache-Control": "public, max-age=31536000, immutable"}
                if is_hashed_asset
                else _NO_CACHE_HEADERS
            )
            return FileResponse(path=str(target), headers=headers)
    return FileResponse(path=str(_FRONTEND_DIST_DIR / "index.html"), headers=_NO_CACHE_HEADERS)


@app.get("/index.html", include_in_schema=False)
@app.get("/app", include_in_schema=False)
@app.get("/app/{full_path:path}", include_in_schema=False)
def serve_frontend_spa(full_path: str = ""):
    return _serve_dist_file_or_index(full_path)


@app.get("/sw.js", include_in_schema=False)
def serve_frontend_service_worker():
    return _serve_dist_file_or_index("sw.js")


@app.get("/manifest.json", include_in_schema=False)
def serve_frontend_manifest():
    return _serve_dist_file_or_index("manifest.json")