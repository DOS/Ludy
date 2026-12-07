-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta Click-to-Message referral ad id on ludy_kernel.conversation (#6825, owner decision 2026-12-06):
-- stores the opaque validated Meta ad_id from inbound messaging referrals so Ludy Ads can report cost
-- per conversation and per won deal by campaign without sending any data back to Meta.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS referral_ad_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_referral_ad_id_ck'
      AND conrelid = 'ludy_kernel.conversation'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_referral_ad_id_ck
      CHECK (referral_ad_id IS NULL OR referral_ad_id ~ '^[A-Za-z0-9_-]{1,64}$');
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS conversation_referral_ad_idx
  ON ludy_kernel.conversation (org_id, referral_ad_id)
  WHERE referral_ad_id IS NOT NULL;

GRANT UPDATE (referral_ad_id) ON ludy_kernel.conversation TO ludy_tenant;
