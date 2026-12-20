"""Student onboarding, year rollover, student profile, and warden student roster routes."""

import asyncio
import csv
import io
import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, File, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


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


class StudentProfileChangeReq(BaseModel):
    hostel_block: Optional[str] = Field(default=None, max_length=160)
    room: Optional[str] = Field(default=None, max_length=40)
    wing: Optional[str] = Field(default=None, max_length=80)
    phone: Optional[str] = Field(default=None, max_length=40)


class ProfileRequestReviewReq(BaseModel):
    request_id: str = Field(min_length=1, max_length=64)
    decision: str = Field(min_length=1, max_length=20)
    remark: Optional[str] = Field(default="", max_length=500)


class AcademicYearRolloverReq(BaseModel):
    academic_year: str = Field(min_length=4, max_length=20)


def list_warden_profile_requests(conn, hostel_block: str):
    backend = get_backend(None, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    rows = backend["db_exec"](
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
        (college_id, college_id, hostel_block, hostel_block),
    ).fetchall()
    return [
        {**dict(row), "requested_changes": json.loads(row["requested_changes"] or "{}")}
        for row in rows
    ]


def _year_rollover_counts(conn, college_id: str) -> Dict[str, int]:
    backend = get_backend(None, _backend)
    rows = backend["db_exec"](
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


def _import_onboarding_students_sync(raw: bytes, college_id: str) -> dict:
    backend = get_backend(None, _backend)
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
    conn = backend["get_conn"]()
    accounts = []
    create_or_update = backend["_create_or_update_student_account"]
    pwd_prefix = backend["PASSWORD_HASH_PREFIX"]
    link_v2_student = backend["_link_attendance_v2_student"]
    try:
        existing_rows = backend["db_exec"](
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
                account = create_or_update(
                    conn,
                    values,
                    existing_by_uid=existing_by_uid,
                    link_v2=link_v2,
                )
                existing_by_uid[account["user_id"]] = {
                    "user_id": account["user_id"],
                    "role": "Student",
                    "password": pwd_prefix,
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
                link_v2_student(conn, acc["user_id"])
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("v2_class_groups", college_id))
        return {"success": True, "accounts": accounts}
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="A roll number is already in use; no CSV rows were imported.") from error
    finally:
        conn.close()


@router.get("/api/onboarding/students")
def list_onboarding_students(
    request: Request,
    q: str = "",
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        search = f"%{q.strip().upper()}%"
        rows = backend["db_exec"](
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
                backend["ACTIVE_COLLEGE_ID"].get(), search, search, search, search, search,
                search, search, search, limit, offset,
            ),
        ).fetchall()
        compute_roll_id = backend["compute_ble_roll_id"]
        pwd_prefix = backend["PASSWORD_HASH_PREFIX"]
        results = []
        for row in rows:
            roll_id = compute_roll_id(row["user_id"], row["ble_roll_id"])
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
                    "has_password": str(row["password"] or "").startswith(pwd_prefix),
                    "password_reset_required": bool(row["password_reset_required"]),
                }
            )
        return results
    finally:
        conn.close()


@router.get("/api/onboarding/year-rollover/preview")
def preview_onboarding_year_rollover(request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        history_rows = backend["db_exec"](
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
            "counts": backend["_year_rollover_counts"](conn, college_id),
            "history": history,
        }
    finally:
        conn.close()


@router.post("/api/onboarding/year-rollover")
def apply_onboarding_year_rollover(req: AcademicYearRolloverReq, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    academic_year = req.academic_year.strip().upper()
    if not academic_year:
        raise HTTPException(status_code=422, detail="Enter an academic year label.")
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT 1 FROM academic_year_rollovers WHERE college_id = ? AND academic_year = ?",
            (college_id, academic_year),
        ).fetchone()
        if existing:
            raise HTTPException(
                status_code=409,
                detail="A year rollover has already been completed for this academic year.",
            )

        counts = backend["_year_rollover_counts"](conn, college_id)
        backend["db_exec"](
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
        backend["db_exec"](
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(
            status_code=409,
            detail="A year rollover has already been completed for this academic year.",
        ) from error
    finally:
        conn.close()


@router.post("/api/onboarding/students")
def create_onboarding_student(req: StudentAccountCreateReq, request: Request):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        account = backend["_create_or_update_student_account"](conn, req.model_dump())
        conn.commit()
        return {"success": True, "account": account}
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That roll number is already in use.") from error
    finally:
        conn.close()


@router.post("/api/onboarding/students/csv")
@router.post("/api/dean/students/csv")
async def import_onboarding_students(request: Request, file: UploadFile = File(...)):
    if request.state.user.get("role") not in {"StudentOnboarding", "Dean"}:
        raise HTTPException(status_code=403, detail="Student Onboarding Staff or Dean access is required.")
    raw = await file.read(2_000_001)
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=413, detail="Student CSV must be no larger than 2 MB.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    return await asyncio.to_thread(backend["_import_onboarding_students_sync"], raw, college_id)


@router.put("/api/onboarding/students/{user_id}/password")
def reset_onboarding_student_password(user_id: str, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    backend = get_backend(request, _backend)
    student_id = backend["_validate_account_id"](user_id, "student roll number")
    temporary_password = backend["generate_temporary_password"]()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        result = backend["db_exec"](
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (backend["hash_temporary_password"](temporary_password), college_id, student_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="Student account not found.")
        student = backend["db_exec"](
            conn,
            "SELECT full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, student_id),
        ).fetchone()
        conn.commit()
        backend["invalidate_user_cache"](student_id)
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


@router.get("/api/onboarding/password-reset-requests")
def list_onboarding_password_reset_requests(request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/api/onboarding/password-reset-requests/{request_id}/issue")
def issue_requested_student_password(request_id: str, request: Request):
    if request.state.user.get("role") != "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff access is required.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        select_query = """
            SELECT student_id FROM student_password_reset_requests
            WHERE college_id = ? AND request_id = ? AND status = 'Pending'
        """
        if backend["USE_POSTGRES"]:
            select_query += " FOR UPDATE"
        reset_request = backend["db_exec"](
            conn, select_query, (college_id, request_id)
        ).fetchone()
        if not reset_request:
            raise HTTPException(status_code=404, detail="Pending password reset request not found.")
        student_id = str(reset_request["student_id"]).upper()
        temporary_password = backend["generate_temporary_password"]()
        updated = backend["db_exec"](
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'
            """,
            (backend["hash_temporary_password"](temporary_password), college_id, student_id),
        )
        if updated.rowcount != 1:
            raise HTTPException(status_code=404, detail="Student account not found.")
        student = backend["db_exec"](
            conn,
            "SELECT full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, student_id),
        ).fetchone()
        backend["db_exec"](
            conn,
            """
            UPDATE student_password_reset_requests
            SET status = 'Issued', handled_at = ?, handled_by = ?
            WHERE college_id = ? AND request_id = ? AND status = 'Pending'
            """,
            (
                datetime.now().isoformat(timespec="seconds"),
                request.state.user["user_id"],
                college_id,
                request_id,
            ),
        )
        backend["_record_security_audit"](
            conn,
            "PASSWORD_RESET_ISSUED",
            str(request.state.user["user_id"]),
            target_id=student_id,
            client_ip=backend["_extract_client_ip"](request),
            details=request_id,
        )
        conn.commit()
        backend["invalidate_user_cache"](student_id)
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


@router.put("/api/profile")
def update_student_profile(req: StudentProfileReq, request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only student profiles can be updated here.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    existing = backend["db_exec"](
        conn,
        "SELECT hostel_block, wing, room, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
        (college_id, account["user_id"].upper()),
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
        if wing not in backend["configured_wings"](hostel):
            conn.close()
            raise HTTPException(status_code=400, detail="Select a wing configured for your hostel.")
        if not room or len(room) > 20:
            conn.close()
            raise HTTPException(status_code=400, detail="Enter a valid room number.")
        title = "Verified Resident"

    uid = account["user_id"].upper()
    backend["db_exec"](
        conn,
        "UPDATE users SET hostel_block = ?, wing = ?, room = ?, phone = ?, authority_title = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (hostel, wing, room, phone, title, college_id, uid)
    )
    updated = backend["db_exec"](conn, "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?", (college_id, uid)).fetchone()
    conn.commit()
    conn.close()
    backend["invalidate_user_cache"](uid)
    user = backend["_sanitize_user_dict"](updated)
    return {"success": True, "user": user}


@router.get("/api/profile/requests")
def get_student_profile_requests(request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only students can view their profile requests.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM student_profile_requests WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC",
            (college_id, account["user_id"].upper()),
        ).fetchall()
        profile = dict(backend["db_exec"](
            conn,
            "SELECT user_id, full_name, role, authority_title, institute_id, hostel_block, wing, room, phone, guardian_phone, guardian_whatsapp_consent, year, department, email FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, account["user_id"].upper()),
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


@router.post("/api/profile/requests")
def create_student_profile_request(req: StudentProfileChangeReq, request: Request):
    account = request.state.user
    if account["role"] != "Student":
        raise HTTPException(status_code=403, detail="Only students can request profile changes.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    get_hostel_by_name = backend["get_hostel_config_by_name"]
    cfg_wings = backend["configured_wings"]
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (college_id, account["user_id"].upper()),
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
            hostel_config = get_hostel_by_name(requested_hostel)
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
            if requested_hostel.casefold() != "day scholar" and wing not in cfg_wings(requested_hostel):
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

        pending = backend["db_exec"](
            conn,
            "SELECT request_id FROM student_profile_requests WHERE college_id = ? AND UPPER(student_id) = ? AND status = 'Pending' LIMIT 1",
            (college_id, account["user_id"].upper()),
        ).fetchone()
        if pending:
            raise HTTPException(status_code=409, detail="You already have a pending profile change request.")

        request_id = f"PR-{uuid.uuid4().hex[:12].upper()}"
        created_at = datetime.now().isoformat(timespec="seconds")
        routing_hostel = str(student["hostel_block"] or "").strip()
        if not routing_hostel or routing_hostel.casefold() == "day scholar":
            routing_hostel = requested_hostel
        backend["db_exec"](
            conn,
            "INSERT INTO student_profile_requests (request_id, student_id, hostel_block, requested_changes, status, created_at, reviewed_at, reviewed_by, review_remark, college_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (request_id, student["user_id"], routing_hostel, json.dumps(changes), "Pending", created_at, "", "", "", college_id),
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


@router.get("/api/warden/profile-requests")
def get_warden_profile_requests(request: Request):
    account = request.state.user
    if account["role"] != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can review student profile requests.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        return backend["list_warden_profile_requests"](conn, account["hostel_block"])
    finally:
        conn.close()


@router.post("/api/warden/profile-requests/review")
def review_student_profile_request(req: ProfileRequestReviewReq, request: Request):
    account = request.state.user
    if account["role"] != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can review student profile requests.")
    decision = req.decision.strip().lower()
    if decision not in {"approved", "rejected"}:
        raise HTTPException(status_code=400, detail="Choose approve or reject.")

    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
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
            (college_id, college_id, req.request_id, account["hostel_block"], account["hostel_block"]),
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
                    hostel_config = backend["get_hostel_config_by_name"](target_hostel)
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
            backend["db_exec"](
                conn,
                f"UPDATE users SET {columns} WHERE college_id = ? AND UPPER(user_id) = ?",
                (*changes.values(), college_id, row["student_id"].upper()),
            )
            if set(changes) & {"hostel_block", "wing", "room"}:
                backend["_link_attendance_v2_student"](conn, row["student_id"])

        reviewed_at = datetime.now().isoformat(timespec="seconds")
        backend["db_exec"](
            conn,
            "UPDATE student_profile_requests SET status = ?, reviewed_at = ?, reviewed_by = ?, review_remark = ? WHERE college_id = ? AND request_id = ?",
            (decision.title(), reviewed_at, account["user_id"], (req.remark or "").strip()[:500], college_id, req.request_id),
        )
        conn.commit()
        if decision == "approved":
            backend["invalidate_user_cache"](row["student_id"])
        return {"success": True, "status": decision.title(), "request_id": req.request_id}
    finally:
        conn.close()


@router.get("/api/warden/students")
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
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        if hostel_block == "All":
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM users WHERE college_id = ? AND role = 'Student' ORDER BY user_id ASC LIMIT ? OFFSET ?",
                (college_id, safe_limit, safe_offset),
            ).fetchall()
        else:
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM users WHERE college_id = ? AND role = 'Student' "
                "AND LOWER(hostel_block) = LOWER(?) ORDER BY user_id ASC LIMIT ? OFFSET ?",
                (college_id, hostel_block, safe_limit, safe_offset),
            ).fetchall()
    finally:
        conn.close()
    sanitize = backend["_sanitize_user_dict"]
    return [sanitize(row) for row in rows]


@router.post("/api/warden/add-student")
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
    backend = get_backend(request, _backend)
    if wing not in backend["configured_wings"](hostel_block):
        raise HTTPException(status_code=400, detail="Select a wing configured for your hostel.")
    if not room or len(room) > 20:
        raise HTTPException(status_code=400, detail="Enter a valid room number.")
    phone = (req.phone or "").strip()
    guardian_phone = (req.guardian_phone or "").strip()
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid student mobile number.")
    if guardian_phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", guardian_phone):
        raise HTTPException(status_code=400, detail="Enter a valid parent or guardian number.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    tenant = backend["get_tenant_by_id"](college_id)
    email = (req.email or f"{uid.lower()}@{tenant['allowed_email_domain']}").strip().lower()
    conn = backend["get_conn"]()
    existing = backend["db_exec"](
        conn,
        "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (college_id, uid),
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
    backend["db_exec"](
        conn,
        "UPDATE users SET full_name = ?, hostel_block = ?, wing = ?, room = ?, department = ?, year = ?, phone = ?, guardian_phone = ?, email = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (req.full_name.strip(), hostel_block, wing, room, req.department.strip(), (req.year or "1st Year").strip(), phone, guardian_phone, email, college_id, uid)
    )
    backend["_link_attendance_v2_student"](conn, uid)
    conn.commit()
    conn.close()
    backend["invalidate_user_cache"](uid)
    return {"success": True, "message": f"Student {req.full_name} ({uid}) assigned to {hostel_block}."}


@router.post("/api/warden/update-student")
def update_student_by_warden(req: WardenStudentUpdateReq, request: Request):
    warden = request.state.user
    if warden.get("role") != "Warden":
        raise HTTPException(status_code=403, detail="Only wardens can manage hostel residents.")
    backend = get_backend(request, _backend)
    uid = req.user_id.strip().upper()
    new_hostel = req.hostel_block.strip()
    new_wing = (req.wing or "").strip()
    new_room = (req.room or "").strip()
    if new_hostel.lower() == "day scholar":
        new_hostel = "Day Scholar"
        new_wing = "N/A"
        new_room = "N/A"
    else:
        configured_hostel = backend["get_hostel_config_by_name"](new_hostel)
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
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    existing = backend["db_exec"](
        conn,
        "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
        (college_id, uid),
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

    backend["db_exec"](
        conn,
        "UPDATE users SET full_name = ?, hostel_block = ?, wing = ?, room = ?, department = ?, year = ?, phone = ?, guardian_phone = ?, authority_title = ? WHERE college_id = ? AND UPPER(user_id) = ?",
        (full_name, new_hostel, new_wing, new_room, dept, yr, phone, guardian_phone, "Day Scholar" if new_hostel == "Day Scholar" else "Verified Resident", college_id, uid)
    )
    backend["db_exec"](
        conn,
        "UPDATE complaints SET hostel_block = ?, wing = ?, room = ?, student_name = ? WHERE college_id = ? AND UPPER(student_id) = ? AND status != 'Completed'",
        (new_hostel, new_wing, new_room, full_name, college_id, uid)
    )
    backend["_link_attendance_v2_student"](conn, uid)
    conn.commit()
    conn.close()
    backend["invalidate_user_cache"](uid)
    return {
        "success": True,
        "message": f"Updated {full_name} ({uid}) → {new_hostel} ({new_wing}, Room {new_room})."
    }


@router.post("/api/warden/upload-students")
@router.post("/api/founder/upload-students")
def upload_students_bulk(students: List[StudentManualAddReq], request: Request):
    account = request.state.user
    if account.get("role") != "Warden":
        raise HTTPException(
            status_code=403,
            detail="Only Student Onboarding Staff can create accounts; Wardens can update existing residents.",
        )
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    validate_id = backend["_validate_account_id"]
    link_v2 = backend["_link_attendance_v2_student"]
    added, updated = 0, 0
    conn = backend["get_conn"]()
    try:
        hostel_block = str(account.get("hostel_block") or "").strip()
        if not hostel_block or hostel_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
        for s in students:
            uid = validate_id(s.user_id, "student roll number")
            existing = backend["db_exec"](
                conn,
                "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
                (college_id, uid),
            ).fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail=f"Student {uid} is not in the directory. Ask Student Onboarding Staff to create the account first.")
            if existing["role"] != "Student":
                raise HTTPException(status_code=409, detail=f"Account {uid} is not a student.")
            current_hostel = str(existing["hostel_block"] or "").strip()
            if current_hostel and current_hostel.casefold() not in {"day scholar", hostel_block.casefold()}:
                raise HTTPException(status_code=403, detail=f"Student {uid} is assigned to another hostel.")
            backend["db_exec"](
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
                    college_id, uid,
                ),
            )
            link_v2(conn, uid)
            updated += 1
        conn.commit()
        backend["invalidate_user_cache"]()
        return {"success": True, "message": f"Bulk resident assignment complete: {updated} existing students updated."}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
