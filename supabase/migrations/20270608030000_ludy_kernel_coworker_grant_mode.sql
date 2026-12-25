-- SPDX-License-Identifier: AGPL-3.0-only
-- Add external_grant_mode ('company' | 'member') to ludy_kernel.org_coworker_entitlement (#12695).
-- DOS Claw org coworker provisioning mints ModeCompany grants whose /v1/apps/oauth/token exchange forbids the
-- `member` form parameter, whereas legacy/manual member-mode grants require `member`.
-- Default remains 'member' so legacy manual PUT callers and base invariant tests stay backwards compatible;
-- existing auto-provisioned rows (updated_by IS NULL with external ids) are backfilled to 'company'.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.org_coworker_entitlement
  ADD COLUMN IF NOT EXISTS external_grant_mode text NOT NULL DEFAULT 'member'
    CHECK (external_grant_mode IN ('company', 'member'));

GRANT UPDATE (external_grant_mode)
  ON ludy_kernel.org_coworker_entitlement TO ludy_tenant;

UPDATE ludy_kernel.org_coworker_entitlement
SET external_grant_mode = 'company'
WHERE updated_by IS NULL
  AND external_agent_id IS NOT NULL
  AND external_grant_id IS NOT NULL
  AND external_grant_mode = 'member';
