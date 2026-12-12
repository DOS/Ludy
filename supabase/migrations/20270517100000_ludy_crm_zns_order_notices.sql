-- SPDX-License-Identifier: AGPL-3.0-only
-- Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829; owner decision 2026-12-12):
-- 1. Allow orgs that use order notices without booking reminders to configure the shared monthly VND cap and
--    Zalo OA channel on ludy_crm.booking_zns_config while booking reminders stay off (template_* nullable when disabled).
-- 2. Tenant table ludy_crm.order_zns_template: per-notice-type (order_confirmed, order_shipped, order_delivered)
--    fixed Zalo-approved template, parameter map, per-message VND cost, and owner switch (default off).
-- 3. Tenant table ludy_crm.party_zns_consent: explicit proven PDPL consent per party bound to org-keyed phone_hash.
-- 4. Extend ludy_crm.booking_zns_send as the single shared monthly VND cap and per-phone ceiling ledger across
--    booking reminders and order notices, with an idempotent partial unique index for automatic order sends.
-- 5. Zero-egress pg-boss queue crm-order-zns-auto to evaluate automatic order notices outside R1 internal commands.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Shared cap row on booking_zns_config: booking template columns required only when booking reminders are enabled.
ALTER TABLE ludy_crm.booking_zns_config ALTER COLUMN template_id DROP NOT NULL;
ALTER TABLE ludy_crm.booking_zns_config ALTER COLUMN template_name DROP NOT NULL;
ALTER TABLE ludy_crm.booking_zns_config ALTER COLUMN template_preview DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_config_enabled_template_check'
      AND c.conrelid = 'ludy_crm.booking_zns_config'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_config
      ADD CONSTRAINT booking_zns_config_enabled_template_check
      CHECK (
        NOT enabled
        OR (template_id IS NOT NULL AND template_name IS NOT NULL AND template_preview IS NOT NULL)
      );
  END IF;
END $$;

-- 2. Owner-approved fixed Zalo ZNS templates for sales order notices (default off).
CREATE TABLE IF NOT EXISTS ludy_crm.order_zns_template (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  notice_type text NOT NULL CHECK (notice_type IN ('order_confirmed', 'order_shipped', 'order_delivered')),
  enabled boolean NOT NULL DEFAULT false,
  template_id text NOT NULL CHECK (pg_catalog.char_length(template_id) BETWEEN 1 AND 64),
  template_name text NOT NULL CHECK (pg_catalog.char_length(template_name) BETWEEN 1 AND 120),
  template_preview text NOT NULL CHECK (pg_catalog.char_length(template_preview) BETWEEN 1 AND 500),
  param_map jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(param_map) = 'object'),
  unit_cost_vnd numeric(18, 2) NOT NULL CHECK (unit_cost_vnd > 0),
  approved_by uuid NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, notice_type)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.order_zns_template');

-- 3. Proven PDPL consent for customer Zalo ZNS notices, bound to org-keyed phone_hash (#8178, #8197).
CREATE TABLE IF NOT EXISTS ludy_crm.party_zns_consent (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  party_id uuid NOT NULL,
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  consent_version text NOT NULL CHECK (pg_catalog.char_length(consent_version) BETWEEN 1 AND 64),
  consent_source text NOT NULL CHECK (consent_source IN ('manual', 'zalo_share_info')),
  consented_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  confirmed_by uuid,
  confirmed_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, party_id),
  FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK (consent_source <> 'manual' OR confirmed_by IS NOT NULL),
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL))
);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.party_zns_consent');

-- 4. Extend ludy_crm.booking_zns_send as the single shared monthly VND cap ledger for booking and order ZNS sends.
ALTER TABLE ludy_crm.booking_zns_send ALTER COLUMN booking_id DROP NOT NULL;
ALTER TABLE ludy_crm.booking_zns_send ADD COLUMN IF NOT EXISTS order_id uuid;
ALTER TABLE ludy_crm.booking_zns_send ADD COLUMN IF NOT EXISTS shipment_id uuid;
ALTER TABLE ludy_crm.booking_zns_send ADD COLUMN IF NOT EXISTS notice_type text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_order_fk'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_order_fk
      FOREIGN KEY (org_id, order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_shipment_fk'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_shipment_fk
      FOREIGN KEY (org_id, shipment_id) REFERENCES ludy_crm.sales_order_shipment (org_id, id) ON DELETE SET NULL (shipment_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_lead_check'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%auto%'
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send DROP CONSTRAINT IF EXISTS booking_zns_send_lead_check;
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_lead_check
      CHECK (lead IN ('24h', '1h', 'one_off', 'auto'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_notice_type_check'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_notice_type_check
      CHECK (notice_type IS NULL OR notice_type IN ('order_confirmed', 'order_shipped', 'order_delivered'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'booking_zns_send_target_check'
      AND c.conrelid = 'ludy_crm.booking_zns_send'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.booking_zns_send
      ADD CONSTRAINT booking_zns_send_target_check
      CHECK (
        (booking_id IS NOT NULL AND order_id IS NULL AND shipment_id IS NULL AND notice_type IS NULL AND lead IN ('24h', '1h', 'one_off'))
        OR
        (booking_id IS NULL AND order_id IS NOT NULL AND notice_type IS NOT NULL AND lead IN ('auto', 'one_off'))
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS booking_zns_send_order_idx
  ON ludy_crm.booking_zns_send (org_id, order_id, created_at DESC)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS booking_zns_send_shipment_idx
  ON ludy_crm.booking_zns_send (org_id, shipment_id)
  WHERE shipment_id IS NOT NULL;

-- Exactly one automatic ZNS notice per (org_id, order_id, notice_type).
CREATE UNIQUE INDEX IF NOT EXISTS booking_zns_send_order_auto_uq
  ON ludy_crm.booking_zns_send (org_id, order_id, notice_type)
  WHERE order_id IS NOT NULL AND lead = 'auto' AND status IN ('queued', 'sent', 'unknown');

-- 5. Zero-egress queue for evaluating automatic order ZNS notices from R1 order/shipment events.
SELECT ludy_jobs.create_queue('crm-order-zns-auto', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
