"""Founder multi-tenant administration and Razorpay billing routes."""

import base64
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request as URLRequest
from zoneinfo import ZoneInfoNotFoundError

from fastapi import APIRouter, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from . import get_backend
from .dean_admin import StaffPasswordSetReq

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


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


class RazorpayCustomerIdReq(BaseModel):
    razorpay_customer_id: str = Field(default="", max_length=80)


def _razorpay_get_json(resource: str, params: Dict[str, str], key_id: str, key_secret: str) -> Dict:
    backend = get_backend(None, _backend)
    logger = backend["logger"]
    query = urlencode(params)
    url = f"https://api.razorpay.com/v1/{resource}?{query}"
    authorization = base64.b64encode(f"{key_id}:{key_secret}".encode("utf-8")).decode("ascii")
    request = URLRequest(
        url,
        headers={"Authorization": f"Basic {authorization}", "Accept": "application/json"},
        method="GET",
    )
    try:
        with backend["urlopen"](request, timeout=10) as response:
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
    backend = get_backend(None, _backend)
    get_json = backend["_razorpay_get_json"]
    items = []
    skip = 0
    for _ in range(20):
        payload = get_json(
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


def _tenant_main_account_id(prefix: str, college_id: str) -> str:
    digest = hashlib.sha256(college_id.encode("utf-8")).hexdigest()[:10].upper()
    return f"{prefix}_{college_id[:25]}_{digest}"


@router.get("/api/founder/tenants")
def list_tenants(request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](conn, "SELECT * FROM tenants ORDER BY college_name").fetchall()
        account_counts = {
            row["college_id"]: dict(row)
            for row in backend["db_exec"](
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
        normalize = backend["normalize_tenant_modules"]
        result = []
        for row in rows:
            item = dict(row)
            counts = account_counts.get(item["college_id"], {})
            item["student_count"] = counts.get("student_count", 0)
            item["main_account_count"] = counts.get("main_account_count", 0)
            item["modules"] = normalize(
                json.loads(row["modules_json"] or "{}")
            )
            result.append(item)
        return result
    finally:
        conn.close()


@router.put("/api/founder/tenants/{college_id}/razorpay-customer")
def update_founder_tenant_razorpay_customer(
    college_id: str,
    req: RazorpayCustomerIdReq,
    request: Request,
):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    normalized_id = college_id.strip().upper()
    if not backend["get_tenant_by_id"](normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    customer_id = req.razorpay_customer_id.strip()
    if customer_id and not re.fullmatch(r"cust_[A-Za-z0-9]{14}", customer_id):
        raise HTTPException(status_code=422, detail="Enter a valid Razorpay customer ID.")
    conn = backend["get_conn"]()
    try:
        result = backend["db_exec"](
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
    backend["_invalidate_tenant_cache"](normalized_id)
    return {"success": True, "razorpay_customer_id": customer_id}


@router.get("/api/founder/tenants/{college_id}/billing-status")
def get_founder_tenant_billing_status(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    normalized_id = college_id.strip().upper()
    tenant = backend["get_tenant_by_id"](normalized_id, fresh=True)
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

    iso_date = backend["_razorpay_iso_date"]
    all_subscriptions, scan_complete = backend["_razorpay_list_subscriptions"](key_id, key_secret)
    subscriptions = [
        {
            "id": item.get("id"),
            "status": item.get("status"),
            "plan_id": item.get("plan_id"),
            "charge_at": iso_date(item.get("charge_at")),
            "current_end": iso_date(item.get("current_end")),
            "paid_count": item.get("paid_count"),
            "total_count": item.get("total_count"),
            "created_at": iso_date(item.get("created_at")),
        }
        for item in all_subscriptions
        if item.get("customer_id") == customer_id
    ]
    subscriptions.sort(key=lambda item: item["created_at"] or "", reverse=True)

    invoice_payload = backend["_razorpay_get_json"](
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
            "date": iso_date(item.get("date")),
            "paid_at": iso_date(item.get("paid_at")),
            "expire_by": iso_date(item.get("expire_by")),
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


@router.post("/api/founder/tenants")
def create_tenant(req: TenantCreateReq, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    if not backend["USE_POSTGRES"]:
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
        backend["ZoneInfo"](college_timezone)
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
    gen_temp_pwd = backend["generate_temporary_password"]
    dean_temporary_password = gen_temp_pwd()
    dean_local_part, separator, dean_email_domain = dean_email.partition("@")
    if (
        not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", dean_id)
        or not dean_name
        or len(dean_name) > 160
        or not separator
        or not re.fullmatch(r"[a-z0-9._%+-]+", dean_local_part)
        or not backend["email_domain_matches_tenant"](dean_email_domain, allowed_domain)
    ):
        raise HTTPException(status_code=400, detail="Provide an initial Dean account using the approved college email domain.")
    if req.logo_url:
        logo_url = urlparse(req.logo_url.strip())
        if logo_url.scheme != "https" or not logo_url.netloc:
            raise HTTPException(status_code=400, detail="College logo URL must use HTTPS.")

    modules = dict(backend["TENANT_MODULE_DEFAULTS"])
    if req.modules is not None:
        unknown = set(req.modules) - set(modules)
        if unknown:
            raise HTTPException(status_code=400, detail=f"Unknown module: {sorted(unknown)[0]}.")
        modules.update(req.modules)

    conn = backend["get_conn"]()
    initial_accounts = []
    ACTIVE_COLLEGE_ID = backend["ACTIVE_COLLEGE_ID"]
    main_account_id = backend["_tenant_main_account_id"]
    hash_temp_pwd = backend["hash_temporary_password"]
    upsert_user = backend["upsert_user"]
    psycopg2 = backend["psycopg2"]
    try:
        backend["db_exec"](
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
        backend["db_exec"](conn, "SELECT set_config('app.college_id', ?, true)", (college_id,))
        college_token = ACTIVE_COLLEGE_ID.set(college_id)
        try:
            account_specs = [
                (dean_id, dean_name, "Dean", f"Dean Student Welfare ({college_name})", dean_email, "Student Welfare", dean_temporary_password),
                (
                    main_account_id("ONB", college_id),
                    f"Student Onboarding Staff ({college_name})",
                    "StudentOnboarding",
                    "Student Onboarding Staff",
                    "",
                    "Student Onboarding",
                    gen_temp_pwd(),
                ),
                (
                    main_account_id("BCN", college_id),
                    f"Beacon Manager ({college_name})",
                    "BeaconManager",
                    "Beacon Manager",
                    "",
                    "Beacon Management",
                    gen_temp_pwd(),
                ),
            ]
            for account_id, name, role, title, email, department, temporary_password in account_specs:
                upsert_user(
                    conn,
                    (
                        account_id,
                        hash_temp_pwd(temporary_password),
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
                backend["db_exec"](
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
        backend["logger"].exception("Could not provision college tenant %s", college_id)
        raise
    finally:
        conn.close()
    backend["_invalidate_tenant_cache"](college_id)
    return {
        "success": True,
        "college_id": college_id,
        "domain": domain,
        "initial_dean_id": dean_id,
        "temporary_password": dean_temporary_password,
        "accounts": initial_accounts,
        "modules": modules,
    }


@router.get("/api/founder/tenants/{college_id}/accounts")
def list_founder_tenant_accounts(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    normalized_id = college_id.strip().upper()
    if not backend["get_tenant_by_id"](normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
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
                "can_manage": True,
            }
            for row in rows
        ]
    finally:
        conn.close()


@router.post("/api/founder/tenants/{college_id}/accounts/provision")
def provision_founder_tenant_accounts(college_id: str, request: Request):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    normalized_id = college_id.strip().upper()
    tenant = backend["get_tenant_by_id"](normalized_id, fresh=True)
    if not tenant:
        raise HTTPException(status_code=404, detail="College not found.")
    account_specs = (
        ("StudentOnboarding", "ONB", f"Student Onboarding Staff ({tenant['college_name']})", "Student Onboarding"),
        ("BeaconManager", "BCN", f"Beacon Manager ({tenant['college_name']})", "Beacon Management"),
    )
    ACTIVE_COLLEGE_ID = backend["ACTIVE_COLLEGE_ID"]
    college_token = ACTIVE_COLLEGE_ID.set(normalized_id)
    conn = backend["get_conn"]()
    created = []
    main_account_id = backend["_tenant_main_account_id"]
    gen_temp_pwd = backend["generate_temporary_password"]
    hash_temp_pwd = backend["hash_temporary_password"]
    upsert_user = backend["upsert_user"]
    try:
        for role, prefix, full_name, department in account_specs:
            user_id = main_account_id(prefix, normalized_id)
            existing = backend["db_exec"](
                conn,
                "SELECT role FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
                (normalized_id, user_id),
            ).fetchone()
            if existing:
                if existing["role"] != role:
                    raise HTTPException(status_code=409, detail=f"Generated account ID {user_id} is already in use.")
                continue
            temporary_password = gen_temp_pwd()
            upsert_user(
                conn,
                (
                    user_id,
                    hash_temp_pwd(temporary_password),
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
            backend["db_exec"](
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
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="Could not provision college administrator accounts.") from error
    finally:
        conn.close()
        ACTIVE_COLLEGE_ID.reset(college_token)


@router.put("/api/founder/tenants/{college_id}/accounts/password")
def reset_founder_tenant_account_password(
    college_id: str,
    req: StaffPasswordSetReq,
    request: Request,
):
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    backend = get_backend(request, _backend)
    normalized_id = college_id.strip().upper()
    if not backend["get_tenant_by_id"](normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    user_id = backend["_validate_account_id"](req.user_id, "account ID")
    temporary_password = backend["generate_temporary_password"]()
    conn = backend["get_conn"]()
    try:
        result = backend["db_exec"](
            conn,
            """
            UPDATE users SET password = ?, password_reset_required = 1
            WHERE college_id = ? AND UPPER(user_id) = ?
              AND role IN ('Dean', 'StudentOnboarding', 'BeaconManager')
            """,
            (backend["hash_temporary_password"](temporary_password), normalized_id, user_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="College administrator account not found.")
        conn.commit()
        backend["invalidate_user_cache"](user_id)
        return {"success": True, "temporary_password": temporary_password}
    except HTTPException:
        conn.rollback()
        raise
    finally:
        conn.close()


@router.put("/api/founder/tenants/{college_id}/modules")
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
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        cursor = backend["db_exec"](
            conn,
            "UPDATE tenants SET modules_json = ? WHERE UPPER(college_id) = ?",
            (json.dumps(req.modules), college_id.strip().upper()),
        )
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="College not found.")
        conn.commit()
    finally:
        conn.close()
    backend["_invalidate_tenant_cache"](college_id)
    return {"success": True, "modules": req.modules}


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
