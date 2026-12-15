-- SPDX-License-Identifier: AGPL-3.0-only
-- Email campaign subject A/B testing (#8769, docs/plan/email.md v1.x):
-- 1. Adds A/B configuration and winner-resolution columns on ludy_email.campaign.
-- 2. Adds ab_variant and ab_phase on ludy_email.campaign_recipient with a supporting phase index.
-- 3. Adds ab_variant on ludy_email.campaign_link so opt-in click counts separate Variant A, Variant B,
--    and remainder winner traffic with zero PII and no change to public click URLs.
-- 4. Updates campaign_guard, campaign_recipient_guard, and campaigns_due_claim for A/B lifecycle rules.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.campaign A/B test columns, constraints, and column grants
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.campaign
  ADD COLUMN IF NOT EXISTS ab_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ab_subject_b text,
  ADD COLUMN IF NOT EXISTS ab_preheader_b text,
  ADD COLUMN IF NOT EXISTS ab_split_percent smallint,
  ADD COLUMN IF NOT EXISTS ab_wait_hours smallint,
  ADD COLUMN IF NOT EXISTS ab_winner_metric text,
  ADD COLUMN IF NOT EXISTS ab_test_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS ab_winner text,
  ADD COLUMN IF NOT EXISTS ab_winner_decided_at timestamptz,
  ADD COLUMN IF NOT EXISTS ab_winner_reason text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_subject_b_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_subject_b_ck
      CHECK (ab_subject_b IS NULL OR pg_catalog.length(pg_catalog.btrim(ab_subject_b)) BETWEEN 1 AND 240);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_preheader_b_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_preheader_b_ck
      CHECK (ab_preheader_b IS NULL OR pg_catalog.length(ab_preheader_b) <= 240);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_split_percent_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_split_percent_ck
      CHECK (ab_split_percent IS NULL OR ab_split_percent BETWEEN 10 AND 50);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_wait_hours_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_wait_hours_ck
      CHECK (ab_wait_hours IS NULL OR ab_wait_hours BETWEEN 1 AND 24);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_winner_metric_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_winner_metric_ck
      CHECK (ab_winner_metric IS NULL OR ab_winner_metric IN ('clicks', 'delivered'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_winner_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_winner_ck
      CHECK (ab_winner IS NULL OR ab_winner IN ('A', 'B'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_winner_reason_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_winner_reason_ck
      CHECK (ab_winner_reason IS NULL OR pg_catalog.length(pg_catalog.btrim(ab_winner_reason)) BETWEEN 1 AND 500);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_config_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_config_ck
      CHECK (
        (
          NOT ab_enabled
          AND ab_test_started_at IS NULL
          AND ab_winner IS NULL
          AND ab_winner_decided_at IS NULL
          AND ab_winner_reason IS NULL
        )
        OR (
          ab_enabled
          AND ab_subject_b IS NOT NULL
          AND ab_split_percent IS NOT NULL
          AND ab_wait_hours IS NOT NULL
          AND ab_winner_metric IS NOT NULL
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_runtime_state_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_runtime_state_ck
      CHECK (
        status IN ('sending', 'sent', 'paused', 'cancelled')
        OR (
          ab_test_started_at IS NULL
          AND ab_winner IS NULL
          AND ab_winner_decided_at IS NULL
          AND ab_winner_reason IS NULL
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass AND conname = 'campaign_ab_winner_pair_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_ab_winner_pair_ck
      CHECK (
        (ab_winner IS NULL AND ab_winner_decided_at IS NULL AND ab_winner_reason IS NULL)
        OR (ab_winner IS NOT NULL AND ab_winner_decided_at IS NOT NULL)
      );
  END IF;
END $$;

GRANT UPDATE (
  ab_enabled,
  ab_subject_b,
  ab_preheader_b,
  ab_split_percent,
  ab_wait_hours,
  ab_winner_metric,
  ab_test_started_at,
  ab_winner,
  ab_winner_decided_at,
  ab_winner_reason
) ON ludy_email.campaign TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.campaign_recipient A/B variant and phase columns
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.campaign_recipient
  ADD COLUMN IF NOT EXISTS ab_variant text,
  ADD COLUMN IF NOT EXISTS ab_phase text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_recipient'::pg_catalog.regclass AND conname = 'campaign_recipient_ab_variant_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign_recipient
      ADD CONSTRAINT campaign_recipient_ab_variant_ck
      CHECK (ab_variant IS NULL OR ab_variant IN ('A', 'B', 'winner'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_recipient'::pg_catalog.regclass AND conname = 'campaign_recipient_ab_phase_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign_recipient
      ADD CONSTRAINT campaign_recipient_ab_phase_ck
      CHECK (ab_phase IS NULL OR ab_phase IN ('test', 'remainder'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_recipient'::pg_catalog.regclass AND conname = 'campaign_recipient_ab_consistency_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign_recipient
      ADD CONSTRAINT campaign_recipient_ab_consistency_ck
      CHECK (
        (ab_phase IS NULL AND ab_variant IS NULL)
        OR (ab_phase = 'test' AND ab_variant IN ('A', 'B'))
        OR (ab_phase = 'remainder' AND (ab_variant IS NULL OR ab_variant = 'winner'))
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS campaign_recipient_ab_phase_idx
  ON ludy_email.campaign_recipient (org_id, campaign_id, ab_phase, status, id)
  WHERE ab_phase IS NOT NULL;

GRANT UPDATE (ab_variant) ON ludy_email.campaign_recipient TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. ludy_email.campaign_link per-variant aggregate click counting (zero PII)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.campaign_link
  ADD COLUMN IF NOT EXISTS ab_variant text NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_link'::pg_catalog.regclass AND conname = 'campaign_link_ab_variant_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign_link
      ADD CONSTRAINT campaign_link_ab_variant_ck
      CHECK (ab_variant IN ('', 'A', 'B', 'winner'));
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_link'::pg_catalog.regclass AND conname = 'campaign_link_uq'
  ) THEN
    ALTER TABLE ludy_email.campaign_link DROP CONSTRAINT campaign_link_uq;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_email.campaign_link'::pg_catalog.regclass AND conname = 'campaign_link_variant_uq'
  ) THEN
    ALTER TABLE ludy_email.campaign_link
      ADD CONSTRAINT campaign_link_variant_uq
      UNIQUE (org_id, campaign_id, revision, url_sha256, ab_variant);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Updated campaign_guard, campaign_recipient_guard, and campaigns_due_claim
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
    NEW.ab_wait_hours, NEW.ab_winner_metric
  ) IS DISTINCT FROM ROW(
    OLD.name, OLD.topic_id, OLD.audience_id, OLD.locale, OLD.from_local_part,
    OLD.reply_to, OLD.subject, OLD.preheader, OLD.blocks, OLD.content_hash, OLD.ai_drafted,
    OLD.ab_enabled, OLD.ab_subject_b, OLD.ab_preheader_b, OLD.ab_split_percent,
    OLD.ab_wait_hours, OLD.ab_winner_metric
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

CREATE OR REPLACE FUNCTION ludy_email.campaign_recipient_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_campaign record;
  v_subscribed boolean;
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
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT c.id, c.topic_id, c.status, c.revision, c.content_hash, c.ab_enabled
      INTO v_campaign
      FROM ludy_email.campaign c
     WHERE c.org_id = NEW.org_id AND c.id = NEW.campaign_id;

    IF NOT FOUND
       OR v_campaign.status <> 'sending'
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_email.campaign_approval ca
          WHERE ca.org_id = NEW.org_id
            AND ca.campaign_id = NEW.campaign_id
            AND ca.revision = v_campaign.revision
            AND ca.content_hash = v_campaign.content_hash
            AND ca.decision = 'approved'
       ) THEN
      RAISE EXCEPTION 'CAMPAIGN_NOT_APPROVED_SENDING' USING ERRCODE = '42501';
    END IF;

    IF (v_campaign.ab_enabled AND NEW.ab_phase IS NULL)
       OR (NOT v_campaign.ab_enabled AND NEW.ab_phase IS NOT NULL) THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_AB_MISMATCH' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.contact_point cp
        JOIN ludy_email.subscription s
          ON s.org_id = cp.org_id
         AND s.contact_point_id = cp.id
         AND s.topic_id = v_campaign.topic_id
       WHERE cp.org_id = NEW.org_id
         AND cp.id = NEW.contact_point_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND s.status = 'subscribed'
    ) INTO v_subscribed;

    IF NOT v_subscribed THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_UNSUBSCRIBED' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.campaign_id IS DISTINCT FROM OLD.campaign_id
     OR NEW.contact_point_id IS DISTINCT FROM OLD.contact_point_id
     OR NEW.ab_phase IS DISTINCT FROM OLD.ab_phase
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF NEW.ab_variant IS DISTINCT FROM OLD.ab_variant THEN
    IF NOT (OLD.ab_phase = 'remainder' AND OLD.ab_variant IS NULL AND NEW.ab_variant = 'winner') THEN
      RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (pg_catalog.to_jsonb(NEW) - 'updated_at') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'updated_at') THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_RECIPIENT_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.campaign_recipient_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaign_recipient_guard() FROM %I', v_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.campaigns_due_claim(p_limit integer DEFAULT 20)
RETURNS TABLE (org_id uuid, campaign_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.org_id, c.id
    FROM ludy_email.campaign c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
   WHERE ludy_kernel.org_app_on(c.org_id, 'email')
     AND (
       (c.status = 'scheduled' AND c.scheduled_at <= pg_catalog.now())
       OR (
         c.status = 'sending'
         AND NOT (
           c.ab_enabled
           AND c.recipient_snapshot_done
           AND c.ab_winner IS NULL
           AND c.ab_test_started_at IS NOT NULL
           AND c.ab_test_started_at + pg_catalog.make_interval(hours => c.ab_wait_hours) > pg_catalog.now()
           AND NOT EXISTS (
             SELECT 1 FROM ludy_email.campaign_recipient r
              WHERE r.org_id = c.org_id
                AND r.campaign_id = c.id
                AND r.ab_phase = 'test'
                AND r.status IN ('pending', 'queued')
           )
         )
       )
       OR (
         c.status = 'paused'
         AND c.pause_reason = 'daily_cap'
         AND c.paused_at IS NOT NULL
         AND (c.paused_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
       )
     )
   ORDER BY
     CASE
       WHEN c.status = 'scheduled'
            OR c.status = 'paused'
            OR NOT c.recipient_snapshot_done
            OR EXISTS (
              SELECT 1 FROM ludy_email.campaign_recipient r
               WHERE r.org_id = c.org_id
                 AND r.campaign_id = c.id
                 AND r.status = 'pending'
                 AND (NOT c.ab_enabled OR c.ab_winner IS NOT NULL OR r.ab_phase = 'test')
            ) THEN 0
       ELSE 1
     END ASC,
     COALESCE(c.scheduled_at, c.started_at, c.created_at) ASC,
     c.id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
$$;

REVOKE ALL ON FUNCTION ludy_email.campaigns_due_claim(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaigns_due_claim(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.campaigns_due_claim(integer) TO ludy_worker;
