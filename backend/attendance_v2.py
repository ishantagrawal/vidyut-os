import asyncio
import csv
import base64
import hashlib
import hmac
import io
import json
import logging
import math
import os
import re
import secrets
import smtplib
import uuid
import zlib
from datetime import date as Date, datetime, time as DateTimeTime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr, parseaddr
from typing import Optional
from urllib.error import HTTPError, URLError
from urllib.request import Request as UrlRequest, urlopen
from zoneinfo import ZoneInfo

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request, UploadFile, File
from fastapi.responses import Response
from pydantic import BaseModel, Field
from cryptography.exceptions import InvalidSignature
from cryptography.fernet import InvalidToken
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/attendance-v2", tags=["attendance-v2"])
reverse_ble_router = APIRouter(prefix="/api/attendance", tags=["reverse-ble"])
student_device_router = APIRouter(tags=["student-device"])
SCHEMA_VERSION = "2026-12-24-v2-sface-embedding-model"
EMBEDDING_MODEL_VERSION = "sface_yunet_v1"

TABLES = {
    "attendance_v2_beacons": """
        CREATE TABLE IF NOT EXISTS attendance_v2_beacons (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            name TEXT NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('CLASS', 'HOSTEL')),
            owner_id TEXT NOT NULL, uuid TEXT NOT NULL, major INTEGER NOT NULL,
            minor INTEGER NOT NULL, min_rssi INTEGER NOT NULL DEFAULT -78,
            beacon_code TEXT NOT NULL DEFAULT '', signing_secret_enc TEXT NOT NULL DEFAULT '',
            room_secret_enc TEXT NOT NULL DEFAULT '',
            hostel_block TEXT NOT NULL DEFAULT '', wing_name TEXT NOT NULL DEFAULT '',
            is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, id)
        )
    """,
    "attendance_v2_courses": """
        CREATE TABLE IF NOT EXISTS attendance_v2_courses (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            code TEXT NOT NULL, title TEXT NOT NULL, faculty_id TEXT NOT NULL,
            default_beacon_id TEXT, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, id), UNIQUE (college_id, code)
        )
    """,
    "attendance_v2_course_enrollments": """
        CREATE TABLE IF NOT EXISTS attendance_v2_course_enrollments (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            course_id TEXT NOT NULL, student_id TEXT, roll_no TEXT NOT NULL,
            student_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, id), UNIQUE (course_id, roll_no)
        )
    """,
    "attendance_v2_hostel_wing_members": """
        CREATE TABLE IF NOT EXISTS attendance_v2_hostel_wing_members (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            wing_name TEXT NOT NULL, hostel_block TEXT NOT NULL DEFAULT '',
            room_no TEXT NOT NULL, student_id TEXT,
            roll_no TEXT NOT NULL, student_name TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, PRIMARY KEY (college_id, id),
            UNIQUE (tenant_id, wing_name, roll_no)
        )
    """,
    "attendance_v2_sessions": """
        CREATE TABLE IF NOT EXISTS attendance_v2_sessions (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('CLASS', 'HOSTEL')),
            course_id TEXT, department TEXT NOT NULL DEFAULT '', year TEXT NOT NULL DEFAULT '',
            division TEXT NOT NULL DEFAULT '', wing_name TEXT, hostel_block TEXT NOT NULL DEFAULT '',
            beacon_id TEXT NOT NULL, beacon_ids_json TEXT NOT NULL DEFAULT '[]',
            created_by TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED', 'COMPLETED')),
            expires_at TEXT, current_nonce TEXT NOT NULL, nonce_expires_at TEXT NOT NULL,
            ble_nonce TEXT NOT NULL DEFAULT '', ble_nonce_expires_at TEXT NOT NULL DEFAULT '',
            session_nonce TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, closed_at TEXT,
            PRIMARY KEY (college_id, id)
        )
    """,
    "attendance_v2_session_roster": """
        CREATE TABLE IF NOT EXISTS attendance_v2_session_roster (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL,
            student_id TEXT NOT NULL, roll_no TEXT NOT NULL, student_name TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL, PRIMARY KEY (college_id, session_id, student_id)
        )
    """,
    "attendance_v2_records": """
        CREATE TABLE IF NOT EXISTS attendance_v2_records (
            college_id TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL,
            student_id TEXT NOT NULL, roll_no TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT')),
            method TEXT, measured_rssi INTEGER, override_reason TEXT,
            marked_at TEXT, PRIMARY KEY (college_id, id),
            UNIQUE (session_id, student_id)
        )
    """,
    "attendance_v2_record_audit": """
        CREATE TABLE IF NOT EXISTS attendance_v2_record_audit (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            session_id TEXT NOT NULL, student_id TEXT NOT NULL,
            previous_status TEXT, new_status TEXT NOT NULL,
            reason TEXT NOT NULL, actor_id TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, id)
        )
    """,
    "attendance_v2_student_devices": """
        CREATE TABLE IF NOT EXISTS attendance_v2_student_devices (
            college_id TEXT NOT NULL, student_id TEXT NOT NULL,
            webauthn_credential_id TEXT NOT NULL, public_key_cbor TEXT NOT NULL,
            sign_count INTEGER NOT NULL DEFAULT 0,
            reference_face_embedding_enc TEXT NOT NULL,
            embedding_model TEXT NOT NULL DEFAULT '',
            ble_secret_enc TEXT NOT NULL DEFAULT '',
            locked_at TEXT NOT NULL, approved_by TEXT NOT NULL,
            PRIMARY KEY (college_id, student_id),
            UNIQUE (college_id, webauthn_credential_id)
        )
    """,
    "attendance_v2_ble_batches": """
        CREATE TABLE IF NOT EXISTS attendance_v2_ble_batches (
            college_id TEXT NOT NULL, batch_id TEXT NOT NULL, session_id TEXT NOT NULL,
            beacon_id TEXT NOT NULL, imported_at TEXT NOT NULL,
            PRIMARY KEY (college_id, batch_id)
        )
    """,
    "attendance_v2_ios_ble_tokens": """
        CREATE TABLE IF NOT EXISTS attendance_v2_ios_ble_tokens (
            college_id TEXT NOT NULL, token_hash TEXT NOT NULL, session_id TEXT NOT NULL,
            student_id TEXT NOT NULL, roll_id TEXT NOT NULL, expires_at TEXT NOT NULL,
            consumed_at TEXT, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, token_hash)
        )
    """,
    "attendance_v2_enrollment_windows": """
        CREATE TABLE IF NOT EXISTS attendance_v2_enrollment_windows (
            college_id TEXT NOT NULL, student_id TEXT NOT NULL, approved_by TEXT NOT NULL,
            expires_at TEXT NOT NULL, campaign_id TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (college_id, student_id)
        )
    """,
    "attendance_v2_enrollment_campaigns": """
        CREATE TABLE IF NOT EXISTS attendance_v2_enrollment_campaigns (
            college_id TEXT NOT NULL, campaign_id TEXT NOT NULL,
            department TEXT NOT NULL DEFAULT '', year TEXT NOT NULL DEFAULT '',
            division TEXT NOT NULL DEFAULT '', all_classes INTEGER NOT NULL DEFAULT 0,
            opened_by TEXT NOT NULL, opened_at TEXT NOT NULL, expires_at TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED', 'EXPIRED')),
            closed_by TEXT NOT NULL DEFAULT '', closed_at TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (college_id, campaign_id)
        )
    """,
    "attendance_v2_enrollment_campaign_students": """
        CREATE TABLE IF NOT EXISTS attendance_v2_enrollment_campaign_students (
            college_id TEXT NOT NULL, campaign_id TEXT NOT NULL, student_id TEXT NOT NULL,
            initially_locked INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (college_id, campaign_id, student_id)
        )
    """,
    "attendance_v2_pre_approved_staff": """
        CREATE TABLE IF NOT EXISTS attendance_v2_pre_approved_staff (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, id TEXT NOT NULL,
            name TEXT NOT NULL, email TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('FACULTY', 'WARDEN')),
            department_or_block TEXT NOT NULL, created_by TEXT NOT NULL,
            claimed_by_user_id TEXT, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, id), UNIQUE (tenant_id, email)
        )
    """,
    "attendance_v2_report_email_codes": """
        CREATE TABLE IF NOT EXISTS attendance_v2_report_email_codes (
            college_id TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
            email TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0, last_sent_at TEXT NOT NULL,
            PRIMARY KEY (college_id, user_id)
        )
    """,
    "attendance_v2_face_replay_hashes": """
        CREATE TABLE IF NOT EXISTS attendance_v2_face_replay_hashes (
            college_id TEXT NOT NULL, student_id TEXT NOT NULL,
            image_sha256 TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (college_id, student_id, image_sha256)
        )
    """,
}

INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_beacons_owner ON attendance_v2_beacons (college_id, owner_id, scope)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_v2_beacons_code ON attendance_v2_beacons (college_id, beacon_code) WHERE beacon_code != ''",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_courses_faculty ON attendance_v2_courses (college_id, faculty_id)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_enrollments_student ON attendance_v2_course_enrollments (college_id, student_id, course_id)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_wing_student ON attendance_v2_hostel_wing_members (college_id, student_id, hostel_block, wing_name)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_sessions_expiry ON attendance_v2_sessions (college_id, status, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_session_roster_student ON attendance_v2_session_roster (college_id, student_id, session_id)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_records_student ON attendance_v2_records (college_id, student_id, session_id)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_staff_email ON attendance_v2_pre_approved_staff (college_id, email)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_report_email_expiry ON attendance_v2_report_email_codes (college_id, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_enrollment_campaigns_status ON attendance_v2_enrollment_campaigns (college_id, status, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_attendance_v2_enrollment_campaign_students ON attendance_v2_enrollment_campaign_students (college_id, campaign_id, student_id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_v2_single_open_enrollment_campaign ON attendance_v2_enrollment_campaigns (college_id) WHERE status = 'OPEN'",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_attendance_v2_student_devices_pubkey ON attendance_v2_student_devices (college_id, public_key_cbor) WHERE public_key_cbor != ''",
)


class BeaconInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    scope: str
    uuid: Optional[str] = Field(default=None, max_length=80)
    major: int = Field(default=1, ge=0, le=65535)
    minor: int = Field(default=1, ge=0, le=65535)
    min_rssi: int = Field(default=-78, ge=-85, le=-65)
    is_active: bool = True
    hostel_block: str = Field(default="", max_length=160)
    wing_name: str = Field(default="", max_length=80)


class CourseInput(BaseModel):
    code: str = Field(min_length=1, max_length=32)
    title: str = Field(min_length=1, max_length=160)
    default_beacon_id: Optional[str] = None


class StudentInput(BaseModel):
    roll_no: str = Field(min_length=1, max_length=40)
    student_name: str = Field(default="", max_length=160)


class SessionInput(BaseModel):
    scope: str
    beacon_id: str
    beacon_ids: Optional[list[str]] = None
    course_id: Optional[str] = None
    department: Optional[str] = Field(default=None, max_length=120)
    year: Optional[str] = Field(default=None, max_length=40)
    division: Optional[str] = Field(default=None, max_length=80)
    wing_name: Optional[str] = None
    hostel_block: Optional[str] = None
    duration_minutes: Optional[int] = None


class OverrideInput(BaseModel):
    student_id: str
    status: str
    reason: Optional[str] = Field(default="", max_length=500)


class EnrollmentWindowInput(BaseModel):
    student_id: str
    duration_seconds: int = Field(default=120, ge=30, le=300)
    allow_relock: bool = False


class EnrollmentCampaignInput(BaseModel):
    all_classes: bool = False
    department: Optional[str] = Field(default=None, max_length=120)
    year: Optional[str] = Field(default=None, max_length=40)
    division: Optional[str] = Field(default=None, max_length=80)
    duration_minutes: int = Field(default=20, ge=15, le=30)


class StaffInput(BaseModel):
    user_id: str = Field(min_length=2, max_length=40)
    name: str = Field(min_length=1, max_length=160)
    email: str = Field(min_length=3, max_length=254)
    role: str
    department_or_block: str = Field(min_length=1, max_length=160)

class ReportEmailStartInput(BaseModel):
    email: str = Field(min_length=5, max_length=254)

class ReportEmailVerifyInput(BaseModel):
    email: str = Field(min_length=5, max_length=254)
    code: str = Field(min_length=6, max_length=6)


class RollRangeInput(BaseModel):
    start_roll_no: str = Field(min_length=1, max_length=40)
    end_roll_no: str = Field(min_length=1, max_length=40)


class HostelMemberInput(BaseModel):
    hostel_block: str = Field(min_length=1, max_length=160)
    wing_name: str = Field(min_length=1, max_length=80)
    room_no: str = Field(min_length=1, max_length=40)
    roll_no: str = Field(min_length=1, max_length=40)


class RegistrationInput(BaseModel):
    challenge_id: str
    credential: dict
    reference_image_base64: str = Field(min_length=100, max_length=6_000_000)
    ble_public_key: Optional[str] = Field(default=None, min_length=80, max_length=1024)


class FaceReenrollInput(BaseModel):
    challenge: str = Field(min_length=16, max_length=256)
    credential: dict
    reference_image_base64: str = Field(min_length=100, max_length=6_000_000)


class DeviceEnrollmentResyncInput(BaseModel):
    key_id: str = Field(min_length=1, max_length=256)
    nonce: str = Field(min_length=32, max_length=128)
    signature: str = Field(min_length=80, max_length=256)


class CheckInInput(BaseModel):
    session_id: str
    session_nonce: str
    credential: dict
    uuid: str
    major: int
    minor: int
    rssi: int
    live_image_base64: str = Field(min_length=100, max_length=6_000_000)


class ReverseBleBatchInput(BaseModel):
    batch_id: str = Field(min_length=16, max_length=80)
    session_id: str = Field(min_length=4, max_length=100)
    beacon_id: str = Field(min_length=4, max_length=100)
    raw_records_json: str = Field(min_length=2, max_length=256_000)
    esp32_batch_signature: str = Field(pattern=r"^[0-9a-fA-F]{64}$")


class EspReverseBeaconDetection(BaseModel):
    student_id: Optional[str] = Field(default=None, max_length=80)
    roll_no: Optional[str] = Field(default=None, max_length=40)
    ble_roll_id: Optional[int] = Field(default=None, ge=1, le=0xFFFFFFFF)
    ble_nonce: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F]{8}$")
    ble_proof: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F]{16}$")
    rssi: int = Field(ge=-127, le=20)
    device_sig: Optional[str] = Field(default=None, max_length=512)
    captured_at: str = Field(min_length=10, max_length=40)


class SyncEspBatchInput(BaseModel):
    session_id: Optional[str] = Field(default=None, min_length=4, max_length=100)
    room_code: str = Field(min_length=1, max_length=100)
    started_at: Optional[str] = Field(default=None, min_length=10, max_length=40)
    session_nonce: str = Field(min_length=16, max_length=128)
    esp_batch_sig: str = Field(pattern=r"^[0-9a-fA-F]{64}$")
    detections: list[EspReverseBeaconDetection]


class CompleteSessionInput(BaseModel):
    session_id: Optional[str] = Field(default=None, min_length=4, max_length=100)
    room_code: Optional[str] = Field(default=None, min_length=1, max_length=100)
    started_at: Optional[str] = Field(default=None, min_length=10, max_length=40)
    session_nonce: Optional[str] = Field(default=None, min_length=16, max_length=128)
    esp_batch_sig: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F]{64}$")
    beacons_mask: Optional[int] = Field(default=None, ge=0, le=255)
    detections: list[EspReverseBeaconDetection] = Field(default_factory=list)


class ReverseBleCheckInInput(BaseModel):
    session_nonce: str = Field(min_length=16, max_length=128)
    credential: dict
    live_image_base64: str = Field(min_length=100, max_length=6_000_000)
    liveness: Optional[dict] = Field(default=None)

def _now():
    return datetime.now(timezone.utc)


def _now_text():
    return _now().isoformat(timespec="seconds")


def _parse_time(value):
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _hmac_digest(key, message):
    return hmac.new(key, message, hashlib.sha256).digest()


def _reverse_beacon_detection_payload(detections):
    normalized = []
    for detection in detections:
        item = detection.model_dump() if hasattr(detection, "model_dump") else detection.dict()
        normalized.append({
            "student_id": str(item.get("student_id") or "").strip().upper(),
            "roll_no": str(item.get("roll_no") or "").strip().upper(),
            "ble_roll_id": int(item["ble_roll_id"]) if item.get("ble_roll_id") is not None else None,
            "ble_nonce": str(item.get("ble_nonce") or "").strip().lower(),
            "ble_proof": str(item.get("ble_proof") or "").strip().lower(),
            "rssi": int(item["rssi"]),
            "device_sig": str(item.get("device_sig") or "").strip(),
            "captured_at": str(item["captured_at"]).strip(),
        })
    return sorted(
        normalized,
        key=lambda item: (
            item["student_id"] or item["roll_no"] or str(item["ble_roll_id"] or ""),
            item["captured_at"],
            item["rssi"],
            item["device_sig"],
            item["ble_proof"],
        ),
    )


def _reverse_beacon_batch_signature(secret, room_code, session_nonce, detections):
    """Sign compact sorted-key JSON over room, nonce, and canonical detection fields."""
    message = json.dumps(
        {
            "room_code": str(room_code),
            "session_nonce": str(session_nonce),
            "detections": _reverse_beacon_detection_payload(detections),
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return _hmac_digest(secret, message).hex()


def _reverse_beacon_activation_signature(
    secret, session_id, room_code, session_nonce, expires_at, ble_nonce="", started_at=""
):
    message = json.dumps(
        {
            "ble_nonce": str(ble_nonce),
            "session_id": str(session_id),
            "room_code": str(room_code),
            "session_nonce": str(session_nonce),
            "expires_at": expires_at,
            "started_at": str(started_at),
        },
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return _hmac_digest(secret, message).hex()


def _ensure_room_secret(conn, backend, beacon):
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    encrypted_secret = str(beacon.get("room_secret_enc") or "").strip()
    if not encrypted_secret:
        encrypted_secret = str(beacon.get("signing_secret_enc") or "").strip()
    if not encrypted_secret:
        generated_secret = secrets.token_bytes(32)
        encrypted_secret = backend["_beacon_signing_cipher"]().encrypt(
            generated_secret.hex().encode("ascii")
        ).decode("ascii")
    backend["db_exec"](
        conn,
        """
        UPDATE attendance_v2_beacons
        SET room_secret_enc = ?
        WHERE college_id = ? AND id = ? AND COALESCE(room_secret_enc, '') = ''
        """,
        (encrypted_secret, college_id, beacon["id"]),
    )
    row = backend["db_exec"](
        conn,
        "SELECT room_secret_enc FROM attendance_v2_beacons WHERE college_id = ? AND id = ?",
        (college_id, beacon["id"]),
    ).fetchone()
    encrypted_secret = str(row["room_secret_enc"] or "").strip() if row else ""
    if not encrypted_secret:
        raise HTTPException(status_code=503, detail="The classroom beacon signing key could not be saved.")
    try:
        secret_hex = backend["_beacon_signing_cipher"]().decrypt(
            encrypted_secret.encode("ascii")
        ).decode("ascii")
        secret = bytes.fromhex(secret_hex)
    except (ValueError, TypeError, UnicodeDecodeError, UnicodeEncodeError, InvalidToken) as error:
        raise HTTPException(status_code=503, detail="The classroom beacon signing key could not be loaded.") from error
    if len(secret) != 32:
        raise HTTPException(status_code=503, detail="The classroom beacon signing key has an invalid length.")
    beacon["room_secret_enc"] = encrypted_secret
    return secret


def _ensure_reverse_session_nonce(conn, backend, session):
    session_nonce = str(session.get("session_nonce") or "")
    if not session_nonce:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        generated_nonce = secrets.token_urlsafe(24)
        backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_sessions SET session_nonce = ?
            WHERE college_id = ? AND id = ? AND COALESCE(session_nonce, '') = ''
            """,
            (generated_nonce, college_id, session["id"]),
        )
        row = backend["db_exec"](
            conn,
            "SELECT session_nonce FROM attendance_v2_sessions WHERE college_id = ? AND id = ?",
            (college_id, session["id"]),
        ).fetchone()
        session_nonce = str(row["session_nonce"] or "") if row else ""
        if not session_nonce:
            raise HTTPException(status_code=503, detail="The attendance session nonce could not be saved.")
        session["session_nonce"] = session_nonce
    return session_nonce


def _activation_payload(conn, backend, session, beacon):
    session_nonce = _ensure_reverse_session_nonce(conn, backend, session)
    room_code = str(beacon["name"]).strip()
    room_secret = _ensure_room_secret(conn, backend, beacon)
    expires_at = session.get("expires_at")
    ble_nonce = str(session.get("ble_nonce") or "")
    started_at = str(session.get("created_at") or "")
    room_sig = _reverse_beacon_activation_signature(
        room_secret, session["id"], room_code, session_nonce, expires_at,
        ble_nonce, started_at,
    )
    activation = {
        "session_id": session["id"],
        "beacon_id": beacon["id"],
        "room_code": room_code,
        "session_nonce": session_nonce,
        "ble_nonce": ble_nonce,
        "started_at": started_at,
        "expires_at": expires_at,
        "room_sig": room_sig,
        "activation_sig": room_sig,
    }
    return {
        "id": session["id"],
        "started_at": started_at,
        **activation,
        "activation": activation,
    }


def _esp32_session_poll_signature(secret, beacon_id, timestamp):
    message = f"{beacon_id}|{timestamp}".encode("ascii")
    return _hmac_digest(secret, message).hex()


def _compute_ble_roll_id(roll_number: object = "", explicit_ble_roll_id: object = None) -> int:
    """
    Resolve a deterministic non-zero unsigned 32-bit BLE roll ID (1 .. 0xFFFFFFFF).
    - Keeps explicit numeric ble_roll_id or pure-digit roll_number within 1 .. 0xFFFFFFFF.
    - Otherwise computes `(zlib.crc32(normalized.encode("utf-8")) & 0xFFFFFFFF) or 1`
      matching the frontend JS helper.
    """
    if explicit_ble_roll_id is not None and not isinstance(explicit_ble_roll_id, bool):
        raw_explicit = str(explicit_ble_roll_id).strip()
        if raw_explicit.isascii() and raw_explicit.isdigit():
            val = int(raw_explicit, 10)
            if 1 <= val <= 0xFFFFFFFF:
                return val

    normalized = str(roll_number or "").strip().upper()
    if not normalized:
        raise HTTPException(status_code=422, detail="This student does not have a roll number for BLE attendance.")
    if normalized.isascii() and normalized.isdigit():
        val = int(normalized, 10)
        if 1 <= val <= 0xFFFFFFFF:
            return val
    return (zlib.crc32(normalized.encode("utf-8")) & 0xFFFFFFFF) or 1


# ── ECDSA P-256 device-key helpers ───────────────────────────────────────────

def _is_ecdsa_device_key_credential(credential: dict) -> bool:
    """Return True if the credential dict was produced by our ECDSA device key (not WebAuthn)."""
    return isinstance(credential, dict) and credential.get("type") == "ecdsa-device-key"


def _b64_decode_any(value: str) -> bytes:
    """Decode standard or URL-safe Base64 with or without padding."""
    norm = str(value or "").strip().replace("-", "+").replace("_", "/")
    pad = (4 - len(norm) % 4) % 4
    return base64.b64decode(norm + "=" * pad, validate=True)


def _load_p256_public_key_spki(spki_b64: str):
    """Load a P-256 public key from a standard or URL-safe base64 DER SPKI string."""
    der = _b64_decode_any(spki_b64)
    key = serialization.load_der_public_key(der)
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("Key is not a P-256 elliptic curve public key.")
    return key


def _verify_p256_signature(public_key, challenge: str, signature_b64url: str) -> None:
    """
    Verify an ECDSA SHA-256 P-256 signature over the exact UTF-8 bytes of `challenge`.
    Accepts both IEEE P-1363 raw r||s (64 bytes) and ASN.1 DER format.
    Raises InvalidSignature on failure.
    """
    challenge_bytes = str(challenge).encode("utf-8")
    sig_bytes = _b64_decode_any(signature_b64url)

    # Convert raw r||s (64 bytes) to ASN.1 DER if needed.
    if len(sig_bytes) == 64:
        from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
        r = int.from_bytes(sig_bytes[:32], "big")
        s = int.from_bytes(sig_bytes[32:], "big")
        sig_bytes = encode_dss_signature(r, s)

    public_key.verify(sig_bytes, challenge_bytes, ec.ECDSA(hashes.SHA256()))


def _verify_ecdsa_device_key_credential(credential: dict, stored_key_id: str, stored_spki_b64: str, challenge_b64url: str):
    """
    Verify an ECDSA device-key credential dict.
    Enforces key_id == stored_key_id (403 on mismatch).
    Raises HTTPException on any verification failure.
    """
    presented_key_id = credential.get("key_id", "")
    if stored_key_id and presented_key_id != stored_key_id:
        raise HTTPException(status_code=403, detail="This account is locked to another registered device.")
    sig = credential.get("signature", "")
    if not sig:
        raise HTTPException(status_code=403, detail="Device-key signature is missing.")
    try:
        public_key = _load_p256_public_key_spki(stored_spki_b64)
        _verify_p256_signature(public_key, challenge_b64url, sig)
    except InvalidSignature as exc:
        raise HTTPException(status_code=403, detail="Device-key signature could not be verified.") from exc
    except Exception as exc:
        raise HTTPException(status_code=403, detail="Device-key verification failed.") from exc


def _webauthn_challenge(conn, backend, challenge_id, user_id, purpose):
    row = backend["db_exec"](
        conn,
        """
        SELECT * FROM webauthn_challenges
        WHERE college_id = ? AND challenge_id = ? AND UPPER(user_id) = ?
            AND purpose = ? AND expires_at > ?
        """,
        (
            backend["ACTIVE_COLLEGE_ID"].get(), challenge_id, user_id.upper(),
            purpose, _now_text(),
        ),
    ).fetchone()
    return dict(row) if row else None


def _tenant_id(request):
    return str(request.state.college_id).upper()


def _user(request):
    return request.state.user


def _require_roles(request, *roles):
    role = str(_user(request).get("role") or "").upper()
    if role not in {item.upper() for item in roles}:
        raise HTTPException(status_code=403, detail="You are not allowed to perform this attendance action.")
    return _user(request)


def _require_feature(request, key):
    modules = request.state.tenant.get("modules", {})
    if not modules.get(key, False):
        raise HTTPException(status_code=404, detail="This attendance feature is not enabled for your college.")


def _require_attendance_enabled(request):
    modules = request.state.tenant.get("modules", {})
    if not modules.get("class_attendance", False) and not modules.get("hostel_attendance", False):
        raise HTTPException(status_code=404, detail="Attendance is not enabled for your college.")


def _new_id(prefix):
    return f"{prefix}-{uuid.uuid4().hex}"


def _wrap_ble_secret(public_key_b64, secret):
    try:
        public_key_der = base64.b64decode(public_key_b64, validate=True)
        public_key = serialization.load_der_public_key(public_key_der)
    except (ValueError, TypeError) as error:
        raise HTTPException(status_code=400, detail="The Android BLE key-agreement public key is invalid.") from error
    if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(public_key.curve, ec.SECP256R1):
        raise HTTPException(status_code=400, detail="The BLE key-agreement key must use P-256.")
    ephemeral_key = ec.generate_private_key(ec.SECP256R1())
    shared_secret = ephemeral_key.exchange(ec.ECDH(), public_key)
    salt = secrets.token_bytes(16)
    wrapping_key = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        info=b"vidyut-attendance-ble-key-v1",
    ).derive(shared_secret)
    nonce = secrets.token_bytes(12)
    aad = b"vidyut-attendance-ble-key-v1"
    ciphertext = AESGCM(wrapping_key).encrypt(nonce, secret, aad)
    ephemeral_public_key = ephemeral_key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    return {
        "ble_key_ephemeral_public_key": base64.b64encode(ephemeral_public_key).decode("ascii"),
        "ble_key_salt": base64.b64encode(salt).decode("ascii"),
        "ble_key_nonce": base64.b64encode(nonce).decode("ascii"),
        "ble_key_ciphertext": base64.b64encode(ciphertext).decode("ascii"),
    }


def _new_beacon_credentials(conn, backend):
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    while True:
        beacon_code = secrets.token_hex(4).upper()
        exists = backend["db_exec"](
            conn,
            "SELECT 1 FROM attendance_v2_beacons WHERE college_id = ? AND beacon_code = ?",
            (college_id, beacon_code),
        ).fetchone()
        if not exists:
            break
    secret = secrets.token_hex(32)
    encrypted = backend["_beacon_signing_cipher"]().encrypt(secret.encode("ascii")).decode("ascii")
    return beacon_code, encrypted, secret


def _validate_rotating_beacon(beacon, presented_uuid, backend, now=None):
    compact = re.sub(r"[^0-9a-f]", "", str(presented_uuid or "").lower())
    if (
        len(compact) != 32
        or not beacon.get("beacon_code")
        or not beacon.get("signing_secret_enc")
        or compact[:8].upper() != beacon["beacon_code"].upper()
    ):
        return False
    try:
        slot = int(compact[8:16], 16)
        signature = bytes.fromhex(compact[16:])
        secret_hex = backend["_beacon_signing_cipher"]().decrypt(
            beacon["signing_secret_enc"].encode("ascii")
        ).decode("ascii")
        secret = bytes.fromhex(secret_hex)
    except (ValueError, TypeError, UnicodeDecodeError, UnicodeEncodeError, InvalidToken):
        return False
    if len(secret) != 32:
        return False
    current_slot = int((now or _now()).timestamp() // 30)
    if slot not in {current_slot - 1, current_slot, current_slot + 1}:
        return False
    expected = hmac.new(
        secret,
        f'{beacon["beacon_code"].upper()}:{slot}'.encode("ascii"),
        hashlib.sha256,
    ).digest()[:8]
    return hmac.compare_digest(signature, expected)


def _validate_scope(scope):
    normalized = str(scope).upper()
    if normalized not in {"CLASS", "HOSTEL"}:
        raise HTTPException(status_code=422, detail="Scope must be CLASS or HOSTEL.")
    return normalized


def _exec_v2_non_critical_callable(conn, backend, fn, description=""):
    db_exec = backend["db_exec"]
    label = description or "attendance-v2 ddl"
    set_stage = backend.get("_set_db_init_stage")
    record_error = backend.get("_record_db_init_error")
    if set_stage:
        set_stage(label)
    if backend["USE_POSTGRES"]:
        try:
            db_exec(conn, "SAVEPOINT vidyut_v2_non_critical_ddl")
            result = fn()
            db_exec(conn, "RELEASE SAVEPOINT vidyut_v2_non_critical_ddl")
            return True, result
        except Exception as exc:
            if record_error:
                record_error(label, exc)
            sanitize_error = backend.get("_sanitize_db_init_error")
            error_message = sanitize_error(exc) if sanitize_error else f"{type(exc).__name__}: {exc}"
            logger.warning("Non-critical attendance-v2 DDL skipped (%s): %s", label, error_message)
            try:
                db_exec(conn, "ROLLBACK TO SAVEPOINT vidyut_v2_non_critical_ddl")
                db_exec(conn, "RELEASE SAVEPOINT vidyut_v2_non_critical_ddl")
            except Exception:
                try:
                    conn.rollback()
                    db_exec(conn, "SET lock_timeout = '10s'")
                    db_exec(conn, "SET statement_timeout = '60s'")
                    db_exec(
                        conn,
                        "SELECT set_config('app.college_id', ?, true)",
                        (backend["ACTIVE_COLLEGE_ID"].get(),),
                    )
                except Exception:
                    pass
            return False, None
    try:
        return True, fn()
    except Exception as exc:
        if record_error:
            record_error(label, exc)
        sanitize_error = backend.get("_sanitize_db_init_error")
        error_message = sanitize_error(exc) if sanitize_error else f"{type(exc).__name__}: {exc}"
        logger.warning("Non-critical attendance-v2 DDL skipped (%s): %s", label, error_message)
        return False, None


def _exec_v2_non_critical(conn, backend, query, description=""):
    label = description or query.strip().splitlines()[0][:80]
    succeeded, _ = _exec_v2_non_critical_callable(
        conn,
        backend,
        lambda: backend["db_exec"](conn, query),
        label,
    )
    return succeeded


def _v2_row_value(row, key, index=0, default=None):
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


def _v2_pg_schema_snapshot(conn, backend):
    db_exec = backend["db_exec"]
    use_postgres = bool(backend.get("USE_POSTGRES"))
    prefix = "attendance_v2_%"
    try:
        if use_postgres:
            db_exec(conn, "SAVEPOINT vidyut_v2_schema_snapshot")
        tables = {
            name
            for row in db_exec(
                conn,
                "SELECT table_name FROM information_schema.tables "
                "WHERE table_schema = current_schema() AND table_name LIKE ?",
                (prefix,),
            ).fetchall()
            if (name := str(_v2_row_value(row, "table_name", 0) or "").strip())
        }
        if not tables:
            if use_postgres:
                db_exec(conn, "RELEASE SAVEPOINT vidyut_v2_schema_snapshot")
            return {
                "tables": set(),
                "columns": {},
                "indexes": set(),
                "rls": {},
                "triggers": set(),
                "policies": set(),
            }
        columns = {}
        for row in db_exec(
            conn,
            "SELECT table_name, column_name FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name LIKE ?",
            (prefix,),
        ).fetchall():
            table_name = str(_v2_row_value(row, "table_name", 0) or "").strip()
            column_name = str(_v2_row_value(row, "column_name", 1) or "").strip()
            if table_name and column_name:
                columns.setdefault(table_name, set()).add(column_name)
        indexes = {
            idx
            for row in db_exec(
                conn,
                "SELECT indexname FROM pg_indexes "
                "WHERE schemaname = current_schema() AND tablename LIKE ?",
                (prefix,),
            ).fetchall()
            if (idx := str(_v2_row_value(row, "indexname", 0) or "").strip())
        }
        rls = {}
        for row in db_exec(
            conn,
            """
            SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
              AND c.relname LIKE ?
            """,
            (prefix,),
        ).fetchall():
            table_name = str(_v2_row_value(row, "relname", 0) or "").strip()
            if table_name:
                rls[table_name] = (
                    bool(_v2_row_value(row, "relrowsecurity", 1, False)),
                    bool(_v2_row_value(row, "relforcerowsecurity", 2, False)),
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
                  AND c.relname LIKE ?
                """,
                (prefix,),
            ).fetchall()
            if (
                (table_name := str(_v2_row_value(row, "table_name", 0) or "").strip())
                and (trigger_name := str(_v2_row_value(row, "trigger_name", 1) or "").strip())
            )
        }
        policies = {
            (table_name, policy_name)
            for row in db_exec(
                conn,
                "SELECT tablename, policyname FROM pg_policies "
                "WHERE schemaname = current_schema() AND tablename LIKE ?",
                (prefix,),
            ).fetchall()
            if (
                (table_name := str(_v2_row_value(row, "tablename", 0) or "").strip())
                and (policy_name := str(_v2_row_value(row, "policyname", 1) or "").strip())
            )
        }
        if use_postgres:
            db_exec(conn, "RELEASE SAVEPOINT vidyut_v2_schema_snapshot")
        return {
            "tables": tables,
            "columns": columns,
            "indexes": indexes,
            "rls": rls,
            "triggers": triggers,
            "policies": policies,
        }
    except Exception as exc:
        sanitize_error = backend.get("_sanitize_db_init_error")
        error_message = sanitize_error(exc) if sanitize_error else f"{type(exc).__name__}: {exc}"
        logger.warning("Attendance-v2 schema snapshot skipped (%s); falling back to DDL.", error_message)
        if use_postgres:
            try:
                db_exec(conn, "ROLLBACK TO SAVEPOINT vidyut_v2_schema_snapshot")
                db_exec(conn, "RELEASE SAVEPOINT vidyut_v2_schema_snapshot")
            except Exception:
                try:
                    conn.rollback()
                    db_exec(conn, "SET lock_timeout = '10s'")
                    db_exec(conn, "SET statement_timeout = '60s'")
                    db_exec(
                        conn,
                        "SELECT set_config('app.college_id', ?, true)",
                        (backend["ACTIVE_COLLEGE_ID"].get(),),
                    )
                except Exception:
                    pass
        return None


def _sync_v2_rls(conn, backend):
    db_exec = backend["db_exec"]
    use_postgres = bool(backend["USE_POSTGRES"])
    if backend.get("_set_db_init_stage"):
        backend["_set_db_init_stage"]("attendance_v2_schema_snapshot")
    pg_snapshot = (_v2_pg_schema_snapshot(conn, backend) or {}) if use_postgres else {}
    pg_tables = pg_snapshot.get("tables", set())
    pg_columns = pg_snapshot.get("columns", {})
    pg_indexes = pg_snapshot.get("indexes", set())
    pg_rls = pg_snapshot.get("rls", {})
    pg_triggers = pg_snapshot.get("triggers", set())
    pg_policies = pg_snapshot.get("policies", set())
    has_pg_snapshot = bool(use_postgres and pg_tables)
    ddl_changed = False

    def ensure_col(table_name, column_name, definition):
        nonlocal ddl_changed
        if has_pg_snapshot and table_name in pg_columns:
            if column_name in pg_columns[table_name]:
                return True
            if _exec_v2_non_critical(
                conn,
                backend,
                f"ALTER TABLE {table_name} ADD COLUMN {column_name} {definition}",
                f"{table_name}.{column_name}",
            ):
                pg_columns[table_name].add(column_name)
                ddl_changed = True
                return True
            return False
        return _ensure_column(conn, backend, table_name, column_name, definition)

    for table_name, statement in TABLES.items():
        if not has_pg_snapshot or table_name not in pg_tables:
            created = _exec_v2_non_critical(conn, backend, statement, f"{table_name}.create_table")
            if created and has_pg_snapshot:
                ddl_changed = True
        if table_name == "attendance_v2_beacons":
            ensure_col(table_name, "beacon_code", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "signing_secret_enc", "TEXT NOT NULL DEFAULT ''")
            has_room_secret = ensure_col(table_name, "room_secret_enc", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "hostel_block", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "wing_name", "TEXT NOT NULL DEFAULT ''")
            if has_room_secret:
                def _backfill_room_secrets():
                    if use_postgres:
                        db_exec(conn, "SELECT set_config('app.college_id', '*', true)")
                    needs_backfill = db_exec(
                        conn,
                        """
                        SELECT 1 FROM attendance_v2_beacons
                        WHERE COALESCE(room_secret_enc, '') = ''
                          AND COALESCE(signing_secret_enc, '') != ''
                        LIMIT 1
                        """,
                    ).fetchone()
                    if needs_backfill:
                        db_exec(
                            conn,
                            """
                            UPDATE attendance_v2_beacons
                            SET room_secret_enc = signing_secret_enc
                            WHERE COALESCE(room_secret_enc, '') = ''
                              AND COALESCE(signing_secret_enc, '') != ''
                            """,
                        )
                    if use_postgres:
                        db_exec(
                            conn,
                            "SELECT set_config('app.college_id', ?, true)",
                            (backend["ACTIVE_COLLEGE_ID"].get(),),
                        )

                _exec_v2_non_critical_callable(
                    conn,
                    backend,
                    _backfill_room_secrets,
                    "attendance_v2_beacons.room_secret_enc_backfill",
                )
        elif table_name == "attendance_v2_hostel_wing_members":
            ensure_col(table_name, "hostel_block", "TEXT NOT NULL DEFAULT ''")
        elif table_name == "attendance_v2_sessions":
            ensure_col(table_name, "beacon_ids_json", "TEXT NOT NULL DEFAULT '[]'")
            ensure_col(table_name, "hostel_block", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "department", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "year", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "division", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "ble_nonce", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "ble_nonce_expires_at", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "session_nonce", "TEXT NOT NULL DEFAULT ''")
            if use_postgres:
                def _upgrade_session_status_pg():
                    row = db_exec(
                        conn,
                        """
                        SELECT conname, pg_get_constraintdef(oid) AS def
                        FROM pg_constraint
                        WHERE conrelid = 'attendance_v2_sessions'::regclass AND contype = 'c'
                        """,
                    ).fetchall()
                    for constraint in row:
                        if "status" in str(constraint.get("def") or "") and "COMPLETED" not in str(constraint.get("def") or ""):
                            conname = constraint["conname"]
                            db_exec(conn, f'ALTER TABLE attendance_v2_sessions DROP CONSTRAINT "{conname}"')
                            db_exec(
                                conn,
                                "ALTER TABLE attendance_v2_sessions ADD CONSTRAINT attendance_v2_sessions_status_check CHECK (status IN ('OPEN', 'CLOSED', 'COMPLETED'))",
                            )
                            break

                _exec_v2_non_critical_callable(
                    conn,
                    backend,
                    _upgrade_session_status_pg,
                    "attendance_v2_sessions.status_check",
                )
            else:
                def _upgrade_session_status_sqlite():
                    row = db_exec(
                        conn,
                        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attendance_v2_sessions'",
                    ).fetchone()
                    ddl_sql = str(row["sql"] or "") if row else ""
                    if ddl_sql and "COMPLETED" not in ddl_sql:
                        db_exec(conn, "ALTER TABLE attendance_v2_sessions RENAME TO attendance_v2_sessions_old")
                        db_exec(conn, TABLES["attendance_v2_sessions"])
                        db_exec(
                            conn,
                            """
                            INSERT INTO attendance_v2_sessions
                                (college_id, tenant_id, id, scope, course_id, department, year, division,
                                 wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status,
                                 expires_at, current_nonce, nonce_expires_at, ble_nonce, ble_nonce_expires_at,
                                 session_nonce, created_at, closed_at)
                            SELECT college_id, tenant_id, id, scope, course_id, department, year, division,
                                   wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status,
                                   expires_at, current_nonce, nonce_expires_at, ble_nonce, ble_nonce_expires_at,
                                   session_nonce, created_at, closed_at
                            FROM attendance_v2_sessions_old
                            """,
                        )
                        db_exec(conn, "DROP TABLE attendance_v2_sessions_old")

                _exec_v2_non_critical_callable(
                    conn,
                    backend,
                    _upgrade_session_status_sqlite,
                    "attendance_v2_sessions.sqlite_status_check",
                )
        elif table_name == "attendance_v2_student_devices":
            ensure_col(table_name, "ble_secret_enc", "TEXT NOT NULL DEFAULT ''")
            ensure_col(table_name, "embedding_model", "TEXT NOT NULL DEFAULT ''")
        elif table_name == "attendance_v2_enrollment_windows":
            ensure_col(table_name, "campaign_id", "TEXT NOT NULL DEFAULT ''")
        if use_postgres:
            rls_enabled, rls_forced = pg_rls.get(table_name, (False, False))
            if not has_pg_snapshot or not rls_enabled:
                _exec_v2_non_critical(conn, backend, f"ALTER TABLE {table_name} ENABLE ROW LEVEL SECURITY", f"{table_name}.enable_rls")
                ddl_changed = True
            if not has_pg_snapshot or not rls_forced:
                _exec_v2_non_critical(conn, backend, f"ALTER TABLE {table_name} FORCE ROW LEVEL SECURITY", f"{table_name}.force_rls")
                ddl_changed = True
            policy_name = f"{table_name}_tenant_isolation"
            if not has_pg_snapshot or (table_name, policy_name) not in pg_policies:
                _exec_v2_non_critical(conn, backend, f"DROP POLICY IF EXISTS {policy_name} ON {table_name}", f"{table_name}.drop_policy")
                _exec_v2_non_critical(conn, backend, f"""
                    CREATE POLICY {policy_name} ON {table_name}
                    USING (college_id = current_setting('app.college_id', true)
                        OR current_setting('app.college_id', true) = '*')
                    WITH CHECK (college_id = current_setting('app.college_id', true)
                        OR current_setting('app.college_id', true) = '*')
                """, f"{table_name}.create_policy")
                ddl_changed = True
            trigger_name = f"{table_name}_set_college_id"
            if not has_pg_snapshot or (table_name, trigger_name) not in pg_triggers:
                _exec_v2_non_critical(conn, backend, f"DROP TRIGGER IF EXISTS {trigger_name} ON {table_name}", f"{table_name}.drop_trigger")
                _exec_v2_non_critical(conn, backend, f"""
                    CREATE TRIGGER {trigger_name}
                    BEFORE INSERT ON {table_name} FOR EACH ROW
                    EXECUTE FUNCTION set_active_college_id()
                """, f"{table_name}.create_trigger")
                ddl_changed = True
    for statement in INDEXES:
        if has_pg_snapshot:
            match = re.match(
                r"^\s*CREATE(?:\s+UNIQUE)?\s+INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-zA-Z0-9_]+)",
                statement,
                re.IGNORECASE,
            )
            if match and match.group(1) in pg_indexes:
                continue
        _exec_v2_non_critical(conn, backend, statement)
    if use_postgres and (not has_pg_snapshot or ddl_changed):
        _exec_v2_non_critical(conn, backend, """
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
        """, "v2 revoke anon/authenticated")


def _ensure_column(conn, backend, table_name, column_name, definition):
    use_postgres = bool(backend.get("USE_POSTGRES"))
    if use_postgres:
        exists = backend["db_exec"](
            conn,
            "SELECT 1 FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name = ? AND column_name = ?",
            (table_name, column_name),
        ).fetchone()
    else:
        columns = backend["db_exec"](conn, f"PRAGMA table_info({table_name})").fetchall()
        exists = next((column for column in columns if column["name"] == column_name), None)
    if exists:
        return True
    add_clause = "ADD COLUMN IF NOT EXISTS" if use_postgres else "ADD COLUMN"
    return _exec_v2_non_critical(
        conn,
        backend,
        f"ALTER TABLE {table_name} {add_clause} {column_name} {definition}",
        f"{table_name}.{column_name}",
    )


def _run_v2_runtime_savepoint(conn, backend, label, fn):
    """Run a non-fatal runtime DDL/audit statement inside a PostgreSQL savepoint."""
    db_exec = backend["db_exec"]
    use_postgres = bool(backend.get("USE_POSTGRES"))
    if use_postgres:
        sp_name = "vidyut_v2_runtime_op"
        try:
            db_exec(conn, f"SAVEPOINT {sp_name}")
            result = fn()
            db_exec(conn, f"RELEASE SAVEPOINT {sp_name}")
            return True, result
        except Exception as exc:
            logger.warning("Runtime attendance-v2 operation skipped (%s): %s: %s", label, type(exc).__name__, exc)
            try:
                db_exec(conn, f"ROLLBACK TO SAVEPOINT {sp_name}")
                db_exec(conn, f"RELEASE SAVEPOINT {sp_name}")
            except Exception:
                pass
            return False, None
    try:
        return True, fn()
    except Exception as exc:
        logger.warning("Runtime attendance-v2 operation skipped (%s): %s: %s", label, type(exc).__name__, exc)
        return False, None


def _ensure_reverse_ble_runtime_tables(conn, backend) -> None:
    """Lazily guarantee reverse-BLE runtime tables exist on unmigrated DB instances."""
    for table_name in (
        "attendance_v2_ios_ble_tokens",
        "attendance_v2_face_replay_hashes",
        "attendance_v2_record_audit",
    ):
        ddl = TABLES.get(table_name)
        if ddl:
            _run_v2_runtime_savepoint(
                conn,
                backend,
                f"{table_name}.lazy_create",
                lambda stmt=ddl: backend["db_exec"](conn, stmt),
            )


def _course_for_user(conn, backend, course_id, actor, allow_admin=False):
    query = "SELECT * FROM attendance_v2_courses WHERE college_id = ? AND id = ?"
    row = backend["db_exec"](conn, query, (backend["ACTIVE_COLLEGE_ID"].get(), course_id)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Course not found.")
    if not allow_admin and str(row["faculty_id"]).upper() != str(actor["user_id"]).upper():
        raise HTTPException(status_code=403, detail="This course belongs to another faculty member.")
    return dict(row)


def _beacon(conn, backend, beacon_id, scope=None):
    row = backend["db_exec"](
        conn,
        "SELECT * FROM attendance_v2_beacons WHERE college_id = ? AND id = ?",
        (backend["ACTIVE_COLLEGE_ID"].get(), beacon_id),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Beacon not found.")
    result = dict(row)
    if scope and result["scope"] != scope:
        raise HTTPException(status_code=400, detail=f"A {scope.lower()} beacon is required.")
    return result


def _beacons_by_id(conn, backend, beacon_ids, scope_by_id=None):
    unique_ids = []
    seen = set()
    for beacon_id in beacon_ids:
        if beacon_id and beacon_id not in seen:
            seen.add(beacon_id)
            unique_ids.append(beacon_id)
    if not unique_ids:
        return {}
    placeholders = ", ".join("?" for _ in unique_ids)
    rows = backend["db_exec"](
        conn,
        f"SELECT * FROM attendance_v2_beacons WHERE college_id = ? AND id IN ({placeholders})",
        (backend["ACTIVE_COLLEGE_ID"].get(), *unique_ids),
    ).fetchall()
    by_id = {row["id"]: dict(row) for row in rows}
    for beacon_id in unique_ids:
        result = by_id.get(beacon_id)
        if not result:
            raise HTTPException(status_code=404, detail="Beacon not found.")
        expected_scope = scope_by_id.get(beacon_id) if scope_by_id else None
        if expected_scope and result["scope"] != expected_scope:
            raise HTTPException(status_code=400, detail=f"A {expected_scope.lower()} beacon is required.")
    return by_id


def _session_roster(conn, backend, session):
    db_exec = backend["db_exec"]
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    if session["scope"] == "CLASS":
        if session.get("department") and session.get("year") and session.get("division"):
            rows = db_exec(
                conn,
                """
                SELECT student_id, roll_no, student_name
                FROM attendance_v2_session_roster
                WHERE college_id = ? AND session_id = ?
                ORDER BY UPPER(roll_no), roll_no
                """,
                (college_id, session["id"]),
            ).fetchall()
        else:
            rows = db_exec(
                conn,
                """
                SELECT student_id, roll_no, student_name FROM attendance_v2_course_enrollments
                WHERE college_id = ? AND course_id = ? ORDER BY UPPER(roll_no), roll_no
                """,
                (college_id, session["course_id"]),
            ).fetchall()
    else:
        rows = db_exec(
            conn,
            """
            SELECT student_id, roll_no, student_name FROM attendance_v2_hostel_wing_members
            WHERE college_id = ? AND (? = 'ALL' OR LOWER(wing_name) = LOWER(?))
                AND (? = '' OR LOWER(hostel_block) = LOWER(?))
            ORDER BY room_no, roll_no
            """,
            (
                college_id, session["wing_name"], session["wing_name"], session.get("hostel_block") or "",
                session.get("hostel_block") or "",
            ),
        ).fetchall()
    records = db_exec(
        conn,
        "SELECT * FROM attendance_v2_records WHERE college_id = ? AND session_id = ?",
        (college_id, session["id"]),
    ).fetchall()
    by_student = {str(item["student_id"]).upper(): dict(item) for item in records}
    result = []
    for row in rows:
        student_id = row["student_id"]
        record = by_student.get(str(student_id).upper()) if student_id else None
        result.append({
            "student_id": student_id,
            "roll_no": row["roll_no"],
            "student_name": row["student_name"],
            "status": record["status"] if record else "ABSENT",
            "method": record.get("method") if record else None,
            "marked_at": record.get("marked_at") if record else None,
            "override_reason": record.get("override_reason") if record else None,
        })
    return result


def _close_session(conn, backend, session, final_status="CLOSED"):
    db_exec = backend["db_exec"]
    now = _now_text()
    for student in _session_roster(conn, backend, session):
        if student["student_id"] and student["status"] == "ABSENT" and not student["method"]:
            db_exec(
                conn,
                """
                INSERT INTO attendance_v2_records
                    (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, override_reason, marked_at)
                VALUES (?, ?, ?, ?, ?, 'ABSENT', 'NO_CHECK_IN', NULL, NULL, ?)
                ON CONFLICT (session_id, student_id) DO NOTHING
                """,
                (
                    backend["ACTIVE_COLLEGE_ID"].get(), _new_id("REC"), session["id"],
                    student["student_id"], student["roll_no"], now,
                ),
            )
    if final_status == "COMPLETED":
        db_exec(
            conn,
            "UPDATE attendance_v2_sessions SET status = 'COMPLETED', closed_at = COALESCE(closed_at, ?) WHERE college_id = ? AND id = ?",
            (now, backend["ACTIVE_COLLEGE_ID"].get(), session["id"]),
        )
    else:
        db_exec(
            conn,
            "UPDATE attendance_v2_sessions SET status = 'CLOSED', closed_at = ? WHERE college_id = ? AND id = ? AND status = 'OPEN'",
            (now, backend["ACTIVE_COLLEGE_ID"].get(), session["id"]),
        )
    session["status"] = final_status
    if not session.get("closed_at"):
        session["closed_at"] = now
    return session


def _build_report_pdf(report):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    output = io.BytesIO()
    pdf = canvas.Canvas(output, pagesize=A4, pageCompression=1)
    page_width, page_height = A4
    rows = report["students"]
    present = sum(item["status"] == "PRESENT" for item in rows)
    total = len(rows)
    absent = total - present
    left = 32
    pdf.setTitle(f'{report["course_code"]} attendance report')
    pdf.setFont("Helvetica-Bold", 15)
    pdf.drawString(left, page_height - 38, "Vidyut OS Attendance Report")
    pdf.setFont("Helvetica", 9)
    pdf.drawString(left, page_height - 56, str(report["institute"])[:110])
    pdf.setFont("Helvetica-Bold", 11)
    class_label = f'  |  {report["class_group"]}' if report.get("class_group") else ""
    pdf.drawString(left, page_height - 76, f'{report["course_code"]}  |  {report["course_title"]}{class_label}'[:100])
    pdf.setFont("Helvetica", 8)
    pdf.drawString(
        left, page_height - 94,
        f'{report.get("owner_label", "Faculty")}: {report["faculty_name"]}    Date: {report["date"]}    Room / Beacon: {report["beacon_name"]}'[:140],
    )
    pdf.drawString(
        left, page_height - 110,
        f"Total {total}    Present {present} ({present * 100 / total if total else 0:.1f}%)    "
        f"Absent {absent} ({absent * 100 / total if total else 0:.1f}%)    Manual overrides * {report['overrides']}",
    )
    pdf.setStrokeColorRGB(.82, .85, .89)
    pdf.line(left, page_height - 120, page_width - left, page_height - 120)

    columns = (left, 220, 408)
    rows_per_column = 50
    for page_start in range(0, total, rows_per_column * len(columns)):
        if page_start:
            pdf.showPage()
            pdf.setFont("Helvetica-Bold", 10)
            pdf.drawString(left, page_height - 32, f'{report["course_code"]} attendance · continued')
        for column, x in enumerate(columns):
            y = page_height - (137 if page_start == 0 else 52)
            pdf.setFont("Helvetica-Bold", 7)
            pdf.drawString(x, y, "Roll No.       Name                     P/A")
            pdf.setFont("Helvetica", 7)
            for row_index in range(rows_per_column):
                index = page_start + column * rows_per_column + row_index
                if index >= total:
                    break
                student = rows[index]
                marker = "P" if student["status"] == "PRESENT" else "A"
                if student["method"] == "MANUAL_OVERRIDE":
                    marker += "*"
                roll = str(student["roll_no"] or "")[:14]
                name = str(student["student_name"] or "")[:22]
                y -= 12
                pdf.drawString(x, y, f"{roll:<14} {name:<22} {marker}")

    pdf.showPage()
    pdf.save()
    return output.getvalue()


DEFAULT_RESEND_FROM = "noreply@svnitcampus.in"


def _email_sender():
    resend_api_key = os.getenv("RESEND_API_KEY", "").strip()
    explicit_from = os.getenv("SMTP_FROM", "").strip() or os.getenv("SMTP_FROM_EMAIL", "").strip()
    if resend_api_key:
        return explicit_from or DEFAULT_RESEND_FROM
    host = os.getenv("SMTP_HOST", "").strip().lower()
    username = os.getenv("SMTP_USER", "").strip() or os.getenv("SMTP_USERNAME", "").strip()
    explicit_addr = parseaddr(explicit_from)[1].strip().lower()
    if (
        explicit_from
        and host in {"smtp.gmail.com", "smtp.googlemail.com"}
        and username.lower().endswith("@gmail.com")
        and explicit_addr.endswith("@svnitcampus.in")
    ):
        logger.warning(
            "Ignoring SMTP_FROM=%s on %s for Gmail account %s; using SMTP_USER to preserve DKIM.",
            explicit_addr,
            host,
            username,
        )
        return username
    return explicit_from or username


def _format_email_from(sender: str, default_name: Optional[str] = None) -> str:
    raw = (sender or "").strip()
    fallback_name = (default_name or os.getenv("SMTP_FROM_NAME", "").strip() or "Vidyut OS").strip()
    display_name, address = parseaddr(raw)
    if address:
        return formataddr((display_name or fallback_name, address))
    return formataddr((fallback_name, raw))


def _email_transport_configured():
    return bool(os.getenv("RESEND_API_KEY", "").strip() or os.getenv("SMTP_HOST", "").strip())


def _is_development_environment():
    return os.getenv("ENV", os.getenv("ENVIRONMENT", "development")).strip().lower() in {
        "dev", "development", "local", "test",
    }


def _send_email(message: EmailMessage):
    sender = _email_sender()
    resend_api_key = os.getenv("RESEND_API_KEY", "").strip()
    if resend_api_key:
        if not sender:
            raise RuntimeError("Email delivery requires SMTP_FROM when using Resend.")
        if not message["From"]:
            message["From"] = _format_email_from(sender)
        payload = {
            "from": message["From"],
            "to": [message["To"]],
            "subject": message["Subject"],
            "text": message.get_body(preferencelist=("plain",)).get_content(),
        }
        attachments = [
            {
                "filename": part.get_filename(),
                "content": base64.b64encode(part.get_content()).decode("ascii"),
                "content_type": part.get_content_type(),
            }
            for part in message.iter_attachments()
        ]
        if attachments:
            payload["attachments"] = attachments
        request = UrlRequest(
            "https://api.resend.com/emails",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {resend_api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=20) as response:
                if response.status >= 300:
                    raise RuntimeError(f"Resend returned HTTP {response.status}.")
        except (HTTPError, URLError, OSError) as error:
            logger.exception("Could not send attendance email via Resend.")
            raise RuntimeError("Could not send email using the configured Resend provider.") from error
        return True

    host = os.getenv("SMTP_HOST", "").strip()
    if not host:
        return False
    if not sender:
        raise RuntimeError("Email delivery requires SMTP_FROM or SMTP_USER.")
    if not message["From"]:
        message["From"] = _format_email_from(sender)
    username = os.getenv("SMTP_USER", "").strip() or os.getenv("SMTP_USERNAME", "").strip()
    password = os.getenv("SMTP_PASS", "") or os.getenv("SMTP_PASSWORD", "")
    port = int(os.getenv("SMTP_PORT", "587"))
    with smtplib.SMTP(host, port, timeout=20) as server:
        server.starttls()
        if username:
            server.login(username, password)
        server.send_message(message)
    return True


def _email_report(report):
    recipient = str(report.get("report_email") or "").strip()
    if not report.get("report_email_verified") or not recipient:
        logger.info("Attendance PDF email skipped: report recipient is not verified for %s.", report.get("owner_id"))
        return False
    if not _email_transport_configured():
        if not _is_development_environment():
            raise RuntimeError("Attendance PDF email requires SMTP or Resend credentials.")
        logger.info("Attendance PDF email skipped: no mail provider is configured in development.")
        return False
    sender = _email_sender()
    if not sender:
        raise RuntimeError("Email delivery requires SMTP_FROM or SMTP_USER.")
    message = EmailMessage()
    message["Subject"] = f'Attendance report: {report["course_code"]} - {report["date"]}'
    message["From"] = _format_email_from(sender)
    message["To"] = recipient
    message.set_content("The attached PDF contains the attendance report for your attendance session.")
    filename_prefix = "".join(
        character if character.isalnum() or character in "-_" else "-"
        for character in str(report["course_code"])
    ).strip("-") or "attendance"
    message.add_attachment(
        _build_report_pdf(report),
        maintype="application",
        subtype="pdf",
        filename=f'{filename_prefix}-{report["date"][:10]}-attendance.pdf',
    )
    return _send_email(message)


def _email_report_safely(report):
    try:
        _email_report(report)
    except Exception:
        logger.exception("Could not email attendance report for session %s", report.get("session_id"))


def _report_data(conn, backend, session):
    db_exec = backend["db_exec"]
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    beacon_ids = json.loads(session.get("beacon_ids_json") or "[]") or [session["beacon_id"]]
    clean_beacon_ids = list(dict.fromkeys(bid for bid in beacon_ids if bid))
    beacon_names_by_id = {}
    if clean_beacon_ids:
        b_placeholders = ", ".join("?" for _ in clean_beacon_ids)
        b_rows = db_exec(
            conn,
            f"SELECT id, name FROM attendance_v2_beacons WHERE college_id = ? AND id IN ({b_placeholders})",
            (college_id, *clean_beacon_ids),
        ).fetchall()
        beacon_names_by_id = {row["id"]: row["name"] for row in b_rows}
    beacon_names = [
        beacon_names_by_id.get(beacon_id) or beacon_id
        for beacon_id in beacon_ids
        if beacon_id
    ]
    students = _session_roster(conn, backend, session)
    audit_count = db_exec(
        conn,
        "SELECT COUNT(*) AS count FROM attendance_v2_record_audit WHERE college_id = ? AND session_id = ?",
        (backend["ACTIVE_COLLEGE_ID"].get(), session["id"]),
    ).fetchone()["count"]
    report_date = _parse_time(session.get("created_at")) or _now()
    tenant = backend["get_tenant_by_id"](backend["ACTIVE_COLLEGE_ID"].get())
    tenant_zone = ZoneInfo((tenant or {}).get("timezone") or "UTC")
    if session["scope"] == "CLASS":
        course = None
        if session.get("course_id"):
            course = db_exec(
                conn,
                "SELECT * FROM attendance_v2_courses WHERE college_id = ? AND id = ?",
                (backend["ACTIVE_COLLEGE_ID"].get(), session["course_id"]),
            ).fetchone()
            if not course:
                return None
        owner_id = session["created_by"]
        owner = db_exec(
            conn,
            """
            SELECT full_name, attendance_report_email, attendance_report_email_verified
            FROM users WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), str(owner_id).upper()),
        ).fetchone()
        group_label = " · ".join(
            item for item in (
                session.get("department"), session.get("year"), session.get("division")
            ) if item
        )
        course_code = course["code"] if course else group_label or "Class"
        course_title = course["title"] if course else "Class attendance"
        owner_label = "Faculty"
        owner_name = owner["full_name"] if owner else owner_id
    else:
        owner = db_exec(
            conn,
            """
            SELECT full_name, attendance_report_email, attendance_report_email_verified
            FROM users WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), str(session["created_by"]).upper()),
        ).fetchone()
        course_code = f'{session.get("hostel_block") or "Hostel"} · {session.get("wing_name") or "Wing"}'
        course_title = "Night roll call"
        owner_id = session["created_by"]
        owner_label = "Warden"
        owner_name = owner["full_name"] if owner else owner_id
    if session["scope"] == "CLASS":
        students.sort(key=lambda item: (str(item.get("roll_no") or "").casefold()))
    return {
        "session_id": session["id"],
        "scope": session["scope"],
        "owner_id": owner_id,
        "owner_label": owner_label,
        "institute": (tenant or {}).get("college_name", "Institute"),
        "course_code": course_code,
        "course_title": course_title,
        "class_group": group_label if session["scope"] == "CLASS" else "",
        "faculty_name": owner_name,
        "report_email": str(owner["attendance_report_email"] or "") if owner else "",
        "report_email_verified": bool(owner["attendance_report_email_verified"]) if owner else False,
        "date": report_date.astimezone(tenant_zone).strftime("%Y-%m-%d %H:%M"),
        "beacon_name": ", ".join(beacon_names),
        "students": students,
        "overrides": sum(item["method"] == "MANUAL_OVERRIDE" for item in students),
        "audit_entries": int(audit_count or 0),
    }


def _invalidate_v2_read_cache(backend, college_id: str, *groups: str):
    cache = backend.get("_HOT_READ_CACHE")
    if not cache:
        return
    targets = groups or (
        "v2_beacons",
        "v2_courses",
        "v2_class_groups",
        "v2_sessions",
        "v2_student_sessions",
    )
    for group in targets:
        cache.invalidate_prefix((group, college_id))


def _v2_cache_conn_tag(backend) -> int:
    return id(backend.get("get_conn"))


def _invalidate_esp32_cache(backend, college_id: str):
    cache = backend.get("_HOT_READ_CACHE")
    if cache:
        cache.invalidate_prefix(("esp32_session", college_id))
        cache.invalidate_prefix(("esp32_beacon", college_id))
        cache.invalidate_prefix(("v2_sessions", college_id))
        cache.invalidate_prefix(("v2_student_sessions", college_id))


def _sweep_expired_sessions(backend):
    reports_to_email = []
    tenant_token = backend["ACTIVE_COLLEGE_ID"].set("*")
    conn = None
    try:
        conn = backend["get_conn"]()
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_sessions WHERE status = 'OPEN' AND expires_at IS NOT NULL",
        ).fetchall()
        for row in rows:
            session = dict(row)
            expiry = _parse_time(session.get("expires_at"))
            if expiry and expiry <= _now():
                session_token = backend["ACTIVE_COLLEGE_ID"].set(session["college_id"])
                try:
                    _close_session(conn, backend, session)
                    report = _report_data(conn, backend, session)
                    conn.commit()
                    _invalidate_esp32_cache(backend, session["college_id"])
                    if report and report.get("report_email_verified") and report.get("report_email"):
                        reports_to_email.append(report)
                finally:
                    backend["ACTIVE_COLLEGE_ID"].reset(session_token)
    except Exception:
        if conn:
            conn.rollback()
        logger.exception("Attendance-v2 session expiry worker failed")
    finally:
        if conn:
            conn.close()
        backend["ACTIVE_COLLEGE_ID"].reset(tenant_token)
    return reports_to_email


async def expire_sessions_worker(backend):
    while True:
        await asyncio.sleep(10)
        reports_to_email = await asyncio.to_thread(_sweep_expired_sessions, backend)
        for report in reports_to_email:
            await asyncio.to_thread(_email_report_safely, report)


@router.get("/beacons")
def list_beacons(request: Request, scope: Optional[str] = None):
    actor = _require_roles(request, "Dean", "Faculty", "Warden", "BeaconManager")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    normalized_scope = _validate_scope(scope) if scope else None
    if normalized_scope:
        _require_feature(request, "class_attendance" if normalized_scope == "CLASS" else "hostel_attendance")
    actor_role = str(actor["role"]).upper()
    actor_uid = str(actor["user_id"])
    hostel_key = str(actor.get("hostel_block") or "").lower() if actor_role == "WARDEN" else ""
    modules = request.state.tenant.get("modules", {})
    modules_key = (bool(modules.get("class_attendance")), bool(modules.get("hostel_attendance")))
    cache = backend.get("_HOT_READ_CACHE")
    cache_key = (
        "v2_beacons",
        college_id,
        _v2_cache_conn_tag(backend),
        normalized_scope or "ALL",
        actor_role,
        "" if actor_role in {"FACULTY", "DEAN", "FOUNDER", "BEACONMANAGER"} else actor_uid,
        hostel_key,
        modules_key,
    )
    if cache is not None:
        cached = cache.get(cache_key)
        if cached is not None:
            return cached
    db_exec = backend["db_exec"]
    conn = backend["get_conn"]()
    try:
        query = "SELECT * FROM attendance_v2_beacons WHERE college_id = ?"
        params = [college_id]
        if normalized_scope:
            query += " AND scope = ?"
            params.append(normalized_scope)
        else:
            enabled_scopes = []
            if modules.get("class_attendance"):
                enabled_scopes.append("CLASS")
            if modules.get("hostel_attendance"):
                enabled_scopes.append("HOSTEL")
            if not enabled_scopes:
                return []
            query += " AND scope IN (" + ", ".join("?" for _ in enabled_scopes) + ")"
            params.extend(enabled_scopes)
        if actor_role == "FACULTY":
            query += " AND scope = 'CLASS'"
        elif actor_role not in {"DEAN", "FOUNDER", "BEACONMANAGER"}:
            query += " AND (owner_id = ? OR scope = 'HOSTEL')"
            params.append(actor_uid)
        if actor_role == "WARDEN":
            query += " AND LOWER(hostel_block) = LOWER(?)"
            params.append(str(actor.get("hostel_block") or ""))
        rows = db_exec(conn, query + " ORDER BY created_at DESC", tuple(params)).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            is_provisioned = bool(item.get("beacon_code") and item.get("signing_secret_enc"))
            result.append(
                {
                    key: value
                    for key, value in item.items()
                    if key not in {"signing_secret_enc", "room_secret_enc"}
                }
                | {"is_provisioned": is_provisioned}
            )
        if cache is not None:
            cache.set(cache_key, result, 20.0)
        return result
    finally:
        conn.close()


def _validate_beacon_assignment(scope, hostel_block, wing_name, request, backend):
    hostel_block = str(hostel_block or "").strip()
    wing_name = str(wing_name or "").strip()
    if scope == "CLASS":
        if hostel_block or wing_name:
            raise HTTPException(status_code=422, detail="Classroom beacons cannot be assigned to a hostel wing.")
        return "", ""
    if not hostel_block or not wing_name:
        raise HTTPException(status_code=422, detail="Choose a hostel and wing for a hostel beacon.")
    if str(request.state.user["role"]).upper() == "WARDEN":
        if hostel_block.casefold() != str(request.state.user.get("hostel_block") or "").casefold():
            raise HTTPException(status_code=403, detail="You can manage only beacons in your assigned hostel.")
    configured_wings = backend["configured_wings"](hostel_block)
    if configured_wings and not any(str(item).casefold() == wing_name.casefold() for item in configured_wings):
        raise HTTPException(status_code=422, detail="Choose a wing configured for this hostel.")
    if not configured_wings:
        raise HTTPException(status_code=422, detail="Configure this hostel and its wings before adding a beacon.")
    return hostel_block, wing_name


def _beacon_response(row, provisioning_secret=None):
    item = {
        key: value for key, value in dict(row).items()
        if key not in {"signing_secret_enc", "room_secret_enc"}
    }
    item["is_provisioned"] = bool(row["beacon_code"] and row["signing_secret_enc"])
    if provisioning_secret:
        item["provisioning_secret"] = provisioning_secret
    return item


@router.post("/beacons")
def create_beacon(body: BeaconInput, request: Request):
    actor = _require_roles(request, "Dean", "BeaconManager")
    backend = request.app.state.attendance_v2_backend
    scope = _validate_scope(body.scope)
    _require_feature(request, "class_attendance" if scope == "CLASS" else "hostel_attendance")
    hostel_block, wing_name = _validate_beacon_assignment(
        scope, body.hostel_block, body.wing_name, request, backend
    )
    conn = backend["get_conn"]()
    beacon_id = _new_id("BCN")
    try:
        beacon_code, signing_secret_enc, provisioning_secret = _new_beacon_credentials(conn, backend)
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_beacons
                (college_id, tenant_id, id, name, scope, owner_id, uuid, major, minor,
                 min_rssi, beacon_code, signing_secret_enc, room_secret_enc, hostel_block, wing_name,
                 is_active, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), beacon_id,
                body.name.strip(), scope, actor["user_id"],
                str(body.uuid or uuid.uuid4()), body.major, body.minor,
                body.min_rssi, beacon_code, signing_secret_enc, signing_secret_enc, hostel_block,
                wing_name, int(body.is_active), _now_text(),
            ),
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_beacons")
        row = backend["db_exec"](conn, "SELECT * FROM attendance_v2_beacons WHERE college_id = ? AND id = ?", (backend["ACTIVE_COLLEGE_ID"].get(), beacon_id)).fetchone()
        return _beacon_response(row, provisioning_secret)
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.patch("/beacons/{beacon_id}")
def update_beacon(beacon_id: str, body: BeaconInput, request: Request):
    actor = _require_roles(request, "Dean", "BeaconManager")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        current = _beacon(conn, backend, beacon_id)
        _require_feature(request, "class_attendance" if current["scope"] == "CLASS" else "hostel_attendance")
        if str(actor["role"]).upper() not in {"DEAN", "BEACONMANAGER"} and current["owner_id"] != actor["user_id"]:
            raise HTTPException(status_code=403, detail="Only the beacon owner or Dean can edit it.")
        scope = _validate_scope(body.scope)
        if scope != current["scope"]:
            raise HTTPException(status_code=400, detail="Beacon scope cannot be changed after creation.")
        hostel_block, wing_name = _validate_beacon_assignment(
            scope, body.hostel_block, body.wing_name, request, backend
        )
        backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_beacons
            SET name = ?, min_rssi = ?, hostel_block = ?, wing_name = ?, is_active = ?
            WHERE college_id = ? AND id = ?
            """,
            (
                body.name.strip(), body.min_rssi, hostel_block, wing_name,
                int(body.is_active), backend["ACTIVE_COLLEGE_ID"].get(), beacon_id,
            ),
        )
        conn.commit()
        _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_beacons")
        return {"success": True}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/beacons/{beacon_id}/toggle")
def toggle_beacon(beacon_id: str, request: Request):
    actor = _require_roles(request, "Dean", "BeaconManager")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        current = _beacon(conn, backend, beacon_id)
        _require_feature(request, "class_attendance" if current["scope"] == "CLASS" else "hostel_attendance")
        if str(actor["role"]).upper() not in {"DEAN", "BEACONMANAGER"} and current["owner_id"] != actor["user_id"]:
            raise HTTPException(status_code=403, detail="Only the beacon owner or Dean can change its status.")
        active = 0 if current["is_active"] else 1
        backend["db_exec"](
            conn, "UPDATE attendance_v2_beacons SET is_active = ? WHERE college_id = ? AND id = ?",
            (active, backend["ACTIVE_COLLEGE_ID"].get(), beacon_id),
        )
        conn.commit()
        _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_beacons")
        return {"success": True, "is_active": bool(active)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/beacons/{beacon_id}/provision")
def provision_beacon(beacon_id: str, request: Request):
    _require_roles(request, "Dean", "BeaconManager")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        beacon = _beacon(conn, backend, beacon_id)
        open_sessions = backend["db_exec"](
            conn,
            "SELECT beacon_id, beacon_ids_json FROM attendance_v2_sessions WHERE college_id = ? AND status = 'OPEN'",
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
        if any(
            beacon_id == row["beacon_id"]
            or beacon_id in (json.loads(row["beacon_ids_json"] or "[]"))
            for row in open_sessions
        ):
            raise HTTPException(status_code=409, detail="Close active attendance sessions before rotating this beacon key.")
        beacon_code, signing_secret_enc, provisioning_secret = _new_beacon_credentials(conn, backend)
        backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_beacons
            SET beacon_code = ?, signing_secret_enc = ?, room_secret_enc = ?
            WHERE college_id = ? AND id = ?
            """,
            (beacon_code, signing_secret_enc, signing_secret_enc, backend["ACTIVE_COLLEGE_ID"].get(), beacon_id),
        )
        conn.commit()
        _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_beacons")
        return {
            "success": True,
            "beacon_id": beacon_id,
            "beacon_code": beacon_code,
            "provisioning_secret": provisioning_secret,
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/courses")
def create_course(body: CourseInput, request: Request):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Faculty", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    course_id = _new_id("CRS")
    try:
        if body.default_beacon_id:
            beacon = _beacon(conn, backend, body.default_beacon_id, "CLASS")
            if not beacon["is_active"]:
                raise HTTPException(status_code=400, detail="Choose an active classroom beacon.")
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_courses
                (college_id, tenant_id, id, code, title, faculty_id, default_beacon_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), course_id,
                body.code.strip().upper(), body.title.strip(), actor["user_id"],
                body.default_beacon_id, _now_text(),
            ),
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_courses")
        return {"id": course_id, "code": body.code.strip().upper(), "title": body.title.strip()}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/courses")
def list_courses(request: Request):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Dean", "Faculty")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    cache = backend.get("_HOT_READ_CACHE")
    cache_key = ("v2_courses", college_id, _v2_cache_conn_tag(backend))
    if cache is not None:
        cached = cache.get(cache_key)
        if cached is not None:
            return cached
    conn = backend["get_conn"]()
    try:
        result = [
            dict(row)
            for row in backend["db_exec"](
                conn,
                "SELECT * FROM attendance_v2_courses WHERE college_id = ? ORDER BY code",
                (college_id,),
            ).fetchall()
        ]
        if cache is not None:
            cache.set(cache_key, result, 20.0)
        return result
    finally:
        conn.close()


@router.get("/directory/class-groups")
def attendance_class_groups(request: Request):
    _require_feature(request, "class_attendance")
    _require_roles(request, "Dean", "Faculty")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    cache = backend.get("_HOT_READ_CACHE")
    cache_key = ("v2_class_groups", college_id, _v2_cache_conn_tag(backend))
    if cache is not None:
        cached = cache.get(cache_key)
        if cached is not None:
            return cached
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT MIN(TRIM(department)) AS department, MIN(TRIM(year)) AS year,
                   MIN(TRIM(division)) AS division, COUNT(*) AS student_count
            FROM users
            WHERE college_id = ? AND role = 'Student'
              AND TRIM(COALESCE(department, '')) <> ''
              AND TRIM(COALESCE(year, '')) <> ''
              AND TRIM(COALESCE(division, '')) <> ''
            GROUP BY LOWER(TRIM(department)), LOWER(TRIM(year)), LOWER(TRIM(division))
            ORDER BY LOWER(MIN(TRIM(department))), LOWER(MIN(TRIM(year))), LOWER(MIN(TRIM(division)))
            """,
            (college_id,),
        ).fetchall()
        result = [dict(row) for row in rows]
        if cache is not None:
            cache.set(cache_key, result, 20.0)
        return result
    finally:
        conn.close()


@router.get("/directory/students")
def attendance_student_directory(
    request: Request,
    q: str = "",
    department: str = "",
    scope: str = "CLASS",
):
    actor = _require_roles(request, "Dean", "Faculty", "Warden")
    normalized_scope = _validate_scope(scope)
    _require_feature(
        request,
        "class_attendance" if normalized_scope == "CLASS" else "hostel_attendance",
    )
    backend = request.app.state.attendance_v2_backend
    predicates = ["college_id = ?", "role = 'Student'"]
    values = [backend["ACTIVE_COLLEGE_ID"].get()]
    if str(actor["role"]).upper() == "WARDEN":
        hostel_block = str(actor.get("hostel_block") or "").strip()
        if not hostel_block or hostel_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
        predicates.append("LOWER(COALESCE(hostel_block, '')) = LOWER(?)")
        values.append(hostel_block)
    elif str(actor["role"]).upper() == "FACULTY" and str(actor.get("department") or "").strip():
        predicates.append("LOWER(COALESCE(department, '')) = LOWER(?)")
        values.append(str(actor["department"]).strip())
    elif department.strip():
        predicates.append("LOWER(COALESCE(department, '')) = LOWER(?)")
        values.append(department.strip())
    if q.strip():
        predicates.append("(UPPER(user_id) LIKE ? OR UPPER(full_name) LIKE ?)")
        search = f"%{q.strip().upper()}%"
        values.extend((search, search))
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT user_id, full_name, department, year, division, hostel_block, room, wing
            FROM users WHERE """ + " AND ".join(predicates) + " ORDER BY user_id LIMIT 1000",
            tuple(values),
        ).fetchall()
        return [
            {
                "user_id": row["user_id"],
                "roll_no": row["user_id"],
                "student_name": row["full_name"],
                "department": row["department"],
                "year": row["year"],
                "division": row["division"],
                "hostel_block": row["hostel_block"],
                "room_no": row["room"],
                "wing": row["wing"],
            }
            for row in rows
        ]
    finally:
        conn.close()


def _add_students(conn, backend, course_id, students, actor=None):
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    added = 0
    for student in students:
        roll_no = student["roll_no"].strip().upper()
        if not roll_no:
            continue
        account = backend["db_exec"](
            conn,
            "SELECT user_id, full_name, department FROM users WHERE college_id = ? AND role = 'Student' AND UPPER(user_id) = ?",
            (college_id, roll_no),
        ).fetchone()
        if not account:
            raise HTTPException(
                status_code=404,
                detail=f"Student account {roll_no} was not found. Ask Student Onboarding Staff to create it first.",
            )
        faculty_department = str((actor or {}).get("department") or "").strip()
        if str((actor or {}).get("role") or "").upper() == "FACULTY" and faculty_department:
            if str(account["department"] or "").strip().casefold() != faculty_department.casefold():
                raise HTTPException(
                    status_code=403,
                    detail=f"Student {roll_no} is outside your department roster.",
                )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_course_enrollments
                (college_id, tenant_id, id, course_id, student_id, roll_no, student_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (course_id, roll_no) DO UPDATE SET
                student_id = excluded.student_id, student_name = excluded.student_name
            """,
            (
                college_id, college_id, _new_id("ENR"), course_id, account["user_id"],
                roll_no, str(account["full_name"] or "").strip(), _now_text(),
            ),
        )
        added += 1
    return added


@router.post("/courses/{course_id}/students")
def add_course_student(course_id: str, body: StudentInput, request: Request):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Faculty", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        _course_for_user(conn, backend, course_id, actor, allow_admin=str(actor["role"]).upper() == "DEAN")
        count = _add_students(conn, backend, course_id, [body.model_dump()], actor)
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_student_sessions", "v2_sessions")
        return {"success": True, "added": count}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/courses/{course_id}/students/range")
def add_course_roll_range(course_id: str, body: RollRangeInput, request: Request):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Faculty", "Dean")
    start = body.start_roll_no.strip().upper()
    end = body.end_roll_no.strip().upper()
    match_start = re.fullmatch(r"(.*?)(\d+)", start)
    match_end = re.fullmatch(r"(.*?)(\d+)", end)
    if not match_start or not match_end or match_start.group(1) != match_end.group(1):
        raise HTTPException(status_code=400, detail="Roll range must share a prefix and end in a number.")
    first, last = int(match_start.group(2)), int(match_end.group(2))
    if last < first or last - first > 999:
        raise HTTPException(status_code=400, detail="Roll range must be ascending and contain at most 1,000 students.")
    width = max(len(match_start.group(2)), len(match_end.group(2)))
    students = [{"roll_no": f"{match_start.group(1)}{value:0{width}d}", "student_name": ""} for value in range(first, last + 1)]
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        _course_for_user(conn, backend, course_id, actor, allow_admin=str(actor["role"]).upper() == "DEAN")
        count = _add_students(conn, backend, course_id, students, actor)
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_student_sessions", "v2_sessions")
        return {"success": True, "added": count}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _import_course_roster_sync(backend, course_id: str, students: list, actor: dict, college_id: str) -> dict:
    conn = backend["get_conn"]()
    try:
        _course_for_user(conn, backend, course_id, actor, allow_admin=str(actor["role"]).upper() == "DEAN")
        count = _add_students(conn, backend, course_id, students, actor)
        conn.commit()
        _invalidate_v2_read_cache(backend, college_id, "v2_student_sessions", "v2_sessions")
        return {"success": True, "added": count}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/courses/{course_id}/students/csv")
async def import_course_roster(course_id: str, request: Request, file: UploadFile = File(...)):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Faculty", "Dean")
    data = await file.read(2_000_001)
    if len(data) > 2_000_000:
        raise HTTPException(status_code=413, detail="Roster CSV must be no larger than 2 MB.")
    try:
        rows = list(csv.DictReader(io.StringIO(data.decode("utf-8-sig"))))
    except (UnicodeDecodeError, csv.Error) as error:
        raise HTTPException(status_code=400, detail="Upload a valid UTF-8 CSV with roll_no and name columns.") from error
    if not rows or not {"roll_no", "name"}.issubset({str(key).strip().lower() for key in rows[0]}):
        raise HTTPException(status_code=400, detail="CSV header must contain roll_no,name.")
    if len(rows) > 1000:
        raise HTTPException(status_code=400, detail="Roster CSV must contain no more than 1,000 student rows.")
    students = [
        {
            "roll_no": next((value for key, value in row.items() if str(key).strip().lower() == "roll_no"), ""),
            "student_name": next((value for key, value in row.items() if str(key).strip().lower() == "name"), ""),
        }
        for row in rows
    ]
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    return await asyncio.to_thread(_import_course_roster_sync, backend, course_id, students, actor, college_id)


@router.get("/courses/{course_id}/roster")
def get_course_roster(course_id: str, request: Request):
    _require_feature(request, "class_attendance")
    actor = _require_roles(request, "Faculty", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        _course_for_user(conn, backend, course_id, actor, allow_admin=str(actor["role"]).upper() == "DEAN")
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_course_enrollments WHERE college_id = ? AND course_id = ? ORDER BY roll_no",
            (backend["ACTIVE_COLLEGE_ID"].get(), course_id),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/hostel/members")
def add_hostel_member(body: HostelMemberInput, request: Request):
    _require_feature(request, "hostel_attendance")
    _require_roles(request, "StudentOnboarding")
    backend = request.app.state.attendance_v2_backend
    wing = body.wing_name.strip()
    room = body.room_no.strip()
    roll = body.roll_no.strip().upper()
    if not wing or not room or not roll:
        raise HTTPException(status_code=400, detail="Wing, room number, and roll number are required.")
    hostel_block = body.hostel_block.strip()
    if not hostel_block:
        raise HTTPException(status_code=400, detail="Hostel block is required.")
    configured_wings = backend["configured_wings"](hostel_block)
    if not any(str(item).casefold() == wing.casefold() for item in configured_wings):
        raise HTTPException(status_code=422, detail="Choose a wing configured for this hostel.")
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND role = 'Student' AND UPPER(user_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), roll),
        ).fetchone()
        if not student:
            raise HTTPException(
                status_code=404,
                detail=f"Student account {roll} was not found. Ask Student Onboarding Staff to create it first.",
            )
        backend["db_exec"](
            conn,
            """
            UPDATE users SET hostel_block = ?, wing = ?, room = ?
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (hostel_block, wing, room, backend["ACTIVE_COLLEGE_ID"].get(), roll),
        )
        link_student_records(conn, backend, backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"])
        conn.commit()
        _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_beacons")
        return {"success": True}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/sessions")
def start_session(body: SessionInput, request: Request):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    scope = _validate_scope(body.scope)
    _require_feature(request, "class_attendance" if scope == "CLASS" else "hostel_attendance")
    if body.duration_minutes not in {None, 2, 3, 5, 10}:
        raise HTTPException(status_code=400, detail="Session duration must be 2, 3, 5, 10 minutes, or manual stop.")
    if scope == "CLASS" and str(actor["role"]).upper() not in {"FACULTY", "DEAN"}:
        raise HTTPException(status_code=403, detail="Only Faculty or the Dean can start a class session.")
    class_group = {
        "department": str(body.department or "").strip(),
        "year": str(body.year or "").strip(),
        "division": str(body.division or "").strip(),
    }
    has_class_details = any(class_group.values())
    use_profile_roster = scope == "CLASS" and all(class_group.values())
    if scope == "CLASS" and has_class_details and not use_profile_roster:
        raise HTTPException(status_code=400, detail="Choose a department, academic year, and division.")
    if scope == "CLASS" and not use_profile_roster and not body.course_id:
        raise HTTPException(status_code=400, detail="Choose a class division or an existing course.")
    wing_name = str(body.wing_name or "").strip()
    if scope == "HOSTEL" and (not wing_name or str(actor["role"]).upper() not in {"WARDEN", "DEAN"}):
        raise HTTPException(status_code=403, detail="A Warden must choose a wing to start a hostel session.")
    beacon_ids = list(dict.fromkeys(body.beacon_ids or [body.beacon_id]))
    if not beacon_ids or len(beacon_ids) > 20 or body.beacon_id not in beacon_ids:
        raise HTTPException(status_code=422, detail="Choose up to 20 attendance beacons, including the primary beacon.")
    hostel_block = ""
    if scope == "HOSTEL":
        hostel_block = (
            str(actor.get("hostel_block") or "").strip()
            if str(actor["role"]).upper() == "WARDEN"
            else str(body.hostel_block or "").strip()
        )
        if not hostel_block:
            raise HTTPException(status_code=400, detail="Choose a specific hostel block for this roll call.")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        selected_beacons = []
        for selected_id in beacon_ids:
            beacon = _beacon(conn, backend, selected_id, scope)
            if not beacon["is_active"]:
                raise HTTPException(status_code=400, detail=f'The selected beacon "{beacon["name"]}" is inactive.')
            if not beacon["beacon_code"]:
                raise HTTPException(
                    status_code=409,
                    detail=f'Configure the selected beacon "{beacon["name"]}" with the Beacon Manager before starting attendance.',
                )
            if scope == "HOSTEL":
                if str(beacon.get("hostel_block") or "").casefold() != hostel_block.casefold():
                    raise HTTPException(status_code=403, detail="Every selected beacon must belong to this hostel.")
                beacon_wing = str(beacon.get("wing_name") or "").casefold()
                if wing_name.casefold() != "all" and beacon_wing not in {wing_name.casefold(), "all"}:
                    raise HTTPException(status_code=403, detail="Select beacons configured for this wing or its hostel.")
            selected_beacons.append(beacon)
        beacon = next(item for item in selected_beacons if item["id"] == body.beacon_id)
        if scope == "CLASS":
            if use_profile_roster:
                if body.course_id:
                    _course_for_user(conn, backend, body.course_id, actor, allow_admin=True)
                group_roster = backend["db_exec"](
                    conn,
                    """
                    SELECT user_id, full_name FROM users
                    WHERE college_id = ? AND role = 'Student'
                      AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(?)
                      AND LOWER(TRIM(COALESCE(year, ''))) = LOWER(?)
                      AND LOWER(TRIM(COALESCE(division, ''))) = LOWER(?)
                    ORDER BY UPPER(user_id), user_id
                    """,
                    (
                        backend["ACTIVE_COLLEGE_ID"].get(), class_group["department"],
                        class_group["year"], class_group["division"],
                    ),
                ).fetchall()
                if not group_roster:
                    raise HTTPException(status_code=400, detail="No students are assigned to the selected class division.")
            else:
                _course_for_user(
                    conn, backend, body.course_id, actor,
                    allow_admin=str(actor["role"]).upper() == "DEAN",
                )
                group_roster = None
        else:
            if str(actor["role"]).upper() == "WARDEN" and not backend["db_exec"](
                conn,
                """
                SELECT 1 FROM attendance_v2_hostel_wing_members
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
                  AND (? = 'ALL' OR LOWER(wing_name) = LOWER(?))
                LIMIT 1
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), hostel_block, wing_name, wing_name),
            ).fetchone():
                raise HTTPException(status_code=403, detail="No roster is configured for this wing in your assigned hostel.")
            if not backend["db_exec"](
                conn,
                """
                SELECT 1 FROM attendance_v2_hostel_wing_members
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
                  AND (? = 'ALL' OR LOWER(wing_name) = LOWER(?))
                LIMIT 1
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), hostel_block, wing_name, wing_name),
            ).fetchone():
                raise HTTPException(status_code=400, detail="No students are assigned to the selected hostel wing.")
        created_at = _now()
        if scope == "CLASS":
            ten_minutes_ago = (created_at - timedelta(minutes=10)).isoformat(timespec="seconds")
            existing_open = backend["db_exec"](
                conn,
                """
                SELECT * FROM attendance_v2_sessions
                WHERE college_id = ? AND scope = 'CLASS' AND status = 'OPEN'
                  AND COALESCE(course_id, '') = ?
                  AND beacon_id = ?
                  AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(?)
                  AND LOWER(TRIM(COALESCE(year, ''))) = LOWER(?)
                  AND LOWER(TRIM(COALESCE(division, ''))) = LOWER(?)
                  AND created_at >= ?
                ORDER BY created_at DESC LIMIT 1
                """,
                (
                    backend["ACTIVE_COLLEGE_ID"].get(),
                    str(body.course_id or ""),
                    body.beacon_id,
                    class_group["department"],
                    class_group["year"],
                    class_group["division"],
                    ten_minutes_ago,
                ),
            ).fetchone()
            if existing_open and not _session_expired(dict(existing_open)):
                existing_session = dict(existing_open)
                existing_beacon = _beacon(conn, backend, existing_session["beacon_id"], "CLASS")
                response = {
                    "id": existing_open["id"],
                    "scope": existing_open["scope"],
                    "status": "OPEN",
                    "expires_at": existing_open["expires_at"],
                    "started_at": existing_open["created_at"],
                    "idempotent": True,
                }
                if scope == "CLASS":
                    response.update(_activation_payload(conn, backend, existing_session, existing_beacon))
                    conn.commit()
                return response
        session_id = _new_id("SES")
        expires_at = (created_at + timedelta(minutes=body.duration_minutes)).isoformat(timespec="seconds") if body.duration_minutes else None
        ble_nonce = secrets.token_hex(4)
        session_nonce = secrets.token_urlsafe(24)
        ble_nonce_expires_at = (
            _parse_time(expires_at).isoformat(timespec="seconds")
            if expires_at else (created_at + timedelta(hours=24)).isoformat(timespec="seconds")
        )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_sessions
                (college_id, tenant_id, id, scope, course_id, department, year, division,
                 wing_name, hostel_block, beacon_id, beacon_ids_json, created_by, status,
                 expires_at, current_nonce, nonce_expires_at, ble_nonce, ble_nonce_expires_at,
                 session_nonce, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), session_id, scope,
                body.course_id if scope == "CLASS" else None,
                class_group["department"] if scope == "CLASS" else "",
                class_group["year"] if scope == "CLASS" else "",
                class_group["division"] if scope == "CLASS" else "",
                wing_name, hostel_block, body.beacon_id, json.dumps(beacon_ids), actor["user_id"], expires_at,
                secrets.token_urlsafe(24), (created_at + timedelta(seconds=120)).isoformat(timespec="seconds"),
                ble_nonce, ble_nonce_expires_at,
                session_nonce,
                created_at.isoformat(timespec="seconds"),
            ),
        )
        if use_profile_roster:
            for student in group_roster:
                backend["db_exec"](
                    conn,
                    """
                    INSERT INTO attendance_v2_session_roster
                        (college_id, tenant_id, session_id, student_id, roll_no, student_name, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), session_id,
                        student["user_id"], student["user_id"], student["full_name"] or "",
                        created_at.isoformat(timespec="seconds"),
                    ),
                )
        response = {
            "id": session_id,
            "scope": scope,
            "status": "OPEN",
            "expires_at": expires_at,
            "started_at": created_at.isoformat(timespec="seconds"),
        }
        if scope == "CLASS":
            session = {
                "id": session_id,
                "session_nonce": session_nonce,
                "ble_nonce": ble_nonce,
                "created_at": created_at.isoformat(timespec="seconds"),
                "expires_at": expires_at,
            }
            response.update(_activation_payload(conn, backend, session, beacon))
        conn.commit()
        _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_student_sessions")
        return response
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _ensure_session_nonce(conn, backend, session):
    if session["status"] == "OPEN" and not _session_expired(session):
        nonce_expiry = _parse_time(session["nonce_expires_at"])
        remaining_seconds = (nonce_expiry - _now()).total_seconds() if nonce_expiry else 0
        if not nonce_expiry or remaining_seconds < 30:
            now = _now()
            session["current_nonce"] = secrets.token_urlsafe(24)
            session["nonce_expires_at"] = (now + timedelta(seconds=120)).isoformat(timespec="seconds")
            backend["db_exec"](
                conn,
                """
                UPDATE attendance_v2_sessions SET current_nonce = ?, nonce_expires_at = ?
                WHERE college_id = ? AND id = ?
                """,
                (
                    session["current_nonce"], session["nonce_expires_at"],
                    backend["ACTIVE_COLLEGE_ID"].get(), session["id"],
                ),
            )
    return session


def _get_session(conn, backend, session_id):
    row = backend["db_exec"](
        conn,
        "SELECT * FROM attendance_v2_sessions WHERE college_id = ? AND id = ?",
        (backend["ACTIVE_COLLEGE_ID"].get(), session_id),
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Attendance session not found.")
    return _ensure_session_nonce(conn, backend, dict(row))


def _session_expired(session):
    expires = _parse_time(session.get("expires_at"))
    return bool(session.get("status") == "OPEN" and expires and expires <= _now())


@reverse_ble_router.post("/sessions/{session_id}/ios-ble-token")
def issue_ios_ble_token(session_id: str, body: ReverseBleCheckInInput, request: Request):
    return _issue_reverse_ble_token(session_id, body, request, ios=True)


@reverse_ble_router.post("/sessions/{session_id}/android-ble-nonce")
def issue_android_ble_nonce(session_id: str, body: ReverseBleCheckInInput, request: Request):
    return _issue_reverse_ble_token(session_id, body, request, ios=False)


def _validate_optional_liveness_metrics(liveness: Optional[dict]) -> None:
    if liveness is None:
        return
    if not isinstance(liveness, dict):
        raise HTTPException(status_code=422, detail="Invalid liveness payload.")
    if "blink_ear_curve" in liveness and liveness["blink_ear_curve"] is not None:
        curve = liveness["blink_ear_curve"]
        if not isinstance(curve, list) or len(curve) < 2:
            raise HTTPException(status_code=403, detail="Face liveness blink check failed.")
        try:
            values = [float(item) for item in curve if not isinstance(item, bool)]
        except (TypeError, ValueError) as error:
            raise HTTPException(status_code=403, detail="Face liveness blink check failed.") from error
        if len(values) != len(curve) or any(not math.isfinite(val) for val in values):
            raise HTTPException(status_code=403, detail="Face liveness blink check failed.")
        mean = sum(values) / len(values)
        variance = sum((val - mean) ** 2 for val in values) / len(values)
        if variance <= 0 or (max(values) - min(values)) < 0.05:
            raise HTTPException(status_code=403, detail="Face liveness blink variance check failed.")
    if "rgb_reflection_delta" in liveness and liveness["rgb_reflection_delta"] is not None:
        raw_delta = liveness["rgb_reflection_delta"]
        if isinstance(raw_delta, bool):
            raise HTTPException(status_code=403, detail="Face liveness reflection check failed.")
        try:
            delta = float(raw_delta)
        except (TypeError, ValueError) as error:
            raise HTTPException(status_code=403, detail="Face liveness reflection check failed.") from error
        if not math.isfinite(delta) or delta <= 0.0:
            raise HTTPException(status_code=403, detail="Face liveness reflection check failed.")


def _check_and_record_checkin_image_hash(conn, backend, college_id: str, student_id: str, image_sha256: str) -> None:
    student_upper = str(student_id or "").strip().upper()
    _ensure_reverse_ble_runtime_tables(conn, backend)
    lookup_ok, existing = _run_v2_runtime_savepoint(
        conn,
        backend,
        "face_replay_hashes.select",
        lambda: backend["db_exec"](
            conn,
            """
            SELECT 1 FROM attendance_v2_face_replay_hashes
            WHERE college_id = ? AND UPPER(student_id) = ? AND image_sha256 = ?
            """,
            (college_id, student_upper, image_sha256),
        ).fetchone(),
    )
    if lookup_ok and existing:
        raise HTTPException(
            status_code=403,
            detail="This face image was already used. Capture a live image and try again.",
        )

    def _insert_hash():
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_face_replay_hashes
                (college_id, student_id, image_sha256, created_at)
            VALUES (?, ?, ?, ?)
            """,
            (college_id, student_upper, image_sha256, _now_text()),
        )

    if bool(backend.get("USE_POSTGRES")):
        sp_name = "vidyut_v2_replay_hash_insert"
        try:
            backend["db_exec"](conn, f"SAVEPOINT {sp_name}")
            _insert_hash()
            backend["db_exec"](conn, f"RELEASE SAVEPOINT {sp_name}")
        except Exception as exc:
            try:
                backend["db_exec"](conn, f"ROLLBACK TO SAVEPOINT {sp_name}")
                backend["db_exec"](conn, f"RELEASE SAVEPOINT {sp_name}")
            except Exception:
                pass
            err_text = f"{type(exc).__name__} {exc}".lower()
            if "unique" in err_text or "duplicate" in err_text or "integrity" in err_text:
                raise HTTPException(
                    status_code=403,
                    detail="This face image was already used. Capture a live image and try again.",
                ) from exc
            logger.warning("Optional face replay hash write skipped: %s: %s", type(exc).__name__, exc)
    else:
        try:
            _insert_hash()
        except Exception as exc:
            err_text = f"{type(exc).__name__} {exc}".lower()
            if "unique" in err_text or "constraint" in err_text or "integrity" in err_text:
                raise HTTPException(
                    status_code=403,
                    detail="This face image was already used. Capture a live image and try again.",
                ) from exc
            logger.warning("Optional face replay hash write skipped: %s: %s", type(exc).__name__, exc)


def _embedding_model_version(backend) -> str:
    return str(backend.get("FACE_EMBEDDING_MODEL_VERSION") or EMBEDDING_MODEL_VERSION)


def _assert_compatible_device_embedding(device, backend) -> None:
    expected_model = _embedding_model_version(backend)
    stored_model = str(_v2_row_value(device, "embedding_model", default="") or "").strip()
    if stored_model != expected_model:
        raise HTTPException(
            status_code=409,
            detail="Face recognition was upgraded — tap Update Face Profile for 1-tap face re-enrollment on this device.",
        )


def _issue_reverse_ble_token(session_id, body, request, ios):
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    live_image = body.live_image_base64
    image_sha256 = hashlib.sha256(live_image.encode("utf-8")).hexdigest()
    body.live_image_base64 = ""
    try:
        _validate_optional_liveness_metrics(getattr(body, "liveness", None))
        session = _get_session(conn, backend, session_id)
        if session["status"] != "OPEN" or _session_expired(session):
            raise HTTPException(status_code=409, detail="This attendance session is closed.")
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        if (
            body.session_nonce != session["current_nonce"]
            or (_parse_time(session["nonce_expires_at"]) or _now()) <= _now()
        ):
            raise HTTPException(status_code=409, detail="The session challenge expired. Retry the passkey check.")

        roster = _session_roster(conn, backend, session)
        roster_entry = next(
            (
                item for item in roster
                if str(item.get("student_id") or "").upper() == str(student["user_id"]).upper()
            ),
            None,
        )
        if not roster_entry:
            raise HTTPException(status_code=403, detail="You are not enrolled in this attendance session.")
        roll_id = _compute_ble_roll_id(
            roster_entry.get("roll_no")
            or roster_entry.get("roll_number")
            or student.get("roll_number")
            or student.get("user_id"),
            explicit_ble_roll_id=roster_entry.get("ble_roll_id")
            or student.get("ble_roll_id")
            or student.get("roll_id"),
        )

        try:
            ble_nonce = bytes.fromhex(str(session.get("ble_nonce") or ""))
        except (TypeError, ValueError) as error:
            raise HTTPException(status_code=409, detail="This session no longer accepts BLE attendance.") from error
        ble_nonce_expiry = _parse_time(session["ble_nonce_expires_at"])
        if len(ble_nonce) != 4 or not ble_nonce_expiry or ble_nonce_expiry <= _now():
            raise HTTPException(status_code=409, detail="This session no longer accepts BLE attendance.")

        device = backend["db_exec"](
            conn,
            """
            SELECT * FROM attendance_v2_student_devices
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (college_id, str(student["user_id"]).upper()),
        ).fetchone()
        if not device:
            raise HTTPException(status_code=403, detail="Enroll an approved device and face reference before checking in.")
        if not ios and not device["ble_secret_enc"]:
            raise HTTPException(status_code=403, detail="This device is not enrolled for Reverse BLE attendance.")
        credential_dict = body.credential if isinstance(body.credential, dict) else {}
        if _is_ecdsa_device_key_credential(credential_dict):
            # ── ECDSA device-key verification ──────────────────────────────────
            _verify_ecdsa_device_key_credential(
                credential_dict,
                stored_key_id=device["webauthn_credential_id"],
                stored_spki_b64=device["public_key_cbor"],
                challenge_b64url=body.session_nonce,
            )
            new_sign_count = int(device["sign_count"]) + 1
        else:
            # ── Legacy WebAuthn passkey verification ───────────────────────────
            if (
                credential_dict.get("id")
                and device["webauthn_credential_id"]
                and credential_dict.get("id") != device["webauthn_credential_id"]
            ):
                raise HTTPException(status_code=403, detail="This account is locked to another registered device.")
            origin, rp_id = backend["expected_webauthn_origin"](
                request, for_credential_verification=True
            )
            try:
                verified = backend["verify_authentication_response"](
                    credential=body.credential,
                    expected_challenge=backend["base64url_to_bytes"](body.session_nonce),
                    expected_rp_id=rp_id,
                    expected_origin=origin,
                    credential_public_key=backend["base64url_to_bytes"](device["public_key_cbor"]),
                    credential_current_sign_count=int(device["sign_count"]),
                    require_user_verification=True,
                )
            except (backend["WebAuthnException"], ValueError, TypeError) as error:
                raise HTTPException(status_code=403, detail="Hardware passkey assertion could not be verified.") from error
            new_sign_count = verified.new_sign_count

        _assert_compatible_device_embedding(device, backend)
        embedding_enc = backend["_compute_enrollment_embedding"](live_image)
        live_image = None
        try:
            candidate_bytes = backend["_embedding_cipher"]().decrypt(embedding_enc.encode("ascii"))
            import numpy as np
            candidate = np.frombuffer(candidate_bytes, dtype=np.float32)
            matched = backend["_verify_embedding"](candidate.tolist(), device["reference_face_embedding_enc"])
            del candidate, candidate_bytes, embedding_enc
        except (ValueError, TypeError, InvalidToken) as error:
            raise HTTPException(
                status_code=403,
                detail="Enrolled face reference could not be verified. Ask faculty to unlock re-enrollment.",
            ) from error
        if not matched:
            raise HTTPException(status_code=403, detail="Face verification did not match the enrolled reference.")
        _check_and_record_checkin_image_hash(conn, backend, college_id, student["user_id"], image_sha256)

        now = _now()
        expires_at = min(now + timedelta(seconds=15), ble_nonce_expiry)
        created_at = _now_text()
        token = None
        if ios:
            _ensure_reverse_ble_runtime_tables(conn, backend)
            token = secrets.token_bytes(8)
            token_hash = hashlib.sha256(token).hexdigest()
            backend["db_exec"](
                conn,
                """
                INSERT INTO attendance_v2_ios_ble_tokens
                    (college_id, token_hash, session_id, student_id, roll_id, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    college_id, token_hash, session["id"], student["user_id"],
                    str(roll_id), expires_at.isoformat(timespec="seconds"), created_at,
                ),
            )
        backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_student_devices SET sign_count = ?
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (new_sign_count, college_id, str(student["user_id"]).upper()),
        )
        conn.commit()
        response = {
            "success": True,
            "session_nonce": ble_nonce.hex(),
            "ble_nonce": ble_nonce.hex(),
            "expires_at": int(expires_at.timestamp()),
            "roll_id": roll_id,
            "ble_roll_id": roll_id,
        }
        if token:
            response["attendance_token"] = token.hex()
        return response
    except Exception:
        conn.rollback()
        raise
    finally:
        body.live_image_base64 = ""
        live_image = None
        conn.close()


def _process_reverse_ble_batch(body, request):
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        if len(body.raw_records_json.encode("utf-8")) > 256_000:
            raise HTTPException(status_code=413, detail="The attendance batch is too large.")
        try:
            records = json.loads(body.raw_records_json)
        except json.JSONDecodeError as error:
            raise HTTPException(status_code=400, detail="The attendance batch JSON is invalid.") from error
        if not isinstance(records, list) or not records or len(records) > 200:
            raise HTTPException(status_code=400, detail="A batch must contain 1 to 200 attendance records.")

        session = _get_session(conn, backend, body.session_id)
        if session["status"] != "OPEN" or _session_expired(session):
            raise HTTPException(status_code=409, detail="This attendance session is closed.")
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        allowed_beacons = json.loads(session.get("beacon_ids_json") or "[]") or [session["beacon_id"]]
        if body.beacon_id not in allowed_beacons:
            raise HTTPException(status_code=403, detail="This beacon is not assigned to the attendance session.")
        beacon = _beacon(conn, backend, body.beacon_id, session["scope"])
        if not beacon["is_active"] or not beacon["signing_secret_enc"]:
            raise HTTPException(status_code=403, detail="The ESP32 beacon is inactive or not provisioned.")
        try:
            beacon_secret_hex = backend["_beacon_signing_cipher"]().decrypt(
                beacon["signing_secret_enc"].encode("ascii")
            ).decode("ascii")
            beacon_secret = bytes.fromhex(beacon_secret_hex)
        except (ValueError, TypeError, UnicodeDecodeError, InvalidToken) as error:
            raise HTTPException(status_code=503, detail="The ESP32 signing key could not be loaded.") from error
        expected_batch_signature = _hmac_digest(
            beacon_secret, body.raw_records_json.encode("utf-8")
        ).hex()
        if not hmac.compare_digest(expected_batch_signature, body.esp32_batch_signature.lower()):
            raise HTTPException(status_code=403, detail="The ESP32 batch signature is invalid.")

        existing_batch = backend["db_exec"](
            conn,
            """
            SELECT session_id, beacon_id FROM attendance_v2_ble_batches
            WHERE college_id = ? AND batch_id = ?
            """,
            (college_id, body.batch_id),
        ).fetchone()
        if existing_batch:
            if existing_batch["session_id"] == body.session_id and existing_batch["beacon_id"] == body.beacon_id:
                conn.commit()
                return {"success": True, "accepted": 0, "rejected": [], "duplicate_batch": True}
            raise HTTPException(status_code=409, detail="This batch ID is already assigned to another session or beacon.")

        nonce = bytes.fromhex(session["ble_nonce"])
        nonce_expiry = _parse_time(session.get("ble_nonce_expires_at"))
        if not nonce_expiry or nonce_expiry <= _now():
            raise HTTPException(status_code=409, detail="The BLE session nonce has expired.")
        roster = _session_roster(conn, backend, session)
        by_roll = {}
        for item in roster:
            roll_raw = item.get("roll_no") or item.get("roll_number") or item.get("student_id")
            explicit_raw = item.get("ble_roll_id")
            if not roll_raw and explicit_raw is None:
                continue
            try:
                numeric_roll = _compute_ble_roll_id(roll_raw, explicit_ble_roll_id=explicit_raw)
            except HTTPException:
                continue
            by_roll[numeric_roll] = item

        accepted = []
        rejected = []
        matched_students = []
        matched_student_ids = []
        for record in records:
            if not isinstance(record, dict):
                rejected.append({"reason": "malformed"})
                continue
            try:
                roll_id = int(record["student_roll_id"])
                rssi = int(record["rssi"])
                record_nonce = bytes.fromhex(str(record["session_nonce"]))
                proof = bytes.fromhex(str(record["proof"]))
            except (KeyError, TypeError, ValueError):
                rejected.append({"reason": "malformed"})
                continue
            if not 0 <= roll_id <= 0xffffffff or len(record_nonce) != 4 or len(proof) != 8:
                rejected.append({"reason": "malformed"})
                continue
            student = by_roll.get(roll_id)
            if not student or not student.get("student_id"):
                rejected.append({"student_roll_id": roll_id, "reason": "not_enrolled"})
                continue
            if record_nonce != nonce:
                rejected.append({"student_roll_id": roll_id, "reason": "stale_nonce"})
                continue
            if rssi < int(beacon["min_rssi"]):
                rejected.append({"student_roll_id": roll_id, "reason": "weak_signal"})
                continue
            matched_students.append((student, roll_id, rssi, proof))
            matched_student_ids.append(str(student["student_id"]).upper())

        devices_by_student = {}
        unique_student_ids = list(dict.fromkeys(matched_student_ids))
        if unique_student_ids:
            dev_placeholders = ", ".join("?" for _ in unique_student_ids)
            device_rows = backend["db_exec"](
                conn,
                f"""
                SELECT student_id, ble_secret_enc FROM attendance_v2_student_devices
                WHERE college_id = ? AND UPPER(student_id) IN ({dev_placeholders})
                """,
                (college_id, *unique_student_ids),
            ).fetchall()
            devices_by_student = {
                str(row["student_id"]).upper(): row["ble_secret_enc"]
                for row in device_rows
            }

        for student, roll_id, rssi, proof in matched_students:
            ble_secret_enc = devices_by_student.get(str(student["student_id"]).upper(), "")
            if not ble_secret_enc:
                rejected.append({"student_roll_id": roll_id, "reason": "device_not_enrolled"})
                continue
            try:
                student_secret = backend["_embedding_cipher"]().decrypt(
                    ble_secret_enc.encode("ascii")
                )
            except (ValueError, InvalidToken) as error:
                raise HTTPException(status_code=503, detail="A student BLE key could not be loaded.") from error
            signed_message = nonce + roll_id.to_bytes(4, "big")
            expected_proof = _hmac_digest(student_secret, signed_message)[:8]
            if not hmac.compare_digest(expected_proof, proof):
                rejected.append({"student_roll_id": roll_id, "reason": "invalid_proof"})
                continue
            accepted.append((student, rssi, None))

        existing_records = {}
        if accepted:
            existing_rows = backend["db_exec"](
                conn,
                """
                SELECT student_id, method, measured_rssi FROM attendance_v2_records
                WHERE college_id = ? AND session_id = ?
                """,
                (college_id, session["id"]),
            ).fetchall()
            existing_records = {
                str(row["student_id"]).upper(): row
                for row in existing_rows
            }

        now = _now_text()
        for student, rssi, token_hash in accepted:
            current = existing_records.get(str(student["student_id"]).upper())
            if current and current["method"] == "MANUAL_OVERRIDE":
                continue
            if current and current["measured_rssi"] is not None and int(current["measured_rssi"]) >= rssi:
                continue
            if token_hash:
                _ensure_reverse_ble_runtime_tables(conn, backend)
                consumed = backend["db_exec"](
                    conn,
                    """
                    UPDATE attendance_v2_ios_ble_tokens SET consumed_at = ?
                    WHERE college_id = ? AND token_hash = ? AND consumed_at IS NULL AND expires_at > ?
                    """,
                    (now, college_id, token_hash, now),
                )
                if consumed.rowcount != 1:
                    continue
            backend["db_exec"](
                conn,
                """
                INSERT INTO attendance_v2_records
                    (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, marked_at)
                VALUES (?, ?, ?, ?, ?, 'PRESENT', 'BLE_REVERSE', ?, ?)
                ON CONFLICT (session_id, student_id) DO UPDATE SET
                    status = 'PRESENT', method = 'BLE_REVERSE',
                    measured_rssi = excluded.measured_rssi, marked_at = excluded.marked_at
                """,
                (
                    college_id, _new_id("REC"), session["id"], student["student_id"],
                    student["roll_no"], rssi, now,
                ),
            )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_ble_batches
                (college_id, batch_id, session_id, beacon_id, imported_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (college_id, body.batch_id, session["id"], body.beacon_id, now),
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, college_id, "v2_sessions", "v2_student_sessions")
        return {"success": True, "accepted": len(accepted), "rejected": rejected}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@reverse_ble_router.get("/esp32-active-session")
def get_esp32_active_session(
    request: Request,
    beacon_id: str = Query(min_length=4, max_length=100),
):
    timestamp = request.headers.get("x-vidyut-timestamp", "")
    signature = request.headers.get("x-vidyut-signature", "")
    if not timestamp.isascii() or not timestamp.isdigit() or not 10 <= len(timestamp) <= 12:
        raise HTTPException(status_code=401, detail="The ESP32 request timestamp is invalid.")
    if abs(int(timestamp) - int(_now().timestamp())) > 60:
        raise HTTPException(status_code=401, detail="The ESP32 request timestamp has expired.")

    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    hot_cache = backend.get("_HOT_READ_CACHE")
    beacon_cache_key = ("esp32_beacon", college_id, beacon_id)
    cached_beacon = hot_cache.get(beacon_cache_key) if hot_cache else None
    if cached_beacon is not None:
        secret = cached_beacon["secret"]
        expected_signature = _esp32_session_poll_signature(secret, beacon_id, timestamp)
        if not re.fullmatch(r"[0-9a-fA-F]{64}", signature) or not hmac.compare_digest(
            expected_signature, signature.lower()
        ):
            raise HTTPException(status_code=401, detail="The ESP32 request signature is invalid.")
        session_cache_key = ("esp32_session", college_id, beacon_id)
        cached_session = hot_cache.get(session_cache_key)
        if cached_session is not None:
            if not cached_session.get("active"):
                return {"active": False}
            _require_feature(
                request,
                "class_attendance" if cached_session["scope"] == "CLASS" else "hostel_attendance",
            )
            if cached_session["expires_at"] <= int(_now().timestamp()):
                return {"active": False}
            return {
                "active": True,
                "session_id": cached_session["session_id"],
                "session_nonce": cached_session["session_nonce"],
                "expires_at": cached_session["expires_at"],
                "min_rssi": cached_session["min_rssi"],
            }

    conn = backend["get_conn"]()
    try:
        beacon = _beacon(conn, backend, beacon_id)
        if not beacon["is_active"] or not beacon["signing_secret_enc"]:
            raise HTTPException(status_code=403, detail="The ESP32 beacon is inactive or not provisioned.")
        try:
            secret = bytes.fromhex(
                backend["_beacon_signing_cipher"]().decrypt(
                    beacon["signing_secret_enc"].encode("ascii")
                ).decode("ascii")
            )
        except (ValueError, TypeError, UnicodeDecodeError, InvalidToken) as error:
            raise HTTPException(status_code=503, detail="The ESP32 signing key could not be loaded.") from error
        if len(secret) != 32:
            raise HTTPException(status_code=503, detail="The ESP32 signing key has an invalid length.")
        if hot_cache is not None:
            hot_cache.set(beacon_cache_key, {"secret": secret, "min_rssi": int(beacon["min_rssi"])}, 5.0)
        expected_signature = _esp32_session_poll_signature(secret, beacon_id, timestamp)
        if not re.fullmatch(r"[0-9a-fA-F]{64}", signature) or not hmac.compare_digest(
            expected_signature, signature.lower()
        ):
            raise HTTPException(status_code=401, detail="The ESP32 request signature is invalid.")

        rows = backend["db_exec"](
            conn,
            """
            SELECT * FROM attendance_v2_sessions
            WHERE college_id = ? AND status = 'OPEN'
            ORDER BY created_at DESC
            """,
            (college_id,),
        ).fetchall()
        matching_sessions = []
        for row in rows:
            session = dict(row)
            if _session_expired(session):
                continue
            try:
                assigned_beacons = json.loads(session.get("beacon_ids_json") or "[]")
            except json.JSONDecodeError as error:
                raise HTTPException(status_code=503, detail="An attendance session has invalid beacon assignments.") from error
            if not isinstance(assigned_beacons, list):
                raise HTTPException(status_code=503, detail="An attendance session has invalid beacon assignments.")
            if not assigned_beacons:
                assigned_beacons = [session["beacon_id"]]
            if beacon_id in assigned_beacons:
                matching_sessions.append(session)

        if len(matching_sessions) > 1:
            raise HTTPException(
                status_code=409,
                detail="More than one open attendance session is assigned to this beacon.",
            )
        if not matching_sessions:
            if hot_cache is not None:
                hot_cache.set(("esp32_session", college_id, beacon_id), {"active": False}, 5.0)
            return {"active": False}

        session = matching_sessions[0]
        _require_feature(
            request,
            "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance",
        )
        try:
            nonce = bytes.fromhex(session["ble_nonce"])
            nonce_expires_at = _parse_time(session.get("ble_nonce_expires_at"))
        except (TypeError, ValueError) as error:
            raise HTTPException(status_code=503, detail="The active session BLE nonce is invalid.") from error
        if len(nonce) != 4 or not nonce_expires_at or nonce_expires_at <= _now():
            if hot_cache is not None:
                hot_cache.set(("esp32_session", college_id, beacon_id), {"active": False}, 5.0)
            return {"active": False}
        result = {
            "active": True,
            "session_id": session["id"],
            "session_nonce": nonce.hex(),
            "expires_at": int(nonce_expires_at.timestamp()),
            "min_rssi": int(beacon["min_rssi"]),
        }
        if hot_cache is not None:
            hot_cache.set(
                ("esp32_session", college_id, beacon_id),
                {**result, "scope": session["scope"]},
                5.0,
            )
        return result
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@reverse_ble_router.post("/esp32-batch")
def ingest_reverse_ble_batch(body: ReverseBleBatchInput, request: Request):
    return _process_reverse_ble_batch(body, request)


def _resolve_classroom_beacon(conn, backend, room_code):
    row = backend["db_exec"](
        conn,
        """
        SELECT * FROM attendance_v2_beacons
        WHERE college_id = ? AND scope = 'CLASS'
          AND (UPPER(beacon_code) = UPPER(?) OR LOWER(name) = LOWER(?))
        ORDER BY CASE WHEN UPPER(beacon_code) = UPPER(?) THEN 0 ELSE 1 END
        LIMIT 2
        """,
        (
            backend["ACTIVE_COLLEGE_ID"].get(),
            room_code, room_code, room_code,
        ),
    ).fetchall()
    if not row:
        raise HTTPException(status_code=404, detail="The classroom beacon was not found.")
    if len(row) > 1 and str(row[0]["beacon_code"]).upper() != str(room_code).upper():
        raise HTTPException(status_code=409, detail="The room code matches more than one classroom beacon.")
    return dict(row[0])


def _session_for_offline_batch(conn, backend, room_code, started_at):
    beacon = _resolve_classroom_beacon(conn, backend, room_code)
    requested_start = _parse_time(started_at)
    if not requested_start:
        raise HTTPException(status_code=422, detail="started_at must be a valid ISO-8601 timestamp.")
    rows = backend["db_exec"](
        conn,
        """
        SELECT * FROM attendance_v2_sessions
        WHERE college_id = ? AND scope = 'CLASS' AND beacon_id = ?
        """,
        (backend["ACTIVE_COLLEGE_ID"].get(), beacon["id"]),
    ).fetchall()
    matches = [
        dict(row) for row in rows
        if _parse_time(row["created_at"]) == requested_start
    ]
    if not matches:
        raise HTTPException(status_code=404, detail="No server-created class session matches this room and start time.")
    if len(matches) != 1:
        raise HTTPException(status_code=409, detail="The room and start time match multiple attendance sessions.")
    return matches[0], beacon


def _valid_reverse_beacon_device_signature(conn, backend, student, session, detection):
    """Verify optional Base64URL ECDSA-SHA256 over session|nonce|student|roll|RSSI|capture-time."""
    if not detection.device_sig:
        return True
    row = backend["db_exec"](
        conn,
        """
        SELECT webauthn_credential_id, public_key_cbor
        FROM attendance_v2_student_devices
        WHERE college_id = ? AND UPPER(student_id) = ?
        """,
        (
            backend["ACTIVE_COLLEGE_ID"].get(),
            str(student.get("student_id") or "").upper(),
        ),
    ).fetchone()
    if not row:
        return False
    message = "|".join((
        str(session["id"]),
        str(session["session_nonce"]),
        str(student["student_id"]),
        str(student["roll_no"]),
        str(detection.rssi),
        detection.captured_at.strip(),
    ))
    try:
        public_key = _load_p256_public_key_spki(row["public_key_cbor"])
        _verify_p256_signature(public_key, message, detection.device_sig)
    except (InvalidSignature, ValueError, TypeError, KeyError):
        return False
    except HTTPException:
        return False
    return True


def _valid_reverse_beacon_ble_proof(conn, backend, college_id, student, session, detection):
    if not detection.ble_proof or not detection.ble_nonce or detection.ble_roll_id is None:
        return False
    try:
        roll_id = int(detection.ble_roll_id)
        nonce = bytes.fromhex(detection.ble_nonce)
        proof = bytes.fromhex(detection.ble_proof)
        expected_nonce = bytes.fromhex(str(session.get("ble_nonce") or ""))
    except (TypeError, ValueError):
        return False
    if len(nonce) != 4 or len(proof) != 8 or nonce != expected_nonce:
        return False
    student_id_upper = str(student.get("student_id") or "").strip().upper()
    row = backend["db_exec"](
        conn,
        """
        SELECT ble_secret_enc FROM attendance_v2_student_devices
        WHERE college_id = ? AND UPPER(student_id) = ?
        """,
        (college_id, student_id_upper),
    ).fetchone()
    if not row:
        return False
    if not row["ble_secret_enc"]:
        _ensure_reverse_ble_runtime_tables(conn, backend)
        token_hash = hashlib.sha256(proof).hexdigest()
        now_text = _now_text()
        consumed = backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_ios_ble_tokens
            SET consumed_at = ?
            WHERE college_id = ? AND token_hash = ? AND session_id = ?
              AND UPPER(student_id) = ? AND consumed_at IS NULL AND expires_at > ?
            """,
            (now_text, college_id, token_hash, session["id"], student_id_upper, now_text),
        )
        return consumed.rowcount == 1
    try:
        student_secret = backend["_embedding_cipher"]().decrypt(
            row["ble_secret_enc"].encode("ascii")
        )
    except (ValueError, TypeError, UnicodeEncodeError, InvalidToken):
        return False
    expected_proof = _hmac_digest(student_secret, nonce + roll_id.to_bytes(4, "big"))[:8]
    return hmac.compare_digest(expected_proof, proof)


def _record_relay_suspect_pair(
    conn,
    backend,
    college_id: str,
    session: dict,
    student_a: str,
    student_b: str,
    rssi: int,
    delta_seconds: float,
) -> None:
    reason = (
        f"RELAY_SUSPECT_PAIR: {student_a} and {student_b} recorded identical "
        f"RSSI {rssi} within {delta_seconds:.1f}s"
    )
    logger.warning(
        "RELAY_SUSPECT_PAIR session=%s students=%s,%s rssi=%s delta_s=%.2f",
        session.get("id"),
        student_a,
        student_b,
        rssi,
        delta_seconds,
    )
    _ensure_reverse_ble_runtime_tables(conn, backend)
    _run_v2_runtime_savepoint(
        conn,
        backend,
        "record_audit.relay_suspect_pair",
        lambda: backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_record_audit
                (college_id, tenant_id, id, session_id, student_id, previous_status,
                 new_status, reason, actor_id, created_at)
            VALUES (?, ?, ?, ?, ?, NULL, 'PRESENT', ?, 'SYSTEM_RELAY_GUARD', ?)
            """,
            (
                college_id,
                str(session.get("tenant_id") or college_id),
                _new_id("AUD"),
                session["id"],
                student_a,
                reason,
                _now_text(),
            ),
        ),
    )


def _upsert_esp_reverse_detections(
    conn,
    backend,
    college_id: str,
    session: dict,
    detections: list[EspReverseBeaconDetection],
    *,
    require_device_sig: bool = False,
) -> dict:
    session_start = _parse_time(session.get("created_at"))
    session_end_candidates = [
        parsed for parsed in (
            _parse_time(session.get("expires_at")),
            _parse_time(session.get("closed_at")),
        ) if parsed
    ]
    session_end = min(session_end_candidates) if session_end_candidates else None
    now = _now()
    roster = _session_roster(conn, backend, session)
    by_student = {
        str(item.get("student_id") or "").strip().upper(): item
        for item in roster if item.get("student_id")
    }
    by_roll = {
        str(item.get("roll_no") or "").strip().upper(): item
        for item in roster if item.get("roll_no")
    }
    by_ble_roll_id = {}
    for item in roster:
        roll_raw = item.get("roll_no") or item.get("roll_number") or item.get("student_id")
        try:
            ble_roll_id = _compute_ble_roll_id(
                roll_raw,
                explicit_ble_roll_id=item.get("ble_roll_id"),
            )
        except HTTPException:
            continue
        by_ble_roll_id[ble_roll_id] = item
    synced_count = 0
    skipped_count = 0
    already_present_count = 0
    seen_student_ids = set()
    accepted_telemetry = []
    flagged_relay_pairs = set()
    existing_telemetry_rows = backend["db_exec"](
        conn,
        """
        SELECT student_id, measured_rssi, marked_at
        FROM attendance_v2_records
        WHERE college_id = ? AND session_id = ?
          AND UPPER(COALESCE(status, '')) = 'PRESENT'
          AND method = 'ESP_REVERSE_BEACON'
          AND measured_rssi IS NOT NULL
        """,
        (college_id, session["id"]),
    ).fetchall()
    for row in existing_telemetry_rows:
        parsed_ts = _parse_time(row["marked_at"])
        if parsed_ts and row["student_id"]:
            accepted_telemetry.append(
                (str(row["student_id"]).strip().upper(), int(row["measured_rssi"]), parsed_ts)
            )

    def _flag_relay_if_matching(sid: str, rssi_val: int, ts_val) -> None:
        for prev_sid, prev_rssi, prev_ts in accepted_telemetry:
            if prev_sid == sid or prev_rssi != rssi_val:
                continue
            delta_s = abs((ts_val - prev_ts).total_seconds())
            if delta_s <= 8.0:
                pair_key = tuple(sorted((sid, prev_sid)))
                if pair_key not in flagged_relay_pairs:
                    flagged_relay_pairs.add(pair_key)
                    _record_relay_suspect_pair(
                        conn, backend, college_id, session, sid, prev_sid, rssi_val, delta_s
                    )
        accepted_telemetry.append((sid, rssi_val, ts_val))

    for detection in detections:
        student = None
        student_id = str(detection.student_id or "").strip().upper()
        roll_no = str(detection.roll_no or "").strip().upper()
        student_by_id = by_student.get(student_id) if student_id else None
        student_by_roll = by_roll.get(roll_no) if roll_no else None
        student_by_ble_roll = by_ble_roll_id.get(detection.ble_roll_id) if detection.ble_roll_id else None
        if student_id and roll_no:
            if (
                not student_by_id
                or not student_by_roll
                or str(student_by_id.get("student_id") or "").upper()
                != str(student_by_roll.get("student_id") or "").upper()
            ):
                student = None
            else:
                student = student_by_id
        else:
            student = student_by_id or student_by_roll or student_by_ble_roll
        captured_at = _parse_time(detection.captured_at)
        has_required_device_sig = bool(str(detection.device_sig or "").strip()) or not require_device_sig
        if (
            detection.rssi < -80
            or not student
            or not student.get("student_id")
            or not captured_at
            or not session_start
            or captured_at < session_start
            or captured_at > now + timedelta(seconds=30)
            or (session_end and captured_at > session_end)
            or not has_required_device_sig
            or not _valid_reverse_beacon_device_signature(conn, backend, student, session, detection)
            or not _valid_reverse_beacon_ble_proof(
                conn, backend, college_id, student, session, detection
            )
        ):
            skipped_count += 1
            continue
        normalized_student_id = str(student["student_id"]).strip().upper()
        if normalized_student_id in seen_student_ids:
            already_present_count += 1
            continue
        seen_student_ids.add(normalized_student_id)
        existing = backend["db_exec"](
            conn,
            """
            SELECT status, method FROM attendance_v2_records
            WHERE college_id = ? AND session_id = ? AND UPPER(student_id) = ?
            """,
            (college_id, session["id"], normalized_student_id),
        ).fetchone()
        if existing and str(existing["status"]).upper() == "PRESENT":
            already_present_count += 1
            continue
        if existing and existing["method"] == "MANUAL_OVERRIDE":
            skipped_count += 1
            continue
        if existing:
            backend["db_exec"](
                conn,
                """
                UPDATE attendance_v2_records
                SET status = 'PRESENT', method = 'ESP_REVERSE_BEACON',
                    measured_rssi = ?, marked_at = ?
                WHERE college_id = ? AND session_id = ? AND UPPER(student_id) = ?
                """,
                (
                    detection.rssi, detection.captured_at.strip(),
                    college_id, session["id"], normalized_student_id,
                ),
            )
            _flag_relay_if_matching(normalized_student_id, detection.rssi, captured_at)
            synced_count += 1
            continue
        inserted = backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_records
                (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, marked_at)
            VALUES (?, ?, ?, ?, ?, 'PRESENT', 'ESP_REVERSE_BEACON', ?, ?)
            ON CONFLICT (session_id, student_id) DO NOTHING
            """,
            (
                college_id, _new_id("REC"), session["id"], student["student_id"],
                student["roll_no"], detection.rssi, detection.captured_at.strip(),
            ),
        )
        if inserted.rowcount == 1:
            _flag_relay_if_matching(normalized_student_id, detection.rssi, captured_at)
            synced_count += 1
        else:
            already_present_count += 1
    return {
        "synced_count": synced_count,
        "skipped_count": skipped_count,
        "already_present_count": already_present_count,
    }


@router.post("/faculty/sync-esp-batch")
def sync_esp_reverse_beacon_batch(body: SyncEspBatchInput, request: Request):
    actor = _require_roles(request, "Faculty", "Dean")
    if not body.detections or len(body.detections) > 200:
        raise HTTPException(status_code=400, detail="A batch must contain 1 to 200 attendance detections.")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        if body.session_id:
            session = _get_session(conn, backend, body.session_id)
            beacon = _beacon(conn, backend, session["beacon_id"], "CLASS")
            room_code_matches = (
                str(beacon["name"]).casefold() == body.room_code.strip().casefold()
                or str(beacon["beacon_code"]).casefold() == body.room_code.strip().casefold()
            )
            if not room_code_matches:
                raise HTTPException(status_code=403, detail="The room code does not match this attendance session.")
        else:
            if not body.started_at:
                raise HTTPException(status_code=422, detail="Provide session_id or started_at for an offline batch.")
            session, beacon = _session_for_offline_batch(
                conn, backend, body.room_code, body.started_at
            )
        if session["scope"] != "CLASS":
            raise HTTPException(status_code=400, detail="ESP reverse-beacon batches are only supported for class sessions.")
        _require_feature(request, "class_attendance")
        if str(actor["role"]).upper() != "DEAN" and session["created_by"] != actor["user_id"]:
            raise HTTPException(status_code=403, detail="Only the session owner or Dean can sync this batch.")
        if str(session.get("session_nonce") or "") != body.session_nonce:
            raise HTTPException(status_code=403, detail="The session nonce does not match this attendance session.")
        room_secret = _ensure_room_secret(conn, backend, beacon)
        expected_signature = _reverse_beacon_batch_signature(
            room_secret, body.room_code.strip(), body.session_nonce, body.detections
        )
        if not hmac.compare_digest(expected_signature, body.esp_batch_sig.lower()):
            raise HTTPException(status_code=403, detail="The ESP32 batch signature is invalid.")

        counts = _upsert_esp_reverse_detections(
            conn, backend, college_id, session, body.detections, require_device_sig=False
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, college_id, "v2_sessions", "v2_student_sessions")
        return {
            **counts,
            "session_id": session["id"],
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@reverse_ble_router.post("/sessions/{session_id}/complete")
def complete_reverse_beacon_session(
    session_id: str,
    body: CompleteSessionInput,
    request: Request,
    background_tasks: BackgroundTasks,
):
    actor = _require_roles(request, "Faculty", "Dean")
    _require_feature(request, "class_attendance")
    if body.session_id and body.session_id != session_id:
        raise HTTPException(status_code=422, detail="The payload session_id does not match the URL.")
    if len(body.detections) > 200:
        raise HTTPException(status_code=400, detail="A batch must contain at most 200 attendance detections.")

    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        session = _get_session(conn, backend, session_id)
        if session["scope"] != "CLASS":
            raise HTTPException(status_code=400, detail="Only class attendance sessions can be completed via this route.")
        if (
            str(actor["role"]).upper() != "DEAN"
            and str(session["created_by"]).upper() != str(actor["user_id"]).upper()
        ):
            raise HTTPException(status_code=403, detail="Only the session owner or Dean can complete this session.")

        beacon = _beacon(conn, backend, session["beacon_id"], "CLASS")
        if body.room_code:
            room_code_matches = (
                str(beacon["name"]).casefold() == body.room_code.strip().casefold()
                or str(beacon["beacon_code"]).casefold() == body.room_code.strip().casefold()
            )
            if not room_code_matches:
                raise HTTPException(status_code=403, detail="The room code does not match this attendance session.")

        if body.session_nonce and str(session.get("session_nonce") or "") != body.session_nonce:
            raise HTTPException(status_code=403, detail="The session nonce does not match this attendance session.")

        if body.detections and (not body.esp_batch_sig or not body.session_nonce):
            raise HTTPException(
                status_code=403,
                detail="Signed session_nonce and esp_batch_sig are required when submitting attendance detections.",
            )

        if body.esp_batch_sig:
            if not body.session_nonce:
                raise HTTPException(status_code=403, detail="The session nonce is required to verify the batch signature.")
            effective_room_code = (body.room_code or str(beacon["name"])).strip()
            room_secret = _ensure_room_secret(conn, backend, beacon)
            expected_signature = _reverse_beacon_batch_signature(
                room_secret, effective_room_code, body.session_nonce, body.detections
            )
            if not hmac.compare_digest(expected_signature, body.esp_batch_sig.lower()):
                raise HTTPException(status_code=403, detail="The ESP32 batch signature is invalid.")

        was_completed = str(session.get("status") or "").upper() == "COMPLETED"
        counts = {"synced_count": 0, "skipped_count": 0, "already_present_count": 0}
        if body.detections:
            counts = _upsert_esp_reverse_detections(
                conn,
                backend,
                college_id,
                session,
                body.detections,
                require_device_sig=not bool(body.esp_batch_sig),
            )

        _close_session(conn, backend, session, final_status="COMPLETED")
        report = _report_data(conn, backend, session)
        summary_rows = backend["db_exec"](
            conn,
            """
            SELECT status, COUNT(*) AS count
            FROM attendance_v2_records
            WHERE college_id = ? AND session_id = ?
            GROUP BY status
            """,
            (college_id, session_id),
        ).fetchall()
        counts_by_status = {str(row["status"]).upper(): int(row["count"]) for row in summary_rows}
        present_count = counts_by_status.get("PRESENT", 0)
        absent_count = counts_by_status.get("ABSENT", 0)
        conn.commit()
        _invalidate_esp32_cache(backend, college_id)
        _invalidate_v2_read_cache(backend, college_id, "v2_sessions", "v2_student_sessions")
        email_queued = bool(
            not was_completed and report and report.get("report_email_verified") and report.get("report_email")
        )
        if email_queued:
            background_tasks.add_task(_email_report_safely, report)
        return {
            "success": True,
            "idempotent": was_completed,
            "session_id": session_id,
            "status": "COMPLETED",
            "present_count": present_count,
            "absent_count": absent_count,
            **counts,
            "beacons_mask": body.beacons_mask,
            "report_available": bool(report),
            "report_queued": email_queued,
            "report_email_verified": bool(report and report.get("report_email_verified")),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/sessions")
def list_open_sessions(request: Request, scope: Optional[str] = None):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    normalized_scope = _validate_scope(scope) if scope else None
    if normalized_scope:
        _require_feature(request, "class_attendance" if normalized_scope == "CLASS" else "hostel_attendance")
    is_dean = str(actor["role"]).upper() == "DEAN"
    cache = backend.get("_HOT_READ_CACHE")
    cache_key = (
        "v2_sessions",
        college_id,
        _v2_cache_conn_tag(backend),
        normalized_scope or "ALL",
        "DEAN" if is_dean else str(actor["user_id"]).upper(),
    )
    if cache is not None:
        cached = cache.get(cache_key)
        if cached is not None and all(
            not _session_expired(item)
            and (_parse_time(item.get("nonce_expires_at")) or _now()) > _now()
            for item in cached
        ):
            return cached
    conn = backend["get_conn"]()
    try:
        query = "SELECT * FROM attendance_v2_sessions WHERE college_id = ? AND status = 'OPEN'"
        params = [college_id]
        if normalized_scope:
            query += " AND scope = ?"
            params.append(normalized_scope)
        if not is_dean:
            query += " AND UPPER(created_by) = ?"
            params.append(str(actor["user_id"]).upper())
        rows = backend["db_exec"](conn, query + " ORDER BY created_at DESC", tuple(params)).fetchall()
        active_sessions = []
        nonce_updated = False
        for row in rows:
            session = dict(row)
            if session["status"] != "OPEN" or _session_expired(session):
                continue
            _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
            previous_nonce = session.get("current_nonce")
            session = _ensure_session_nonce(conn, backend, session)
            if session.get("current_nonce") != previous_nonce:
                nonce_updated = True
            active_sessions.append(session)
        if not active_sessions:
            return []

        session_ids = [item["id"] for item in active_sessions]
        rec_placeholders = ", ".join("?" for _ in session_ids)
        record_rows = backend["db_exec"](
            conn,
            f"SELECT * FROM attendance_v2_records WHERE college_id = ? AND session_id IN ({rec_placeholders})",
            (college_id, *session_ids),
        ).fetchall()
        records_by_session = {}
        for rec in record_rows:
            rec_dict = dict(rec)
            sid = rec_dict["session_id"]
            records_by_session.setdefault(sid, {})[str(rec_dict["student_id"]).upper()] = rec_dict

        structured_class_ids = [
            item["id"] for item in active_sessions
            if item["scope"] == "CLASS" and item.get("department") and item.get("year") and item.get("division")
        ]
        roster_by_session = {}
        if structured_class_ids:
            roster_placeholders = ", ".join("?" for _ in structured_class_ids)
            roster_rows = backend["db_exec"](
                conn,
                f"""
                SELECT session_id, student_id, roll_no, student_name
                FROM attendance_v2_session_roster
                WHERE college_id = ? AND session_id IN ({roster_placeholders})
                ORDER BY UPPER(roll_no), roll_no
                """,
                (college_id, *structured_class_ids),
            ).fetchall()
            for r_row in roster_rows:
                roster_by_session.setdefault(r_row["session_id"], []).append(dict(r_row))

        course_ids = list({item["course_id"] for item in active_sessions if item["scope"] == "CLASS" and item.get("course_id")})
        courses_by_id = {}
        if course_ids:
            c_placeholders = ", ".join("?" for _ in course_ids)
            c_rows = backend["db_exec"](
                conn,
                f"SELECT id, code, title FROM attendance_v2_courses WHERE college_id = ? AND id IN ({c_placeholders})",
                (college_id, *course_ids),
            ).fetchall()
            courses_by_id = {c_row["id"]: dict(c_row) for c_row in c_rows}

        faculty_ids = list({str(item["created_by"]).upper() for item in active_sessions if item["scope"] == "CLASS" and item.get("created_by")})
        faculty_by_id = {}
        if faculty_ids:
            f_placeholders = ", ".join("?" for _ in faculty_ids)
            f_rows = backend["db_exec"](
                conn,
                f"SELECT user_id, full_name FROM users WHERE college_id = ? AND UPPER(user_id) IN ({f_placeholders})",
                (college_id, *faculty_ids),
            ).fetchall()
            faculty_by_id = {str(f_row["user_id"]).upper(): f_row["full_name"] for f_row in f_rows}

        result = []
        for session in active_sessions:
            sid = session["id"]
            if sid in roster_by_session or (
                session["scope"] == "CLASS" and session.get("department") and session.get("year") and session.get("division")
            ):
                base_rows = roster_by_session.get(sid, [])
                by_student = records_by_session.get(sid, {})
                roster = []
                for r_row in base_rows:
                    student_id = r_row["student_id"]
                    record = by_student.get(str(student_id).upper()) if student_id else None
                    roster.append({
                        "student_id": student_id,
                        "roll_no": r_row["roll_no"],
                        "student_name": r_row["student_name"],
                        "status": record["status"] if record else "ABSENT",
                        "method": record.get("method") if record else None,
                        "marked_at": record.get("marked_at") if record else None,
                        "override_reason": record.get("override_reason") if record else None,
                    })
            else:
                roster = _session_roster(conn, backend, session)
            session["students"] = roster
            session["present_count"] = sum(item["status"] == "PRESENT" for item in roster)
            session["absent_count"] = sum(item["status"] == "ABSENT" for item in roster)
            if session["scope"] == "CLASS":
                course = courses_by_id.get(session.get("course_id")) if session.get("course_id") else None
                session["class_group"] = " · ".join(
                    item for item in (
                        session.get("department"), session.get("year"), session.get("division")
                    ) if item
                )
                session["course_code"] = course["code"] if course else session["class_group"]
                session["course_title"] = course["title"] if course else "Class attendance"
                creator_key = str(session["created_by"]).upper()
                session["faculty_name"] = faculty_by_id.get(creator_key) or session["created_by"]
            result.append(session)
        if nonce_updated:
            conn.commit()
        if cache is not None:
            cache.set(cache_key, result, 20.0)
        return result
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/sessions/{session_id}")
def get_session(session_id: str, request: Request):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        session = _get_session(conn, backend, session_id)
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        if session["created_by"] != actor["user_id"] and str(actor["role"]).upper() != "DEAN":
            raise HTTPException(status_code=403, detail="Only the session owner can view it.")
        students = _session_roster(conn, backend, session)
        conn.commit()
        return {
            **session,
            "students": students,
            "present_count": sum(item["status"] == "PRESENT" for item in students),
            "absent_count": sum(item["status"] == "ABSENT" for item in students),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/faculty/active-sessions")
def faculty_active_sessions(request: Request):
    actor = _require_roles(request, "Faculty", "Dean")
    _require_feature(request, "class_attendance")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        query = """
            SELECT * FROM attendance_v2_sessions
            WHERE college_id = ? AND scope = 'CLASS' AND status = 'OPEN'
        """
        params = [college_id]
        if str(actor["role"]).upper() != "DEAN":
            query += " AND UPPER(created_by) = ?"
            params.append(str(actor["user_id"]).upper())
        rows = backend["db_exec"](conn, query + " ORDER BY created_at DESC", tuple(params)).fetchall()
        candidate_sessions = []
        for row in rows:
            session = dict(row)
            if not _session_expired(session):
                candidate_sessions.append(session)
        if not candidate_sessions:
            return []

        beacon_ids = list(dict.fromkeys(
            item["beacon_id"] for item in candidate_sessions if item.get("beacon_id")
        ))
        beacons_map = {}
        if beacon_ids:
            b_placeholders = ", ".join("?" for _ in beacon_ids)
            b_rows = backend["db_exec"](
                conn,
                f"SELECT * FROM attendance_v2_beacons WHERE college_id = ? AND id IN ({b_placeholders})",
                (college_id, *beacon_ids),
            ).fetchall()
            beacons_map = {b_row["id"]: dict(b_row) for b_row in b_rows}

        course_ids = list(dict.fromkeys(
            item["course_id"] for item in candidate_sessions if item.get("course_id")
        ))
        courses_map = {}
        if course_ids:
            c_placeholders = ", ".join("?" for _ in course_ids)
            c_rows = backend["db_exec"](
                conn,
                f"SELECT id, code, title FROM attendance_v2_courses WHERE college_id = ? AND id IN ({c_placeholders})",
                (college_id, *course_ids),
            ).fetchall()
            courses_map = {c_row["id"]: dict(c_row) for c_row in c_rows}

        session_ids = [item["id"] for item in candidate_sessions]
        s_placeholders = ", ".join("?" for _ in session_ids)
        count_rows = backend["db_exec"](
            conn,
            f"""
            SELECT session_id, COUNT(*) AS count
            FROM attendance_v2_records
            WHERE college_id = ? AND status = 'PRESENT' AND session_id IN ({s_placeholders})
            GROUP BY session_id
            """,
            (college_id, *session_ids),
        ).fetchall()
        present_counts = {c_row["session_id"]: int(c_row["count"] or 0) for c_row in count_rows}

        active_sessions = []
        for session in candidate_sessions:
            beacon = beacons_map.get(session.get("beacon_id"))
            if not beacon or beacon.get("scope") != "CLASS":
                logger.warning(
                    "Skipping active session %s with missing or mismatched CLASS beacon %s",
                    session.get("id"),
                    session.get("beacon_id"),
                )
                continue
            try:
                activation = _activation_payload(conn, backend, session, beacon)
            except HTTPException as exc:
                logger.warning(
                    "Skipping active session %s activation payload: %s",
                    session.get("id"),
                    exc.detail,
                )
                continue
            session.update(activation)
            course = courses_map.get(session.get("course_id"))
            session["course_code"] = course["code"] if course else ""
            session["course_title"] = course["title"] if course else "Class attendance"
            session["present_count"] = present_counts.get(session["id"], 0)
            session["status"] = "OPEN"
            active_sessions.append(session)
        conn.commit()
        return active_sessions
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/student/open-sessions")
def student_open_sessions(request: Request):
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    enabled_scopes = []
    if request.state.tenant.get("modules", {}).get("class_attendance"):
        enabled_scopes.append("CLASS")
    if request.state.tenant.get("modules", {}).get("hostel_attendance"):
        enabled_scopes.append("HOSTEL")
    if not enabled_scopes:
        return []
    if request.headers.get("origin", "").strip():
        _, rp_id = backend["expected_webauthn_origin"](request)
    else:
        rp_id = str(request.state.tenant.get("primary_domain") or "").strip().lower()
        if not rp_id:
            raise HTTPException(status_code=400, detail="A valid portal domain is required for attendance.")
    student_uid_upper = student["user_id"].upper()
    cache = backend.get("_HOT_READ_CACHE")
    cache_key = (
        "v2_student_sessions",
        college_id,
        _v2_cache_conn_tag(backend),
        student_uid_upper,
        rp_id,
        tuple(enabled_scopes),
    )
    if cache is not None:
        cached = cache.get(cache_key)
        if cached is not None and all(
            not _session_expired(item)
            and (_parse_time(item.get("nonce_expires_at")) or _now()) > _now()
            for item in cached
        ):
            return cached
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT DISTINCT s.* FROM attendance_v2_sessions s
            LEFT JOIN attendance_v2_course_enrollments e
                ON e.college_id = s.college_id AND e.course_id = s.course_id
                AND UPPER(e.student_id) = ?
            LEFT JOIN attendance_v2_session_roster sr
                ON sr.college_id = s.college_id AND sr.session_id = s.id
                AND UPPER(sr.student_id) = ?
            LEFT JOIN attendance_v2_hostel_wing_members m
                ON m.college_id = s.college_id
                AND (UPPER(s.wing_name) = 'ALL' OR LOWER(m.wing_name) = LOWER(s.wing_name))
                AND LOWER(m.hostel_block) = LOWER(s.hostel_block) AND UPPER(m.student_id) = ?
            WHERE s.college_id = ? AND s.status = 'OPEN'
                AND s.scope IN ({})
                AND ((s.scope = 'CLASS' AND (
                        (TRIM(COALESCE(s.department, '')) <> '' AND sr.student_id IS NOT NULL)
                        OR (TRIM(COALESCE(s.department, '')) = '' AND e.student_id IS NOT NULL)
                    ))
                    OR (s.scope = 'HOSTEL' AND m.student_id IS NOT NULL))
            ORDER BY s.created_at DESC
            """.format(", ".join("?" for _ in enabled_scopes)),
            (
                student["user_id"].upper(), student["user_id"].upper(),
                student["user_id"].upper(), college_id, *enabled_scopes,
            ),
        ).fetchall()
        active_sessions = []
        nonce_updated = False
        all_beacon_ids = []
        beacon_scopes = {}
        course_ids = []
        faculty_ids = []
        for row in rows:
            session = dict(row)
            if session["status"] != "OPEN" or _session_expired(session):
                continue
            _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
            previous_nonce = session.get("current_nonce")
            session = _ensure_session_nonce(conn, backend, session)
            if session.get("current_nonce") != previous_nonce:
                nonce_updated = True
            allowed_beacon_ids = json.loads(session.get("beacon_ids_json") or "[]") or [session["beacon_id"]]
            for bid in [session["beacon_id"], *allowed_beacon_ids]:
                if bid:
                    all_beacon_ids.append(bid)
                    beacon_scopes.setdefault(bid, session["scope"])
            if session["scope"] == "CLASS":
                if session.get("course_id"):
                    course_ids.append(session["course_id"])
                if session.get("created_by"):
                    faculty_ids.append(str(session["created_by"]).upper())
            active_sessions.append((session, allowed_beacon_ids))
        if not active_sessions:
            return []

        beacons_map = _beacons_by_id(conn, backend, all_beacon_ids, beacon_scopes)
        courses_map = {}
        unique_course_ids = list(dict.fromkeys(course_ids))
        if unique_course_ids:
            c_placeholders = ", ".join("?" for _ in unique_course_ids)
            c_rows = backend["db_exec"](
                conn,
                f"SELECT id, code, title FROM attendance_v2_courses WHERE college_id = ? AND id IN ({c_placeholders})",
                (college_id, *unique_course_ids),
            ).fetchall()
            courses_map = {c_row["id"]: dict(c_row) for c_row in c_rows}
        faculty_map = {}
        unique_faculty_ids = list(dict.fromkeys(faculty_ids))
        if unique_faculty_ids:
            f_placeholders = ", ".join("?" for _ in unique_faculty_ids)
            f_rows = backend["db_exec"](
                conn,
                f"SELECT user_id, full_name FROM users WHERE college_id = ? AND UPPER(user_id) IN ({f_placeholders})",
                (college_id, *unique_faculty_ids),
            ).fetchall()
            faculty_map = {str(f_row["user_id"]).upper(): f_row["full_name"] for f_row in f_rows}

        sessions = []
        session_ids = [session["id"] for session, _allowed in active_sessions]
        attendance_status_by_session = {}
        if session_ids:
            session_placeholders = ", ".join("?" for _ in session_ids)
            attendance_rows = backend["db_exec"](
                conn,
                f"""
                SELECT session_id, status FROM attendance_v2_records
                WHERE college_id = ? AND UPPER(student_id) = ?
                  AND session_id IN ({session_placeholders})
                """,
                (college_id, student_uid_upper, *session_ids),
            ).fetchall()
            attendance_status_by_session = {
                row["session_id"]: row["status"] for row in attendance_rows
            }
        for session, allowed_beacon_ids in active_sessions:
            beacon = beacons_map[session["beacon_id"]]
            previous_reverse_nonce = session.get("session_nonce")
            _ensure_reverse_session_nonce(conn, backend, session)
            if session.get("session_nonce") != previous_reverse_nonce:
                nonce_updated = True
            beacons = [beacons_map[beacon_id] for beacon_id in allowed_beacon_ids]
            course = courses_map.get(session.get("course_id")) if session["scope"] == "CLASS" else None
            faculty_name = (
                faculty_map.get(str(session["created_by"]).upper())
                if session["scope"] == "CLASS" and session.get("created_by")
                else None
            )
            class_group = " · ".join(
                item for item in (
                    session.get("department"), session.get("year"), session.get("division")
                ) if item
            )
            sessions.append({
                **session,
                "room_code": beacon["name"],
                "session_nonce": session["session_nonce"],
                "ble_nonce": session.get("ble_nonce", ""),
                "attendance_status": attendance_status_by_session.get(session["id"], "PENDING"),
                "rp_id": rp_id,
                "course_code": course["code"] if course else class_group,
                "course_title": course["title"] if course else "Class attendance",
                "faculty_name": faculty_name if faculty_name else session.get("created_by"),
                "class_group": class_group,
                "beacon": {
                    "name": beacon["name"],
                    "beacon_code": beacon["beacon_code"],
                    "uuid": beacon["uuid"], "major": beacon["major"],
                    "minor": beacon["minor"], "min_rssi": beacon["min_rssi"],
                },
                "beacons": [{
                    "id": item["id"],
                    "name": item["name"],
                    "beacon_code": item["beacon_code"],
                    "min_rssi": item["min_rssi"],
                } for item in beacons],
            })
        if nonce_updated:
            conn.commit()
        if cache is not None:
            cache.set(cache_key, sessions, 20.0)
        return sessions
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/sessions/{session_id}/override")
def override_attendance(session_id: str, body: OverrideInput, request: Request):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    status = str(body.status).upper()
    if status not in {"PRESENT", "ABSENT"}:
        raise HTTPException(status_code=400, detail="Status must be PRESENT or ABSENT.")
    reason = str(body.reason or "").strip() or "Faculty manual mark"
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        session = _get_session(conn, backend, session_id)
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        if session["status"] != "OPEN" or _session_expired(session):
            raise HTTPException(status_code=409, detail="Attendance session is closed.")
        if session["created_by"] != actor["user_id"] and str(actor["role"]).upper() != "DEAN":
            raise HTTPException(status_code=403, detail="Only the session owner can override attendance.")
        roster = _session_roster(conn, backend, session)
        target = next((item for item in roster if str(item["student_id"] or "").upper() == body.student_id.upper()), None)
        if not target:
            raise HTTPException(status_code=404, detail="Student is not on this session roster.")
        now = _now_text()
        previous = backend["db_exec"](
            conn,
            "SELECT status FROM attendance_v2_records WHERE college_id = ? AND session_id = ? AND UPPER(student_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), session_id, body.student_id.upper()),
        ).fetchone()
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_records
                (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, override_reason, marked_at)
            VALUES (?, ?, ?, ?, ?, ?, 'MANUAL_OVERRIDE', NULL, ?, ?)
            ON CONFLICT (session_id, student_id) DO UPDATE SET
                status = excluded.status, method = excluded.method,
                override_reason = excluded.override_reason, marked_at = excluded.marked_at
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _new_id("REC"), session_id,
                body.student_id, target["roll_no"], status, reason, now,
            ),
        )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_record_audit
                (college_id, tenant_id, id, session_id, student_id, previous_status,
                 new_status, reason, actor_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), _new_id("AUD"),
                session_id, body.student_id, previous["status"] if previous else None,
                status, reason, actor["user_id"], now,
            ),
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_sessions", "v2_student_sessions")
        return {"success": True, "status": status, "method": "MANUAL_OVERRIDE", "marked_at": now}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/sessions/{session_id}/audit")
def get_session_attendance_audit(session_id: str, request: Request):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        session_row = backend["db_exec"](
            conn,
            "SELECT scope, created_by FROM attendance_v2_sessions WHERE college_id = ? AND id = ?",
            (college_id, session_id),
        ).fetchone()
        if not session_row:
            raise HTTPException(status_code=404, detail="Attendance session not found.")
        _require_feature(request, "class_attendance" if session_row["scope"] == "CLASS" else "hostel_attendance")
        if session_row["created_by"] != actor["user_id"] and str(actor["role"]).upper() != "DEAN":
            raise HTTPException(status_code=403, detail="Only the session owner can review its audit log.")
        rows = backend["db_exec"](
            conn,
            """
            SELECT a.id, a.student_id, r.roll_no, a.previous_status, a.new_status,
                   a.reason, a.actor_id, a.created_at, u.full_name AS actor_name
            FROM attendance_v2_record_audit a
            LEFT JOIN attendance_v2_records r
              ON r.college_id = a.college_id AND r.session_id = a.session_id
              AND UPPER(r.student_id) = UPPER(a.student_id)
            LEFT JOIN users u ON u.college_id = a.college_id AND UPPER(u.user_id) = UPPER(a.actor_id)
            WHERE a.college_id = ? AND a.session_id = ?
            ORDER BY a.created_at DESC
            """,
            (college_id, session_id),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/sessions/{session_id}/close")
def close_session(session_id: str, request: Request, background_tasks: BackgroundTasks):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        session = _get_session(conn, backend, session_id)
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        if session["created_by"] != actor["user_id"] and str(actor["role"]).upper() != "DEAN":
            raise HTTPException(status_code=403, detail="Only the session owner can close it.")
        just_closed = session["status"] == "OPEN"
        if just_closed:
            _close_session(conn, backend, session)
        report = _report_data(conn, backend, session)
        present_count = backend["db_exec"](
            conn,
            """
            SELECT COUNT(*) AS count FROM attendance_v2_records
            WHERE college_id = ? AND session_id = ? AND status = 'PRESENT'
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), session_id),
        ).fetchone()["count"]
        conn.commit()
        if just_closed:
            _invalidate_esp32_cache(backend, backend["ACTIVE_COLLEGE_ID"].get())
        email_queued = bool(
            just_closed and report and report.get("report_email_verified") and report.get("report_email")
        )
        if email_queued:
            background_tasks.add_task(_email_report_safely, report)
        return {
            "success": True,
            "session_id": session_id,
            "status": "CLOSED",
            "present_count": present_count,
            "report_available": bool(report),
            "report_queued": email_queued,
            "report_email_verified": bool(report and report.get("report_email_verified")),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _send_report_email_verification(email: str, code: str):
    sender = _email_sender()
    if not _email_transport_configured():
        if _is_development_environment():
            return False
        raise HTTPException(status_code=503, detail="Report email verification is not configured. Contact your college administrator.")
    if not sender:
        raise HTTPException(status_code=503, detail="Email delivery requires SMTP_FROM or SMTP_USER.")
    message = EmailMessage()
    message["Subject"] = "Vidyut OS report email verification"
    message["From"] = _format_email_from(sender)
    message["To"] = email
    message.set_content(
        f"Your Vidyut OS report email verification code is {code}. "
        "It expires in 10 minutes. If you did not request this, ignore this message."
    )
    try:
        _send_email(message)
        return True
    except (OSError, smtplib.SMTPException, ValueError, RuntimeError) as error:
        logger.exception("Could not send attendance report email verification.")
        raise HTTPException(status_code=502, detail="Could not send the verification code. Check SMTP configuration and try again.") from error


@router.get("/report-email")
def get_report_email(request: Request):
    actor = _require_roles(request, "Faculty", "Warden")
    feature = "class_attendance" if str(actor["role"]).upper() == "FACULTY" else "hostel_attendance"
    _require_feature(request, feature)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT attendance_report_email, attendance_report_email_verified FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), str(actor["user_id"]).upper()),
        ).fetchone()
        return {
            "email": row["attendance_report_email"] if row else "",
            "verified": bool(row["attendance_report_email_verified"]) if row else False,
        }
    finally:
        conn.close()


@router.post("/report-email/verification")
def start_report_email_verification(body: ReportEmailStartInput, request: Request):
    actor = _require_roles(request, "Faculty", "Warden")
    feature = "class_attendance" if str(actor["role"]).upper() == "FACULTY" else "hostel_attendance"
    _require_feature(request, feature)
    email = body.email.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid email address.")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    user_id = str(actor["user_id"]).upper()
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT last_sent_at FROM attendance_v2_report_email_codes WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        ).fetchone()
        last_sent = _parse_time(existing["last_sent_at"]) if existing else None
        if last_sent and (_now() - last_sent).total_seconds() < 60:
            raise HTTPException(status_code=429, detail="Wait one minute before requesting another verification code.")
        code = f"{secrets.randbelow(1_000_000):06d}"
        code_hash = hmac.new(
            backend["AUTH_SECRET"].encode(),
            f"{college_id}:{user_id}:{email}:{code}".encode(),
            hashlib.sha256,
        ).hexdigest()
        email_sent = _send_report_email_verification(email, code)
        now = _now()
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_report_email_codes
                (college_id, tenant_id, user_id, email, code_hash, expires_at, attempts, last_sent_at)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?)
            ON CONFLICT (college_id, user_id) DO UPDATE SET
                email = excluded.email, code_hash = excluded.code_hash,
                expires_at = excluded.expires_at, attempts = 0, last_sent_at = excluded.last_sent_at
            """,
            (
                college_id, _tenant_id(request), user_id, email, code_hash,
                (now + timedelta(minutes=10)).isoformat(), now.isoformat(),
            ),
        )
        conn.commit()
        response = {"success": True, "email": email, "expires_in_seconds": 600}
        if not email_sent:
            response["development_notice"] = "No email provider is configured. Use this development-only verification code."
            response["verification_code"] = code
        return response
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/report-email/verify")
def verify_report_email(body: ReportEmailVerifyInput, request: Request):
    actor = _require_roles(request, "Faculty", "Warden")
    feature = "class_attendance" if str(actor["role"]).upper() == "FACULTY" else "hostel_attendance"
    _require_feature(request, feature)
    email = body.email.strip().lower()
    if not re.fullmatch(r"\d{6}", body.code):
        raise HTTPException(status_code=400, detail="Enter the six-digit verification code.")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    user_id = str(actor["user_id"]).upper()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_report_email_codes WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        ).fetchone()
        if not row or str(row["email"]).lower() != email:
            raise HTTPException(status_code=400, detail="Request a verification code for this email first.")
        expiry = _parse_time(row["expires_at"])
        if not expiry or expiry <= _now():
            backend["db_exec"](
                conn,
                "DELETE FROM attendance_v2_report_email_codes WHERE college_id = ? AND UPPER(user_id) = ?",
                (college_id, user_id),
            )
            conn.commit()
            raise HTTPException(status_code=400, detail="The verification code expired. Request a new one.")
        if int(row["attempts"]) >= 5:
            raise HTTPException(status_code=429, detail="Too many incorrect codes. Request a new verification code.")
        expected = hmac.new(
            backend["AUTH_SECRET"].encode(),
            f"{college_id}:{user_id}:{email}:{body.code}".encode(),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(str(row["code_hash"]), expected):
            backend["db_exec"](
                conn,
                "UPDATE attendance_v2_report_email_codes SET attempts = attempts + 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (college_id, user_id),
            )
            conn.commit()
            raise HTTPException(status_code=400, detail="The verification code is incorrect.")
        backend["db_exec"](
            conn,
            """
            UPDATE users SET attendance_report_email = ?, attendance_report_email_verified = 1
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (email, college_id, user_id),
        )
        backend["db_exec"](
            conn,
            "DELETE FROM attendance_v2_report_email_codes WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        )
        conn.commit()
        backend["invalidate_user_cache"](user_id)
        return {"success": True, "email": email, "verified": True}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


def _report_day_bounds(request: Request, day: str):
    try:
        local_day = Date.fromisoformat(day)
    except ValueError as error:
        raise HTTPException(status_code=400, detail="Date must use YYYY-MM-DD.") from error
    timezone_name = (request.state.tenant or {}).get("timezone") or "UTC"
    local_zone = ZoneInfo(timezone_name)
    start = datetime.combine(local_day, DateTimeTime.min, tzinfo=local_zone).astimezone(timezone.utc)
    end = datetime.combine(local_day + timedelta(days=1), DateTimeTime.min, tzinfo=local_zone).astimezone(timezone.utc)
    return start.isoformat(), end.isoformat()


@router.get("/reports/sessions")
def list_daily_report_sessions(request: Request, scope: str, date: str):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    normalized_scope = _validate_scope(scope)
    _require_feature(request, "class_attendance" if normalized_scope == "CLASS" else "hostel_attendance")
    role = str(actor["role"]).upper()
    if role == "FACULTY" and normalized_scope != "CLASS":
        raise HTTPException(status_code=403, detail="Faculty can only view their class reports.")
    if role == "WARDEN" and normalized_scope != "HOSTEL":
        raise HTTPException(status_code=403, detail="Wardens can only view their hostel reports.")
    start, end = _report_day_bounds(request, date)
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        query = """
            SELECT s.* FROM attendance_v2_sessions s
            WHERE s.college_id = ? AND s.scope = ? AND s.created_at >= ? AND s.created_at < ?
        """
        values = [college_id, normalized_scope, start, end]
        if normalized_scope == "CLASS" and role == "FACULTY":
            query += " AND UPPER(s.created_by) = ?"
            values.append(str(actor["user_id"]).upper())
        if normalized_scope == "HOSTEL" and role == "WARDEN":
            query += " AND LOWER(COALESCE(s.hostel_block, '')) = LOWER(?)"
            values.append(str(actor.get("hostel_block") or ""))
        rows = backend["db_exec"](conn, query + " ORDER BY s.created_at DESC", tuple(values)).fetchall()
        result = []
        for row in rows:
            session = dict(row)
            report = _report_data(conn, backend, session)
            if not report:
                continue
            present = sum(item["status"] == "PRESENT" for item in report["students"])
            result.append({
                "session_id": session["id"],
                "scope": session["scope"],
                "title": " · ".join(
                    item for item in (
                        report["course_code"], report["course_title"], report.get("class_group")
                    ) if item
                ),
                "date": report["date"],
                "status": session["status"],
                "total": len(report["students"]),
                "present": present,
                "absent": len(report["students"]) - present,
                "manual_overrides": report["overrides"],
                "audit_entries": report["audit_entries"],
            })
        return result
    finally:
        conn.close()


@router.get("/reports/session/{session_id}.pdf")
def download_session_report(session_id: str, request: Request):
    actor = _require_roles(request, "Faculty", "Warden", "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        session = _get_session(conn, backend, session_id)
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        role = str(actor["role"]).upper()
        if role == "FACULTY":
            if session["scope"] != "CLASS" or str(session["created_by"]).upper() != str(actor["user_id"]).upper():
                raise HTTPException(status_code=403, detail="You can only download reports for your own class sessions.")
        if role == "WARDEN":
            if session["scope"] != "HOSTEL" or str(session.get("hostel_block") or "").casefold() != str(actor.get("hostel_block") or "").casefold():
                raise HTTPException(status_code=403, detail="You can only download reports for your assigned hostel.")
        report = _report_data(conn, backend, session)
        if not report:
            raise HTTPException(status_code=404, detail="Attendance report not found.")
        pdf = _build_report_pdf(report)
        filename_prefix = re.sub(r"[^A-Za-z0-9_-]+", "-", str(report["course_code"])).strip("-")[:40] or "attendance"
        filename = f'{filename_prefix}-{report["date"][:10]}-attendance.pdf'
        return Response(
            content=pdf,
            media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    finally:
        conn.close()


def _build_student_daily_pdf(report):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    output = io.BytesIO()
    pdf = canvas.Canvas(output, pagesize=A4, pageCompression=1)
    _, page_height = A4
    pdf.setTitle(f'{report["student_id"]} attendance {report["date"]}')
    pdf.setFont("Helvetica-Bold", 15)
    pdf.drawString(32, page_height - 40, "Vidyut OS · Personal Attendance")
    pdf.setFont("Helvetica", 9)
    pdf.drawString(32, page_height - 58, f'{report["institute"]} · {report["student_name"]} · {report["student_id"]}')
    pdf.drawString(32, page_height - 74, f'Daily attendance · {report["date"]}')
    y = page_height - 105
    rows = report["records"]
    for index, item in enumerate(rows):
        if index and index % 48 == 0:
            pdf.showPage()
            y = page_height - 40
            pdf.setFont("Helvetica-Bold", 10)
            pdf.drawString(32, y, f'{report["date"]} · continued')
            y -= 18
        pdf.setFont("Helvetica", 8)
        pdf.drawString(32, y, str(item["time"])[:16])
        pdf.drawString(112, y, str(item["label"])[:52])
        pdf.drawString(365, y, str(item["status"]))
        pdf.drawString(425, y, str(item["method"] or "—")[:15])
        pdf.drawString(32, y - 10, f'Marked at: {item["marked_at"] or "—"}')
        y -= 25
    if not rows:
        pdf.setFont("Helvetica", 9)
        pdf.drawString(32, y, "No attendance sessions were recorded on this date.")
    pdf.showPage()
    pdf.save()
    return output.getvalue()


@router.get("/student/daily-report.pdf")
def download_student_daily_report(request: Request, date: str):
    student = _require_roles(request, "Student")
    _require_attendance_enabled(request)
    start, end = _report_day_bounds(request, date)
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    student_id = str(student["user_id"]).upper()
    conn = backend["get_conn"]()
    try:
        modules = request.state.tenant.get("modules", {})
        class_rows = []
        if modules.get("class_attendance"):
            class_rows = backend["db_exec"](
                conn,
                """
                SELECT s.created_at, c.code, c.title, s.department, s.year, s.division,
                       f.full_name AS faculty_name, r.status, r.method, r.marked_at
                FROM attendance_v2_sessions s
                LEFT JOIN attendance_v2_courses c
                    ON c.college_id = s.college_id AND c.id = s.course_id
                LEFT JOIN attendance_v2_session_roster sr
                    ON sr.college_id = s.college_id AND sr.session_id = s.id
                    AND UPPER(sr.student_id) = ?
                LEFT JOIN attendance_v2_course_enrollments e
                    ON e.college_id = s.college_id AND e.course_id = s.course_id
                    AND UPPER(e.student_id) = ?
                LEFT JOIN attendance_v2_records r ON r.college_id = s.college_id
                    AND r.session_id = s.id AND UPPER(r.student_id) = ?
                LEFT JOIN users f
                    ON f.college_id = s.college_id AND UPPER(f.user_id) = UPPER(s.created_by)
                WHERE s.college_id = ? AND s.scope = 'CLASS'
                  AND s.created_at >= ? AND s.created_at < ?
                  AND (sr.student_id IS NOT NULL
                       OR (TRIM(COALESCE(s.department, '')) = '' AND e.student_id IS NOT NULL))
                """,
                (student_id, student_id, student_id, college_id, start, end),
            ).fetchall()
        hostel_rows = []
        if modules.get("hostel_attendance"):
            hostel_rows = backend["db_exec"](
                conn,
                """
                SELECT s.created_at, s.hostel_block, s.wing_name, r.status, r.method, r.marked_at
                FROM attendance_v2_sessions s
                JOIN attendance_v2_hostel_wing_members m ON m.college_id = s.college_id
                    AND LOWER(m.wing_name) = LOWER(s.wing_name)
                    AND LOWER(m.hostel_block) = LOWER(COALESCE(s.hostel_block, ''))
                    AND UPPER(m.student_id) = ?
                LEFT JOIN attendance_v2_records r ON r.college_id = s.college_id
                    AND r.session_id = s.id AND UPPER(r.student_id) = ?
                WHERE s.college_id = ? AND s.scope = 'HOSTEL' AND s.created_at >= ? AND s.created_at < ?
                """,
                (student_id, student_id, college_id, start, end),
            ).fetchall()
        records = []
        for row in class_rows:
            created = _parse_time(row["created_at"])
            class_group = " · ".join(
                item for item in (row["department"], row["year"], row["division"]) if item
            )
            class_label = (
                f'{row["code"]} · {row["title"]}' if row["code"]
                else f'{class_group} class attendance'
            )
            records.append({
                "time": created.astimezone(ZoneInfo(request.state.tenant.get("timezone") or "UTC")).strftime("%Y-%m-%d %H:%M") if created else "",
                "label": f'{class_label} · {row["faculty_name"] or "Faculty"}',
                "status": row["status"] or "ABSENT",
                "method": row["method"],
                "marked_at": row["marked_at"],
            })
        for row in hostel_rows:
            created = _parse_time(row["created_at"])
            records.append({
                "time": created.astimezone(ZoneInfo(request.state.tenant.get("timezone") or "UTC")).strftime("%Y-%m-%d %H:%M") if created else "",
                "label": f'{row["hostel_block"]} · {row["wing_name"]} roll call',
                "status": row["status"] or "ABSENT",
                "method": row["method"],
                "marked_at": row["marked_at"],
            })
        records.sort(key=lambda item: item["time"])
        report = {
            "institute": request.state.tenant.get("college_name", "Institute"),
            "student_id": student["user_id"],
            "student_name": student.get("full_name") or student["user_id"],
            "date": date,
            "records": records,
        }
        pdf = _build_student_daily_pdf(report)
        return Response(
            content=pdf,
            media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="{student_id}-{date}-attendance.pdf"'},
        )
    finally:
        conn.close()


@router.get("/student/class-summary")
def student_class_summary(request: Request):
    _require_feature(request, "class_attendance")
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT s.id AS session_id, s.created_at AS date, s.status AS session_status,
                   s.created_by, s.department, s.year, s.division,
                   c.id AS course_id, c.code AS course_code, c.title AS course_title,
                   f.full_name AS faculty_name, r.status, r.method, r.marked_at
            FROM attendance_v2_sessions s
            LEFT JOIN attendance_v2_courses c
                ON c.college_id = s.college_id AND c.id = s.course_id
            LEFT JOIN attendance_v2_session_roster sr
                ON sr.college_id = s.college_id AND sr.session_id = s.id
                AND UPPER(sr.student_id) = ?
            LEFT JOIN attendance_v2_course_enrollments e
                ON e.college_id = s.college_id AND e.course_id = s.course_id
                AND UPPER(e.student_id) = ?
            LEFT JOIN attendance_v2_records r
                ON r.college_id = s.college_id AND r.session_id = s.id
                AND UPPER(r.student_id) = ?
            LEFT JOIN users f
                ON f.college_id = s.college_id AND UPPER(f.user_id) = UPPER(s.created_by)
            WHERE s.college_id = ? AND s.scope = 'CLASS'
              AND (sr.student_id IS NOT NULL
                   OR (TRIM(COALESCE(s.department, '')) = '' AND e.student_id IS NOT NULL))
            ORDER BY s.created_at
            """,
            (
                student["user_id"].upper(), student["user_id"].upper(),
                student["user_id"].upper(), backend["ACTIVE_COLLEGE_ID"].get(),
            ),
        ).fetchall()
        grouped = {}
        for row in rows:
            class_group = " · ".join(
                item for item in (row["department"], row["year"], row["division"]) if item
            )
            group_key = (
                row["course_id"] or class_group,
                str(row["created_by"]).upper(),
                class_group,
            )
            group = grouped.setdefault(
                group_key,
                {
                    "summary_id": ":".join(str(part) for part in group_key),
                    "course_id": row["course_id"],
                    "course_code": row["course_code"] or class_group or "Class",
                    "course_title": row["course_title"] or "Class attendance",
                    "department": row["department"] or "",
                    "year": row["year"] or "",
                    "division": row["division"] or "",
                    "faculty_name": row["faculty_name"] or row["created_by"],
                    "sessions": [],
                },
            )
            parsed_date = _parse_time(row["date"])
            group["sessions"].append({
                "session_id": row["session_id"],
                "date": row["date"],
                "start_time": parsed_date.strftime("%H:%M") if parsed_date else "",
                "status": row["status"] or "ABSENT",
                "method": row["method"],
                "marked_at": row["marked_at"],
                "faculty_name": group["faculty_name"],
            })
        result = []
        for group in grouped.values():
            total = len(group["sessions"])
            present = sum(item["status"] == "PRESENT" for item in group["sessions"])
            result.append({
                **group,
                "total_sessions": total,
                "present_count": present,
                "percentage": round((present / total) * 100, 1) if total else 0,
            })
        return result
    finally:
        conn.close()


@router.get("/student/hostel-history")
def student_hostel_history(request: Request):
    _require_feature(request, "hostel_attendance")
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        membership = backend["db_exec"](
            conn,
            """
            SELECT m.wing_name, m.room_no, m.hostel_block FROM attendance_v2_hostel_wing_members m
            WHERE m.college_id = ? AND UPPER(m.student_id) = ?
                AND (? = '' OR LOWER(m.hostel_block) = LOWER(?))
            ORDER BY m.created_at DESC
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper(),
                student.get("hostel_block") or "", student.get("hostel_block") or "",
            ),
        ).fetchone()
        if not membership:
            return {"wing_name": None, "room_no": None, "monthly_percentage": 0, "records": []}
        rows = backend["db_exec"](
            conn,
            """
            SELECT s.id AS session_id, s.created_at, r.status, r.method, r.marked_at
            FROM attendance_v2_sessions s
            LEFT JOIN attendance_v2_records r ON r.session_id = s.id
                AND UPPER(r.student_id) = ? AND r.college_id = s.college_id
            WHERE s.college_id = ? AND s.scope = 'HOSTEL' AND LOWER(s.wing_name) = LOWER(?)
                AND LOWER(COALESCE(s.hostel_block, '')) = LOWER(?)
            ORDER BY s.created_at
            """,
            (
                student["user_id"].upper(), backend["ACTIVE_COLLEGE_ID"].get(),
                membership["wing_name"], membership["hostel_block"] or "",
            ),
        ).fetchall()
        month_prefix = _now().strftime("%Y-%m")
        monthly = [row for row in rows if str(row["created_at"]).startswith(month_prefix)]
        present = sum(row["status"] == "PRESENT" for row in monthly)
        return {
            "wing_name": membership["wing_name"],
            "room_no": membership["room_no"],
            "monthly_percentage": round(present * 100 / len(monthly), 1) if monthly else 0,
            "records": [{
                "date": row["created_at"], "status": row["status"] or "ABSENT",
                "method": row["method"], "marked_at": row["marked_at"],
            } for row in rows],
        }
    finally:
        conn.close()


def _clear_student_device_credentials(conn, backend, college_id, student_id_upper):
    backend["db_exec"](
        conn,
        "DELETE FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
        (college_id, student_id_upper),
    )
    backend["db_exec"](
        conn,
        "DELETE FROM attendance_v2_enrollment_windows WHERE college_id = ? AND UPPER(student_id) = ?",
        (college_id, student_id_upper),
    )
    backend["db_exec"](
        conn,
        "DELETE FROM webauthn_credentials WHERE college_id = ? AND UPPER(user_id) = ?",
        (college_id, student_id_upper),
    )
    backend["db_exec"](
        conn,
        """
        UPDATE users SET biometric_status = 'Not Enrolled', biometric_cred_id = '',
            device_hardware_id = '', device_token_hash = '', face_reference_encrypted = '',
            face_embedding_encrypted = '', face_embedding_model = '', device_public_key = '',
            face_enrolled_at = '', enroll_window_until = 0
        WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
        """,
        (college_id, student_id_upper),
    )


@router.post("/device/enrollment/open")
def open_device_enrollment(body: EnrollmentWindowInput, request: Request):
    _require_attendance_enabled(request)
    actor = _require_roles(request, "StudentOnboarding")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    student_id_upper = body.student_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            """
            SELECT user_id, biometric_status, biometric_cred_id, device_token_hash
            FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (college_id, student_id_upper),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student account not found.")
        active_device = backend["db_exec"](
            conn,
            "SELECT 1 FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
            (college_id, student_id_upper),
        ).fetchone()
        has_existing_lock = bool(active_device or student["biometric_cred_id"] or student["device_token_hash"])
        if has_existing_lock:
            if not body.allow_relock:
                raise HTTPException(status_code=409, detail="Reset the existing device lock before opening enrollment for a replacement phone.")
            _clear_student_device_credentials(conn, backend, college_id, student_id_upper)
        active_window = backend["db_exec"](
            conn,
            """
            SELECT campaign_id, expires_at FROM attendance_v2_enrollment_windows
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (college_id, student_id_upper),
        ).fetchone()
        in_open_campaign = bool(
            active_window and active_window["campaign_id"]
            and (_parse_time(active_window["expires_at"]) or _now()) > _now()
        )
        if in_open_campaign and not body.allow_relock:
            raise HTTPException(status_code=409, detail="This student is part of the active class-wide enrollment window.")
        until = int(_now().timestamp()) + body.duration_seconds
        updated = backend["db_exec"](
            conn,
            """
            UPDATE users SET enroll_window_until = ?, biometric_status = 'Enrollment Unlocked'
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (until, college_id, student_id_upper),
        )
        if updated.rowcount != 1:
            raise HTTPException(status_code=404, detail="Student account not found.")
        preserved_campaign_id = active_window["campaign_id"] if in_open_campaign else ""
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_enrollment_windows
                (college_id, student_id, approved_by, expires_at, campaign_id)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (college_id, student_id) DO UPDATE SET
                approved_by = excluded.approved_by, expires_at = excluded.expires_at,
                campaign_id = excluded.campaign_id
            """,
            (
                college_id, student["user_id"], actor["user_id"],
                datetime.fromtimestamp(until, timezone.utc).isoformat(),
                preserved_campaign_id,
            ),
        )
        conn.commit()
        if backend.get("invalidate_user_cache"):
            backend["invalidate_user_cache"](student["user_id"])
        return {"success": True, "expires_at": datetime.fromtimestamp(until, timezone.utc).isoformat(), "device_reset": has_existing_lock}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _close_device_enrollment_campaign(conn, backend, campaign, status, actor_id=""):
    now_text = _now_text()
    backend["db_exec"](
        conn,
        """
        UPDATE attendance_v2_enrollment_campaigns
        SET status = ?, closed_by = ?, closed_at = ?
        WHERE college_id = ? AND campaign_id = ? AND status = 'OPEN'
        """,
        (status, actor_id, now_text, backend["ACTIVE_COLLEGE_ID"].get(), campaign["campaign_id"]),
    )
    backend["db_exec"](
        conn,
        """
        DELETE FROM attendance_v2_enrollment_windows
        WHERE college_id = ? AND campaign_id = ?
        """,
        (backend["ACTIVE_COLLEGE_ID"].get(), campaign["campaign_id"]),
    )
    backend["db_exec"](
        conn,
        """
        UPDATE users SET biometric_status = 'Not Enrolled', enroll_window_until = 0
        WHERE college_id = ?
          AND UPPER(user_id) IN (
              SELECT UPPER(student_id) FROM attendance_v2_enrollment_campaign_students
              WHERE college_id = ? AND campaign_id = ?
          )
          AND COALESCE(biometric_cred_id, '') = ''
          AND COALESCE(device_token_hash, '') = ''
          AND NOT EXISTS (
              SELECT 1 FROM attendance_v2_student_devices d
              WHERE d.college_id = users.college_id AND UPPER(d.student_id) = UPPER(users.user_id)
          )
        """,
        (
            backend["ACTIVE_COLLEGE_ID"].get(),
            backend["ACTIVE_COLLEGE_ID"].get(),
            campaign["campaign_id"],
        ),
    )


def _device_enrollment_campaign_response(conn, backend, campaign, limit=500, offset=0):
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    now = _now_text()
    campaign_id = campaign["campaign_id"]
    counts = backend["db_exec"](
        conn,
        """
        SELECT COUNT(*) AS target_count,
            SUM(CASE WHEN d.student_id IS NOT NULL
                       OR COALESCE(u.biometric_cred_id, '') != ''
                       OR COALESCE(u.device_token_hash, '') != '' THEN 1 ELSE 0 END) AS bound_count,
            SUM(CASE WHEN p.initially_locked = 1 THEN 1 ELSE 0 END) AS already_enrolled_count
        FROM attendance_v2_enrollment_campaign_students p
        LEFT JOIN users u ON u.college_id = p.college_id AND UPPER(u.user_id) = UPPER(p.student_id)
        LEFT JOIN attendance_v2_student_devices d
            ON d.college_id = p.college_id AND UPPER(d.student_id) = UPPER(p.student_id)
        WHERE p.college_id = ? AND p.campaign_id = ?
        """,
        (college_id, campaign_id),
    ).fetchone()
    rows = backend["db_exec"](
        conn,
        """
        SELECT p.student_id, p.initially_locked, COALESCE(u.full_name, '') AS full_name,
            CASE WHEN d.student_id IS NOT NULL
                       OR COALESCE(u.biometric_cred_id, '') != ''
                       OR COALESCE(u.device_token_hash, '') != '' THEN 1 ELSE 0 END AS device_locked,
            CASE WHEN w.student_id IS NOT NULL THEN 1 ELSE 0 END AS enrollment_open
        FROM attendance_v2_enrollment_campaign_students p
        LEFT JOIN users u ON u.college_id = p.college_id AND UPPER(u.user_id) = UPPER(p.student_id)
        LEFT JOIN attendance_v2_student_devices d
            ON d.college_id = p.college_id AND UPPER(d.student_id) = UPPER(p.student_id)
        LEFT JOIN attendance_v2_enrollment_windows w
            ON w.college_id = p.college_id AND UPPER(w.student_id) = UPPER(p.student_id)
            AND w.campaign_id = p.campaign_id AND w.expires_at > ?
        WHERE p.college_id = ? AND p.campaign_id = ?
        ORDER BY p.student_id
        LIMIT ? OFFSET ?
        """,
        (now, college_id, campaign_id, limit, offset),
    ).fetchall()
    target_count = int(counts["target_count"] or 0)
    bound_count = int(counts["bound_count"] or 0)
    status = str(campaign["status"])
    expired = status == "OPEN" and (_parse_time(campaign["expires_at"]) or _now()) <= _now()
    if expired:
        status = "EXPIRED"
    return {
        "campaign_id": campaign_id,
        "status": status,
        "department": campaign["department"],
        "year": campaign["year"],
        "division": campaign["division"],
        "all_classes": bool(campaign["all_classes"]),
        "opened_by": campaign["opened_by"],
        "opened_at": campaign["opened_at"],
        "expires_at": campaign["expires_at"],
        "target_count": target_count,
        "bound_count": bound_count,
        "pending_count": max(0, target_count - bound_count),
        "already_enrolled_count": int(counts["already_enrolled_count"] or 0),
        "students": [
            {
                "student_id": row["student_id"],
                "full_name": row["full_name"] or row["student_id"],
                "status": (
                    "BOUND" if row["device_locked"]
                    else "PENDING" if status == "OPEN" and row["enrollment_open"]
                    else "RESET_REQUIRED" if row["initially_locked"]
                    else "WINDOW_CLOSED"
                ),
            }
            for row in rows
        ],
        "offset": offset,
        "limit": limit,
    }


def _expire_device_enrollment_campaigns(conn, backend):
    now = _now_text()
    expired = backend["db_exec"](
        conn,
        """
        SELECT * FROM attendance_v2_enrollment_campaigns
        WHERE college_id = ? AND status = 'OPEN' AND expires_at <= ?
        """,
        (backend["ACTIVE_COLLEGE_ID"].get(), now),
    ).fetchall()
    for campaign in expired:
        _close_device_enrollment_campaign(conn, backend, campaign, "EXPIRED")


@router.get("/device/enrollment/groups")
def list_device_enrollment_groups(request: Request):
    _require_roles(request, "StudentOnboarding")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        all_count = backend["db_exec"](
            conn,
            "SELECT COUNT(*) AS student_count FROM users WHERE college_id = ? AND role = 'Student'",
            (college_id,),
        ).fetchone()["student_count"]
        rows = backend["db_exec"](
            conn,
            """
            SELECT TRIM(department) AS department, TRIM(COALESCE(year, '')) AS year,
                TRIM(COALESCE(division, '')) AS division, COUNT(*) AS student_count
            FROM users
            WHERE college_id = ? AND role = 'Student'
              AND TRIM(COALESCE(department, '')) != ''
              AND TRIM(COALESCE(year, '')) != ''
              AND TRIM(COALESCE(division, '')) != ''
            GROUP BY TRIM(department), TRIM(COALESCE(year, '')), TRIM(COALESCE(division, ''))
            ORDER BY TRIM(department), TRIM(COALESCE(year, '')), TRIM(COALESCE(division, ''))
            """,
            (college_id,),
        ).fetchall()
        return {
            "all_students_count": int(all_count or 0),
            "groups": [
                {
                    "department": row["department"],
                    "year": row["year"],
                    "division": row["division"],
                    "student_count": int(row["student_count"]),
                }
                for row in rows
            ],
        }
    finally:
        conn.close()


@router.get("/device/enrollment/campaigns/active")
def get_active_device_enrollment_campaign(
    request: Request,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    _require_roles(request, "StudentOnboarding")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        _expire_device_enrollment_campaigns(conn, backend)
        conn.commit()
        campaign = backend["db_exec"](
            conn,
            """
            SELECT * FROM attendance_v2_enrollment_campaigns
            WHERE college_id = ? AND status = 'OPEN' AND expires_at > ?
            ORDER BY opened_at DESC LIMIT 1
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), _now_text()),
        ).fetchone()
        if not campaign:
            return {"campaign": None}
        return {"campaign": _device_enrollment_campaign_response(conn, backend, campaign, limit, offset)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/device/enrollment/campaigns")
def open_device_enrollment_campaign(body: EnrollmentCampaignInput, request: Request):
    actor = _require_roles(request, "StudentOnboarding")
    _require_attendance_enabled(request)
    if body.all_classes:
        if any((body.department, body.year, body.division)):
            raise HTTPException(status_code=400, detail="Choose either all classes or one class/division.")
    elif not all(str(value or "").strip() for value in (body.department, body.year, body.division)):
        raise HTTPException(status_code=400, detail="Choose a department, year, and division, or select all classes.")

    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        _expire_device_enrollment_campaigns(conn, backend)
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        active = backend["db_exec"](
            conn,
            """
            SELECT campaign_id FROM attendance_v2_enrollment_campaigns
            WHERE college_id = ? AND status = 'OPEN' AND expires_at > ?
            LIMIT 1
            """,
            (college_id, _now_text()),
        ).fetchone()
        if active:
            raise HTTPException(status_code=409, detail="Close the current enrollment window before opening another.")

        filters = ""
        parameters = [college_id]
        if not body.all_classes:
            filters = """
                AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM(?))
                AND LOWER(TRIM(COALESCE(year, ''))) = LOWER(TRIM(?))
                AND LOWER(TRIM(COALESCE(division, ''))) = LOWER(TRIM(?))
            """
            parameters.extend([body.department.strip(), body.year.strip(), body.division.strip()])
        students = backend["db_exec"](
            conn,
            f"""
            SELECT user_id, full_name, biometric_cred_id, device_token_hash,
                EXISTS (
                    SELECT 1 FROM attendance_v2_student_devices d
                    WHERE d.college_id = users.college_id AND UPPER(d.student_id) = UPPER(users.user_id)
                ) AS has_v2_device
            FROM users
            WHERE college_id = ? AND role = 'Student' {filters}
            ORDER BY user_id
            """,
            tuple(parameters),
        ).fetchall()
        if not students:
            raise HTTPException(status_code=404, detail="No students were found for that class or college.")

        campaign_id = _new_id("ENROLL")
        now = _now()
        expires_at = (now + timedelta(minutes=body.duration_minutes)).isoformat(timespec="seconds")
        now_text = now.isoformat(timespec="seconds")
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_enrollment_campaigns
                (college_id, campaign_id, department, year, division, all_classes,
                 opened_by, opened_at, expires_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')
            """,
            (
                college_id, campaign_id,
                "" if body.all_classes else body.department.strip(),
                "" if body.all_classes else body.year.strip(),
                "" if body.all_classes else body.division.strip(),
                1 if body.all_classes else 0, actor["user_id"], now_text, expires_at,
            ),
        )
        expires_epoch = int((now + timedelta(minutes=body.duration_minutes)).timestamp())
        for student in students:
            locked = bool(
                student["has_v2_device"]
                or student["biometric_cred_id"]
                or student["device_token_hash"]
            )
            backend["db_exec"](
                conn,
                """
                INSERT INTO attendance_v2_enrollment_campaign_students
                    (college_id, campaign_id, student_id, initially_locked)
                VALUES (?, ?, ?, ?)
                """,
                (college_id, campaign_id, student["user_id"], 1 if locked else 0),
            )
            if not locked:
                backend["db_exec"](
                    conn,
                    """
                    INSERT INTO attendance_v2_enrollment_windows
                        (college_id, student_id, approved_by, expires_at, campaign_id)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT (college_id, student_id) DO UPDATE SET
                        approved_by = excluded.approved_by, expires_at = excluded.expires_at,
                        campaign_id = excluded.campaign_id
                    """,
                    (college_id, student["user_id"], actor["user_id"], expires_at, campaign_id),
                )
                backend["db_exec"](
                    conn,
                    """
                    UPDATE users SET biometric_status = 'Enrollment Unlocked', enroll_window_until = ?
                    WHERE college_id = ? AND UPPER(user_id) = ?
                    """,
                    (expires_epoch, college_id, student["user_id"].upper()),
                )
        conn.commit()
        campaign = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_enrollment_campaigns WHERE college_id = ? AND campaign_id = ?",
            (college_id, campaign_id),
        ).fetchone()
        return _device_enrollment_campaign_response(conn, backend, campaign)
    except HTTPException:
        conn.rollback()
        raise
    except Exception as error:
        conn.rollback()
        if backend["DB_INTEGRITY_ERRORS"] and isinstance(error, backend["DB_INTEGRITY_ERRORS"]):
            raise HTTPException(status_code=409, detail="An enrollment window is already active. Refresh the device access page.") from error
        raise
    finally:
        conn.close()


@router.get("/device/enrollment/campaigns/{campaign_id}")
def get_device_enrollment_campaign(
    campaign_id: str,
    request: Request,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    _require_roles(request, "StudentOnboarding")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        campaign = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_enrollment_campaigns WHERE college_id = ? AND campaign_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), campaign_id),
        ).fetchone()
        if not campaign:
            raise HTTPException(status_code=404, detail="Device enrollment window not found.")
        if str(campaign["status"]) == "OPEN" and (_parse_time(campaign["expires_at"]) or _now()) <= _now():
            _close_device_enrollment_campaign(conn, backend, campaign, "EXPIRED")
            conn.commit()
            campaign = backend["db_exec"](
                conn,
                "SELECT * FROM attendance_v2_enrollment_campaigns WHERE college_id = ? AND campaign_id = ?",
                (backend["ACTIVE_COLLEGE_ID"].get(), campaign_id),
            ).fetchone()
        return _device_enrollment_campaign_response(conn, backend, campaign, limit, offset)
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/device/enrollment/campaigns/{campaign_id}/close")
def close_device_enrollment_campaign(campaign_id: str, request: Request):
    actor = _require_roles(request, "StudentOnboarding")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        campaign = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_enrollment_campaigns WHERE college_id = ? AND campaign_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), campaign_id),
        ).fetchone()
        if not campaign:
            raise HTTPException(status_code=404, detail="Device enrollment window not found.")
        if campaign["status"] == "OPEN":
            campaign_status = "EXPIRED" if (_parse_time(campaign["expires_at"]) or _now()) <= _now() else "CLOSED"
            _close_device_enrollment_campaign(conn, backend, campaign, campaign_status, actor["user_id"])
        conn.commit()
        updated = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_enrollment_campaigns WHERE college_id = ? AND campaign_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), campaign_id),
        ).fetchone()
        return _device_enrollment_campaign_response(conn, backend, updated)
    except HTTPException:
        conn.rollback()
        raise
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/device/reset/{student_id}")
def reset_device_lock(student_id: str, request: Request):
    actor = _require_roles(request, "StudentOnboarding", "Warden", "Dean", "Admin")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    student_id_upper = student_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            "SELECT user_id, hostel_block FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (college_id, student_id_upper),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student account not found.")
        if str(actor.get("role") or "").strip().casefold() == "warden":
            warden_hostel = str(actor.get("hostel_block") or "").strip().casefold()
            student_hostel = str(dict(student).get("hostel_block") or "").strip().casefold()
            if not warden_hostel or warden_hostel == "all" or student_hostel != warden_hostel:
                raise HTTPException(status_code=403, detail="Wardens can only reset device bindings for students in their assigned hostel.")
        _clear_student_device_credentials(conn, backend, college_id, student_id_upper)
        campaign = backend["db_exec"](
            conn,
            """
            SELECT c.campaign_id, c.opened_by, c.expires_at
            FROM attendance_v2_enrollment_campaigns c
            JOIN attendance_v2_enrollment_campaign_students p
              ON p.college_id = c.college_id AND p.campaign_id = c.campaign_id
            WHERE c.college_id = ? AND UPPER(p.student_id) = ?
              AND c.status = 'OPEN' AND c.expires_at > ?
            ORDER BY c.opened_at DESC LIMIT 1
            """,
            (college_id, student_id_upper, _now_text()),
        ).fetchone()
        if campaign:
            backend["db_exec"](
                conn,
                """
                INSERT INTO attendance_v2_enrollment_windows
                    (college_id, student_id, approved_by, expires_at, campaign_id)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (college_id, student_id) DO UPDATE SET
                    approved_by = excluded.approved_by, expires_at = excluded.expires_at,
                    campaign_id = excluded.campaign_id
                """,
                (
                    college_id, student["user_id"], campaign["opened_by"],
                    campaign["expires_at"], campaign["campaign_id"],
                ),
            )
            backend["db_exec"](
                conn,
                """
                UPDATE users SET biometric_status = 'Enrollment Unlocked', enroll_window_until = ?
                WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
                """,
                (
                    int((_parse_time(campaign["expires_at"]) or _now()).timestamp()),
                    college_id, student_id_upper,
                ),
            )
        if backend.get("_record_security_audit"):
            ip_extractor = backend.get("_extract_client_ip")
            backend["_record_security_audit"](
                conn,
                "DEVICE_LOCK_RESET",
                str(actor["user_id"]),
                target_id=student_id_upper,
                client_ip=ip_extractor(request) if ip_extractor else "",
            )
        conn.commit()
        if backend.get("invalidate_user_cache"):
            backend["invalidate_user_cache"](student["user_id"])
        return {
            "success": True,
            "reset_by": actor["user_id"],
            "enrollment_window_reopened": bool(campaign),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/device/enrollment/options")
def device_enrollment_options(request: Request):
    student = _require_roles(request, "Student")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    origin, rp_id = backend["expected_webauthn_origin"](request)
    del origin
    conn = backend["get_conn"]()
    try:
        user = backend["db_exec"](
            conn, """
            SELECT w.expires_at, w.campaign_id, u.biometric_cred_id, u.device_token_hash,
                EXISTS (
                    SELECT 1 FROM attendance_v2_student_devices d
                    WHERE d.college_id = u.college_id AND UPPER(d.student_id) = UPPER(u.user_id)
                ) AS has_v2_device
            FROM users u
            LEFT JOIN attendance_v2_enrollment_windows w
                ON w.college_id = u.college_id AND UPPER(w.student_id) = UPPER(u.user_id)
            WHERE u.college_id = ? AND UPPER(u.user_id) = ? AND u.role = 'Student'
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchone()
        if not user:
            raise HTTPException(status_code=404, detail="Student record not found.")
        if user["has_v2_device"] or user["biometric_cred_id"] or user["device_token_hash"]:
            raise HTTPException(status_code=409, detail="This account already has an active device. Ask Student Onboarding Staff to reset the device lock first.")
        if not user["expires_at"] or (_parse_time(user["expires_at"]) or _now()) <= _now():
            raise HTTPException(status_code=403, detail="Ask Student Onboarding Staff to open the timed device enrollment window.")
        if user["campaign_id"]:
            campaign = backend["db_exec"](
                conn,
                """
                SELECT status, expires_at FROM attendance_v2_enrollment_campaigns
                WHERE college_id = ? AND campaign_id = ?
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), user["campaign_id"]),
            ).fetchone()
            if (
                not campaign or campaign["status"] != "OPEN"
                or (_parse_time(campaign["expires_at"]) or _now()) <= _now()
            ):
                raise HTTPException(status_code=403, detail="The class-wide device enrollment window has closed.")
        options = backend["generate_registration_options"](
            rp_id=rp_id,
            rp_name="Campus Attendance",
            user_id=student["user_id"].encode("utf-8"),
            user_name=student["user_id"],
            user_display_name=student.get("full_name") or student["user_id"],
            authenticator_selection=backend["AuthenticatorSelectionCriteria"](
                authenticator_attachment=backend["AuthenticatorAttachment"].PLATFORM,
                resident_key=backend["ResidentKeyRequirement"].REQUIRED,
                user_verification=backend["UserVerificationRequirement"].REQUIRED,
            ),
        )
        challenge_id = backend["create_webauthn_challenge"](
            conn, student["user_id"], f"attendance-v2-enroll:{student['user_id'].upper()}", options.challenge,
        )
        conn.commit()
        return {"challenge_id": challenge_id, "options": json.loads(backend["options_to_json"](options))}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/device/status")
def device_status(request: Request):
    student = _require_roles(request, "Student")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    uid = student["user_id"].upper()
    conn = backend["get_conn"]()
    try:
        status_row = backend["db_exec"](
            conn,
            """
            SELECT
                (SELECT locked_at FROM attendance_v2_student_devices
                 WHERE college_id = ? AND UPPER(student_id) = ? LIMIT 1) AS locked_at,
                (SELECT embedding_model FROM attendance_v2_student_devices
                 WHERE college_id = ? AND UPPER(student_id) = ? LIMIT 1) AS embedding_model,
                (SELECT CASE WHEN COALESCE(biometric_cred_id, '') <> ''
                                  OR COALESCE(device_token_hash, '') <> ''
                             THEN 1 ELSE 0 END
                 FROM users
                 WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
                 LIMIT 1) AS legacy_locked,
                w.expires_at AS window_expires_at,
                w.campaign_id AS window_campaign_id,
                c.status AS campaign_status,
                c.expires_at AS campaign_expires_at
            FROM (SELECT 1) AS _probe
            LEFT JOIN attendance_v2_enrollment_windows w
              ON w.college_id = ? AND UPPER(w.student_id) = ?
            LEFT JOIN attendance_v2_enrollment_campaigns c
              ON c.college_id = w.college_id AND c.campaign_id = w.campaign_id
            LIMIT 1
            """,
            (college_id, uid, college_id, uid, college_id, uid, college_id, uid),
        ).fetchone()
        locked_at = status_row["locked_at"] if status_row else None
        device_embedding_model = str(_v2_row_value(status_row, "embedding_model", default="") or "").strip()
        device_locked = bool(locked_at or (status_row and status_row["legacy_locked"]))
        face_reenrollment_required = bool(locked_at and device_embedding_model != _embedding_model_version(backend))
        expires_at = status_row["window_expires_at"] if status_row else None
        now = _now()
        is_open = bool(expires_at and (_parse_time(expires_at) or now) > now)
        campaign_id = status_row["window_campaign_id"] if is_open and status_row else ""
        if campaign_id:
            is_open = bool(
                status_row["campaign_status"] == "OPEN"
                and (_parse_time(status_row["campaign_expires_at"]) or now) > now
            )
        if device_locked:
            is_open = False
        return {
            "device_locked": device_locked,
            "locked_at": locked_at,
            "embedding_model": device_embedding_model,
            "face_reenrollment_required": face_reenrollment_required,
            "enrollment_window_expires_at": expires_at if is_open else None,
            "enrollment_campaign_id": campaign_id if is_open else "",
        }
    finally:
        conn.close()


@student_device_router.post("/api/student/device-enrollment")
def resync_student_device_enrollment(body: DeviceEnrollmentResyncInput, request: Request):
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    student_id = student["user_id"].upper()
    conn = backend["get_conn"]()
    try:
        device = backend["db_exec"](
            conn,
            """
            SELECT webauthn_credential_id, public_key_cbor
            FROM attendance_v2_student_devices
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (college_id, student_id),
        ).fetchone()
        if not device:
            raise HTTPException(
                status_code=409,
                detail="No approved device key exists on the server. Complete device enrollment first.",
            )
        approved_key_id = str(device["webauthn_credential_id"] or "")
        if not hmac.compare_digest(approved_key_id, body.key_id):
            raise HTTPException(status_code=403, detail="This local key is not the server-approved device key.")
        challenge = f"device-enrollment-resync:{student_id}:{approved_key_id}:{body.nonce}"
        try:
            public_key = _load_p256_public_key_spki(str(device["public_key_cbor"] or ""))
            _verify_p256_signature(public_key, challenge, body.signature)
        except Exception as error:
            raise HTTPException(status_code=403, detail="The local device key could not be verified.") from error
        return {
            "success": True,
            "device_bound": True,
            "approved_device_key_id": approved_key_id,
        }
    finally:
        conn.close()


@router.post("/device/enrollment/complete")
def complete_device_enrollment(body: RegistrationInput, request: Request):
    student = _require_roles(request, "Student")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        window = backend["db_exec"](
            conn, """
            SELECT approved_by, expires_at, campaign_id FROM attendance_v2_enrollment_windows
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchone()
        if not window or (_parse_time(window["expires_at"]) or _now()) <= _now():
            raise HTTPException(status_code=403, detail="The Student Onboarding-approved enrollment window has expired.")
        legacy_device = backend["db_exec"](
            conn,
            "SELECT biometric_cred_id, device_token_hash FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchone()
        if legacy_device and (legacy_device["biometric_cred_id"] or legacy_device["device_token_hash"]):
            raise HTTPException(status_code=409, detail="Ask Student Onboarding Staff to reset the existing device lock before enrolling a replacement.")
        if backend["db_exec"](
            conn,
            "SELECT 1 FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchone():
            raise HTTPException(status_code=409, detail="Ask Student Onboarding Staff to reset the existing device lock before enrolling a replacement.")
        if window["campaign_id"]:
            campaign = backend["db_exec"](
                conn,
                """
                SELECT status, expires_at FROM attendance_v2_enrollment_campaigns
                WHERE college_id = ? AND campaign_id = ?
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), window["campaign_id"]),
            ).fetchone()
            if (
                not campaign or campaign["status"] != "OPEN"
                or (_parse_time(campaign["expires_at"]) or _now()) <= _now()
            ):
                raise HTTPException(status_code=403, detail="The class-wide device enrollment window has closed.")
        # ── ECDSA device-key path (new, no WebAuthn) ─────────────────────────
        credential_dict = body.credential if isinstance(body.credential, dict) else {}
        if _is_ecdsa_device_key_credential(credential_dict):
            spki_b64 = credential_dict.get("public_key_spki_b64", "")
            key_id = credential_dict.get("key_id", "")
            enrollment_nonce = credential_dict.get("enrollment_nonce", "")
            sig = credential_dict.get("signature", "")
            if not spki_b64 or not key_id or not enrollment_nonce or not sig:
                raise HTTPException(status_code=400, detail="Incomplete ECDSA device-key enrollment payload.")
            try:
                pub_key = _load_p256_public_key_spki(spki_b64)
                _verify_p256_signature(pub_key, enrollment_nonce, sig)
            except InvalidSignature as exc:
                raise HTTPException(status_code=400, detail="Device-key enrollment signature could not be verified.") from exc
            except Exception as exc:
                raise HTTPException(status_code=400, detail="Device-key enrollment verification failed.") from exc
            canonical_spki_der = pub_key.public_bytes(
                encoding=serialization.Encoding.DER,
                format=serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            canonical_spki_b64url = base64.urlsafe_b64encode(canonical_spki_der).rstrip(b"=").decode("ascii")
            existing_bindings = backend["db_exec"](
                conn,
                """
                SELECT student_id, webauthn_credential_id, public_key_cbor
                FROM attendance_v2_student_devices
                WHERE college_id = ?
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(),),
            ).fetchall()
            for existing_row in existing_bindings:
                bound_student = str(existing_row["student_id"] or "").upper()
                if bound_student == student["user_id"].upper():
                    raise HTTPException(
                        status_code=409,
                        detail="Ask Student Onboarding Staff to reset the existing device lock before enrolling a replacement.",
                    )
                if str(existing_row["webauthn_credential_id"] or "") == key_id:
                    raise HTTPException(
                        status_code=409,
                        detail="This device key is already bound to another student account.",
                    )
                existing_pub_str = str(existing_row["public_key_cbor"] or "").strip()
                if existing_pub_str:
                    if existing_pub_str == spki_b64 or existing_pub_str == canonical_spki_b64url:
                        raise HTTPException(
                            status_code=409,
                            detail="This ECDSA public key is already bound to another student account.",
                        )
                    try:
                        existing_der = _b64_decode_any(existing_pub_str)
                        if existing_der == canonical_spki_der:
                            raise HTTPException(
                                status_code=409,
                                detail="This ECDSA public key is already bound to another student account.",
                            )
                    except HTTPException:
                        raise
                    except Exception:
                        pass
            embedding_enc = backend["_compute_enrollment_embedding"](body.reference_image_base64)
            # Store key_id in webauthn_credential_id; canonical URL-safe SPKI base64 in public_key_cbor column.
            credential_id = key_id
            public_key_stored = canonical_spki_b64url
            sign_count = 0
        else:
            # ── Legacy WebAuthn passkey path ──────────────────────────────────
            challenge = _webauthn_challenge(
                conn, backend, body.challenge_id, student["user_id"],
                f"attendance-v2-enroll:{student['user_id'].upper()}",
            )
            if not challenge:
                raise HTTPException(status_code=400, detail="Enrollment challenge is missing or expired.")
            origin, rp_id = backend["expected_webauthn_origin"](request, for_credential_verification=True)
            try:
                verified = backend["verify_registration_response"](
                    credential=body.credential,
                    expected_challenge=backend["base64url_to_bytes"](challenge["challenge"]),
                    expected_rp_id=rp_id,
                    expected_origin=origin,
                    require_user_verification=True,
                )
            except (backend["WebAuthnException"], ValueError, TypeError) as error:
                raise HTTPException(status_code=400, detail="Passkey enrollment could not be verified.") from error
            embedding_enc = backend["_compute_enrollment_embedding"](body.reference_image_base64)
            credential_id = backend["bytes_to_base64url"](verified.credential_id)
            public_key_stored = backend["bytes_to_base64url"](verified.credential_public_key)
            sign_count = verified.sign_count
        ble_secret = secrets.token_bytes(32) if body.ble_public_key else None
        ble_secret_wrapped = (
            _wrap_ble_secret(body.ble_public_key, ble_secret)
            if ble_secret and body.ble_public_key else {}
        )
        ble_secret_enc = (
            backend["_embedding_cipher"]().encrypt(ble_secret).decode("ascii")
            if ble_secret else ""
        )
        expected_model = _embedding_model_version(backend)
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_student_devices
                (college_id, student_id, webauthn_credential_id, public_key_cbor, sign_count,
                 reference_face_embedding_enc, embedding_model, ble_secret_enc, locked_at, approved_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"], credential_id,
                public_key_stored,
                sign_count, embedding_enc, expected_model, ble_secret_enc, _now_text(), window["approved_by"],
            ),
        )
        backend["db_exec"](
            conn,
            "DELETE FROM webauthn_challenges WHERE college_id = ? AND challenge_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), body.challenge_id),
        )
        backend["db_exec"](
            conn,
            "DELETE FROM attendance_v2_enrollment_windows WHERE college_id = ? AND UPPER(student_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        )
        backend["db_exec"](
            conn,
            """
            UPDATE users SET biometric_status = 'Locked', enroll_window_until = 0
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        )
        conn.commit()
        if backend.get("invalidate_user_cache"):
            backend["invalidate_user_cache"](student["user_id"])
        result = {
            "success": True,
            "device_locked": True,
            "reverse_ble_enabled": bool(ble_secret),
            "embedding_model": expected_model,
        }
        if ble_secret and body.ble_public_key:
            result.update(ble_secret_wrapped)
        return result
    except Exception as error:
        conn.rollback()
        if backend["DB_INTEGRITY_ERRORS"] and isinstance(error, backend["DB_INTEGRITY_ERRORS"]):
            raise HTTPException(status_code=409, detail="This account already has an active device. Ask Student Onboarding Staff to reset it before enrolling again.") from error
        raise
    finally:
        body.reference_image_base64 = ""
        conn.close()


@router.post("/device/face-reenroll")
def face_reenroll_device(body: FaceReenrollInput, request: Request):
    """Upgrade a legacy MobileFaceNet vector to SFace+YuNet on an already-bound device."""
    student = _require_roles(request, "Student")
    _require_attendance_enabled(request)
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    student_upper = student["user_id"].upper()
    conn = backend["get_conn"]()
    try:
        device = backend["db_exec"](
            conn,
            """
            SELECT * FROM attendance_v2_student_devices
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (college_id, student_upper),
        ).fetchone()
        if not device:
            raise HTTPException(status_code=403, detail="Enroll an approved device before updating your face profile.")

        expected_model = _embedding_model_version(backend)
        stored_model = str(_v2_row_value(device, "embedding_model", default="") or "").strip()
        if stored_model == expected_model:
            raise HTTPException(
                status_code=409,
                detail="Your face profile is already up to date. Ask Student Onboarding Staff to reset enrollment if needed.",
            )

        credential_dict = body.credential if isinstance(body.credential, dict) else {}
        if not _is_ecdsa_device_key_credential(credential_dict):
            raise HTTPException(status_code=403, detail="Device-key signature is required to update your face profile.")
        approved_key_id = str(device["webauthn_credential_id"] or "")
        expected_prefix = f"face-reenroll:{student_upper}:{approved_key_id}:"
        if not str(body.challenge).startswith(expected_prefix):
            raise HTTPException(status_code=400, detail="Invalid face re-enrollment challenge.")
        _verify_ecdsa_device_key_credential(
            credential_dict,
            stored_key_id=approved_key_id,
            stored_spki_b64=device["public_key_cbor"],
            challenge_b64url=body.challenge,
        )
        new_sign_count = int(device["sign_count"]) + 1
        embedding_enc = backend["_compute_enrollment_embedding"](body.reference_image_base64)
        backend["db_exec"](
            conn,
            """
            UPDATE attendance_v2_student_devices
            SET reference_face_embedding_enc = ?, embedding_model = ?, sign_count = ?
            WHERE college_id = ? AND UPPER(student_id) = ?
            """,
            (embedding_enc, expected_model, new_sign_count, college_id, student_upper),
        )
        backend["db_exec"](
            conn,
            """
            UPDATE users
            SET face_embedding_encrypted = CASE WHEN COALESCE(face_embedding_encrypted, '') <> '' THEN ? ELSE face_embedding_encrypted END,
                face_embedding_model = CASE WHEN COALESCE(face_embedding_encrypted, '') <> '' THEN ? ELSE face_embedding_model END
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (embedding_enc, expected_model, college_id, student_upper),
        )
        conn.commit()
        if backend.get("invalidate_user_cache"):
            backend["invalidate_user_cache"](student["user_id"])
        return {
            "success": True,
            "embedding_model": expected_model,
            "face_reenrollment_required": False,
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        body.reference_image_base64 = ""
        conn.close()


@router.post("/check-in")
def check_in(body: CheckInInput, request: Request):
    student = _require_roles(request, "Student")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    live_image = body.live_image_base64
    body.live_image_base64 = ""
    try:
        session = _get_session(conn, backend, body.session_id)
        if session["status"] != "OPEN" or _session_expired(session):
            raise HTTPException(status_code=409, detail="This attendance session is closed.")
        _require_feature(request, "class_attendance" if session["scope"] == "CLASS" else "hostel_attendance")
        if body.session_nonce != session["current_nonce"] or (_parse_time(session["nonce_expires_at"]) or _now()) <= _now():
            raise HTTPException(status_code=409, detail="The session nonce expired. Refresh and try again.")
        allowed_beacon_ids = json.loads(session.get("beacon_ids_json") or "[]") or [session["beacon_id"]]
        presented_code = re.sub(r"[^0-9a-f]", "", body.uuid.lower())[:8].upper()
        beacons_map = _beacons_by_id(
            conn,
            backend,
            allowed_beacon_ids,
            {beacon_id: session["scope"] for beacon_id in allowed_beacon_ids},
        )
        presented_beacon = next(
            (
                beacons_map[allowed_beacon_id]
                for allowed_beacon_id in allowed_beacon_ids
                if beacons_map[allowed_beacon_id]["beacon_code"].upper() == presented_code
            ),
            None,
        )
        if (
            not presented_beacon
            or not presented_beacon["is_active"]
            or body.rssi < int(presented_beacon["min_rssi"])
        ):
            raise HTTPException(status_code=403, detail="The active room beacon was not verified.")
        if not _validate_rotating_beacon(presented_beacon, body.uuid, backend):
            raise HTTPException(
                status_code=403,
                detail="The rotating beacon signature is invalid or expired. Wait for the next beacon update and retry.",
            )
        device = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchone()
        if not device:
            raise HTTPException(status_code=403, detail="Enroll an approved device before checking in.")
        credential_dict = body.credential if isinstance(body.credential, dict) else {}
        if _is_ecdsa_device_key_credential(credential_dict):
            # ── ECDSA device-key verification ──────────────────────────────────
            _verify_ecdsa_device_key_credential(
                credential_dict,
                stored_key_id=device["webauthn_credential_id"],
                stored_spki_b64=device["public_key_cbor"],
                challenge_b64url=body.session_nonce,
            )
            new_sign_count = int(device["sign_count"]) + 1
        else:
            # ── Legacy WebAuthn passkey verification ───────────────────────────
            if (
                credential_dict.get("id")
                and device["webauthn_credential_id"]
                and credential_dict.get("id") != device["webauthn_credential_id"]
            ):
                raise HTTPException(status_code=403, detail="This account is locked to another registered device.")
            origin, rp_id = backend["expected_webauthn_origin"](
                request, for_credential_verification=True
            )
            try:
                verified = backend["verify_authentication_response"](
                    credential=body.credential,
                    expected_challenge=backend["base64url_to_bytes"](body.session_nonce),
                    expected_rp_id=rp_id,
                    expected_origin=origin,
                    credential_public_key=backend["base64url_to_bytes"](device["public_key_cbor"]),
                    credential_current_sign_count=int(device["sign_count"]),
                    require_user_verification=True,
                )
            except (backend["WebAuthnException"], ValueError, TypeError) as error:
                raise HTTPException(status_code=403, detail="Hardware passkey assertion could not be verified.") from error
            new_sign_count = verified.new_sign_count
        _assert_compatible_device_embedding(device, backend)
        embedding_enc = backend["_compute_enrollment_embedding"](live_image)
        live_image = None
        candidate_bytes = backend["_embedding_cipher"]().decrypt(embedding_enc.encode("ascii"))
        import numpy as np
        candidate = np.frombuffer(candidate_bytes, dtype=np.float32)
        matched = backend["_verify_embedding"](candidate.tolist(), device["reference_face_embedding_enc"])
        del candidate, candidate_bytes, embedding_enc
        if not matched:
            raise HTTPException(status_code=403, detail="Face verification did not match the enrolled reference.")
        if session["scope"] == "CLASS":
            if str(session.get("department") or "").strip():
                enrollment = backend["db_exec"](
                    conn,
                    """
                    SELECT roll_no FROM attendance_v2_session_roster
                    WHERE college_id = ? AND session_id = ? AND UPPER(student_id) = ?
                    """,
                    (backend["ACTIVE_COLLEGE_ID"].get(), session["id"], student["user_id"].upper()),
                ).fetchone()
            else:
                enrollment = backend["db_exec"](
                    conn,
                    "SELECT roll_no FROM attendance_v2_course_enrollments WHERE college_id = ? AND course_id = ? AND UPPER(student_id) = ?",
                    (backend["ACTIVE_COLLEGE_ID"].get(), session["course_id"], student["user_id"].upper()),
                ).fetchone()
        else:
            enrollment = backend["db_exec"](
                conn,
                """
                SELECT roll_no FROM attendance_v2_hostel_wing_members
                WHERE college_id = ? AND LOWER(wing_name) = LOWER(?)
                    AND LOWER(hostel_block) = LOWER(?) AND UPPER(student_id) = ?
                """,
                (
                    backend["ACTIVE_COLLEGE_ID"].get(), session["wing_name"],
                    session.get("hostel_block") or "", student["user_id"].upper(),
                ),
            ).fetchone()
        if not enrollment:
            raise HTTPException(status_code=403, detail="You are not enrolled in this class or hostel wing.")
        now = _now_text()
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_records
                (college_id, id, session_id, student_id, roll_no, status, method, measured_rssi, marked_at)
            VALUES (?, ?, ?, ?, ?, 'PRESENT', 'BLE_FACE', ?, ?)
            ON CONFLICT (session_id, student_id) DO UPDATE SET
                status = 'PRESENT', method = 'BLE_FACE',
                measured_rssi = excluded.measured_rssi, marked_at = excluded.marked_at
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _new_id("REC"), session["id"],
                student["user_id"], enrollment["roll_no"], body.rssi, now,
            ),
        )
        backend["db_exec"](
            conn,
            "UPDATE attendance_v2_student_devices SET sign_count = ? WHERE college_id = ? AND UPPER(student_id) = ?",
            (new_sign_count, backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        )
        conn.commit()
        _invalidate_v2_read_cache(backend, backend["ACTIVE_COLLEGE_ID"].get(), "v2_sessions", "v2_student_sessions")
        return {"success": True, "status": "PRESENT", "marked_at": now}
    except Exception:
        conn.rollback()
        raise
    finally:
        live_image = None
        conn.close()


def link_student_records(conn, backend, tenant_id, student_id):
    uid = str(student_id).strip().upper()
    row = backend["db_exec"](
        conn,
        """
        SELECT user_id, full_name, hostel_block, wing, room
        FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
        """,
        (tenant_id, uid),
    ).fetchone()
    if not row:
        return
    name = str(row["full_name"] or "")
    hostel_block = str(row["hostel_block"] or "").strip()
    hostel_category = re.sub(r"[^a-z0-9]+", "", hostel_block.casefold())
    wing_name = str(row["wing"] or "").strip()
    room_no = str(row["room"] or "").strip()
    backend["db_exec"](
        conn,
        """
        UPDATE attendance_v2_course_enrollments SET student_id = ?, student_name = CASE
            WHEN student_name = '' THEN ? ELSE student_name END
        WHERE college_id = ? AND student_id IS NULL AND UPPER(roll_no) = ?
        """,
        (row["user_id"], name, tenant_id, uid),
    )
    backend["db_exec"](
        conn,
        "DELETE FROM attendance_v2_hostel_wing_members WHERE college_id = ? AND UPPER(student_id) = ?",
        (tenant_id, uid),
    )
    if hostel_block and hostel_category not in {"dayscholar", "dayboarding", "nohostel"} and wing_name:
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_hostel_wing_members
                (college_id, tenant_id, id, wing_name, hostel_block, room_no,
                 student_id, roll_no, student_name, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (tenant_id, wing_name, roll_no) DO UPDATE
            SET hostel_block = excluded.hostel_block, room_no = excluded.room_no,
                student_id = excluded.student_id, student_name = excluded.student_name
            """,
            (
                tenant_id, tenant_id, _new_id("HWM"), wing_name, hostel_block,
                room_no, row["user_id"], row["user_id"], name, _now_text(),
            ),
        )
    backend["db_exec"](
        conn,
        """
        UPDATE attendance_v2_hostel_wing_members SET student_id = ?, student_name = CASE
            WHEN student_name = '' THEN ? ELSE student_name END
        WHERE college_id = ? AND student_id IS NULL AND UPPER(roll_no) = ?
        """,
        (row["user_id"], name, tenant_id, uid),
    )


def create_approved_staff(conn, backend, tenant_id, claims):
    email = str(claims.get("email", "")).strip().lower()
    approved = backend["db_exec"](
        conn,
        """
        SELECT * FROM attendance_v2_pre_approved_staff
        WHERE college_id = ? AND LOWER(email) = LOWER(?)
        """,
        (tenant_id, email),
    ).fetchone()
    if not approved:
        return None
    expected_role = "Faculty" if approved["role"] == "FACULTY" else "Warden"
    existing = backend["db_exec"](
        conn, "SELECT * FROM users WHERE college_id = ? AND LOWER(email) = LOWER(?)",
        (tenant_id, email),
    ).fetchone()
    if existing:
        if existing["role"] != expected_role:
            raise HTTPException(status_code=409, detail="This institute email is already assigned to a different role.")
        backend["db_exec"](
            conn,
            "UPDATE attendance_v2_pre_approved_staff SET claimed_by_user_id = ? WHERE college_id = ? AND id = ? AND claimed_by_user_id IS NULL",
            (existing["user_id"], tenant_id, approved["id"]),
        )
        return dict(existing)
    if approved["claimed_by_user_id"]:
        raise HTTPException(status_code=409, detail="This approved staff account has already been claimed.")
    local = email.split("@", 1)[0].upper()
    user_id = local[:40]
    collision = backend["db_exec"](
        conn, "SELECT 1 FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (tenant_id, user_id),
    ).fetchone()
    if collision:
        user_id = f"{local[:30]}_{uuid.uuid4().hex[:8].upper()}"
    role = expected_role
    full_name = approved["name"]
    department = approved["department_or_block"] if role == "Faculty" else "Hostel Administration"
    hostel_block = approved["department_or_block"] if role == "Warden" else "All"
    backend["db_exec"](
        conn,
        """
        INSERT INTO users
            (college_id, user_id, password, full_name, role, authority_title, institute_id,
             hostel_block, year, room, phone, email, department, dob, wing)
        VALUES (?, ?, '', ?, ?, ?, ?, ?, '', '', '', ?, ?, '', '')
        """,
        (tenant_id, user_id, full_name, role, role, tenant_id, hostel_block, email, department),
    )
    backend["db_exec"](
        conn,
        """
        UPDATE attendance_v2_pre_approved_staff
        SET claimed_by_user_id = ? WHERE college_id = ? AND id = ? AND claimed_by_user_id IS NULL
        """,
        (user_id, tenant_id, approved["id"]),
    )
    account = backend["db_exec"](
        conn, "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (tenant_id, user_id),
    ).fetchone()
    backend["invalidate_user_cache"](user_id)
    return dict(account)


@router.get("/admin/staff")
def list_approved_staff(request: Request):
    actor = _require_roles(request, "Dean")
    backend = request.app.state.attendance_v2_backend
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT id, name, email, role, department_or_block, created_by,
                   claimed_by_user_id, created_at
            FROM attendance_v2_pre_approved_staff WHERE college_id = ? ORDER BY created_at DESC
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/admin/staff")
def add_approved_staff(body: StaffInput, request: Request):
    actor = _require_roles(request, "Dean")
    backend = request.app.state.attendance_v2_backend
    email = body.email.strip().lower()
    role = body.role.strip().upper()
    if role not in {"FACULTY", "WARDEN"}:
        raise HTTPException(status_code=400, detail="Role must be FACULTY or WARDEN.")
    if not backend["is_tenant_email"](email):
        raise HTTPException(status_code=400, detail="Use an approved institute email address.")
    conn = backend["get_conn"]()
    try:
        normalized_role = "Faculty" if role == "FACULTY" else "Warden"
        account = backend["_create_dean_staff_account"](
            conn,
            {
                "user_id": body.user_id,
                "full_name": body.name.strip(),
                "role": normalized_role,
                "email": email,
                "department": body.department_or_block.strip() if role == "FACULTY" else "",
                "hostel_block": body.department_or_block.strip() if role == "WARDEN" else "All",
            },
            actor["user_id"],
        )
        staff_id = _new_id("STAFF")
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_v2_pre_approved_staff
                (college_id, tenant_id, id, name, email, role, department_or_block, created_by, claimed_by_user_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(), _tenant_id(request), staff_id,
                body.name.strip(), email, role, body.department_or_block.strip(),
                actor["user_id"], account["user_id"], _now_text(),
            ),
        )
        conn.commit()
        return {"success": True, "id": staff_id, **account}
    except Exception as error:
        conn.rollback()
        if backend["DB_INTEGRITY_ERRORS"] and isinstance(error, backend["DB_INTEGRITY_ERRORS"]):
            raise HTTPException(status_code=409, detail="That username or staff email is already in use.") from error
        raise
    finally:
        conn.close()


def _import_approved_staff_sync(backend, rows: list, actor: dict, college_id: str, tenant_id: str) -> dict:
    conn = backend["get_conn"]()
    accounts = []
    try:
        for row_number, raw_row in enumerate(rows, start=2):
            values = {str(key).strip().lower(): str(value or "").strip() for key, value in raw_row.items()}
            staff = StaffInput(
                user_id=values.get("user_id", ""),
                name=values.get("name", ""), email=values.get("email", ""),
                role=values.get("role", ""), department_or_block=values.get("department_or_block", ""),
            )
            role = staff.role.upper()
            if role not in {"FACULTY", "WARDEN"} or not backend["is_tenant_email"](staff.email.lower()):
                raise HTTPException(status_code=400, detail=f"Invalid role or institute email in CSV row {row_number}.")
            try:
                account = backend["_create_dean_staff_account"](
                    conn,
                    {
                        "user_id": staff.user_id,
                        "full_name": staff.name,
                        "role": "Faculty" if role == "FACULTY" else "Warden",
                        "email": staff.email.lower(),
                        "department": staff.department_or_block if role == "FACULTY" else "",
                        "hostel_block": staff.department_or_block if role == "WARDEN" else "All",
                    },
                    actor["user_id"],
                )
            except HTTPException as error:
                raise HTTPException(status_code=error.status_code, detail=f"CSV row {row_number}: {error.detail}") from error
            backend["db_exec"](
                conn,
                """
                INSERT INTO attendance_v2_pre_approved_staff
                    (college_id, tenant_id, id, name, email, role, department_or_block, created_by, claimed_by_user_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    college_id, tenant_id, _new_id("STAFF"),
                    staff.name, staff.email.lower(), role, staff.department_or_block,
                    actor["user_id"], account["user_id"], _now_text(),
                ),
            )
            accounts.append(account)
        conn.commit()
        return {"success": True, "accounts": accounts}
    except Exception as error:
        conn.rollback()
        if backend["DB_INTEGRITY_ERRORS"] and isinstance(error, backend["DB_INTEGRITY_ERRORS"]):
            raise HTTPException(status_code=409, detail="A username or staff email is already in use; no CSV rows were imported.") from error
        raise
    finally:
        conn.close()


@router.post("/admin/staff/csv")
async def import_approved_staff(request: Request, file: UploadFile = File(...)):
    actor = _require_roles(request, "Dean")
    raw = await file.read(2_000_001)
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=413, detail="Staff CSV must be no larger than 2 MB.")
    try:
        rows = list(csv.DictReader(io.StringIO(raw.decode("utf-8-sig"))))
    except (UnicodeDecodeError, csv.Error) as error:
        raise HTTPException(status_code=400, detail="Upload a valid UTF-8 CSV.") from error
    expected = {"user_id", "name", "email", "role", "department_or_block"}
    if not rows or not expected.issubset({str(key).strip().lower() for key in rows[0]}):
        raise HTTPException(status_code=400, detail="CSV header must be user_id,name,email,role,department_or_block.")
    if len(rows) > 500:
        raise HTTPException(status_code=400, detail="Staff CSV must contain no more than 500 rows.")
    backend = request.app.state.attendance_v2_backend
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    tenant_id = _tenant_id(request)
    return await asyncio.to_thread(_import_approved_staff_sync, backend, rows, actor, college_id, tenant_id)


def install(app, backend):
    app.state.attendance_v2_backend = backend
    backend["_attendance_v2_link_student_records"] = (
        lambda conn, tenant_id, student_id: link_student_records(
            conn, backend, tenant_id, student_id
        )
    )
    backend["_attendance_v2_provision_approved_staff"] = (
        lambda conn, tenant_id, claims: create_approved_staff(
            conn, backend, tenant_id, claims
        )
    )
    import asyncio

    async def lifespan_task():
        return await expire_sessions_worker(backend)

    current_lifespan = app.router.lifespan_context

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def combined_lifespan(application):
        task = asyncio.create_task(lifespan_task())
        try:
            async with current_lifespan(application):
                yield
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    app.router.lifespan_context = combined_lifespan
    app.include_router(router)
    app.include_router(reverse_ble_router)
    app.include_router(student_device_router)