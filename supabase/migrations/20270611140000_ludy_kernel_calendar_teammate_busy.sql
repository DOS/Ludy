-- SPDX-License-Identifier: AGPL-3.0-only
-- Unified Calendar Slice 3 (#13333, Refs #13237): privacy-preserving teammate free/busy overlay definer.
-- ludy_kernel.calendar_teammate_busy(uuid[], timestamptz, timestamptz) returns strictly
-- (user_id, starts_at, ends_at, availability) where availability is 'busy' or 'out_of_office'
-- for up to 5 active non-disabled teammates in the caller's sealed ctx_org_id() over at most 42 days.
-- Never returns event titles, join URLs, notes, external IDs, attendees, personal todo titles,
-- or HR leave categories, reasons, medical notes, or BHXH fields.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module optional guarded reads of ludy_meetings.calendar_agenda and ludy_hr.leave_request/payroll_employee under org_app_on (#13333).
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
  v_caller_role text;
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
  v_has_le_wildcard boolean := COALESCE('*' = ANY (v_le_scope), false);
  v_ids uuid[];
  v_valid_ids uuid[];
  v_exclude_apps_raw text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('ludy.calendar_busy_exclude_apps', true)), '');
  v_exclude_apps text[] := COALESCE(pg_catalog.string_to_array(v_exclude_apps_raw, ','), ARRAY[]::text[]);
  v_exclude_event_raw text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('ludy.calendar_busy_exclude_event_id', true)), '');
  v_exclude_event_id uuid := NULL;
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

  SELECT m.role
    INTO v_caller_role
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
   WHERE m.org_id = v_org
     AND m.user_id = v_user
     AND u.disabled_at IS NULL;

  IF v_caller_role IS NULL THEN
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

  IF v_exclude_event_raw IS NOT NULL
     AND v_exclude_event_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_exclude_event_id := v_exclude_event_raw::uuid;
  END IF;

  -- 1. Active kernel calendar_event rows owned by requested teammates (plus accepted internal invites),
  -- merged per (user_id, availability) and bounded per user so one heavy calendar cannot starve others.
  -- Never projects title, join_url, external_id, source_id, attendees, or personal todo text.
  RETURN QUERY
  WITH kernel_raw AS (
    SELECT
      e.user_id,
      GREATEST(e.starts_at, p_from) AS starts_at,
      LEAST(e.ends_at, p_to) AS ends_at,
      CASE WHEN e.kind = 'time_off' THEN 'out_of_office'::text ELSE 'busy'::text END AS availability
    FROM ludy_kernel.calendar_event e
    WHERE e.org_id = v_org
      AND e.user_id = ANY (v_valid_ids)
      AND e.status = 'active'
      AND NOT (v_exclude_event_id IS NOT NULL AND e.user_id = v_user AND e.id = v_exclude_event_id)
      AND e.starts_at < p_to
      AND e.starts_at >= (p_from - interval '31 days')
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
      AND NOT (v_exclude_event_id IS NOT NULL AND a.user_id = v_user AND e.id = v_exclude_event_id)
      AND e.starts_at < p_to
      AND e.starts_at >= (p_from - interval '31 days')
      AND e.ends_at > p_from
  ),
  kernel_ordered AS (
    SELECT
      kr.user_id,
      kr.starts_at,
      kr.ends_at,
      kr.availability,
      pg_catalog.max(kr.ends_at) OVER (
        PARTITION BY kr.user_id, kr.availability
        ORDER BY kr.starts_at, kr.ends_at
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS prev_max_end
    FROM kernel_raw kr
    WHERE kr.ends_at > kr.starts_at
  ),
  kernel_grouped AS (
    SELECT
      ko.user_id,
      ko.starts_at,
      ko.ends_at,
      ko.availability,
      pg_catalog.sum(
        CASE WHEN ko.prev_max_end IS NULL OR ko.starts_at > ko.prev_max_end THEN 1 ELSE 0 END
      ) OVER (
        PARTITION BY ko.user_id, ko.availability
        ORDER BY ko.starts_at, ko.ends_at
      ) AS grp
    FROM kernel_ordered ko
  ),
  kernel_merged AS (
    SELECT
      kg.user_id,
      pg_catalog.min(kg.starts_at) AS starts_at,
      pg_catalog.max(kg.ends_at) AS ends_at,
      kg.availability,
      pg_catalog.row_number() OVER (
        PARTITION BY kg.user_id
        ORDER BY pg_catalog.min(kg.starts_at), pg_catalog.max(kg.ends_at), kg.availability
      ) AS rn,
      pg_catalog.count(*) OVER (PARTITION BY kg.user_id) AS total_cnt
    FROM kernel_grouped kg
    GROUP BY kg.user_id, kg.availability, kg.grp
  )
  SELECT
    km.user_id,
    km.starts_at,
    CASE WHEN km.rn = 500 AND km.total_cnt > 500 THEN p_to ELSE km.ends_at END AS ends_at,
    CASE WHEN km.rn = 500 AND km.total_cnt > 500 THEN 'busy'::text ELSE km.availability END AS availability
    FROM kernel_merged km
   WHERE km.rn <= 500
   ORDER BY km.user_id, km.starts_at, km.ends_at, km.availability;

  -- 2. Optional synced external meetings agenda rows (non-declined) when Meetings is active and entitled.
  IF pg_catalog.to_regclass('ludy_meetings.calendar_agenda') IS NOT NULL
     AND ludy_kernel.org_app_on(v_org, 'meetings')
     AND NOT ('meetings' = ANY (v_exclude_apps)) THEN
    RETURN QUERY
    WITH agenda_raw AS (
      SELECT
        a.user_id,
        GREATEST(
          CASE
            WHEN a.all_day THEN (((a.starts_at AT TIME ZONE 'UTC')::date)::timestamp AT TIME ZONE COALESCE(tz.name, 'Asia/Ho_Chi_Minh'))
            ELSE a.starts_at
          END,
          p_from
        ) AS starts_at,
        LEAST(
          CASE
            WHEN a.all_day THEN (
              GREATEST(
                (a.ends_at AT TIME ZONE 'UTC')::date,
                ((a.starts_at AT TIME ZONE 'UTC')::date + 1)
              )::timestamp AT TIME ZONE COALESCE(tz.name, 'Asia/Ho_Chi_Minh')
            )
            ELSE a.ends_at
          END,
          p_to
        ) AS ends_at,
        'busy'::text AS availability
      FROM ludy_meetings.calendar_agenda a
      INNER JOIN ludy_kernel.calendar_connection c
        ON c.org_id = a.org_id
       AND c.id = a.connection_id
      LEFT JOIN LATERAL (
        SELECT tzn.name
          FROM pg_catalog.pg_timezone_names tzn
         WHERE a.all_day = true
           AND tzn.name = a.time_zone
         LIMIT 1
      ) tz ON true
      WHERE a.org_id = v_org
        AND a.user_id = ANY (v_valid_ids)
        AND c.status = 'active'
        AND c.read_events = true
        AND a.rsvp_status <> 'declined'
        AND (
          (a.all_day = false AND a.starts_at < p_to AND a.ends_at > p_from)
          OR (a.all_day = true AND a.starts_at < (p_to + interval '1 day') AND a.ends_at > (p_from - interval '1 day'))
        )
    ),
    agenda_ordered AS (
      SELECT
        ar.user_id,
        ar.starts_at,
        ar.ends_at,
        ar.availability,
        pg_catalog.max(ar.ends_at) OVER (
          PARTITION BY ar.user_id
          ORDER BY ar.starts_at, ar.ends_at
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS prev_max_end
      FROM agenda_raw ar
      WHERE ar.ends_at > ar.starts_at
    ),
    agenda_grouped AS (
      SELECT
        ao.user_id,
        ao.starts_at,
        ao.ends_at,
        ao.availability,
        pg_catalog.sum(
          CASE WHEN ao.prev_max_end IS NULL OR ao.starts_at > ao.prev_max_end THEN 1 ELSE 0 END
        ) OVER (
          PARTITION BY ao.user_id
          ORDER BY ao.starts_at, ao.ends_at
        ) AS grp
      FROM agenda_ordered ao
    ),
    agenda_merged AS (
      SELECT
        ag.user_id,
        pg_catalog.min(ag.starts_at) AS starts_at,
        pg_catalog.max(ag.ends_at) AS ends_at,
        'busy'::text AS availability,
        pg_catalog.row_number() OVER (
          PARTITION BY ag.user_id
          ORDER BY pg_catalog.min(ag.starts_at), pg_catalog.max(ag.ends_at)
        ) AS rn,
        pg_catalog.count(*) OVER (PARTITION BY ag.user_id) AS total_cnt
      FROM agenda_grouped ag
      GROUP BY ag.user_id, ag.grp
    )
    SELECT
      am.user_id,
      am.starts_at,
      CASE WHEN am.rn = 500 AND am.total_cnt > 500 THEN p_to ELSE am.ends_at END AS ends_at,
      am.availability
      FROM agenda_merged am
     WHERE am.rn <= 500
     ORDER BY am.user_id, am.starts_at, am.ends_at;
  END IF;

  -- 3. Optional approved HR leave requests mapped strictly to 'out_of_office' when HR is active and entitled.
  -- Enforces HR team leave visibility (viewer denied; legal-entity scope and ludy_hr.has_team_visibility enforced).
  -- Zero leave kind, reason, medical note, hospital discharge, or BHXH fields are ever projected.
  IF v_caller_role IN ('owner', 'admin', 'member')
     AND pg_catalog.to_regclass('ludy_hr.leave_request') IS NOT NULL
     AND pg_catalog.to_regclass('ludy_hr.payroll_employee') IS NOT NULL
     AND pg_catalog.to_regprocedure('ludy_hr.has_team_visibility(uuid,uuid)') IS NOT NULL
     AND ludy_kernel.org_app_on(v_org, 'hr')
     AND NOT ('hr' = ANY (v_exclude_apps)) THEN
    RETURN QUERY
    WITH hr_raw AS (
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
        AND (v_has_le_wildcard OR pe.legal_entity_id::text = ANY (v_le_scope))
        AND (
          pe.user_id = v_user
          OR ludy_hr.has_team_visibility(v_org, pe.legal_entity_id)
        )
        AND (lr.start_on::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') < p_to
        AND (((lr.end_on + 1)::timestamp) AT TIME ZONE 'Asia/Ho_Chi_Minh') > p_from
    ),
    hr_ordered AS (
      SELECT
        hr.user_id,
        hr.starts_at,
        hr.ends_at,
        hr.availability,
        pg_catalog.max(hr.ends_at) OVER (
          PARTITION BY hr.user_id
          ORDER BY hr.starts_at, hr.ends_at
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS prev_max_end
      FROM hr_raw hr
      WHERE hr.ends_at > hr.starts_at
    ),
    hr_grouped AS (
      SELECT
        ho.user_id,
        ho.starts_at,
        ho.ends_at,
        ho.availability,
        pg_catalog.sum(
          CASE WHEN ho.prev_max_end IS NULL OR ho.starts_at > ho.prev_max_end THEN 1 ELSE 0 END
        ) OVER (
          PARTITION BY ho.user_id
          ORDER BY ho.starts_at, ho.ends_at
        ) AS grp
      FROM hr_ordered ho
    ),
    hr_merged AS (
      SELECT
        hg.user_id,
        pg_catalog.min(hg.starts_at) AS starts_at,
        pg_catalog.max(hg.ends_at) AS ends_at,
        'out_of_office'::text AS availability,
        pg_catalog.row_number() OVER (
          PARTITION BY hg.user_id
          ORDER BY pg_catalog.min(hg.starts_at), pg_catalog.max(hg.ends_at)
        ) AS rn,
        pg_catalog.count(*) OVER (PARTITION BY hg.user_id) AS total_cnt
      FROM hr_grouped hg
      GROUP BY hg.user_id, hg.grp
    )
    SELECT
      hm.user_id,
      hm.starts_at,
      CASE WHEN hm.rn = 200 AND hm.total_cnt > 200 THEN p_to ELSE hm.ends_at END AS ends_at,
      hm.availability
      FROM hr_merged hm
     WHERE hm.rn <= 200
     ORDER BY hm.user_id, hm.starts_at, hm.ends_at;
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
