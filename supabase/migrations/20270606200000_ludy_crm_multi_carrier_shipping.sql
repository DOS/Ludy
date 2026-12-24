-- SPDX-License-Identifier: AGPL-3.0-only
-- Multi-carrier shipping for Sales Orders (GHTK and Viettel Post beside GHN, #12305, Wave E3):
-- 1. Widens ludy_crm.shipping_carrier_config.carrier and ludy_crm.sales_order_shipment.carrier CHECK
--    constraints from ('ghn') to ('ghn', 'ghtk', 'viettel_post').
-- 2. Adds nullable pickup/destination province and district columns plus connection test state columns
--    on shipping_carrier_config and cancel_requested_at on sales_order_shipment.
-- 3. Updates ludy_crm.shipment_track_orgs(uuid, integer) to poll all enabled carriers with DISTINCT org_id.
-- 4. Restates ludy_kernel.mcp_write_row_ok verbatim from 20270605110000_ludy_crm_multiple_pipelines.sql,
--    widening ludy_crm.sales_order_shipment INSERT carrier allowlist to ('ghn', 'ghtk', 'viettel_post')
--    and requiring cancel_requested_at IS NULL.
-- 5. Creates pg-boss queues crm-order-shipment-cancel and crm-shipping-carrier-test.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.shipping_carrier_config
  DROP CONSTRAINT IF EXISTS shipping_carrier_config_carrier_check;

ALTER TABLE ludy_crm.shipping_carrier_config
  ADD CONSTRAINT shipping_carrier_config_carrier_check
  CHECK (carrier IN ('ghn', 'ghtk', 'viettel_post'));

ALTER TABLE ludy_crm.shipping_carrier_config
  ADD COLUMN IF NOT EXISTS from_province text,
  ADD COLUMN IF NOT EXISTS from_district text,
  ADD COLUMN IF NOT EXISTS from_province_id integer,
  ADD COLUMN IF NOT EXISTS last_test_status text,
  ADD COLUMN IF NOT EXISTS last_tested_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error_code text;

DO $$
BEGIN
  ALTER TABLE ludy_crm.shipping_carrier_config
    ADD CONSTRAINT shipping_carrier_config_from_province_ck
    CHECK (from_province IS NULL OR pg_catalog.char_length(from_province) BETWEEN 1 AND 120);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.shipping_carrier_config
    ADD CONSTRAINT shipping_carrier_config_from_district_ck
    CHECK (from_district IS NULL OR pg_catalog.char_length(from_district) BETWEEN 1 AND 120);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.shipping_carrier_config
    ADD CONSTRAINT shipping_carrier_config_from_province_id_ck
    CHECK (from_province_id IS NULL OR from_province_id > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.shipping_carrier_config
    ADD CONSTRAINT shipping_carrier_config_last_test_status_check
    CHECK (last_test_status IS NULL OR last_test_status IN ('ok', 'auth_error', 'rate_limited', 'unreachable', 'failed'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.shipping_carrier_config
    ADD CONSTRAINT shipping_carrier_config_last_error_code_ck
    CHECK (last_error_code IS NULL OR pg_catalog.char_length(last_error_code) BETWEEN 1 AND 64);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE ludy_crm.sales_order_shipment
  DROP CONSTRAINT IF EXISTS sales_order_shipment_carrier_check;

ALTER TABLE ludy_crm.sales_order_shipment
  ADD CONSTRAINT sales_order_shipment_carrier_check
  CHECK (carrier IN ('ghn', 'ghtk', 'viettel_post'));

-- Relax to_district_id CHECK from (> 0) so GHTK and Viettel Post rows can store 0 when unset while GHN strictly requires > 0 (#12305).
ALTER TABLE ludy_crm.sales_order_shipment
  DROP CONSTRAINT IF EXISTS sales_order_shipment_to_district_id_check;

ALTER TABLE ludy_crm.sales_order_shipment
  ADD CONSTRAINT sales_order_shipment_to_district_id_check
  CHECK ((carrier = 'ghn' AND to_district_id > 0) OR (carrier <> 'ghn' AND to_district_id >= 0));

ALTER TABLE ludy_crm.sales_order_shipment
  ADD COLUMN IF NOT EXISTS to_province text,
  ADD COLUMN IF NOT EXISTS to_district text,
  ADD COLUMN IF NOT EXISTS to_province_id integer,
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;

CREATE INDEX IF NOT EXISTS sales_order_shipment_stale_cancel_idx
  ON ludy_crm.sales_order_shipment (cancel_requested_at, org_id)
  WHERE status IN ('created', 'picking') AND cancel_requested_at IS NOT NULL;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_to_province_ck
    CHECK (to_province IS NULL OR pg_catalog.char_length(to_province) BETWEEN 1 AND 120);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_to_district_ck
    CHECK (to_district IS NULL OR pg_catalog.char_length(to_district) BETWEEN 1 AND 120);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_to_province_id_ck
    CHECK (to_province_id IS NULL OR to_province_id > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE OR REPLACE FUNCTION ludy_crm.shipment_track_orgs(p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT c.org_id
  FROM ludy_crm.shipping_carrier_config c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  WHERE c.carrier IN ('ghn', 'ghtk', 'viettel_post')
    AND c.enabled
    AND (p_after IS NULL OR c.org_id > p_after)
    AND EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_shipment s
      JOIN ludy_crm.sales_order o ON o.org_id = s.org_id AND o.id = s.order_id
      WHERE s.org_id = c.org_id
        AND s.carrier = c.carrier
        AND s.tracking_code IS NOT NULL
        AND s.status IN ('created', 'picking', 'in_transit', 'delivering', 'delivery_failed', 'returning')
        AND (s.next_poll_after IS NULL OR s.next_poll_after <= pg_catalog.now())
        AND o.status = 'confirmed'
    )
  ORDER BY c.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_track_orgs(uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_track_orgs(uuid, integer) TO ludy_worker;

-- Include stale live cancel requests in ludy_crm.shipment_stale_orgs so lost cancel jobs are discovered and cleared (#12305).
CREATE OR REPLACE FUNCTION ludy_crm.shipment_stale_orgs(p_before timestamptz, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT s.org_id
  FROM ludy_crm.sales_order_shipment s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE (
    (s.status = 'queued' AND s.claimed_at IS NOT NULL AND s.claimed_at < p_before)
    OR (s.status = 'quoting' AND s.created_at < p_before AND COALESCE(s.claimed_at, s.created_at) < p_before)
    OR (s.status IN ('created', 'picking') AND s.cancel_requested_at IS NOT NULL AND s.cancel_requested_at < p_before)
  )
    AND (p_after IS NULL OR s.org_id > p_after)
    AND ludy_kernel.org_app_on(s.org_id, 'crm')
  ORDER BY s.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_stale_orgs(timestamptz, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_stale_orgs(timestamptz, uuid, integer) TO ludy_worker;

-- ============================================================================
-- Restate ludy_kernel.mcp_write_row_ok verbatim from 20270605110000_ludy_crm_multiple_pipelines.sql
-- widening ludy_crm.sales_order_shipment carrier to ('ghn', 'ghtk', 'viettel_post')
-- and pinning cancel_requested_at IS NULL on quoting-only INSERT under mcp_engage_write (#12305)
-- ============================================================================
-- migration-lint: cross-module #12305 mcp_write_row_ok restates the full engage write guard from 20270605110000_ludy_crm_multiple_pipelines.sql to allow ghtk and viettel_post quoting-only inserts on ludy_crm.sales_order_shipment
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_write_row_ok(p_kind text, p_table text, p_op text, p_old jsonb, p_new jsonb, p_grantor uuid) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_changed text[];
BEGIN
  IF p_op NOT IN ('INSERT', 'UPDATE', 'DELETE') THEN
    RETURN false;
  END IF;
  v_changed := CASE WHEN p_op = 'UPDATE' THEN ludy_kernel.mcp_changed_columns(p_old, p_new) ELSE ARRAY[]::text[] END;
  IF p_kind = 'mcp_engage_write' THEN
    RETURN CASE
      WHEN p_table = 'ludy_kernel.conversation' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['assignee_user_id', 'status', 'resolved_at', 'resolved_by', 'party_id', 'intent', 'intent_set_by', 'intent_set_at', 'updated_at']::text[]
        AND p_new ->> 'status' IN ('new', 'pending', 'resolved')
        AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' IS NOT DISTINCT FROM p_old ->> 'resolved_by' OR p_new ->> 'resolved_by' = p_grantor::text)
        AND (p_new ->> 'intent' IS NULL OR p_new ->> 'intent' IN ('question', 'order_or_price', 'complaint', 'invoice_request', 'spam'))
        AND ((p_new ->> 'intent' IS NULL) = (p_new ->> 'intent_set_at' IS NULL))
        AND (NOT (v_changed && ARRAY['intent', 'intent_set_by', 'intent_set_at']::text[])
             OR (p_new ->> 'intent' IS NULL AND p_new ->> 'intent_set_by' IS NULL)
             OR (p_new ->> 'intent' IS NOT NULL AND p_new ->> 'intent_set_by' = p_grantor::text))
      WHEN p_table = 'ludy_kernel.conversation_note' THEN
        p_op = 'INSERT' AND p_new ->> 'author_user_id' = p_grantor::text
      WHEN p_table = 'ludy_kernel.party' THEN
        (p_op = 'INSERT'
          AND p_new ->> 'source_trust' = 'external'
          AND p_new ->> 'erased_at' IS NULL
          AND ((p_new ->> 'email' IS NULL AND p_new ->> 'email_trust' IS NULL)
               OR (p_new ->> 'email' IS NOT NULL AND p_new ->> 'email_trust' = 'unverified'))
          AND p_new ->> 'email_source_conversation_id' IS NULL
          AND ((p_new ->> 'phone' IS NULL AND p_new ->> 'phone_trust' IS NULL)
               OR (p_new ->> 'phone' IS NOT NULL AND p_new ->> 'phone_trust' = 'unverified'))
          AND p_new ->> 'phone_source_conversation_id' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'email_trust', 'email_source_conversation_id', 'phone', 'phone_trust', 'phone_source_conversation_id', 'version', 'updated_at', 'search']::text[]
            AND (p_new ->> 'search' IS NULL OR p_new -> 'search' IS NOT DISTINCT FROM p_old -> 'search')
            AND (p_old ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version')::int = (p_old ->> 'version')::int + 1
            AND p_old ->> 'duplicate_of' IS NULL
            AND p_old ->> 'erased_at' IS NULL
            AND p_old ->> 'name' IS DISTINCT FROM 'Đã xóa theo yêu cầu'
            AND ((p_new ->> 'email' IS NOT DISTINCT FROM p_old ->> 'email'
                  AND p_new ->> 'email_trust' IS NOT DISTINCT FROM p_old ->> 'email_trust'
                  AND p_new ->> 'email_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'email_source_conversation_id')
                 OR (p_old ->> 'email' IS NULL
                     AND p_new ->> 'email' IS NOT NULL
                     AND p_new ->> 'email_trust' = 'unverified'
                     AND p_new ->> 'email_source_conversation_id' IS NOT NULL))
            AND ((p_new ->> 'phone' IS NOT DISTINCT FROM p_old ->> 'phone'
                  AND p_new ->> 'phone_trust' IS NOT DISTINCT FROM p_old ->> 'phone_trust'
                  AND p_new ->> 'phone_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'phone_source_conversation_id')
                 OR (p_old ->> 'phone' IS NULL
                     AND p_new ->> 'phone' IS NOT NULL
                     AND p_new ->> 'phone_trust' = 'unverified'
                     AND p_new ->> 'phone_source_conversation_id' IS NOT NULL))
            AND (p_new ->> 'email' IS DISTINCT FROM p_old ->> 'email' OR p_new ->> 'phone' IS DISTINCT FROM p_old ->> 'phone'))
      WHEN p_table = 'ludy_crm.booking' THEN
        p_op = 'UPDATE'
        AND p_old ->> 'calendar_event_id' IS NOT NULL
        AND (
          (v_changed <@ ARRAY['status', 'no_show_at', 'no_show_by']::text[]
           AND ((p_old ->> 'status' = 'confirmed'
                 AND p_new ->> 'status' = 'no_show'
                 AND p_new ->> 'no_show_at' IS NOT NULL
                 AND p_new ->> 'no_show_by' = p_grantor::text)
                OR (p_old ->> 'status' = 'no_show'
                    AND p_new ->> 'status' = 'confirmed'
                    AND p_new ->> 'no_show_at' IS NULL
                    AND p_new ->> 'no_show_by' IS NULL)))
          OR (v_changed <@ ARRAY['deal_id', 'deal_link_source']::text[]
              AND p_old ->> 'status' IN ('confirmed', 'cancelled', 'no_show')
              AND p_new ->> 'deal_id' IS NOT NULL
              AND p_new ->> 'deal_link_source' = 'manual')
        )
      WHEN p_table = 'ludy_crm.company_dossier' THEN
        p_op = 'UPDATE'
        AND v_changed <@ ARRAY['public_verified', 'updated_at']::text[]
        AND pg_catalog.jsonb_typeof(p_new -> 'public_verified') = 'object'
        AND ((p_new -> 'public_verified') - 'mcpResearch') IS NOT DISTINCT FROM (COALESCE(p_old -> 'public_verified', '{}'::jsonb) - 'mcpResearch')
        AND pg_catalog.jsonb_typeof((p_new -> 'public_verified') -> 'mcpResearch') = 'array'
        AND pg_catalog.jsonb_array_length((p_new -> 'public_verified') -> 'mcpResearch') BETWEEN 1 AND 50
      WHEN p_table = 'ludy_crm.pipeline' THEN
        p_op = 'INSERT'
        AND p_new ->> 'is_default' = 'true'
        AND p_new ->> 'name' = 'Quy trình bán hàng'
        AND p_new ->> 'position' = '1'
        AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_crm.pipeline_stage' THEN
        p_op = 'INSERT' AND (p_new ->> 'name') || '|' || (p_new ->> 'kind') || '|' || (p_new ->> 'position') = ANY (ARRAY[
          'Mới|open|1', 'Đã liên hệ|open|2', 'Báo giá|open|3', 'Thương lượng|open|4', 'Thắng|won|5', 'Thua|lost|6']::text[])
      WHEN p_table = 'ludy_crm.deal' THEN
        (p_op = 'INSERT' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text AND p_new ->> 'referral_won_at' IS NULL)
        OR (p_op = 'UPDATE' AND v_changed <@ ARRAY['stage_id', 'sort_key', 'closed_at', 'lost_reason', 'referral_won_at', 'version', 'updated_by', 'updated_at']::text[]
            AND (p_new ->> 'referral_won_at' IS NOT DISTINCT FROM p_old ->> 'referral_won_at'
                 OR (p_old ->> 'referral_won_at' IS NULL AND p_old ->> 'referred_by_party_id' IS NOT NULL AND p_new ->> 'closed_at' IS NOT NULL AND p_new ->> 'lost_reason' IS NULL))
            AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed = ARRAY['sort_key']::text[])
        OR (p_op = 'UPDATE' AND p_old ->> 'actor_origin' = 'mcp' AND p_old ->> 'closed_at' IS NULL
            AND v_changed <@ ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND v_changed && ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
        OR (p_op = 'UPDATE' AND p_old ->> 'closed_at' IS NULL
            AND p_old ->> 'referred_by_party_id' IS NULL AND p_new ->> 'referred_by_party_id' IS NOT NULL
            AND v_changed <@ ARRAY['referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
      WHEN p_table = 'ludy_crm.deal_stage_history' THEN
        p_op = 'INSERT'
        AND p_new ->> 'deal_id' IS NOT NULL
        AND p_new ->> 'to_stage_id' IS NOT NULL
        AND p_new ->> 'changed_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
      WHEN p_table = 'ludy_crm.dy_action_bundle' THEN
        p_op = 'INSERT'
        AND p_new ->> 'origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'coworker' = 'sales'
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'edited_before_approve' = 'false'
        AND p_new -> 'applied_items' = '[]'::jsonb
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
      WHEN p_table = 'ludy_crm.quote' THEN
        (p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND p_old ->> 'status' = 'draft' AND p_new ->> 'status' = 'draft'
            AND v_changed <@ ARRAY['valid_until', 'remarks', 'terms', 'subtotal', 'vat_amount', 'total', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
      WHEN p_table = 'ludy_email.campaign' THEN
        p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'ai_drafted' = 'true' AND p_new ->> 'revision' = '1'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' IS NULL
        AND p_new ->> 'scheduled_at' IS NULL AND p_new ->> 'started_at' IS NULL AND p_new ->> 'sent_at' IS NULL AND p_new ->> 'paused_at' IS NULL
        AND p_new ->> 'pause_reason' IS NULL AND p_new ->> 'cancelled_at' IS NULL AND p_new ->> 'recipient_snapshot_done' = 'false'
        AND p_new ->> 'total_recipients' = '0' AND p_new ->> 'queued_count' = '0' AND p_new ->> 'skipped_count' = '0'
      WHEN p_table = 'ludy_email.template' THEN
        p_op = 'INSERT' AND p_new ->> 'kind' = 'campaign' AND p_new ->> 'slot' IS NULL AND p_new ->> 'ai_drafted' = 'true'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'published_version' IS NULL AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_email.consent_event' THEN
        p_op = 'INSERT'
        AND p_new ->> 'action' = 'opt_out'
        AND p_new ->> 'basis' = 'api'
        AND p_new ->> 'source' = 'chat:opt_out'
        AND p_new -> 'evidence' ->> 'channel' = 'chat'
        AND (p_new -> 'evidence' ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND p_new -> 'evidence' ->> 'recordedBy' = p_grantor::text
      WHEN p_table = 'ludy_email.subscription' THEN
        (p_op = 'INSERT'
         AND p_new ->> 'status' = 'unsubscribed'
         AND p_new ->> 'operator_note' IS NULL
         AND p_new ->> 'welcome_sent_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND p_new ->> 'status' = 'unsubscribed'
            AND v_changed <@ ARRAY['status', 'latest_event_id', 'updated_at']::text[])
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      WHEN p_table = 'ludy_crm.sales_order_shipment' THEN
        p_op = 'INSERT'
        AND p_new ->> 'carrier' IN ('ghn', 'ghtk', 'viettel_post')
        AND p_new ->> 'status' = 'quoting'
        AND p_new ->> 'quoted_fee_vnd' ~ '^0(?:\.0+)?$'
        AND p_new ->> 'actual_fee_vnd' IS NULL
        AND p_new ->> 'tracking_code' IS NULL
        AND p_new ->> 'carrier_order_id' IS NULL
        AND p_new ->> 'expected_delivery_at' IS NULL
        AND p_new ->> 'error_code' IS NULL
        AND p_new ->> 'proposal_id' IS NULL
        AND p_new ->> 'quoted_at' IS NULL
        AND p_new ->> 'queued_at' IS NULL
        AND p_new ->> 'claimed_at' IS NULL
        AND p_new ->> 'settled_at' IS NULL
        AND p_new ->> 'pii_redacted_at' IS NULL
        AND p_new ->> 'status_at' IS NULL
        AND p_new -> 'status_history' = '[]'::jsonb
        AND p_new ->> 'cod_collected_vnd' IS NULL
        AND p_new ->> 'last_polled_at' IS NULL
        AND p_new ->> 'next_poll_after' IS NULL
        AND p_new ->> 'poll_backoff_count' = '0'
        AND p_new ->> 'cancel_requested_at' IS NULL
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.enrichment_external_proposal' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'source' = 'mcp_external'
        AND p_new ->> 'connector_id' IS NULL
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_social.listening_item' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'ingest_channel' = 'mcp_external'
        AND p_new ->> 'source_id' IS NULL
        AND p_new ->> 'status' = 'open'
        AND p_new ->> 'sentiment' = 'unclassified'
        AND p_new ->> 'triage_source' = 'rules'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'ai_reply_draft' IS NULL
        AND p_new ->> 'ai_reason' IS NULL
        AND p_new ->> 'ai_triaged_at' IS NULL
        AND p_new ->> 'ai_suggest_crm_followup' = 'false'
        AND p_new ->> 'conversation_id' IS NULL
        AND p_new ->> 'party_id' IS NULL
        AND p_new ->> 'task_id' IS NULL
        AND p_new ->> 'triage_note' IS NULL
        AND p_new -> 'matched_keywords' = '[]'::jsonb
        AND p_new ->> 'created_by' = p_grantor::text
      ELSE false
    END;
  ELSIF p_kind = 'mcp_ads_draft' THEN
    RETURN CASE
      WHEN p_table = 'ludy_ads.ad_campaign_draft' THEN
        p_op = 'INSERT' AND p_new ->> 'origin' = 'ai' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'proposal_id' IS NULL AND p_new ->> 'approved_at' IS NULL
      ELSE false
    END;
  ELSIF p_kind = 'mcp_notes_draft_write' THEN
    RETURN CASE
      -- Create-only unpublished AI draft note for the sealed grantor (#6826, #8181): INSERT only, Uy or Dy, never edit/overwrite/delete/publish, never notebooks/meetings/todos.
      WHEN p_table = 'ludy_notes.note' THEN
        p_op = 'INSERT'
        AND p_new ->> 'author_user_id' = p_grantor::text
        AND p_new ->> 'visibility' = 'private'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'ai_coworker' IN ('uy', 'dy')
        AND p_new ->> 'mcp_dedupe_key' IS NOT NULL
        AND p_new ->> 'notebook_id' IS NULL
        AND p_new ->> 'source_meeting_id' IS NULL
        AND p_new ->> 'pinned' = 'false'
        AND p_new ->> 'archived_at' IS NULL
        AND p_new ->> 'deleted_at' IS NULL
        AND p_new ->> 'revision' = '1'
      ELSE false
    END;
  END IF;
  RETURN false;
END $$;
-- migration-lint: cross-module #12305 restated mcp_write_row_ok EXECUTE matrix: revoke from all non-owner roles
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

SELECT ludy_jobs.create_queue('crm-order-shipment-cancel', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('crm-shipping-carrier-test', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
