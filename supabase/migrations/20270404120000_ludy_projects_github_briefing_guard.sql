-- SPDX-License-Identifier: AGPL-3.0-only
-- Reject member_briefing context inside ludy_projects.github_webhook_hook_status and
-- ludy_projects.github_sync_delivery_list (#5190, #5168 follow-up, ADR-0049, ADR-0060).
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_hook_status(p_connection_id uuid)
RETURNS TABLE (
  hook_id uuid,
  configured boolean,
  standing text,
  last_seen_at timestamptz,
  stopped_at timestamptz,
  rotated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS NULL OR NOT (
    ludy_kernel.ctx_actor_type() = 'system'
    OR (
      ludy_kernel.ctx_actor_type() = 'user'
      AND ludy_kernel.ctx_user_id() IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin')
      )
    )
    OR EXISTS (
      SELECT 1 FROM ludy_projects.github_project_binding b
      WHERE b.org_id = v_org
        AND b.channel_connection_id = p_connection_id
        AND ludy_projects.project_visible(v_org, b.project_id)
    )
  ) THEN
    RAISE EXCEPTION 'GITHUB_HOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT h.id,
         true,
         CASE WHEN h.stopped_at IS NOT NULL THEN 'stopped'::text ELSE 'active'::text END,
         h.last_seen_at,
         h.stopped_at,
         h.rotated_at
  FROM ludy_projects.github_webhook_hook h
  WHERE h.org_id = v_org AND h.channel_connection_id = p_connection_id;

  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, false, 'none'::text, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_sync_delivery_list(p_project_id uuid, p_limit integer DEFAULT 30)
RETURNS TABLE (
  id uuid,
  project_id uuid,
  direction text,
  delivery_id text,
  event_type text,
  repo_full_name text,
  external_number integer,
  task_id uuid,
  status text,
  error_code text,
  summary text,
  received_at timestamptz,
  processed_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 30), 1), 100);
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS NULL THEN
    RAISE EXCEPTION 'GITHUB_SYNC_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF NOT (ludy_projects.actor_bypasses_private_projects() OR ludy_projects.project_visible(v_org, p_project_id)) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT d.id, d.project_id, d.direction, d.delivery_id, d.event_type, d.repo_full_name, d.external_number,
         d.task_id, d.status, d.error_code, d.summary, d.received_at, d.processed_at
  FROM ludy_projects.github_sync_delivery d
  WHERE d.org_id = v_org AND d.project_id = p_project_id
  ORDER BY d.received_at DESC, d.id DESC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION
  ludy_projects.github_webhook_hook_status(uuid),
  ludy_projects.github_sync_delivery_list(uuid, integer)
FROM PUBLIC;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_projects.github_webhook_hook_status(uuid), ludy_projects.github_sync_delivery_list(uuid, integer) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_hook_status(uuid),
  ludy_projects.github_sync_delivery_list(uuid, integer)
TO ludy_tenant;
