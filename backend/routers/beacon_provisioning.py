"""Beacon hardware provisioning, firmware metadata, and classroom BLE sync routes."""

import hashlib
import hmac
import json
import os
import re
import secrets
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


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
    backend = get_backend(request, _backend)
    return backend["_require_roles"](request, "admin", "dean", "beaconmanager")


def _get_or_create_classroom_beacon_secrets(conn, college_id: str) -> tuple[str, str]:
    backend = get_backend(None, _backend)
    row = backend["db_fetchone"](
        conn,
        "SELECT active_secret_enc, previous_secret_enc FROM classroom_beacon_settings WHERE college_id = ?",
        (college_id,),
    )
    if not row:
        active_secret = (
            os.getenv("CLASSROOM_BEACON_HMAC_SECRET", "").strip()
            or secrets.token_urlsafe(48)
        )
        encrypted = backend["_beacon_signing_cipher"]().encrypt(active_secret.encode("utf-8")).decode("ascii")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        try:
            backend["db_exec"](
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
        except backend["DB_INTEGRITY_ERRORS"]:
            conn.rollback()
            row = backend["db_fetchone"](
                conn,
                "SELECT active_secret_enc, previous_secret_enc FROM classroom_beacon_settings WHERE college_id = ?",
                (college_id,),
            )
            if not row:
                raise
    try:
        cipher = backend["_beacon_signing_cipher"]()
        active_secret = cipher.decrypt(row["active_secret_enc"].encode("ascii")).decode("utf-8")
        previous_secret = (
            cipher.decrypt(row["previous_secret_enc"].encode("ascii")).decode("utf-8")
            if row["previous_secret_enc"] else ""
        )
    except (InvalidToken, UnicodeDecodeError, KeyError) as error:
        backend["logger"].exception("Could not decrypt classroom beacon key for college %s.", college_id)
        raise HTTPException(status_code=503, detail="The classroom beacon key is unavailable.") from error
    if len(active_secret) < 32 or (previous_secret and len(previous_secret) < 32):
        raise HTTPException(status_code=503, detail="The stored classroom beacon key is invalid.")
    return active_secret, previous_secret


def _classroom_record_parts(
    record: Dict[str, Any], session_id: str, secret_candidates: Optional[List[str]] = None
) -> tuple:
    backend = get_backend(None, _backend)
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
    candidates = secret_candidates or [backend["CLASSROOM_BEACON_HMAC_SECRET"]]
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
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "faculty", "admin", "dean")
    return account


def _classroom_firmware_metadata(request: Request) -> dict:
    backend = get_backend(request, _backend)
    logger = backend["logger"]
    r2_storage = backend["r2_storage"]
    boto_core_error = backend["BotoCoreError"]
    firmware_root = Path(__file__).resolve().parent.parent.parent / "frontend" / "public" / "firmware"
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
        except (boto_core_error, ImportError, OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError):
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


def _attendance_v2_beacons_table_exists(conn) -> bool:
    backend = get_backend(None, _backend)
    if backend["USE_POSTGRES"]:
        row = backend["db_fetchone"](
            conn,
            "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'attendance_v2_beacons'",
        )
    else:
        row = backend["db_fetchone"](
            conn,
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attendance_v2_beacons'",
        )
    return bool(row)


def _new_classroom_beacon_credentials(conn, college_id: str) -> tuple[str, str, str]:
    backend = get_backend(None, _backend)
    while True:
        beacon_code = secrets.token_hex(4).upper()
        exists = backend["db_fetchone"](
            conn,
            "SELECT 1 FROM attendance_v2_beacons WHERE college_id = ? AND beacon_code = ?",
            (college_id, beacon_code),
        )
        if not exists:
            break
    secret_hex = secrets.token_hex(32)
    encrypted = backend["_beacon_signing_cipher"]().encrypt(secret_hex.encode("ascii")).decode("ascii")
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
    backend = get_backend(None, _backend)
    if not backend["_attendance_v2_beacons_table_exists"](conn):
        return None, "", ""
    mac_slug = re.sub(r"[^A-Z0-9]", "", mac_address.upper())[:16] or "NODE"
    hw_beacon_id = f"BCN-HW-{mac_slug}"
    existing = backend["db_fetchone"](
        conn,
        """
        SELECT id, beacon_code, signing_secret_enc
        FROM attendance_v2_beacons
        WHERE college_id = ? AND scope = 'CLASS' AND LOWER(name) = LOWER(?)
        """,
        (college_id, room_id),
    )
    if not existing:
        existing = backend["db_fetchone"](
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
                signing_secret = backend["_beacon_signing_cipher"]().decrypt(signing_secret_enc.encode("ascii")).decode("ascii")
            except (InvalidToken, UnicodeDecodeError):
                signing_secret = ""
        if not beacon_code or not signing_secret_enc or not signing_secret:
            beacon_code, signing_secret_enc, signing_secret = backend["_new_classroom_beacon_credentials"](conn, college_id)
        backend["db_exec"](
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

    beacon_code, signing_secret_enc, signing_secret = backend["_new_classroom_beacon_credentials"](conn, college_id)
    backend["db_exec"](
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


@router.get("/api/admin/beacon-provisioning-bundle")
def get_beacon_provisioning_bundle(request: Request):
    backend = get_backend(request, _backend)
    backend["_beacon_provisioning_admin"](request)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        active_secret, previous_secret = backend["_get_or_create_classroom_beacon_secrets"](conn, college_id)
        inventory = backend["db_exec"](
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
        if backend["_attendance_v2_beacons_table_exists"](conn):
            for b_row in backend["db_exec"](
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
            "firmware": backend["_classroom_firmware_metadata"](request),
            "inventory": inventory_items,
        }
    finally:
        conn.close()


@router.post("/api/admin/beacons/register-hardware")
def register_beacon_hardware(body: BeaconHardwareRegistrationReq, request: Request):
    backend = get_backend(request, _backend)
    actor = backend["_beacon_provisioning_admin"](request)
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

    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    conn = backend["get_conn"]()
    try:
        active_secret, previous_secret = backend["_get_or_create_classroom_beacon_secrets"](conn, college_id)
        existing = backend["db_fetchone"](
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
            backend["db_exec"](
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
            backend["db_exec"](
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
            classroom_beacon_id, beacon_code, signing_secret = backend["_sync_provisioned_classroom_beacon"](
                conn,
                college_id=college_id,
                tenant_id=tenant_id,
                room_id=room_id,
                mac_address=mac_address,
                actor_user_id=str(actor.get("user_id") or ""),
                now=now,
            )
            auto_activated = True
        elif node_mode == "hostel" and event in {"provisioned", "registered"} and backend["_attendance_v2_beacons_table_exists"](conn):
            backend["db_exec"](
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
        backend["_record_security_audit"](
            conn,
            f"BEACON_HARDWARE_{event.upper()}",
            str(actor.get("user_id") or ""),
            target_id=mac_address,
            client_ip=backend["_extract_client_ip"](request),
            details=f"{node_mode}:{room_id}:{firmware_version}",
        )
        conn.commit()
        hot_read_cache = backend["_HOT_READ_CACHE"]
        hot_read_cache.invalidate_prefix(("v2_beacons", college_id))
        hot_read_cache.invalidate_prefix(("v2_student_sessions", college_id))
        hot_read_cache.invalidate_prefix(("esp32_beacon", college_id))
        hot_read_cache.invalidate_prefix(("esp32_session", college_id))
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Hardware inventory could not be updated.") from error
    finally:
        conn.close()


@router.post("/api/admin/beacons/sign-admin-command")
def sign_beacon_admin_command(body: BeaconAdminCommandReq, request: Request):
    backend = get_backend(request, _backend)
    actor = backend["_beacon_provisioning_admin"](request)
    op = body.op.strip().upper()
    if op not in {"RESET_SESSION", "SET_ROOM_ID", "ROTATE_SECRET"}:
        raise HTTPException(status_code=422, detail="Unsupported beacon admin command.")
    room_id = body.room_id.strip()
    if op == "SET_ROOM_ID" and not re.fullmatch(r"[A-Za-z0-9._-]{1,12}", room_id):
        raise HTTPException(status_code=422, detail="A valid room_id is required for SET_ROOM_ID.")

    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        active_secret, previous_secret = backend["_get_or_create_classroom_beacon_secrets"](conn, college_id)
        signing_keys = [active_secret]
        parameter = ""
        signed_payload = {"op": op}
        if op == "SET_ROOM_ID":
            parameter = room_id
            signed_payload["room_id"] = room_id
        elif op == "ROTATE_SECRET":
            parameter = secrets.token_hex(32)
            cipher = backend["_beacon_signing_cipher"]()
            previous_enc = cipher.encrypt(active_secret.encode("utf-8")).decode("ascii")
            active_enc = cipher.encrypt(parameter.encode("utf-8")).decode("ascii")
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            backend["db_exec"](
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
        backend["_record_security_audit"](
            conn,
            f"BEACON_ADMIN_{op}",
            str(actor.get("user_id") or ""),
            target_id=college_id,
            client_ip=backend["_extract_client_ip"](request),
            details="Signed short-lived BLE admin command.",
        )
        conn.commit()
        return {"success": True, "signed_payload": signed_payload}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/faculty/beacon-ticket")
def get_classroom_beacon_ticket(request: Request):
    backend = get_backend(request, _backend)
    account = backend["_classroom_faculty_account"](request)
    faculty_id = str(account.get("user_id") or "").strip().upper()
    issued_at = int(time.time())
    expires_at = issued_at + 12 * 60 * 60
    department = str(account.get("department") or "").strip()
    section = str(account.get("division") or "").strip()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        active_secret, previous_secret = backend["_get_or_create_classroom_beacon_secrets"](
            conn, college_id
        )
        ticket_message = f"{faculty_id}:{expires_at}".encode("utf-8")
        signatures = [
            hmac.new(key.encode("utf-8"), ticket_message, hashlib.sha256).hexdigest()
            for key in (active_secret, previous_secret)
            if key
        ]
        assigned_courses = [
            dict(row)
            for row in backend["db_exec"](
                conn,
                """
                SELECT id, code AS course_code, title
                FROM attendance_v2_courses
                WHERE college_id = ? AND UPPER(faculty_id) = ?
                ORDER BY code
                """,
                (college_id, faculty_id),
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


@router.post("/api/classroom-attendance/sync-batch")
def sync_classroom_attendance_batch(payload: Dict[str, Any], request: Request):
    backend = get_backend(request, _backend)
    account = backend["_classroom_faculty_account"](request)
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
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    secret_conn = backend["get_conn"]()
    try:
        active_secret, previous_secret = backend["_get_or_create_classroom_beacon_secrets"](secret_conn, college_id)
    finally:
        secret_conn.close()
    record_parts = backend["_classroom_record_parts"]
    validated = [
        record_parts(item, session_id, [active_secret, previous_secret])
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
    conn = backend["get_conn"]()
    row_field = backend["_row_field"]
    push_rolls = []
    try:
        existing = backend["db_fetchone"](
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

        sibling_rows = backend["db_exec"](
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
            str(row_field(row, "roll_no", 0) or "").strip().upper()
            for row in sibling_rows
            if row_field(row, "roll_no", 0)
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
            cross_session = backend["db_fetchone"](
                conn,
                """
                SELECT roll_no, device_key_hash FROM classroom_attendance
                WHERE college_id = ? AND session_id <> ? AND (LOWER(device_key_hash) = ? OR UPPER(roll_no) = ?)
                ORDER BY recorded_at DESC LIMIT 1
                """,
                (college_id, session_id, device_hash_key, roll_key),
            )
            if cross_session and (
                str(row_field(cross_session, "roll_no", 0) or "").strip().upper() != roll_key
                or str(row_field(cross_session, "device_key_hash", 1) or "").strip().lower() != device_hash_key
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
                backend["db_exec"](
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
        backend["db_exec"](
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="The classroom attendance batch conflicts with previously synchronized data.") from error
    finally:
        conn.close()
    send_push = backend["send_push_notification"]
    for roll_no in push_rolls:
        send_push(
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


@router.get("/api/faculty/classroom-sessions")
def get_faculty_classroom_sessions(request: Request):
    backend = get_backend(request, _backend)
    account = backend["_classroom_faculty_account"](request)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT session_id, room_id, course_code, section, faculty_id, faculty_name,
                   started_at, ended_at, status, total_packets, verified_count, flagged_count, synced_at
            FROM classroom_sessions WHERE college_id = ? AND UPPER(faculty_id) = ?
            ORDER BY started_at DESC LIMIT 100
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), str(account.get("user_id") or "").upper()),
        ).fetchall()
        return {"sessions": [dict(row) for row in rows]}
    finally:
        conn.close()


@router.get("/api/faculty/classroom-sessions/{session_id}")
def get_faculty_classroom_session(session_id: str, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_classroom_faculty_account"](request)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        session = backend["db_fetchone"](
            conn,
            "SELECT * FROM classroom_sessions WHERE college_id = ? AND session_id = ? AND UPPER(faculty_id) = ?",
            (college_id, session_id.lower(), str(account.get("user_id") or "").upper()),
        )
        if not session:
            raise HTTPException(status_code=404, detail="Classroom session not found.")
        records = backend["db_exec"](
            conn,
            """
            SELECT roll_no, device_key_hash, rssi, beacon_sig, verified, flag_reason, recorded_at
            FROM classroom_attendance WHERE college_id = ? AND session_id = ? ORDER BY roll_no
            """,
            (college_id, session_id.lower()),
        ).fetchall()
        return {"session": dict(session), "records": [dict(row) for row in records]}
    finally:
        conn.close()


@router.get("/api/student/classroom-attendance")
def get_student_classroom_attendance(request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "student")
    roll_no = str(account.get("user_id") or "").strip().upper()
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT a.session_id, a.roll_no, a.rssi, a.verified, a.recorded_at,
                   s.room_id, s.course_code, s.section, s.faculty_name, s.started_at
            FROM classroom_attendance a
            JOIN classroom_sessions s ON s.college_id = a.college_id AND s.session_id = a.session_id
            WHERE a.college_id = ? AND UPPER(a.roll_no) = ? AND a.verified = 1
            ORDER BY a.recorded_at DESC LIMIT 200
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), roll_no),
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


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
