-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy_finance_payment_collection
SET search_path = pg_catalog, pg_temp;

CREATE TABLE ludy_finance.payment_collection_intent (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  amount numeric NOT NULL,
  currency text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'cancelled')),
  reference_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE ludy_finance.virtual_account_assignment (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  account_id text NOT NULL,
  bank_name text NOT NULL,
  reference_id text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance', 'payment_collection_intent');
SELECT ludy_kernel.apply_tenant_rls('ludy_finance', 'virtual_account_assignment');
