-- SPDX-License-Identifier: AGPL-3.0-only
-- Separate commercial billing coworker entitlement from org admin enable/disable toggle (Slice 1D, Refs #12738,
-- docs/plan/ludy-cloud-billing-entitlements.md Section 4.5). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.org_coworker_entitlement
  ADD COLUMN IF NOT EXISTS billing_entitled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS billing_disabled boolean NOT NULL DEFAULT false;

-- Column-level UPDATE grants (ludy_kernel.org_coworker_entitlement revoked table-wide UPDATE from ludy_tenant in 20270408150000).
GRANT UPDATE (billing_entitled, billing_disabled)
  ON ludy_kernel.org_coworker_entitlement TO ludy_tenant;

-- Worker-only helper listing active orgs for the billing coworker reconciliation sweep (#12738 Slice 1D).
-- Cursor-paginated by org_id so large deployments reconcile every active org without unbounded scans.
CREATE OR REPLACE FUNCTION ludy_kernel.billing_coworker_reconcile_orgs(
  p_after_org uuid DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'BILLING_COWORKER_RECONCILE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT t.org_id
    FROM ludy_kernel.tenant t
    WHERE t.status = 'active'
      AND (p_after_org IS NULL OR t.org_id > p_after_org)
    ORDER BY t.org_id
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.billing_coworker_reconcile_orgs(uuid, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.billing_coworker_reconcile_orgs(uuid, integer) TO ludy_worker;
