-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 29-2 (Refs #13187): lightweight optional Project/Contract/Department costing dimension
-- on ludy_finance.journal_line (plus propagation columns on cash_voucher, expense_claim_line,
-- and purchase_line) and backwards-compatible ludy_finance.post_journal_entry() update.
-- Zero new tenant tables and zero shared-core edits. Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- A runner that is not a superuser (hosted PostgreSQL) needs the definer role's privileges to
-- replace the posting function it owns (as in 20261102150000).
DO $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    EXECUTE pg_catalog.format('GRANT ludy_definer_tenant TO %I WITH INHERIT TRUE, SET TRUE', current_user);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Optional cost object dimension columns (nullable, no table rewrite on PG 17)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.journal_line
  ADD COLUMN IF NOT EXISTS cost_object_kind text,
  ADD COLUMN IF NOT EXISTS cost_object_code text,
  ADD COLUMN IF NOT EXISTS cost_object_id uuid;

ALTER TABLE ludy_finance.cash_voucher
  ADD COLUMN IF NOT EXISTS cost_object_kind text,
  ADD COLUMN IF NOT EXISTS cost_object_code text,
  ADD COLUMN IF NOT EXISTS cost_object_id uuid;

ALTER TABLE ludy_finance.expense_claim_line
  ADD COLUMN IF NOT EXISTS cost_object_kind text,
  ADD COLUMN IF NOT EXISTS cost_object_code text,
  ADD COLUMN IF NOT EXISTS cost_object_id uuid;

ALTER TABLE ludy_finance.purchase_line
  ADD COLUMN IF NOT EXISTS cost_object_kind text,
  ADD COLUMN IF NOT EXISTS cost_object_code text,
  ADD COLUMN IF NOT EXISTS cost_object_id uuid;

DO $$
DECLARE
  v_table text;
  v_short text;
  v_reg regclass;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'ludy_finance.journal_line',
    'ludy_finance.cash_voucher',
    'ludy_finance.expense_claim_line',
    'ludy_finance.purchase_line'
  ] LOOP
    v_reg := v_table::pg_catalog.regclass;
    v_short := pg_catalog.split_part(v_table, '.', 2);

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = v_reg AND c.conname = v_short || '_cost_object_kind_check'
    ) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE %s ADD CONSTRAINT %I CHECK (cost_object_kind IS NULL OR cost_object_kind IN (''project'', ''contract'', ''department'')) NOT VALID',
        v_table,
        v_short || '_cost_object_kind_check'
      );
      EXECUTE pg_catalog.format('ALTER TABLE %s VALIDATE CONSTRAINT %I', v_table, v_short || '_cost_object_kind_check');
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = v_reg AND c.conname = v_short || '_cost_object_code_check'
    ) THEN
      EXECUTE pg_catalog.format(
        'ALTER TABLE %s ADD CONSTRAINT %I CHECK (cost_object_code IS NULL OR (pg_catalog.char_length(cost_object_code) BETWEEN 1 AND 64)) NOT VALID',
        v_table,
        v_short || '_cost_object_code_check'
      );
      EXECUTE pg_catalog.format('ALTER TABLE %s VALIDATE CONSTRAINT %I', v_table, v_short || '_cost_object_code_check');
    END IF;
  END LOOP;
END $$;

-- Note: partial index journal_line_cost_object_code_idx is built concurrently in
-- 20270610190001_ludy_finance_cost_object_code_idx.sql so ledger writes are never blocked by a SHARE lock.

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.post_journal_entry() (same 8-arg signature, backwards-compatible)
-- ---------------------------------------------------------------------------
-- Accepts optional costObjectKind/cost_object_kind, costObjectCode/cost_object_code, and
-- costObjectId/cost_object_id per line JSONB object. Leaves journal_payload_sha256() untouched
-- so entries posted before this migration still replay cleanly, while checking stored cost
-- object tags on replay so a retry cannot silently mutate a posted entry's cost object tag.
CREATE OR REPLACE FUNCTION ludy_finance.post_journal_entry(
  p_entry_date date,
  p_description text,
  p_source_type text,
  p_source_id uuid,
  p_lines jsonb,
  p_reverses_entry_id uuid,
  p_source_revision int,
  p_legal_entity_id uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_entry uuid;
  v_currency text;
  v_minor int;
  v_bad record;
  v_hash bytea;
  v_same record;
  v_latest record;
  v_entity uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR pg_catalog.jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'a journal entry needs at least 2 lines' USING ERRCODE = '23514';
  END IF;
  IF p_source_type IS NULL OR p_source_id IS NULL THEN
    RAISE EXCEPTION 'a journal entry needs a source' USING ERRCODE = '23502';
  END IF;
  IF p_source_revision IS NULL OR p_source_revision < 1 THEN
    RAISE EXCEPTION 'SOURCE_REVISION_INVALID' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object('revision', p_source_revision)::text;
  END IF;
  IF p_reverses_entry_id IS NOT NULL AND p_source_revision <> 1 THEN
    RAISE EXCEPTION 'REVERSAL_REVISION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object(
        'sourceType', p_source_type, 'sourceId', p_source_id, 'revision', p_source_revision, 'entryId', p_reverses_entry_id)::text;
  END IF;

  IF p_legal_entity_id IS NOT NULL THEN
    SELECT e.id INTO v_entity FROM ludy_kernel.legal_entity e WHERE e.org_id = v_org AND e.id = p_legal_entity_id;
  ELSE
    IF p_reverses_entry_id IS NOT NULL THEN
      SELECT r.legal_entity_id INTO v_entity FROM ludy_finance.journal_entry r WHERE r.org_id = v_org AND r.id = p_reverses_entry_id;
    END IF;
    IF v_entity IS NULL THEN
      SELECT e.id INTO v_entity FROM ludy_kernel.legal_entity e WHERE e.org_id = v_org AND e.is_default;
    END IF;
  END IF;
  IF v_entity IS NULL OR NOT ludy_kernel.ctx_le_allowed(v_entity) THEN
    RAISE EXCEPTION 'LEGAL_ENTITY_NOT_ALLOWED' USING ERRCODE = '42501',
      DETAIL = pg_catalog.json_build_object('legalEntityId', p_legal_entity_id)::text;
  END IF;

  SELECT t.base_currency, c.minor_units INTO v_currency, v_minor
  FROM ludy_kernel.tenant t
  LEFT JOIN ludy_kernel.currency c ON c.code = t.base_currency
  WHERE t.org_id = v_org;
  IF v_minor IS NULL THEN
    RAISE EXCEPTION 'UNKNOWN_CURRENCY' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object('currency', v_currency)::text;
  END IF;

  SELECT l.line_no, l.account_code, l.debit, l.credit INTO v_bad
  FROM pg_catalog.jsonb_to_recordset(p_lines) AS l (line_no int, account_code text, debit numeric, credit numeric)
  WHERE l.debit IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
     OR l.credit IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
  ORDER BY l.line_no
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'AMOUNT_INVALID' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object('lineNo', v_bad.line_no, 'account', v_bad.account_code)::text;
  END IF;

  SELECT l.line_no, l.account_code, l.debit, l.credit INTO v_bad
  FROM pg_catalog.jsonb_to_recordset(p_lines) AS l (line_no int, account_code text, debit numeric, credit numeric)
  WHERE l.debit <> pg_catalog.round(l.debit, v_minor) OR l.credit <> pg_catalog.round(l.credit, v_minor)
  ORDER BY l.line_no
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'AMOUNT_SCALE' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object(
        'lineNo', v_bad.line_no, 'account', v_bad.account_code, 'currency', v_currency, 'minorUnits', v_minor,
        'amount', CASE WHEN v_bad.debit <> pg_catalog.round(v_bad.debit, v_minor) THEN v_bad.debit ELSE v_bad.credit END::text)::text;
  END IF;

  -- Validate optional cost object tags (allowed kind, normalized code length, no control chars,
  -- and pairing so kind/id are never orphaned without a code) before lock/insert.
  SELECT
    l.line_no,
    NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), '') AS co_kind,
    NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') AS co_code
  INTO v_bad
  FROM pg_catalog.jsonb_to_recordset(p_lines) AS l (
    line_no int,
    cost_object_kind text,
    "costObjectKind" text,
    cost_object_code text,
    "costObjectCode" text,
    cost_object_id uuid,
    "costObjectId" uuid
  )
  WHERE (
    NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), '') IS NOT NULL
    AND NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), '') NOT IN ('project', 'contract', 'department')
  )
  OR (
    NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') IS NOT NULL
    AND (
      pg_catalog.char_length(NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '')) > 64
      OR NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') ~ '[[:cntrl:]]'
    )
  )
  OR (
    COALESCE(l.cost_object_id, l."costObjectId") IS NOT NULL
    AND NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') IS NULL
  )
  OR (
    NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), '') IS NOT NULL
    AND NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') IS NULL
  )
  OR (
    NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), '') IS NOT NULL
    AND NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), '') IS NULL
  )
  ORDER BY l.line_no
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'COST_OBJECT_INVALID' USING ERRCODE = '22023',
      DETAIL = pg_catalog.json_build_object('lineNo', v_bad.line_no, 'costObjectKind', v_bad.co_kind)::text;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'ludy_finance.journal_entry.source:' || v_org::text || ':' || p_source_type || ':' || p_source_id::text, 0));
  v_hash := ludy_finance.journal_payload_sha256(p_entry_date, v_currency, p_reverses_entry_id, p_lines);

  SELECT e.id, e.entry_date, e.reverses_entry_id, e.payload_sha256, e.legal_entity_id INTO v_same
  FROM ludy_finance.journal_entry e
  WHERE e.org_id = v_org AND e.source_type = p_source_type AND e.source_id = p_source_id AND e.source_revision = p_source_revision;
  IF FOUND THEN
    IF v_same.legal_entity_id = v_entity
       AND coalesce(v_same.payload_sha256, ludy_finance.journal_payload_sha256(v_same.entry_date, v_currency, v_same.reverses_entry_id, (
         SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                  'line_no', l.line_no, 'account_code', l.account_code, 'debit', l.debit, 'credit', l.credit, 'party_id', l.party_id))
         FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.entry_id = v_same.id))) = v_hash
       AND NOT EXISTS (
         (SELECT l.line_no, l.cost_object_kind, l.cost_object_code, l.cost_object_id
          FROM ludy_finance.journal_line l
          WHERE l.org_id = v_org AND l.entry_id = v_same.id
          EXCEPT ALL
          SELECT
            x.line_no,
            NULLIF(pg_catalog.btrim(COALESCE(x.cost_object_kind, x."costObjectKind")), ''),
            NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(x.cost_object_code, x."costObjectCode"))), ''),
            COALESCE(x.cost_object_id, x."costObjectId")
          FROM pg_catalog.jsonb_to_recordset(p_lines) AS x (
            line_no int,
            cost_object_kind text,
            "costObjectKind" text,
            cost_object_code text,
            "costObjectCode" text,
            cost_object_id uuid,
            "costObjectId" uuid
          ))
         UNION ALL
         (SELECT
            x.line_no,
            NULLIF(pg_catalog.btrim(COALESCE(x.cost_object_kind, x."costObjectKind")), ''),
            NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(x.cost_object_code, x."costObjectCode"))), ''),
            COALESCE(x.cost_object_id, x."costObjectId")
          FROM pg_catalog.jsonb_to_recordset(p_lines) AS x (
            line_no int,
            cost_object_kind text,
            "costObjectKind" text,
            cost_object_code text,
            "costObjectCode" text,
            cost_object_id uuid,
            "costObjectId" uuid
          )
          EXCEPT ALL
          SELECT l.line_no, l.cost_object_kind, l.cost_object_code, l.cost_object_id
          FROM ludy_finance.journal_line l
          WHERE l.org_id = v_org AND l.entry_id = v_same.id)
       ) THEN
      RETURN v_same.id;
    END IF;
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = '23505', CONSTRAINT = 'journal_entry_source_revision_key',
      DETAIL = pg_catalog.json_build_object(
        'sourceType', p_source_type, 'sourceId', p_source_id, 'revision', p_source_revision, 'entryId', v_same.id)::text;
  END IF;

  SELECT e.id, e.source_revision, e.legal_entity_id INTO v_latest
  FROM ludy_finance.journal_entry e
  WHERE e.org_id = v_org AND e.source_type = p_source_type AND e.source_id = p_source_id
  ORDER BY e.source_revision DESC
  LIMIT 1;
  IF p_source_revision <> coalesce(v_latest.source_revision, 0) + 1 THEN
    RAISE EXCEPTION 'REVISION_OUT_OF_ORDER' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object(
        'sourceType', p_source_type, 'sourceId', p_source_id, 'expected', coalesce(v_latest.source_revision, 0) + 1,
        'revision', p_source_revision)::text;
  END IF;
  IF v_latest.id IS NOT NULL AND v_latest.legal_entity_id <> v_entity THEN
    RAISE EXCEPTION 'SOURCE_LEGAL_ENTITY' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object(
        'sourceType', p_source_type, 'sourceId', p_source_id, 'revision', v_latest.source_revision, 'entryId', v_latest.id)::text;
  END IF;
  IF v_latest.id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = v_org AND r.reverses_entry_id = v_latest.id) THEN
    RAISE EXCEPTION 'SOURCE_STILL_POSTED' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object(
        'sourceType', p_source_type, 'sourceId', p_source_id, 'revision', v_latest.source_revision, 'entryId', v_latest.id)::text;
  END IF;

  INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, created_by, reverses_entry_id,
                                           source_revision, payload_sha256, legal_entity_id)
  VALUES (v_org, p_entry_date, p_description, p_source_type, p_source_id, ludy_kernel.ctx_user_id(), p_reverses_entry_id,
          p_source_revision, v_hash, v_entity)
  RETURNING id INTO v_entry;

  INSERT INTO ludy_finance.journal_line (
    org_id, entry_id, line_no, account_code, debit, credit, party_id, memo,
    cost_object_kind, cost_object_code, cost_object_id
  )
  SELECT
    v_org, v_entry, l.line_no, l.account_code, coalesce(l.debit, 0), coalesce(l.credit, 0), l.party_id, l.memo,
    NULLIF(pg_catalog.btrim(COALESCE(l.cost_object_kind, l."costObjectKind")), ''),
    NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(l.cost_object_code, l."costObjectCode"))), ''),
    COALESCE(l.cost_object_id, l."costObjectId")
  FROM pg_catalog.jsonb_to_recordset(p_lines) AS l (
    line_no int,
    account_code text,
    debit numeric,
    credit numeric,
    party_id uuid,
    memo text,
    cost_object_kind text,
    "costObjectKind" text,
    cost_object_code text,
    "costObjectCode" text,
    cost_object_id uuid,
    "costObjectId" uuid
  );
  PERFORM ludy_finance.assert_entry_balanced(v_org, v_entry);

  INSERT INTO ludy_finance.period_balance_delta (org_id, entry_id, account_code, period_month, debit, credit, line_count)
  SELECT v_org, v_entry, l.account_code, pg_catalog.date_trunc('month', p_entry_date)::date,
         pg_catalog.sum(coalesce(l.debit, 0)), pg_catalog.sum(coalesce(l.credit, 0)), pg_catalog.count(*)
  FROM pg_catalog.jsonb_to_recordset(p_lines) AS l (account_code text, debit numeric, credit numeric)
  GROUP BY l.account_code;
  RETURN v_entry;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.post_journal_entry(date, text, text, uuid, jsonb, uuid, int, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_finance.post_journal_entry(date, text, text, uuid, jsonb, uuid, int, uuid) TO ludy_tenant;

GRANT CREATE ON SCHEMA ludy_finance TO ludy_definer_tenant;
ALTER FUNCTION ludy_finance.post_journal_entry(date, text, text, uuid, jsonb, uuid, int, uuid) OWNER TO ludy_definer_tenant;
REVOKE CREATE ON SCHEMA ludy_finance FROM ludy_definer_tenant;

ANALYZE ludy_finance.journal_line, ludy_finance.cash_voucher, ludy_finance.expense_claim_line, ludy_finance.purchase_line;
