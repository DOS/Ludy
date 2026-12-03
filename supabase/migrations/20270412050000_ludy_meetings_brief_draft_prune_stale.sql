-- SPDX-License-Identifier: AGPL-3.0-only
-- Brief draft retention expiry (#6046): expire stale per-member private pre-meeting brief drafts
-- (ludy_meetings.meeting_brief_draft, which may hold inbound customer message excerpts) once
-- their target event/meeting is older than p_days (enforced >= 30 days on the database clock)
-- or, for bookings/orphaned targets, when updated_at is older than p_days. Worker-only outside
-- any org or actor context, returning the deleted row count in bounded batches.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS meeting_brief_draft_updated_idx
  ON ludy_meetings.meeting_brief_draft (updated_at, id);

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_brief_draft_prune_stale(
  p_days integer DEFAULT 30,
  p_limit integer DEFAULT 1000
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cutoff timestamptz;
  v_deleted integer;
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR NULLIF(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
     OR NULLIF(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days < 30 OR p_days > 3650 THEN
    RAISE EXCEPTION 'BRIEF_DRAFT_PRUNE_DAYS' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'BRIEF_DRAFT_PRUNE_LIMIT' USING ERRCODE = '22023';
  END IF;

  v_cutoff := pg_catalog.now() - pg_catalog.make_interval(days => p_days);

  WITH due AS (
    SELECT d.org_id, d.id
    FROM ludy_meetings.meeting_brief_draft d
    WHERE (
      d.target_kind = 'agenda'
      AND COALESCE(
        (SELECT a.ends_at FROM ludy_meetings.calendar_agenda a WHERE a.org_id = d.org_id AND a.id = d.target_id),
        d.updated_at
      ) < v_cutoff
    ) OR (
      d.target_kind = 'meeting'
      AND COALESCE(
        (SELECT COALESCE(m.ended_at, m.started_at, m.created_at) FROM ludy_meetings.meeting m WHERE m.org_id = d.org_id AND m.id = d.target_id),
        d.updated_at
      ) < v_cutoff
    ) OR (
      d.target_kind = 'booking'
      AND d.updated_at < v_cutoff
    )
    ORDER BY d.updated_at, d.id
    LIMIT p_limit
    FOR UPDATE OF d SKIP LOCKED
  ), gone AS (
    DELETE FROM ludy_meetings.meeting_brief_draft d
    USING due
    WHERE d.org_id = due.org_id AND d.id = due.id
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO v_deleted FROM gone;

  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_brief_draft_prune_stale(integer, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_brief_draft_prune_stale(integer, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_brief_draft_prune_stale(integer, integer) TO ludy_worker;
