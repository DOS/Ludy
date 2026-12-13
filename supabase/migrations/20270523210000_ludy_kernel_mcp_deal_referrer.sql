-- SPDX-License-Identifier: AGPL-3.0-only
-- Kernel MCP write shape, deal grant/origin stamps, and wake event registration for deal referral tracking (#8184, ADR-0051 decisions 8, 11, and 13):
--   1. Restate `ludy_kernel.mcp_write_row_ok` whole from 20270523170000:
--      - `ludy_crm.deal` INSERT requires `referral_won_at IS NULL`;
--      - `ludy_crm.deal` stage move UPDATE allows stamping `referral_won_at` once on a closing move when a referrer is set;
--      - `ludy_crm.deal` grant-own open edit allows `referred_by_party_id` alongside `title`, `amount`, `expected_close`;
--      - `ludy_crm.deal` adds a narrow null-fill UPDATE branch so Dy can set an empty `referred_by_party_id` on any open deal (never overwriting an existing referrer or touching closed deals or other columns).
--   2. Restate `ludy_kernel.mcp_deal_grant()` whole from 20270505200000:
--      - stamps `referred_by_origin` ('mcp' when set in `mcp_engage_write`, else 'ui'; immutable unless `referred_by_party_id` changes);
--      - keeps `referral_won_at` monotonic once set (cannot be cleared or overwritten);
--      - enforces grant ownership when modifying a non-null `referred_by_party_id` in `mcp_engage_write` and refuses closed deals.
--   3. Restate `ludy_kernel.mcp_origin_stamp_update()` whole from 20270123300000 so setting `referred_by_party_id` in `mcp_engage_write` taints the deal.
--   4. Register `engage.referral_won` in `ludy_kernel.mcp_wake_event_type` (ids + Vietnam date only).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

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
        (p_op = 'INSERT' AND p_new ->> 'source_trust' = 'external' AND p_new ->> 'erased_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'phone', 'version', 'updated_at', 'search']::text[]
            AND (p_new ->> 'search' IS NULL OR p_new -> 'search' IS NOT DISTINCT FROM p_old -> 'search')
            AND (p_old ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version')::int = (p_old ->> 'version')::int + 1
            AND p_old ->> 'duplicate_of' IS NULL
            AND p_old ->> 'erased_at' IS NULL
            AND p_old ->> 'name' IS DISTINCT FROM 'Đã xóa theo yêu cầu'
            AND (p_new ->> 'email' IS NOT DISTINCT FROM p_old ->> 'email' OR (p_old ->> 'email' IS NULL AND p_new ->> 'email' IS NOT NULL))
            AND (p_new ->> 'phone' IS NOT DISTINCT FROM p_old ->> 'phone' OR (p_old ->> 'phone' IS NULL AND p_new ->> 'phone' IS NOT NULL))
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
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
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
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      WHEN p_table = 'ludy_crm.sales_order_shipment' THEN
        p_op = 'INSERT'
        AND p_new ->> 'carrier' = 'ghn'
        AND p_new ->> 'status' = 'quoting'
        AND p_new ->> 'quoted_fee_vnd' ~ '^0(?:\.0+)?$'
        AND p_new ->> 'actual_fee_vnd' IS NULL
        AND p_new ->> 'tracking_code' IS NULL
        AND p_new ->> 'carrier_order_id' IS NULL
        AND p_new ->> 'expected_delivery_at' IS NULL
        AND p_new ->> 'error_code' IS NULL
        AND p_new ->> 'proposal_id' IS NULL
        AND p_new ->> 'quoted_at' IS NULL
        AND p_new ->> 'settled_at' IS NULL
        AND p_new ->> 'pii_redacted_at' IS NULL
        AND p_new ->> 'status_at' IS NULL
        AND p_new -> 'status_history' = '[]'::jsonb
        AND p_new ->> 'cod_collected_vnd' IS NULL
        AND p_new ->> 'last_polled_at' IS NULL
        AND p_new ->> 'next_poll_after' IS NULL
        AND p_new ->> 'poll_backoff_count' = '0'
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
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Deal grant, referrer origin, and monotonic referral_won_at trigger (#6624, #8184).
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_deal_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_agent uuid;
  v_engage boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_engage := ludy_kernel.ctx_mcp_engage_write();
    NEW.ai_grant_id := CASE WHEN v_engage THEN (ludy_kernel.ctx_verified() ->> 'agent')::uuid ELSE NULL END;
    NEW.referred_by_origin := CASE WHEN v_engage AND NEW.referred_by_party_id IS NOT NULL THEN 'mcp' ELSE 'ui' END;
    RETURN NEW;
  END IF;
  NEW.ai_grant_id := OLD.ai_grant_id;
  -- Once stamped on first win with a referrer, `referral_won_at` stays immutable so moving back and forth never raises twice.
  IF OLD.referral_won_at IS NOT NULL AND NEW.referral_won_at IS DISTINCT FROM OLD.referral_won_at THEN
    RAISE EXCEPTION 'REFERRAL_WON_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'ludy_crm.deal';
  END IF;
  -- Cheap-first check: read the sealed context only when a guarded column changed.
  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.expected_close IS DISTINCT FROM OLD.expected_close THEN
    IF ludy_kernel.ctx_mcp_engage_write() THEN
      v_agent := (ludy_kernel.ctx_verified() ->> 'agent')::uuid;
      IF v_agent IS NULL OR OLD.ai_grant_id IS DISTINCT FROM v_agent OR OLD.actor_origin IS DISTINCT FROM 'mcp' OR OLD.closed_at IS NOT NULL THEN
        RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'ludy_crm.deal';
      END IF;
    END IF;
  END IF;
  IF NEW.referred_by_party_id IS DISTINCT FROM OLD.referred_by_party_id THEN
    v_engage := ludy_kernel.ctx_mcp_engage_write();
    IF v_engage THEN
      IF OLD.closed_at IS NOT NULL THEN
        RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'ludy_crm.deal';
      END IF;
      IF OLD.referred_by_party_id IS NOT NULL THEN
        v_agent := (ludy_kernel.ctx_verified() ->> 'agent')::uuid;
        IF v_agent IS NULL OR OLD.ai_grant_id IS DISTINCT FROM v_agent OR OLD.actor_origin IS DISTINCT FROM 'mcp' THEN
          RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'ludy_crm.deal';
        END IF;
      END IF;
      NEW.referred_by_origin := CASE WHEN NEW.referred_by_party_id IS NOT NULL THEN 'mcp' ELSE 'ui' END;
    ELSE
      NEW.referred_by_origin := 'ui';
    END IF;
  ELSE
    NEW.referred_by_origin := OLD.referred_by_origin;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_deal_grant() FROM PUBLIC;

-- Setting `referred_by_party_id` in `mcp_engage_write` taints the deal (#8184), matching title and lost_reason.
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_origin_stamp_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_text_changed boolean;
BEGIN
  NEW.actor_origin := OLD.actor_origin;
  NEW.tainted := OLD.tainted;
  IF ludy_kernel.ctx_mcp_engage_write() THEN
    IF TG_TABLE_NAME = 'deal' THEN
      v_text_changed := NEW.title IS DISTINCT FROM OLD.title
        OR (NEW.lost_reason IS NOT NULL AND NEW.lost_reason IS DISTINCT FROM OLD.lost_reason)
        OR (NEW.referred_by_party_id IS NOT NULL AND NEW.referred_by_party_id IS DISTINCT FROM OLD.referred_by_party_id);
    ELSE
      v_text_changed := true;
    END IF;
    IF v_text_changed THEN
      NEW.tainted := true;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_origin_stamp_update() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_origin_stamp_update() TO ludy_tenant;

-- Register `engage.referral_won` wake event (ids + Vietnam date only; zero names, titles, or messages).
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.referral_won', 'ludy.engage.write',
   '{"deal_id": "id", "referrer_party_id": "id", "won_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
