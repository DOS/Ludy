-- SPDX-License-Identifier: AGPL-3.0-only
-- Automatic UTM parameter tagging for marketing email campaigns and drip sequences (#8945):
-- 1. Adds idempotent utm_enabled, utm_source, utm_medium, utm_campaign, and utm_content columns
--    with bounded length (<= 120) and safe character CHECK constraints on ludy_email.campaign
--    and ludy_email.sequence, plus UPDATE column grants to ludy_tenant.
-- 2. Updates ludy_email.campaign_guard() and ludy_email.sequence_guard() so UTM settings freeze
--    after draft/approval while preserving all existing guards (#8769, #8770, #8798, #8800).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.campaign UTM columns, constraints, and column grants
-- ---------------------------------------------------------------------------
-- Existing campaigns keep utm_enabled = false so in-flight queued campaign_link snapshots and
-- pre-migration approved content hashes remain intact; new campaigns default to utm_enabled = true.
ALTER TABLE ludy_email.campaign
  ADD COLUMN IF NOT EXISTS utm_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS utm_source text,
  ADD COLUMN IF NOT EXISTS utm_medium text,
  ADD COLUMN IF NOT EXISTS utm_campaign text,
  ADD COLUMN IF NOT EXISTS utm_content text;

ALTER TABLE ludy_email.campaign
  ALTER COLUMN utm_enabled SET DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_utm_source_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_utm_source_ck
      CHECK (utm_source IS NULL OR (pg_catalog.char_length(utm_source) BETWEEN 1 AND 120 AND utm_source ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_utm_medium_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_utm_medium_ck
      CHECK (utm_medium IS NULL OR (pg_catalog.char_length(utm_medium) BETWEEN 1 AND 120 AND utm_medium ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_utm_campaign_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_utm_campaign_ck
      CHECK (utm_campaign IS NULL OR (pg_catalog.char_length(utm_campaign) BETWEEN 1 AND 120 AND utm_campaign ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_utm_content_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_utm_content_ck
      CHECK (utm_content IS NULL OR (pg_catalog.char_length(utm_content) BETWEEN 1 AND 120 AND utm_content ~ '^[A-Za-z0-9._-]+$'));
  END IF;
END $$;

GRANT UPDATE (
  utm_enabled,
  utm_source,
  utm_medium,
  utm_campaign,
  utm_content
) ON TABLE ludy_email.campaign TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.sequence UTM columns, constraints, and column grants
-- ---------------------------------------------------------------------------
-- Existing sequences keep utm_enabled = false so pre-migration approved content hashes remain
-- intact; new sequences default to utm_enabled = true.
ALTER TABLE ludy_email.sequence
  ADD COLUMN IF NOT EXISTS utm_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS utm_source text,
  ADD COLUMN IF NOT EXISTS utm_medium text,
  ADD COLUMN IF NOT EXISTS utm_campaign text,
  ADD COLUMN IF NOT EXISTS utm_content text;

ALTER TABLE ludy_email.sequence
  ALTER COLUMN utm_enabled SET DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.sequence'::pg_catalog.regclass AND conname = 'sequence_utm_source_ck'
  ) THEN
    ALTER TABLE ludy_email.sequence
      ADD CONSTRAINT sequence_utm_source_ck
      CHECK (utm_source IS NULL OR (pg_catalog.char_length(utm_source) BETWEEN 1 AND 120 AND utm_source ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.sequence'::pg_catalog.regclass AND conname = 'sequence_utm_medium_ck'
  ) THEN
    ALTER TABLE ludy_email.sequence
      ADD CONSTRAINT sequence_utm_medium_ck
      CHECK (utm_medium IS NULL OR (pg_catalog.char_length(utm_medium) BETWEEN 1 AND 120 AND utm_medium ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.sequence'::pg_catalog.regclass AND conname = 'sequence_utm_campaign_ck'
  ) THEN
    ALTER TABLE ludy_email.sequence
      ADD CONSTRAINT sequence_utm_campaign_ck
      CHECK (utm_campaign IS NULL OR (pg_catalog.char_length(utm_campaign) BETWEEN 1 AND 120 AND utm_campaign ~ '^[A-Za-z0-9._-]+$'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.sequence'::pg_catalog.regclass AND conname = 'sequence_utm_content_ck'
  ) THEN
    ALTER TABLE ludy_email.sequence
      ADD CONSTRAINT sequence_utm_content_ck
      CHECK (utm_content IS NULL OR (pg_catalog.char_length(utm_content) BETWEEN 1 AND 120 AND utm_content ~ '^[A-Za-z0-9._-]+$'));
  END IF;
END $$;

GRANT UPDATE (
  utm_enabled,
  utm_source,
  utm_medium,
  utm_campaign,
  utm_content
) ON TABLE ludy_email.sequence TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Updated ludy_email.campaign_guard() freezing UTM columns after draft
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaign_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_content_changed boolean;
  v_winner_changed boolean;
  v_approved boolean;
  v_is_manager boolean := false;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR NEW.revision <> 1
       OR NEW.scheduled_at IS NOT NULL
       OR NEW.started_at IS NOT NULL
       OR NEW.sent_at IS NOT NULL
       OR NEW.paused_at IS NOT NULL
       OR NEW.pause_reason IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.recipient_snapshot_done
       OR NEW.total_recipients <> 0
       OR NEW.queued_count <> 0
       OR NEW.skipped_count <> 0
       OR NEW.ab_test_started_at IS NOT NULL
       OR NEW.ab_winner IS NOT NULL
       OR NEW.ab_winner_decided_at IS NOT NULL
       OR NEW.ab_winner_reason IS NOT NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_DRAFT_ONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAMPAIGN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op timestamp touches (updated_at = updated_at).
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at', 'updated_by'])
     IS NOT DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;

  v_content_changed := ROW(
    NEW.name, NEW.topic_id, NEW.audience_id, NEW.locale, NEW.from_local_part,
    NEW.reply_to, NEW.subject, NEW.preheader, NEW.blocks, NEW.content_hash, NEW.ai_drafted,
    NEW.ab_enabled, NEW.ab_subject_b, NEW.ab_preheader_b, NEW.ab_split_percent,
    NEW.ab_wait_hours, NEW.ab_winner_metric,
    NEW.utm_enabled, NEW.utm_source, NEW.utm_medium, NEW.utm_campaign, NEW.utm_content
  ) IS DISTINCT FROM ROW(
    OLD.name, OLD.topic_id, OLD.audience_id, OLD.locale, OLD.from_local_part,
    OLD.reply_to, OLD.subject, OLD.preheader, OLD.blocks, OLD.content_hash, OLD.ai_drafted,
    OLD.ab_enabled, OLD.ab_subject_b, OLD.ab_preheader_b, OLD.ab_split_percent,
    OLD.ab_wait_hours, OLD.ab_winner_metric,
    OLD.utm_enabled, OLD.utm_source, OLD.utm_medium, OLD.utm_campaign, OLD.utm_content
  );

  IF v_content_changed OR NEW.revision IS DISTINCT FROM OLD.revision THEN
    IF NEW.status <> 'draft' OR OLD.status IN ('sending', 'sent', 'paused', 'cancelled') THEN
      RAISE EXCEPTION 'CAMPAIGN_CONTENT_FROZEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.revision < OLD.revision THEN
      RAISE EXCEPTION 'CAMPAIGN_REVISION_REGRESSION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.ab_test_started_at IS DISTINCT FROM OLD.ab_test_started_at THEN
    IF v_actor IS DISTINCT FROM 'system' OR NOT OLD.ab_enabled THEN
      RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_winner_changed := ROW(NEW.ab_winner, NEW.ab_winner_decided_at, NEW.ab_winner_reason)
    IS DISTINCT FROM ROW(OLD.ab_winner, OLD.ab_winner_decided_at, OLD.ab_winner_reason);

  IF v_winner_changed THEN
    IF OLD.ab_winner IS NOT NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NOT OLD.ab_enabled
       OR NOT OLD.recipient_snapshot_done
       OR OLD.status NOT IN ('sending', 'paused')
       OR NEW.ab_winner IS NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_INVALID' USING ERRCODE = '42501';
    END IF;
    IF v_actor IS DISTINCT FROM 'system' THEN
      IF v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = OLD.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
        ) INTO v_is_manager;
      END IF;
      IF NOT v_is_manager THEN
        RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_approved := EXISTS (
      SELECT 1
        FROM ludy_email.campaign_approval ca
       WHERE ca.org_id = OLD.org_id
         AND ca.campaign_id = OLD.id
         AND ca.revision = OLD.revision
         AND ca.content_hash = OLD.content_hash
         AND ca.decision = 'approved'
    );

    IF OLD.status = 'draft' AND NEW.status IN ('in_review', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status = 'approved' THEN
      IF NOT v_approved THEN
        RAISE EXCEPTION 'CAMPAIGN_APPROVAL_REQUIRED' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status = 'scheduled' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
        RAISE EXCEPTION 'CAMPAIGN_SCHEDULE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status IN ('draft', 'paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SEND_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status IN ('paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status = 'sent' THEN
      IF v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SENT_SYSTEM_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'cancelled' THEN
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR (v_actor IS DISTINCT FROM 'system' AND (v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL)) THEN
        RAISE EXCEPTION 'CAMPAIGN_RESUME_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'CAMPAIGN_INVALID_TRANSITION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (ROW(
        NEW.scheduled_at, NEW.started_at, NEW.sent_at, NEW.recipient_snapshot_done,
        NEW.total_recipients, NEW.queued_count, NEW.skipped_count, NEW.ab_test_started_at
      )
      IS DISTINCT FROM
      ROW(
        OLD.scheduled_at, OLD.started_at, OLD.sent_at, OLD.recipient_snapshot_done,
        OLD.total_recipients, OLD.queued_count, OLD.skipped_count, OLD.ab_test_started_at
      ))
     AND v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.campaign_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaign_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Updated ludy_email.sequence_guard() freezing UTM columns after draft
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.sequence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_admin boolean := false;
  v_utm_changed boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR NEW.approved_content_hash IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'SEQUENCE_MUST_START_DRAFT' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'SEQUENCE_IMMUTABLE_FIELD' USING ERRCODE = '42501';
  END IF;

  -- Any mutation to an active, paused, or archived sequence (resetting to draft, pausing,
  -- archiving, or editing metadata) requires a human owner/admin in the matching org context.
  IF OLD.status IN ('active', 'paused', 'archived') THEN
    IF v_org IS NULL
       OR v_org IS DISTINCT FROM NEW.org_id
       OR v_actor IS DISTINCT FROM 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR v_user IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_HUMAN_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;

    IF NOT COALESCE(v_is_admin, false) THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- UTM parameters freeze once a sequence leaves draft; editing UTM requires resetting to draft
  -- with prior R2 approval cleared (and never on an archived sequence).
  v_utm_changed := ROW(
    NEW.utm_enabled, NEW.utm_source, NEW.utm_medium, NEW.utm_campaign, NEW.utm_content
  ) IS DISTINCT FROM ROW(
    OLD.utm_enabled, OLD.utm_source, OLD.utm_medium, OLD.utm_campaign, OLD.utm_content
  ) OR (
    OLD.utm_enabled
    AND OLD.utm_campaign IS NULL
    AND NEW.name IS DISTINCT FROM OLD.name
  );
  IF v_utm_changed THEN
    IF OLD.status = 'archived'
       OR NEW.status <> 'draft'
       OR NEW.approved_content_hash IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'SEQUENCE_UTM_REQUIRES_DRAFT' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Clearing prior approval when resetting back to draft (e.g., editing steps or UTM) is allowed
  -- (already gated to human owner/admin above when OLD.status IN ('active', 'paused', 'archived')).
  IF NEW.status = 'draft'
     AND NEW.approved_content_hash IS NULL
     AND NEW.approved_by IS NULL
     AND NEW.approved_at IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'active'
     OR NEW.approved_content_hash IS DISTINCT FROM OLD.approved_content_hash
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    IF v_org IS NULL
       OR v_org IS DISTINCT FROM NEW.org_id
       OR v_actor IS DISTINCT FROM 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR v_user IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_HUMAN_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;

    IF NOT COALESCE(v_is_admin, false) THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;

    IF NEW.approved_content_hash IS NULL
       OR NEW.approved_by IS NULL
       OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_REQUIRED' USING ERRCODE = '42501';
    END IF;

    -- Changing approval fields must stamp the acting reviewer; resuming paused -> active keeps prior approval intact.
    IF NEW.approved_content_hash IS DISTINCT FROM OLD.approved_content_hash
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
      IF NEW.approved_by IS DISTINCT FROM v_user THEN
        RAISE EXCEPTION 'SEQUENCE_APPROVER_MISMATCH' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.status NOT IN ('paused', 'active') THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_REQUIRED' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.sequence_guard() FROM %I', v_role);
  END LOOP;
END $$;
