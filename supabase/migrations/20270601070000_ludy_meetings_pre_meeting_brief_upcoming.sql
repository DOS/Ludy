-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only metadata scalar discovery definers for wake-driven Dy pre-meeting briefs on upcoming org-visible
-- CRM-linked meetings (#9751, ADR-0047):
-- - Returns strictly metadata scalars (uuid, timestamptz) per definer-return-types.ts — NEVER title, text, or private attendees-only meetings.
-- - Executable exclusively by ludy_worker; zero grants to ludy_app, ludy_tenant, or PUBLIC.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS meeting_upcoming_org_idx
  ON ludy_meetings.meeting (org_id, started_at, id)
  WHERE visibility = 'org' AND ended_at IS NULL AND started_at IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_meetings.pre_meeting_brief_orgs(
  p_from timestamptz,
  p_to timestamptz,
  p_after uuid,
  p_limit integer
)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.org_id
  FROM ludy_kernel.tenant t
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm')
    AND ludy_kernel.org_app_on(t.org_id, 'meetings')
    AND (p_after IS NULL OR t.org_id > p_after)
    AND EXISTS (
      SELECT 1
      FROM ludy_meetings.meeting m
      JOIN ludy_meetings.meeting_link ml
        ON ml.org_id = m.org_id
       AND ml.meeting_id = m.id
       AND (ml.party_id IS NOT NULL OR ml.deal_id IS NOT NULL)
      WHERE m.org_id = t.org_id
        AND m.visibility = 'org'
        AND m.ended_at IS NULL
        AND m.started_at IS NOT NULL
        AND m.started_at > p_from
        AND m.started_at <= p_to
    )
  ORDER BY t.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.pre_meeting_brief_orgs(timestamptz, timestamptz, uuid, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.pre_meeting_brief_orgs(timestamptz, timestamptz, uuid, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_meetings.pre_meeting_brief_upcoming(
  p_org_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_limit integer
)
RETURNS TABLE (meeting_id uuid, party_id uuid, deal_id uuid, starts_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    m.id AS meeting_id,
    (pg_catalog.array_agg(ml.party_id ORDER BY ml.created_at DESC, ml.id DESC) FILTER (WHERE ml.party_id IS NOT NULL))[1] AS party_id,
    (pg_catalog.array_agg(ml.deal_id ORDER BY ml.created_at DESC, ml.id DESC) FILTER (WHERE ml.deal_id IS NOT NULL))[1] AS deal_id,
    m.started_at AS starts_at
  FROM ludy_meetings.meeting m
  JOIN ludy_meetings.meeting_link ml
    ON ml.org_id = m.org_id
   AND ml.meeting_id = m.id
   AND (ml.party_id IS NOT NULL OR ml.deal_id IS NOT NULL)
  WHERE m.org_id = p_org_id
    AND m.visibility = 'org'
    AND m.ended_at IS NULL
    AND m.started_at IS NOT NULL
    AND m.started_at > p_from
    AND m.started_at <= p_to
  GROUP BY m.id, m.started_at
  ORDER BY m.started_at ASC, m.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.pre_meeting_brief_upcoming(uuid, timestamptz, timestamptz, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.pre_meeting_brief_upcoming(uuid, timestamptz, timestamptz, integer) TO ludy_worker;
