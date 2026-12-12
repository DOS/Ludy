-- SPDX-License-Identifier: AGPL-3.0-only
-- Per-org switch to turn a campaign pack occasion wake off (#8318, follow-up of #8177).
-- Default ON: absence of a row means the occasion is on; inserting a row switches it off; deleting switches it back on.
-- Rows are never updated in place (REVOKE UPDATE FROM ludy_tenant).
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_social.occasion_off (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  occasion text NOT NULL CHECK (occasion IN ('tet', 'women_day', 'vietnam_women_day', 'black_friday')),
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT occasion_off_org_occasion_uq UNIQUE (org_id, occasion)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_social.occasion_off');
REVOKE UPDATE ON ludy_social.occasion_off FROM ludy_tenant;
