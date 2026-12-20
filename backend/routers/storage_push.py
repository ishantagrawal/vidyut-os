"""Push notification helpers and R2 storage / APK routes."""

import base64
import hashlib
import json
import os
import re
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from urllib.parse import urlencode
from urllib.request import Request as URLRequest, urlopen

from fastapi import APIRouter, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None

_FCM_TOKEN_CACHE: Dict[str, Any] = {"access_token": "", "expires_at": 0.0}
_FCM_TOKEN_LOCK = threading.Lock()


class DevicePushTokenReq(BaseModel):
    token: str = Field(min_length=10, max_length=4096)
    platform: Optional[str] = Field(default="android", max_length=32)


class PresignUploadReq(BaseModel):
    scope: str = Field(min_length=1, max_length=40)
    filename: str = Field(min_length=1, max_length=160)
    content_type: Optional[str] = Field(default="application/octet-stream", max_length=120)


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
    backend = get_backend(None, _backend)
    logger = backend["logger"]
    raw_sa = os.getenv("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
    if not raw_sa:
        logger.debug("FCM push no-op for %s: FIREBASE_SERVICE_ACCOUNT_JSON is not set.", user_id)
        return False

    target_college = (college_id or backend["ACTIVE_COLLEGE_ID"].get() or "SVNIT").strip().upper()
    target_user = str(user_id or "").strip().upper()
    if not target_user:
        return False

    try:
        service_account = json.loads(raw_sa)
        project_id = str(service_account.get("project_id") or "").strip()
        if not project_id:
            return False

        conn = backend["get_conn"]()
        try:
            rows = backend["db_exec"](
                conn,
                "SELECT fcm_token FROM device_push_tokens WHERE college_id = ? AND UPPER(user_id) = ?",
                (target_college, target_user),
            ).fetchall()
        finally:
            conn.close()

        tokens = [str(r["fcm_token"]).strip() for r in rows if r and r["fcm_token"]]
        if not tokens:
            return False

        access_token = backend["_get_fcm_access_token"](service_account)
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


@router.post("/api/devices/push-token")
def register_device_push_token(req: DevicePushTokenReq, request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    user_id = str(account["user_id"]).strip().upper()
    fcm_token = req.token.strip()
    platform = (req.platform or "android").strip().lower()[:32] or "android"
    if platform not in {"android", "ios", "web"}:
        platform = "android"
    token_id = hashlib.sha256(f"{user_id}:{fcm_token}".encode("utf-8")).hexdigest()[:32]
    updated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")

    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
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


@router.get("/api/app/latest-apk")
def get_latest_apk_endpoint():
    r2_storage = get_backend(None, _backend)["r2_storage"]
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


@router.post("/api/storage/presign-upload")
def presign_r2_upload(req: PresignUploadReq, request: Request):
    backend = get_backend(request, _backend)
    r2_storage = backend["r2_storage"]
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
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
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


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
