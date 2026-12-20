"""Unicore clubs and events routes."""

import json
import re
import uuid
from datetime import datetime
from html import escape as html_escape
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


class ClubCreateReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=160)
    email: Optional[str] = Field(default=None, max_length=254)
    mission: Optional[str] = Field(default="", max_length=2000)
    faculty_advisor: Optional[str] = Field(default="", max_length=160)
    head_coordinator: Optional[str] = Field(default="", max_length=160)


class ClubUpdateInfoReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    mission: str = Field(min_length=1, max_length=2000)
    extra_dean_info: str = Field(default="", max_length=2000)
    faculty_advisor: Optional[str] = Field(default=None, max_length=160)
    head_coordinator: Optional[str] = Field(default=None, max_length=160)
    banner_url: Optional[str] = Field(default=None, max_length=2048)
    logo_url: Optional[str] = Field(default=None, max_length=2048)


class ClubMemberAddReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=160)
    roll: str = Field(min_length=1, max_length=64)
    position: str = Field(min_length=1, max_length=120)
    phone: Optional[str] = Field(default="", max_length=40)
    year: Optional[str] = Field(default="", max_length=40)
    department: Optional[str] = Field(default="", max_length=120)


class ClubMemberRemoveReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    index: int = Field(ge=0, le=5000)


class ClubGalleryAddReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    media_type: str = Field(min_length=1, max_length=40)
    media_url: str = Field(min_length=1, max_length=2048)
    caption: str = Field(min_length=1, max_length=300)


class EventRequisitionReq(BaseModel):
    club_id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=200)
    date: str = Field(min_length=1, max_length=40)
    start_time: str = Field(min_length=1, max_length=20)
    end_time: str = Field(min_length=1, max_length=20)
    venue: str = Field(min_length=1, max_length=200)
    submitted_by: Optional[str] = Field(default="", max_length=160)
    description: Optional[str] = Field(default="", max_length=4000)
    budget: Optional[str] = Field(default="", max_length=120)
    funding_source: Optional[str] = Field(default="", max_length=160)
    chief_guest: Optional[str] = Field(default="", max_length=300)
    expected_attendance: Optional[str] = Field(default="", max_length=80)
    logistics_needs: Optional[str] = Field(default="", max_length=1000)
    image_url: Optional[str] = Field(default="", max_length=2048)
    registration_link: Optional[str] = Field(default="", max_length=2048)
    custom_fields: Optional[List[Dict[str, str]]] = []


class EventRsvpReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    student_id: Optional[str] = Field(default="", max_length=64)


class EventFeedbackReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    rating: int = Field(ge=1, le=5)
    review: str = Field(min_length=1, max_length=2000)


class EventPhotoAlbumReq(BaseModel):
    event_id: str = Field(min_length=1, max_length=64)
    album_url: str = Field(min_length=1, max_length=2048)
    caption: str = Field(min_length=1, max_length=120)


_ALLOWED_APPROVAL_ACTIONS = frozenset({"Approved", "Rejected", "Pending Dean Approval", "Completed"})


def _require_club_owner_or_admin(request: Request, club_id: str) -> dict:
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "ClubOrganizer", "Dean", "Founder")
    target_club = (club_id or "").strip().upper()
    if account["role"] == "ClubOrganizer" and target_club != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="You can only manage your own club.")
    return account


def _require_https_url_if_present(value: Optional[str], label: str) -> str:
    cleaned = (value or "").strip()
    backend = get_backend(None, _backend)
    if cleaned and not backend["_is_valid_https_url"](cleaned):
        raise HTTPException(status_code=400, detail=f"{label} must be a valid https:// URL.")
    return cleaned


@router.post("/api/unicore/clubs/create")
@router.post("/api/founder/create-club")
@router.post("/api/dean/create-club")
def create_club(req: ClubCreateReq, request: Request):
    backend = get_backend(request, _backend)
    if request.state.user["role"] != "Dean":
        raise HTTPException(status_code=403, detail="Dean access is required.")
    cid = req.club_id.strip().upper().replace(" ", "_")
    if not re.fullmatch(r"[A-Z0-9][A-Z0-9_-]{1,39}", cid):
        raise HTTPException(status_code=400, detail="Enter a valid club account ID.")
    email = (req.email or "").strip().lower()
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="Enter a valid club contact email.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT role, password FROM users WHERE college_id = ? AND UPPER(user_id) = ?",
            (college_id, cid),
        ).fetchone()
        if existing and existing["role"] != "ClubOrganizer":
            raise HTTPException(status_code=409, detail="That account ID belongs to a different role.")
        temporary_password = None
        account_password = ""
        if not existing or not str(existing["password"] or "").startswith(backend["PASSWORD_HASH_PREFIX"]):
            temporary_password = backend["generate_temporary_password"]()
            account_password = backend["hash_temporary_password"](temporary_password)
        backend["upsert_club"](
            conn,
            (
                cid,
                req.name.strip(),
                (req.mission or "").strip() or "Official Student Chapter & Society of SVNIT Surat.",
                (req.faculty_advisor or "").strip() or "SAC Faculty Advisor",
                (req.head_coordinator or "").strip() or "Student Convener",
                "", "", "", json.dumps([]), json.dumps([])
            )
        )
        backend["upsert_user"](
            conn,
            (cid, account_password, req.name.strip(), "ClubOrganizer", f"Club Portal ({cid})", college_id, "All", "-", "SAC Office", "0261-2201500", email, "Student Society", "", "")
        )
        if temporary_password:
            backend["db_exec"](
                conn,
                "UPDATE users SET password_reset_required = 1 WHERE college_id = ? AND UPPER(user_id) = ?",
                (college_id, cid),
            )
        conn.commit()
        backend["invalidate_user_cache"](cid)
        response = {"success": True, "message": f"Club '{req.name}' saved."}
        if temporary_password:
            response["temporary_password"] = temporary_password
        return response
    except HTTPException:
        conn.rollback()
        raise
    except backend["DB_INTEGRITY_ERRORS"] as error:
        conn.rollback()
        raise HTTPException(status_code=409, detail="That club account ID is already in use.") from error
    finally:
        conn.close()


@router.get("/api/unicore/events/export-pdf", response_class=HTMLResponse)
def export_events_pdf(year: str = "2026", club_id: str = "All", request: Request = None):
    backend = get_backend(request, _backend)
    backend["_require_roles"](request, "Dean", "Founder", "Staff")
    safe_year = html_escape(year)
    safe_club_id = html_escape(club_id)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND date LIKE ? AND (status = 'Approved' OR status = 'Completed')",
            (backend["ACTIVE_COLLEGE_ID"].get(), f"{year}%"),
        ).fetchall()
    finally:
        conn.close()
    if club_id != "All":
        rows = [e for e in rows if str(e["club_id"] or "").upper() == club_id.upper()]
    club_counts = {}
    for e in rows:
        club_counts[e["club_id"]] = club_counts.get(e["club_id"], 0) + 1
    summary_rows = "".join([
        f"<tr><td><strong>{html_escape(str(cid or ''))}</strong></td><td>{cnt} Events Conducted</td></tr>"
        for cid, cnt in club_counts.items()
    ])
    event_rows = "".join([
        f"<tr><td>{html_escape(str(e['event_id'] or ''))}</td><td>{html_escape(str(e['club_id'] or ''))}</td><td>{html_escape(str(e['title'] or ''))}</td><td>{html_escape(str(e['date'] or ''))} ({html_escape(str(e['start_time'] or ''))}-{html_escape(str(e['end_time'] or ''))})</td><td>{html_escape(str(e['venue'] or ''))}</td><td>{len(json.loads(e['rsvps'] or '[]'))}</td><td>{html_escape(str(e['status'] or ''))}</td></tr>"
        for e in rows
    ])
    html = f"""
    <html><head><title>SVNIT Annual Club Events Report - {safe_year}</title>
    <style>body{{font-family:'Inter',Arial,sans-serif;padding:30px;color:#111827;}} table{{width:100%;border-collapse:collapse;margin-top:16px;margin-bottom:28px;}} th,td{{border:1px solid #d1d5db;padding:10px;text-align:left;font-size:13px;}} th{{background:#f3f4f6;}}</style>
    </head><body onload="window.print()">
    <h2>Sardar Vallabhbhai National Institute of Technology, Surat</h2>
    <h3>Office of the Dean Student Welfare — Annual Events Report ({safe_year})</h3>
    <p><strong>Total Approved / Completed Events in {safe_year}:</strong> {len(rows)} Events | <strong>Club Filter:</strong> {safe_club_id}</p>
    <h4>1. Club-Wise Event Breakdown</h4>
    <table><thead><tr><th>Club Chapter</th><th>Total Events Conducted</th></tr></thead><tbody>{summary_rows}</tbody></table>
    <h4>2. Complete Event Ledger</h4>
    <table><thead><tr><th>Event ID</th><th>Club</th><th>Event Title</th><th>Date & Time</th><th>Venue</th><th>Student RSVPs</th><th>Status</th></tr></thead>
    <tbody>{event_rows}</tbody></table></body></html>
    """
    return HTMLResponse(content=html)


@router.get("/api/unicore/clubs")
def get_clubs():
    backend = get_backend(None, _backend)
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM clubs WHERE college_id = ? ORDER BY club_id ASC",
            (backend["ACTIVE_COLLEGE_ID"].get(),),
        ).fetchall()
    finally:
        conn.close()
    result = []
    for r in rows:
        d = dict(r)
        d["members"] = json.loads(d["members"] or "[]")
        d["gallery"] = json.loads(d["gallery"] or "[]")
        result.append(d)
    return result


@router.post("/api/unicore/clubs/update-info")
def update_club_info(req: ClubUpdateInfoReq, request: Request):
    backend = get_backend(request, _backend)
    backend["_require_club_owner_or_admin"](request, req.club_id)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    club_key = req.club_id.strip().upper()
    require_https_url = backend["_require_https_url_if_present"]
    require_https_url(req.banner_url, "Banner URL")
    require_https_url(req.logo_url, "Logo URL")
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT 1 FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Club not found.")
        backend["db_exec"](
            conn,
            "UPDATE clubs SET mission = ?, extra_dean_info = ?, faculty_advisor = COALESCE(?, faculty_advisor), head_coordinator = COALESCE(?, head_coordinator) WHERE college_id = ? AND UPPER(club_id) = ?",
            (req.mission, req.extra_dean_info, req.faculty_advisor, req.head_coordinator, college_id, club_key),
        )
        conn.commit()
        row = backend["db_exec"](
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        res = dict(row)
        res["members"] = json.loads(res["members"] or "[]")
        res["gallery"] = json.loads(res["gallery"] or "[]")
        return {"success": True, "club": res}
    finally:
        conn.close()


@router.post("/api/unicore/clubs/add-member")
def add_club_member(req: ClubMemberAddReq, request: Request):
    backend = get_backend(request, _backend)
    backend["_require_club_owner_or_admin"](request, req.club_id)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    club_key = req.club_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        members = json.loads(row["members"] or "[]")
        members.append({
            "name": req.name.strip(),
            "roll": req.roll.strip().upper(),
            "position": req.position.strip(),
            "phone": (req.phone or "").strip(),
            "year": (req.year or "").strip(),
            "department": (req.department or "").strip(),
        })
        backend["db_exec"](
            conn,
            "UPDATE clubs SET members = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(members), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@router.post("/api/unicore/clubs/remove-member")
def remove_club_member(req: ClubMemberRemoveReq, request: Request):
    backend = get_backend(request, _backend)
    backend["_require_club_owner_or_admin"](request, req.club_id)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    club_key = req.club_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        members = json.loads(row["members"] or "[]")
        if 0 <= req.index < len(members):
            members.pop(req.index)
        backend["db_exec"](
            conn,
            "UPDATE clubs SET members = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(members), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@router.post("/api/unicore/clubs/add-gallery")
def add_club_gallery(req: ClubGalleryAddReq, request: Request):
    backend = get_backend(request, _backend)
    backend["_require_club_owner_or_admin"](request, req.club_id)
    media_url = backend["_require_https_url_if_present"](req.media_url, "Media URL")
    if not media_url:
        raise HTTPException(status_code=400, detail="Media URL is required.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    club_key = req.club_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM clubs WHERE college_id = ? AND UPPER(club_id) = ?",
            (college_id, club_key),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Club not found")
        gallery = json.loads(row["gallery"] or "[]")
        gallery.insert(0, {
            "media_type": req.media_type,
            "media_url": media_url,
            "caption": req.caption.strip(),
            "timestamp": datetime.now().strftime("%Y-%m-%d"),
        })
        backend["db_exec"](
            conn,
            "UPDATE clubs SET gallery = ? WHERE college_id = ? AND UPPER(club_id) = ?",
            (json.dumps(gallery), college_id, club_key),
        )
        conn.commit()
        return {"success": True}
    finally:
        conn.close()


@router.get("/api/unicore/events")
def get_events():
    backend = get_backend(None, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    hot_read_cache = backend["_HOT_READ_CACHE"]
    cache_key = ("events", college_id)
    cached = hot_read_cache.get(cache_key)
    if cached is not None:
        return cached
    conn = backend["get_conn"]()
    try:
        rows = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? ORDER BY date DESC",
            (college_id,),
        ).fetchall()
        album_rows = backend["db_exec"](
            conn,
            "SELECT album_id, event_id, album_url, caption, created_at FROM event_photo_albums WHERE college_id = ? ORDER BY created_at DESC",
            (college_id,),
        ).fetchall()
    finally:
        conn.close()

    albums_by_event: Dict[str, List[Dict]] = {}
    for album_row in album_rows:
        album = dict(album_row)
        albums_by_event.setdefault(album["event_id"], []).append(album)
    result = []
    for r in rows:
        d = dict(r)
        d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
        d["rsvps"] = json.loads(d["rsvps"] or "[]")
        d["feedbacks"] = backend["_event_feedback_without_identity"](json.loads(d["feedbacks"] or "[]"))
        d["is_completed"] = backend["_is_event_completed"](d)
        d["photo_albums"] = albums_by_event.get(d["event_id"], [])
        d["ai_audit"] = json.loads(d["ai_audit"] or "{}") if d["ai_audit"] else None
        result.append(d)
    hot_read_cache.set(cache_key, result, 10.0)
    return result


@router.post("/api/unicore/events/propose")
def propose_event(req: EventRequisitionReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_club_owner_or_admin"](request, req.club_id)
    require_https_url = backend["_require_https_url_if_present"]
    image_url = require_https_url(req.image_url, "Image URL")
    registration_link = require_https_url(req.registration_link, "Registration URL")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    club_key = str(account["user_id"]).upper() if account["role"] == "ClubOrganizer" else req.club_id.strip().upper()
    conn = backend["get_conn"]()
    try:
        event_id = f"EVT-{uuid.uuid4().hex[:12].upper()}"
        backend["db_exec"](
            conn,
            """
            INSERT INTO events
                (college_id, event_id, club_id, title, date, start_time, end_time, venue, status, submitted_by,
                 description, budget, funding_source, chief_guest, expected_attendance, logistics_needs,
                 image_url, registration_link, custom_fields, rsvps, feedbacks, ai_audit)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                college_id, event_id, club_key, req.title, req.date, req.start_time, req.end_time, req.venue,
                "Pending Dean Approval", account["full_name"], req.description or "", req.budget or "Not Specified",
                req.funding_source or "Institute / Self", req.chief_guest or "None", req.expected_attendance or "100+",
                req.logistics_needs or "Standard Venue Setup", image_url, registration_link,
                json.dumps(req.custom_fields or []), json.dumps([]), json.dumps([]), json.dumps({}),
            ),
        )
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {"success": True, "event_id": event_id, "message": "Event proposal submitted to Dean for approval!"}
    finally:
        conn.close()


@router.post("/api/unicore/events/approve")
def approve_event(event_id: str = Query(...), action: str = Query(...), request: Request = None):
    backend = get_backend(request, _backend)
    backend["_require_roles"](request, "Dean", "Founder")
    if action not in backend["_ALLOWED_APPROVAL_ACTIONS"]:
        raise HTTPException(status_code=400, detail="Unsupported event approval status.")
    conn = backend["get_conn"]()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    try:
        result = backend["db_exec"](
            conn,
            "UPDATE events SET status = ? WHERE college_id = ? AND event_id = ?",
            (action, college_id, event_id),
        )
        if result.rowcount == 0:
            raise HTTPException(status_code=404, detail="Event not found.")
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {"success": True}
    finally:
        conn.close()


@router.post("/api/unicore/events/delete")
def delete_event(request: Request, event_id: str = Query(...)):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "ClubOrganizer", "Dean", "Founder")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found.")
        if account["role"] == "ClubOrganizer" and str(row["club_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own club's events.")
        backend["db_exec"](conn, "DELETE FROM event_photo_albums WHERE college_id = ? AND event_id = ?", (college_id, event_id))
        backend["db_exec"](conn, "DELETE FROM events WHERE college_id = ? AND event_id = ?", (college_id, event_id))
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {"success": True, "message": "Event permanently deleted from everywhere."}
    finally:
        conn.close()


@router.post("/api/unicore/events/rsvp")
def rsvp_event(req: EventRsvpReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Student")
    uid = account["user_id"].strip().upper()
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found")
        if str(row["status"] or "").strip() not in {"Approved", "Completed"}:
            raise HTTPException(status_code=409, detail="RSVP is only open for approved events.")
        rsvps = json.loads(row["rsvps"] or "[]")
        if uid in [x.upper() for x in rsvps]:
            rsvps = [x for x in rsvps if x.upper() != uid]
            attending = False
        else:
            rsvps.append(uid)
            attending = True
        backend["db_exec"](
            conn,
            "UPDATE events SET rsvps = ? WHERE college_id = ? AND event_id = ?",
            (json.dumps(rsvps), college_id, req.event_id),
        )
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {
            "success": True,
            "attending": attending,
            "rsvps": rsvps,
            "message": "RSVP Confirmed! You are marked as attending." if attending else "RSVP Cancelled.",
        }
    finally:
        conn.close()


@router.post("/api/unicore/events/feedback")
def submit_event_feedback(req: EventFeedbackReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Student")
    if req.rating < 1 or req.rating > 5:
        raise HTTPException(status_code=400, detail="Choose a rating from 1 to 5.")
    review = req.review.strip()
    if not review or len(review) > 2000:
        raise HTTPException(status_code=400, detail="Feedback must be between 1 and 2,000 characters.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()

    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Event not found")
        if not backend["_is_event_completed"](row):
            raise HTTPException(status_code=409, detail="Feedback is available after the event is completed.")
        feedbacks = json.loads(row["feedbacks"] or "[]")
        student_id = account["user_id"].upper()
        if any(str(feedback.get("student_id", "")).upper() == student_id for feedback in feedbacks if isinstance(feedback, dict)):
            raise HTTPException(status_code=409, detail="You have already submitted feedback for this event.")
        feedbacks.append({"student_id": student_id, "rating": req.rating, "review": review})
        all_r = [feedback["rating"] for feedback in feedbacks]
        avg_r = round(sum(all_r) / len(all_r), 1)
        rsvps = json.loads(row["rsvps"] or "[]")
        ai_audit = {"total_attendees": len(rsvps), "average_rating": avg_r, "sentiment": "Positive" if avg_r >= 4 else "Constructive"}
        backend["db_exec"](
            conn,
            "UPDATE events SET feedbacks = ?, ai_audit = ? WHERE college_id = ? AND event_id = ?",
            (json.dumps(feedbacks), json.dumps(ai_audit), college_id, req.event_id),
        )
        conn.commit()
        row = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        res = dict(row)
        res["custom_fields"] = json.loads(res["custom_fields"] or "[]")
        res["rsvps"] = json.loads(res["rsvps"] or "[]")
        res["feedbacks"] = backend["_event_feedback_without_identity"](json.loads(res["feedbacks"] or "[]"))
        res["ai_audit"] = json.loads(res["ai_audit"] or "{}")
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {"success": True, "event": res}
    finally:
        conn.close()


@router.post("/api/unicore/events/photo-albums")
def add_event_photo_album(req: EventPhotoAlbumReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "ClubOrganizer")

    album_url = req.album_url.strip()
    parsed_url = urlparse(album_url)
    if parsed_url.scheme != "https" or (parsed_url.hostname or "").lower() != "drive.google.com":
        raise HTTPException(status_code=400, detail="Use a secure Google Drive album link.")
    caption = req.caption.strip()
    if not caption or len(caption) > 120:
        raise HTTPException(status_code=400, detail="Enter an album caption up to 120 characters.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()

    conn = backend["get_conn"]()
    try:
        event = backend["db_exec"](
            conn,
            "SELECT * FROM events WHERE college_id = ? AND event_id = ?",
            (college_id, req.event_id),
        ).fetchone()
        if not event:
            raise HTTPException(status_code=404, detail="Event not found.")
        if str(event["club_id"]).upper() != account["user_id"].upper():
            raise HTTPException(status_code=403, detail="You can only add photos to your club's events.")
        if not backend["_is_event_completed"](event):
            raise HTTPException(status_code=409, detail="Photo albums can be published after the event is completed.")

        album = {
            "album_id": f"ALB-{uuid.uuid4().hex[:12].upper()}",
            "event_id": req.event_id,
            "album_url": album_url,
            "caption": caption,
            "created_at": datetime.now().isoformat(timespec="seconds"),
        }
        backend["db_exec"](
            conn,
            "INSERT INTO event_photo_albums (college_id, album_id, event_id, club_id, album_url, caption, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (college_id, album["album_id"], req.event_id, account["user_id"], album_url, caption, album["created_at"]),
        )
        conn.commit()
        backend["_HOT_READ_CACHE"].invalidate_prefix(("events", college_id))
        return {"success": True, "album": album}
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
