"""Sponsored tenant advertisement routes."""

import re
import secrets
from datetime import datetime, timedelta
from typing import Any, Dict, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


class AdCreateReq(BaseModel):
    sponsor_tag: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    subtitle: str = Field(min_length=1, max_length=300)
    badge_text: Optional[str] = Field(default="", max_length=40)
    cta_text: Optional[str] = Field(default="Learn more", max_length=40)
    target_url: str = Field(min_length=1, max_length=2048)
    image_url: Optional[str] = Field(default="", max_length=2048)
    bg_gradient: Optional[str] = Field(
        default="linear-gradient(135deg, #002970 0%, #0284C7 100%)",
        max_length=100,
    )
    days_valid: int = Field(default=15, ge=1, le=365)


def _founder_tenant_ad_scope(college_id: str, request: Request) -> str:
    if request.state.user.get("role") != "Founder":
        raise HTTPException(status_code=403, detail="Founder access is required.")
    normalized_id = college_id.strip().upper()
    backend = get_backend(request, _backend)
    if not backend["get_tenant_by_id"](normalized_id, fresh=True):
        raise HTTPException(status_code=404, detail="College not found.")
    return normalized_id


def _is_valid_ad_https_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
        return (
            parsed.scheme == "https"
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None
            and (parsed.port is None or 1 <= parsed.port <= 65535)
        )
    except ValueError:
        return False


@router.get("/api/ads")
def get_ads():
    return []


@router.get("/api/founder/tenants/{college_id}/ads")
def list_founder_tenant_ads(college_id: str, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            """
            SELECT college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                   target_url, image_url, bg_gradient, created_at, expires_at
            FROM ads WHERE college_id = ?
            ORDER BY created_at DESC
            """,
            (normalized_id,),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


@router.post("/api/founder/tenants/{college_id}/ads")
def create_founder_tenant_ad(college_id: str, req: AdCreateReq, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    sponsor_tag = req.sponsor_tag.strip()
    title = req.title.strip()
    subtitle = req.subtitle.strip()
    cta_text = (req.cta_text or "Learn more").strip()
    target_url = req.target_url.strip()
    image_url = (req.image_url or "").strip()
    if not sponsor_tag or not title or not subtitle or not cta_text:
        raise HTTPException(status_code=400, detail="Sponsor, title, description, and button label are required.")
    if not _is_valid_ad_https_url(target_url) or (image_url and not _is_valid_ad_https_url(image_url)):
        raise HTTPException(status_code=400, detail="Ad links and images must use valid HTTPS URLs.")
    gradient = (req.bg_gradient or "").strip()
    if not re.fullmatch(
        r"linear-gradient\(135deg,\s*#[0-9a-fA-F]{6}\s+0%,\s*#[0-9a-fA-F]{6}\s+100%\)",
        gradient,
    ):
        raise HTTPException(status_code=400, detail="Choose a supported two-color banner gradient.")
    now = datetime.now()
    expires_at = now + timedelta(days=req.days_valid)
    ad_id = f"AD-{secrets.token_urlsafe(12)}"
    backend = get_backend(request, _backend)
    ACTIVE_COLLEGE_ID = backend["ACTIVE_COLLEGE_ID"]
    college_token = ACTIVE_COLLEGE_ID.set(normalized_id)
    conn = backend["get_conn"]()
    try:
        backend["db_exec"](
            conn,
            """
            INSERT INTO ads
                (college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                 target_url, image_url, bg_gradient, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                normalized_id,
                ad_id,
                sponsor_tag,
                title,
                subtitle,
                (req.badge_text or "").strip(),
                cta_text,
                target_url,
                image_url,
                gradient,
                now.isoformat(timespec="seconds"),
                expires_at.isoformat(timespec="seconds"),
            ),
        )
        conn.commit()
        return {"success": True, "ad_id": ad_id}
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
        ACTIVE_COLLEGE_ID.reset(college_token)


@router.delete("/api/founder/tenants/{college_id}/ads/{ad_id}")
def delete_founder_tenant_ad(college_id: str, ad_id: str, request: Request):
    normalized_id = _founder_tenant_ad_scope(college_id, request)
    backend = get_backend(request, _backend)
    conn = backend["get_conn"]()
    try:
        result = backend["db_exec"](
            conn,
            "DELETE FROM ads WHERE college_id = ? AND ad_id = ?",
            (normalized_id, ad_id),
        )
        if result.rowcount != 1:
            raise HTTPException(status_code=404, detail="College ad not found.")
        conn.commit()
        return {"success": True}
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
