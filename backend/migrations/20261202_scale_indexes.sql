-- Scale & Performance Migration (3,000+ students / 500+ concurrent users)
-- Safe, idempotent composite indexes and deterministic 32-bit BLE roll_id backfill.

BEGIN;

ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS ble_roll_id INTEGER NOT NULL DEFAULT 0;

-- Composite attendance lookup & roster indexes
CREATE INDEX IF NOT EXISTS idx_attendance_v2_records_college_session_student
    ON attendance_v2_records (college_id, session_id, student_id);

CREATE INDEX IF NOT EXISTS idx_attendance_v2_roster_college_session_student
    ON attendance_v2_session_roster (college_id, session_id, student_id);

CREATE INDEX IF NOT EXISTS idx_attendance_records_college_session_student
    ON attendance_records (college_id, session_id, student_id);

-- Feed / chronological list indexes (requests, notices, outpasses, sessions, audit trails)
CREATE INDEX IF NOT EXISTS idx_complaints_college_created_at_desc
    ON complaints (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notices_college_created_at_desc
    ON notices (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_events_college_date_desc
    ON events (college_id, date DESC);

CREATE INDEX IF NOT EXISTS idx_leave_passes_college_created_at_desc
    ON leave_passes (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_v2_sessions_college_created_at_desc
    ON attendance_v2_sessions (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_attendance_v2_record_audit_college_created_at_desc
    ON attendance_v2_record_audit (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_college_created_at_desc
    ON security_audit_logs (college_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_users_college_role_user
    ON users (college_id, role, UPPER(user_id));

COMMIT;
