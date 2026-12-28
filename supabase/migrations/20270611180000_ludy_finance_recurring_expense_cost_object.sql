-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 30-1 (Refs #13356, #12850):
-- 1. Add nullable cost_object_kind and cost_object_code columns (with CHECK constraints matching
--    Wave 29-2 cost object conventions) to ludy_finance.recurring_expense_template so recurring
--    fixed-expense templates can propagate optional project/contract/department tags into generated
--    draft cash/bank voucher proposals. Zero org_purge changes (existing table).
-- 2. Extend ludy_finance.check_account_ref() for vendor_account_rule so active non-TT133 regimes
--    (e.g. TT99) are accepted alongside international regimes while future-dated TT99 switches
--    stay on TT133 + org_account sub-accounts.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Optional cost object columns on ludy_finance.recurring_expense_template
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.recurring_expense_template
  ADD COLUMN IF NOT EXISTS cost_object_kind text,
  ADD COLUMN IF NOT EXISTS cost_object_code text;

DO $$
DECLARE
  v_reg regclass := 'ludy_finance.recurring_expense_template'::pg_catalog.regclass;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_reg AND c.conname = 'recurring_expense_template_cost_object_kind_check'
  ) THEN
    ALTER TABLE ludy_finance.recurring_expense_template
      ADD CONSTRAINT recurring_expense_template_cost_object_kind_check
      CHECK (cost_object_kind IS NULL OR cost_object_kind IN ('project', 'contract', 'department'))
      NOT VALID;
    ALTER TABLE ludy_finance.recurring_expense_template
      VALIDATE CONSTRAINT recurring_expense_template_cost_object_kind_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_reg AND c.conname = 'recurring_expense_template_cost_object_code_check'
  ) THEN
    ALTER TABLE ludy_finance.recurring_expense_template
      ADD CONSTRAINT recurring_expense_template_cost_object_code_check
      CHECK (
        cost_object_code IS NULL OR (
          pg_catalog.char_length(cost_object_code) BETWEEN 1 AND 64
          AND cost_object_code = pg_catalog.upper(pg_catalog.btrim(cost_object_code))
          AND cost_object_code !~ '[[:cntrl:]]'
          AND cost_object_code NOT IN ('UNASSIGNED', 'OTHER_ASSIGNED')
        )
      )
      NOT VALID;
    ALTER TABLE ludy_finance.recurring_expense_template
      VALIDATE CONSTRAINT recurring_expense_template_cost_object_code_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = v_reg AND c.conname = 'recurring_expense_template_cost_object_pair_check'
  ) THEN
    ALTER TABLE ludy_finance.recurring_expense_template
      ADD CONSTRAINT recurring_expense_template_cost_object_pair_check
      CHECK ((cost_object_kind IS NULL) = (cost_object_code IS NULL))
      NOT VALID;
    ALTER TABLE ludy_finance.recurring_expense_template
      VALIDATE CONSTRAINT recurring_expense_template_cost_object_pair_check;
  END IF;
END $$;

GRANT UPDATE (cost_object_kind, cost_object_code)
  ON TABLE ludy_finance.recurring_expense_template TO ludy_tenant;

ANALYZE ludy_finance.recurring_expense_template;

-- ---------------------------------------------------------------------------
-- 2. Regime-aware vendor_account_rule branch in ludy_finance.check_account_ref()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_account_ref() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_code text;
  v_active boolean;
  v_entity uuid;
  v_date date;
  v_regime text;
  v_version text;
BEGIN
  -- Separate statements: an expression naming a column the table does not have fails even in a branch not taken.
  IF TG_TABLE_NAME = 'journal_line' THEN
    v_code := NEW.account_code;
    SELECT e.legal_entity_id,
           e.entry_date + (CASE WHEN e.source_type = 'finance.opening_balance'
                                  OR EXISTS (SELECT 1 FROM ludy_finance.journal_entry o
                                             WHERE o.org_id = e.org_id AND o.id = e.reverses_entry_id AND o.source_type = 'finance.opening_balance' AND o.entry_date = e.entry_date)
                                THEN 1 ELSE 0 END)
      INTO v_entity, v_date
      FROM ludy_finance.journal_entry e
     WHERE e.org_id = NEW.org_id AND e.id = NEW.entry_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSIF TG_TABLE_NAME = 'purchase_line' THEN
    v_code := COALESCE(NEW.debit_account, NEW.credit_account);
    SELECT d.legal_entity_id, d.invoice_date INTO v_entity, v_date
      FROM ludy_finance.purchase_document d
     WHERE d.org_id = NEW.org_id AND d.id = NEW.document_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSIF TG_TABLE_NAME = 'bank_account_rule' THEN
    v_code := NEW.account_code;
    SELECT v.legal_entity_id, v.voucher_date INTO v_entity, v_date
      FROM ludy_finance.cash_voucher v
     WHERE v.org_id = NEW.org_id AND v.id = NEW.source_voucher_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
    -- Bank-line account rules always target standard chart accounts (custom sub-accounts are refused even on TT133).
    IF EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = v_code) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the chart of accounts of org %',
      TG_TABLE_NAME, v_code, NEW.org_id USING ERRCODE = '23503';
  ELSIF TG_TABLE_NAME = 'categorization_rule' THEN
    v_code := NEW.debit_account;
    v_entity := NEW.legal_entity_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, NULL) eb;
    -- Apply chart_account check only for international regimes; Vietnam keeps TT133 + org_account sub-accounts
    -- so scheduling a future TT99 switch never breaks purchase approvals on custom sub-accounts.
    IF ludy_finance.is_international_regime(v_regime) THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSE
    -- vendor_account_rule is org-scoped (shared across entities in a mixed-regime org): accept any chart
    -- account belonging to an international regime entity or an active non-TT133 entity (e.g. TT99),
    -- otherwise fall through to the TT133 + org_account path. Future-dated TT99 switches stay on TT133.
    -- Use Vietnam time (matching databaseToday() in finance commands) so ICT midnight switches never diverge.
    v_code := NEW.debit_account;
    IF EXISTS (
      SELECT 1
        FROM (
          SELECT DISTINCT ON (b.legal_entity_id) b.regime, b.chart_version
            FROM ludy_finance.legal_entity_books b
           WHERE b.org_id = NEW.org_id
             AND (
               ludy_finance.is_international_regime(b.regime)
               OR b.effective_from <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
             )
           ORDER BY
             b.legal_entity_id,
             (CASE WHEN b.effective_from <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN 0 ELSE 1 END),
             b.effective_from DESC
        ) cur
        JOIN ludy_finance.chart_account a
          ON a.regime = cur.regime AND a.version = cur.chart_version AND a.code = v_code
       WHERE (cur.regime, cur.chart_version) <> ('tt133', '2026.1')
    ) THEN
      RETURN NULL;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = v_code) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'vendor_account_rule' THEN
    SELECT o.active INTO v_active FROM ludy_finance.org_account o WHERE o.org_id = NEW.org_id AND o.code = v_code FOR SHARE;
  ELSE
    SELECT o.active INTO v_active FROM ludy_finance.org_account o WHERE o.org_id = NEW.org_id AND o.code = v_code;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the chart of accounts of org %',
      TG_TABLE_NAME, v_code, NEW.org_id USING ERRCODE = '23503';
  END IF;
  IF TG_TABLE_NAME = 'vendor_account_rule' AND NOT v_active THEN
    RAISE EXCEPTION 'sub-account % is inactive and cannot be a vendor default', v_code USING ERRCODE = '23503';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_account_ref()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
