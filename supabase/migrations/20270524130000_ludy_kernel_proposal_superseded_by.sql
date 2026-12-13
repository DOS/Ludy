-- SPDX-License-Identifier: AGPL-3.0-only
-- Record which newer proposal superseded an older pending proposal when it expired (#8317, follow-up of #8200 / #8314).
-- Idempotent; applied files stay untouched.
--
-- ludy_kernel.proposal.superseded_by
--     the newer proposal in the same org that replaced this one (kernel.mcp.proposal_notify / supersedeOlderReplies).
--     NULL for proposals that expired by org timeout or are not expired. Enforced to be non-self and set only when
--     status = 'expired'. Composite FK (org_id, superseded_by) -> (org_id, id) keeps tenancy intact and is backed by
--     a partial btree index matching conformance rules.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.proposal
  ADD COLUMN IF NOT EXISTS superseded_by uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'proposal_superseded_by_expired_ck'
      AND conrelid = 'ludy_kernel.proposal'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.proposal
      ADD CONSTRAINT proposal_superseded_by_expired_ck
      CHECK (superseded_by IS NULL OR (status = 'expired' AND superseded_by <> id));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'proposal_superseded_by_fk'
      AND conrelid = 'ludy_kernel.proposal'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.proposal
      ADD CONSTRAINT proposal_superseded_by_fk
      FOREIGN KEY (org_id, superseded_by) REFERENCES ludy_kernel.proposal (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS proposal_superseded_by_idx
  ON ludy_kernel.proposal (org_id, superseded_by)
  WHERE superseded_by IS NOT NULL;
