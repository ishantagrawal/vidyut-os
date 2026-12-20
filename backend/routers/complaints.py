"""Hostel and central grievance / complaint routes."""

import uuid
from datetime import datetime
from html import escape as html_escape
from typing import Any, Dict, Optional

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

from . import get_backend

router = APIRouter()
_backend: Optional[Dict[str, Any]] = None


class ComplaintCreateReq(BaseModel):
    student_id: Optional[str] = Field(default="", max_length=64)
    category: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=2000)


class StaffResolveReq(BaseModel):
    ticket_id: str = Field(min_length=1, max_length=64)
    status: Optional[str] = Field(default="Awaiting Confirmation", max_length=60)
    staff_remark: Optional[str] = Field(default="", max_length=1000)
    remark: Optional[str] = Field(default="", max_length=1000)


class StudentVerifyReq(BaseModel):
    ticket_id: str = Field(min_length=1, max_length=64)
    satisfied: bool


class HostelComplaintStatusReq(BaseModel):
    status: str = Field(min_length=1, max_length=60)
    staff_remark: Optional[str] = Field(default="", max_length=1000)
    remark: Optional[str] = Field(default="", max_length=1000)


_ALLOWED_COMPLAINT_STATUSES = frozenset(
    {
        "SUBMITTED",
        "IN_PROGRESS",
        "RESOLVED",
        "Pending",
        "In Progress",
        "Awaiting Confirmation",
        "Completed",
        "Reopened",
        "Rejected",
    }
)

_COMPLAINT_TRANSITIONS = {
    "SUBMITTED": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "PENDING": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "REOPENED": {"IN_PROGRESS", "RESOLVED", "In Progress", "Awaiting Confirmation", "Completed", "Rejected"},
    "IN_PROGRESS": {"RESOLVED", "Awaiting Confirmation", "Completed", "Rejected"},
    "IN PROGRESS": {"RESOLVED", "Awaiting Confirmation", "Completed", "Rejected"},
    "AWAITING CONFIRMATION": {"RESOLVED", "Completed", "Rejected"},
}


def _apply_complaint_status_update(
    *,
    ticket_id: str,
    status: str,
    remark: str,
    request: Request,
):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Warden", "Dean", "Founder", "Staff")
    normalized_target = (status or "RESOLVED").strip()
    if normalized_target not in _ALLOWED_COMPLAINT_STATUSES:
        raise HTTPException(status_code=400, detail="Unsupported complaint status.")
    resolved_at = datetime.now().strftime("%Y-%m-%d, %I:%M %p")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()

    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        role = account.get("role")
        if role == "Warden":
            if str(existing["hostel_block"] or "").casefold() != str(account.get("hostel_block") or "").casefold():
                raise HTTPException(status_code=403, detail="You can only update complaints in your assigned hostel.")
        elif role == "Staff":
            dept_key = str(account.get("department") or account.get("user_id") or "").strip().upper()
            dept_row = backend["db_exec"](
                conn,
                "SELECT title FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            allowed_titles = {dept_key.casefold()}
            if dept_row and dept_row["title"]:
                allowed_titles.add(str(dept_row["title"]).casefold())
            cat_val = str(existing["category"] or "").strip().casefold()
            routed_val = str(existing["routed_to"] or "").strip().casefold()
            if cat_val not in allowed_titles and routed_val not in allowed_titles:
                raise HTTPException(status_code=403, detail="You can only update complaints routed to your department.")

        current_key = str(existing["status"] or "SUBMITTED").strip().upper()
        allowed_next = _COMPLAINT_TRANSITIONS.get(current_key, set())
        if normalized_target not in allowed_next:
            raise HTTPException(
                status_code=409,
                detail=f"Cannot transition complaint from {existing['status']} to {normalized_target}.",
            )

        backend["db_exec"](
            conn,
            "UPDATE complaints SET status = ?, staff_remark = ?, resolved_at = ? WHERE college_id = ? AND ticket_id = ?",
            (normalized_target, remark, resolved_at, college_id, ticket_id),
        )
        conn.commit()
        row = backend["db_exec"](
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if existing["student_id"]:
            backend["send_push_notification"](
                str(existing["student_id"]),
                f"Complaint {normalized_target}",
                f"Ticket {ticket_id} is now {normalized_target}.",
                data={"type": "complaint_update", "ticket_id": ticket_id, "status": normalized_target},
                college_id=college_id,
            )
        return {"success": True, "ticket": dict(row) if row else {}}
    finally:
        conn.close()


@router.get("/api/complaints")
def get_complaints(
    request: Request,
    wing: str = "",
    category: str = "",
    hostel_block: str = "",
    status: str = "",
    student_id: str = "",
):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Student", "Staff", "Warden", "Dean", "Founder")
    role = account["role"]
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    if role == "Student" and student_id and student_id.strip().upper() != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="Students can only view their own complaints.")
    if role == "Warden":
        warden_hostel = str(account.get("hostel_block") or "").strip()
        if not warden_hostel or warden_hostel.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
        if hostel_block and hostel_block.strip().casefold() not in {"", "all", warden_hostel.casefold()}:
            raise HTTPException(status_code=403, detail="Wardens can only view complaints in their assigned hostel.")
    conn = backend["get_conn"]()
    try:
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
            rows = backend["db_exec"](
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.student_id) = ? ORDER BY complaints.created_at DESC",
                (college_id, account["user_id"].upper()),
            ).fetchall()
        elif role == "Staff":
            dept_key = (account["department"] or account["user_id"]).strip().upper()
            dept_row = backend["db_exec"](
                conn,
                "SELECT * FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row:
                rows = backend["db_exec"](
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND (UPPER(complaints.category) = ? OR LOWER(complaints.routed_to) = LOWER(?)) ORDER BY complaints.created_at DESC",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                rows = backend["db_exec"](
                    conn,
                    f"{base_query} WHERE complaints.college_id = ? AND UPPER(complaints.category) = ? ORDER BY complaints.created_at DESC",
                    (college_id, dept_key),
                ).fetchall()
        elif role == "Warden":
            rows = backend["db_exec"](
                conn,
                f"{base_query} WHERE complaints.college_id = ? AND LOWER(complaints.hostel_block) = LOWER(?) ORDER BY complaints.created_at DESC",
                (college_id, account["hostel_block"]),
            ).fetchall()
        elif role in {"Dean", "Founder"}:
            rows = backend["db_exec"](
                conn,
                f"{base_query} WHERE complaints.college_id = ? ORDER BY complaints.created_at DESC",
                (college_id,),
            ).fetchall()
        else:
            rows = []
    finally:
        conn.close()

    matched = [dict(r) for r in rows]
    for item in matched:
        item["wing"] = item.pop("resolved_wing", item.get("wing") or "")
        item["phone"] = item.pop("student_phone", item.get("phone") or "")
        item["student_phone"] = item["phone"]

    if hostel_block and hostel_block.strip().casefold() != "all":
        hb_key = hostel_block.strip().casefold()
        matched = [c for c in matched if str(c.get("hostel_block") or "").strip().casefold() == hb_key]
    if wing and wing.strip().casefold() != "all":
        wing_key = wing.strip().casefold()
        matched = [c for c in matched if str(c.get("wing") or "").strip().casefold() == wing_key]
    if category and category.strip().casefold() != "all":
        cat_key = category.strip().casefold()
        matched = [c for c in matched if (c.get("category") or "").casefold() == cat_key or (c.get("routed_to") or "").casefold() == cat_key]
    if status and status.strip().casefold() != "all":
        st_key = status.strip().casefold()
        matched = [c for c in matched if str(c.get("status") or "").strip().casefold() == st_key]
    return matched


@router.post("/api/complaints")
def create_complaint(req: ComplaintCreateReq, request: Request):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Student")
    if req.student_id and req.student_id.strip().upper() != str(account["user_id"]).upper():
        raise HTTPException(status_code=403, detail="Students can only create complaints for their own account.")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        student = backend["db_exec"](
            conn,
            "SELECT * FROM users WHERE college_id = ? AND UPPER(user_id) = ? AND role = 'Student'",
            (college_id, account["user_id"].upper()),
        ).fetchone()
        if not student:
            raise HTTPException(status_code=404, detail="Student not found")
        if (student["hostel_block"] or "").strip().lower() == "day scholar":
            raise HTTPException(status_code=403, detail="Hostel complaints are only available for Hostel Residents.")
        dept_obj = backend["db_exec"](
            conn,
            "SELECT * FROM departments WHERE college_id = ? AND (UPPER(id) = ? OR LOWER(title) = LOWER(?))",
            (college_id, req.category.upper(), req.category),
        ).fetchone()
        routed_title = dept_obj["title"] if dept_obj else req.category
        cat_id = dept_obj["id"] if dept_obj else req.category.upper()
        ticket_id = f"TKT-{uuid.uuid4().hex[:12].upper()}"
        created_at = datetime.now().strftime("%Y-%m-%d, %I:%M %p")
        backend["db_exec"](
            conn,
            "INSERT INTO complaints (college_id, ticket_id, student_id, student_name, hostel_block, room, year, department, category, summary, description, status, routed_to, staff_remark, created_at, resolved_at, wing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                college_id, ticket_id, student["user_id"], student["full_name"], student["hostel_block"],
                student["room"], student["year"], student["department"], cat_id, req.summary,
                req.description, "SUBMITTED", routed_title, "", created_at, "", student["wing"] or "",
            ),
        )
        conn.commit()
        backend["send_push_notification"](
            cat_id,
            "New Complaint Assigned",
            f"{req.summary[:100]} ({student['hostel_block']} {student['room'] or ''})".strip(),
            data={"type": "complaint_assigned", "ticket_id": ticket_id, "category": cat_id},
            college_id=college_id,
        )
        return {
            "success": True,
            "ticket": {
                "ticket_id": ticket_id,
                "summary": req.summary,
                "status": "SUBMITTED",
                "wing": student["wing"] or "",
                "hostel_block": student["hostel_block"],
            },
        }
    finally:
        conn.close()


@router.post("/api/complaints/update")
@router.post("/api/complaints/staff-resolve")
def staff_resolve(req: StaffResolveReq, request: Request):
    backend = get_backend(request, _backend)
    return backend["_apply_complaint_status_update"](
        ticket_id=req.ticket_id.strip(),
        status=(req.status or "Awaiting Confirmation").strip(),
        remark=(req.staff_remark or req.remark or "").strip(),
        request=request,
    )


@router.post("/api/hostel/complaints/{ticket_id}/status")
def update_hostel_complaint_status(ticket_id: str, req: HostelComplaintStatusReq, request: Request):
    backend = get_backend(request, _backend)
    return backend["_apply_complaint_status_update"](
        ticket_id=ticket_id.strip(),
        status=req.status.strip(),
        remark=(req.staff_remark or req.remark or "").strip(),
        request=request,
    )


@router.post("/api/complaints/student-verify")
def student_verify(req: StudentVerifyReq, request: Request):
    backend = get_backend(request, _backend)
    student = backend["_require_roles"](request, "Student")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    new_status = "RESOLVED" if req.satisfied else "Reopened"
    conn = backend["get_conn"]()
    try:
        existing = backend["db_exec"](
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, req.ticket_id),
        ).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        if str(existing["student_id"] or "").upper() != str(student["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only verify your own complaints.")
        backend["db_exec"](
            conn,
            "UPDATE complaints SET status = ? WHERE college_id = ? AND ticket_id = ? AND UPPER(student_id) = ?",
            (new_status, college_id, req.ticket_id, str(student["user_id"]).upper()),
        )
        conn.commit()
        row = backend["db_exec"](
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ? AND UPPER(student_id) = ?",
            (college_id, req.ticket_id, str(student["user_id"]).upper()),
        ).fetchone()
        return {"success": True, "ticket": dict(row) if row else {}}
    finally:
        conn.close()


@router.get("/api/complaints/export-pdf", response_class=HTMLResponse)
def export_pdf(hostel_block: str = "All", request: Request = None):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Warden", "Dean", "Founder", "Staff")
    role = account.get("role")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    if role == "Warden":
        hostel_block = account.get("hostel_block") or ""
        if not hostel_block or hostel_block.casefold() == "all":
            raise HTTPException(status_code=403, detail="Your Warden account is not assigned to a hostel.")
    conn = backend["get_conn"]()
    try:
        if role == "Staff":
            dept_key = str(account.get("department") or account.get("user_id") or "").strip().upper()
            dept_row = backend["db_exec"](
                conn,
                "SELECT title FROM departments WHERE college_id = ? AND UPPER(id) = ?",
                (college_id, dept_key),
            ).fetchone()
            if dept_row and dept_row["title"]:
                rows = backend["db_exec"](
                    conn,
                    "SELECT * FROM complaints WHERE college_id = ? AND (UPPER(category) = ? OR LOWER(routed_to) = LOWER(?))",
                    (college_id, dept_key, dept_row["title"]),
                ).fetchall()
            else:
                rows = backend["db_exec"](
                    conn,
                    "SELECT * FROM complaints WHERE college_id = ? AND UPPER(category) = ?",
                    (college_id, dept_key),
                ).fetchall()
        elif hostel_block != "All":
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM complaints WHERE college_id = ? AND LOWER(hostel_block) = LOWER(?)",
                (college_id, hostel_block),
            ).fetchall()
        else:
            rows = backend["db_exec"](
                conn,
                "SELECT * FROM complaints WHERE college_id = ?",
                (college_id,),
            ).fetchall()
    finally:
        conn.close()
    tr_html = "".join([
        f"<tr><td>{html_escape(str(c['ticket_id'] or ''))}</td><td>{html_escape(str(c['student_name'] or ''))} ({html_escape(str(c['student_id'] or ''))})</td><td>{html_escape(str(c['hostel_block'] or ''))} ({html_escape(str(c['room'] or ''))})</td><td>{html_escape(str(c['routed_to'] or ''))}</td><td>{html_escape(str(c['summary'] or ''))}</td><td>{html_escape(str(c['status'] or ''))}</td><td>{html_escape(str(c['created_at'] or ''))}</td></tr>"
        for c in rows
    ])
    html = f"""
    <html><head><title>SVNIT Grievance Report</title>
    <style>body{{font-family:'Inter',Arial,sans-serif;padding:30px;color:#111827;}} table{{width:100%;border-collapse:collapse;margin-top:20px;}} th,td{{border:1px solid #d1d5db;padding:10px;text-align:left;font-size:13px;}} th{{background:#f3f4f6;}}</style>
    </head><body onload="window.print()">
    <h2>Sardar Vallabhbhai National Institute of Technology, Surat</h2>
    <h3>Official Hostel Grievance Audit Report</h3>
    <p><strong>Hostel Scope:</strong> {html_escape(hostel_block)} | <strong>Total Tickets:</strong> {len(rows)} | <strong>Generated:</strong> {datetime.now().strftime('%Y-%m-%d %H:%M')}</p>
    <table><thead><tr><th>Ticket ID</th><th>Resident</th><th>Hostel & Room</th><th>Department</th><th>Summary</th><th>Status</th><th>Timestamp</th></tr></thead>
    <tbody>{tr_html}</tbody></table></body></html>
    """
    return HTMLResponse(content=html)


@router.post("/api/complaints/delete")
def delete_complaint(ticket_id: str = Query(...), request: Request = None):
    backend = get_backend(request, _backend)
    account = backend["_require_roles"](request, "Student", "Warden", "Dean", "Founder")
    college_id = backend["ACTIVE_COLLEGE_ID"].get()
    conn = backend["get_conn"]()
    try:
        row = backend["db_exec"](
            conn,
            "SELECT * FROM complaints WHERE college_id = ? AND ticket_id = ?",
            (college_id, ticket_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Complaint not found.")
        role = account["role"]
        if role == "Student" and str(row["student_id"]).upper() != str(account["user_id"]).upper():
            raise HTTPException(status_code=403, detail="You can only delete your own complaints.")
        if role == "Warden" and str(row["hostel_block"] or "").casefold() != str(account.get("hostel_block") or "").casefold():
            raise HTTPException(status_code=403, detail="You can only delete complaints in your assigned hostel.")
        backend["db_exec"](conn, "DELETE FROM complaints WHERE college_id = ? AND ticket_id = ?", (college_id, ticket_id))
        conn.commit()
        return {"success": True, "message": "Complaint deleted."}
    finally:
        conn.close()


def install(app: FastAPI, backend: Dict[str, Any]) -> None:
    global _backend
    _backend = backend
    app.state.router_backend = backend
    app.include_router(router)
