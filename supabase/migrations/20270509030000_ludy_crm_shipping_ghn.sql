-- SPDX-License-Identifier: AGPL-3.0-only
-- GHN shipping carrier configuration and sales order shipments (#6823, owner decision 2026-12-06):
-- 1. Tenant table ludy_crm.shipping_carrier_config (one row per org per carrier, pointing to the sealed carrier credential in ludy_kernel.channel_connection).
-- 2. Tenant table ludy_crm.sales_order_shipment (fee quotes and shipments linked to a confirmed sales order; COD accounting posting stays out of scope, #61).
-- 3. pg-boss queues crm-order-shipment-quote and crm-order-shipment-create for outbound GHN API calls.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_crm.shipping_carrier_config (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  carrier text NOT NULL CHECK (carrier IN ('ghn')),
  channel_connection_id uuid NOT NULL,
  shop_id text NOT NULL CHECK (pg_catalog.char_length(shop_id) BETWEEN 1 AND 64),
  enabled boolean NOT NULL DEFAULT true,
  from_name text CHECK (from_name IS NULL OR pg_catalog.char_length(from_name) BETWEEN 1 AND 120),
  from_phone text CHECK (from_phone IS NULL OR pg_catalog.char_length(from_phone) BETWEEN 1 AND 32),
  from_address text CHECK (from_address IS NULL OR pg_catalog.char_length(from_address) BETWEEN 1 AND 300),
  from_district_id integer CHECK (from_district_id IS NULL OR from_district_id > 0),
  from_ward_code text CHECK (from_ward_code IS NULL OR pg_catalog.char_length(from_ward_code) BETWEEN 1 AND 32),
  default_service_type_id integer NOT NULL DEFAULT 2 CHECK (default_service_type_id > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, carrier),
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS shipping_carrier_config_channel_idx
  ON ludy_crm.shipping_carrier_config (org_id, channel_connection_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.shipping_carrier_config');

CREATE TABLE IF NOT EXISTS ludy_crm.sales_order_shipment (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL,
  channel_connection_id uuid NOT NULL,
  carrier text NOT NULL CHECK (carrier IN ('ghn')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('quoting', 'quoted', 'queued', 'created', 'failed', 'unknown', 'cancelled')),
  quoted_fee_vnd numeric(18, 2) NOT NULL CHECK (quoted_fee_vnd >= 0),
  actual_fee_vnd numeric(18, 2) CHECK (actual_fee_vnd IS NULL OR actual_fee_vnd >= 0),
  cod_amount_vnd numeric(18, 2) NOT NULL DEFAULT 0 CHECK (cod_amount_vnd >= 0),
  weight_grams integer NOT NULL CHECK (weight_grams BETWEEN 1 AND 50000),
  service_type_id integer NOT NULL DEFAULT 2 CHECK (service_type_id > 0),
  recipient_name text NOT NULL CHECK (pg_catalog.char_length(recipient_name) BETWEEN 1 AND 120),
  recipient_phone text NOT NULL CHECK (pg_catalog.char_length(recipient_phone) BETWEEN 1 AND 32),
  recipient_address text NOT NULL CHECK (pg_catalog.char_length(recipient_address) BETWEEN 1 AND 300),
  to_district_id integer NOT NULL CHECK (to_district_id > 0),
  to_ward_code text NOT NULL CHECK (pg_catalog.char_length(to_ward_code) BETWEEN 1 AND 32),
  tracking_code text CHECK (tracking_code IS NULL OR pg_catalog.char_length(tracking_code) BETWEEN 1 AND 120),
  carrier_order_id text CHECK (carrier_order_id IS NULL OR pg_catalog.char_length(carrier_order_id) BETWEEN 1 AND 120),
  expected_delivery_at timestamptz,
  error_code text CHECK (error_code IS NULL OR pg_catalog.char_length(error_code) BETWEEN 1 AND 64),
  proposal_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  settled_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, channel_connection_id) REFERENCES ludy_kernel.channel_connection (org_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS sales_order_shipment_order_idx
  ON ludy_crm.sales_order_shipment (org_id, order_id);

CREATE INDEX IF NOT EXISTS sales_order_shipment_status_idx
  ON ludy_crm.sales_order_shipment (org_id, status);

CREATE INDEX IF NOT EXISTS sales_order_shipment_channel_idx
  ON ludy_crm.sales_order_shipment (org_id, channel_connection_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.sales_order_shipment');

SELECT ludy_jobs.create_queue('crm-order-shipment-quote', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('crm-order-shipment-create', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
