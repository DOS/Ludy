-- SPDX-License-Identifier: AGPL-3.0-only
-- Booking security (#8197):
-- 1. Public booking page ZNS consent is recorded as unproven ('page_unverified') until a member confirms it or the
--    phone matches a verified Zalo OA shared phone (#8183). Legacy 'page' rows are converted to 'page_unverified'.
-- 2. Track member confirmation metadata on ludy_crm.booking (zns_consent_confirmed_by/at) and unverified public email
--    party links (party_unverified, party_verified_by/at).
-- 3. Add org-keyed phone_hash + index on ludy_crm.booking_zns_send for the per-phone monthly ZNS ceiling without
--    storing customer phone numbers in the ledger.
-- 4. Replace ludy_crm.booking_request_zns keeping the exact signature, delegation, and ludy_app grant.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS zns_consent_confirmed_by uuid;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS zns_consent_confirmed_at timestamptz;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS party_unverified boolean NOT NULL DEFAULT false;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS party_verified_by uuid;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS party_verified_at timestamptz;

ALTER TABLE ludy_crm.booking_zns_send ADD COLUMN IF NOT EXISTS phone_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_consent_source_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%page_unverified%'
  ) THEN
    ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_zns_consent_source_check;
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_zns_consent_source_check
      CHECK (zns_consent_source IS NULL OR zns_consent_source IN ('page', 'page_unverified', 'zalo_share_info', 'manual'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_consent_confirmed_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_zns_consent_confirmed_check
      CHECK ((zns_consent_confirmed_by IS NULL) = (zns_consent_confirmed_at IS NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_party_verified_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_party_verified_check
      CHECK ((party_verified_by IS NULL) = (party_verified_at IS NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_phone_hash_check'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_phone_hash_check
      CHECK (phone_hash IS NULL OR phone_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

-- Convert any earlier public booking page consent rows to 'page_unverified' so unproven typed phones never auto-send.
UPDATE ludy_crm.booking
SET zns_consent_source = 'page_unverified'
WHERE zns_consent_source = 'page';

CREATE INDEX IF NOT EXISTS booking_zns_send_phone_month_idx
  ON ludy_crm.booking_zns_send (org_id, month_key, phone_hash, status)
  WHERE phone_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_crm.booking_request_zns(
  p_org text,
  p_type text,
  p_starts_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_time_zone text,
  p_token_sha256 bytea,
  p_deal_id uuid,
  p_zns_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_id uuid;
  v_ver text;
BEGIN
  -- Delegates org_app_on and every booking check to booking_request_deal (which delegates to booking_request).
  v_id := ludy_crm.booking_request_deal(p_org, p_type, p_starts_at, p_name, p_email, p_phone, p_note, p_time_zone, p_token_sha256, p_deal_id);
  v_ver := NULLIF(pg_catalog.btrim(p_zns_consent_version), '');
  IF v_id IS NOT NULL AND v_ver IS NOT NULL AND pg_catalog.char_length(v_ver) <= 64
     AND p_phone IS NOT NULL AND pg_catalog.btrim(p_phone) <> '' THEN
    -- Typed phone + ticked box on the public page is unproven until verified via Zalo OA share-info or a member (#8197).
    UPDATE ludy_crm.booking bk
    SET zns_consent_at = pg_catalog.now(),
        zns_consent_version = v_ver,
        zns_consent_source = 'page_unverified'
    WHERE bk.request_token_sha256 = p_token_sha256
      AND bk.id = v_id;
  END IF;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request_zns(text, text, timestamptz, text, text, text, text, text, bytea, uuid, text) TO ludy_app;
