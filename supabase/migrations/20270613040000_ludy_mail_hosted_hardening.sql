-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Phase 2 Slice 5b P2 hardening follow-up (#13566, Refs #13355, ADR-0071):
-- 1. Allows active org owner/admin (who satisfy can_manage_shared_mailbox on a scope='shared'
--    mailbox) to INSERT folders on ludy_mail.folder even when not listed in ludy_mail.mailbox_member
--    so archive_copy offboarding transfer can materialize Archive/<local>, while keeping private
--    mailboxes strictly owner-only and viewers / non-member plain members refused.
-- 2. Creates the standard mail-hosted-revoke pg-boss queue for durable worker-side Stalwart
--    principal revocation/rotation on 7-day domain claim release, member offboarding, and org offboarding.
-- 3. Adds ludy_worker-only read-only definers to list hosted mailbox revocation targets and
--    cross-domain aliases safely when Mail is off or the org is offboarding.

SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_mail.folder insert RLS: permit non-member org owner/admin on shared mailboxes
-- ============================================================================
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.folder;
-- migration-lint: cross-module #13566 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.folder AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = folder.org_id
          AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND tm.role IN ('owner', 'admin', 'member')
      )
      AND (
        (
          ludy_mail.can_manage_shared_mailbox(folder.org_id, folder.mailbox_id)
          AND EXISTS (
            SELECT 1 FROM ludy_mail.mailbox_account a
            WHERE a.org_id = folder.org_id
              AND a.id = folder.mailbox_id
              AND a.scope = 'shared'
          )
        )
        OR (
          ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
          AND (
            EXISTS (
              SELECT 1 FROM ludy_mail.mailbox_account a
              WHERE a.org_id = folder.org_id
                AND a.id = folder.mailbox_id
                AND a.scope = 'private'
                AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
            )
            OR EXISTS (
              SELECT 1 FROM ludy_mail.mailbox_member mm
              WHERE mm.org_id = folder.org_id
                AND mm.mailbox_id = folder.mailbox_id
                AND mm.user_id = (SELECT ludy_kernel.ctx_user_id())
                AND mm.role IN ('manager', 'sender')
            )
          )
        )
      )
    )
  );

-- ============================================================================
-- 2. Standard pg-boss queue for durable hosted-mailbox Stalwart revocation
-- ============================================================================
-- migration-lint: cross-module #13566 create standard mail-hosted-revoke queue in ludy_jobs
SELECT ludy_jobs.create_queue('mail-hosted-revoke', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 3. Worker-only read-only definers for hosted mailbox revocation targets
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_mail.hosted_mailboxes_for_revoke(
  p_org_id uuid,
  p_hosted_domain_id uuid DEFAULT NULL,
  p_mailbox_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  mailbox_id uuid,
  hosted_domain_id uuid,
  domain text,
  domain_status text,
  failing_since timestamptz,
  provisioning_provider text,
  email_address text,
  status text,
  hosted_aliases text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    m.id AS mailbox_id,
    d.id AS hosted_domain_id,
    d.domain,
    d.status AS domain_status,
    d.failing_since,
    d.provisioning_provider,
    m.email_address,
    m.status,
    m.hosted_aliases
  FROM ludy_mail.mailbox_account m
  JOIN ludy_mail.hosted_domain d
    ON d.org_id = m.org_id
   AND d.id = m.hosted_domain_id
  WHERE m.org_id = p_org_id
    AND m.scope = 'shared'
    AND m.hosted_domain_id IS NOT NULL
    AND m.status <> 'disconnected'
    AND (p_hosted_domain_id IS NULL OR m.hosted_domain_id = p_hosted_domain_id)
    AND (p_mailbox_ids IS NULL OR m.id = ANY(p_mailbox_ids))
  ORDER BY m.id
  LIMIT 1000;
END $$;

CREATE OR REPLACE FUNCTION ludy_mail.hosted_domain_external_aliases(
  p_org_id uuid,
  p_hosted_domain_id uuid
)
RETURNS TABLE (
  mailbox_id uuid,
  email_address text,
  alias_address text,
  provisioning_provider text,
  domain_status text,
  failing_since timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_domain text;
  v_status text;
  v_failing_since timestamptz;
  v_suffix text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT d.domain, d.status, d.failing_since
    INTO v_domain, v_status, v_failing_since
  FROM ludy_mail.hosted_domain d
  WHERE d.org_id = p_org_id
    AND d.id = p_hosted_domain_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_suffix := '@' || pg_catalog.lower(v_domain);
  RETURN QUERY
  SELECT
    m.id AS mailbox_id,
    m.email_address,
    a.alias_address,
    d.provisioning_provider,
    v_status AS domain_status,
    v_failing_since AS failing_since
  FROM ludy_mail.mailbox_account m
  JOIN ludy_mail.hosted_domain d
    ON d.org_id = m.org_id
   AND d.id = m.hosted_domain_id
  CROSS JOIN LATERAL pg_catalog.unnest(m.hosted_aliases) AS a(alias_address)
  WHERE m.org_id = p_org_id
    AND m.scope = 'shared'
    AND m.hosted_domain_id IS NOT NULL
    AND m.hosted_domain_id <> p_hosted_domain_id
    AND m.status <> 'disconnected'
    AND pg_catalog.right(pg_catalog.lower(a.alias_address), pg_catalog.length(v_suffix)) = v_suffix
  ORDER BY m.id, a.alias_address
  LIMIT 1000;
END $$;

REVOKE ALL ON FUNCTION
  ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[]),
  ludy_mail.hosted_domain_external_aliases(uuid, uuid)
FROM PUBLIC;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[]), ludy_mail.hosted_domain_external_aliases(uuid, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[]),
  ludy_mail.hosted_domain_external_aliases(uuid, uuid)
TO ludy_worker;
