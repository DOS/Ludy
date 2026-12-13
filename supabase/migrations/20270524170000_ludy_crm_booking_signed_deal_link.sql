-- SPDX-License-Identifier: AGPL-3.0-only
-- HMAC-signed deal booking links (#8250, follow-up of #8197):
-- 1. Add nullable deal_vouched_party_id on ludy_crm.booking, stamped only by ludy_crm.booking_request_signed_deal
--    after the API verifies an HMAC-signed deal booking token bound to (org_id, event_type_id, deal_id, party_id).
-- 2. Legacy unsigned ?deal=<uuid> requests continue through ludy_crm.booking_request_deal / ludy_crm.booking_request_zns
--    leaving deal_vouched_party_id NULL so crm.booking.confirm downgrades them to party_unverified = true.
-- 3. Add ludy_crm.booking_request_signed_deal delegating to ludy_crm.booking_request_zns, executable by ludy_app alone.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS deal_vouched_party_id uuid;

CREATE OR REPLACE FUNCTION ludy_crm.booking_request_signed_deal(
  p_org text,
  p_type text,
  p_starts_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_time_zone text,
  p_token_sha256 bytea,
  p_token_org_id uuid,
  p_token_event_type_id uuid,
  p_deal_id uuid,
  p_vouched_party_id uuid,
  p_zns_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid;
BEGIN
  -- Delegates org_app_on, active tenant/type checks, booking insert, outbox emit, and optional unproven ZNS consent
  -- to booking_request_zns with p_deal_id => NULL so no deal is attached unless all four signed bindings match below.
  v_id := ludy_crm.booking_request_zns(
    p_org,
    p_type,
    p_starts_at,
    p_name,
    p_email,
    p_phone,
    p_note,
    p_time_zone,
    p_token_sha256,
    NULL::uuid,
    p_zns_consent_version
  );
  IF v_id IS NOT NULL
     AND p_token_org_id IS NOT NULL
     AND p_token_event_type_id IS NOT NULL
     AND p_deal_id IS NOT NULL
     AND p_vouched_party_id IS NOT NULL THEN
    -- Locate the new booking via its unique request_token_sha256 index and verify every signed claim
    -- (org_id, event_type_id, deal_id, deal.party_id) against live canonical rows in the same transaction.
    UPDATE ludy_crm.booking bk
    SET deal_id = d.id,
        deal_link_source = 'page',
        deal_vouched_party_id = d.party_id
    FROM ludy_crm.deal d
    JOIN ludy_kernel.party p
      ON p.org_id = d.org_id
     AND p.id = d.party_id
     AND p.duplicate_of IS NULL
     AND p.erased_at IS NULL
    WHERE bk.request_token_sha256 = p_token_sha256
      AND bk.id = v_id
      AND bk.org_id = p_token_org_id
      AND bk.event_type_id = p_token_event_type_id
      AND d.org_id = bk.org_id
      AND d.id = p_deal_id
      AND d.party_id = p_vouched_party_id;
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_request_signed_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid, uuid, uuid, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request_signed_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid, uuid, uuid, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request_signed_deal(text, text, timestamptz, text, text, text, text, text, bytea, uuid, uuid, uuid, uuid, text) TO ludy_app;
