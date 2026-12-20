"""Hostel config, public tenant info, digital leave, and gate outpass routes."""

import json
import re
import secrets
import uuid
from datetime import datetime, time as datetime_time, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, FastAPI, HTTPException, Query, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


class AttendanceConfigReq(BaseModel):
    start_time: str
    end_time: str
    wing_beacons: Optional[Dict[str, str]] = None
    test_mode: Optional[bool] = None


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


def validate_pass_times(pass_type: str, departure_at: datetime, return_at: datetime, tenant_timezone: str):
    backend = get_backend(None, _backend)
    now = datetime.now(timezone.utc)
    if departure_at <= now or return_at <= departure_at:
        raise HTTPException(status_code=400, detail="Choose a future departure and a later return time.")
    if pass_type == "day":
        local_zone = backend["ZoneInfo"](tenant_timezone)
        if departure_at.astimezone(local_zone).date() != return_at.astimezone(local_zone).date():
            raise HTTPException(status_code=400, detail="A day outpass must depart and return on the same college-local date.")
    elif pass_type == "outstation":
        if return_at - departure_at > timedelta(days=30):
            raise HTTPException(status_code=400, detail="Outstation outpasses cannot exceed 30 days.")
    else:
        raise HTTPException(status_code=400, detail="Choose Day or Outstation.")


def build_signed_outpass_qr_payload(pass_row) -> Dict[str, str]:
    backend = get_backend(None, _backend)
    pass_id = str(pass_row["pass_id"] or "")
    roll_no = str(pass_row["student_id"] or "").strip().upper()
    valid_until = str(pass_row["return_at"] or "")
    secret = str(pass_row["qr_secret"] or "") or backend["AUTH_SECRET"]
    canonical = f"{pass_id}|{roll_no}|{valid_until}"
    sig = backend["hmac"].new(
        secret.encode("utf-8"),
        canonical.encode("utf-8"),
        backend["hashlib"].sha256,
    ).hexdigest()
    return {
        "pass_id": pass_id,
        "roll_no": roll_no,
        "valid_until": valid_until,
        "sig": sig,
    }


def verify_signed_outpass_qr_payload(pass_row, payload_or_code: Any, now: Optional[datetime] = None) -> bool:
    backend = get_backend(None, _backend)
    current = now or datetime.now(timezone.utc)
    if isinstance(payload_or_code, str):
        raw_text = payload_or_code.strip()
        if raw_text.startswith("{"):
            try:
                payload_or_code = json.loads(raw_text)
            except json.JSONDecodeError:
                return False
        else:
            return backend["verify_pass_qr_code"](pass_row, raw_text, current)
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
        expiry = backend["parse_aware_datetime"](valid_until, "valid_until")
    except HTTPException:
        return False
    if current > expiry:
        return False
    expected = build_signed_outpass_qr_payload(pass_row)["sig"]
    return backend["hmac"].compare_digest(sig, expected)


def leave_return_challenge_purpose(leave_pass, request_body) -> str:
    backend = get_backend(None, _backend)
    challenge_context = {
        "college_id": backend["ACTIVE_COLLEGE_ID"].get(),
        "student_id": leave_pass["student_id"].upper(),
        "pass_id": leave_pass["pass_id"],
        "biometric_cred_id": request_body.biometric_cred_id,
        "device_hardware_id": request_body.device_hardware_id,
        "wing_beacon_id": request_body.wing_beacon_id,
        "rssi": request_body.rssi,
        "simulated": request_body.simulated,
    }
    digest = backend["hashlib"].sha256(
        json.dumps(challenge_context, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    return f"leave-return:{leave_pass['pass_id']}:{digest}"


def validate_leave_return_request(conn, request_body, request: Request, for_update: bool = False):
    backend = get_backend(request, _backend)
    account = request.state.user
    pass_suffix = " FOR UPDATE" if backend["USE_POSTGRES"] and for_update else ""
    leave_pass = backend["db_exec"](
        conn,
        f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{pass_suffix}",
        (backend["ACTIVE_COLLEGE_ID"].get(), request_body.pass_id),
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

    student = backend["student_biometric_record"](conn, account["user_id"], for_update=for_update)
    if not student:
        raise HTTPException(status_code=404, detail="Student profile not found.")
    if hasattr(request_body, "device_binding_token"):
        backend["verify_device_binding"](student, request_body.device_binding_token)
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

    hostel = backend["attendance_config_for_hostel"](student["hostel_block"] or "")
    if not hostel:
        raise HTTPException(status_code=404, detail="Your hostel does not have attendance settings.")
    if not student["wing"]:
        raise HTTPException(status_code=409, detail="Your Warden must assign your hostel wing before return verification.")
    expected_beacon = json.loads(hostel["wing_beacons_json"] or "{}").get(student["wing"])
    if not expected_beacon:
        raise HTTPException(status_code=409, detail=f"Your Warden has not configured the {student['wing']} beacon yet.")
    if request_body.wing_beacon_id != expected_beacon:
        raise HTTPException(status_code=403, detail="The detected beacon does not match your assigned hostel wing.")
    if not backend["is_valid_vidyut_beacon_id"](request_body.wing_beacon_id):
        raise HTTPException(status_code=403, detail="The beacon identity is not a valid Vidyut beacon.")
    wing_id = request_body.wing_beacon_id.split("-", 2)[1]
    secret = backend["BEACON_HMAC_SECRETS"].get(wing_id)
    now_time = backend["time"].time()
    hmac_mod = backend["hmac"]
    sha256 = backend["hashlib"].sha256
    if not isinstance(secret, str) or not any(
        hmac_mod.compare_digest(
            request_body.wing_beacon_id.rsplit("-", 1)[-1].lower(),
            hmac_mod.new(secret.encode(), f"{wing_id}:{slot}".encode(), sha256).hexdigest()[:8].lower(),
        )
        for slot in (int(now_time // 600) - 1, int(now_time // 600), int(now_time // 600) + 1)
    ):
        raise HTTPException(status_code=403, detail="The beacon signature is invalid or expired.")
    if request_body.simulated:
        raise HTTPException(status_code=403, detail="Simulated BLE return verification is not available to students.")
    zone = backend["ZoneInfo"](request.state.tenant["timezone"])
    if leave_pass["from_date"] and datetime.now(zone).date().isoformat() < leave_pass["from_date"]:
        raise HTTPException(status_code=403, detail="Return verification is not available before the approved leave starts.")
    return leave_pass, student


@router.get("/api/hostels")
def get_hostels():
    backend = get_backend(None, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT name FROM hostels WHERE enabled = 1 ORDER BY name",
        ).fetchall()
        if rows:
            return [row["name"] for row in rows]
        rows = backend["db_exec"](
            conn,
            "SELECT DISTINCT hostel_block AS name FROM users WHERE role = 'Warden' AND hostel_block IS NOT NULL AND hostel_block NOT IN ('', 'All') ORDER BY hostel_block",
        ).fetchall()
        return [row["name"] for row in rows]
    finally:
        conn.close()


@router.get("/api/tenant")
def get_public_tenant_config():
    backend = get_backend(None, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    cache_key = ("public_tenant", college_id)
    cached = backend["_HOT_READ_CACHE"].get(cache_key)
    if cached is not None:
        return cached
    tenant = backend["get_tenant_by_id"](college_id)
    if not tenant:
        raise HTTPException(status_code=404, detail="This college domain is not configured.")
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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
            fallback_rows = backend["db_exec"](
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
    backend["_HOT_READ_CACHE"].set(cache_key, payload, 15.0)
    return payload


@router.get("/api/hostels/config")
def get_hostel_config():
    backend = get_backend(None, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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


@router.get("/api/warden/attendance-config")
def get_warden_attendance_config(request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel attendance settings.")
    config = backend["attendance_config_for_hostel"](warden.get("hostel_block", ""))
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


@router.put("/api/warden/attendance-config")
def update_warden_attendance_config(req: AttendanceConfigReq, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel attendance settings.")
    if backend["IS_PRODUCTION"] and req.test_mode:
        raise HTTPException(status_code=403, detail="Test mode cannot be enabled in production.")
    start_time = backend["parse_clock_time"](req.start_time, "start time")
    end_time = backend["parse_clock_time"](req.end_time, "end time")
    if start_time == end_time:
        raise HTTPException(status_code=400, detail="Attendance start and end times must be different.")
    conn = backend["get_conn"]()
    try:
        backend["check_warden_hostel"](warden, warden.get("hostel_block", ""))
        hostel = backend["db_exec"](
            conn,
            "SELECT wings_json, wing_beacons_json, attendance_test_mode FROM hostels WHERE college_id = ? AND enabled = 1 AND LOWER(name) = LOWER(?)",
            (backend["ACTIVE_COLLEGE_ID"].get(), warden["hostel_block"].strip()),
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
        updated = backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(),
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


@router.post("/api/leave/apply")
def apply_digital_leave(req: LeaveApplyReq, request: Request):
    backend = get_backend(request, _backend)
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
    backend["parse_clock_time"](expected_return_time, "expected return time")
    zone = backend["ZoneInfo"](request.state.tenant["timezone"])
    today = datetime.now(zone).date()
    if from_date < today:
        raise HTTPException(status_code=400, detail="Leave cannot start on a date in the past.")

    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            """
            SELECT user_id, full_name, hostel_block, wing, room, phone, guardian_phone,
                   guardian_whatsapp_consent
            FROM users
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student_account["user_id"].upper()),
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
        backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(),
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
        row = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), pass_id),
        ).fetchone()
        return {"success": True, "leave_pass": backend["sanitized_pass"](row)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/leave/action")
def action_digital_leave(req: LeaveActionReq, request: Request):
    backend = get_backend(request, _backend)
    warden = request.state.user
    if warden.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    status = req.status.strip().casefold()
    if status not in {"approved", "rejected"}:
        raise HTTPException(status_code=400, detail="Choose Approved or Rejected.")
    remark = req.warden_remark.strip()
    if len(remark) > 500:
        raise HTTPException(status_code=400, detail="Warden remark cannot exceed 500 characters.")
    conn = backend["get_conn"]()
    try:
        suffix = " FOR UPDATE" if backend["USE_POSTGRES"] else ""
        leave_pass = backend["db_exec"](
            conn,
            f"""
            SELECT * FROM leave_passes
            WHERE college_id = ? AND pass_id = ?{suffix}
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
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
        updated = backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(),
                req.pass_id,
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=409, detail="This leave pass has already been reviewed.")
        if final_status == "Approved":
            student = backend["db_exec"](
                conn,
                """
                SELECT user_id, full_name, hostel_block, wing, room
                FROM users
                WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), leave_pass["student_id"].upper()),
            ).fetchone()
            if not student:
                raise HTTPException(status_code=404, detail="The student record for this pass no longer exists.")
            if leave_pass["from_date"] and leave_pass["to_date"]:
                first_date = datetime.strptime(leave_pass["from_date"], "%Y-%m-%d").date()
                last_date = datetime.strptime(leave_pass["to_date"], "%Y-%m-%d").date()
            else:
                zone = backend["ZoneInfo"](request.state.tenant["timezone"])
                first_date = backend["parse_aware_datetime"](leave_pass["departure_at"], "departure").astimezone(zone).date()
                last_date = backend["parse_aware_datetime"](leave_pass["return_at"], "return").astimezone(zone).date()
            if last_date < first_date or (last_date - first_date).days > 30:
                raise HTTPException(status_code=400, detail="The stored leave dates are invalid.")
            current_date = first_date
            while current_date <= last_date:
                date_text = current_date.isoformat()
                existing = backend["db_exec"](
                    conn,
                    """
                    SELECT log_id FROM attendance_logs
                    WHERE college_id = ? AND UPPER(student_id) = ? AND date = ?
                    LIMIT 1
                    """,
                    (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper(), date_text),
                ).fetchone()
                if existing:
                    backend["db_exec"](
                        conn,
                        """
                        UPDATE attendance_logs
                        SET status = 'On Approved Leave', verified_method = 'warden_approved_leave',
                            wing_beacon_id = '', rssi = NULL
                        WHERE college_id = ? AND log_id = ?
                        """,
                        (backend["ACTIVE_COLLEGE_ID"].get(), existing["log_id"]),
                    )
                else:
                    backend["db_exec"](
                        conn,
                        """
                        INSERT INTO attendance_logs
                            (college_id, log_id, student_id, student_name, hostel_block, wing, room,
                             date, time, status, wing_beacon_id, rssi, verified_method)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 'On Approved Leave', '', NULL, 'warden_approved_leave')
                        """,
                        (
                            backend["ACTIVE_COLLEGE_ID"].get(),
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
        row = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
        ).fetchone()
        backend["send_push_notification"](
            leave_pass["student_id"],
            f"Leave Pass {final_status}",
            f"Your leave pass ({req.pass_id}) has been {final_status.lower()}.",
            data={"type": "leave_pass", "pass_id": req.pass_id, "status": final_status},
            college_id=backend["ACTIVE_COLLEGE_ID"].get(),
        )
        return {"success": True, "leave_pass": backend["sanitized_pass"](row)}
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This leave pass was already reviewed.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/leave/mark-return/options")
def leave_return_options(req: LeaveReturnOptionsReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can confirm their return.")
    origin, rp_id = backend["expected_webauthn_origin"](request)
    del origin
    conn = backend["get_conn"]()
    try:
        leave_pass, student = validate_leave_return_request(conn, req, request)
        credential = backend["db_exec"](
            conn,
            """
            SELECT credential_id FROM webauthn_credentials
            WHERE college_id = ? AND credential_id = ? AND UPPER(user_id) = ?
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["biometric_cred_id"], account["user_id"].upper()),
        ).fetchone()
        if not credential:
            raise HTTPException(status_code=409, detail="Your locked device passkey is missing. Ask your Warden to unlock enrollment again.")
        options = backend["generate_authentication_options"](
            rp_id=rp_id,
            allow_credentials=[
                backend["PublicKeyCredentialDescriptor"](
                    id=backend["base64url_to_bytes"](credential["credential_id"])
                )
            ],
            user_verification=backend["UserVerificationRequirement"].REQUIRED,
        )
        challenge_id = backend["create_webauthn_challenge"](
            conn,
            account["user_id"],
            leave_return_challenge_purpose(leave_pass, req),
            options.challenge,
        )
        conn.commit()
        return {"challenge_id": challenge_id, "options": json.loads(backend["options_to_json"](options))}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/leave/mark-return")
def mark_leave_return(req: DeviceLeaveReturnReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can confirm their return.")
    conn = backend["get_conn"]()
    try:
        leave_pass, student = validate_leave_return_request(conn, req, request, for_update=True)
        if not student["face_reference_encrypted"] or not backend["_verify_face_image"](req.live_image_base64, student["face_reference_encrypted"]):
            raise HTTPException(status_code=403, detail="Server-side liveness and face verification failed.")
        req.live_image_base64 = ""

        zone = backend["ZoneInfo"](request.state.tenant["timezone"])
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
        updated = backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(),
                req.pass_id,
            ),
        )
        if updated.rowcount == 0:
            raise HTTPException(status_code=409, detail="This leave pass already has a verified return.")
        conn.commit()
        row = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
        ).fetchone()
        return {"success": True, "leave_pass": backend["sanitized_pass"](row)}
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This leave pass already has a verified return.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/outpasses")
def create_outpass(req: OutpassCreateReq, request: Request):
    backend = get_backend(request, _backend)
    student = request.state.user
    if student.get("role") != "Student":
        raise HTTPException(status_code=403, detail="Only students can request an outpass.")
    if len(req.destination.strip()) > 160 or len(req.purpose.strip()) > 500:
        raise HTTPException(status_code=400, detail="Destination or purpose is too long.")
    if not req.destination.strip() or not req.purpose.strip():
        raise HTTPException(status_code=400, detail="Destination and purpose are required.")
    tenant = request.state.tenant
    departure = backend["parse_aware_datetime"](req.departure_at, "departure")
    returned = backend["parse_aware_datetime"](req.return_at, "return")
    pass_type = req.pass_type.strip().lower()
    validate_pass_times(pass_type, departure, returned, tenant["timezone"])

    conn = backend["get_conn"]()
    try:
        profile = backend["db_exec"](
            conn,
            """
            SELECT hostel_block, guardian_phone, guardian_whatsapp_consent
            FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (backend["ACTIVE_COLLEGE_ID"].get(), student["user_id"].upper()),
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
        backend["db_exec"](
            conn,
            """
            INSERT INTO leave_passes
                (college_id, pass_id, student_id, hostel_block, pass_type, destination, purpose,
                 departure_at, return_at, status, qr_secret, parent_alert_status,
                 parent_phone, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(),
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
        row = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), pass_id),
        ).fetchone()
        return {"success": True, "outpass": backend["sanitized_pass"](row)}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/outpasses")
def list_outpasses(
    request: Request,
    status: Optional[str] = Query(default=None),
    student_id: Optional[str] = Query(default=None),
):
    backend = get_backend(request, _backend)
    account = request.state.user
    conn = backend["get_conn"]()
    try:
        if account["role"] == "Student":
            if student_id and student_id.strip().upper() != str(account["user_id"]).upper():
                raise HTTPException(status_code=403, detail="Students can only view their own outpasses.")
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM leave_passes WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC LIMIT 100",
                (backend["ACTIVE_COLLEGE_ID"].get(), account["user_id"].upper()),
            ).fetchall()
        elif account["role"] in {"Warden", "Dean"}:
            if account["role"] == "Warden":
                query = "SELECT * FROM leave_passes WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)"
                params = [backend["ACTIVE_COLLEGE_ID"].get(), account.get("hostel_block", "")]
            else:
                query = "SELECT * FROM leave_passes WHERE college_id = ?"
                params = [backend["ACTIVE_COLLEGE_ID"].get()]
            if status:
                if status.casefold() == "pending":
                    query += " AND status IN ('Pending', 'Pending Warden Approval')"
                else:
                    query += " AND LOWER(status) = LOWER(?)"
                    params.append(status)
            query += " ORDER BY created_at DESC LIMIT 200"
            rows = backend["db_exec"](conn, query, tuple(params)).fetchall()
        elif account["role"] == "Gate Security":
            rows = backend["db_exec"](
                conn,
                """
                SELECT * FROM leave_passes
                WHERE college_id = ? AND status = 'Approved' AND return_at >= ?
                ORDER BY departure_at ASC LIMIT 200
                """,
                (backend["ACTIVE_COLLEGE_ID"].get(), datetime.now(timezone.utc).isoformat(timespec="seconds")),
            ).fetchall()
        else:
            raise HTTPException(status_code=403, detail="You cannot view outpasses.")
        return {"outpasses": [backend["sanitized_pass"](row) for row in rows]}
    finally:
        conn.close()


@router.post("/api/outpasses/review")
def review_outpass(req: OutpassReviewReq, request: Request):
    backend = get_backend(request, _backend)
    reviewer = request.state.user
    if reviewer.get("role") not in {"Warden", "Dean"}:
        raise HTTPException(status_code=403, detail="Warden or Dean access is required.")
    decision = req.decision.strip().lower()
    if decision not in {"approve", "reject"}:
        raise HTTPException(status_code=400, detail="Decision must be approve or reject.")
    if len((req.remark or "").strip()) > 500:
        raise HTTPException(status_code=400, detail="Review remark is too long.")

    conn = backend["get_conn"]()
    try:
        suffix = " FOR UPDATE" if backend["USE_POSTGRES"] else ""
        outpass = backend["db_exec"](
            conn,
            f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}",
            (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
        ).fetchone()
        if not outpass:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if reviewer["role"] == "Warden" and outpass["hostel_block"].casefold() != str(reviewer.get("hostel_block", "")).casefold():
            raise HTTPException(status_code=403, detail="This outpass belongs to a different hostel.")
        if outpass["status"] not in {"Pending", "Pending Warden Approval"}:
            raise HTTPException(status_code=409, detail="This outpass has already been reviewed.")

        parse_aware = backend["parse_aware_datetime"]
        departure = parse_aware(req.departure_at, "departure") if req.departure_at else parse_aware(outpass["departure_at"], "departure")
        returned = parse_aware(req.return_at, "return") if req.return_at else parse_aware(outpass["return_at"], "return")
        if decision == "approve":
            validate_pass_times(outpass["pass_type"], departure, returned, request.state.tenant["timezone"])
        status = "Approved" if decision == "approve" else "Rejected"
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        updated = backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(),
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
            backend["db_exec"](
                conn,
                """
                INSERT INTO notification_outbox
                    (college_id, notification_id, user_id, channel, payload_json, status, attempts,
                     last_error, created_at, updated_at)
                VALUES (?, ?, ?, 'whatsapp', ?, 'queued', 0, '', ?, ?)
                """,
                (
                    backend["ACTIVE_COLLEGE_ID"].get(),
                    notification_id,
                    outpass["student_id"],
                    json.dumps(payload),
                    now,
                    now,
                ),
            )
            backend["db_exec"](
                conn,
                "UPDATE leave_passes SET parent_alert_status = 'queued' WHERE college_id = ? AND pass_id = ?",
                (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
            )
        elif decision == "reject" and outpass["parent_phone"]:
            backend["db_exec"](
                conn,
                "UPDATE leave_passes SET parent_alert_status = 'not_sent' WHERE college_id = ? AND pass_id = ?",
                (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
            )
        conn.commit()
        updated = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), req.pass_id),
        ).fetchone()
        backend["send_push_notification"](
            outpass["student_id"],
            f"Outpass {status}",
            f"Your gate outpass ({req.pass_id}) was {status.lower()}.",
            data={"type": "outpass", "pass_id": req.pass_id, "status": status},
            college_id=backend["ACTIVE_COLLEGE_ID"].get(),
        )
        return {"success": True, "outpass": backend["sanitized_pass"](updated)}
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This outpass was already reviewed.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.get("/api/outpasses/{pass_id}/qr")
def get_outpass_qr(pass_id: str, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only the student who owns the pass can access its QR.")
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), pass_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if account["role"] == "Student" and row["student_id"].upper() != account["user_id"].upper():
            raise HTTPException(status_code=403, detail="This outpass belongs to another student.")
        if row["leave_type"]:
            raise HTTPException(status_code=410, detail="Digital leave passes use the live visual approval card, not a QR code.")
        if row["status"] != "Approved":
            raise HTTPException(status_code=409, detail="Only approved outpasses have a QR code.")
        now = datetime.now(timezone.utc)
        departure = backend["parse_aware_datetime"](row["departure_at"], "departure")
        returned = backend["parse_aware_datetime"](row["return_at"], "return")
        if now < departure or now > returned:
            raise HTTPException(status_code=403, detail="The pass QR is available only during its approved validity window.")
        qr_payload = build_signed_outpass_qr_payload(row)
        return {
            "pass_id": row["pass_id"],
            "roll_no": qr_payload["roll_no"],
            "valid_until": qr_payload["valid_until"],
            "qr_payload": qr_payload,
            "code": backend["pass_qr_code"](row["pass_id"], row["qr_secret"], now),
            "rotates_in_seconds": 30 - int(now.timestamp()) % 30,
        }
    finally:
        conn.close()


@router.post("/api/hostel/passes/{pass_id}/scan")
def scan_hostel_pass(
    pass_id: str,
    request: Request,
    req: Optional[HostelPassScanReq] = Body(default=None),
):
    backend = get_backend(request, _backend)
    actor = backend["_require_roles"](request, "Warden", "Gate Security", "Dean")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        suffix = " FOR UPDATE" if backend["USE_POSTGRES"] else ""
        row = backend["db_exec"](
            conn,
            f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}",
            (college_id, pass_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Outpass not found.")
        if actor.get("role") == "Warden":
            backend["check_warden_hostel"](actor, row["hostel_block"])
        if str(row["status"] or "") in {"Closed", "Completed"} or (
            str(row["exit_scanned_at"] or "") and str(row["return_scanned_at"] or "")
        ):
            raise HTTPException(status_code=409, detail="This outpass is already closed after exit and return scans.")
        if str(row["status"] or "") != "Approved":
            raise HTTPException(status_code=409, detail="Only approved outpasses can be scanned at the gate.")

        now = datetime.now(timezone.utc)
        departure = backend["parse_aware_datetime"](row["departure_at"], "departure")
        returned = backend["parse_aware_datetime"](row["return_at"], "return")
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
            updated = backend["db_exec"](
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
            backend["db_exec"](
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
            updated = backend["db_exec"](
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
            backend["db_exec"](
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This gate scan was already recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.post("/api/outpasses/scan")
def scan_outpass(req: GateScanReq, request: Request):
    backend = get_backend(request, _backend)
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
    conn = backend["get_conn"]()
    try:
        suffix = " FOR UPDATE" if backend["USE_POSTGRES"] else ""
        row = backend["db_exec"](
            conn,
            f"SELECT * FROM leave_passes WHERE college_id = ? AND pass_id = ?{suffix}",
            (backend["ACTIVE_COLLEGE_ID"].get(), pass_id),
        ).fetchone()
        if not row or row["leave_type"] or row["status"] != "Approved" or not backend["verify_pass_qr_code"](row, req.code):
            raise HTTPException(status_code=403, detail="Outpass QR is invalid, expired, or not approved.")
        now = datetime.now(timezone.utc)
        if now < backend["parse_aware_datetime"](row["departure_at"], "departure") or now > backend["parse_aware_datetime"](row["return_at"], "return"):
            raise HTTPException(status_code=403, detail="This scan is outside the approved time window.")
        scans = backend["db_exec"](
            conn,
            "SELECT direction FROM pass_scans WHERE college_id = ? AND pass_id = ?",
            (backend["ACTIVE_COLLEGE_ID"].get(), pass_id),
        ).fetchall()
        scanned_directions = {scan["direction"] for scan in scans}
        if direction == "OUT" and scanned_directions:
            raise HTTPException(status_code=409, detail="This pass has already been scanned out.")
        if direction == "RETURN" and "OUT" not in scanned_directions:
            raise HTTPException(status_code=409, detail="The student must be scanned out before returning.")
        if direction == "RETURN" and "RETURN" in scanned_directions:
            raise HTTPException(status_code=409, detail="This pass has already been scanned back in.")
        backend["db_exec"](
            conn,
            """
            INSERT INTO pass_scans (college_id, scan_id, pass_id, student_id, direction, scanned_by, scanned_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                backend["ACTIVE_COLLEGE_ID"].get(),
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="This gate scan was already recorded.") from error
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
