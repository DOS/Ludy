-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Engage / CRM (issue #3116, follow-ups of #3103): record whether a booking's deal link came from the public
-- booking page (?deal=) or from a member's action, and simplify ludy_crm.booking_request_deal to join deal on the new
-- booking's own org_id via the unique request_token_sha256 index instead of looking up booking_event_type a second time.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS deal_link_source text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_deal_link_source_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_deal_link_source_check
      CHECK (deal_link_source IS NULL OR deal_link_source IN ('page', 'manual'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_crm.booking_request_deal(
  p_org text, p_type text, p_starts_at timestamptz, p_name text, p_email text, p_phone text, p_note text, p_time_zone text, p_token_sha256 bytea, p_deal_id uuid)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  -- The request itself, with every check and the outbox event, exactly as a request without a deal; the link below is part of the same call and transaction.
  v_id := ludy_crm.booking_request(p_org, p_type, p_starts_at, p_name, p_email, p_phone, p_note, p_time_zone, p_token_sha256);
  IF v_id IS NOT NULL AND p_deal_id IS NOT NULL THEN
    -- Locate the new booking via its unique request_token_sha256 index and join deal on the booking's own org_id.
    UPDATE ludy_crm.booking bk
    SET deal_id = d.id, deal_link_source = 'page'
    FROM ludy_crm.deal d
    WHERE bk.request_token_sha256 = p_token_sha256
      AND bk.id = v_id
      AND d.org_id = bk.org_id
      AND d.id = p_deal_id;
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_request_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid) TO ludy_app;
