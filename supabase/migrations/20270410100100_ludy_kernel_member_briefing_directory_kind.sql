-- SPDX-License-Identifier: AGPL-3.0-only
-- Morning briefing hardening (#5797, finding of the audit of #5080), kernel function: ludy_kernel.member_briefing_directory_rows is restated whole from its only previous body
-- (20270330050000) and requires the member_briefing context kind, as the Meetings helpers of 20270410100000 now do. Signature, owner, search_path, grants unchanged. Idempotent.
SET LOCAL lock_timeout = '2s';

-- Narrow active-org display-name lookup helper for render-time member briefing (never exposes email).
-- Uses only standard context accessors so scanPolicyContextReads keeps it untainted.
CREATE OR REPLACE FUNCTION ludy_kernel.member_briefing_directory_rows()
RETURNS TABLE (org_id uuid, user_id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.org_id, m.user_id, u.display_name
  FROM ludy_kernel.tenant t
  JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id
  JOIN ludy_kernel.user_account u ON u.id = m.user_id
  WHERE m.org_id = ludy_kernel.ctx_org_id()
    AND t.status = 'active'
    AND ludy_kernel.ctx_actor_type() = 'agent'
    AND (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing'
    AND ludy_kernel.ctx_position_id() IS NULL
    AND ludy_kernel.ctx_run_id() IS NULL
    AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
    AND u.disabled_at IS NULL
    AND ludy_kernel.ctx_agent_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_message msg
      WHERE msg.org_id = m.org_id
        AND msg.id = ludy_kernel.ctx_agent_id()
        AND msg.source = 'meetings.morning'
        AND msg.status IN ('queued', 'sending')
        AND msg.created_at >= pg_catalog.now() - interval '36 hours'
        AND msg.created_at <= pg_catalog.now() + interval '5 minutes'
    )
$$;
