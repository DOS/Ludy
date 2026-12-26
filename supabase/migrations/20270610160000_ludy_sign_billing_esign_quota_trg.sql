-- SPDX-License-Identifier: AGPL-3.0-only
-- Open-core Slice 1E eSign quota support (Issue #12738, docs/plan/ludy-cloud-billing-entitlements.md Section 4.4):
-- 1. Sealed-context STABLE SECURITY DEFINER function ludy_sign.org_monthly_sent_envelopes(timestamptz, timestamptz)
--    reading ctx_org_id() only so plain SIGN_WRITERS members cannot bypass monthly eSign quotas via hidden
--    hr_contract or meeting_minutes envelopes.
-- 2. Transaction-local GUC-activated BEFORE INSERT OR UPDATE OF sent_at trigger on ludy_sign.envelope so orgless
--    edge SECURITY DEFINER routes (sign-api-v1, sign-direct-link, sign-public-hub) enforce monthly eSign envelope
--    quotas atomically under ludy_app with identical lock order to in-app sendDraftEnvelope.

CREATE OR REPLACE FUNCTION ludy_sign.org_monthly_sent_envelopes(
  p_start timestamptz,
  p_next_start timestamptz
)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN ludy_kernel.ctx_org_id() IS NULL THEN 0
    ELSE (
      SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.envelope e
       WHERE e.org_id = ludy_kernel.ctx_org_id()
         AND (
           (e.sent_at IS NOT NULL AND e.sent_at >= p_start AND e.sent_at < p_next_start)
           OR (
             e.status = 'draft'
             AND e.direct_link_id IS NOT NULL
             AND e.inspect_status <> 'failed'
             AND e.created_at >= p_start
             AND e.created_at < p_next_start
           )
         )
    )
  END;
$$;

REVOKE ALL ON FUNCTION ludy_sign.org_monthly_sent_envelopes(timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_sign.org_monthly_sent_envelopes(timestamptz, timestamptz) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_sign.enforce_billing_esign_quota_trg()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hard_raw text := pg_catalog.current_setting('ludy_billing.esign_quota_hard', true);
  v_soft_raw text := pg_catalog.current_setting('ludy_billing.esign_quota_soft', true);
  v_public_raw text := pg_catalog.current_setting('ludy_billing.esign_quota_public', true);
  v_hard bigint;
  v_soft bigint;
  v_is_public boolean := (v_public_raw = '1');
  v_is_transition_to_sent boolean := false;
  v_is_direct_insert boolean := false;
  v_period text;
  v_month_start timestamptz;
  v_next_month_start timestamptz;
  v_used bigint;
  v_event_id uuid;
BEGIN
  IF (v_hard_raw IS NULL OR v_hard_raw = '') AND (v_soft_raw IS NULL OR v_soft_raw = '') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_is_transition_to_sent := (NEW.sent_at IS NOT NULL);
    v_is_direct_insert := (NEW.direct_link_id IS NOT NULL);
  ELSIF TG_OP = 'UPDATE' THEN
    v_is_transition_to_sent := (OLD.sent_at IS NULL AND NEW.sent_at IS NOT NULL);
    IF NOT v_is_transition_to_sent THEN
      RETURN NEW;
    END IF;
  ELSE
    RETURN NEW;
  END IF;

  IF v_hard_raw IS NOT NULL AND v_hard_raw <> '' THEN
    v_hard := v_hard_raw::bigint;
  END IF;
  IF v_soft_raw IS NOT NULL AND v_soft_raw <> '' THEN
    v_soft := v_soft_raw::bigint;
  END IF;

  -- Serialize with in-app sendDraftEnvelope using the identical per-org advisory lock key.
  -- In UPDATE (api_key_send_envelope), the envelope row lock is already held, matching in-app lock order.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy.esign_quota:' || pg_catalog.lower(NEW.org_id::text), 0)
  );

  v_period := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM');
  v_month_start := (v_period || '-01 00:00:00+07:00')::timestamptz;
  v_next_month_start := ((pg_catalog.to_date(v_period || '-01', 'YYYY-MM-DD') + INTERVAL '1 month')::date::text || ' 00:00:00+07:00')::timestamptz;

  SELECT pg_catalog.count(*)::bigint
    INTO v_used
    FROM ludy_sign.envelope e
   WHERE e.org_id = NEW.org_id
     AND e.id IS DISTINCT FROM NEW.id
     AND (
       (e.sent_at IS NOT NULL AND e.sent_at >= v_month_start AND e.sent_at < v_next_month_start)
       OR (
         e.status = 'draft'
         AND e.direct_link_id IS NOT NULL
         AND e.inspect_status <> 'failed'
         AND e.created_at >= v_month_start
         AND e.created_at < v_next_month_start
       )
     );

  IF v_hard IS NOT NULL AND v_used >= v_hard THEN
    RAISE EXCEPTION 'QUOTA_EXCEEDED'
      USING ERRCODE = 'P0001',
            DETAIL = pg_catalog.jsonb_build_object(
              'resource', 'esign_envelopes',
              'limit', v_hard,
              'current', v_used,
              'public', v_is_public
            )::text;
  END IF;

  IF v_soft IS NOT NULL
     AND (v_is_transition_to_sent OR v_is_direct_insert)
     AND ((v_used < v_soft AND (v_used + 1) >= v_soft) OR (v_soft = 0 AND v_used = 0)) THEN
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.notification n
       WHERE n.org_id = NEW.org_id
         AND n.kind = 'kernel.quota_warning'
         AND n.dedupe_key = 'quota_warning:esign_envelopes:' || v_period
    ) THEN
      INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
      VALUES (
        NEW.org_id,
        'sign.quota.soft_reached',
        pg_catalog.jsonb_build_object(
          'resource', 'esign_envelopes',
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

REVOKE ALL ON FUNCTION ludy_sign.enforce_billing_esign_quota_trg() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_ludy_sign_billing_esign_quota ON ludy_sign.envelope;
CREATE TRIGGER trg_ludy_sign_billing_esign_quota
  BEFORE INSERT OR UPDATE OF sent_at ON ludy_sign.envelope
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.enforce_billing_esign_quota_trg();
