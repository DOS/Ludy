-- SPDX-License-Identifier: AGPL-3.0-only
-- Unified Calendar Slice 3 (#13333, Refs #13237): privacy-preserving teammate free/busy overlay definer.
-- ludy_kernel.calendar_teammate_busy(uuid[], timestamptz, timestamptz) returns strictly
-- (user_id, starts_at, ends_at, availability) where availability is 'busy' or 'out_of_office'
-- for up to 5 active non-disabled teammates in the caller's sealed ctx_org_id() over at most 42 days.
-- Never returns event titles, join URLs, notes, external IDs, attendees, personal todo titles,
-- or HR leave categories, reasons, medical notes, or BHXH fields.
-- migration-lint: cross-module optional guarded reads of ludy_meetings.calendar_agenda and ludy_hr.leave_request/payroll_employee under org_app_on (#13333).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_teammate_busy(
  p_user_ids uuid[],
  p_from timestamptz,
  p_to timestamptz
)
RETURNS TABLE (
  user_id uuid,
  starts_at timestamptz,
  ends_at timestamptz,
  availability text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ids uuid[];
  v_valid_ids uuid[];
BEGIN
  IF v_org IS NULL
     OR v_user IS NULL
     OR v_actor IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_BUSY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant t
     WHERE t.org_id = v_org
       AND t.status = 'active'
  ) THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_BUSY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
     WHERE m.org_id = v_org
       AND m.user_id = v_user
       AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_BUSY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_from IS NULL
     OR p_to IS NULL
     OR p_to <= p_from
     OR (p_to - p_from) > interval '42 days 1 hour' THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_BUSY_RANGE_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_user_ids IS NULL OR pg_catalog.cardinality(p_user_ids) = 0 THEN
    RETURN;
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT u_id)
    INTO v_ids
    FROM pg_catalog.unnest(p_user_ids) AS u_id
   WHERE u_id IS NOT NULL;

  IF v_ids IS NULL OR pg_catalog.cardinality(v_ids) = 0 THEN
    RETURN;
  END IF;

  IF pg_catalog.cardinality(v_ids) > 5 THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_BUSY_TOO_MANY_USERS' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(m.user_id)
    INTO v_valid_ids
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
   WHERE m.org_id = v_org
     AND m.user_id = ANY (v_ids)
     AND u.disabled_at IS NULL;

  IF COALESCE(pg_catalog.cardinality(v_valid_ids), 0) <> pg_catalog.cardinality(v_ids) THEN
    RAISE EXCEPTION 'CALENDAR_TEAMMATE_NOT_MEMBER' USING ERRCODE = '42501';
  END IF;

  -- 1. Active kernel calendar_event rows owned by requested teammates (plus accepted internal invites).
  -- Never projects title, join_url, external_id, source_id, attendees, or personal todo text.
  RETURN QUERY
  WITH kernel_blocks AS (
    SELECT
      e.user_id,
      GREATEST(e.starts_at, p_from) AS starts_at,
      LEAST(e.ends_at, p_to) AS ends_at,
      CASE WHEN e.kind = 'time_off' THEN 'out_of_office'::text ELSE 'busy'::text END AS availability
    FROM ludy_kernel.calendar_event e
    WHERE e.org_id = v_org
      AND e.user_id = ANY (v_valid_ids)
      AND e.status = 'active'
      AND e.starts_at < p_to
      AND e.starts_at > (p_from - interval '31 days')
      AND e.ends_at > p_from

    UNION ALL

    SELECT
      a.user_id,
      GREATEST(e.starts_at, p_from) AS starts_at,
      LEAST(e.ends_at, p_to) AS ends_at,
      CASE WHEN e.kind = 'time_off' THEN 'out_of_office'::text ELSE 'busy'::text END AS availability
    FROM ludy_kernel.calendar_event_attendee a
    INNER JOIN ludy_kernel.calendar_event e
      ON e.org_id = a.org_id
     AND e.id = a.event_id
    WHERE a.org_id = v_org
      AND a.user_id = ANY (v_valid_ids)
      AND a.rsvp_status = 'accepted'
      AND e.status = 'active'
      AND e.kind IN ('manual', 'time_off')
      AND e.starts_at < p_to
      AND e.starts_at > (p_from - interval '31 days')
      AND e.ends_at > p_from
  )
  SELECT kb.user_id, kb.starts_at, kb.ends_at, kb.availability
    FROM kernel_blocks kb
   WHERE kb.ends_at > kb.starts_at
   ORDER BY kb.user_id, kb.starts_at, kb.ends_at, kb.availability
   LIMIT 2500;

  -- 2. Optional synced external meetings agenda rows (non-declined) when Meetings is active for the org.
  IF pg_catalog.to_regclass('ludy_meetings.calendar_agenda') IS NOT NULL
     AND ludy_kernel.org_app_on(v_org, 'meetings') THEN
    RETURN QUERY
    WITH agenda_blocks AS (
      SELECT
        a.user_id,
        GREATEST(
          CASE
            WHEN a.all_day THEN (((a.starts_at AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
            ELSE a.starts_at
          END,
          p_from
        ) AS starts_at,
        LEAST(
          CASE
            WHEN a.all_day THEN (((a.ends_at AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
            ELSE a.ends_at
          END,
          p_to
        ) AS ends_at,
        'busy'::text AS availability
      FROM ludy_meetings.calendar_agenda a
      INNER JOIN ludy_kernel.calendar_connection c
        ON c.org_id = a.org_id
       AND c.id = a.connection_id
      WHERE a.org_id = v_org
        AND a.user_id = ANY (v_valid_ids)
        AND c.status = 'active'
        AND c.read_events = true
        AND a.rsvp_status <> 'declined'
        AND (
          (a.all_day = false AND a.starts_at < p_to AND a.ends_at > p_from)
          OR (a.all_day = true AND a.starts_at < (p_to + interval '1 day') AND a.ends_at > (p_from - interval '1 day'))
        )
    )
    SELECT ab.user_id, ab.starts_at, ab.ends_at, ab.availability
      FROM agenda_blocks ab
     WHERE ab.ends_at > ab.starts_at
     ORDER BY ab.user_id, ab.starts_at, ab.ends_at
     LIMIT 2500;
  END IF;

  -- 3. Optional approved HR leave requests mapped strictly to 'out_of_office' when HR is active for the org.
  -- Zero leave kind, reason, medical note, hospital discharge, or BHXH fields are ever projected.
  IF pg_catalog.to_regclass('ludy_hr.leave_request') IS NOT NULL
     AND pg_catalog.to_regclass('ludy_hr.payroll_employee') IS NOT NULL
     AND ludy_kernel.org_app_on(v_org, 'hr') THEN
    RETURN QUERY
    WITH hr_blocks AS (
      SELECT
        pe.user_id,
        GREATEST((lr.start_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'), p_from) AS starts_at,
        LEAST((((lr.end_on + 1)::timestamp) AT TIME ZONE 'Asia/Ho_Chi_Minh'), p_to) AS ends_at,
        'out_of_office'::text AS availability
      FROM ludy_hr.leave_request lr
      INNER JOIN ludy_hr.payroll_employee pe
        ON pe.org_id = lr.org_id
       AND pe.id = lr.employee_id
      WHERE lr.org_id = v_org
        AND pe.user_id = ANY (v_valid_ids)
        AND pe.erased_at IS NULL
        AND lr.status = 'approved'
        AND (lr.start_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') < p_to
        AND (((lr.end_on + 1)::timestamp) AT TIME ZONE 'Asia/Ho_Chi_Minh') > p_from
    )
    SELECT hb.user_id, hb.starts_at, hb.ends_at, hb.availability
      FROM hr_blocks hb
     WHERE hb.ends_at > hb.starts_at
     ORDER BY hb.user_id, hb.starts_at, hb.ends_at
     LIMIT 1000;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION ludy_kernel.calendar_teammate_busy(uuid[], timestamptz, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.calendar_teammate_busy(uuid[], timestamptz, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_teammate_busy(uuid[], timestamptz, timestamptz) TO ludy_app;
