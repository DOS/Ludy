-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy CRM: optional referrer contact on deals and one-time referral-won stamp (issue #8184).
-- - `referred_by_party_id`: optional contact in the same org (composite FK, SET NULL on party deletion, cannot equal `party_id`).
-- - `referred_by_origin`: 'ui' | 'mcp', stamped by `ludy_kernel.mcp_deal_grant` (not writable by tenant roles).
-- - `referral_won_at`: stamped once when a referred deal first moves into a won stage; never cleared or overwritten so moving back and forth never raises `engage.referral_won` or a Home line twice.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal
  ADD COLUMN IF NOT EXISTS referred_by_party_id uuid,
  ADD COLUMN IF NOT EXISTS referred_by_origin text NOT NULL DEFAULT 'ui',
  ADD COLUMN IF NOT EXISTS referral_won_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'deal_referred_by_party_fk'
      AND conrelid = 'ludy_crm.deal'::regclass
  ) THEN
    ALTER TABLE ludy_crm.deal
      ADD CONSTRAINT deal_referred_by_party_fk
      FOREIGN KEY (org_id, referred_by_party_id)
      REFERENCES ludy_kernel.party (org_id, id)
      ON DELETE SET NULL (referred_by_party_id) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_referred_by_party_fk;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'deal_referred_by_not_self_ck'
      AND conrelid = 'ludy_crm.deal'::regclass
  ) THEN
    ALTER TABLE ludy_crm.deal
      ADD CONSTRAINT deal_referred_by_not_self_ck
      CHECK (referred_by_party_id IS NULL OR referred_by_party_id <> party_id) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_referred_by_not_self_ck;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'deal_referred_by_origin_ck'
      AND conrelid = 'ludy_crm.deal'::regclass
  ) THEN
    ALTER TABLE ludy_crm.deal
      ADD CONSTRAINT deal_referred_by_origin_ck
      CHECK (referred_by_origin IN ('ui', 'mcp')) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_referred_by_origin_ck;
END $$;

-- Backs `deal_referred_by_party_fk` (conformance G3) and speeds up per-contact referral counts.
CREATE INDEX IF NOT EXISTS deal_referred_by_party_idx
  ON ludy_crm.deal (org_id, referred_by_party_id)
  WHERE referred_by_party_id IS NOT NULL;

-- Speeds up `crm.wake.referrals` and `crm.today` thank-you lookbacks.
CREATE INDEX IF NOT EXISTS deal_referral_won_idx
  ON ludy_crm.deal (org_id, referral_won_at DESC, id)
  WHERE referred_by_party_id IS NOT NULL AND referral_won_at IS NOT NULL;

-- Tenant roles may set/update `referred_by_party_id` and stamp `referral_won_at` via commands; `referred_by_origin` stays trigger-only.
GRANT UPDATE (referred_by_party_id, referral_won_at) ON ludy_crm.deal TO ludy_tenant;
