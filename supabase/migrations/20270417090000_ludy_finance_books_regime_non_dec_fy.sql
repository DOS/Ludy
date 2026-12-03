-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #5309, follow-up of #1403 and #1404): lift BOOKS_FISCAL_YEAR_UNSUPPORTED so entities whose
-- fiscal year does not end in December can switch to Circular 99 books from the first day of a fiscal year starting
-- on or after 2026-01-01, while household legal entities keep month 12, tax_profile.fiscal_year_end_month stays
-- locked (FISCAL_YEAR_END_LOCKED) across INSERT/UPDATE/DELETE once Circular 99 books are chosen, and
-- legal_entity.kind cannot switch between household and company/branch if existing books rows would lose alignment.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.tax_profile_fiscal_year_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.org_id ELSE NEW.org_id END;
  v_has_tt99 boolean;
  v_before_month smallint;
  v_after_month smallint;
  v_mismatched boolean;
  v_new_aligned boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Whole-tenant teardown: ludy_kernel.org_purge(integer) or ON DELETE CASCADE from ludy_kernel.tenant.
    -- SECURITY INVOKER BEFORE DELETE trigger a_tax_profile_purge_gate runs first and refuses any DELETE
    -- carrying ludy.org_purge unless CURRENT_USER = v_purger, PG_CONTEXT immediate caller is
    -- ludy_kernel.org_purge(integer), SESSION_USER is ludy_worker, system context, matching org_id, and
    -- the tenant is offboarding; tax_profile_fiscal_year_guard then permits DELETE for that purge or when
    -- tenant row is gone (ON DELETE CASCADE), and blocks all other deletes when non-default books exist.
    IF pg_catalog.current_setting('ludy.org_purge', true) = OLD.org_id::text
       OR NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.fiscal_year_end_month IS NOT DISTINCT FROM OLD.fiscal_year_end_month
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.id IS NOT DISTINCT FROM OLD.id THEN
    RETURN NEW;
  END IF;
  -- Same key as kernel.tax_profile.save and set_books_regime(): whoever comes second sees what the first committed.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || v_org::text));
  SELECT EXISTS (
    SELECT 1 FROM ludy_finance.legal_entity_books b
    WHERE b.org_id = v_org AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
  ) INTO v_has_tt99;
  IF NOT v_has_tt99 THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  SELECT t.fiscal_year_end_month INTO v_before_month
  FROM ludy_kernel.tax_profile t
  WHERE t.org_id = v_org
  ORDER BY t.created_at, t.id
  LIMIT 1;
  v_before_month := coalesce(v_before_month, 12);
  IF TG_OP = 'DELETE' THEN
    SELECT t.fiscal_year_end_month INTO v_after_month
    FROM ludy_kernel.tax_profile t
    WHERE t.org_id = OLD.org_id AND t.id <> OLD.id
    ORDER BY t.created_at, t.id
    LIMIT 1;
    v_after_month := coalesce(v_after_month, 12);
    IF v_after_month IS DISTINCT FROM v_before_month
       OR EXISTS (
         SELECT 1 FROM ludy_finance.legal_entity_books b
         JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
         WHERE b.org_id = OLD.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
           AND le.kind <> 'household'
           AND pg_catalog.date_part('month', b.effective_from) <> (v_after_month % 12) + 1
       ) THEN
      RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format('the org keeps Circular 99 books: the month its fiscal year ends stays %s', v_before_month::text);
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.fiscal_year_end_month = v_before_month THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('the org keeps Circular 99 books: the month its fiscal year ends stays %s', v_before_month::text);
  END IF;
  -- UPDATE: compute the effective fiscal-year end month after replacing OLD with NEW (handling both month edits and row-order changes).
  SELECT row_after.fiscal_year_end_month INTO v_after_month
  FROM (
    SELECT t.fiscal_year_end_month, t.created_at, t.id
    FROM ludy_kernel.tax_profile t
    WHERE t.org_id = NEW.org_id AND t.id <> OLD.id
    UNION ALL
    SELECT NEW.fiscal_year_end_month, NEW.created_at, NEW.id
  ) row_after
  ORDER BY row_after.created_at, row_after.id
  LIMIT 1;
  v_after_month := coalesce(v_after_month, 12);
  IF v_after_month IS NOT DISTINCT FROM v_before_month THEN
    RETURN NEW;
  END IF;
  -- Allow changing the effective month only when repairing a mismatched non-household row so every
  -- non-household non-default books row aligns with the new effective fiscal-year start month.
  SELECT
    EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
      WHERE b.org_id = NEW.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
        AND le.kind <> 'household'
        AND pg_catalog.date_part('month', b.effective_from) <> (v_before_month % 12) + 1
    ),
    NOT EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
      WHERE b.org_id = NEW.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
        AND le.kind <> 'household'
        AND pg_catalog.date_part('month', b.effective_from) <> (v_after_month % 12) + 1
    )
  INTO v_mismatched, v_new_aligned;
  IF v_mismatched AND v_new_aligned THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
    DETAIL = pg_catalog.format('the org keeps Circular 99 books: the month its fiscal year ends stays %s', v_before_month::text);
END $$;
REVOKE ALL ON FUNCTION ludy_finance.tax_profile_fiscal_year_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module #5309 updates the tax_profile fiscal-year guard trigger to also cover created_at, id, and DELETE atomically with the updated trigger function
DROP TRIGGER IF EXISTS tax_profile_fiscal_year_guard ON ludy_kernel.tax_profile;
-- migration-lint: cross-module #5309 updates the tax_profile fiscal-year guard trigger to also cover created_at, id, and DELETE atomically with the updated trigger function
CREATE TRIGGER tax_profile_fiscal_year_guard BEFORE INSERT OR UPDATE OF fiscal_year_end_month, created_at, id OR DELETE ON ludy_kernel.tax_profile
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_profile_fiscal_year_guard();
-- migration-lint: cross-module #5309 updates the tax_profile fiscal-year guard trigger to also cover created_at, id, and DELETE atomically with the updated trigger function
ALTER TABLE ludy_kernel.tax_profile ENABLE ALWAYS TRIGGER tax_profile_fiscal_year_guard;

CREATE OR REPLACE FUNCTION ludy_finance.legal_entity_books_kind_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_end_month smallint;
  v_old_month smallint;
  v_new_month smallint;
BEGIN
  IF NEW.kind IS NOT DISTINCT FROM OLD.kind THEN
    RETURN NEW;
  END IF;
  IF (OLD.kind = 'household') = (NEW.kind = 'household') THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || NEW.org_id::text));
  SELECT t.fiscal_year_end_month INTO v_end_month
  FROM ludy_kernel.tax_profile t
  WHERE t.org_id = NEW.org_id
  ORDER BY t.created_at, t.id
  LIMIT 1;
  v_end_month := coalesce(v_end_month, 12);
  v_old_month := CASE WHEN OLD.kind = 'household' THEN 12 ELSE v_end_month END;
  v_new_month := CASE WHEN NEW.kind = 'household' THEN 12 ELSE v_end_month END;
  IF v_new_month = v_old_month THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ludy_finance.legal_entity_books b
    WHERE b.org_id = NEW.org_id AND b.legal_entity_id = NEW.id
      AND pg_catalog.date_part('month', b.effective_from) <> (v_new_month % 12) + 1
  ) THEN
    RAISE EXCEPTION 'LEGAL_ENTITY_KIND_BOOKS_LOCKED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.json_build_object('legalEntityId', NEW.id, 'oldKind', OLD.kind, 'newKind', NEW.kind, 'fiscalYearEndMonth', v_end_month)::text;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.legal_entity_books_kind_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module #5309 prevents changing legal_entity.kind when an entity has books rows whose fiscal-year start month would become misaligned
DROP TRIGGER IF EXISTS legal_entity_books_kind_guard ON ludy_kernel.legal_entity;
-- migration-lint: cross-module #5309 prevents changing legal_entity.kind when an entity has books rows whose fiscal-year start month would become misaligned
CREATE TRIGGER legal_entity_books_kind_guard BEFORE UPDATE OF kind ON ludy_kernel.legal_entity
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_books_kind_guard();
-- migration-lint: cross-module #5309 prevents changing legal_entity.kind when an entity has books rows whose fiscal-year start month would become misaligned
ALTER TABLE ludy_kernel.legal_entity ENABLE ALWAYS TRIGGER legal_entity_books_kind_guard;

CREATE OR REPLACE FUNCTION ludy_finance.legal_entity_books_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_row ludy_finance.legal_entity_books := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_entity_kind text;
  v_end_month smallint;
  v_regime text := 'tt133';
  v_version text := '2026.1';
  v_from date;
  v_to date;
  v_first date;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.effective_from = OLD.effective_from AND NEW.regime = OLD.regime AND NEW.chart_version = OLD.chart_version THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    -- Serialize with kernel.tax_profile.save and legal_entity.kind changes before reading kind and fiscal year end month.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || NEW.org_id::text));
    SELECT le.kind INTO v_entity_kind
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = NEW.org_id AND le.id = NEW.legal_entity_id
    FOR SHARE;
    IF v_entity_kind = 'household' THEN
      v_end_month := 12;
    ELSE
      SELECT t.fiscal_year_end_month INTO v_end_month
      FROM ludy_kernel.tax_profile t
      WHERE t.org_id = NEW.org_id
      ORDER BY t.created_at, t.id
      LIMIT 1
      FOR SHARE;
      v_end_month := coalesce(v_end_month, 12);
    END IF;
    IF pg_catalog.date_part('month', NEW.effective_from) <> (v_end_month % 12) + 1
       OR pg_catalog.date_part('day', NEW.effective_from) <> 1 THEN
      RAISE EXCEPTION 'BOOKS_NOT_FISCAL_YEAR_START' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('effectiveFrom', NEW.effective_from, 'fiscalYearEndMonth', v_end_month)::text;
    END IF;
  END IF;
  -- Hold back postings and other books writes of the entity until this commits: the row every entry reads before it is
  -- written.
  INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id) VALUES (v_row.org_id, v_row.legal_entity_id)
    ON CONFLICT (org_id, legal_entity_id) DO NOTHING;
  PERFORM 1 FROM ludy_finance.period_lock p WHERE p.org_id = v_row.org_id AND p.legal_entity_id = v_row.legal_entity_id FOR UPDATE;
  IF TG_OP = 'UPDATE' THEN
    v_from := least(OLD.effective_from, NEW.effective_from);
    SELECT min(b.effective_from) INTO v_to FROM ludy_finance.legal_entity_books b
    WHERE b.org_id = v_row.org_id AND b.legal_entity_id = v_row.legal_entity_id AND b.id <> OLD.id
      AND b.effective_from > greatest(OLD.effective_from, NEW.effective_from);
  ELSE
    v_from := v_row.effective_from;
    SELECT b.regime, b.chart_version INTO v_regime, v_version FROM ludy_finance.legal_entity_books b
    WHERE b.org_id = v_row.org_id AND b.legal_entity_id = v_row.legal_entity_id AND b.effective_from < v_row.effective_from
    ORDER BY b.effective_from DESC LIMIT 1;
    IF NOT FOUND THEN
      v_regime := 'tt133';
      v_version := '2026.1';
    END IF;
    IF v_regime = v_row.regime AND v_version = v_row.chart_version THEN
      RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    SELECT min(b.effective_from) INTO v_to FROM ludy_finance.legal_entity_books b
    WHERE b.org_id = v_row.org_id AND b.legal_entity_id = v_row.legal_entity_id AND b.effective_from > v_row.effective_from;
  END IF;
  -- The entries between v_from and v_to by the date that picks their chart: the entry's date, or the day after it for an
  -- opening entry and for the reversal of one. Pre-filter on raw e.entry_date (shift is 0 or +1, never negative) so
  -- PostgreSQL can range-scan the entry_date index before evaluating the correlated reversal check.
  SELECT min(e.entry_date) INTO v_first FROM ludy_finance.journal_entry e
  WHERE e.org_id = v_row.org_id AND e.legal_entity_id = v_row.legal_entity_id
    AND e.entry_date >= v_from - 1
    AND (v_to IS NULL OR e.entry_date < v_to)
    AND e.entry_date + (CASE WHEN e.source_type = 'finance.opening_balance'
                               OR EXISTS (SELECT 1 FROM ludy_finance.journal_entry o
                                          WHERE o.org_id = e.org_id AND o.id = e.reverses_entry_id AND o.source_type = 'finance.opening_balance' AND o.entry_date = e.entry_date)
                             THEN 1 ELSE 0 END) >= v_from
    AND (v_to IS NULL OR e.entry_date + (CASE WHEN e.source_type = 'finance.opening_balance'
                                                OR EXISTS (SELECT 1 FROM ludy_finance.journal_entry o
                                                           WHERE o.org_id = e.org_id AND o.id = e.reverses_entry_id AND o.source_type = 'finance.opening_balance' AND o.entry_date = e.entry_date)
                                              THEN 1 ELSE 0 END) < v_to);
  IF v_first IS NOT NULL THEN
    RAISE EXCEPTION 'BOOKS_REGIME_IN_USE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('legalEntityId', v_row.legal_entity_id, 'from', v_from, 'firstEntry', v_first)::text;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.legal_entity_books_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_finance.set_books_regime(p_legal_entity_id uuid, p_effective_from date) RETURNS date
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_entity uuid;
  v_entity_kind text;
  v_end_month smallint;
  v_regime text;
  v_version text;
  v_from date;
  v_later date;
  v_opening_id uuid;
  v_opening_date date;
  v_opening_reversed boolean;
  v_pending uuid[];
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- The caller's membership first (#1348), as lock_period and unlock_period take it: a revoke or demotion that committed
  -- before is read by the checks below, and one that starts later waits for this transaction.
  PERFORM 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() FOR SHARE;
  PERFORM ludy_finance.assert_period_lock_role(ARRAY['owner']);
  v_entity := ludy_finance.period_lock_entity(v_org, p_legal_entity_id);
  -- Serialize with kernel.tax_profile.save and legal_entity.kind changes before reading kind and fiscal year end month (#5311, #5309).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || v_org::text));
  SELECT le.kind INTO v_entity_kind FROM ludy_kernel.legal_entity le WHERE le.org_id = v_org AND le.id = v_entity FOR SHARE;
  IF v_entity_kind = 'household' THEN
    v_end_month := 12;
  ELSE
    SELECT t.fiscal_year_end_month INTO v_end_month
    FROM ludy_kernel.tax_profile t
    WHERE t.org_id = v_org
    ORDER BY t.created_at, t.id
    LIMIT 1
    FOR SHARE;
    v_end_month := coalesce(v_end_month, 12);
  END IF;
  IF p_effective_from IS NULL
     OR pg_catalog.date_part('month', p_effective_from) <> (v_end_month % 12) + 1
     OR pg_catalog.date_part('day', p_effective_from) <> 1
     OR p_effective_from < DATE '2026-01-01' THEN
    RAISE EXCEPTION 'BOOKS_DATE_INVALID' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object('effectiveFrom', p_effective_from, 'fiscalYearEndMonth', v_end_month)::text;
  END IF;
  -- The entity's books and entries are held until this commits: no posting reads them, and none is written, in between.
  INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id) VALUES (v_org, v_entity) ON CONFLICT (org_id, legal_entity_id) DO NOTHING;
  PERFORM 1 FROM ludy_finance.period_lock p WHERE p.org_id = v_org AND p.legal_entity_id = v_entity FOR UPDATE;
  -- The same choice again is answered, not written twice.
  IF EXISTS (SELECT 1 FROM ludy_finance.legal_entity_books b
             WHERE b.org_id = v_org AND b.legal_entity_id = v_entity AND b.effective_from = p_effective_from AND b.regime = 'tt99' AND b.chart_version = '2026.1') THEN
    RETURN p_effective_from;
  END IF;
  SELECT b.regime, b.chart_version, b.effective_from INTO v_regime, v_version, v_from FROM ludy_finance.legal_entity_books b
  WHERE b.org_id = v_org AND b.legal_entity_id = v_entity AND b.effective_from <= p_effective_from
  ORDER BY b.effective_from DESC LIMIT 1;
  IF FOUND AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
    RAISE EXCEPTION 'BOOKS_ALREADY_TT99' USING DETAIL = pg_catalog.json_build_object('regime', v_regime, 'chartVersion', v_version, 'since', v_from)::text;
  END IF;
  SELECT min(b.effective_from) INTO v_later FROM ludy_finance.legal_entity_books b
  WHERE b.org_id = v_org AND b.legal_entity_id = v_entity AND b.effective_from > p_effective_from;
  IF v_later IS NOT NULL THEN
    RAISE EXCEPTION 'BOOKS_LATER_ROW' USING DETAIL = pg_catalog.json_build_object('effectiveFrom', p_effective_from, 'laterFrom', v_later)::text;
  END IF;
  -- An opening entry of the day before is under TT133 and counted under this row, reversed or not.
  SELECT e.id, e.entry_date, EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
  INTO v_opening_id, v_opening_date, v_opening_reversed
  FROM ludy_finance.journal_entry e
  WHERE e.org_id = v_org AND e.legal_entity_id = v_entity AND e.source_type = 'finance.opening_balance'
    AND e.reverses_entry_id IS NULL AND e.entry_date = p_effective_from - 1
  ORDER BY e.id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'BOOKS_OPENING_ENTRY_BLOCKS' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('entryId', v_opening_id, 'entryDate', v_opening_date, 'reversed', v_opening_reversed,
                                            'nextEffectiveFrom', (p_effective_from + pg_catalog.make_interval(years => 1))::date)::text;
  END IF;
  -- Posting proposals waiting for approval and dated from the switch on (or with no date) are not carried across it.
  v_pending := ludy_finance.books_pending_proposals(v_org, v_entity, p_effective_from);
  IF v_pending IS NOT NULL THEN
    RAISE EXCEPTION 'BOOKS_PENDING_PROPOSALS' USING DETAIL = pg_catalog.json_build_object('proposalIds', v_pending)::text;
  END IF;
  -- The guard (BOOKS_REGIME_IN_USE) refuses when an entry of the entity falls on or after the date.
  INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from, created_by)
  VALUES (v_org, v_entity, 'tt99', '2026.1', p_effective_from, ludy_kernel.ctx_user_id());
  RETURN p_effective_from;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.set_books_regime(uuid, date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.set_books_regime(uuid, date) TO ludy_tenant;
