-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Phase 2 Slice 5b P2 hardening follow-up (#13566, Refs #13355, ADR-0071):
-- 1. Allows active org owner/admin (who satisfy can_manage_shared_mailbox on a scope='shared'
--    mailbox) to INSERT folders on ludy_mail.folder even when not listed in ludy_mail.mailbox_member
--    so archive_copy offboarding transfer can materialize Archive/<local>, while keeping private
--    mailboxes strictly owner-only and viewers / non-member plain members refused.
-- 2. Adds system-only claim_release_started_at on ludy_mail.hosted_domain (guarded by b_hosted_domain_guard)
--    so 7-day domain claim release holds an exclusive release state while Stalwart principals & aliases are
--    durably deleted, preventing concurrent DNS re-verification or alias races.
-- 3. Adds hosted_revoke_requested_at on ludy_mail.mailbox_account plus an AFTER DELETE trigger on
--    ludy_mail.mailbox_member so ON DELETE CASCADE from kernel.member.remove atomically marks
--    affected hosted mailboxes for durable Stalwart credential rotation / suspension (while
--    mail.mailbox.member_remove and mail.hosted_mailbox.transfer mark and emit rotation directly).
-- 4. Creates the standard mail-hosted-revoke pg-boss queue and paginated ludy_worker-only read-only definers
--    for durable worker-side Stalwart principal revocation on 7-day release, member offboarding, and org offboarding.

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
-- 2. Exclusive claim-release state on ludy_mail.hosted_domain (system-only)
-- ============================================================================
ALTER TABLE ludy_mail.hosted_domain
  ADD COLUMN IF NOT EXISTS ownership_lost_since timestamptz,
  ADD COLUMN IF NOT EXISTS claim_release_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS claim_release_deleting_at timestamptz;

GRANT UPDATE (ownership_lost_since, claim_release_started_at, claim_release_deleting_at) ON TABLE ludy_mail.hosted_domain TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_mail.hosted_domain_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_system boolean := (ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system' AND ludy_kernel.ctx_agent_id() IS NULL);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending'
       OR NEW.mx_verified OR NEW.spf_verified OR NEW.dkim_verified OR NEW.dmarc_verified
       OR NEW.dmarc_policy IS NOT NULL
       OR NEW.mx_diagnostic IS NOT NULL OR NEW.spf_diagnostic IS NOT NULL
       OR NEW.dkim_diagnostic IS NOT NULL OR NEW.dmarc_diagnostic IS NOT NULL
       OR NEW.check_error IS NOT NULL OR NEW.held_elsewhere
       OR NEW.mx_verified_at IS NOT NULL OR NEW.spf_verified_at IS NOT NULL
       OR NEW.dkim_verified_at IS NOT NULL OR NEW.dmarc_verified_at IS NOT NULL
       OR NEW.checked_at IS NOT NULL OR NEW.check_requested_at IS NOT NULL
       OR NEW.verified_at IS NOT NULL OR NEW.failing_since IS NOT NULL
       OR NEW.unavailable_since IS NOT NULL
       OR NEW.ownership_lost_since IS NOT NULL
       OR NEW.claim_release_started_at IS NOT NULL
       OR NEW.claim_release_deleting_at IS NOT NULL THEN
      RAISE EXCEPTION 'HOSTED_DOMAIN_STATE' USING ERRCODE = '42501', DETAIL = 'a hosted domain starts pending and unchecked';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.provisioning_provider IS DISTINCT FROM OLD.provisioning_provider
     OR NEW.dkim_selector IS DISTINCT FROM OLD.dkim_selector
     OR NEW.dkim_public_key IS DISTINCT FROM OLD.dkim_public_key
     OR NEW.mx_target IS DISTINCT FROM OLD.mx_target
     OR NEW.spf_include IS DISTINCT FROM OLD.spf_include
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HOSTED_DOMAIN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF NOT v_system AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.mx_verified IS DISTINCT FROM OLD.mx_verified
       OR NEW.spf_verified IS DISTINCT FROM OLD.spf_verified
       OR NEW.dkim_verified IS DISTINCT FROM OLD.dkim_verified
       OR NEW.dmarc_verified IS DISTINCT FROM OLD.dmarc_verified
       OR NEW.dmarc_policy IS DISTINCT FROM OLD.dmarc_policy
       OR NEW.mx_diagnostic IS DISTINCT FROM OLD.mx_diagnostic
       OR NEW.spf_diagnostic IS DISTINCT FROM OLD.spf_diagnostic
       OR NEW.dkim_diagnostic IS DISTINCT FROM OLD.dkim_diagnostic
       OR NEW.dmarc_diagnostic IS DISTINCT FROM OLD.dmarc_diagnostic
       OR NEW.check_error IS DISTINCT FROM OLD.check_error
       OR NEW.held_elsewhere IS DISTINCT FROM OLD.held_elsewhere
       OR NEW.mx_verified_at IS DISTINCT FROM OLD.mx_verified_at
       OR NEW.spf_verified_at IS DISTINCT FROM OLD.spf_verified_at
       OR NEW.dkim_verified_at IS DISTINCT FROM OLD.dkim_verified_at
       OR NEW.dmarc_verified_at IS DISTINCT FROM OLD.dmarc_verified_at
       OR NEW.checked_at IS DISTINCT FROM OLD.checked_at
       OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
       OR NEW.failing_since IS DISTINCT FROM OLD.failing_since
       OR NEW.unavailable_since IS DISTINCT FROM OLD.unavailable_since
       OR NEW.ownership_lost_since IS DISTINCT FROM OLD.ownership_lost_since
       OR NEW.claim_release_started_at IS DISTINCT FROM OLD.claim_release_started_at
       OR NEW.claim_release_deleting_at IS DISTINCT FROM OLD.claim_release_deleting_at
     ) THEN
    RAISE EXCEPTION 'HOSTED_DOMAIN_CHECK_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'only the DNS check worker records verification results';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.hosted_domain_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.hosted_domain_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ============================================================================
-- 3. Durable member-departure tracking on hosted mailboxes across FK CASCADE
-- ============================================================================
ALTER TABLE ludy_mail.mailbox_account
  ADD COLUMN IF NOT EXISTS hosted_revoke_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS hosted_revoke_requested_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

CREATE INDEX IF NOT EXISTS mailbox_account_hosted_revoke_due_idx
  ON ludy_mail.mailbox_account (org_id, id)
  WHERE hosted_revoke_requested_at IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_mail.mailbox_member_mark_hosted_revoke()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_catalog.current_setting('ludy.org_purge', true) IS NOT DISTINCT FROM OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  -- Only mark for member-offboard revocation when the tenant_member row itself was deleted
  -- (ON DELETE CASCADE from kernel.member.remove), not on routine single-mailbox member_remove.
  -- migration-lint: cross-module #13566 detect org member removal cascade via ludy_kernel.tenant_member
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member tm
    WHERE tm.org_id = OLD.org_id
      AND tm.user_id = OLD.user_id
  ) THEN
    RETURN OLD;
  END IF;
  UPDATE ludy_mail.mailbox_account m
  SET hosted_revoke_requested_at = pg_catalog.now(),
      hosted_revoke_requested_user_ids = CASE
        WHEN OLD.user_id = ANY(m.hosted_revoke_requested_user_ids) THEN m.hosted_revoke_requested_user_ids
        ELSE pg_catalog.array_append(m.hosted_revoke_requested_user_ids, OLD.user_id)
      END,
      updated_at = pg_catalog.now()
  WHERE m.org_id = OLD.org_id
    AND m.id = OLD.mailbox_id
    AND m.scope = 'shared'
    AND m.hosted_domain_id IS NOT NULL
    AND m.status <> 'disconnected';
  RETURN OLD;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.mailbox_member_mark_hosted_revoke() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.mailbox_member_mark_hosted_revoke() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_mailbox_member_mark_hosted_revoke ON ludy_mail.mailbox_member;
CREATE TRIGGER z_mailbox_member_mark_hosted_revoke
  AFTER DELETE ON ludy_mail.mailbox_member
  FOR EACH ROW EXECUTE FUNCTION ludy_mail.mailbox_member_mark_hosted_revoke();
ALTER TABLE ludy_mail.mailbox_member ENABLE ALWAYS TRIGGER z_mailbox_member_mark_hosted_revoke;

-- ============================================================================
-- 4. Standard pg-boss queue for durable hosted-mailbox Stalwart revocation
-- ============================================================================
-- migration-lint: cross-module #13566 create standard mail-hosted-revoke queue in ludy_jobs
SELECT ludy_jobs.create_queue('mail-hosted-revoke', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 5. Paginated worker-only read-only definers for hosted mailbox revocation targets
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_mail.hosted_mailboxes_for_revoke(
  p_org_id uuid,
  p_hosted_domain_id uuid DEFAULT NULL,
  p_mailbox_ids uuid[] DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
)
RETURNS TABLE (
  mailbox_id uuid,
  hosted_domain_id uuid,
  domain text,
  domain_status text,
  tenant_status text,
  failing_since timestamptz,
  ownership_lost_since timestamptz,
  claim_release_started_at timestamptz,
  claim_release_deleting_at timestamptz,
  provisioning_provider text,
  email_address text,
  status text,
  hosted_aliases text[],
  hosted_revoke_requested_at timestamptz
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
  -- migration-lint: cross-module #13566 read ludy_kernel.tenant.status so org_offboard_suspend aborts if org reopened
  RETURN QUERY
  SELECT
    m.id AS mailbox_id,
    d.id AS hosted_domain_id,
    d.domain,
    d.status AS domain_status,
    t.status AS tenant_status,
    d.failing_since,
    d.ownership_lost_since,
    d.claim_release_started_at,
    d.claim_release_deleting_at,
    d.provisioning_provider,
    m.email_address,
    m.status,
    m.hosted_aliases,
    m.hosted_revoke_requested_at
  FROM ludy_mail.mailbox_account m
  JOIN ludy_mail.hosted_domain d
    ON d.org_id = m.org_id
   AND d.id = m.hosted_domain_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = m.org_id
  WHERE m.org_id = p_org_id
    AND m.scope = 'shared'
    AND m.hosted_domain_id IS NOT NULL
    AND m.status <> 'disconnected'
    AND (p_hosted_domain_id IS NULL OR m.hosted_domain_id = p_hosted_domain_id)
    AND (p_mailbox_ids IS NULL OR m.id = ANY(p_mailbox_ids))
    AND (p_after_id IS NULL OR m.id > p_after_id)
  ORDER BY m.id
  LIMIT 500;
END $$;

CREATE OR REPLACE FUNCTION ludy_mail.hosted_domain_external_aliases(
  p_org_id uuid,
  p_hosted_domain_id uuid,
  p_after_mailbox_id uuid DEFAULT NULL,
  p_after_alias text DEFAULT NULL,
  p_mailbox_id uuid DEFAULT NULL
)
RETURNS TABLE (
  mailbox_id uuid,
  email_address text,
  alias_address text,
  provisioning_provider text,
  domain_status text,
  failing_since timestamptz,
  ownership_lost_since timestamptz,
  claim_release_started_at timestamptz,
  claim_release_deleting_at timestamptz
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
  v_ownership_lost_since timestamptz;
  v_claim_release_started_at timestamptz;
  v_claim_release_deleting_at timestamptz;
  v_suffix text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT d.domain, d.status, d.failing_since, d.ownership_lost_since, d.claim_release_started_at, d.claim_release_deleting_at
    INTO v_domain, v_status, v_failing_since, v_ownership_lost_since, v_claim_release_started_at, v_claim_release_deleting_at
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
    v_failing_since AS failing_since,
    v_ownership_lost_since AS ownership_lost_since,
    v_claim_release_started_at AS claim_release_started_at,
    v_claim_release_deleting_at AS claim_release_deleting_at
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
    AND (p_mailbox_id IS NULL OR m.id = p_mailbox_id)
    AND pg_catalog.right(pg_catalog.lower(a.alias_address), pg_catalog.length(v_suffix)) = v_suffix
    AND (
      p_after_mailbox_id IS NULL
      OR (m.id, a.alias_address) > (p_after_mailbox_id, COALESCE(p_after_alias, ''))
    )
  ORDER BY m.id, a.alias_address
  LIMIT 500;
END $$;

REVOKE ALL ON FUNCTION
  ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[], uuid),
  ludy_mail.hosted_domain_external_aliases(uuid, uuid, uuid, text, uuid)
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
      'REVOKE ALL ON FUNCTION ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[], uuid), ludy_mail.hosted_domain_external_aliases(uuid, uuid, uuid, text, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.hosted_mailboxes_for_revoke(uuid, uuid, uuid[], uuid),
  ludy_mail.hosted_domain_external_aliases(uuid, uuid, uuid, text, uuid)
TO ludy_worker;
