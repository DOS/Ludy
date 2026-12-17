-- SPDX-License-Identifier: AGPL-3.0-only
-- Win probability per pipeline stage (#9551, slice 1): ludy_crm.pipeline_stage.win_probability, a whole percent from 0
-- to 100 that owners and admins set on the open stages (crm.stage.set_probability). The weighted pipeline forecast on
-- the Deals board is each open stage's total times its probability. A won stage counts as 100 and a lost one as 0
-- whatever the column holds, so the code reads those two from the kind.
-- Existing stages: the column is added with 0, then the default stages a fresh org gets take the plan's defaults
-- (Mới 10, Đã liên hệ 25, Báo giá 50, Thương lượng 75, Thắng 100), once, in the same statement block that adds the
-- column, so a re-run never resets a probability a person set. Idempotent; strictly inside ludy_crm.
SET LOCAL lock_timeout = '2s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'ludy_crm.pipeline_stage'::regclass AND a.attname = 'win_probability' AND NOT a.attisdropped
  ) THEN
    ALTER TABLE ludy_crm.pipeline_stage
      ADD COLUMN win_probability smallint NOT NULL DEFAULT 0
      CONSTRAINT pipeline_stage_win_probability_check CHECK (win_probability BETWEEN 0 AND 100);
    UPDATE ludy_crm.pipeline_stage SET win_probability = CASE
        WHEN kind = 'won' THEN 100
        WHEN kind = 'open' AND name = 'Mới' THEN 10
        WHEN kind = 'open' AND name = 'Đã liên hệ' THEN 25
        WHEN kind = 'open' AND name = 'Báo giá' THEN 50
        WHEN kind = 'open' AND name = 'Thương lượng' THEN 75
        ELSE 0
      END
    WHERE kind = 'won' OR (kind = 'open' AND name IN ('Mới', 'Đã liên hệ', 'Báo giá', 'Thương lượng'));
  END IF;
END
$$;
