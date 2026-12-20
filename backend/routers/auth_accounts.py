"""Authentication, password lifecycle, and account deletion routes."""

import base64
import hashlib
import json
import os
import re
import secrets
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request as URLRequest

from fastapi import APIRouter, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None

PASSWORD_MIN_LENGTH = 12


class PasswordLoginReq(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class PasswordResetRequestReq(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    turnstile_token: Optional[str] = Field(default="", max_length=2048)


class AccountDeletionReq(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    reason: Optional[str] = Field(default="", max_length=500)


class PasswordChangeReq(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=PASSWORD_MIN_LENGTH, max_length=128)


def _verify_turnstile_token(token: str, client_ip: str = "") -> bool:
    secret_key = os.environ.get("TURNSTILE_SECRET_KEY", "").strip()
    if not secret_key:
        return True
    if not (token or "").strip():
        return False
    backend = get_backend(None, _backend)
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
        with backend["urlopen"](req, timeout=5) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
            return bool(payload.get("success"))
    except (HTTPError, URLError, ValueError, OSError):
        return False


def _revoke_session_token(conn, token: str) -> None:
    if not token:
        return
    backend = get_backend(None, _backend)
    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    expires_at = int(time.time()) + 86400 * 7
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        parts = raw.split(":")
        if len(parts) >= 3:
            expires_at = int(parts[-2])
    except Exception:
        pass
    backend["db_exec"](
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
    backend = get_backend(request, _backend)
    owns_conn = conn is None
    if owns_conn:
        try:
            conn = backend["get_conn"]()
        except Exception:
            return
    try:
        backend["_record_security_audit"](
            conn,
            event_type,
            actor_id,
            target_id=target_id,
            client_ip=backend["_extract_client_ip"](request),
            details=details,
        )
        if owns_conn:
            conn.commit()
    except Exception:
        backend["_recover_conn_after_error"](conn, owns_conn)
    finally:
        if owns_conn:
            conn.close()


@router.post("/api/auth/login")
def password_login(req: PasswordLoginReq, request: Request):
    username = req.username.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", username) or len(req.password) > 128:
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    backend = get_backend(request, _backend)
    failure_key = backend["password_login_key"](request, username)
    audit_event = backend["_audit_auth_event"]
    conn = backend["get_conn"]()
    try:
        retry_after = backend["password_login_retry_after"](failure_key, conn=conn)
        if retry_after:
            audit_event("LOGIN_LOCKED", username, request, conn=conn)
            conn.commit()
            raise HTTPException(
                status_code=429,
                detail="Too many sign-in attempts. Try again later.",
                headers={"Retry-After": str(retry_after)},
            )

        account = backend["get_account_by_id"](username, conn=conn)
        if (
            not account
            or account.get("role") not in backend["STAFF_LOGIN_ROLES"]
            or not backend["verify_password"](req.password, account.get("password") or "")
        ):
            retry_after = backend["record_password_login_failure"](failure_key, conn=conn)
            audit_event("LOGIN_FAILED", username, request, conn=conn)
            conn.commit()
            if retry_after:
                raise HTTPException(
                    status_code=429,
                    detail="Too many sign-in attempts. Try again later.",
                    headers={"Retry-After": str(retry_after)},
                )
            raise HTTPException(status_code=401, detail="Invalid username or password.")

        backend["clear_password_login_failures"](failure_key, conn=conn)
        audit_event(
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

    user = backend["_sanitize_user_dict"](account)
    token = backend["create_session_token"](
        user["user_id"], user.get("college_id"), account.get("password") or ""
    )
    return {"success": True, "user": user, "token": token}


@router.post("/api/auth/password-reset-requests")
def create_password_reset_request(req: PasswordResetRequestReq, request: Request):
    backend = get_backend(request, _backend)
    if not backend["_verify_turnstile_token"](req.turnstile_token or "", backend["_extract_client_ip"](request)):
        raise HTTPException(status_code=400, detail="Verification challenge failed. Please try again.")
    username = req.username.strip().upper()
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", username):
        return {
            "success": True,
            "message": "If the student account exists, Student Onboarding Staff will review the request.",
        }
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            "SELECT user_id FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (college_id, username),
        ).fetchone()
        if student:
            pending = backend["db_exec"](
                conn,
                """
                SELECT request_id FROM student_password_reset_requests
                WHERE college_id = ? AND UPPER(student_id) = ? AND status = 'Pending'
                LIMIT 1
                """,
                (college_id, username),
            ).fetchone()
            if not pending:
                backend["db_exec"](
                    conn,
                    """
                    INSERT INTO student_password_reset_requests
                        (request_id, college_id, student_id, status, created_at)
                    VALUES (?, ?, ?, 'Pending', ?)
                    """,
                    (
                        secrets.token_urlsafe(18),
                        college_id,
                        student["user_id"],
                        datetime.now().isoformat(timespec="seconds"),
                    ),
                )
                backend["_record_security_audit"](
                    conn,
                    "PASSWORD_RESET_REQUESTED",
                    username,
                    target_id=student["user_id"],
                    client_ip=backend["_extract_client_ip"](request),
                )
                conn.commit()
        return {
            "success": True,
            "message": "If the student account exists, Student Onboarding Staff will review the request.",
        }
    finally:
        conn.close()


@router.put("/api/auth/password")
def change_password(req: PasswordChangeReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if not backend["verify_password"](req.current_password, account.get("password") or ""):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    if req.current_password == req.new_password:
        raise HTTPException(status_code=400, detail="Choose a new password different from your current password.")

    password_hash = backend["hash_password"](req.new_password)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
            conn,
            "UPDATE users SET password = ?, password_reset_required = 0 WHERE college_id = ? AND UPPER(user_id) = ?",
            (password_hash, college_id, str(account["user_id"]).upper()),
        )
        backend["_record_security_audit"](
            conn,
            "PASSWORD_CHANGED",
            str(account["user_id"]),
            target_id=str(account["user_id"]),
            client_ip=backend["_extract_client_ip"](request),
        )
        conn.commit()
    finally:
        conn.close()
    backend["invalidate_user_cache"](account["user_id"])
    updated = backend["get_account_by_id"](account["user_id"])
    user = backend["_sanitize_user_dict"](updated)
    token = backend["create_session_token"](
        user["user_id"], user.get("college_id"), updated.get("password") or ""
    )
    return {"success": True, "user": user, "token": token}


@router.post("/api/auth/logout")
def logout_session(request: Request):
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    token = credential if scheme.lower() == "bearer" and credential else ""
    account = request.state.user
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        backend["_revoke_session_token"](conn, token)
        backend["_record_security_audit"](
            conn,
            "LOGOUT",
            str(account["user_id"]),
            client_ip=backend["_extract_client_ip"](request),
        )
        conn.commit()
    finally:
        conn.close()
    return {"success": True}


@router.post("/api/account/deletion-request")
def request_account_deletion(req: AccountDeletionReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    if not backend["verify_password"](req.current_password, account.get("password") or ""):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    uid = str(account["user_id"]).upper()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    request_id = f"DEL-{uuid.uuid4().hex[:12].upper()}"
    reason = (req.reason or "").strip()[:500]
    now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    token = credential if scheme.lower() == "bearer" and credential else ""
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
            conn,
            """
            INSERT INTO account_deletion_requests
                (college_id, request_id, user_id, role, reason, status, requested_at)
            VALUES (?, ?, ?, ?, ?, 'Submitted', ?)
            """,
            (college_id, request_id, uid, str(account.get("role") or ""), reason, now_iso),
        )
        backend["db_exec"](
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
        backend["_revoke_session_token"](conn, token)
        backend["_record_security_audit"](
            conn,
            "ACCOUNT_DELETION_REQUESTED",
            uid,
            target_id=uid,
            client_ip=backend["_extract_client_ip"](request),
            details=request_id,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
    backend["invalidate_user_cache"](uid)
    return {
        "success": True,
        "request_id": request_id,
        "status": "Submitted",
        "message": "Your deletion request has been recorded, biometric bindings purged, and current session signed out.",
    }


@router.get("/api/auth/me")
def get_current_account(request: Request):
    backend = get_backend(request, _backend)
    user = backend["_sanitize_user_dict"](request.state.user)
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


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.add_api_route("/api/login", password_login, methods=["POST"], include_in_schema=False)
    app.include_router(router)
