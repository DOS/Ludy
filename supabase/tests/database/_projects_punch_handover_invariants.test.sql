-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP security and data-integrity invariants for Projects Wave 42B Step 0 (#12626):
-- Project Punch List / Snag List & Client Handover Sign-Off
-- (`ludy_projects.project_punch_items`, `ludy_projects.project_punch_item_photos`,
-- and `ludy_projects.project_handovers`).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
--
-- Two-step pre-registration:
--   - Before Slice 1 creates the three tables, each assertion checks whether all three
--     `to_regclass(...)` lookups are NULL and short-circuits to `true` (or `ok(true, ...)`)
--     WITHOUT using pgTAP SKIP/TODO (the pgTAP gate runner fails on SKIP and TODO).
--   - If only a subset of the three tables exists, every assertion fails loudly.
--   - As soon as Slice 1 creates all three tables, all 22 catalog, constraint, RLS, index,
--     search_path, org_purge, immutability, and agent-isolation invariants enforce strictly.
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
  v_token_member text;
  v_token_outsider text;
  v_proj_a uuid := '00000000-0000-7000-8000-00000042b001'::uuid;
  v_proj_a2 uuid := '00000000-0000-7000-8000-00000042b002'::uuid;
  v_proj_tpl uuid := '00000000-0000-7000-8000-00000042b003'::uuid;
  v_proj_b uuid := '00000000-0000-7000-8000-00000042b004'::uuid;
  v_sub_b uuid := '00000000-0000-7000-8000-00000042b005'::uuid;
  v_punch_a uuid := '00000000-0000-7000-8000-00000042b010'::uuid;
  v_photo_a uuid := '00000000-0000-7000-8000-00000042b011'::uuid;
  v_handover_draft uuid := '00000000-0000-7000-8000-00000042b012'::uuid;
  v_handover_signed uuid := '00000000-0000-7000-8000-00000042b013'::uuid;
  v_cnt bigint;
  v_cnt_punch bigint;
  v_cnt_photo bigint;
  v_rows bigint;
  v_ok boolean;
  v_punch_checks_ok boolean := true;
  v_photo_checks_ok boolean := true;
  v_handover_checks_ok boolean := true;
  v_fk_isolation_ok boolean := true;
  v_template_guard_ok boolean := true;
  v_verify_checks_ok boolean := true;
  v_signed_immut_ok boolean := true;
  v_signed_probe_done boolean := false;
  v_no_ctx_ok boolean := false;
  v_cross_tenant_ok boolean := false;
  v_owner_control_ok boolean := false;
  v_non_manager_rls_ok boolean := false;
  v_private_outsider_ok boolean := false;
  v_idx integer;
BEGIN
  IF pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN
    RETURN;
  END IF;

  -- Seed two orgs, owner/member/outsider in Org A, owner in Org B.
  v_user_a := ludy_kernel.identity_upsert('pgtap', 'w42b-a', 'w42b-a@example.test', 'W42B Owner A');
  v_user_member := ludy_kernel.identity_upsert('pgtap', 'w42b-mem', 'w42b-mem@example.test', 'W42B Member A');
  v_user_outsider := ludy_kernel.identity_upsert('pgtap', 'w42b-out', 'w42b-out@example.test', 'W42B Outsider A');
  v_user_b := ludy_kernel.identity_upsert('pgtap', 'w42b-b', 'w42b-b@example.test', 'W42B Owner B');

  v_org_a := ludy_kernel.create_or_replay_org(v_user_a, 'pgtap-w42b-a', 'W42B Org A', NULL::text);
  v_org_b := ludy_kernel.create_or_replay_org(v_user_b, 'pgtap-w42b-b', 'W42B Org B', NULL::text);

  INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
  VALUES
    (v_org_a, v_user_member, 'member'),
    (v_org_a, v_user_outsider, 'member');

  INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
  VALUES
    (v_org_a, v_proj_a, 'W42B Private Project A', v_user_a, 'private', 'active', false),
    (v_org_a, v_proj_a2, 'W42B Org Project A2', v_user_a, 'org', 'active', false),
    (v_org_a, v_proj_tpl, 'W42B Template Project', v_user_a, 'org', 'active', true),
    (v_org_b, v_proj_b, 'W42B Project B', v_user_b, 'org', 'active', false);

  INSERT INTO ludy_projects.project_member (org_id, id, project_id, user_id)
  VALUES
    (v_org_a, '00000000-0000-7000-8000-00000042b021'::uuid, v_proj_a, v_user_a),
    (v_org_a, '00000000-0000-7000-8000-00000042b022'::uuid, v_proj_a, v_user_member);

  INSERT INTO ludy_projects.project_subcontract (
    org_id, id, project_id, code, vendor_name, vendor_contact, title, scope_summary,
    contract_amount, currency, retention_percent, status, created_by
  ) VALUES (
    v_org_b, v_sub_b, v_proj_b, 'SUB-B42B', 'Sub B', '', 'Subcontract B', '',
    '10000000.00', 'VND', '5.00', 'active', v_user_b
  );

  -- Seed valid baseline rows in Org A private project
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_punch_items (
      org_id, id, project_id, code, title, description, location, severity, status,
      resolution_note, tainted, created_by
    ) VALUES (
      $1, $2, $3, 'PL-001', 'Wall crack L1', 'Hairline crack', 'Lobby L1', 'critical', 'open',
      '', false, $4
    )
  $sql$ USING v_org_a, v_punch_a, v_proj_a, v_user_a;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_punch_item_photos (
      org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by
    ) VALUES (
      $1, $2, $3, $4, 'before', 'projects/' || $1::text || '/' || $2::text, 'Before photo', $5
    )
  $sql$ USING v_org_a, v_photo_a, v_proj_a, v_punch_a, v_user_a;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_handovers (
      org_id, id, project_id, handover_number, title, handover_date, status,
      scope_summary, client_name, client_contact, portal_visible, created_by
    ) VALUES (
      $1, $2, $3, 'HO-001', 'Draft Handover', DATE '2026-12-25', 'draft',
      'Initial scope', 'Client A', 'client@example.test', false, $4
    )
  $sql$ USING v_org_a, v_handover_draft, v_proj_a, v_user_a;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_handovers (
      org_id, id, project_id, handover_number, title, handover_date, status,
      scope_summary, client_name, client_contact, signed_by_client_name, signed_at,
      portal_visible, created_by
    ) VALUES (
      $1, $2, $3, 'HO-002', 'Signed Handover', DATE '2026-12-25', 'signed',
      'Signed scope', 'Client A', 'client@example.test', 'Nguyen Van Khach', pg_catalog.now(),
      true, $4
    )
  $sql$ USING v_org_a, v_handover_signed, v_proj_a, v_user_a;

  -- Probe P2.2: punch_items severity, status, and unique (org_id, project_id, code)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-BAD-1', 'Bad sev', '', '', 'urgent', 'open', '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_punch_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-BAD-2', 'Bad status', '', '', 'major', 'closed', '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_punch_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-001', 'Dup code', '', '', 'minor', 'open', '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_punch_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Probe P2.3: photo kind check
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_item_photos (
        org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000042b031'::uuid, $2, $3, 'progress',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000042b031', 'Bad kind', $4
      )
    $sql$ USING v_org_a, v_proj_a, v_punch_a, v_user_a;
    v_photo_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P2.4: handover status check and unique (org_id, project_id, handover_number)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_handovers (
        org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
      ) VALUES ($1, $2, 'HO-BAD-1', 'Bad status', DATE '2026-12-25', 'approved', '', 'Client', '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_handover_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_handovers (
        org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
      ) VALUES ($1, $2, 'HO-001', 'Dup number', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_handover_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Probe P2.5: cross-org / cross-project composite FKs (23503)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-XORG', 'Cross org proj', '', '', 'minor', 'open', '', false, $3)
    $sql$ USING v_org_a, v_proj_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, subcontract_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, $3, 'PL-XSUB', 'Cross org sub', '', '', 'minor', 'open', '', false, $4)
    $sql$ USING v_org_a, v_proj_a, v_sub_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_item_photos (
        org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000042b032'::uuid, $2, $3, 'before',
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000042b032', 'Cross project punch', $4
      )
    $sql$ USING v_org_a, v_proj_a2, v_punch_a, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_handovers (
        org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
      ) VALUES ($1, $2, 'HO-XORG', 'Cross org handover', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
    $sql$ USING v_org_a, v_proj_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Probe P2.6: template project guard (23514)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-TPL', 'On template', '', '', 'minor', 'open', '', false, $3)
    $sql$ USING v_org_a, v_proj_tpl, v_user_a;
    v_template_guard_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_handovers (
        org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
      ) VALUES ($1, $2, 'HO-TPL', 'On template', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
    $sql$ USING v_org_a, v_proj_tpl, v_user_a;
    v_template_guard_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P5.1: verification integrity on project_punch_items
  FOR v_idx IN 1..3 LOOP
    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_punch_items (
          org_id, project_id, code, title, description, location, severity, status,
          verified_by, verified_at, resolution_note, tainted, created_by
        ) VALUES ($1, $2, 'PL-VER-' || $3::text, 'Missing verifier', '', '', 'minor', 'verified', $4, $5, '', false, $6)
      $sql$ USING v_org_a, v_proj_a, v_idx,
        CASE WHEN v_idx = 3 THEN v_user_a ELSE NULL::uuid END,
        CASE WHEN v_idx = 2 THEN pg_catalog.now() ELSE NULL::timestamptz END,
        v_user_a;
      v_verify_checks_ok := false;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_punch_items (
        org_id, project_id, code, title, description, location, severity, status,
        verified_by, verified_at, resolution_note, tainted, created_by
      ) VALUES ($1, $2, 'PL-PREVER', 'Premature verifier', '', '', 'minor', 'open', $3, pg_catalog.now(), '', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_verify_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P5.2a: signed handover CHECK constraints (missing signer/signed_at, blank signer, premature signed_at)
  FOR v_idx IN 1..4 LOOP
    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_handovers (
          org_id, project_id, handover_number, title, handover_date, status,
          scope_summary, client_name, client_contact, signed_by_client_name, signed_at, portal_visible, created_by
        ) VALUES ($1, $2, 'HO-SIG-' || $3::text, 'Bad signed', DATE '2026-12-25', 'signed',
          '', 'Client', '', $4, $5, false, $6)
      $sql$ USING v_org_a, v_proj_a, v_idx,
        CASE v_idx WHEN 1 THEN NULL::text WHEN 2 THEN NULL::text WHEN 3 THEN '   ' ELSE 'Signer' END,
        CASE v_idx WHEN 1 THEN NULL::timestamptz WHEN 4 THEN NULL::timestamptz ELSE pg_catalog.now() END,
        v_user_a;
      v_signed_immut_ok := false;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_handovers (
        org_id, project_id, handover_number, title, handover_date, status,
        scope_summary, client_name, client_contact, signed_at, portal_visible, created_by
      ) VALUES ($1, $2, 'HO-PRESIG', 'Premature signed_at', DATE '2026-12-25', 'ready', '', 'Client', '', pg_catalog.now(), false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_signed_immut_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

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

  -- Positive control + P5.2b signed handover immutability under Org A owner user context
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_items WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_punch USING v_org_a, v_proj_a;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_item_photos WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_photo USING v_org_a, v_proj_a;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_handovers WHERE org_id = $1'
      INTO v_cnt USING v_org_a;
    EXECUTE $sql$UPDATE ludy_projects.project_handovers SET scope_summary = 'owner-ok' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_handover_draft;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_owner_control_ok := (v_cnt_punch = 1 AND v_cnt_photo = 1 AND v_cnt = 2 AND v_rows = 1);

    -- Signed handover UPDATE tamper probes must fail with 42501 or 23514 across all critical fields
    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET title = 'Tampered' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET signed_by_client_name = 'Forged' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET signed_at = pg_catalog.now() - interval '7 days' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET handover_date = DATE '2026-12-01' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET client_name = 'Forged Client' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET handover_number = 'HO-FORGED-1' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET project_id = $3 WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed, v_proj_a2;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    -- Signed handover revert to draft must fail (42501 or 23514)
    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_handovers SET status = 'draft', signed_at = NULL WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    -- Signed handover DELETE in user context must fail (42501 or 23514)
    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_handover_signed;
      v_signed_immut_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    v_signed_probe_done := true;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;
  v_signed_immut_ok := v_signed_immut_ok AND v_signed_probe_done;

  -- Probe P3.1: unsealed ludy_app sees 0 rows across all 3 tables and fails INSERT with RLS 42501
  BEGIN
    SET LOCAL ROLE ludy_app;
    v_ok := true;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_items' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_item_photos' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_handovers' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_punch_items (
          org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
        ) VALUES ($1, $2, 'PL-NOCTX', 'NoCtx', '', '', 'minor', 'open', '', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_punch_item_photos (
          org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000042b034'::uuid, $2, $3, 'before',
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000042b034', 'NoCtx', $4
        )
      $sql$ USING v_org_a, v_proj_a, v_punch_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_handovers (
          org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
        ) VALUES ($1, $2, 'HO-NOCTX', 'NoCtx', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_a;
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

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_items WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_item_photos WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_handovers WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_punch_items (
          org_id, project_id, code, title, description, location, severity, status, resolution_note, tainted, created_by
        ) VALUES ($1, $2, 'PL-XINS', 'CrossOrg', '', '', 'minor', 'open', '', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_punch_item_photos (
          org_id, id, project_id, punch_item_id, kind, storage_key, caption, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000042b033'::uuid, $2, $3, 'before',
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000042b033', 'CrossOrg', $4
        )
      $sql$ USING v_org_a, v_proj_a, v_punch_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_handovers (
          org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
        ) VALUES ($1, $2, 'HO-XINS', 'CrossOrg', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_punch_items SET title = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$UPDATE ludy_projects.project_punch_item_photos SET caption = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$UPDATE ludy_projects.project_handovers SET title = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_punch_item_photos WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$DELETE FROM ludy_projects.project_punch_items WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$DELETE FROM ludy_projects.project_handovers WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_cross_tenant_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.3: Org A non-manager member CAN SELECT private project handovers, but receives RLS refusal on INSERT/UPDATE/DELETE
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_member);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_handovers WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    v_ok := (v_cnt = 2);

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_handovers (
          org_id, project_id, handover_number, title, handover_date, status, scope_summary, client_name, client_contact, portal_visible, created_by
        ) VALUES ($1, $2, 'HO-MEM', 'MemberBypass', DATE '2026-12-25', 'draft', '', 'Client', '', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_member;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_handovers SET scope_summary = 'bypass' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_handover_draft;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_handovers WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_handover_draft;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_non_manager_rls_ok := (v_owner_control_ok AND v_ok);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.4: Org A non-member outsider sees 0 rows of private project across all 3 tables
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_outsider);
    v_ok := v_owner_control_ok;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_items WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_punch_item_photos WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_handovers WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    v_private_outsider_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('test.w42b_punch_checks_ok', v_punch_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_photo_checks_ok', v_photo_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_handover_checks_ok', v_handover_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_fk_isolation_ok', v_fk_isolation_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_template_guard_ok', v_template_guard_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_verify_checks_ok', v_verify_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_signed_immut_ok', v_signed_immut_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_no_ctx_ok', v_no_ctx_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_cross_tenant_ok', v_cross_tenant_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_non_manager_rls_ok', v_non_manager_rls_ok::text, true);
  PERFORM pg_catalog.set_config('test.w42b_private_outsider_ok', v_private_outsider_ok::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Pillar 1: Schema, Tenancy, RLS, Policies, Composite FKs, Indexes, and search_path (8 tests)
-- ---------------------------------------------------------------------------
SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL
  THEN ok(true, 'P1.1: ludy_projects.project_punch_items pending Wave 42B Slice 1')
  ELSE has_table('ludy_projects', 'project_punch_items', 'P1.1: ludy_projects.project_punch_items exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL
  THEN ok(true, 'P1.2: ludy_projects.project_punch_item_photos pending Wave 42B Slice 1')
  ELSE has_table('ludy_projects', 'project_punch_item_photos', 'P1.2: ludy_projects.project_punch_item_photos exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL
  THEN ok(true, 'P1.3: ludy_projects.project_handovers pending Wave 42B Slice 1')
  ELSE has_table('ludy_projects', 'project_handovers', 'P1.3: ludy_projects.project_handovers exists')
END;

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_punch_items',
          'ludy_projects.project_punch_item_photos',
          'ludy_projects.project_handovers'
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
  'P1.4: all three Wave 42B tables have NOT NULL uuid org_id, PRIMARY KEY (org_id, id), and non-runtime owner'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_punch_items',
          'ludy_projects.project_punch_item_photos',
          'ludy_projects.project_handovers'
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
  'P1.5: all three Wave 42B tables enable + force RLS and install unconditional agent_write_guard trigger'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_punch_items',
          'project_punch_item_photos',
          'project_handovers'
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
              AND p.policyname = 'project_visibility' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
              AND 'ludy_tenant' = ANY(p.roles)
              AND p.qual LIKE '%project_visible%' AND p.with_check LIKE '%project_visible%'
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
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_handovers'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'INSERT'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.with_check LIKE '%project_owner_write_allowed%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_handovers'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'UPDATE'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%project_owner_write_allowed%'
         AND p.with_check LIKE '%project_owner_write_allowed%'
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
       WHERE p.schemaname = 'ludy_projects' AND p.tablename = 'project_handovers'
         AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'DELETE'
         AND 'ludy_tenant' = ANY(p.roles)
         AND p.qual LIKE '%project_owner_write_allowed%'
    )
  ) END,
  'P1.6: all three tables enforce tenant_isolation, RESTRICTIVE visibility/briefing/select policies, manager-only handover writes, ludy_tenant CRUD grants, and PUBLIC/anon/authenticated revokes'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_items')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_items')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_subcontract')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'subcontract_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_items')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_task')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'task_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_items')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_kernel.tenant_member')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'assignee_member_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_item_photos')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_punch_item_photos')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_punch_items')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'punch_item_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_handovers')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
        JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_handovers')
         AND co.contype = 'f'
         AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
       WHERE co.conrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_punch_items'),
         pg_catalog.to_regclass('ludy_projects.project_punch_item_photos'),
         pg_catalog.to_regclass('ludy_projects.project_handovers')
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
  'P1.7: composite same-org FKs, zero cross-module FKs to ludy_sign, and G3 covering btree composite FK indexes hold across all three tables'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
       WHERE tg.tgrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_punch_items'),
         pg_catalog.to_regclass('ludy_projects.project_punch_item_photos'),
         pg_catalog.to_regclass('ludy_projects.project_handovers')
       )
         AND NOT tg.tgisinternal
         AND (
           p.proconfig IS NULL
           OR NOT ('search_path=pg_catalog, pg_temp' = ANY(p.proconfig))
           OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
         )
    )
  ) END,
  'P1.8: every trigger/helper function attached to Wave 42B tables pins search_path = pg_catalog, pg_temp and revokes PUBLIC execute'
);

-- ---------------------------------------------------------------------------
-- Pillar 2: Check Constraints, Uniqueness, Cross-Org FK Rejection, and Types (6 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_punch_items'),
         pg_catalog.to_regclass('ludy_projects.project_punch_item_photos'),
         pg_catalog.to_regclass('ludy_projects.project_handovers')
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
  ) END,
  'P2.1: Wave 42B tables contain zero float4, float8, money, or naive timestamp columns'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_punch_checks_ok', true) = 'true' END,
  'P2.2: project_punch_items enforces severity, status, and unique (org_id, project_id, code)'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_photo_checks_ok', true) = 'true' END,
  'P2.3: project_punch_item_photos enforces kind in before, after, or verification'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_handover_checks_ok', true) = 'true' END,
  'P2.4: project_handovers enforces status domain and unique (org_id, project_id, handover_number)'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_fk_isolation_ok', true) = 'true' END,
  'P2.5: composite FKs reject cross-org and cross-project project_id, subcontract_id, and punch_item_id references'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_template_guard_ok', true) = 'true' END,
  'P2.6: template-project guard rejects punch items and handovers on template projects'
);

-- ---------------------------------------------------------------------------
-- Pillar 3: Cross-Tenant Isolation, Private-Project Visibility, and Handover RLS (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_no_ctx_ok', true) = 'true' END,
  'P3.1: unsealed ludy_app sees 0 Wave 42B rows and fails INSERT with RLS 42501'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_cross_tenant_ok', true) = 'true' END,
  'P3.2: Org B cannot SELECT, INSERT, UPDATE, or DELETE Org A punch items, photos, or handovers'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_non_manager_rls_ok', true) = 'true' END,
  'P3.3: Org A owner can SELECT/UPDATE draft handovers while non-manager member reads handovers but receives RLS refusal on INSERT/UPDATE/DELETE'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_private_outsider_ok', true) = 'true' END,
  'P3.4: Org A non-member outsider sees 0 rows of private project punch items, photos, and handovers (project_visibility)'
);

-- ---------------------------------------------------------------------------
-- Pillar 4: ludy_kernel.org_purge Coverage & Deletion Order (1 test)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NOT NULL
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_item_photos'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_items'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_handovers'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_item_photos'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_items'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_items'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_subcontract'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_items'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_task'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_punch_items'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_handovers'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
  ) END,
  'P4.1: ludy_kernel.org_purge deletes project_punch_item_photos ahead of project_punch_items and deletes punch items and handovers ahead of subcontract, project_task, and project'
);

-- ---------------------------------------------------------------------------
-- Pillar 5: Verification Integrity, Signed Handover Immutability, and Agent Isolation (3 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_verify_checks_ok', true) = 'true' END,
  'P5.1: project_punch_items enforces verified_by and verified_at integrity across open and verified/waived states'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w42b_signed_immut_ok', true) = 'true' END,
  'P5.2: project_handovers enforces signed_by_client_name/signed_at integrity and blocks direct tenant UPDATE/DELETE on signed handovers'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_punch_items') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_punch_item_photos') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_handovers') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_punch_items',
          'project_punch_item_photos',
          'project_handovers'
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
  'P5.3: all three Wave 42B tables are closed to agent reads and excluded from member_vy_table allowlist'
);

SELECT * FROM finish();
