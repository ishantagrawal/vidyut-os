-- Pre-Launch Security Audit [4.5] Supabase PostgreSQL RLS & Schema Hardening
-- Safe, idempotent migration for Supabase SQL Editor (public schema).
-- Enables & forces RLS on every application table, ensures tenant policies on
-- tenant-scoped tables and backend-only policies on global auth/tenant tables,
-- and revokes PostgREST (anon / authenticated) table & sequence privileges.

BEGIN;

DO $$
DECLARE
    tbl text;
    tenant_tables text[] := ARRAY[
        'users',
        'departments',
        'clubs',
        'events',
        'complaints',
        'notices',
        'ads',
        'event_photo_albums',
        'student_profile_requests',
        'student_password_reset_requests',
        'attendance_sessions',
        'attendance_records',
        'attendance_challenges',
        'attendance_logs',
        'warden_test_overrides',
        'leave_passes',
        'pass_scans',
        'webauthn_credentials',
        'webauthn_challenges',
        'push_subscriptions',
        'device_push_tokens',
        'notification_outbox',
        'hostels',
        'academic_year_rollovers',
        'security_audit_logs',
        'account_deletion_requests',
        'classroom_sessions',
        'classroom_attendance',
        'classroom_beacon_settings',
        'beacon_hardware_nodes',
        'academic_config',
        'attendance_v2_beacons',
        'attendance_v2_courses',
        'attendance_v2_course_enrollments',
        'attendance_v2_hostel_wing_members',
        'attendance_v2_sessions',
        'attendance_v2_session_roster',
        'attendance_v2_records',
        'attendance_v2_record_audit',
        'attendance_v2_student_devices',
        'attendance_v2_ble_batches',
        'attendance_v2_ios_ble_tokens',
        'attendance_v2_enrollment_windows',
        'attendance_v2_enrollment_campaigns',
        'attendance_v2_enrollment_campaign_students',
        'attendance_v2_pre_approved_staff',
        'attendance_v2_report_email_codes'
    ];
    global_tables text[] := ARRAY[
        'tenants',
        'rate_limit_buckets',
        'login_lockouts',
        'revoked_tokens'
    ];
BEGIN
    FOREACH tbl IN ARRAY tenant_tables LOOP
        IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_tenant_isolation', tbl);
            EXECUTE format(
                'CREATE POLICY %I ON public.%I USING (college_id = current_setting(''app.college_id'', true) OR current_setting(''app.college_id'', true) = ''*'') WITH CHECK (college_id = current_setting(''app.college_id'', true) OR current_setting(''app.college_id'', true) = ''*'')',
                tbl || '_tenant_isolation',
                tbl
            );
        END IF;
    END LOOP;

    FOREACH tbl IN ARRAY global_tables LOOP
        IF to_regclass(format('public.%I', tbl)) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_backend_only', tbl);
            EXECUTE format(
                'CREATE POLICY %I ON public.%I USING (NULLIF(current_setting(''app.college_id'', true), '''') IS NOT NULL) WITH CHECK (NULLIF(current_setting(''app.college_id'', true), '''') IS NOT NULL)',
                tbl || '_backend_only',
                tbl
            );
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon';
        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated';
        EXECUTE 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated';
        EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated';
    END IF;
END
$$;

COMMIT;
