-- SPDX-License-Identifier: AGPL-3.0-only
-- Unified Calendar Slice 2 HR compatibility helpers (#13257):
-- 1. Narrow SECURITY DEFINER helper ludy_hr.managed_interview_event_ids(uuid[]) so plain member
--    interviewers see HR interview blocks as read-only without exposing ludy_hr.candidate rows.
-- 2. Restate ludy_hr.public_interview_booking_view and ludy_hr.public_interview_booking_consume
--    verbatim from 20270413120000_ludy_hr_stage9d_interview_slots_pdpl.sql, adding accepted
--    internal event invite checks via ludy_kernel.calendar_event_attendee so interviewers cannot
--    be double-booked over accepted internal invites.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.managed_interview_event_ids(p_event_ids uuid[])
RETURNS TABLE (event_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL
     OR v_user IS NULL
     OR v_actor IS DISTINCT FROM 'user'
     OR p_event_ids IS NULL
     OR pg_catalog.cardinality(p_event_ids) = 0 THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT DISTINCT c.interview_event_id AS event_id
    FROM ludy_hr.candidate c
    INNER JOIN ludy_kernel.calendar_event e
      ON e.org_id = c.org_id
     AND e.id = c.interview_event_id
   WHERE c.org_id = v_org
     AND ludy_kernel.org_app_on(c.org_id, 'hr')
     AND c.erased_at IS NULL
     AND c.interview_event_id = ANY (p_event_ids)
     AND e.user_id = v_user;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) TO ludy_tenant;

-- Public read of available interview slots for an active 1-time token hash: returns zero candidate or interviewer PII.
CREATE OR REPLACE FUNCTION ludy_hr.public_interview_booking_view(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_rec record;
  v_slots jsonb;
BEGIN
  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    ibl.org_id,
    t.name AS org_name,
    ibl.slot_options,
    ibl.time_zone,
    ibl.expires_at,
    ibl.interviewer_user_id,
    c.interview_event_id AS candidate_interview_event_id,
    jo.title AS opening_title
    INTO v_rec
    FROM ludy_hr.interview_booking_link ibl
    JOIN ludy_kernel.tenant t ON t.org_id = ibl.org_id
    JOIN ludy_hr.candidate c
      ON c.org_id = ibl.org_id
     AND c.legal_entity_id = ibl.legal_entity_id
     AND c.id = ibl.candidate_id
    LEFT JOIN ludy_hr.job_opening jo
      ON jo.org_id = ibl.org_id
     AND jo.legal_entity_id = ibl.legal_entity_id
     AND jo.id = COALESCE(ibl.job_opening_id, c.opening_id)
   WHERE ibl.token_hash = v_hash
     AND ibl.status = 'active'
     AND ibl.expires_at > v_now
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr')
     AND c.erased_at IS NULL
     AND c.stage NOT IN ('hired', 'rejected')
     AND ibl.job_opening_id IS NOT DISTINCT FROM c.opening_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'startIso', elem->>'startIso',
      'endIso', elem->>'endIso'
    )
    ORDER BY (elem->>'startIso')::timestamptz ASC
  )
  INTO v_slots
  FROM pg_catalog.jsonb_array_elements(v_rec.slot_options) AS elem
  WHERE (elem->>'startIso')::timestamptz > v_now
    AND (elem->>'endIso')::timestamptz > (elem->>'startIso')::timestamptz
    AND (
      v_rec.interviewer_user_id IS NULL
      OR (
        NOT EXISTS (
          SELECT 1
            FROM ludy_kernel.calendar_event e
           WHERE e.org_id = v_rec.org_id
             AND e.user_id = v_rec.interviewer_user_id
             AND e.status = 'active'
             AND (v_rec.candidate_interview_event_id IS NULL OR e.id <> v_rec.candidate_interview_event_id)
             AND pg_catalog.tstzrange(e.starts_at, e.ends_at) && pg_catalog.tstzrange(
               (elem->>'startIso')::timestamptz,
               (elem->>'endIso')::timestamptz
             )
        )
        AND NOT EXISTS (
          SELECT 1
            FROM ludy_kernel.calendar_event_attendee a
            JOIN ludy_kernel.calendar_event e
              ON e.org_id = a.org_id
             AND e.id = a.event_id
           WHERE a.org_id = v_rec.org_id
             AND a.user_id = v_rec.interviewer_user_id
             AND a.rsvp_status = 'accepted'
             AND e.status = 'active'
             AND e.kind IN ('manual', 'time_off')
             AND (v_rec.candidate_interview_event_id IS NULL OR e.id <> v_rec.candidate_interview_event_id)
             AND pg_catalog.tstzrange(e.starts_at, e.ends_at) && pg_catalog.tstzrange(
               (elem->>'startIso')::timestamptz,
               (elem->>'endIso')::timestamptz
             )
        )
      )
    );

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_rec.org_id,
    'orgName', v_rec.org_name,
    'openingTitle', COALESCE(v_rec.opening_title, 'Phỏng vấn tuyển dụng'),
    'timeZone', v_rec.time_zone,
    'expiresAt', pg_catalog.to_char(v_rec.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'slots', COALESCE(v_slots, '[]'::jsonb)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_interview_booking_view(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_interview_booking_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_interview_booking_view(text) TO ludy_app;

-- Atomic 1-time slot consumption under FOR UPDATE + interviewer advisory lock: books role-only calendar_event
-- (zero candidate PII), updates candidate interview window + stage, and marks the capability link consumed.
CREATE OR REPLACE FUNCTION ludy_hr.public_interview_booking_consume(
  p_token_hash text,
  p_starts_at timestamptz,
  p_ends_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_lookup record;
  v_link record;
  v_cand record;
  v_interviewer uuid;
  v_old_event_user_id uuid := NULL;
  v_lock_uid uuid;
  v_slot_ok boolean := false;
  v_opening_title text := NULL;
  v_cal_title text;
  v_event_id uuid;
  v_next_stage text;
  v_command_id uuid := ludy_kernel.uuid_v7();
BEGIN
  IF v_hash !~ '^[0-9a-f]{64}$' OR p_starts_at IS NULL OR p_ends_at IS NULL OR p_ends_at <= p_starts_at THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Non-locking lookup first so we ALWAYS lock candidate -> host calendar -> link in global DAG order.
  SELECT ibl.org_id, ibl.legal_entity_id, ibl.candidate_id, ibl.id
    INTO v_lookup
    FROM ludy_hr.interview_booking_link ibl
   WHERE ibl.token_hash = v_hash;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT c.*
    INTO v_cand
    FROM ludy_hr.candidate c
   WHERE c.org_id = v_lookup.org_id
     AND c.legal_entity_id = v_lookup.legal_entity_id
     AND c.id = v_lookup.candidate_id
   FOR UPDATE;

  IF NOT FOUND OR v_cand.erased_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT ibl.*
    INTO v_link
    FROM ludy_hr.interview_booking_link ibl
   WHERE ibl.org_id = v_lookup.org_id
     AND ibl.id = v_lookup.id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant t
     WHERE t.org_id = v_link.org_id
       AND t.status = 'active'
       AND ludy_kernel.org_app_on(t.org_id, 'hr')
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_link.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_link.job_opening_id IS DISTINCT FROM v_cand.opening_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_link.status = 'booked' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_INTERVIEW_BOOKING_ALREADY_USED',
      'httpStatus', 409,
      'message', 'Liên kết đặt lịch phỏng vấn này đã được sử dụng'
    );
  END IF;

  IF v_link.status <> 'active' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_cand.stage IN ('hired', 'rejected') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_CANDIDATE_STAGE_FINAL',
      'httpStatus', 409,
      'message', 'Không thể đặt lịch phỏng vấn cho ứng viên đã nhận việc hoặc đã từ chối'
    );
  END IF;

  IF p_starts_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_INTERVIEW_BOOKING_SLOT_INVALID',
      'httpStatus', 422,
      'message', 'Khung giờ được chọn không còn nằm trong tương lai'
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(v_link.slot_options) AS elem
     WHERE (elem->>'startIso')::timestamptz = p_starts_at
       AND (elem->>'endIso')::timestamptz = p_ends_at
  )
  INTO v_slot_ok;

  IF NOT v_slot_ok THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_INTERVIEW_BOOKING_SLOT_INVALID',
      'httpStatus', 422,
      'message', 'Khung giờ được chọn không nằm trong danh sách mời phỏng vấn'
    );
  END IF;

  v_interviewer := v_link.interviewer_user_id;
  IF v_interviewer IS NULL OR NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_link.org_id
       AND m.user_id = v_interviewer
       AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_INTERVIEWER_INVALID',
      'httpStatus', 409,
      'message', 'Người phỏng vấn phải là thành viên hoạt động của tổ chức (không phải người chỉ xem)'
    );
  END IF;

  IF v_cand.interview_event_id IS NOT NULL THEN
    SELECT e.user_id
      INTO v_old_event_user_id
      FROM ludy_kernel.calendar_event e
     WHERE e.org_id = v_link.org_id
       AND e.id = v_cand.interview_event_id;
  END IF;

  -- Share host calendar lock key (`ludy_kernel.calendar_host:<org>:<uid>`) with CRM bookings in sorted order so concurrent CRM & HR bookings serialize cleanly.
  FOR v_lock_uid IN
    SELECT DISTINCT u
      FROM pg_catalog.unnest(ARRAY[v_old_event_user_id, v_interviewer]) AS u
     WHERE u IS NOT NULL
     ORDER BY u
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_kernel.calendar_host:' || v_link.org_id::text || ':' || v_lock_uid::text, 0)
    );
  END LOOP;

  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.calendar_event e
     WHERE e.org_id = v_link.org_id
       AND e.user_id = v_interviewer
       AND e.status = 'active'
       AND (v_cand.interview_event_id IS NULL OR e.id <> v_cand.interview_event_id)
       AND pg_catalog.tstzrange(e.starts_at, e.ends_at) && pg_catalog.tstzrange(p_starts_at, p_ends_at)
  ) OR EXISTS (
    SELECT 1
      FROM ludy_kernel.calendar_event_attendee a
      JOIN ludy_kernel.calendar_event e
        ON e.org_id = a.org_id
       AND e.id = a.event_id
     WHERE a.org_id = v_link.org_id
       AND a.user_id = v_interviewer
       AND a.rsvp_status = 'accepted'
       AND e.status = 'active'
       AND e.kind IN ('manual', 'time_off')
       AND (v_cand.interview_event_id IS NULL OR e.id <> v_cand.interview_event_id)
       AND pg_catalog.tstzrange(e.starts_at, e.ends_at) && pg_catalog.tstzrange(p_starts_at, p_ends_at)
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_INTERVIEW_SLOT_TAKEN',
      'httpStatus', 409,
      'message', 'Khung giờ này đã có lịch bận, hãy chọn giờ khác'
    );
  END IF;

  IF COALESCE(v_link.job_opening_id, v_cand.opening_id) IS NOT NULL THEN
    SELECT jo.title
      INTO v_opening_title
      FROM ludy_hr.job_opening jo
     WHERE jo.org_id = v_link.org_id
       AND jo.id = COALESCE(v_link.job_opening_id, v_cand.opening_id);
  END IF;

  -- Role-only calendar title: strictly zero candidate PII.
  v_cal_title := pg_catalog.left(
    CASE WHEN v_opening_title IS NOT NULL THEN 'Phỏng vấn: ' || v_opening_title ELSE 'Phỏng vấn tuyển dụng' END,
    200
  );

  -- Put old-event cancellation + new-event insert inside the same subtransaction so exclusion_violation rolls back BOTH.
  BEGIN
    IF v_cand.interview_event_id IS NOT NULL THEN
      UPDATE ludy_kernel.calendar_event e
         SET status = 'cancelled',
             cancelled_at = v_now
       WHERE e.org_id = v_link.org_id
         AND e.id = v_cand.interview_event_id
         AND e.status = 'active';
    END IF;

    INSERT INTO ludy_kernel.calendar_event (
      org_id,
      user_id,
      starts_at,
      ends_at,
      time_zone,
      title,
      kind,
      created_by,
      created_at
    ) VALUES (
      v_link.org_id,
      v_interviewer,
      p_starts_at,
      p_ends_at,
      v_link.time_zone,
      v_cal_title,
      'booking',
      COALESCE(v_link.created_by, v_interviewer),
      v_now
    )
    RETURNING id INTO v_event_id;
  EXCEPTION
    WHEN exclusion_violation THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'HR_INTERVIEW_SLOT_TAKEN',
        'httpStatus', 409,
        'message', 'Khung giờ này đã có lịch bận, hãy chọn giờ khác'
      );
  END;

  v_next_stage := CASE WHEN v_cand.stage IN ('applied', 'screening') THEN 'interview' ELSE v_cand.stage END;

  UPDATE ludy_hr.candidate c
     SET interview_event_id = v_event_id,
         interview_starts_at = p_starts_at,
         interview_ends_at = p_ends_at,
         stage = v_next_stage,
         updated_at = v_now
   WHERE c.org_id = v_link.org_id
     AND c.id = v_cand.id;

  IF v_next_stage <> v_cand.stage THEN
    INSERT INTO ludy_hr.candidate_stage_transition (
      org_id,
      legal_entity_id,
      candidate_id,
      from_stage,
      to_stage,
      occurred_at,
      created_by,
      created_at
    ) VALUES (
      v_link.org_id,
      v_cand.legal_entity_id,
      v_cand.id,
      v_cand.stage,
      v_next_stage,
      v_now,
      NULL,
      v_now
    );
  END IF;

  UPDATE ludy_hr.interview_booking_link ibl
     SET status = 'booked',
         chosen_starts_at = p_starts_at,
         chosen_ends_at = p_ends_at,
         booked_event_id = v_event_id,
         booked_at = v_now,
         updated_at = v_now
   WHERE ibl.org_id = v_link.org_id
     AND ibl.id = v_link.id;

  UPDATE ludy_hr.interview_booking_link ibl
     SET status = 'cancelled',
         cancelled_at = v_now,
         updated_at = v_now
   WHERE ibl.org_id = v_link.org_id
     AND ibl.candidate_id = v_cand.id
     AND ibl.id <> v_link.id
     AND ibl.status = 'active';

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_link.org_id,
    v_now,
    'system',
    NULL,
    'hr.recruiting.interview_booking.public_confirm',
    v_command_id,
    'ok',
    'hr.candidate',
    v_cand.id,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_link.id::text || ':' || v_command_id::text, 'UTF8')), 'hex'),
    pg_catalog.jsonb_build_object(
      'candidateId', v_cand.id,
      'legalEntityId', v_cand.legal_entity_id,
      'linkId', v_link.id,
      'interviewerUserId', v_interviewer,
      'eventId', v_event_id,
      'startsAt', pg_catalog.to_char(p_starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'endsAt', pg_catalog.to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'previousStage', v_cand.stage,
      'stage', v_next_stage,
      'previousEventId', v_cand.interview_event_id
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_link.org_id,
    'candidateId', v_cand.id,
    'openingTitle', COALESCE(v_opening_title, 'Phỏng vấn tuyển dụng'),
    'timeZone', v_link.time_zone,
    'startsAt', pg_catalog.to_char(p_starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endsAt', pg_catalog.to_char(p_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'bookedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_interview_booking_consume(text, timestamptz, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.public_interview_booking_consume(text, timestamptz, timestamptz) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_interview_booking_consume(text, timestamptz, timestamptz) TO ludy_app;
