"""Dean academic, hostel configuration, staff, department, warden, and gate security routes."""

import asyncio
import csv
import io
import json
import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


class StaffPasswordSetReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)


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


class CreateDepartmentReq(BaseModel):
    dept_id: Optional[str] = Field(default=None, max_length=64)
    name: Optional[str] = Field(default=None, max_length=160)
    title: Optional[str] = Field(default=None, max_length=160)
    dept_type: str = Field(default="Central", max_length=40)
    hostel_block: Optional[str] = Field(default="All", max_length=160)
    icon: Optional[str] = Field(default="🛠️", max_length=16)
    email: Optional[str] = Field(default=None, max_length=254)


class WardenCreateReq(BaseModel):
    user_id: str = Field(min_length=1, max_length=64)
    hostel_block: str = Field(min_length=1, max_length=160)
    email: Optional[str] = Field(default=None, max_length=254)
    phone: Optional[str] = Field(default="0261-2201600", max_length=40)


class HostelConfigReq(BaseModel):
    name: str
    wings: Optional[List[str]] = None


class AcademicConfigReq(BaseModel):
    departments: List[str] = Field(default_factory=list)
    years: List[str] = Field(default_factory=list)
    divisions: List[str] = Field(default_factory=list)


class GateSecurityCreateReq(BaseModel):
    user_id: str
    full_name: str
    email: str
    phone: Optional[str] = ""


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


def _import_dean_staff_accounts_sync(raw: bytes, actor_user_id: str) -> dict:
    backend = get_backend(None, _backend)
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
    conn = backend["get_conn"]()
    created = []
    try:
        for row_number, raw_row in enumerate(rows, start=2):
            values = {str(key or "").strip().lower(): str(value or "").strip() for key, value in raw_row.items()}
            try:
                created.append(backend["_create_dean_staff_account"](conn, values, actor_user_id))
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="A staff username is already in use; no CSV rows were imported.") from error
    finally:
        conn.close()


def list_departments(hostel_block: str = "All"):
    backend = get_backend(None, _backend)
    conn = backend["get_conn"]()
    try:
        college_id = backend["ACTIVE_COLLEGE_ID"].get()
        if hostel_block and hostel_block not in {"All", "Day Scholar"}:
            rows = backend["db_exec"](
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ? AND (departments.type = 'Central' OR LOWER(departments.hostel_block) = LOWER(?))",
                (college_id, hostel_block),
            ).fetchall()
        else:
            rows = backend["db_exec"](
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ?",
                (college_id,),
            ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.get("/api/dean/hostels")
def list_hostel_configuration(request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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


@router.get("/api/academic/config")
def get_academic_configuration(request: Request):
    if request.state.user.get("role") not in {"Dean", "StudentOnboarding", "Faculty"}:
        raise HTTPException(status_code=403, detail="Academic configuration access is required.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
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
        legacy_rows = backend["db_exec"](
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


@router.post("/api/dean/academic-config")
def save_academic_configuration(req: AcademicConfigReq, request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    clean_opts = backend["_clean_academic_options"]
    options = {
        "departments": clean_opts(req.departments, "departments", 120),
        "years": clean_opts(req.years, "academic years", 80),
        "divisions": clean_opts(req.divisions, "divisions", 80),
    }
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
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


@router.post("/api/dean/hostels")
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
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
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
    backend["_HOT_READ_CACHE"].invalidate_prefix(("public_tenant", backend["ACTIVE_COLLEGE_ID"].get()))
    return {"success": True, "hostel_id": hostel_id, "name": name, "wings": wings}


@router.get("/api/staff/accounts")
def list_staff_accounts(request: Request):
    caller = request.state.user
    caller_role = caller.get("role")
    if caller_role not in {"Dean", "Founder"}:
        raise HTTPException(status_code=403, detail="Staff account management access is required.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        if caller_role == "Founder":
            query = "SELECT user_id, full_name, role, email, phone, hostel_block, department, password, managed_by, password_reset_required FROM users WHERE college_id = ? AND role = 'Dean'"
            params = (college_id,)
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
            params = (college_id,)
        rows = backend["db_exec"](conn, query + " ORDER BY role, full_name, user_id", params).fetchall()
        can_manage = backend["can_manage_staff_account"]
        pwd_prefix = backend["PASSWORD_HASH_PREFIX"]
        return [
            {
                "user_id": row["user_id"],
                "full_name": row["full_name"],
                "role": row["role"],
                "email": row["email"],
                "phone": row["phone"],
                "hostel_block": row["hostel_block"],
                "department": row["department"],
                "has_password": str(row["password"] or "").startswith(pwd_prefix),
                "password_reset_required": bool(row["password_reset_required"]),
                "can_manage": can_manage(caller, row),
            }
            for row in rows
        ]
    finally:
        conn.close()


@router.put("/api/staff/accounts/password")
def set_staff_account_password(req: StaffPasswordSetReq, request: Request):
    caller = request.state.user
    caller_role = caller.get("role")
    if caller_role not in {"Dean", "Founder"}:
        raise HTTPException(status_code=403, detail="Staff account management access is required.")
    user_id = req.user_id.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", user_id):
        raise HTTPException(status_code=400, detail="Enter a valid staff account ID.")
    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        target = backend["db_exec"](
            conn,
            "SELECT role, hostel_block, managed_by, full_name, phone FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        ).fetchone()
        if not target or target["role"] not in backend["STAFF_LOGIN_ROLES"] or target["role"] in {"Student", "Founder"}:
            raise HTTPException(status_code=404, detail="Staff account not found.")
        if not backend["can_manage_staff_account"](caller, target):
            raise HTTPException(status_code=403, detail="You are not allowed to manage this staff account.")
        temporary_password = backend["generate_temporary_password"]()
        backend["db_exec"](
            conn,
            "UPDATE users SET password = ?, password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
            (backend["hash_temporary_password"](temporary_password), college_id, user_id),
        )
        backend["_record_security_audit"](
            conn,
            "STAFF_PASSWORD_RESET",
            str(caller["user_id"]),
            target_id=user_id,
            client_ip=backend["_extract_client_ip"](request),
            details=f"role={target['role']}",
        )
        conn.commit()
        backend["invalidate_user_cache"](user_id)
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


@router.put("/api/dean/staff/{user_id}")
def update_dean_staff_account(user_id: str, req: DeanStaffEditReq, request: Request):
    caller = request.state.user
    if caller.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    account_id = backend["_validate_account_id"](user_id, "staff username")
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

    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        target = backend["db_exec"](
            conn,
            "SELECT user_id, full_name, role, email, phone, department, hostel_block, managed_by FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, account_id),
        ).fetchone()
        if not target or not backend["can_manage_staff_account"](caller, target):
            raise HTTPException(status_code=404, detail="Staff account not found.")
        if target["role"] == "Warden" and (not hostel_block or hostel_block.casefold() == "all"):
            raise HTTPException(status_code=400, detail="Choose a specific hostel block for this Warden.")
        if email:
            duplicate = backend["db_exec"](
                conn,
                "SELECT 1 FROM users WHERE college_id = ? AND LOWER(email) = LOWER(?) AND UPPER(user_id) != ?",
                (college_id, email, account_id),
            ).fetchone()
            if duplicate:
                raise HTTPException(status_code=409, detail="That email is already assigned to another account.")
        backend["db_exec"](
            conn,
            """
            UPDATE users SET full_name = ?, email = ?, phone = ?, department = ?, hostel_block = ?
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (full_name, email, phone, department, hostel_block, college_id, account_id),
        )
        backend["_record_security_audit"](
            conn,
            "STAFF_UPDATED",
            str(caller["user_id"]),
            target_id=account_id,
            client_ip=backend["_extract_client_ip"](request),
            details=f"role={target['role']}",
        )
        conn.commit()
        backend["invalidate_user_cache"](account_id)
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


@router.post("/api/dean/staff")
def create_dean_staff_account(req: DeanStaffCreateReq, request: Request):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        account = backend["_create_dean_staff_account"](conn, req.model_dump(), request.state.user["user_id"])
        backend["_record_security_audit"](
            conn,
            "STAFF_CREATED",
            str(request.state.user["user_id"]),
            target_id=str(account.get("user_id") or ""),
            client_ip=backend["_extract_client_ip"](request),
            details=f"role={account.get('role', '')}",
        )
        conn.commit()
        return {"success": True, **account}
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That username is already in use.") from error
    finally:
        conn.close()


@router.post("/api/dean/staff/csv")
async def import_dean_staff_accounts(request: Request, file: UploadFile = File(...)):
    if request.state.user.get("role") != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    raw = await file.read(2_000_001)
    if len(raw) > 2_000_000:
        raise HTTPException(status_code=413, detail="Staff CSV must be no larger than 2 MB.")
    backend = get_backend(request, _backend)
    return await asyncio.to_thread(backend["_import_dean_staff_accounts_sync"], raw, request.state.user["user_id"])


@router.get("/api/departments")
def get_departments(request: Request, hostel_block: str = "All"):
    account = request.state.user
    if account["role"] in {"Student", "Warden", "Staff"}:
        hostel_block = account["hostel_block"] or "All"
    backend = get_backend(request, _backend)
    return backend["list_departments"](hostel_block)


@router.post("/api/departments")
@router.post("/api/departments/create")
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

    backend = get_backend(request, _backend)
    email = backend["normalized_college_email"](req.email, did.lower())
    pwd = ""
    display_title = f"{raw_name} ({h_block})" if dept_type == "Hostel" and h_block != "All" and h_block.lower() not in raw_name.lower() else raw_name

    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    existing = backend["db_exec"](conn, "SELECT * FROM departments WHERE UPPER(id) = ?", (did,)).fetchone()
    if existing:
        backend["db_exec"](
            conn,
            "UPDATE departments SET title = ?, type = ?, hostel_block = ?, icon = ? WHERE UPPER(id) = ?",
            (display_title, dept_type, h_block, req.icon or "🛠️", did)
        )
    else:
        backend["db_exec"](
            conn,
            "INSERT INTO departments (id, title, type, hostel_block, icon) VALUES (?, ?, ?, ?, ?)",
            (did, display_title, dept_type, h_block, req.icon or "🛠️")
        )

    backend["upsert_user"](
        conn,
        (did, pwd, display_title, "Staff", f"Department Portal ({h_block})", college_id, h_block, "-", "Maintenance Wing", "0261-2201500", email, did, "", "")
    )
    if account["role"] == "Warden":
        backend["db_exec"](
            conn,
            "UPDATE users SET managed_by = ? WHERE college_id = ? AND UPPER(user_id) = ?",
            (account["user_id"].upper(), college_id, did.upper()),
        )
    conn.commit()
    conn.close()
    return {
        "success": True,
        "message": f"Department '{display_title}' saved. Set its password in Staff account access.",
        "departments": backend["list_departments"]()
    }


@router.get("/api/dean/wardens")
def get_wardens(request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM users WHERE college_id = ? AND role = 'Warden'",
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
        sanitize = backend["_sanitize_user_dict"]
        return [sanitize(r) for r in rows]
    finally:
        conn.close()


@router.post("/api/dean/update-warden")
@router.post("/api/dean/create-warden")
def create_or_update_warden(req: WardenCreateReq, request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    uid = backend["_validate_account_id"](req.user_id, "Warden username")
    hostel_block = req.hostel_block.strip()
    if not hostel_block or hostel_block.casefold() == "all":
        raise HTTPException(status_code=400, detail="Choose a specific hostel block for this Warden.")
    full_name = f"{hostel_block} Warden Office"
    email = (req.email or "").strip().lower()
    phone = (req.phone or "").strip()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid Warden email address.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, uid),
        ).fetchone()
        if existing and existing["role"] != "Warden":
            raise HTTPException(status_code=409, detail="That username belongs to a different role.")
        temporary_password = None
        if not existing:
            created = backend["_create_dean_staff_account"](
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
            if not str(existing["password"] or "").startswith(backend["PASSWORD_HASH_PREFIX"]):
                temporary_password = backend["generate_temporary_password"]()
            password = backend["hash_temporary_password"](temporary_password) if temporary_password else existing["password"]
            backend["db_exec"](
                conn,
                """
                UPDATE users SET password = ?, password_reset_required = CASE WHEN ? = 1 THEN 1 ELSE password_reset_required END,
                    full_name = ?, hostel_block = ?, phone = ?, email = ?, department = 'Hostel Office'
                WHERE college_id = ? AND UPPER(user_id) = ?
                """,
                (
                    password, 1 if temporary_password else 0, full_name, hostel_block,
                    phone, email, college_id, uid,
                ),
            )
        conn.commit()
        backend["invalidate_user_cache"](uid)
        response = {"success": True, "message": f"Warden account {uid} is ready."}
        if temporary_password:
            response["temporary_password"] = temporary_password
        return response
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That Warden username is already in use.") from error
    finally:
        conn.close()


@router.get("/api/dean/gate-security")
def list_gate_security(request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT user_id, full_name, email, phone FROM users WHERE college_id = ? AND role = 'GateSecurity' ORDER BY full_name",
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/api/dean/gate-security")
def create_gate_security(req: GateSecurityCreateReq, request: Request):
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    user_id = req.user_id.strip().upper()
    full_name = req.full_name.strip()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", user_id):
        raise HTTPException(status_code=400, detail="Use a 2–40 character staff ID with letters, numbers, - or _.")
    if not full_name or len(full_name) > 160:
        raise HTTPException(status_code=400, detail="Enter the security staff member's name.")
    backend = get_backend(request, _backend)
    email = backend["normalized_college_email"](req.email, user_id.lower())
    phone = (req.phone or "").strip()
    if phone and not re.fullmatch(r"\+?[0-9][0-9\s()-]{7,17}", phone):
        raise HTTPException(status_code=400, detail="Enter a valid mobile number.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, user_id),
        ).fetchone()
        if existing and existing["role"] != "GateSecurity":
            raise HTTPException(status_code=409, detail="That username belongs to a different role.")
        temporary_password = None
        account_password = ""
        if not existing or not str(existing["password"] or "").startswith(backend["PASSWORD_HASH_PREFIX"]):
            temporary_password = backend["generate_temporary_password"]()
            account_password = backend["hash_temporary_password"](temporary_password)
        backend["upsert_user"](
            conn,
            (
                user_id,
                account_password,
                full_name,
                "GateSecurity",
                "Gate Security",
                college_id,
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
            backend["db_exec"](
                conn,
                "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (college_id, user_id),
            )
        conn.commit()
        backend["invalidate_user_cache"](user_id)
        result = {"success": True, "message": f"Gate Security account configured for {full_name}."}
        if temporary_password:
            result["temporary_password"] = temporary_password
        return result
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That Gate Security username is already in use.") from error
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
