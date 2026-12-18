-- SPDX-License-Identifier: AGPL-3.0-only
-- Win probability per pipeline stage (#9551, slice 1): ludy_crm.pipeline_stage.win_probability, a whole percent from 0
-- to 100 that owners and admins set on an open stage (crm.stage.set_probability). The weighted pipeline forecast on the
-- Deals board is each open stage's total times its probability.
-- NULL means "not set": the code then counts the plan's default for the stage (Mới 10, Đã liên hệ 25, Báo giá 50,
-- Thương lượng 75, any other open stage 0), and a won stage always 100, a lost one always 0. A stage is always born
-- unset: the trigger below clears the column on every INSERT, so no insert path (the default pipeline an agent context
-- may create under ludy_kernel.mcp_write_row_ok, which matches only name, kind and position, or an older app build
-- running while this migration is already applied) can store a probability; only the owner/admin UPDATE sets one.
-- Idempotent; strictly inside ludy_crm.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.pipeline_stage ADD COLUMN IF NOT EXISTS win_probability smallint;
ALTER TABLE ludy_crm.pipeline_stage DROP CONSTRAINT IF EXISTS pipeline_stage_win_probability_check;
ALTER TABLE ludy_crm.pipeline_stage
  ADD CONSTRAINT pipeline_stage_win_probability_check CHECK (win_probability IS NULL OR win_probability BETWEEN 0 AND 100);

CREATE OR REPLACE FUNCTION ludy_crm.pipeline_stage_born_unset() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.win_probability := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ludy_crm.pipeline_stage_born_unset() FROM PUBLIC;

DROP TRIGGER IF EXISTS pipeline_stage_born_unset ON ludy_crm.pipeline_stage;
CREATE TRIGGER pipeline_stage_born_unset BEFORE INSERT ON ludy_crm.pipeline_stage
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.pipeline_stage_born_unset();
