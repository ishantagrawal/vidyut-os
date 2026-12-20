"""Unified single-roundtrip portal bootstrap route."""

import json
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, FastAPI, HTTPException, Request

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


@router.get("/api/portal/bootstrap")
def portal_bootstrap(request: Request, hostel_block: str = "All"):
    """
    Fetches all portal data in 1 pooled connection instead of 6 parallel HTTP calls.
    """
    account = request.state.user
    role = account["role"]
    uid = account["user_id"].upper()
    if role == "StudentOnboarding":
        raise HTTPException(status_code=403, detail="Student Onboarding Staff do not use the campus portal bootstrap.")
    if role == "Warden":
        h_block = str(account.get("hostel_block") or "").strip()
        if not h_block or h_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
    else:
        h_block = account.get("hostel_block") or hostel_block or "All"

    backend = get_backend(request, _backend)
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    db_exec = backend["db_exec"]
    sanitize_user = backend["_sanitize_user_dict"]
    conn = backend["get_conn"]()
    try:
        # 1. Complaints
        base_query = """
            SELECT complaints.*,
                   COALESCE(NULLIF(complaints.wing, ''), users.wing, '') AS resolved_wing,
                   COALESCE(users.phone, '') AS student_phone
            FROM complaints
            LEFT JOIN users
              ON users.college_id = complaints.college_id
             AND UPPER(users.user_id) = UPPER(complaints.student_id)
        """
        if role == "Student":
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.student_id) = ? ORDER BY complaints.created_at DESC",
                (college_id, uid),
            ).fetchall()
        elif role == "Warden":
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND LOWER(complaints.hostel_block) = LOWER(?) ORDER BY complaints.created_at DESC",
                (college_id, h_block),
            ).fetchall()
        elif role == "Staff":
            dept_key = (account.get("department") or uid).strip().upper()
            dept_row = db_exec(
                conn,
                "SELECT * FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row:
                c_rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND (UPPER(complaints.category) = ? OR LOWER(complaints.routed_to) = LOWER(?)) ORDER BY complaints.created_at DESC",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                c_rows = db_exec(
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.category) = ? ORDER BY complaints.created_at DESC",
                    (college_id, dept_key),
                ).fetchall()
        elif role in {"Dean", "Founder"}:
            c_rows = db_exec(
                conn,
                f"{base_query} WHERE complaints.college_id = ? ORDER BY complaints.created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            c_rows = []

        complaints = []
        for r in c_rows:
            item = dict(r)
            item["wing"] = item.pop("resolved_wing", item.get("wing") or "")
            item["phone"] = item.pop("student_phone", item.get("phone") or "")
            item["student_phone"] = item["phone"]
            complaints.append(item)

        # 2. Departments
        if h_block and h_block not in {"All", "Day Scholar"}:
            d_rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ? AND (departments.type = 'Central' OR LOWER(departments.hostel_block) = LOWER(?))",
                (college_id, h_block),
            ).fetchall()
        else:
            d_rows = db_exec(
                conn,
                "SELECT departments.*, users.email AS login_email FROM departments LEFT JOIN users ON users.college_id = departments.college_id AND UPPER(users.user_id) = UPPER(departments.id) WHERE departments.college_id = ?",
                (college_id,),
            ).fetchall()
        departments = [dict(r) for r in d_rows]

        # 3. Events
        e_rows = db_exec(conn, "SELECT * FROM events WHERE college_id = ? ORDER BY date DESC", (college_id,)).fetchall()
        album_rows = db_exec(
            conn,
            "SELECT album_id, event_id, album_url, caption, created_at FROM event_photo_albums WHERE college_id = ? ORDER BY created_at DESC",
            (college_id,),
        ).fetchall()
        albums_by_event: Dict[str, List[Dict]] = {}
        for album_row in album_rows:
            album = dict(album_row)
            albums_by_event.setdefault(album["event_id"], []).append(album)

        is_event_completed = backend["_is_event_completed"]
        feedback_without_identity = backend["_event_feedback_without_identity"]
        events = []
        for r in e_rows:
            d = dict(r)
            d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
            d["rsvps"] = json.loads(d["rsvps"] or "[]")
            raw_feedbacks = json.loads(d["feedbacks"] or "[]")
            d["feedback_submitted"] = (
                role == "Student"
                and any(
                    str(item.get("student_id", "")).upper() == uid
                    for item in raw_feedbacks
                    if isinstance(item, dict)
                )
            )
            d["is_completed"] = is_event_completed(d)
            d["feedbacks"] = feedback_without_identity(raw_feedbacks)
            d["ai_audit"] = json.loads(d["ai_audit"] or "{}") if d["ai_audit"] else None
            d["photo_albums"] = albums_by_event.get(d["event_id"], [])
            events.append(d)

        # 4. Clubs
        cl_rows = db_exec(conn, "SELECT * FROM clubs WHERE college_id = ? ORDER BY club_id ASC", (college_id,)).fetchall()
        clubs = []
        for r in cl_rows:
            d = dict(r)
            d["members"] = json.loads(d["members"] or "[]")
            d["gallery"] = json.loads(d["gallery"] or "[]")
            clubs.append(d)

        # 5. Notices
        if role == "ClubOrganizer":
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND UPPER(club_id) = ? ORDER BY created_at DESC",
                (college_id, uid),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            n_rows = db_exec(
                conn,
                "SELECT * FROM notices WHERE college_id = ? AND status = 'Approved' ORDER BY created_at DESC",
                (college_id,),
            ).fetchall()
        notices = []
        for r in n_rows:
            d = dict(r)
            d["custom_fields"] = json.loads(d["custom_fields"] or "[]")
            notices.append(d)

        # 7. Hostel Students (for Warden / Dean / Founder)
        students = []
        if role in {"Warden", "Dean", "Founder"}:
            if role == "Warden" and h_block != "All":
                s_rows = db_exec(
                    conn,
                    "SELECT * FROM users WHERE college_id = ? AND role = 'Student' "
                    "AND LOWER(hostel_block) = LOWER(?) ORDER BY user_id ASC",
                    (college_id, h_block),
                ).fetchall()
            else:
                s_rows = db_exec(
                    conn,
                    "SELECT * FROM users WHERE college_id = ? AND role = 'Student' ORDER BY user_id ASC",
                    (college_id,),
                ).fetchall()
            students = [sanitize_user(r) for r in s_rows]

        hostel_rows = db_exec(
            conn,
            "SELECT hostel_id, name, wings_json, wing_beacons_json, attendance_test_mode FROM hostels WHERE college_id = ? AND enabled = 1 ORDER BY name",
            (college_id,),
        ).fetchall()
        hostels = [
            {
                "hostel_id": row["hostel_id"],
                "name": row["name"],
                "wings": json.loads(row["wings_json"] or "[]"),
                "wing_beacons": json.loads(row["wing_beacons_json"] or "{}"),
                "attendance_test_mode": bool(row["attendance_test_mode"]),
            }
            for row in hostel_rows
        ]
        tenant = request.state.tenant
        portal_user_row = db_exec(
            conn,
            """
            SELECT user_id, full_name, role, authority_title, institute_id, hostel_block,
                   year, room, phone, email, department, wing, guardian_phone,
                   guardian_whatsapp_consent, biometric_status, biometric_cred_id,
                   device_token_hash, device_public_key, face_reference_encrypted,
                   face_embedding_encrypted, enroll_window_until, ble_roll_id
            FROM users
            WHERE college_id = ? AND UPPER(user_id) = ?
            """,
            (college_id, uid),
        ).fetchone()
        portal_user = sanitize_user(portal_user_row) if portal_user_row else {}

        profile_requests = (
            backend["list_warden_profile_requests"](conn, h_block)
            if role == "Warden"
            else []
        )

        leave_pass_rows = []
        if role == "Student":
            leave_pass_rows = db_exec(
                conn,
                "SELECT * FROM leave_passes WHERE college_id = ? AND UPPER(student_id) = ? ORDER BY created_at DESC LIMIT 100",
                (college_id, uid),
            ).fetchall()
        elif role == "Warden":
            leave_pass_rows = db_exec(
                conn,
                """
                SELECT * FROM leave_passes
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)
                  AND status IN ('Pending', 'Pending Warden Approval', 'Approved')
                ORDER BY created_at DESC
                """,
                (college_id, h_block),
            ).fetchall()
        elif role == "Dean":
            if h_block and h_block.casefold() != "all":
                leave_pass_rows = db_exec(
                    conn,
                    "SELECT * FROM leave_passes WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) ORDER BY created_at DESC LIMIT 500",
                    (college_id, h_block),
                ).fetchall()
            else:
                leave_pass_rows = db_exec(
                    conn,
                    "SELECT * FROM leave_passes WHERE college_id = ? ORDER BY created_at DESC LIMIT 500",
                    (college_id,),
                ).fetchall()
        sanitized_pass = backend["sanitized_pass"]
        leave_passes = []
        for row in leave_pass_rows:
            item = sanitized_pass(row, include_parent_phone=role in {"Warden", "Dean"})
            leave_passes.append(item)

        local_today = datetime.now(backend["ZoneInfo"](tenant["timezone"])).date().isoformat()
        if role == "Student":
            attendance_rows = db_exec(
                conn,
                """
                SELECT * FROM attendance_logs
                WHERE college_id = ? AND UPPER(student_id) = ?
                ORDER BY date DESC, time DESC LIMIT 30
                """,
                (college_id, uid),
            ).fetchall()
        elif role == "Warden":
            attendance_rows = db_exec(
                conn,
                """
                SELECT * FROM attendance_logs
                WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) AND date = ?
                ORDER BY time DESC
                """,
                (college_id, h_block, local_today),
            ).fetchall()
        elif role == "Dean":
            if h_block and h_block.casefold() != "all":
                attendance_rows = db_exec(
                    conn,
                    """
                    SELECT * FROM attendance_logs
                    WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?) AND date = ?
                    ORDER BY time DESC
                    """,
                    (college_id, h_block, local_today),
                ).fetchall()
            else:
                attendance_rows = db_exec(
                    conn,
                    "SELECT * FROM attendance_logs WHERE college_id = ? AND date = ? ORDER BY time DESC",
                    (college_id, local_today),
                ).fetchall()
        else:
            attendance_rows = []
        attendance_logs = [dict(row) for row in attendance_rows]
        ads = []
        if role == "Student":
            ads = [
                dict(row)
                for row in db_exec(
                    conn,
                    """
                    SELECT college_id, ad_id, sponsor_tag, title, subtitle, badge_text, cta_text,
                           target_url, image_url, bg_gradient, created_at, expires_at
                    FROM ads
                    WHERE college_id = ? AND expires_at > ?
                    ORDER BY created_at DESC
                    """,
                    (
                        college_id,
                        datetime.now().isoformat(timespec="seconds"),
                    ),
                ).fetchall()
            ]
        if not tenant["modules"].get("grievances", False):
            complaints = []
            departments = []
        if not tenant["modules"].get("event_radar", False):
            events = []
            clubs = []
            notices = []
        if not tenant["modules"].get("gate_outpass", False):
            leave_passes = []
        if not tenant["modules"].get("attendance", False):
            attendance_logs = []
        return {
            "complaints": complaints,
            "departments": departments,
            "events": events,
            "clubs": clubs,
            "notices": notices,
            "ads": ads,
            "students": students,
            "user": portal_user,
            "profile_requests": profile_requests,
            "leave_passes": leave_passes,
            "attendance_logs": attendance_logs,
            "tenant": {
                "college_id": tenant["college_id"],
                "college_name": tenant["college_name"],
                "logo_url": tenant["logo_url"],
                "modules": tenant["modules"],
            },
            "hostels": hostels,
        }
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
