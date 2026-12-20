"""Notice board routes."""

import base64
import json
import re
import uuid
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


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


@router.get("/api/notices")
def get_notices(request: Request):
    backend = get_backend(request, _backend)
    account = request.state.user
    role = account["role"]
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    if role == "ClubOrganizer":
        scope_key = f"CLUB:{account['user_id'].upper()}"
    elif role in {"Dean", "Founder"}:
        scope_key = "ADMIN"
    else:
        scope_key = "PUBLIC"
    cache_key = ("notices", college_id, scope_key)
    hot_read_cache = backend["_HOT_READ_CACHE"]
    cached = hot_read_cache.get(cache_key)
    if cached is not None:
        return cached
    conn = backend["get_conn"]()
    try:
        if role == "ClubOrganizer":
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND UPPER(club_id) = ? ORDER BY created_at DESC",
                (college_id, account["user_id"].upper()),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM notices WHERE college_id = ? ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            rows = backend["db_exec"](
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
    hot_read_cache.set(cache_key, result, 10.0)
    return result


@router.post("/api/notices/propose")
def propose_notice(req: NoticeCreateReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "ClubOrganizer", "Dean", "Founder")
    require_https_url = backend["_require_https_url_if_present"]
    image_url = require_https_url(req.image_url, "Image URL")
    registration_link = require_https_url(req.registration_link, "Registration URL")
    notice_id = f"NOT-{uuid.uuid4().hex[:12].upper()}"
    created_at = datetime.now().strftime("%Y-%m-%d")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    r2_storage = backend["r2_storage"]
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
            backend["logger"].warning("R2 notice attachment upload skipped: %s", upload_err)
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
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
        backend["_HOT_READ_CACHE"].invalidate_prefix(("notices", college_id))
        return {"success": True, "notice_id": notice_id, "message": "Notice submitted to Dean for approval!"}
    finally:
        conn.close()


@router.post("/api/notices/approve")
def approve_notice(notice_id: str = Query(...), action: str = Query(...), request: Request = None):
    backend = get_backend(request, _backend)
    backend["_require_roles"](request, "Dean", "Founder")
    if action not in backend["_ALLOWED_APPROVAL_ACTIONS"]:
        raise HTTPException(status_code=400, detail="Unsupported notice approval status.")
    conn = backend["get_conn"]()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    try:
        result = backend["db_exec"](
            conn,
            "UPDATE notices SET status = ? WHERE college_id = ? AND notice_id = ?",
            (action, college_id, notice_id),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Notice not found.")
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("notices", college_id))
        return {"success": True}
    finally:
        conn.close()


@router.post("/api/notices/delete")
def delete_notice(request: Request, notice_id: str = Query(...)):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "ClubOrganizer", "Dean", "Founder")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM notices WHERE college_id = ? AND notice_id = ?",
            (college_id, notice_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Notice not found.")
        if account["role"] == "ClubOrganizer" and str(row["club_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own club's notices.")
        backend["db_exec"](conn, "DELETE FROM notices WHERE college_id = ? AND notice_id = ?", (college_id, notice_id))
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("notices", college_id))
        return {"success": True, "message": "Notice permanently deleted from everywhere."}
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
