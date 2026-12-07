-- SPDX-License-Identifier: AGPL-3.0-only
-- Zalo ZNS booking reminders within a monthly cap (#6829, owner decision 2026-12-06):
-- 1. Explicit PDPL consent columns on ludy_crm.booking (zns_consent_at, zns_consent_version, zns_consent_source).
-- 2. Public booking page definer ludy_crm.booking_request_zns delegating to ludy_crm.booking_request_deal.
-- 3. Tenant table ludy_crm.booking_zns_config (Zalo-approved template approved once by owner + monthly VND cap in NUMERIC).
-- 4. Tenant table ludy_crm.booking_zns_send (monthly cap ledger + send state; never stores customer phone numbers).
-- 5. pg-boss queue crm-booking-zns-remind for outbound ZNS delivery.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS zns_consent_at timestamptz;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS zns_consent_version text;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS zns_consent_source text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_consent_source_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_zns_consent_source_check
      CHECK (zns_consent_source IS NULL OR zns_consent_source IN ('page', 'manual'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_consent_tuple_check'
      AND c.conrelid = 'ludy_crm.booking'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking
      ADD CONSTRAINT booking_zns_consent_tuple_check
      CHECK (
        (zns_consent_at IS NULL AND zns_consent_version IS NULL AND zns_consent_source IS NULL)
        OR (zns_consent_at IS NOT NULL AND zns_consent_version IS NOT NULL AND pg_catalog.char_length(zns_consent_version) BETWEEN 1 AND 64 AND zns_consent_source IS NOT NULL)
      );
  END IF;
END $$;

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
  v_ver := pg_catalog.nullif(pg_catalog.btrim(p_zns_consent_version), '');
  IF v_id IS NOT NULL AND v_ver IS NOT NULL AND pg_catalog.char_length(v_ver) <= 64
     AND p_phone IS NOT NULL AND pg_catalog.btrim(p_phone) <> '' THEN
    UPDATE ludy_crm.booking bk
    SET zns_consent_at = pg_catalog.now(),
        zns_consent_version = v_ver,
        zns_consent_source = 'page'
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

CREATE TABLE IF NOT EXISTS ludy_crm.booking_zns_config (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  enabled boolean NOT NULL DEFAULT false,
  channel_connection_id uuid NOT NULL,
  template_id text NOT NULL CHECK (pg_catalog.char_length(template_id) BETWEEN 1 AND 64),
  template_name text NOT NULL CHECK (pg_catalog.char_length(template_name) BETWEEN 1 AND 120),
  template_preview text NOT NULL CHECK (pg_catalog.char_length(template_preview) BETWEEN 1 AND 500),
  unit_cost_vnd numeric(18, 2) NOT NULL CHECK (unit_cost_vnd > 0),
  monthly_cap_vnd numeric(18, 2) NOT NULL CHECK (monthly_cap_vnd >= unit_cost_vnd),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id),
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS booking_zns_config_channel_idx
  ON ludy_crm.booking_zns_config (org_id, channel_connection_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.booking_zns_config');

CREATE TABLE IF NOT EXISTS ludy_crm.booking_zns_send (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  booking_id uuid NOT NULL,
  channel_connection_id uuid NOT NULL,
  template_id text NOT NULL CHECK (pg_catalog.char_length(template_id) BETWEEN 1 AND 64),
  month_key text NOT NULL CHECK (month_key ~ '^\d{4}-\d{2}$'),
  lead text NOT NULL CHECK (lead IN ('24h', '1h', 'one_off')),
  cost_vnd numeric(18, 2) NOT NULL CHECK (cost_vnd > 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'unknown')),
  provider_msg_id text,
  error_code text,
  proposal_id uuid,
  requested_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  settled_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, booking_id) REFERENCES ludy_crm.booking (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS booking_zns_send_month_idx
  ON ludy_crm.booking_zns_send (org_id, month_key, status);

CREATE INDEX IF NOT EXISTS booking_zns_send_booking_lead_idx
  ON ludy_crm.booking_zns_send (org_id, booking_id, lead);

CREATE INDEX IF NOT EXISTS booking_zns_send_channel_idx
  ON ludy_crm.booking_zns_send (org_id, channel_connection_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.booking_zns_send');

SELECT ludy_jobs.create_queue('crm-booking-zns-remind', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
