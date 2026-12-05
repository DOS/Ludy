-- SPDX-License-Identifier: AGPL-3.0-only
-- A narrow read of the reviewer's latest decision on the Email campaign drafts one MCP connection made (#6590, security review B1).
-- ludy_email.campaign_approval stays unreadable for an agent context (its RESTRICTIVE select policy needs a person), so the revise command and the
-- change-requests read cannot see a rejection. This definer function is the one way through: the org, the grant and the grantor come from the
-- sealed context (ludy_kernel.ctx_verified), never from a parameter, so a caller can only ever ask about its own connection's drafts in its own org.
-- It returns the latest decision (newest by revision, then id) of each campaign that is an AI draft, made by the grantor, recorded against this grant
-- and still a draft: the decision, the revision it was made on, the reviewer's reason and the time. Nothing else of the approval (who decided,
-- the snapshot, the content hash). A person's draft, another grant's draft, another org's campaign and a campaign in any other state yield no row.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_email_latest_decisions()
RETURNS TABLE (campaign_id uuid, decision text, revision integer, reason text, decided_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid;
  v_grant uuid;
  v_grantor uuid;
BEGIN
  IF v_ctx IS NULL OR v_ctx ->> 'actor' IS DISTINCT FROM 'agent' OR v_ctx ->> 'kind' IS NULL OR v_ctx ->> 'kind' NOT LIKE 'mcp\_%'
     OR v_ctx ->> 'org' IS NULL OR v_ctx ->> 'agent' IS NULL OR v_ctx ->> 'grantor' IS NULL THEN
    RETURN;
  END IF;
  v_org := (v_ctx ->> 'org')::uuid;
  v_grant := (v_ctx ->> 'agent')::uuid;
  v_grantor := (v_ctx ->> 'grantor')::uuid;
  RETURN QUERY
    SELECT DISTINCT ON (ca.campaign_id) ca.campaign_id, ca.decision, ca.revision, ca.reason, ca.created_at
    FROM ludy_email.campaign_approval ca
    JOIN ludy_email.campaign c ON c.org_id = ca.org_id AND c.id = ca.campaign_id
    WHERE ca.org_id = v_org AND c.ai_drafted IS TRUE AND c.created_by = v_grantor AND c.ai_grant_id = v_grant AND c.status = 'draft'
    ORDER BY ca.campaign_id, ca.revision DESC, ca.id DESC;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_email_latest_decisions() FROM PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant, ludy_prober, ludy_reporter, ludy_auth_reader;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_email_latest_decisions() TO ludy_tenant;
