-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP security and data-integrity invariants for Projects Wave 43B Step 0 (#12883):
-- Project Equipment, Machinery & Shared Tool Check-Out / Return Log
-- (`ludy_projects.project_equipment_assets`, `ludy_projects.project_equipment_checkouts`,
-- and `ludy_projects.project_equipment_photos`).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
--
-- Two-step pre-registration:
--   - Before Slice 1 creates the three tables, each assertion checks whether all three
--     `to_regclass(...)` lookups are NULL and short-circuits to `true` (or `ok(true, ...)`)
--     WITHOUT using pgTAP SKIP/TODO (the pgTAP gate runner fails on SKIP and TODO).
--   - If only a subset of the three tables exists, every assertion fails loudly.
--   - As soon as Slice 1 creates all three tables, all 22 catalog, constraint, RLS, index,
--     partial-unique active-checkout, search_path, org_purge, timestamp, template-guard,
--     and agent-isolation invariants enforce strictly.
--
-- plan() runs as superuser before any SET LOCAL ROLE (runtime roles cannot create temp tables, T17).
SELECT plan(22);

-- ---------------------------------------------------------------------------
-- Live behavioral probes (executed dynamically only once all three tables exist)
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
  v_token_outsider text;
  v_proj_a uuid := '00000000-0000-7000-8000-00000043b001'::uuid;
  v_proj_a2 uuid := '00000000-0000-7000-8000-00000043b002'::uuid;
  v_proj_tpl uuid := '00000000-0000-7000-8000-00000043b003'::uuid;
  v_proj_b uuid := '00000000-0000-7000-8000-00000043b004'::uuid;
  v_exp_a2 uuid := '00000000-0000-7000-8000-00000043b005'::uuid;
  v_exp_b uuid := '00000000-0000-7000-8000-00000043b006'::uuid;
  v_asset_a1 uuid := '00000000-0000-7000-8000-00000043b010'::uuid;
  v_asset_a2 uuid := '00000000-0000-7000-8000-00000043b011'::uuid;
  v_asset_b uuid := '00000000-0000-7000-8000-00000043b012'::uuid;
  v_checkout_a uuid := '00000000-0000-7000-8000-00000043b013'::uuid;
  v_photo_a uuid := '00000000-0000-7000-8000-00000043b014'::uuid;
  v_sha text := pg_catalog.repeat('a', 64);
  v_cnt bigint;
  v_cnt_asset bigint;
  v_cnt_checkout bigint;
  v_cnt_photo bigint;
  v_rows bigint;
  v_ok boolean;
  v_asset_checks_ok boolean := true;
  v_checkout_checks_ok boolean := true;
  v_photo_checks_ok boolean := true;
  v_fk_isolation_ok boolean := true;
  v_active_unique_ok boolean := true;
  v_timestamp_checks_ok boolean := true;
  v_template_guard_ok boolean := true;
  v_no_ctx_ok boolean := false;
  v_cross_tenant_ok boolean := false;
  v_owner_control_ok boolean := false;
  v_private_outsider_ok boolean := false;
BEGIN
  IF pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN
    RETURN;
  END IF;

  -- Seed two orgs, owner/member/outsider in Org A, owner in Org B.
  v_user_a := ludy_kernel.identity_upsert('pgtap', 'w43b-a', 'w43b-a@example.test', 'W43B Owner A');
  v_user_member := ludy_kernel.identity_upsert('pgtap', 'w43b-mem', 'w43b-mem@example.test', 'W43B Member A');
  v_user_outsider := ludy_kernel.identity_upsert('pgtap', 'w43b-out', 'w43b-out@example.test', 'W43B Outsider A');
  v_user_b := ludy_kernel.identity_upsert('pgtap', 'w43b-b', 'w43b-b@example.test', 'W43B Owner B');

  v_org_a := ludy_kernel.create_or_replay_org(v_user_a, 'pgtap-w43b-a', 'W43B Org A', NULL::text);
  v_org_b := ludy_kernel.create_or_replay_org(v_user_b, 'pgtap-w43b-b', 'W43B Org B', NULL::text);

  INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
  VALUES
    (v_org_a, v_user_member, 'member'),
    (v_org_a, v_user_outsider, 'member');

  INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
  VALUES
    (v_org_a, v_proj_a, 'W43B Private Project A', v_user_a, 'private', 'active', false),
    (v_org_a, v_proj_a2, 'W43B Org Project A2', v_user_a, 'org', 'active', false),
    (v_org_a, v_proj_tpl, 'W43B Template Project', v_user_a, 'org', 'active', true),
    (v_org_b, v_proj_b, 'W43B Project B', v_user_b, 'org', 'active', false);

  INSERT INTO ludy_projects.project_member (org_id, id, project_id, user_id)
  VALUES
    (v_org_a, '00000000-0000-7000-8000-00000043b021'::uuid, v_proj_a, v_user_a),
    (v_org_a, '00000000-0000-7000-8000-00000043b022'::uuid, v_proj_a, v_user_member);

  INSERT INTO ludy_projects.project_expense (
    org_id, id, project_id, category, title, vendor_name, incurred_on, amount, currency, billable, note, created_by
  ) VALUES
    (v_org_a, v_exp_a2, v_proj_a2, 'equipment', 'W43B Org Project A2 Expense', 'Vendor A', DATE '2026-12-24', '500000.0000', 'VND', false, '', v_user_a),
    (v_org_b, v_exp_b, v_proj_b, 'equipment', 'W43B Org B Expense', 'Vendor B', DATE '2026-12-24', '500000.0000', 'VND', false, '', v_user_b);

  -- Seed valid baseline rows in Org A (assets + active checkout on private project + photo) and Org B (asset)
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_equipment_assets (
      org_id, id, code, name, category, ownership_kind, serial_number, vendor_name,
      daily_rental_rate, currency, status, notes, created_by
    ) VALUES
      ($1, $2, 'EQ-001', 'Excavator A1', 'machinery', 'owned', 'SN-A1', 'Komatsu', '1200000.00', 'VND', 'checked_out', '', $5),
      ($1, $3, 'EQ-002', 'Laser Level A2', 'measuring', 'rented', 'SN-A2', 'Leica', '350000.00', 'VND', 'available', '', $5),
      ($4, $6, 'EQ-B01', 'Generator B1', 'machinery', 'owned', 'SN-B1', 'Honda', '900000.00', 'VND', 'available', '', $7)
  $sql$ USING v_org_a, v_asset_a1, v_asset_a2, v_org_b, v_user_a, v_asset_b, v_user_b;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_equipment_checkouts (
      org_id, id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name,
      checked_out_at, expected_return_date, checkout_condition, daily_rental_rate, currency,
      rental_days, rental_total, checkout_note, return_note, tainted, created_by
    ) VALUES (
      $1, $2, $3, $4, 'EQC-001', 'checked_out', $5, 'Site Lead A',
      TIMESTAMPTZ '2026-12-24T08:00:00Z', DATE '2026-12-28', 'good', '1200000.00', 'VND',
      0, '0.00', 'Baseline checkout', '', false, $6
    )
  $sql$ USING v_org_a, v_checkout_a, v_asset_a1, v_proj_a, v_user_member, v_user_a;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_equipment_photos (
      org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
    ) VALUES (
      $1, $2, $3, $4, 'checkout', 'projects/' || $1::text || '/' || $2::text, 'checkout.jpg', 'image/jpeg', 2048, $5, 'Baseline photo', $6
    )
  $sql$ USING v_org_a, v_photo_a, v_proj_a, v_checkout_a, v_sha, v_user_a;

  -- Probe P2.2: project_equipment_assets domain CHECKs and unique (org_id, code)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-BAD-CAT', 'Bad Cat', 'heavy_crane', 'owned', '', '', '0.00', 'VND', 'available', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-BAD-OWN', 'Bad Own', 'machinery', 'leased', '', '', '0.00', 'VND', 'available', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-BAD-ST', 'Bad St', 'machinery', 'owned', '', '', '0.00', 'VND', 'broken', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-BAD-RATE', 'Bad Rate', 'machinery', 'rented', '', '', '-1.00', 'VND', 'available', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-BAD-CUR', 'Bad Cur', 'machinery', 'owned', '', '', '0.00', 'vnd', 'available', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_assets (
        org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
      ) VALUES ($1, 'EQ-001', 'Dup Code', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)
    $sql$ USING v_org_a, v_user_a;
    v_asset_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Probe P2.3: project_equipment_checkouts domain CHECKs, money bounds, and unique checkout_number
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-ST', 'active', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-COND', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'broken', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-RCOND', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-25T08:00:00Z',
        'good', 'destroyed', '0.00', 'VND', 1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-RATE', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '-10.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-DAYS', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '100.00', 'VND', -1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-TOT', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '100.00', 'VND', 1, '-100.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-BAD-CUR', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '100.00', 'usd', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-001', 'checked_out', 'Dup Number', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_checkout_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Probe P2.4: project_equipment_photos CHECK constraints
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b031'::uuid, $2, $3, 'inspection',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b031', 'bad.jpg', 'image/jpeg', 1024, $4, 'Bad kind', $5
      )
    $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_sha, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b032'::uuid, $2, $3, 'checkout',
        'projects/' || $4::text || '/00000000-0000-7000-8000-00000043b032', 'xorg.jpg', 'image/jpeg', 1024, $5, 'Cross org key', $6
      )
    $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_org_b, v_sha, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b033'::uuid, $2, $3, 'return',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b033', 'zero.jpg', 'image/jpeg', 0, $4, 'Zero size', $5
      )
    $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_sha, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b034'::uuid, $2, $3, 'damage',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b034', 'bad.html', 'text/html', 1024, $4, 'Bad mime', $5
      )
    $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_sha, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b036'::uuid, $2, $3, 'damage',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b036', 'badsha.jpg', 'image/jpeg', 1024, 'not-a-sha256', 'Bad sha256', $4
      )
    $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P2.5: cross-org and cross-project composite FKs (23503)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-XPROJ', 'returned', 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-XASSET', 'returned', 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_b, v_proj_a, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_member_id, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-XCUST', 'returned', $4, 'Hack', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $5)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, expense_id, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-XEXP-ORG', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', 'good', '500000.00', 'VND', 1, '500000.00', $4, '', '', false, $5)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_exp_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, expense_id, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-XEXP-PRJ', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
        'good', 'good', '500000.00', 'VND', 1, '500000.00', $4, '', '', false, $5)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_exp_a2, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_photos (
        org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000043b035'::uuid, $2, $3, 'checkout',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b035', 'xprj.jpg', 'image/jpeg', 1024, $4, 'Cross project checkout', $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_checkout_a, v_sha, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Probe P2.6: single-active-checkout partial unique index rejects concurrent double-booking while permitting historical returned rows
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-DOUBLE', 'checked_out', 'Double Booker', TIMESTAMPTZ '2026-12-24T10:00:00Z',
        'good', '1200000.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a1, v_proj_a2, v_user_a;
    v_active_unique_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-HIST-OK', 'returned', 'Prior Lead', TIMESTAMPTZ '2026-12-10T08:00:00Z', TIMESTAMPTZ '2026-12-12T17:00:00Z',
        'good', 'good', '1200000.00', 'VND', 2, '2400000.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a1, v_proj_a2, v_user_a;
  EXCEPTION WHEN others THEN
    v_active_unique_ok := false;
  END;

  -- Probe P5.1: returned / lost_damaged timestamp and return_condition integrity
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-1', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', NULL,
        'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-2', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-25T08:00:00Z',
        'good', NULL, '0.00', 'VND', 1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-3', 'lost_damaged', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', NULL,
        'good', 'damaged', '0.00', 'VND', 1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-3B', 'lost_damaged', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-25T08:00:00Z',
        'good', NULL, '0.00', 'VND', 1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-4', 'returned', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-23T08:00:00Z',
        'good', 'good', '0.00', 'VND', 1, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-5', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-25T08:00:00Z',
        'good', NULL, '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
        checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TS-6', 'cancelled', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-25T08:00:00Z',
        'good', NULL, '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
    v_timestamp_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P5.2: template-project guard rejects equipment checkouts on template projects (23514)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_equipment_checkouts (
        org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at,
        checkout_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'EQC-TPL', 'checked_out', 'Lead', TIMESTAMPTZ '2026-12-24T08:00:00Z',
        'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
    $sql$ USING v_org_a, v_asset_a2, v_proj_tpl, v_user_a;
    v_template_guard_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Sign context tokens for Org A owner, Org B owner, and Org A private-project outsider.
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
    INTO v_token_outsider
    FROM (
      SELECT 'v1.' || v_user_outsider::text || '.-.' || v_org_a::text || '.aal1.-.' ||
             (pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()))::bigint + 60)::text AS msg
    ) m, ludy_kernel.context_token_key k
   WHERE k.slot = 'current';

  -- Positive control under Org A owner user context
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_assets WHERE org_id = $1'
      INTO v_cnt_asset USING v_org_a;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_checkout USING v_org_a, v_proj_a;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_photos WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_photo USING v_org_a, v_proj_a;
    EXECUTE $sql$UPDATE ludy_projects.project_equipment_checkouts SET checkout_note = 'owner-ok' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_checkout_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_owner_control_ok := (v_cnt_asset = 2 AND v_cnt_checkout = 1 AND v_cnt_photo = 1 AND v_rows = 1);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.1: unsealed ludy_app sees 0 rows across all 3 tables and fails INSERT with RLS 42501
  BEGIN
    SET LOCAL ROLE ludy_app;
    v_ok := true;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_assets' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_checkouts' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_photos' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_assets (
          org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
        ) VALUES ($1, 'EQ-NOCTX', 'NoCtx', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)
      $sql$ USING v_org_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_checkouts (
          org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
          checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
        ) VALUES ($1, $2, $3, 'EQC-NOCTX', 'returned', 'NoCtx', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
          'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
      $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_photos (
          org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000043b036'::uuid, $2, $3, 'checkout',
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b036', 'noctx.jpg', 'image/jpeg', 1024, $4, 'NoCtx', $5
        )
      $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_sha, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    v_no_ctx_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.2: Org B owner cannot SELECT, INSERT, UPDATE, or DELETE Org A rows across all 3 tables
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_b, v_token_b);
    v_ok := true;

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_assets WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_photos WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_assets (
          org_id, code, name, category, ownership_kind, serial_number, vendor_name, daily_rental_rate, currency, status, notes, created_by
        ) VALUES ($1, 'EQ-XINS', 'CrossOrg', 'other', 'owned', '', '', '0.00', 'VND', 'available', '', $2)
      $sql$ USING v_org_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_checkouts (
          org_id, asset_id, project_id, checkout_number, status, custodian_name, checked_out_at, returned_at,
          checkout_condition, return_condition, daily_rental_rate, currency, rental_days, rental_total, checkout_note, return_note, tainted, created_by
        ) VALUES ($1, $2, $3, 'EQC-XINS', 'returned', 'CrossOrg', TIMESTAMPTZ '2026-12-24T08:00:00Z', TIMESTAMPTZ '2026-12-24T09:00:00Z',
          'good', 'good', '0.00', 'VND', 0, '0.00', '', '', false, $4)
      $sql$ USING v_org_a, v_asset_a2, v_proj_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_equipment_photos (
          org_id, id, project_id, checkout_id, kind, storage_key, filename, mime_type, byte_size, sha256, caption, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000043b037'::uuid, $2, $3, 'checkout',
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000043b037', 'xins.jpg', 'image/jpeg', 1024, $4, 'CrossOrg', $5
        )
      $sql$ USING v_org_a, v_proj_a, v_checkout_a, v_sha, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_equipment_assets SET name = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$UPDATE ludy_projects.project_equipment_checkouts SET checkout_note = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$UPDATE ludy_projects.project_equipment_photos SET caption = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_equipment_photos WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$DELETE FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$DELETE FROM ludy_projects.project_equipment_assets WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_cross_tenant_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.3: Org A non-member outsider sees 0 rows of private-project checkouts and photos (project_visibility)
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_outsider);
    v_ok := v_owner_control_ok;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_checkouts WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_equipment_photos WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    v_private_outsider_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('test.w43b_asset_checks_ok', v_asset_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_checkout_checks_ok', v_checkout_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_photo_checks_ok', v_photo_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_fk_isolation_ok', v_fk_isolation_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_active_unique_ok', v_active_unique_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_timestamp_checks_ok', v_timestamp_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_template_guard_ok', v_template_guard_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_no_ctx_ok', v_no_ctx_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_cross_tenant_ok', v_cross_tenant_ok::text, true);
  PERFORM pg_catalog.set_config('test.w43b_private_outsider_ok', v_private_outsider_ok::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Pillar 1: Schema, Tenancy, RLS, Policies, Composite FKs, Indexes, and search_path (9 tests)
-- ---------------------------------------------------------------------------
SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL
  THEN ok(true, 'P1.1: ludy_projects.project_equipment_assets pending Wave 43B Slice 1')
  ELSE has_table('ludy_projects', 'project_equipment_assets', 'P1.1: ludy_projects.project_equipment_assets exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL
  THEN ok(true, 'P1.2: ludy_projects.project_equipment_checkouts pending Wave 43B Slice 1')
  ELSE has_table('ludy_projects', 'project_equipment_checkouts', 'P1.2: ludy_projects.project_equipment_checkouts exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL
  THEN ok(true, 'P1.3: ludy_projects.project_equipment_photos pending Wave 43B Slice 1')
  ELSE has_table('ludy_projects', 'project_equipment_photos', 'P1.3: ludy_projects.project_equipment_photos exists')
END;

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_equipment_assets',
          'ludy_projects.project_equipment_checkouts',
          'ludy_projects.project_equipment_photos'
        ]) AS t(name)
       WHERE pg_catalog.to_regclass(t.name) IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = pg_catalog.to_regclass(t.name)
              AND a.attname = 'org_id'
              AND a.attnotnull
              AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype
              AND NOT a.attisdropped
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint p
            WHERE p.conrelid = pg_catalog.to_regclass(t.name)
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
            WHERE c.oid = pg_catalog.to_regclass(t.name)
              AND pg_catalog.pg_has_role(r.oid, c.relowner, 'MEMBER')
         )
    ) = 3
  ) END,
  'P1.4: all three Wave 43B tables have NOT NULL uuid org_id, PRIMARY KEY (org_id, id), and non-runtime owner'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_equipment_assets',
          'ludy_projects.project_equipment_checkouts',
          'ludy_projects.project_equipment_photos'
        ]) AS t(name)
       WHERE pg_catalog.to_regclass(t.name) IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_class c
            WHERE c.oid = pg_catalog.to_regclass(t.name)
              AND c.relrowsecurity
              AND c.relforcerowsecurity
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_trigger tg
            WHERE tg.tgrelid = pg_catalog.to_regclass(t.name)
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
    ) = 3
  ) END,
  'P1.5: all three Wave 43B tables enable + force RLS and install unconditional agent_write_guard trigger'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_equipment_assets',
          'project_equipment_checkouts',
          'project_equipment_photos'
        ]) AS t(name)
       WHERE pg_catalog.to_regclass('ludy_projects.' || t.name) IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.policyname = 'tenant_isolation' AND p.permissive = 'PERMISSIVE' AND p.cmd = 'ALL'
              AND 'ludy_tenant' = ANY(p.roles)
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.policyname = 'briefing_sealed_closed' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
              AND 'ludy_tenant' = ANY(p.roles)
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'SELECT'
              AND 'ludy_tenant' = ANY(p.roles)
              AND p.qual LIKE '%ctx_actor_type%'
         )
         AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'SELECT')
         AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'INSERT')
         AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'UPDATE')
         AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'DELETE')
         AND NOT pg_catalog.has_table_privilege(
           'public',
           pg_catalog.to_regclass('ludy_projects.' || t.name),
           'SELECT, INSERT, UPDATE, DELETE'
         )
         AND (
           NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon')
           OR NOT pg_catalog.has_table_privilege('anon', pg_catalog.to_regclass('ludy_projects.' || t.name), 'SELECT, INSERT, UPDATE, DELETE')
         )
         AND (
           NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated')
           OR NOT pg_catalog.has_table_privilege('authenticated', pg_catalog.to_regclass('ludy_projects.' || t.name), 'SELECT, INSERT, UPDATE, DELETE')
         )
    ) = 3
    AND (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_equipment_checkouts',
          'project_equipment_photos'
        ]) AS t(name)
       WHERE EXISTS (
         SELECT 1 FROM pg_catalog.pg_policies p
          WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
            AND p.policyname = 'project_visibility' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
            AND 'ludy_tenant' = ANY(p.roles)
            AND p.qual LIKE '%project_visible%' AND p.with_check LIKE '%project_visible%'
       )
    ) = 2
  ) END,
  'P1.6: all three tables enforce tenant_isolation, RESTRICTIVE briefing/select policies, project_visibility on checkouts and photos, ludy_tenant CRUD grants, and PUBLIC/anon/authenticated revokes'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_assets')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'asset_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_kernel.tenant_member')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'custodian_member_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_expense')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'expense_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'checkout_id']::text[]
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
        JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
       WHERE co.conrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_equipment_assets'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
       )
         AND co.contype = 'f'
         AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
       WHERE co.conrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_equipment_assets'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
       )
         AND co.contype = 'f'
         AND co.confrelid <> pg_catalog.to_regclass('ludy_kernel.tenant')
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
                OR EXISTS (
                  SELECT 1
                    FROM pg_catalog.unnest(co.conkey) AS fk_attnum
                    JOIN pg_catalog.pg_attribute fk_a
                      ON fk_a.attrelid = co.conrelid AND fk_a.attnum = fk_attnum
                   WHERE NOT fk_a.attnotnull
                     AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
                       pg_catalog.quote_ident(fk_a.attname) || ' IS NOT NULL',
                       '(' || pg_catalog.quote_ident(fk_a.attname) || ' IS NOT NULL)'
                     )
                )
              )
              AND (SELECT pg_catalog.array_agg(k ORDER BY k) FROM pg_catalog.unnest(co.conkey) AS k)
                = (
                    SELECT pg_catalog.array_agg(u.k ORDER BY u.k)
                      FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(k, ord)
                     WHERE u.ord <= pg_catalog.cardinality(co.conkey)
                  )
         )
    )
  ) END,
  'P1.7: composite same-org FKs, zero cross-module FKs, and G3 covering btree composite FK indexes hold across all three tables'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_index i
       WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts')
         AND i.indisunique
         AND i.indisvalid
         AND i.indisready
         AND i.indnkeyatts = 2
         AND i.indpred IS NOT NULL
         AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
           '(status = ''checked_out''::text)',
           'status = ''checked_out''::text'
         )
         AND ARRAY(
               SELECT a.attname::text
                 FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
                WHERE u.ord <= i.indnkeyatts
                ORDER BY u.ord
             ) = ARRAY['org_id', 'asset_id']::text[]
    )
  ) END,
  'P1.8: project_equipment_checkouts carries partial unique index on (org_id, asset_id) WHERE status = checked_out'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
       WHERE tg.tgrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_equipment_assets'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
       )
         AND NOT tg.tgisinternal
         AND (
           p.proconfig IS NULL
           OR NOT ('search_path=pg_catalog, pg_temp' = ANY(p.proconfig))
           OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
         )
    )
  ) END,
  'P1.9: every trigger/helper function attached to Wave 43B tables pins search_path = pg_catalog, pg_temp and revokes PUBLIC execute'
);

-- ---------------------------------------------------------------------------
-- Pillar 2: Check Constraints, Money Bounds, Uniqueness, FK Rejection, and Active-Checkout Uniqueness (6 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_equipment_assets'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts'),
         pg_catalog.to_regclass('ludy_projects.project_equipment_photos')
       )
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND a.atttypid IN (
           'pg_catalog.float4'::pg_catalog.regtype,
           'pg_catalog.float8'::pg_catalog.regtype,
           'pg_catalog.money'::pg_catalog.regtype,
           'pg_catalog.timestamp'::pg_catalog.regtype
         )
    )
    AND (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.pg_attribute a
       WHERE (
               (a.attrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_assets') AND a.attname = 'daily_rental_rate')
               OR (a.attrelid = pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') AND a.attname IN ('daily_rental_rate', 'rental_total'))
             )
         AND NOT a.attisdropped
         AND pg_catalog.format_type(a.atttypid, a.atttypmod) = 'numeric(18,2)'
    ) = 3
  ) END,
  'P2.1: Wave 43B tables contain zero float/money/naive-timestamp columns and use numeric(18,2) for daily_rental_rate and rental_total'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_asset_checks_ok', true) = 'true' END,
  'P2.2: project_equipment_assets enforces category, ownership_kind, status, non-negative daily_rental_rate, 3-letter uppercase currency, and unique (org_id, code)'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_checkout_checks_ok', true) = 'true' END,
  'P2.3: project_equipment_checkouts enforces status, conditions, non-negative money/days bounds, currency, and unique checkout_number'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_photo_checks_ok', true) = 'true' END,
  'P2.4: project_equipment_photos enforces kind, tenant-scoped storage_key, positive byte_size, image mime_type, and sha256 format'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_fk_isolation_ok', true) = 'true' END,
  'P2.5: composite FKs reject cross-org and cross-project project_id, asset_id, custodian_member_id, expense_id, and checkout_id references'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_active_unique_ok', true) = 'true' END,
  'P2.6: partial unique active-checkout index blocks double-booking the same asset while permitting historical returned checkouts'
);

-- ---------------------------------------------------------------------------
-- Pillar 3: Cross-Tenant Isolation and Private-Project Visibility (3 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_no_ctx_ok', true) = 'true' END,
  'P3.1: unsealed ludy_app sees 0 Wave 43B rows and fails INSERT with RLS 42501'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_cross_tenant_ok', true) = 'true' END,
  'P3.2: Org B cannot SELECT, INSERT, UPDATE, or DELETE Org A equipment assets, checkouts, or photos'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_private_outsider_ok', true) = 'true' END,
  'P3.3: Org A owner reads/updates private-project rows while non-member outsider sees 0 private-project checkouts and photos (project_visibility)'
);

-- ---------------------------------------------------------------------------
-- Pillar 4: ludy_kernel.org_purge Coverage & Deletion Order (1 test)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NOT NULL
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_photos'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_checkouts'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_assets'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_photos'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_checkouts'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_checkouts'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_assets'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_checkouts'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_expense'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_checkouts'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_equipment_photos'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
  ) END,
  'P4.1: ludy_kernel.org_purge deletes project_equipment_photos ahead of project_equipment_checkouts and deletes checkouts ahead of project_equipment_assets, project_expense, and project'
);

-- ---------------------------------------------------------------------------
-- Pillar 5: Returned/Lost-Damaged Timestamps, Template Guard, and Agent Isolation (3 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_timestamp_checks_ok', true) = 'true' END,
  'P5.1: project_equipment_checkouts enforces returned/lost_damaged timestamp and return_condition integrity'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w43b_template_guard_ok', true) = 'true' END,
  'P5.2: template-project guard rejects equipment checkouts on template projects'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_equipment_assets') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_checkouts') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_equipment_photos') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_equipment_assets',
          'project_equipment_checkouts',
          'project_equipment_photos'
        ]) AS t(name)
       WHERE EXISTS (
         SELECT 1
           FROM pg_catalog.pg_policies p
          WHERE p.schemaname = 'ludy_projects'
            AND p.tablename = t.name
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
            WHERE mvt.table_name = 'ludy_projects.' || t.name
         )
    ) = 3
  ) END,
  'P5.3: all three Wave 43B tables are closed to agent reads and excluded from member_vy_table allowlist'
);

SELECT * FROM finish();
