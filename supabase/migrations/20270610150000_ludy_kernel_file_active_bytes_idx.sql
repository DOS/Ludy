-- SPDX-License-Identifier: AGPL-3.0-only
-- Open-core Slice 1E kernel quota support (Issue #12738, docs/plan/ludy-cloud-billing-entitlements.md Section 4.4):
-- 1. Partial covering index on ludy_kernel.file (org_id) INCLUDE (size_bytes) WHERE original_deleted_at IS NULL.
-- 2. Sealed-context STABLE SECURITY DEFINER function ludy_kernel.org_active_storage_bytes() reading ctx_org_id()
--    only and returning the org's total active blob bytes across all persistent tenant blob tables regardless of
--    the uploader's per-row RLS visibility (zero triggers on blob tables, zero undeclared writes, zero deadlocks).
-- 3. Transaction-local GUC-activated BEFORE INSERT trigger on ludy_kernel.mail_message for orgless edge routes.

CREATE INDEX IF NOT EXISTS file_org_active_bytes_idx
  ON ludy_kernel.file (org_id)
  INCLUDE (size_bytes)
  WHERE original_deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS mail_message_org_quota_ts_idx
  ON ludy_kernel.mail_message (org_id, COALESCE(sent_at, scheduled_at, created_at))
  WHERE stream IN ('transactional', 'marketing');

CREATE TABLE IF NOT EXISTS ludy_kernel.org_storage_reservation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS org_storage_reservation_org_exp_idx
  ON ludy_kernel.org_storage_reservation (org_id, expires_at);

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.org_storage_reservation');
REVOKE UPDATE ON ludy_kernel.org_storage_reservation FROM ludy_tenant;

-- migration-lint: cross-module sum active tenant blob bytes across persistent module tables (#12738)
CREATE OR REPLACE FUNCTION ludy_kernel.org_active_storage_bytes()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN ludy_kernel.ctx_org_id() IS NULL THEN 0::bigint
    ELSE (
      COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.file WHERE org_id = ludy_kernel.ctx_org_id() AND original_deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.conversation_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.member_coworker_attachment WHERE org_id = ludy_kernel.ctx_org_id() AND deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_notes.attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(cv_size_bytes) FROM ludy_hr.candidate WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.task_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_comms_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_deliverable_proof_revision WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(byte_size) FROM ludy_projects.project_drawing_revisions WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(byte_size) FROM ludy_projects.project_equipment_photos WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_punch_item_photos WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_site_log_photo WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_work_order_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.portal_document_request WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(photo_size_bytes) FROM ludy_projects.project_snag WHERE org_id = ludy_kernel.ctx_org_id()), 0)
    )::bigint
  END;
$$;

REVOKE ALL ON FUNCTION ludy_kernel.org_active_storage_bytes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.org_active_storage_bytes() TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.enforce_billing_email_quota_trg()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hard_raw text := pg_catalog.current_setting('ludy_billing.email_quota_hard', true);
  v_soft_raw text := pg_catalog.current_setting('ludy_billing.email_quota_soft', true);
  v_hard bigint;
  v_soft bigint;
  v_ref_at timestamptz;
  v_period text;
  v_month_start timestamptz;
  v_next_month_start timestamptz;
  v_used bigint;
  v_event_id uuid;
  v_exempt text[] := ARRAY[
    'kernel.member.invite',
    'kernel.usage.deferred',
    'sign.otp',
    'sign.direct_otp',
    'sign.invite',
    'sign.delegated',
    'sign.completed',
    'projects.portal_otp',
    'projects.roadmap_otp',
    'notes.share_otp',
    'notes.wiki_otp',
    'email.signup_direct_confirm',
    'email.signup_confirm',
    'email.landing_page.doi',
    'email.api_v1.doi'
  ];
BEGIN
  IF (v_hard_raw IS NULL OR v_hard_raw = '') AND (v_soft_raw IS NULL OR v_soft_raw = '') THEN
    RETURN NEW;
  END IF;

  IF NEW.stream = 'system'
     OR NEW.status IN ('suppressed', 'failed', 'cancelled')
     OR NEW.template_key = ANY(v_exempt) THEN
    RETURN NEW;
  END IF;

  IF v_hard_raw IS NOT NULL AND v_hard_raw <> '' THEN
    v_hard := v_hard_raw::bigint;
  END IF;
  IF v_soft_raw IS NOT NULL AND v_soft_raw <> '' THEN
    v_soft := v_soft_raw::bigint;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy.email_quota:' || pg_catalog.lower(NEW.org_id::text), 0)
  );

  v_ref_at := COALESCE(NEW.sent_at, NEW.scheduled_at, pg_catalog.now());
  v_period := pg_catalog.to_char(v_ref_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM');
  v_month_start := (v_period || '-01 00:00:00+07:00')::timestamptz;
  v_next_month_start := ((pg_catalog.to_date(v_period || '-01', 'YYYY-MM-DD') + INTERVAL '1 month')::date::text || ' 00:00:00+07:00')::timestamptz;

  SELECT pg_catalog.count(*)::bigint
    INTO v_used
    FROM ludy_kernel.mail_message m
   WHERE m.org_id = NEW.org_id
     AND m.stream IN ('transactional', 'marketing')
     AND m.status IN ('queued', 'scheduled', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
     AND m.template_key <> ALL(v_exempt)
     AND m.id IS DISTINCT FROM NEW.id
     AND COALESCE(m.sent_at, m.scheduled_at, m.created_at) >= v_month_start
     AND COALESCE(m.sent_at, m.scheduled_at, m.created_at) < v_next_month_start;

  IF v_hard IS NOT NULL AND v_used >= v_hard THEN
    RAISE EXCEPTION 'QUOTA_EXCEEDED'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object(
              'resource', 'outbound_emails',
              'limit', v_hard,
              'current', v_used
            )::text;
  END IF;

  IF v_soft IS NOT NULL
     AND ((v_used < v_soft AND (v_used + 1) >= v_soft) OR (v_soft = 0 AND v_used = 0)) THEN
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.notification n
       WHERE n.org_id = NEW.org_id
         AND n.kind = 'kernel.quota_warning'
         AND n.dedupe_key = 'quota_warning:outbound_emails:' || v_period
    ) THEN
      INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
      VALUES (
        NEW.org_id,
        'kernel.quota.soft_reached',
        pg_catalog.jsonb_build_object(
          'resource', 'outbound_emails',
          'period', v_period,
          'limit', v_soft::text,
          'current', (v_used + 1)::text
        ),
        'system'
      )
      RETURNING id INTO v_event_id;
      INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
      VALUES (NEW.org_id, v_event_id);
      PERFORM pg_catalog.pg_notify('ludy_outbox', '');
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_kernel.enforce_billing_email_quota_trg() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_ludy_kernel_billing_email_quota ON ludy_kernel.mail_message;
CREATE TRIGGER trg_ludy_kernel_billing_email_quota
  BEFORE INSERT ON ludy_kernel.mail_message
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.enforce_billing_email_quota_trg();
