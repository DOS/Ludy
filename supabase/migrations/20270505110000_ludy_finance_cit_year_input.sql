-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6774, owner and PO decision A): what a person tells Ludy about one legal entity and one tax year so the quarterly CIT estimate (finance.cit.estimate) can pick the rate of the
-- 2026 rules instead of guessing. Idempotent; applied files stay untouched.
--
-- ludy_finance.cit_year_input   one row per (org, legal entity, tax year), all the facts optional:
--                               founded_on        the day the company was set up, valid only in the year it was founded (the CHECK), so the row of the founding year says "a first period" and the row of the
--                                                 next year says "a prior year of fewer than 12 months" (Nghi dinh 320/2025/NĐ-CP Điều 11 khoản 4 điểm a, b; Điều 4 khoản 15.3 điểm b, c);
--                               filed_revenue     the revenue of THIS year as the filed return shows it (what decides the rate of the next year): when set it is used instead of the books' figure;
--                               expected_revenue  the revenue the company expects in THIS year, for a company set up in it (no prior year yet);
--                               related_company   true when the company is a subsidiary or related company of an enterprise that does not qualify for the reduced rates: it pays the standard rate
--                                                 and gets no exemption (Điều 11 khoản 4 điểm c; Điều 4 khoản 15.3 điểm d).
--                               finance.cit.year_input.set (R1, owner and admin, user actors only) creates and edits a row under an advisory lock per entity and year, and audits every change (ids,
--                               year, the figures and flags, never a name). Every member reads, as the estimate is read. Nothing deletes a row but the org's purge.
-- The entity of a row is the org's default unless the writer names one (trigger b_legal_entity with legal_entity_fill; the entity never changes after the insert), and le_scope narrows reads and writes to the entities
-- the caller may see, as on every finance table (#1280). Tenant roles read and insert, and update the editable columns only (a column grant: never org_id, id, the entity, the year or the creation date). The agent
-- write guard that apply_tenant_rls installs refuses a write of an agent context. Rows go with the org: ludy_kernel.org_purge is restated with the table added in the next file,
-- 20270505120000_ludy_kernel_org_purge_cit_year_input.sql (a ludy_kernel change).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.cit_year_input (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  tax_year smallint NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
  founded_on date,
  filed_revenue numeric(20, 4) CHECK (filed_revenue >= 0 AND filed_revenue <= 1000000000000000),
  expected_revenue numeric(20, 4) CHECK (expected_revenue >= 0 AND expected_revenue <= 1000000000000000),
  related_company boolean NOT NULL DEFAULT false,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  -- One row per entity and tax year; it is also the lookup the estimate makes.
  CONSTRAINT cit_year_input_year_uq UNIQUE (org_id, legal_entity_id, tax_year),
  -- The founding date belongs to the year it names.
  CONSTRAINT cit_year_input_founded_ck CHECK (founded_on IS NULL OR pg_catalog.date_part('year', founded_on) = tax_year),
  CONSTRAINT cit_year_input_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT cit_year_input_member_fk FOREIGN KEY (org_id, updated_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (updated_by)
);
-- The foreign keys (G3 fk-index).
CREATE INDEX IF NOT EXISTS cit_year_input_entity_idx ON ludy_finance.cit_year_input (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS cit_year_input_updated_by_idx ON ludy_finance.cit_year_input (org_id, updated_by) WHERE updated_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.cit_year_input');
REVOKE ALL ON TABLE ludy_finance.cit_year_input FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.cit_year_input TO ludy_tenant;
GRANT UPDATE (founded_on, filed_revenue, expected_revenue, related_company, updated_by, updated_at) ON TABLE ludy_finance.cit_year_input TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.cit_year_input;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.cit_year_input
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.cit_year_input ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.cit_year_input;
CREATE POLICY le_scope ON ludy_finance.cit_year_input AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
