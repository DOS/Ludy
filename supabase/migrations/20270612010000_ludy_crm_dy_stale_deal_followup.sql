-- SPDX-License-Identifier: AGPL-3.0-only
-- Dy AI CSKH & Sales Automation Slice 2 (#13463, docs/plan/dy-cskh-sales-automation.md):
-- 1. Add nullable `dy_stale_followup_days` on `ludy_crm.deal_setting` (1..60, NULL defaults to 5 days
--    out of the box for OPC/SME use without altering existing `stale_days` 7..60 / default 14 rule #2381).
-- 2. Add nullable internal JSONB metadata column `dy_stale_triage` on `ludy_crm.deal` to persist
--    automatic safe internal stale-deal priority, internal tags, idle days, and activity watermark via
--    Runtime.execute() (Owner Decision A2: safe internal write; zero outbound auto-send).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal_setting
  ADD COLUMN IF NOT EXISTS dy_stale_followup_days smallint;
ALTER TABLE ludy_crm.deal_setting
  DROP CONSTRAINT IF EXISTS deal_setting_dy_stale_followup_days_check;
ALTER TABLE ludy_crm.deal_setting
  ADD CONSTRAINT deal_setting_dy_stale_followup_days_check
  CHECK (dy_stale_followup_days IS NULL OR (dy_stale_followup_days BETWEEN 1 AND 60));

GRANT UPDATE (dy_stale_followup_days) ON ludy_crm.deal_setting TO ludy_tenant;

ALTER TABLE ludy_crm.deal
  ADD COLUMN IF NOT EXISTS dy_stale_triage jsonb;
ALTER TABLE ludy_crm.deal
  DROP CONSTRAINT IF EXISTS deal_dy_stale_triage_check;
ALTER TABLE ludy_crm.deal
  ADD CONSTRAINT deal_dy_stale_triage_check
  CHECK (dy_stale_triage IS NULL OR pg_catalog.jsonb_typeof(dy_stale_triage) = 'object');

GRANT UPDATE (dy_stale_triage) ON ludy_crm.deal TO ludy_tenant;

-- 3. Worker-only keyset definer listing active CRM-enabled orgs that have at least one open deal
--    whose updated_at is at or past the org's configured Dy stale threshold (COALESCE(dy_stale_followup_days, 5)),
--    regardless of deal_next_step state so 1..6-day thresholds and deals with existing next steps are always covered.
CREATE OR REPLACE FUNCTION ludy_crm.dy_stale_deal_orgs(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.org_id
  FROM ludy_kernel.tenant t
  LEFT JOIN ludy_crm.deal_setting ds
    ON ds.org_id = t.org_id
  WHERE t.status = 'active'
    AND (p_after IS NULL OR t.org_id > p_after)
    AND ludy_kernel.org_app_on(t.org_id, 'crm')
    AND EXISTS (
      SELECT 1
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      WHERE d.org_id = t.org_id
        AND d.closed_at IS NULL
        AND s.kind = 'open'
        AND d.updated_at <= pg_catalog.now() - pg_catalog.make_interval(days => COALESCE(ds.dy_stale_followup_days, 5)::integer)
    )
  ORDER BY t.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
END $$;

REVOKE ALL ON FUNCTION ludy_crm.dy_stale_deal_orgs(uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.dy_stale_deal_orgs(uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.dy_stale_deal_orgs(uuid, integer) TO ludy_worker;

-- 4. Narrow read-only SECURITY DEFINER returning ONLY the linked conversation's last-activity timestamp
--    for a deal in the caller's active org context (zero message bodies, zero PII), so stale-deal idle
--    days and triage watermarks never diverge between owners, members, viewers, and system workers when
--    a deal's source conversation is on a channel restricted from the current user.
CREATE OR REPLACE FUNCTION ludy_crm.deal_source_conversation_activity_at(p_deal_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org_id uuid;
  v_activity_at timestamptz;
BEGIN
  v_org_id := ludy_kernel.ctx_org_id();
  IF v_org_id IS NULL OR p_deal_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at)
    INTO v_activity_at
  FROM ludy_crm.deal d
  JOIN ludy_kernel.party p
    ON p.org_id = d.org_id
   AND p.id = d.party_id
   AND p.erased_at IS NULL
  JOIN ludy_kernel.party kp
    ON kp.org_id = p.org_id
   AND kp.id = COALESCE(p.duplicate_of, p.id)
   AND kp.erased_at IS NULL
  JOIN ludy_kernel.conversation c
    ON c.org_id = d.org_id
   AND c.id = d.source_conversation_id
  LEFT JOIN ludy_kernel.party cp
    ON cp.org_id = c.org_id
   AND cp.id = c.party_id
   AND cp.erased_at IS NULL
  WHERE d.org_id = v_org_id
    AND d.id = p_deal_id
    AND d.source_conversation_id IS NOT NULL
    AND (
      c.party_id IS NULL
      OR (
        cp.id IS NOT NULL
        AND (
          cp.id = p.id
          OR COALESCE(cp.duplicate_of, cp.id) = kp.id
          OR cp.company_id = kp.id
        )
      )
    )
  LIMIT 1;

  RETURN v_activity_at;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.deal_source_conversation_activity_at(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.deal_source_conversation_activity_at(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.deal_source_conversation_activity_at(uuid) TO ludy_tenant;

-- 5. Narrow read-only SECURITY DEFINER returning ONLY a boolean indicating whether any email identity
--    linked to a conversation for the given canonical party cluster in the caller's active org is
--    currently suppressed (`ludy_kernel.mail_suppression`). Prevents channel-restricted members from
--    failing open on suppression checks when a suppressed email address exists only on a thread in a
--    channel they cannot read. Leaks zero email addresses or message content.
CREATE OR REPLACE FUNCTION ludy_crm.party_conversation_email_suppressed(p_canonical_party_id uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org_id uuid;
BEGIN
  v_org_id := ludy_kernel.ctx_org_id();
  IF v_org_id IS NULL OR p_canonical_party_id IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.party p
    JOIN ludy_kernel.conversation c
      ON c.org_id = v_org_id
     AND c.party_id = p.id
    JOIN ludy_kernel.conversation_identity ci
      ON ci.org_id = v_org_id
     AND ci.id = c.identity_id
     AND ci.provider = 'email'
     AND ci.external_user_id IS NOT NULL
     AND pg_catalog.btrim(ci.external_user_id) <> ''
    JOIN ludy_kernel.mail_suppression ms
      ON ms.org_id = v_org_id
     AND ms.lifted_at IS NULL
     AND ms.scope IN ('all', 'followup', 'marketing')
     AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
    WHERE p.org_id = v_org_id
      AND p.erased_at IS NULL
      AND (
        p.id = p_canonical_party_id
        OR p.duplicate_of = p_canonical_party_id
        OR p.company_id = p_canonical_party_id
      )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.party_conversation_email_suppressed(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.party_conversation_email_suppressed(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.party_conversation_email_suppressed(uuid) TO ludy_tenant;
