-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 25-6 (issue #12905): Vendor-neutral external accountant period review and query hub.
--
-- 1. ludy_finance.period_review_query: structured voucher/bank-line review queries pinned to
--    (org_id, legal_entity_id, period_ym) with status open | answered | resolved and bounded replies.
-- 2. ludy_finance.period_review_signoff: per-entity period review sign-off status
--    (in_review | needs_changes | ready_for_filing), reviewer user_id, role, timestamp, and notes.
--
-- Both tables are kept with the books by ludy_kernel.org_purge (Accounting Law 88/2015, Art. 41;
-- registered in apps/kernel/test/org-purge-coverage.ts KEPT), so org_purge does not change.
-- Both enforce org_id RLS via apply_tenant_rls, legal_entity_id auto-fill via b_legal_entity,
-- restrictive le_scope isolation, and column-level UPDATE grants (no DELETE).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.period_review_query
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.period_review_query (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_ym text NOT NULL CHECK (period_ym ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  voucher_id uuid,
  bank_line_id uuid,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'resolved')),
  subject text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(subject)) BETWEEN 1 AND 240),
  question text CHECK (question IS NULL OR pg_catalog.char_length(pg_catalog.btrim(question)) BETWEEN 1 AND 4000),
  replies jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(replies) = 'array'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  resolved_by uuid,
  resolved_at timestamptz,
  PRIMARY KEY (org_id, id),
  CONSTRAINT period_review_query_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT period_review_query_bank_line_fk FOREIGN KEY (org_id, bank_line_id) REFERENCES ludy_finance.bank_line (org_id, id)
);

CREATE INDEX IF NOT EXISTS period_review_query_entity_period_idx
  ON ludy_finance.period_review_query (org_id, legal_entity_id, period_ym, status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS period_review_query_bank_line_idx
  ON ludy_finance.period_review_query (org_id, bank_line_id);
CREATE INDEX IF NOT EXISTS period_review_query_voucher_idx
  ON ludy_finance.period_review_query (org_id, legal_entity_id, voucher_id)
  WHERE voucher_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.period_review_query', true);

REVOKE ALL ON TABLE ludy_finance.period_review_query FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.period_review_query TO ludy_tenant;
GRANT UPDATE (status, replies, updated_at, resolved_by, resolved_at) ON TABLE ludy_finance.period_review_query TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.period_review_query;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.period_review_query
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.period_review_query ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.period_review_query;
CREATE POLICY le_scope ON ludy_finance.period_review_query
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  )
  WITH CHECK (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  );

-- Guard that a linked bank_line belongs to the same legal entity as the query.
CREATE OR REPLACE FUNCTION ludy_finance.period_review_query_bank_line_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_line_entity uuid;
BEGIN
  IF NEW.bank_line_id IS NOT NULL THEN
    SELECT b.legal_entity_id INTO v_line_entity
    FROM ludy_finance.bank_line b
    WHERE b.org_id = NEW.org_id AND b.id = NEW.bank_line_id;
    IF NOT FOUND OR v_line_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'PERIOD_REVIEW_BANK_LINE_ENTITY_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.period_review_query_bank_line_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS period_review_query_bank_line_guard ON ludy_finance.period_review_query;
CREATE TRIGGER period_review_query_bank_line_guard
  BEFORE INSERT ON ludy_finance.period_review_query
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.period_review_query_bank_line_guard();

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.period_review_signoff
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.period_review_signoff (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_ym text NOT NULL CHECK (period_ym ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  status text NOT NULL DEFAULT 'in_review' CHECK (status IN ('in_review', 'needs_changes', 'ready_for_filing')),
  reviewer_user_id uuid NOT NULL,
  reviewer_role text,
  notes text CHECK (notes IS NULL OR pg_catalog.char_length(pg_catalog.btrim(notes)) <= 2000),
  signed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT period_review_signoff_period_uq UNIQUE (org_id, legal_entity_id, period_ym),
  CONSTRAINT period_review_signoff_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);

CREATE INDEX IF NOT EXISTS period_review_signoff_entity_idx
  ON ludy_finance.period_review_signoff (org_id, legal_entity_id, period_ym);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.period_review_signoff', true);

REVOKE ALL ON TABLE ludy_finance.period_review_signoff FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.period_review_signoff TO ludy_tenant;
GRANT UPDATE (status, reviewer_user_id, reviewer_role, notes, signed_at, updated_at) ON TABLE ludy_finance.period_review_signoff TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.period_review_signoff;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.period_review_signoff
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.period_review_signoff ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.period_review_signoff;
CREATE POLICY le_scope ON ludy_finance.period_review_signoff
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  )
  WITH CHECK (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  );
