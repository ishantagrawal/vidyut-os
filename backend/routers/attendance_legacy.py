"""Legacy hostel attendance, biometric device binding, passkey, and session routes."""

import json
import math
import random
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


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


def require_enrollment_window(student):
    backend = get_backend(None, _backend)
    if (
        student["biometric_status"] != "Enrollment Unlocked"
        or int(student["enroll_window_until"] or 0) < int(backend["time"].time())
    ):
        raise HTTPException(
            status_code=403,
            detail="Ask your Warden to unlock the 2-minute enrollment window first.",
        )


def verify_device_beacon(student, req, hostel):
    backend = get_backend(None, _backend)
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
    backend["verify_device_binding"](student, req.device_binding_token)
    expected_beacon = json.loads(hostel["wing_beacons_json"] or "{}").get(student["wing"])
    if not expected_beacon:
        raise HTTPException(status_code=409, detail=f"Your Warden has not configured the {student['wing']} beacon yet.")
    if req.wing_beacon_id != expected_beacon:
        raise HTTPException(status_code=403, detail="The detected beacon does not match your assigned hostel wing.")
    if not backend["is_valid_vidyut_beacon_id"](req.wing_beacon_id):
        raise HTTPException(status_code=403, detail="The beacon identity is not a valid Vidyut beacon.")
    wing_id = req.wing_beacon_id.split("-", 2)[1]
    secret = backend["BEACON_HMAC_SECRETS"].get(wing_id)
    if not isinstance(secret, str) or not secret:
        raise HTTPException(status_code=403, detail="The beacon is not registered for this wing.")
    now_time = backend["time"].time()
    hmac_mod = backend["hmac"]
    sha256 = backend["hashlib"].sha256
    valid_name = any(hmac_mod.compare_digest(
        req.wing_beacon_id.rsplit("-", 1)[-1].lower(),
        hmac_mod.new(secret.encode("utf-8"), f"{wing_id}:{slot}".encode("utf-8"), sha256).hexdigest()[:8].lower(),
    ) for slot in (int(now_time // 600) - 1, int(now_time // 600), int(now_time // 600) + 1))
    payload = req.raw_rotating_payload_hex.strip().lower()
    if payload and (len(payload) not in (8, 16) or not re.fullmatch(r"[0-9a-f]+", payload)):
        raise HTTPException(status_code=400, detail="The rotating beacon payload must be 4 or 8 bytes of hexadecimal data.")
    valid_payload = not payload or any(hmac_mod.compare_digest(
        payload,
        hmac_mod.new(secret.encode("utf-8"), str(slot).encode("ascii"), sha256).hexdigest()[:len(payload)],
    ) for slot in (int(now_time // 60) - 1, int(now_time // 60), int(now_time // 60) + 1))
    if not valid_name or not valid_payload:
        raise HTTPException(status_code=403, detail="The beacon signature is invalid or expired.")
    if req.simulated:
        if backend["IS_PRODUCTION"]:
            raise HTTPException(status_code=403, detail="Simulated attendance is disabled in production.")
        conn = backend["get_conn"]()
        try:
            override = backend["db_fetchone"](
                conn,
                """
                SELECT 1 FROM warden_test_overrides
                WHERE college_id = ? AND UPPER(student_id) = ? AND LOWER(wing) = LOWER(?)
                  AND expires_at > ?
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper(), student["wing"],
                 datetime.now(timezone.utc).isoformat()),
            )
        finally:
            conn.close()
        if not override:
            raise HTTPException(status_code=403, detail="Test mode requires an active Warden override for this student.")


def verify_device_signature(student, req):
    backend = get_backend(None, _backend)
    if not student["device_public_key"]:
        raise HTTPException(status_code=401, detail="This device has no registered hardware signing key.")
    if abs(int(backend["time"].time()) - req.signed_timestamp) > 30:
        raise HTTPException(status_code=401, detail="The device attendance signature has expired.")
    canonical = json.dumps({
        "student_id": student["user_id"].upper(),
        "timestamp": req.signed_timestamp,
        "challenge_nonce": req.challenge_nonce,
        "beacon_payload": req.raw_rotating_payload_hex.lower(),
        "embedding": req.embedding,
    }, sort_keys=True, separators=(",", ":"))
    b64 = backend["base64"]
    try:
        public_key = backend["serialization"].load_der_public_key(b64.b64decode(student["device_public_key"]))
        signature = b64.b64decode(req.signature, validate=True)
        public_key.verify(
            signature,
            canonical.encode("utf-8"),
            backend["ec"].ECDSA(backend["hashes"].SHA256()),
        )
    except (ValueError, TypeError, b64.binascii.Error, backend["InvalidSignature"]) as error:
        raise HTTPException(status_code=401, detail="The device attendance signature is invalid.") from error


def attendance_beacon_challenge_purpose(student, req, attendance_date: str) -> str:
    backend = get_backend(None, _backend)
    challenge_context = {
        "college_id": backend["ACTIVE_COLLEGE_ID"].get(),
        "student_id": student["user_id"].upper(),
        "date": attendance_date,
        "biometric_cred_id": req.biometric_cred_id,
        "device_hardware_id": req.device_hardware_id,
        "wing_beacon_id": req.wing_beacon_id,
        "rssi": req.rssi,
        "simulated": req.simulated,
    }
    digest = backend["hashlib"].sha256(
        json.dumps(challenge_context, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return f"beacon-attendance:{attendance_date}:{digest}"


@router.get("/api/attendance/biometric-status")
def get_student_biometric_status(request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their biometric enrollment status.")
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"])
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        model_version = backend["FACE_EMBEDDING_MODEL_VERSION"]
        return {
            "biometric_status": student["biometric_status"],
            "biometric_cred_id": student["biometric_cred_id"],
            "enroll_window_until": int(student["enroll_window_until"] or 0),
            "face_enrolled": bool(
                student["face_reference_encrypted"]
                and student["face_embedding_encrypted"]
                and student["face_embedding_model"] == model_version
            ),
            "embedding_enrolled": bool(
                student["face_embedding_encrypted"]
                and student["face_embedding_model"] == model_version
            ),
        }
    finally:
        conn.close()


@router.post("/api/warden/unlock-biometric")
@router.post("/api/onboarding/unlock-biometric")
def unlock_student_biometric(req: BiometricUnlockReq, request: Request):
    backend = get_backend(request, _backend)
    onboarding_staff = request.state.user
    if onboarding_staff.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Only Student Onboarding Staff can unlock device enrollment.")
    student_id = req.student_id.strip().upper()
    if not student_id or len(student_id) > 64:
        raise HTTPException(status_code=400, detail="Enter a valid student account ID.")
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, student_id, for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        until = int(backend["time"].time()) + 120
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        backend["db_exec"](
            conn,
            "DELETE FROM attendance_v2_student_devices WHERE college_id = ? AND UPPER(student_id) = ?",
            (college_id, student_id),
        )
        if student["biometric_cred_id"]:
            backend["db_exec"](
                conn,
                "DELETE FROM webauthn_credentials "
                "WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?",
                (college_id, student["biometric_cred_id"], student_id),
            )
        backend["db_exec"](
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
                college_id,
                student["user_id"],
                onboarding_staff["user_id"],
                datetime.fromtimestamp(until, timezone.utc).isoformat(),
            ),
        )
        backend["db_exec"](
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
            (until, college_id, student_id),
        )
        conn.commit()
        backend["invalidate_user_cache"](student_id)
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


@router.post("/api/biometric/register")
def register_device_binding(req: DeviceBindingRegisterReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register a device binding.")
    if req.consent_confirmed is not True:
        raise HTTPException(status_code=400, detail="Confirm face verification consent before enrolling.")
    token = req.device_binding_token.strip().lower()
    if not re.fullmatch(r"[a-f0-9]{64}", token):
        raise HTTPException(status_code=400, detail="The device binding token must be a 256-bit hexadecimal token.")
    token_hash = backend["hashlib"].sha256(token.encode("ascii")).hexdigest()
    b64 = backend["base64"]
    try:
        public_key = backend["serialization"].load_der_public_key(b64.b64decode(req.device_public_key))
    except (ValueError, TypeError, b64.binascii.Error) as error:
        raise HTTPException(status_code=400, detail="The device public key is invalid.") from error
    if not isinstance(public_key, backend["ec"].EllipticCurvePublicKey) or public_key.curve.name != "secp256r1":
        raise HTTPException(status_code=400, detail="Only a P-256 device public key is supported.")
    encrypted_reference = backend["_encrypt_face_reference"](req.reference_image_base64)
    encrypted_embedding = backend["_compute_enrollment_embedding"](req.embedding_image_base64)
    req.reference_image_base64 = ""
    req.embedding_image_base64 = ""
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        backend["db_exec"](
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
                backend["FACE_EMBEDDING_MODEL_VERSION"],
                req.device_public_key,
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
                college_id,
                account["user_id"].upper(),
                int(backend["time"].time()),
            ),
        )
        conn.commit()
        backend["invalidate_user_cache"](account["user_id"])
        r2_storage = backend["r2_storage"]
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{college_id}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                backend["logger"].warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
        return {
            "success": True,
            "biometric_status": "Locked",
            "enroll_window_until": 0,
            "device_binding_ready": True,
            "face_enrolled": True,
            "embedding_enrolled": True,
        }
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This device binding is already registered to another student.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.delete("/api/biometric/revoke-and-delete")
def revoke_and_delete_biometric(request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can withdraw their biometric consent.")
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        deleted_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        backend["db_exec"](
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
            (deleted_at, college_id, account["user_id"].upper()),
        )
        conn.commit()
        backend["invalidate_user_cache"](account["user_id"])
        r2_storage = backend["r2_storage"]
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{college_id}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                backend["logger"].warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
        return {"success": True, "biometric_status": "Not Enrolled", "consent_withdrawn_at": deleted_at}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/attendance/enroll-biometric/options")
def biometric_enrollment_options(request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can enroll a device passkey.")
    origin, rp_id = backend["expected_webauthn_origin"](request)
    del origin
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        options = backend["generate_registration_options"](
            rp_id=rp_id,
            rp_name=request.state.tenant["college_name"],
            user_name=account.get("email") or account["user_id"],
            user_id=backend["hashlib"].sha256(
                f"{request.state.college_id}:{account['user_id'].upper()}".encode()
            ).digest(),
            user_display_name=account.get("full_name") or account["user_id"],
            authenticator_selection=backend["AuthenticatorSelectionCriteria"](
                authenticator_attachment=backend["AuthenticatorAttachment"].PLATFORM,
                resident_key=backend["ResidentKeyRequirement"].PREFERRED,
                user_verification=backend["UserVerificationRequirement"].REQUIRED,
            ),
        )
        challenge_id = backend["create_webauthn_challenge"](
            conn, account["user_id"], "biometric_enrollment", options.challenge
        )
        conn.commit()
        return {
            "challenge_id": challenge_id,
            "options": json.loads(backend["options_to_json"](options)),
        }
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/attendance/enroll-biometric")
def enroll_student_biometric(req: BiometricEnrollReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can enroll a device passkey.")
    origin, rp_id = backend["expected_webauthn_origin"](request, for_credential_verification=True)
    hardware_id = req.device_hardware_id.strip()
    if not re.fullmatch(r"[A-Za-z0-9._:-]{16,128}", hardware_id):
        raise HTTPException(status_code=400, detail="This browser has an invalid device binding. Refresh and try again.")
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        require_enrollment_window(student)
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        challenge = backend["db_exec"](
            conn,
            """
            SELECT * FROM webauthn_challenges
            WHERE college_id = ? AND challenge_id = ? AND UPPER(user_id) = ?
              AND purpose = 'biometric_enrollment' AND expires_at > ?
            """,
            (college_id, req.challenge_id, account["user_id"].upper(), now),
        ).fetchone()
        if not challenge:
            raise HTTPException(status_code=400, detail="Passkey enrollment challenge is missing or expired. Ask your Warden to unlock enrollment again.")
        try:
            verified = backend["verify_registration_response"](
                credential=req.credential,
                expected_challenge=backend["base64url_to_bytes"](challenge["challenge"]),
                expected_rp_id=rp_id,
                expected_origin=origin,
                require_user_verification=True,
            )
        except (backend["WebAuthnException"], ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail="Device passkey enrollment could not be verified.") from error
        if not verified.user_verified:
            raise HTTPException(status_code=403, detail="Your device did not verify your identity.")
        credential_id = backend["bytes_to_base64url"](verified.credential_id)
        if req.biometric_cred_id and req.biometric_cred_id != credential_id:
            raise HTTPException(status_code=400, detail="The submitted credential does not match the verified device passkey.")
        existing = backend["db_exec"](
            conn,
            "SELECT user_id FROM webauthn_credentials WHERE college_id = ? AND credential_id = ?",
            (college_id, credential_id),
        ).fetchone()
        if existing and existing["user_id"].upper() != account["user_id"].upper():
            raise HTTPException(status_code=409, detail="This device passkey is already assigned to another account.")
        transports = req.credential.get("response", {}).get("transports", [])
        transports = [item for item in transports if item in {"ble", "internal", "nfc", "usb", "hybrid"}]
        backend["db_exec"](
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
                college_id,
                credential_id,
                account["user_id"],
                backend["bytes_to_base64url"](verified.credential_public_key),
                verified.sign_count,
                json.dumps(transports),
                now,
            ),
        )
        updated = backend["db_exec"](
            conn,
            """
            UPDATE users
            SET biometric_status = 'Locked', biometric_cred_id = ?,
                device_hardware_id = ?, enroll_window_until = 0
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
              AND biometric_status = 'Enrollment Unlocked' AND enroll_window_until >= ?
            """,
            (credential_id, hardware_id, college_id, account["user_id"].upper(), int(backend["time"].time())),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=403, detail="Enrollment window expired. Ask your Warden to unlock it again.")
        backend["db_exec"](
            conn,
            "DELETE FROM webauthn_challenges WHERE college_id = ? AND challenge_id = ?",
            (college_id, req.challenge_id),
        )
        conn.commit()
        backend["invalidate_user_cache"](account["user_id"])
        r2_storage = backend["r2_storage"]
        if r2_storage.is_r2_configured():
            try:
                r2_storage.upload_object(
                    f"{college_id}/student_photos/{account['user_id'].upper()}.enc",
                    encrypted_reference.encode("ascii"),
                    content_type="application/octet-stream",
                )
            except Exception as r2_err:
                backend["logger"].warning("R2 mirror upload for student biometric photo failed: %s", r2_err)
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


@router.post("/api/attendance/mark/options")
def attendance_beacon_mark_options(req: AttendanceBeaconOptionsReq, request: Request):
    del req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@router.get("/api/attendance/challenge")
def attendance_challenge(request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can request an attendance challenge.")
    nonce = secrets.token_urlsafe(32)
    colors = [random.choice(["#00FFFF", "#FFBF00", "#FF00FF", "#00FF66"]), random.choice(["#FFBF00", "#00FFFF", "#3366FF", "#FF3366"])]
    while colors[1] == colors[0]:
        colors[1] = random.choice(["#00FFFF", "#FFBF00", "#FF00FF", "#00FF66", "#3366FF", "#FF3366"])
    gesture = random.choice(["TILT_LEFT", "TILT_RIGHT", "NOD"])
    expires_at = datetime.now(timezone.utc) + timedelta(seconds=30)
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        backend["db_exec"](
            conn,
            "DELETE FROM attendance_challenges WHERE college_id = ? AND (expires_at <= ? OR consumed_at <> '')",
            (college_id, datetime.now(timezone.utc).isoformat()),
        )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_challenges
                (college_id, nonce, student_id, colors_json, gesture, expires_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (college_id, nonce, account["user_id"].upper(), json.dumps(colors), gesture, expires_at.isoformat(timespec="seconds")),
        )
        conn.commit()
        return {"challenge_nonce": nonce, "colors": colors, "gesture": gesture, "expires_at": expires_at.isoformat()}
    finally:
        conn.close()


@router.post("/api/attendance/mark")
def mark_beacon_attendance(req: DeviceBeaconMarkReq, request: Request):
    del req, request
    raise HTTPException(
        status_code=410,
        detail="Client-only attendance checks are disabled. Use server-side face verification.",
    )


@router.post("/api/attendance/verify-identity")
def verify_identity_and_mark_attendance(req: DeviceBeaconMarkReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can mark attendance.")
    conn = backend["get_conn"]()
    try:
        student = backend["student_biometric_record"](conn, account["user_id"], for_update=True)
        if not student:
            raise HTTPException(status_code=404, detail="Student record not found.")
        hostel = backend["attendance_config_for_hostel"](student["hostel_block"] or "")
        if not hostel:
            raise HTTPException(status_code=404, detail="Your hostel does not have attendance settings.")
        verify_device_beacon(student, req, hostel)
        if student["face_embedding_model"] != backend["FACE_EMBEDDING_MODEL_VERSION"]:
            raise HTTPException(
                status_code=409,
                detail="Face enrollment must be refreshed for the current model. Ask your Warden to unlock enrollment.",
            )
        if not student["face_embedding_encrypted"]:
            raise HTTPException(status_code=403, detail="Enroll face verification during the Warden-authorized setup window.")
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        challenge = backend["db_fetchone"](
            conn,
            """SELECT colors_json, gesture, expires_at FROM attendance_challenges
               WHERE college_id = ? AND nonce = ? AND UPPER(student_id) = ?
                 AND consumed_at = ''""",
            (college_id, req.challenge_nonce, student["user_id"].upper()),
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
        attendance_date = backend["attendance_window_date"](hostel, request.state.tenant["timezone"])
        now_utc = datetime.now(timezone.utc).isoformat(timespec="seconds")
        session = backend["db_exec"](
            conn,
            """
            SELECT session_id FROM attendance_sessions
            WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
              AND session_date = ? AND status = 'Open' AND closes_at > ?
            ORDER BY started_at DESC LIMIT 1
            """,
            (college_id, student["hostel_block"], attendance_date, now_utc),
        ).fetchone()
        if not session:
            raise HTTPException(status_code=409, detail="Your Warden has not started an active roll call for this hostel.")
        identity_verified = backend["_verify_embedding"](req.embedding, student["face_embedding_encrypted"])
        if not identity_verified:
            raise HTTPException(
                status_code=401,
                detail="Biometric 3D Mesh Mismatch: Face does not match enrolled resident",
            )
        local_now = datetime.now(timezone.utc).astimezone(backend["ZoneInfo"](request.state.tenant["timezone"]))
        log_id = f"AL-{uuid.uuid4().hex[:16].upper()}"
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_records
                (college_id, record_id, session_id, student_id, status, method, marked_at)
            VALUES (?, ?, ?, ?, 'Present', 'BLE + server-side Facenet verification', ?)
            """,
            (
                college_id,
                f"AR-{uuid.uuid4().hex[:16].upper()}",
                session["session_id"],
                student["user_id"],
                local_now.isoformat(timespec="seconds"),
            ),
        )
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_logs
                (college_id, log_id, student_id, student_name, hostel_block, wing, room,
                 date, time, status, wing_beacon_id, rssi, verified_method)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Present (Server Face Verification + Beacon)', ?, ?, 'device_token_ble_facenet_server')
            """,
            (
                college_id,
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
        backend["db_exec"](
            conn,
            "UPDATE attendance_challenges SET consumed_at = ? WHERE college_id = ? AND nonce = ?",
            (now_utc, college_id, req.challenge_nonce),
        )
        conn.commit()
        return {
            "success": True,
            "attendance_log": {
                "college_id": college_id,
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Today's attendance has already been recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/attendance/passkeys/register/options")
def passkey_registration_options(request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register attendance passkeys.")
    origin, rp_id = backend["expected_webauthn_origin"](request)
    del origin
    conn = backend["get_conn"]()
    try:
        options = backend["generate_registration_options"](
            rp_id=rp_id,
            rp_name=request.state.tenant["college_name"],
            user_name=student.get("email") or student["user_id"],
            user_id=backend["hashlib"].sha256(
                f"{request.state.college_id}:{student['user_id'].upper()}".encode()
            ).digest(),
            user_display_name=student.get("full_name") or student["user_id"],
            authenticator_selection=backend["AuthenticatorSelectionCriteria"](
                resident_key=backend["ResidentKeyRequirement"].PREFERRED,
                user_verification=backend["UserVerificationRequirement"].REQUIRED,
            ),
        )
        challenge_id = backend["create_webauthn_challenge"](conn, student["user_id"], "registration", options.challenge)
        conn.commit()
        return {"challenge_id": challenge_id, "options": json.loads(backend["options_to_json"](options))}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/attendance/passkeys/register/verify")
def passkey_registration_verify(req: WebAuthnChallengeReq, request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can register attendance passkeys.")
    origin, rp_id = backend["expected_webauthn_origin"](request, for_credential_verification=True)
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        challenge = backend["db_exec"](
            conn,
            """
            SELECT * FROM webauthn_challenges
            WHERE college_id = ? AND challenge_id = ? AND UPPER(user_id) = ? AND purpose = 'registration' AND expires_at > ?
            """,
            (
                college_id,
                req.challenge_id,
                student["user_id"].upper(),
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        ).fetchone()
        if not challenge:
            raise HTTPException(status_code=400, detail="Passkey challenge is missing or expired. Please try again.")
        try:
            verified = backend["verify_registration_response"](
                credential=req.credential,
                expected_challenge=backend["base64url_to_bytes"](challenge["challenge"]),
                expected_rp_id=rp_id,
                expected_origin=origin,
                require_user_verification=True,
            )
        except (backend["WebAuthnException"], ValueError, TypeError) as error:
            raise HTTPException(status_code=400, detail="Passkey registration could not be verified.") from error
        if not verified.user_verified:
            raise HTTPException(status_code=403, detail="Your device did not verify your identity.")
        credential_id = backend["bytes_to_base64url"](verified.credential_id)
        existing = backend["db_exec"](
            conn,
            "SELECT user_id FROM webauthn_credentials WHERE college_id = ? AND credential_id = ?",
            (college_id, credential_id),
        ).fetchone()
        if existing and existing["user_id"].upper() != student["user_id"].upper():
            raise HTTPException(status_code=409, detail="This passkey is already registered to another account.")
        transports = req.credential.get("response", {}).get("transports", [])
        transports = [item for item in transports if item in {"ble", "internal", "nfc", "usb", "hybrid"}]
        backend["db_exec"](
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
                college_id,
                credential_id,
                student["user_id"],
                backend["bytes_to_base64url"](verified.credential_public_key),
                verified.sign_count,
                json.dumps(transports),
                datetime.now(timezone.utc).isoformat(timespec="seconds"),
            ),
        )
        backend["db_exec"](
            conn,
            "DELETE FROM webauthn_challenges WHERE college_id = ? AND challenge_id = ?",
            (college_id, req.challenge_id),
        )
        conn.commit()
        return {"success": True, "credential_id": credential_id}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/attendance/passkeys")
def list_attendance_passkeys(request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can manage attendance passkeys.")
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT credential_id, transports, created_at
            FROM webauthn_credentials WHERE college_id = ? AND UPPER(user_id) = ?
            ORDER BY created_at DESC
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchall()
        return {"passkeys": [dict(row) for row in rows]}
    finally:
        conn.close()


@router.delete("/api/attendance/passkeys/{credential_id}")
def delete_attendance_passkey(credential_id: str, request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can manage attendance passkeys.")
    conn = backend["get_conn"]()
    try:
        result = backend["db_exec"](
            conn,
            "DELETE FROM webauthn_credentials WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), credential_id, student["user_id"].upper()),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Passkey not found.")
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@router.post("/api/attendance/sessions")
def start_attendance_session(req: AttendanceStartReq, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    hostel_block = (req.hostel_block or warden.get("hostel_block") or "").strip()
    if not hostel_block or hostel_block.casefold() == "all":
        raise HTTPException(status_code=400, detail="Choose a specific hostel for roll call.")
    backend["check_warden_hostel"](warden, hostel_block)
    zone = backend["ZoneInfo"](request.state.tenant["timezone"])
    now = datetime.now(timezone.utc)
    local_now = now.astimezone(zone)

    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        hostel = backend["db_exec"](
            conn,
            """
            SELECT name, attendance_start_time, attendance_end_time, geofence_latitude,
                   geofence_longitude, geofence_radius_m, geofence_max_accuracy_m
            FROM hostels
            WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)
            """,
            (college_id, hostel_block),
        ).fetchone()
        if not hostel:
            raise HTTPException(status_code=404, detail="This hostel is not configured for the college.")
        start_time = backend["parse_clock_time"](hostel["attendance_start_time"], "attendance start time")
        end_time = backend["parse_clock_time"](hostel["attendance_end_time"], "attendance end time")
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
        students = backend["db_exec"](
            conn,
            "SELECT COUNT(*) AS count FROM users WHERE college_id = ? AND role = 'Student' AND LOWER(hostel_block) = LOWER(?)",
            (college_id, hostel["name"]),
        ).fetchone()
        if not students or students["count"] == 0:
            raise HTTPException(status_code=409, detail="There are no student residents assigned to this hostel.")
        session_id = f"AS-{uuid.uuid4().hex[:16].upper()}"
        normalized_hostel = hostel["name"].strip().casefold()
        local_date = window_date.isoformat()
        backend["db_exec"](
            conn,
            """
            INSERT INTO attendance_sessions
                (college_id, session_id, hostel_block, hostel_key, session_date, started_by,
                 started_at, closes_at, session_secret, status, geofence_latitude,
                 geofence_longitude, geofence_radius_m, geofence_max_accuracy_m)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, ?)
            """,
            (
                college_id,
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
        row = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?",
            (college_id, session_id),
        ).fetchone()
        return {"success": True, "session": backend["sanitized_attendance_session"](row), "resident_count": students["count"]}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/attendance/sessions")
def list_attendance_sessions(request: Request, hostel_block: Optional[str] = Query(default=None)):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    selected_hostel = (hostel_block or account.get("hostel_block") or "").strip()
    if account["role"] == "Warden":
        selected_hostel = account.get("hostel_block", "")
    backend["close_expired_attendance_sessions"]()
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        if selected_hostel and selected_hostel.casefold() != "all":
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM attendance_sessions WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) ORDER BY started_at DESC LIMIT 50",
                (college_id, selected_hostel),
            ).fetchall()
        else:
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM attendance_sessions WHERE college_id = ? ORDER BY started_at DESC LIMIT 100",
                (college_id,),
            ).fetchall()
        return {"sessions": [backend["sanitized_attendance_session"](row) for row in rows]}
    finally:
        conn.close()


@router.get("/api/attendance/sessions/{session_id}/qr")
def get_attendance_session_qr(session_id: str, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), session_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        backend["check_warden_hostel"](warden, row["hostel_block"])
        if row["status"] != "Open":
            raise HTTPException(status_code=409, detail="This roll call is closed.")
        now = datetime.now(timezone.utc)
        code = backend["attendance_qr_code"](session_id, row["session_secret"], now)
        origin, _ = backend["expected_webauthn_origin"](request)
        return {
            "code": code,
            "url": f"{origin}/?attendance={code}",
            "rotates_in_seconds": 30 - int(now.timestamp()) % 30,
            "closes_at": row["closes_at"],
        }
    finally:
        conn.close()


@router.get("/api/attendance/sessions/{session_id}")
def get_attendance_session(session_id: str, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    backend["close_expired_attendance_sessions"]()
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        session = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?",
            (college_id, session_id),
        ).fetchone()
        if not session:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        backend["check_warden_hostel"](warden, session["hostel_block"])
        rows = backend["db_exec"](
            conn,
            """
            SELECT ar.student_id, u.full_name, ar.status, ar.method, ar.marked_at, ar.exception_reason
            FROM attendance_records ar
            LEFT JOIN users u ON u.college_id = ar.college_id AND UPPER(u.user_id) = UPPER(ar.student_id)
            WHERE ar.college_id = ? AND ar.session_id = ?
            ORDER BY LOWER(COALESCE(u.full_name, ar.student_id))
            """,
            (college_id, session_id),
        ).fetchall()
        return {"session": backend["sanitized_attendance_session"](session), "records": [dict(row) for row in rows]}
    finally:
        conn.close()


@router.post("/api/attendance/sessions/{session_id}/mark/options")
def attendance_mark_options(session_id: str, req: AttendanceOptionsReq, request: Request):
    del session_id, req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@router.post("/api/attendance/sessions/{session_id}/mark")
def mark_attendance(session_id: str, req: WebAuthnChallengeReq, request: Request):
    del session_id, req, request
    raise HTTPException(status_code=410, detail="Passkey attendance is disabled. Use server-side face verification.")


@router.post("/api/attendance/exceptions")
def record_attendance_exception(req: AttendanceExceptionReq, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    reason = req.reason.strip()
    status = req.status.strip().title()
    if not reason or len(reason) > 500:
        raise HTTPException(status_code=400, detail="Provide a reason of 1 to 500 characters.")
    if status not in {"Present", "Absent", "Excused"}:
        raise HTTPException(status_code=400, detail="Status must be Present, Absent, or Excused.")
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        session = backend["db_exec"](
            conn,
            "SELECT * FROM attendance_sessions WHERE college_id = ? AND session_id = ?",
            (college_id, req.session_id),
        ).fetchone()
        if not session:
            raise HTTPException(status_code=404, detail="Roll call session not found.")
        backend["check_warden_hostel"](warden, session["hostel_block"])
        student_row = backend["db_exec"](
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student' AND LOWER(hostel_block) = LOWER(?)",
            (college_id, req.student_id.upper(), session["hostel_block"]),
        ).fetchone()
        if not student_row:
            raise HTTPException(status_code=404, detail="Student is not assigned to this hostel.")
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        backend["db_exec"](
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
                college_id,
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


@router.get("/api/attendance/mine")
def my_attendance(request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their attendance.")
    backend["close_expired_attendance_sessions"]()
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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
            (student["user_id"].upper(), backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
        ).fetchall()
        return {"attendance": [dict(row) for row in rows]}
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
