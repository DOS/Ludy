-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP security and data-integrity invariants for Projects Wave 41B Step 0 (#12510):
-- Project Site Material Delivery Receipts & BOQ Consumption Tracking (`ludy_projects.project_material_receipt`).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
--
-- Two-step pre-registration:
--   - Before Slice 1 creates `ludy_projects.project_material_receipt`, each assertion uses
--     `CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true ELSE (...) END`
--     (guaranteed short-circuit in PostgreSQL) and passes without using pgTAP SKIP/TODO
--     (the pgTAP gate runner fails on SKIP and TODO).
--   - As soon as Slice 1 creates the table, all 18 catalog, constraint, RLS, index, org_purge,
--     and agent-isolation / approval-integrity invariants enforce strictly against the PR's schema.
--
-- plan() runs as superuser before any SET LOCAL ROLE (runtime roles cannot create temp tables, T17).
SELECT plan(18);

-- ---------------------------------------------------------------------------
-- Live behavioral probes (executed dynamically only once the table exists)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_user_a uuid;
  v_user_member uuid;
  v_user_outsider uuid;
  v_user_b uuid;
  v_org_a uuid;
  v_org_b uuid;
  v_token_a text;
  v_token_b text;
  v_token_member text;
  v_token_outsider text;
  v_proj_a uuid := '00000000-0000-7000-8000-00000041b001'::uuid;
  v_proj_b uuid := '00000000-0000-7000-8000-00000041b002'::uuid;
  v_boq_a uuid := '00000000-0000-7000-8000-00000041b003'::uuid;
  v_log_a uuid := '00000000-0000-7000-8000-00000041b004'::uuid;
  v_exp_a uuid := '00000000-0000-7000-8000-00000041b005'::uuid;
  v_receipt_a uuid := '00000000-0000-7000-8000-00000041b010'::uuid;
  v_receipt_approved uuid := '00000000-0000-7000-8000-00000041b011'::uuid;
  v_cnt bigint;
  v_rows bigint;
  v_ok boolean;
  v_money_checks_ok boolean := true;
  v_status_check_ok boolean := true;
  v_expense_only_approved_ok boolean := true;
  v_expense_unique_ok boolean := true;
  v_approved_decided_ok boolean := true;
  v_no_ctx_ok boolean := false;
  v_cross_tenant_ok boolean := false;
  v_owner_control_ok boolean := false;
  v_non_manager_rls_ok boolean := false;
  v_private_outsider_ok boolean := false;
BEGIN
  IF pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN
    RETURN;
  END IF;

  -- Seed two orgs, owner/member/outsider in Org A, owner in Org B.
  v_user_a := ludy_kernel.identity_upsert('pgtap', 'mat41b-a', 'mat41b-a@example.test', 'Mat41B Owner A');
  v_user_member := ludy_kernel.identity_upsert('pgtap', 'mat41b-mem', 'mat41b-mem@example.test', 'Mat41B Member A');
  v_user_outsider := ludy_kernel.identity_upsert('pgtap', 'mat41b-out', 'mat41b-out@example.test', 'Mat41B Outsider A');
  v_user_b := ludy_kernel.identity_upsert('pgtap', 'mat41b-b', 'mat41b-b@example.test', 'Mat41B Owner B');

  v_org_a := ludy_kernel.create_or_replay_org(v_user_a, 'pgtap-mat41b-a', 'Mat41B Org A', NULL::text);
  v_org_b := ludy_kernel.create_or_replay_org(v_user_b, 'pgtap-mat41b-b', 'Mat41B Org B', NULL::text);

  INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
  VALUES
    (v_org_a, v_user_member, 'member'),
    (v_org_a, v_user_outsider, 'member');

  INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status)
  VALUES
    (v_org_a, v_proj_a, 'Mat41B Private Project A', v_user_a, 'private', 'active'),
    (v_org_b, v_proj_b, 'Mat41B Project B', v_user_b, 'org', 'active');

  INSERT INTO ludy_projects.project_member (org_id, id, project_id, user_id)
  VALUES
    (v_org_a, '00000000-0000-7000-8000-00000041b021'::uuid, v_proj_a, v_user_a),
    (v_org_a, '00000000-0000-7000-8000-00000041b022'::uuid, v_proj_a, v_user_member);

  INSERT INTO ludy_projects.project_budget_line (
    org_id, id, project_id, code, name, category, planned_amount, revised_amount, currency,
    source_kind, alert_threshold_pct, status, sort_order, created_by
  ) VALUES (
    v_org_a, v_boq_a, v_proj_a, 'BOQ-MAT-01', 'Cement BOQ', 'materials',
    '10000000.0000', '10000000.0000', 'VND', 'manual', 80, 'active', 0, v_user_a
  );

  INSERT INTO ludy_projects.project_site_log (
    org_id, id, project_id, log_date, title, summary, weather, status, portal_visible, created_by
  ) VALUES (
    v_org_a, v_log_a, v_proj_a, DATE '2026-12-24', 'Delivery Day Log', 'Cement delivery check',
    'sunny', 'draft', false, v_user_a
  );

  INSERT INTO ludy_projects.project_expense (
    org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency,
    billable, note, created_by
  ) VALUES (
    v_org_a, v_exp_a, v_proj_a, 'software', 'Cement batch #1', 'Supplier A',
    DATE '2026-12-24', '950000.0000', 'VND', false, 'Material expense', v_user_a
  );

  -- Seed one valid draft receipt and one valid approved receipt linked to BOQ, site log, and expense.
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_material_receipt (
      org_id, id, project_id, budget_line_id, site_log_id, material_name, unit,
      quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes, created_by
    ) VALUES (
      $1, $2, $3, $4, $5, 'Cement PCB40', 'bag',
      10.0000, 95000.00, 950000.00, 'Supplier A', DATE '2026-12-24', 'draft', 'Draft receipt', $6
    )
  $sql$ USING v_org_a, v_receipt_a, v_proj_a, v_boq_a, v_log_a, v_user_a;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_material_receipt (
      org_id, id, project_id, budget_line_id, site_log_id, expense_id, material_name, unit,
      quantity, unit_cost, total_amount, supplier_name, delivery_date, status, notes,
      decided_by, decided_at, created_by
    ) VALUES (
      $1, $2, $3, $4, $5, $6, 'Steel D10', 'kg',
      2.5000, 100.00, 250.00, 'Supplier A', DATE '2026-12-24', 'approved', 'Approved receipt',
      $7, pg_catalog.now(), $7
    )
  $sql$ USING v_org_a, v_receipt_approved, v_proj_a, v_boq_a, v_log_a, v_exp_a, v_user_a;

  -- Probe Pillar 2a: arithmetically consistent non-positive / negative probes + mismatched total_amount (23514).
  -- (0 * 100 = 0): isolates quantity > 0 independently of arithmetic check.
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, created_by
      ) VALUES ($1, $2, 'Zero Qty', 'bag', 0.0000, 100.00, 0.00, 'S', DATE '2026-12-24', 'draft', '', $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_money_checks_ok := false;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- (1 * -10 = -10): arithmetically consistent negative money; isolates unit_cost >= 0 / total_amount >= 0.
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, created_by
      ) VALUES ($1, $2, 'Neg Cost And Total', 'bag', 1.0000, -10.00, -10.00, 'S', DATE '2026-12-24', 'draft', '', $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_money_checks_ok := false;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- (-1 * -10 = +10): positive exact product with negative qty and cost; isolates quantity > 0 and unit_cost >= 0.
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, created_by
      ) VALUES ($1, $2, 'Double Neg', 'bag', -1.0000, -10.00, 10.00, 'S', DATE '2026-12-24', 'draft', '', $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_money_checks_ok := false;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- (2.5 * 100 != 251): positive operands with mismatched total_amount; isolates exact arithmetic check.
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, created_by
      ) VALUES ($1, $2, 'Bad Total Math', 'bag', 2.5000, 100.00, 251.00, 'S', DATE '2026-12-24', 'draft', '', $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_money_checks_ok := false;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- Probe Pillar 2b: invalid status rejected (23514).
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, created_by
      ) VALUES ($1, $2, 'Bad Status', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24', 'posted', '', $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_status_check_ok := false;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- Probe Pillar 2c: expense_id rejected when status <> 'approved' (draft, submitted, rejected).
  -- For rejected, populate decided_by/decided_at so the expense_id check (not a missing-decider check) fires.
  FOR v_cnt IN 1..3 LOOP
    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_material_receipt (
          org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount,
          supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by
        ) VALUES ($1, $2, $3, 'Premature Expense', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24',
          $4, '', $5, $6, $7)
      $sql$ USING v_org_a, v_proj_a, v_exp_a,
        CASE v_cnt WHEN 1 THEN 'draft' WHEN 2 THEN 'submitted' ELSE 'rejected' END,
        CASE WHEN v_cnt = 3 THEN v_user_a ELSE NULL::uuid END,
        CASE WHEN v_cnt = 3 THEN pg_catalog.now() ELSE NULL::timestamptz END,
        v_user_a;
      v_expense_only_approved_ok := false;
    EXCEPTION WHEN check_violation THEN
      NULL;
    END;
  END LOOP;

  -- Probe Pillar 2d: duplicate (org_id, expense_id) on second approved receipt rejected (23505).
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_material_receipt (
        org_id, project_id, expense_id, material_name, unit, quantity, unit_cost, total_amount,
        supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by
      ) VALUES ($1, $2, $3, 'Dup Expense', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24',
        'approved', '', $4, pg_catalog.now(), $4)
    $sql$ USING v_org_a, v_proj_a, v_exp_a, v_user_a;
    v_expense_unique_ok := false;
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Probe Pillar 5a: approved status requires BOTH decided_by AND decided_at (test NULL/NULL, NULL/now, user/NULL).
  FOR v_cnt IN 1..3 LOOP
    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_material_receipt (
          org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
          supplier_name, delivery_date, status, notes, decided_by, decided_at, created_by
        ) VALUES ($1, $2, 'Missing Decider', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24',
          'approved', '', $3, $4, $5)
      $sql$ USING v_org_a, v_proj_a,
        CASE WHEN v_cnt = 3 THEN v_user_a ELSE NULL::uuid END,
        CASE WHEN v_cnt = 2 THEN pg_catalog.now() ELSE NULL::timestamptz END,
        v_user_a;
      v_approved_decided_ok := false;
    EXCEPTION WHEN check_violation THEN
      NULL;
    END;
  END LOOP;

  -- Sign context tokens for Org A owner, Org B owner, Org A non-manager member, and Org A private-project outsider.
  SELECT m.msg || '.' || pg_catalog.encode(
           pg_catalog.sha256(k.k_opad || pg_catalog.sha256(k.k_ipad || pg_catalog.convert_to(m.msg, 'UTF8'))),
           'hex'
         )
    INTO v_token_a
    FROM (
      SELECT 'v1.' || v_user_a::text || '.-.' || v_org_a::text || '.aal1.-.' ||
             (pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint + 60)::text AS msg
    ) m, ludy_kernel.context_token_key k
   WHERE k.slot = 'current';

  SELECT m.msg || '.' || pg_catalog.encode(
           pg_catalog.sha256(k.k_opad || pg_catalog.sha256(k.k_ipad || pg_catalog.convert_to(m.msg, 'UTF8'))),
           'hex'
         )
    INTO v_token_b
    FROM (
      SELECT 'v1.' || v_user_b::text || '.-.' || v_org_b::text || '.aal1.-.' ||
             (pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint + 60)::text AS msg
    ) m, ludy_kernel.context_token_key k
   WHERE k.slot = 'current';

  SELECT m.msg || '.' || pg_catalog.encode(
           pg_catalog.sha256(k.k_opad || pg_catalog.sha256(k.k_ipad || pg_catalog.convert_to(m.msg, 'UTF8'))),
           'hex'
         )
    INTO v_token_member
    FROM (
      SELECT 'v1.' || v_user_member::text || '.-.' || v_org_a::text || '.aal1.-.' ||
             (pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint + 60)::text AS msg
    ) m, ludy_kernel.context_token_key k
   WHERE k.slot = 'current';

  SELECT m.msg || '.' || pg_catalog.encode(
           pg_catalog.sha256(k.k_opad || pg_catalog.sha256(k.k_ipad || pg_catalog.convert_to(m.msg, 'UTF8'))),
           'hex'
         )
    INTO v_token_outsider
    FROM (
      SELECT 'v1.' || v_user_outsider::text || '.-.' || v_org_a::text || '.aal1.-.' ||
             (pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint + 60)::text AS msg
    ) m, ludy_kernel.context_token_key k
   WHERE k.slot = 'current';

  -- Positive control: Org A owner via ludy_app + enter_user_context can SELECT (2 rows) and UPDATE (1 row).
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_material_receipt WHERE org_id = $1'
      INTO v_cnt USING v_org_a;
    EXECUTE $sql$UPDATE ludy_projects.project_material_receipt SET notes = 'owner-ok' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_receipt_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_owner_control_ok := (v_cnt = 2 AND v_rows = 1);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  -- Probe Pillar 3a: unsealed ludy_app sees 0 rows and INSERT fails RLS 42501 (not missing grant).
  BEGIN
    SET LOCAL ROLE ludy_app;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_material_receipt' INTO v_cnt;
    v_ok := (v_cnt = 0);
    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_material_receipt (
          org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
          supplier_name, delivery_date, status, notes, created_by
        ) VALUES ($1, $2, 'NoCtx', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24', 'draft', '', $3)
      $sql$ USING v_org_a, v_proj_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN
        v_ok := false;
      END IF;
    END;
    v_no_ctx_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  -- Probe Pillar 3b: Org B owner cannot SELECT, INSERT, UPDATE, or DELETE Org A receipts.
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_b, v_token_b);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_material_receipt WHERE org_id = $1'
      INTO v_cnt USING v_org_a;
    v_ok := (v_cnt = 0);

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_material_receipt (
          org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
          supplier_name, delivery_date, status, notes, created_by
        ) VALUES ($1, $2, 'CrossOrg', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24', 'draft', '', $3)
      $sql$ USING v_org_a, v_proj_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN
        v_ok := false;
      END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_material_receipt SET notes = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_material_receipt WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_cross_tenant_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  -- Probe Pillar 3c: Org A non-manager member CAN SELECT both seeded receipts, but receives RLS refusal on direct INSERT/UPDATE/DELETE.
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_member);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    v_ok := (v_cnt = 2);

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_material_receipt (
          org_id, project_id, material_name, unit, quantity, unit_cost, total_amount,
          supplier_name, delivery_date, status, notes, created_by
        ) VALUES ($1, $2, 'NonManagerInsert', 'bag', 1.0000, 100.00, 100.00, 'S', DATE '2026-12-24', 'draft', '', $3)
      $sql$ USING v_org_a, v_proj_a, v_user_member;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN
        v_ok := false;
      END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_material_receipt SET notes = 'member-bypass' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_receipt_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_receipt_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_non_manager_rls_ok := (v_owner_control_ok AND v_ok);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  -- Probe Pillar 3d: Org A non-member outsider sees 0 rows of private project receipts.
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_outsider);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_material_receipt WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    v_private_outsider_ok := (v_owner_control_ok AND v_cnt = 0);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  PERFORM pg_catalog.set_config('test.mat_money_checks_ok', v_money_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_status_check_ok', v_status_check_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_expense_only_approved_ok', v_expense_only_approved_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_expense_unique_ok', v_expense_unique_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_approved_decided_ok', v_approved_decided_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_no_ctx_ok', v_no_ctx_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_cross_tenant_ok', v_cross_tenant_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_non_manager_rls_ok', v_non_manager_rls_ok::text, true);
  PERFORM pg_catalog.set_config('test.mat_private_outsider_ok', v_private_outsider_ok::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Pillar 1: Schema, Tenancy, RLS, Policies, and G3 Covering Composite FK Indexes (5 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND a.attname = 'org_id'
         AND a.attnotnull
         AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype
         AND NOT a.attisdropped
    )
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint p
       WHERE p.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND p.contype = 'p'
         AND ARRAY(
               SELECT a.attname::text
                 FROM pg_catalog.unnest(p.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a
                   ON a.attrelid = p.conrelid AND a.attnum = k.attnum
                ORDER BY k.ord
             ) = ARRAY['org_id', 'id']::text[]
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_roles r
          ON r.rolname IN ('ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader')
       WHERE c.oid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND pg_catalog.pg_has_role(r.oid, c.relowner, 'MEMBER')
    )
  ) END,
  'P1.1: project_material_receipt has NOT NULL uuid org_id, PRIMARY KEY (org_id, id), and non-runtime owner'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1
        FROM pg_catalog.pg_class c
       WHERE c.oid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND c.relrowsecurity
         AND c.relforcerowsecurity
    )
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_trigger tg
       WHERE tg.tgrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND tg.tgname = 'agent_write_guard'
         AND NOT tg.tgisinternal
         AND tg.tgenabled = 'O'
         AND tg.tgqual IS NULL
         AND pg_catalog.cardinality(tg.tgattr::pg_catalog.int2[]) = 0
         AND tg.tgfoid = 'ludy_kernel.agent_write_guard()'::pg_catalog.regprocedure
         AND (tg.tgtype & 1) = 1
         AND (tg.tgtype & 2) = 2
         AND (tg.tgtype & 28) = 28
    )
  ) END,
  'P1.2: project_material_receipt enables + forces RLS and installs unconditional agent_write_guard trigger'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.policyname = 'tenant_isolation' AND p.permissive = 'PERMISSIVE' AND p.cmd = 'ALL'
         AND 'ludy_tenant' = ANY(p.roles)
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.policyname = 'project_visibility' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%project_visible%' AND p.with_check LIKE '%project_visible%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.policyname = 'briefing_sealed_closed' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
         AND 'ludy_tenant' = ANY(p.roles)
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'SELECT'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%ctx_actor_type%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'INSERT'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.with_check LIKE '%project_owner_write_allowed%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'UPDATE'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%project_owner_write_allowed%'
         AND p.with_check LIKE '%project_owner_write_allowed%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_material_receipt'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'DELETE'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%project_owner_write_allowed%'
    )
    AND pg_catalog.has_table_privilege(
      'ludy_tenant',
      pg_catalog.to_regclass('ludy_projects.project_material_receipt'),
      'SELECT, INSERT, UPDATE, DELETE'
    )
    AND NOT pg_catalog.has_table_privilege(
      'public',
      pg_catalog.to_regclass('ludy_projects.project_material_receipt'),
      'SELECT, INSERT, UPDATE, DELETE'
    )
    AND (
      NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon')
      OR NOT pg_catalog.has_table_privilege(
        'anon',
        pg_catalog.to_regclass('ludy_projects.project_material_receipt'),
        'SELECT, INSERT, UPDATE, DELETE'
      )
    )
    AND (
      NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated')
      OR NOT pg_catalog.has_table_privilege(
        'authenticated',
        pg_catalog.to_regclass('ludy_projects.project_material_receipt'),
        'SELECT, INSERT, UPDATE, DELETE'
      )
    )
  ) END,
  'P1.3: project_material_receipt carries tenant_isolation, RESTRICTIVE policies, grants ludy_tenant CRUD, and revokes PUBLIC/anon/authenticated'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND co.contype = 'f'
         AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND co.contype = 'f'
         AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_budget_line')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'budget_line_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND co.contype = 'f'
         AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_site_log')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'site_log_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND co.contype = 'f'
         AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_expense')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'expense_id']::text[]
    )
  ) END,
  'P1.4: project_material_receipt enforces composite tenant-scoped FKs to project, project_budget_line, project_site_log, and project_expense'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint co
     WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
       AND co.contype = 'f'
       AND co.confrelid IN (
         pg_catalog.to_regclass('ludy_projects.project'),
         pg_catalog.to_regclass('ludy_projects.project_budget_line'),
         pg_catalog.to_regclass('ludy_projects.project_site_log'),
         pg_catalog.to_regclass('ludy_projects.project_expense')
       )
       AND NOT EXISTS (
         SELECT 1
           FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_catalog.pg_am am ON am.oid = ic.relam
          WHERE i.indrelid = co.conrelid
            AND i.indisvalid
            AND i.indisready
            AND am.amname = 'btree'
            AND i.indnkeyatts >= pg_catalog.cardinality(co.conkey)
            AND (
              i.indpred IS NULL
              OR (
                co.confrelid = pg_catalog.to_regclass('ludy_projects.project_budget_line')
                AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\(?budget_line_id IS NOT NULL\)?$'
              )
              OR (
                co.confrelid = pg_catalog.to_regclass('ludy_projects.project_site_log')
                AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\(?site_log_id IS NOT NULL\)?$'
              )
              OR (
                co.confrelid = pg_catalog.to_regclass('ludy_projects.project_expense')
                AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\(?expense_id IS NOT NULL\)?$'
              )
            )
            AND (
              SELECT pg_catalog.array_agg(k ORDER BY k)
                FROM pg_catalog.unnest(co.conkey) AS k
            ) = (
              SELECT pg_catalog.array_agg(u.k ORDER BY u.k)
                FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(k, ord)
               WHERE u.ord <= pg_catalog.cardinality(co.conkey)
            )
       )
  ) END,
  'P1.5: project_material_receipt has G3 covering btree composite FK indexes for project_id, budget_line_id, site_log_id, and expense_id'
);

-- ---------------------------------------------------------------------------
-- Pillar 2: Money, Quantity, Status, and At-Most-Once Expense Linkage (6 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND a.attname IN ('quantity', 'unit_cost', 'total_amount')
         AND a.atttypid = 'pg_catalog.numeric'::pg_catalog.regtype
         AND a.attnotnull
         AND NOT a.attisdropped
    ) = 3
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND a.atttypid IN (
           'pg_catalog.float4'::pg_catalog.regtype,
           'pg_catalog.float8'::pg_catalog.regtype,
           'pg_catalog.money'::pg_catalog.regtype,
           'pg_catalog.timestamp'::pg_catalog.regtype
         )
    )
  ) END,
  'P2.1: quantity, unit_cost, and total_amount are NOT NULL NUMERIC columns with zero float/money/naive-timestamp columns'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_money_checks_ok', true) = 'true' END,
  'P2.2: DB CHECK constraints reject quantity <= 0, unit_cost < 0, total_amount < 0, and mismatched total_amount'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_status_check_ok', true) = 'true' END,
  'P2.3: DB CHECK constraint restricts status to draft, submitted, approved, or rejected'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_expense_only_approved_ok', true) = 'true' END,
  'P2.4: DB CHECK constraint forbids non-null expense_id when status is not approved'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE EXISTS (
    SELECT 1
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid = ic.relam
     WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_material_receipt')
       AND i.indisunique
       AND i.indisvalid
       AND i.indisready
       AND am.amname = 'btree'
       AND i.indnkeyatts = 2
       AND ARRAY(
             SELECT a.attname::text
               FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(attnum, ord)
               JOIN pg_catalog.pg_attribute a
                 ON a.attrelid = i.indrelid AND a.attnum = u.attnum
              WHERE u.ord <= i.indnkeyatts
              ORDER BY u.ord
           ) = ARRAY['org_id', 'expense_id']::text[]
       AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) ~ '^\(?expense_id IS NOT NULL\)?$'
  ) END,
  'P2.5: unique partial btree index on (org_id, expense_id) WHERE expense_id IS NOT NULL exists'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_expense_unique_ok', true) = 'true' END,
  'P2.6: duplicate (org_id, expense_id) across two approved receipts fails with 23505'
);

-- ---------------------------------------------------------------------------
-- Pillar 3: Cross-Tenant Isolation and Non-Manager RLS Enforcement (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_no_ctx_ok', true) = 'true' END,
  'P3.1: unsealed ludy_app sees 0 material receipts and fails INSERT with RLS 42501'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_cross_tenant_ok', true) = 'true' END,
  'P3.2: Org B cannot SELECT, INSERT, UPDATE, or DELETE Org A material receipts'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_non_manager_rls_ok', true) = 'true' END,
  'P3.3: Org A owner can SELECT/UPDATE while non-manager member reads receipts but receives RLS refusal on INSERT/UPDATE/DELETE'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_private_outsider_ok', true) = 'true' END,
  'P3.4: Org A non-member outsider sees 0 rows of private project material receipts (project_visibility)'
);

-- ---------------------------------------------------------------------------
-- Pillar 4: ludy_kernel.org_purge Coverage (1 test)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_material_receipt'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_material_receipt'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_expense'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_material_receipt'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_site_log'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_material_receipt'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_budget_line'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_material_receipt'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
  ) END,
  'P4.1: ludy_kernel.org_purge deletes ludy_projects.project_material_receipt ahead of expense, site_log, budget_line, and project'
);

-- ---------------------------------------------------------------------------
-- Pillar 5: Approved-Receipt Decision Integrity and Agent Isolation Boundary (2 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.mat_approved_decided_ok', true) = 'true' END,
  'P5.1: approved material receipt requires non-null decided_by and decided_at'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_material_receipt') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1
        FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects'
         AND p.tablename = 'project_material_receipt'
         AND p.permissive = 'RESTRICTIVE'
         AND p.cmd = 'SELECT'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual ~ 'ctx_actor_type'
         AND p.qual ~ '''user'''
         AND p.qual !~ '''agent'''
    )
    AND NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.member_vy_table mvt
       WHERE mvt.table_name = 'ludy_projects.project_material_receipt'
    )
  ) END,
  'P5.2: project_material_receipt is closed to agent reads and excluded from member_vy_table allowlist (agent isolation boundary)'
);

SELECT * FROM finish();
