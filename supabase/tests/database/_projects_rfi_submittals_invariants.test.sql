-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP security and data-integrity invariants for Projects Wave 45B Step 0 (#13133):
-- Project RFI & Submittal Register + Ball-in-Court Client Portal Sign-Off
-- (`ludy_projects.project_rfi_submittal` and `ludy_projects.project_rfi_submittal_entry`).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
--
-- Two-step pre-registration:
--   - Before Slice 1 creates both tables, each assertion checks whether both
--     `to_regclass(...)` lookups are NULL and short-circuits cleanly
--     WITHOUT using pgTAP SKIP/TODO (the pgTAP gate runner fails on SKIP and TODO).
--   - If only one of the two tables exists, every assertion fails loudly.
--   - As soon as Slice 1 creates both tables, all 24 catalog, constraint, RLS,
--     append-only entry integrity, closed/voided immutability, composite FK,
--     template-guard, search_path, org_purge, agent-isolation, and Client Portal
--     visibility/sign-off invariants enforce strictly.
--
-- Note: PG 17 SQL grammar constructs (`COALESCE`, `NULLIF`) are written unqualified
-- (never `pg_catalog.coalesce(...)` / `pg_catalog.nullif(...)`).
--
-- plan() runs as superuser before any SET LOCAL ROLE (runtime roles cannot create temp tables, T17).
SELECT plan(24);

-- ---------------------------------------------------------------------------
-- Live behavioral probes (executed dynamically only once both tables exist)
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
  v_token_member text;
  v_token_outsider text;
  v_token_b text;
  v_proj_priv uuid := '00000000-0000-7000-8000-00000045b001'::uuid;
  v_proj_portal uuid := '00000000-0000-7000-8000-00000045b002'::uuid;
  v_proj_tpl uuid := '00000000-0000-7000-8000-00000045b003'::uuid;
  v_proj_b uuid := '00000000-0000-7000-8000-00000045b004'::uuid;
  v_dwg_priv uuid := '00000000-0000-7000-8000-00000045b005'::uuid;
  v_dwg_b uuid := '00000000-0000-7000-8000-00000045b006'::uuid;
  v_ms_priv uuid := '00000000-0000-7000-8000-00000045b007'::uuid;
  v_ms_b uuid := '00000000-0000-7000-8000-00000045b008'::uuid;
  v_task_b uuid := '00000000-0000-7000-8000-00000045b009'::uuid;
  v_rfi_priv uuid := '00000000-0000-7000-8000-00000045b010'::uuid;
  v_rfi_decide uuid := '00000000-0000-7000-8000-00000045b011'::uuid;
  v_rfi_readonly uuid := '00000000-0000-7000-8000-00000045b012'::uuid;
  v_rfi_hidden uuid := '00000000-0000-7000-8000-00000045b013'::uuid;
  v_rfi_draft uuid := '00000000-0000-7000-8000-00000045b014'::uuid;
  v_rfi_void uuid := '00000000-0000-7000-8000-00000045b015'::uuid;
  v_rfi_closed uuid := '00000000-0000-7000-8000-00000045b016'::uuid;
  v_rfi_b uuid := '00000000-0000-7000-8000-00000045b017'::uuid;
  v_rfi_draft_dec uuid := '00000000-0000-7000-8000-00000045b018'::uuid;
  v_unmasked_draft_inserted boolean := false;
  v_entry_priv uuid := '00000000-0000-7000-8000-00000045b020'::uuid;
  v_entry_pub uuid := '00000000-0000-7000-8000-00000045b021'::uuid;
  v_entry_internal uuid := '00000000-0000-7000-8000-00000045b022'::uuid;
  v_entry_hidden uuid := '00000000-0000-7000-8000-00000045b023'::uuid;
  v_portal_link_id uuid := '00000000-0000-7000-8000-00000045b030'::uuid;
  v_otp_link_id uuid := '00000000-0000-7000-8000-00000045b031'::uuid;
  v_revoked_link_id uuid := '00000000-0000-7000-8000-00000045b032'::uuid;
  v_expired_link_id uuid := '00000000-0000-7000-8000-00000045b033'::uuid;
  v_portal_hash text := pg_catalog.repeat('e', 64);
  v_otp_hash text := pg_catalog.repeat('9', 64);
  v_revoked_hash text := pg_catalog.repeat('b', 64);
  v_expired_hash text := pg_catalog.repeat('d', 64);
  v_email_hash text := pg_catalog.repeat('c', 64);
  v_wrong_email_hash text := pg_catalog.repeat('f', 64);
  v_allowed_email text := 'w45b-client@example.test';
  v_allowed_email_hash text;
  v_hdr_snap_before text;
  v_hdr_snap_after text;
  v_first_decided_at timestamptz;
  v_cnt bigint;
  v_cnt_hdr bigint;
  v_cnt_ent bigint;
  v_rows bigint;
  v_ok boolean;
  v_portal_page jsonb;
  v_portal_text text;
  v_rfi_text text;
  v_decide_out jsonb;
  v_header_checks_ok boolean := true;
  v_entry_checks_ok boolean := true;
  v_fk_isolation_ok boolean := true;
  v_template_guard_ok boolean := true;
  v_member_control_ok boolean := false;
  v_no_ctx_ok boolean := false;
  v_cross_tenant_ok boolean := false;
  v_private_outsider_ok boolean := false;
  v_entry_immutability_ok boolean := false;
  v_header_immutability_ok boolean := false;
  v_portal_isolation_ok boolean := false;
  v_portal_decide_ok boolean := false;
BEGIN
  IF pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN
    RETURN;
  END IF;

  -- Seed two orgs, owner/member/outsider in Org A, owner in Org B.
  v_user_a := ludy_kernel.identity_upsert('pgtap', 'w45b-a', 'w45b-a@example.test', 'W45B Owner A');
  v_user_member := ludy_kernel.identity_upsert('pgtap', 'w45b-mem', 'w45b-mem@example.test', 'W45B Member A');
  v_user_outsider := ludy_kernel.identity_upsert('pgtap', 'w45b-out', 'w45b-out@example.test', 'W45B Outsider A');
  v_user_b := ludy_kernel.identity_upsert('pgtap', 'w45b-b', 'w45b-b@example.test', 'W45B Owner B');

  v_org_a := ludy_kernel.create_or_replay_org(v_user_a, 'pgtap-w45b-a', 'W45B Org A', NULL::text);
  v_org_b := ludy_kernel.create_or_replay_org(v_user_b, 'pgtap-w45b-b', 'W45B Org B', NULL::text);

  INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
  VALUES
    (v_org_a, v_user_member, 'member'),
    (v_org_a, v_user_outsider, 'member');

  INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
  VALUES
    (v_org_a, v_proj_priv, 'W45B Private Project A', v_user_a, 'private', 'active', false),
    (v_org_a, v_proj_portal, 'W45B Portal Project A2', v_user_a, 'org', 'active', false),
    (v_org_a, v_proj_tpl, 'W45B Template Project', v_user_a, 'org', 'active', true),
    (v_org_b, v_proj_b, 'W45B Project B', v_user_b, 'org', 'active', false);

  INSERT INTO ludy_projects.project_member (org_id, id, project_id, user_id)
  VALUES
    (v_org_a, '00000000-0000-7000-8000-00000045b041'::uuid, v_proj_priv, v_user_a),
    (v_org_a, '00000000-0000-7000-8000-00000045b042'::uuid, v_proj_priv, v_user_member);

  INSERT INTO ludy_projects.project_drawings (
    org_id, id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
  ) VALUES
    (v_org_a, v_dwg_priv, v_proj_priv, 'W45B-DWG-PRIV', 'Priv Dwg', 'structural', 'active', false, v_user_a),
    (v_org_b, v_dwg_b, v_proj_b, 'W45B-DWG-B', 'Org B Dwg', 'structural', 'active', false, v_user_b);

  INSERT INTO ludy_projects.project_milestone (org_id, id, project_id, name, sort_key, created_by)
  VALUES
    (v_org_a, v_ms_priv, v_proj_priv, 'Priv MS', 'a0', v_user_a),
    (v_org_b, v_ms_b, v_proj_b, 'Org B MS', 'a0', v_user_b);

  INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, created_by_id, status)
  VALUES (v_org_b, v_task_b, 'Org B Task', 'human', 'user', v_user_b, 'todo');

  -- Seed baseline RFI/Submittal rows across private project, portal project, and Org B
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_rfi_submittal (
      org_id, id, project_id, seq_no, code, kind, title, description, discipline,
      ball_in_court, status, portal_visible, portal_decision_allowed, created_by
    ) VALUES
      ($1, $2, $3, 1, 'RFI-PRIV-001', 'rfi', 'Private Structural RFI', 'INTERNAL_SECRET_PRIV', 'structural', 'client', 'open', true, true, $4),
      ($1, $5, $6, 1, 'SUB-PORTAL-DECIDE', 'submittal', 'Facade Cladding Sample', 'Client approval required', 'architectural', 'client', 'open', true, true, $4),
      ($1, $7, $6, 2, 'RFI-PORTAL-READONLY', 'rfi', 'Read-only Portal RFI', 'Portal sign-off disabled', 'structural', 'client', 'open', true, false, $4),
      ($1, $8, $6, 3, 'RFI-PORTAL-HIDDEN', 'rfi', 'Hidden Internal RFI', 'INTERNAL_SECRET_HIDDEN', 'mep', 'internal', 'open', false, false, $4),
      ($1, $9, $6, 4, 'RFI-PORTAL-DRAFT', 'rfi', 'Draft RFI', 'INTERNAL_SECRET_DRAFT', 'mep', 'internal', 'draft', true, false, $4),
      ($1, $10, $6, 5, 'RFI-PORTAL-VOID', 'rfi', 'Void RFI', 'INTERNAL_SECRET_VOID', 'civil', 'closed', 'void', true, false, $4),
      ($1, $11, $6, 6, 'SUB-PORTAL-CLOSED', 'submittal', 'Closed Submittal', 'Finalized item', 'interior', 'closed', 'closed', true, false, $4),
      ($12, $13, $14, 1, 'RFI-ORGB-001', 'rfi', 'Org B RFI', 'INTERNAL_SECRET_ORGB', 'structural', 'client', 'open', true, true, $15)
  $sql$ USING
    v_org_a, v_rfi_priv, v_proj_priv, v_user_a,
    v_rfi_decide, v_proj_portal, v_rfi_readonly, v_rfi_hidden, v_rfi_draft, v_rfi_void, v_rfi_closed,
    v_org_b, v_rfi_b, v_proj_b, v_user_b;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_rfi_submittal_entry (
      org_id, id, project_id, rfi_submittal_id, entry_kind, body,
      portal_visible, tainted, actor_user_id, external_actor_email_hash
    ) VALUES
      ($1, $2, $3, $4, 'question', 'Private question entry', false, false, $5, NULL),
      ($1, $6, $7, $8, 'question', 'PUBLIC_VISIBLE_ENTRY_TEXT', true, false, $5, $9),
      ($1, $10, $7, $8, 'internal_note', 'INTERNAL_SECRET_NOTE_BODY', false, false, $5, NULL),
      ($1, $11, $7, $8, 'clarification', 'INTERNAL_SECRET_HIDDEN_ENTRY', false, false, $5, NULL)
  $sql$ USING
    v_org_a, v_entry_priv, v_proj_priv, v_rfi_priv, v_user_a,
    v_entry_pub, v_proj_portal, v_rfi_decide, v_email_hash,
    v_entry_internal, v_entry_hidden;

  -- Probe P2.2: project_rfi_submittal domain CHECKs and unique (org_id, project_id, seq_no / code)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 91, 'RFI-BAD-1', 'change_order', 'Bad Kind', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 92, 'RFI-BAD-2', 'rfi', 'Bad Ball', 'Desc', 'structural', 'vendor', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 93, 'RFI-BAD-3', 'rfi', 'Bad Status', 'Desc', 'structural', 'internal', 'archived', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 94, '   ', 'rfi', 'Blank Code', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 95, 'RFI-BAD-5', 'rfi', '   ', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline,
        ball_in_court, status, portal_visible, portal_decision_allowed, created_by
      ) VALUES ($1, $2, 96, 'RFI-BAD-6', 'submittal', 'Decision Hidden', 'Desc', 'structural', 'client', 'open', false, true, $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline,
        ball_in_court, status, portal_visible, portal_decision_allowed, created_by
      ) VALUES ($1, $2, 97, 'RFI-BAD-7', 'submittal', 'Closed Decision', 'Desc', 'structural', 'closed', 'closed', true, true, $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline,
        ball_in_court, status, portal_visible, portal_decision_allowed, created_by
      ) VALUES ($1, $2, 101, 'RFI-BAD-7B', 'submittal', 'Void Decision', 'Desc', 'structural', 'closed', 'void', true, true, $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 98, 'RFI-BAD-8', 'rfi', 'Void Open Ball', 'Desc', 'mep', 'client', 'void', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Duplicate seq_no and duplicate code (exact + case-insensitive)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 1, 'RFI-DUP-SEQ', 'rfi', 'Dup Seq', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 99, 'SUB-PORTAL-DECIDE', 'submittal', 'Dup Code', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 100, 'sub-portal-decide', 'submittal', 'Dup CI Code', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_portal, v_user_a;
    v_header_checks_ok := false;
  EXCEPTION WHEN unique_violation OR check_violation THEN NULL;
  END;

  -- Probe P2.3: project_rfi_submittal_entry domain CHECKs
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'email_reply', 'Bad kind', false, false, $4)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide, v_user_a;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'question', '   ', false, false, $4)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide, v_user_a;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'internal_note', 'Internal note cannot be portal_visible', true, false, $4)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide, v_user_a;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, decision, portal_visible, tainted, external_actor_name
      ) VALUES ($1, $2, $3, 'portal_decision', 'Must be tainted', 'approved', true, false, 'Client Rep')
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, decision, portal_visible, tainted, external_actor_name
      ) VALUES ($1, $2, $3, 'portal_decision', 'Missing decision', NULL, true, true, 'Client Rep')
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, decision, portal_visible, tainted, external_actor_name
      ) VALUES ($1, $2, $3, 'portal_decision', 'Missing actor name', 'approved', true, true, NULL)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_decide;
    v_entry_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Probe P2.4: composite FKs reject cross-org and cross-project references (23503)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 81, 'RFI-XORG-PRJ', 'rfi', 'Cross Org Project', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, drawing_id, created_by
      ) VALUES ($1, $2, 82, 'RFI-XDWG-ORG', 'rfi', 'Cross Org Dwg', 'Desc', 'structural', 'internal', 'open', $3, $4)
    $sql$ USING v_org_a, v_proj_portal, v_dwg_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, drawing_id, created_by
      ) VALUES ($1, $2, 83, 'RFI-XDWG-PRJ', 'rfi', 'Cross Proj Dwg', 'Desc', 'structural', 'internal', 'open', $3, $4)
    $sql$ USING v_org_a, v_proj_portal, v_dwg_priv, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, milestone_id, created_by
      ) VALUES ($1, $2, 84, 'RFI-XMS-ORG', 'rfi', 'Cross Org MS', 'Desc', 'structural', 'internal', 'open', $3, $4)
    $sql$ USING v_org_a, v_proj_portal, v_ms_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, milestone_id, created_by
      ) VALUES ($1, $2, 85, 'RFI-XMS-PRJ', 'rfi', 'Cross Proj MS', 'Desc', 'structural', 'internal', 'open', $3, $4)
    $sql$ USING v_org_a, v_proj_portal, v_ms_priv, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, task_id, created_by
      ) VALUES ($1, $2, 86, 'RFI-XTASK-ORG', 'rfi', 'Cross Org Task', 'Desc', 'structural', 'internal', 'open', $3, $4)
    $sql$ USING v_org_a, v_proj_portal, v_task_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'question', 'Cross org parent', false, false, $4)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'question', 'Cross proj parent', false, false, $4)
    $sql$ USING v_org_a, v_proj_portal, v_rfi_priv, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Probe P5.3: template-project guard rejects RFIs/submittals on template projects (23514)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
      ) VALUES ($1, $2, 1, 'RFI-TPL-001', 'rfi', 'Template RFI', 'Desc', 'structural', 'internal', 'open', $3)
    $sql$ USING v_org_a, v_proj_tpl, v_user_a;
    v_template_guard_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Sign context tokens for Org A owner, Org A private-project member, Org A outsider, and Org B owner.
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

  -- Positive control under Org A invited private-project member context
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_member);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_hdr USING v_org_a, v_proj_priv;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_ent USING v_org_a, v_proj_priv;
    EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal SET description = 'member-ok' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_rfi_priv;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal_entry (
        org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
      ) VALUES ($1, $2, $3, 'clarification', 'Member clarification ok', false, false, $4)
    $sql$ USING v_org_a, v_proj_priv, v_rfi_priv, v_user_member;
    v_member_control_ok := (v_cnt_hdr = 1 AND v_cnt_ent = 1 AND v_rows = 1);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.1: unsealed ludy_app sees 0 rows across both tables and fails INSERT with RLS 42501
  BEGIN
    SET LOCAL ROLE ludy_app;
    v_ok := true;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal_entry' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal (
          org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
        ) VALUES ($1, $2, 70, 'RFI-NOCTX', 'rfi', 'NoCtx', 'Desc', 'structural', 'internal', 'open', $3)
      $sql$ USING v_org_a, v_proj_priv, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal_entry (
          org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
        ) VALUES ($1, $2, $3, 'question', 'NoCtx entry', false, false, $4)
      $sql$ USING v_org_a, v_proj_priv, v_rfi_priv, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    v_no_ctx_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.2: Org B owner cannot SELECT, INSERT, UPDATE, or DELETE Org A rows across both tables
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_b, v_token_b);
    v_ok := true;

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal (
          org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
        ) VALUES ($1, $2, 71, 'RFI-XINS', 'rfi', 'CrossOrg', 'Desc', 'structural', 'internal', 'open', $3)
      $sql$ USING v_org_a, v_proj_priv, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal_entry (
          org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
        ) VALUES ($1, $2, $3, 'question', 'CrossOrg entry', false, false, $4)
      $sql$ USING v_org_a, v_proj_priv, v_rfi_priv, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal SET title = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1$sql$ USING v_org_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    v_cross_tenant_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.3: Org A private-project non-member outsider sees 0 rows and is denied INSERT with RLS 42501
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_outsider);
    v_ok := v_member_control_ok;

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_priv;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_priv;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal (
          org_id, project_id, seq_no, code, kind, title, description, discipline, ball_in_court, status, created_by
        ) VALUES ($1, $2, 72, 'RFI-OUT', 'rfi', 'Outsider', 'Desc', 'structural', 'internal', 'open', $3)
      $sql$ USING v_org_a, v_proj_priv, v_user_outsider;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal_entry (
          org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
        ) VALUES ($1, $2, $3, 'question', 'Outsider entry', false, false, $4)
      $sql$ USING v_org_a, v_proj_priv, v_rfi_priv, v_user_outsider;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    v_private_outsider_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P5.1: append-only entry immutability (tenant UPDATE/DELETE refused, closed/void parent rejects new entry, owner UPDATE/DELETE + spoofed ludy.org_purge refused)
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    v_ok := true;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'tampered' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_entry_priv;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_entry_priv;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal_entry (
          org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
        ) VALUES ($1, $2, $3, 'clarification', 'Cannot append to closed parent', false, false, $4)
      $sql$ USING v_org_a, v_proj_portal, v_rfi_closed, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_rfi_submittal_entry (
          org_id, project_id, rfi_submittal_id, entry_kind, body, portal_visible, tainted, actor_user_id
        ) VALUES ($1, $2, $3, 'clarification', 'Cannot append to void parent', false, false, $4)
      $sql$ USING v_org_a, v_proj_portal, v_rfi_void, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    v_entry_immutability_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Owner-level immutability + anti-GUC-spoof check on append-only entry
  IF v_entry_immutability_ok THEN
    BEGIN
      BEGIN
        EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal_entry SET body = 'owner-tampered' WHERE org_id = $1 AND id = $2$sql$
          USING v_org_a, v_entry_priv;
        v_entry_immutability_ok := false;
      EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
      END;

      PERFORM pg_catalog.set_config('ludy.org_purge', v_org_a::text, true);
      BEGIN
        EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal_entry WHERE org_id = $1 AND id = $2$sql$
          USING v_org_a, v_entry_priv;
        v_entry_immutability_ok := false;
      EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
      END;

      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
    END;
  END IF;

  -- Probe P5.2: closed/voided project_rfi_submittal immutability + anti-GUC-spoof check
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    v_ok := true;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal SET title = 'forged-closed' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rfi_closed;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal SET status = 'open', ball_in_court = 'client', portal_decision_allowed = true WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rfi_closed;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rfi_closed;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_rfi_submittal SET title = 'forged-void' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rfi_void;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rfi_void;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    v_header_immutability_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  IF v_header_immutability_ok THEN
    BEGIN
      PERFORM pg_catalog.set_config('ludy.org_purge', v_org_a::text, true);
      BEGIN
        EXECUTE $sql$DELETE FROM ludy_projects.project_rfi_submittal WHERE org_id = $1 AND id = $2$sql$
          USING v_org_a, v_rfi_closed;
        v_header_immutability_ok := false;
      EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
      END;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
    END;
  END IF;

  -- Probe P6.1 & P6.2: Client Portal visibility isolation + portal_rfi_submittal_decide gates
  v_allowed_email_hash := ludy_projects.portal_email_sha256(v_allowed_email);

  INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
  VALUES (v_org_a, v_portal_link_id, v_proj_portal, 'W45B Portal Link', v_portal_hash, pg_catalog.now() + interval '7 days', v_user_a);

  INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, allowed_emails, expires_at, created_by)
  VALUES (v_org_a, v_otp_link_id, v_proj_portal, 'W45B OTP Portal Link', v_otp_hash, ARRAY[v_allowed_email], pg_catalog.now() + interval '7 days', v_user_a);

  INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, revoked_at, created_by)
  VALUES (v_org_a, v_revoked_link_id, v_proj_portal, 'W45B Revoked Portal Link', v_revoked_hash, pg_catalog.now() + interval '7 days', pg_catalog.now() - interval '1 hour', v_user_a);

  INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
  VALUES (v_org_a, v_expired_link_id, v_proj_portal, 'W45B Expired Portal Link', v_expired_hash, pg_catalog.now() - interval '1 hour', v_user_a);

  -- Unmasked draft gate probe: either DB CHECK forbids draft + portal_decision_allowed = true (23514),
  -- or it inserts and portal_rfi_submittal_decide must reject it below without mutations.
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_rfi_submittal (
        org_id, id, project_id, seq_no, code, kind, title, description, discipline,
        ball_in_court, status, portal_visible, portal_decision_allowed, created_by
      ) VALUES ($1, $2, $3, 7, 'RFI-PORTAL-DRAFT-DEC', 'rfi', 'Unmasked Draft', 'INTERNAL_SECRET_DRAFT_DEC', 'mep', 'client', 'draft', true, true, $4)
    $sql$ USING v_org_a, v_rfi_draft_dec, v_proj_portal, v_user_a;
    v_unmasked_draft_inserted := true;
  EXCEPTION WHEN check_violation THEN
    v_unmasked_draft_inserted := false;
  END;

  EXECUTE $sql$
    SELECT pg_catalog.string_agg(
             id::text || '|' || status || '|' || ball_in_court || '|' || COALESCE(decided_by_name, '<null>') || '|' || COALESCE(decided_at::text, '<null>'),
             ',' ORDER BY id
           )
      FROM ludy_projects.project_rfi_submittal
     WHERE org_id IN ($1, $2)
  $sql$ INTO v_hdr_snap_before USING v_org_a, v_org_b;

  BEGIN
    SET LOCAL ROLE ludy_app;
    SELECT page INTO v_portal_page
      FROM ludy_projects.portal_link_open_v2(v_portal_hash, NULL);
    v_portal_text := COALESCE(v_portal_page::text, '');
    v_rfi_text := COALESCE((v_portal_page -> 'rfiSubmittals')::text, '');

    v_portal_isolation_ok := (
      v_portal_page IS NOT NULL
      AND pg_catalog.jsonb_typeof(v_portal_page -> 'rfiSubmittals') = 'array'
      AND pg_catalog.jsonb_array_length(v_portal_page -> 'rfiSubmittals') = 3
      AND pg_catalog.strpos(v_rfi_text, 'SUB-PORTAL-DECIDE') > 0
      AND pg_catalog.strpos(v_rfi_text, 'RFI-PORTAL-READONLY') > 0
      AND pg_catalog.strpos(v_rfi_text, 'SUB-PORTAL-CLOSED') > 0
      AND pg_catalog.strpos(v_rfi_text, 'PUBLIC_VISIBLE_ENTRY_TEXT') > 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-PORTAL-HIDDEN') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_hidden::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-PORTAL-DRAFT') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_draft::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-PORTAL-DRAFT-DEC') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_draft_dec::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-PORTAL-VOID') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_void::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-PRIV-001') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_priv::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'RFI-ORGB-001') = 0
      AND pg_catalog.strpos(v_portal_text, v_rfi_b::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'INTERNAL_SECRET_') = 0
      AND pg_catalog.strpos(v_portal_text, v_email_hash) = 0
      AND pg_catalog.strpos(v_rfi_text, 'external_actor_email_hash') = 0
      AND pg_catalog.strpos(v_rfi_text, 'externalActorEmailHash') = 0
    );

    v_ok := true;

    -- Must reject portal_decision_allowed = false
    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_readonly, 'approved', 'Client Rep', 'Try decide', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    -- Must reject portal_visible = false, draft, unmasked draft, void, closed, sibling project, cross-org, invalid decision, revoked/expired links
    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_hidden, 'approved', 'Client Rep', 'Try hidden', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_draft, 'approved', 'Client Rep', 'Try draft', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    IF v_unmasked_draft_inserted THEN
      EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
        INTO v_decide_out USING v_portal_hash, v_rfi_draft_dec, 'approved', 'Client Rep', 'Try unmasked draft', NULL::text, NULL::text;
      IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;
    END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_void, 'approved', 'Client Rep', 'Try void', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_closed, 'approved', 'Client Rep', 'Try closed', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_priv, 'approved', 'Client Rep', 'Try sibling', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_b, 'approved', 'Client Rep', 'Try org b', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_portal_hash, v_rfi_decide, 'force_close', 'Client Rep', 'Invalid decision', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_revoked_hash, v_rfi_decide, 'approved', 'Client Rep', 'Revoked link', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_expired_hash, v_rfi_decide, 'approved', 'Client Rep', 'Expired link', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    -- Must reject missing or wrong OTP hash when allowed_emails is configured
    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_otp_hash, v_rfi_decide, 'approved', 'Client Rep', 'No OTP', NULL::text, NULL::text;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_otp_hash, v_rfi_decide, 'approved', 'Client Rep', 'Wrong OTP', v_wrong_email_hash, v_wrong_email_hash;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    -- Confirm ZERO header mutations and ZERO portal_decision entries before running positive control
    RESET ROLE;
    EXECUTE $sql$
      SELECT pg_catalog.string_agg(
               id::text || '|' || status || '|' || ball_in_court || '|' || COALESCE(decided_by_name, '<null>') || '|' || COALESCE(decided_at::text, '<null>'),
               ',' ORDER BY id
             )
        FROM ludy_projects.project_rfi_submittal
       WHERE org_id IN ($1, $2)
    $sql$ INTO v_hdr_snap_after USING v_org_a, v_org_b;
    IF v_hdr_snap_after IS DISTINCT FROM v_hdr_snap_before THEN v_ok := false; END IF;

    EXECUTE $sql$
      SELECT pg_catalog.count(*)::bigint
        FROM ludy_projects.project_rfi_submittal_entry
       WHERE org_id IN ($1, $2) AND entry_kind = 'portal_decision'
    $sql$ INTO v_cnt USING v_org_a, v_org_b;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    -- Positive control: eligible item with verified OTP succeeds
    SET LOCAL ROLE ludy_app;
    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_otp_hash, v_rfi_decide, 'approved_with_comments', 'Tran Minh Client', 'Approved with trim note', v_allowed_email_hash, v_allowed_email_hash;
    IF v_decide_out IS NULL OR COALESCE(v_decide_out ->> 'status', '') = 'error' THEN v_ok := false; END IF;

    RESET ROLE;
    EXECUTE $sql$
      SELECT pg_catalog.count(*)::bigint
        FROM ludy_projects.project_rfi_submittal_entry
       WHERE org_id = $1
         AND rfi_submittal_id = $2
         AND entry_kind = 'portal_decision'
         AND decision = 'approved_with_comments'
         AND portal_visible = true
         AND tainted = true
         AND external_actor_name = 'Tran Minh Client'
    $sql$ INTO v_cnt USING v_org_a, v_rfi_decide;
    IF v_cnt <> 1 THEN v_ok := false; END IF;

    EXECUTE $sql$
      SELECT decided_at
        FROM ludy_projects.project_rfi_submittal
       WHERE org_id = $1
         AND id = $2
         AND status = 'approved_with_comments'
         AND ball_in_court = 'internal'
         AND decided_by_name = 'Tran Minh Client'
         AND decided_at IS NOT NULL
    $sql$ INTO v_first_decided_at USING v_org_a, v_rfi_decide;
    IF v_first_decided_at IS NULL THEN v_ok := false; END IF;

    -- Replay protection: second call on already-decided item with valid OTP must be rejected without modifying header or adding a second entry
    SET LOCAL ROLE ludy_app;
    EXECUTE 'SELECT ludy_projects.portal_rfi_submittal_decide($1, $2, $3, $4, $5, $6, $7)'
      INTO v_decide_out USING v_otp_hash, v_rfi_decide, 'rejected', 'Replay Attacker', 'Flipping decision', v_allowed_email_hash, v_allowed_email_hash;
    IF v_decide_out IS NOT NULL AND COALESCE(v_decide_out ->> 'status', '') <> 'error' THEN v_ok := false; END IF;

    RESET ROLE;
    EXECUTE $sql$
      SELECT pg_catalog.count(*)::bigint
        FROM ludy_projects.project_rfi_submittal
       WHERE org_id = $1
         AND id = $2
         AND status = 'approved_with_comments'
         AND ball_in_court = 'internal'
         AND decided_by_name = 'Tran Minh Client'
         AND decided_at = $3
    $sql$ INTO v_cnt USING v_org_a, v_rfi_decide, v_first_decided_at;
    IF v_cnt <> 1 THEN v_ok := false; END IF;

    EXECUTE $sql$
      SELECT pg_catalog.count(*)::bigint
        FROM ludy_projects.project_rfi_submittal_entry
       WHERE org_id = $1
         AND rfi_submittal_id = $2
         AND entry_kind = 'portal_decision'
    $sql$ INTO v_cnt USING v_org_a, v_rfi_decide;
    IF v_cnt <> 1 THEN v_ok := false; END IF;

    v_portal_decide_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('test.w45b_header_checks_ok', v_header_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_entry_checks_ok', v_entry_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_fk_isolation_ok', v_fk_isolation_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_template_guard_ok', v_template_guard_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_no_ctx_ok', v_no_ctx_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_cross_tenant_ok', v_cross_tenant_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_private_outsider_ok', v_private_outsider_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_entry_immutability_ok', v_entry_immutability_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_header_immutability_ok', v_header_immutability_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_portal_isolation_ok', v_portal_isolation_ok::text, true);
  PERFORM pg_catalog.set_config('test.w45b_portal_decide_ok', v_portal_decide_ok::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Pillar 1: Schema, Tenancy, RLS, Policies, Grants, FKs, Indexes, search_path, RPC ACL (10 tests)
-- ---------------------------------------------------------------------------
SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL
  THEN ok(true, 'P1.1: ludy_projects.project_rfi_submittal pending Wave 45B Slice 1')
  ELSE has_table('ludy_projects', 'project_rfi_submittal', 'P1.1: ludy_projects.project_rfi_submittal exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL
  THEN ok(true, 'P1.2: ludy_projects.project_rfi_submittal_entry pending Wave 45B Slice 1')
  ELSE has_table('ludy_projects', 'project_rfi_submittal_entry', 'P1.2: ludy_projects.project_rfi_submittal_entry exists')
END;

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      (
        SELECT pg_catalog.count(*)::bigint
          FROM pg_catalog.unnest(ARRAY[
            'ludy_projects.project_rfi_submittal',
            'ludy_projects.project_rfi_submittal_entry'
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
      ) = 2
    ) END,
    false
  ),
  'P1.3: both Wave 45B tables have NOT NULL uuid org_id, PRIMARY KEY (org_id, id), and non-runtime owner'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      (
        SELECT pg_catalog.count(*)::bigint
          FROM pg_catalog.unnest(ARRAY[
            'ludy_projects.project_rfi_submittal',
            'ludy_projects.project_rfi_submittal_entry'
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
      ) = 2
    ) END,
    false
  ),
  'P1.4: both Wave 45B tables enable + force RLS and install unconditional agent_write_guard trigger'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      (
        SELECT pg_catalog.count(*)::bigint
          FROM pg_catalog.unnest(ARRAY[
            'project_rfi_submittal',
            'project_rfi_submittal_entry'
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
                AND p.policyname = 'project_visibility' AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'ALL'
                AND 'ludy_tenant' = ANY(p.roles)
                AND p.qual LIKE '%project_visible%' AND p.with_check LIKE '%project_visible%'
           )
           AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_policies p
              WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
                AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'SELECT'
                AND 'ludy_tenant' = ANY(p.roles)
                AND p.qual LIKE '%ctx_actor_type%'
                AND p.qual NOT LIKE '%''agent''%'
           )
           AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'SELECT')
           AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'INSERT')
           AND (
             (t.name = 'project_rfi_submittal'
              AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'UPDATE')
              AND pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'DELETE'))
             OR
             (t.name = 'project_rfi_submittal_entry'
              AND NOT pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'UPDATE')
              AND NOT pg_catalog.has_table_privilege('ludy_tenant', pg_catalog.to_regclass('ludy_projects.' || t.name), 'DELETE'))
           )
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
      ) = 2
    ) END,
    false
  ),
  'P1.5: both Wave 45B tables enforce tenant_isolation, briefing_sealed_closed, project_visibility, user/system SELECT, append-only entry grants, and PUBLIC/anon/authenticated revokes'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'project_id']::text[]
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_drawings')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'project_id', 'drawing_id']::text[]
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_milestone')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'project_id', 'milestone_id']::text[]
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_kernel.task')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'task_id']::text[]
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'project_id']::text[]
      )
      AND EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint co
         WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
           AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND ARRAY(
                 SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
               ) = ARRAY['org_id', 'project_id', 'rfi_submittal_id']::text[]
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint co
          JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
          JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
         WHERE co.conrelid IN (
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal'),
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
         )
           AND co.contype = 'f'
           AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')
      )
      AND NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint co
         WHERE co.conrelid IN (
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal'),
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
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
    false
  ),
  'P1.6: composite same-org same-project FKs, zero cross-module FKs, and G3 covering btree composite FK indexes hold across both tables'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NOT NULL
      AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM pg_catalog.pg_index i
         WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND i.indisunique
           AND i.indisvalid
           AND i.indisready
           AND i.indpred IS NULL
           AND i.indnkeyatts = 3
           AND pg_catalog.pg_get_indexdef(i.indexrelid) ~ 'org_id.*project_id.*seq_no'
      )
      AND EXISTS (
        SELECT 1
          FROM pg_catalog.pg_index i
         WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_rfi_submittal')
           AND i.indisunique
           AND i.indisvalid
           AND i.indisready
           AND i.indpred IS NULL
           AND i.indnkeyatts = 3
           AND pg_catalog.pg_get_indexdef(i.indexrelid) ~ 'org_id.*project_id.*code'
      )
    ) END,
    false
  ),
  'P1.7: project_rfi_submittal enforces unique (org_id, project_id, seq_no) and (org_id, project_id, code)'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NOT NULL
      AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_trigger tg
          JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
         WHERE tg.tgrelid IN (
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal'),
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
         )
           AND NOT tg.tgisinternal
           AND (
             p.proconfig IS NULL
             OR NOT ('search_path=pg_catalog, pg_temp' = ANY(p.proconfig))
             OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
           )
      )
    ) END,
    false
  ),
  'P1.8: every trigger function attached to Wave 45B tables pins search_path = pg_catalog, pg_temp and revokes PUBLIC execute'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc p
         WHERE p.oid = pg_catalog.to_regprocedure('ludy_projects.portal_rfi_submittal_decide(text,uuid,text,text,text,text,text)')
           AND p.prosecdef
           AND p.proconfig IS NOT NULL
           AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)
           AND pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE')
           AND NOT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
           AND NOT pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE')
           AND NOT pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE')
           AND (
             NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon')
             OR NOT pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
           )
           AND (
             NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated')
             OR NOT pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
           )
      )
    ) END,
    false
  ),
  'P1.9: ludy_projects.portal_rfi_submittal_decide is SECURITY DEFINER with search_path = pg_catalog, pg_temp and ludy_app-only EXECUTE'
);

SELECT ok(
  COALESCE(
    pg_catalog.to_regclass('ludy_projects.project') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.portal_link') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_milestone') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_kernel.task') IS NOT NULL
    AND pg_catalog.to_regprocedure('ludy_projects.project_visible(uuid,uuid)') IS NOT NULL
    AND pg_catalog.to_regprocedure('ludy_projects.portal_link_open_v2(text,text)') IS NOT NULL,
    false
  ),
  'P1.10: Wave 45B prerequisite Projects and Kernel tables and helpers exist'
);

-- ---------------------------------------------------------------------------
-- Pillar 2: Column Types, Domain CHECKs, Uniqueness, and FK Rejection (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NOT NULL
      AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_attribute a
         WHERE a.attrelid IN (
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal'),
           pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry')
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
    false
  ),
  'P2.1: Wave 45B tables contain zero float, money, or naive timestamp columns'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_header_checks_ok', true), 'false') = 'true' END,
    false
  ),
  'P2.2: project_rfi_submittal enforces kind/ball_in_court/status/portal_decision_allowed/closed/void CHECKs and unique seq_no/code'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_entry_checks_ok', true), 'false') = 'true' END,
    false
  ),
  'P2.3: project_rfi_submittal_entry enforces entry_kind, non-blank body, internal_note visibility, and portal_decision taint/decision/actor CHECKs'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_fk_isolation_ok', true), 'false') = 'true' END,
    false
  ),
  'P2.4: composite FKs reject cross-org and cross-project project_id, rfi_submittal_id, drawing_id, milestone_id, and task_id references'
);

-- ---------------------------------------------------------------------------
-- Pillar 3: Cross-Tenant Isolation and Private-Project Visibility (3 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_no_ctx_ok', true), 'false') = 'true' END,
    false
  ),
  'P3.1: unsealed ludy_app sees 0 Wave 45B rows and fails INSERT with RLS 42501'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_cross_tenant_ok', true), 'false') = 'true' END,
    false
  ),
  'P3.2: Org B cannot SELECT, INSERT, UPDATE, or DELETE Org A RFIs/submittals or entries'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_private_outsider_ok', true), 'false') = 'true' END,
    false
  ),
  'P3.3: Org A private-project member reads/writes private RFIs and entries while non-member outsider sees 0 rows and fails INSERT with RLS 42501'
);

-- ---------------------------------------------------------------------------
-- Pillar 4: ludy_kernel.org_purge Coverage & Deletion Order (1 test)
-- ---------------------------------------------------------------------------
SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NOT NULL
      AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NOT NULL
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal_entry'''
      ) > 0
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      ) > 0
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal_entry'''
      ) < pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      )
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      ) < pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_drawings'''
      )
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      ) < pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_milestone'''
      )
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      ) < pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project'''
      )
      AND pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_projects.project_rfi_submittal'''
      ) < pg_catalog.strpos(
        pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
        '''ludy_kernel.task'''
      )
    ) END,
    false
  ),
  'P4.1: ludy_kernel.org_purge deletes project_rfi_submittal_entry ahead of project_rfi_submittal and both ahead of project_drawings, project_milestone, project, and ludy_kernel.task'
);

-- ---------------------------------------------------------------------------
-- Pillar 5: Append-Only Entries, Closed/Void Immutability, Template Guard, Agent Isolation (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_entry_immutability_ok', true), 'false') = 'true' END,
    false
  ),
  'P5.1: append-only project_rfi_submittal_entry blocks UPDATE/DELETE for tenant and non-purge owner (including anti-GUC-spoof) and rejects new entries on closed/voided parents'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_header_immutability_ok', true), 'false') = 'true' END,
    false
  ),
  'P5.2: closed and voided project_rfi_submittal rows block core-field mutations and non-purge deletion (including anti-GUC-spoof)'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_template_guard_ok', true), 'false') = 'true' END,
    false
  ),
  'P5.3: template-project guard rejects RFIs and submittals on template projects'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE (
      (
        SELECT pg_catalog.count(*)::bigint
          FROM pg_catalog.unnest(ARRAY[
            'project_rfi_submittal',
            'project_rfi_submittal_entry'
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
      ) = 2
    ) END,
    false
  ),
  'P5.4: both Wave 45B tables are closed to agent reads and excluded from member_vy_table allowlist'
);

-- ---------------------------------------------------------------------------
-- Pillar 6: Client Portal Visibility & Sign-Off Decision Enforcement (2 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_portal_isolation_ok', true), 'false') = 'true' END,
    false
  ),
  'P6.1: portal_link_open_v2 exposes only portal_visible non-draft non-void RFIs/submittals and visible non-internal_note entries without leaking hidden/draft/void/cross-project/cross-org/internal-note/email-hash data'
);

SELECT ok(
  COALESCE(
    CASE WHEN pg_catalog.to_regclass('ludy_projects.project_rfi_submittal') IS NULL
          AND pg_catalog.to_regclass('ludy_projects.project_rfi_submittal_entry') IS NULL THEN true
    ELSE COALESCE(pg_catalog.current_setting('test.w45b_portal_decide_ok', true), 'false') = 'true' END,
    false
  ),
  'P6.2: portal_rfi_submittal_decide rejects portal_decision_allowed=false, hidden/draft/void/closed/cross-project/cross-org items, revoked/expired links, unverified OTP, and replay on already-decided items with zero mutations while recording a single tainted portal_decision entry on eligible sign-off'
);

SELECT * FROM finish();
