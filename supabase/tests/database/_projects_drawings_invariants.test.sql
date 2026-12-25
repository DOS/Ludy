-- SPDX-License-Identifier: AGPL-3.0-only
-- pgTAP security and data-integrity invariants for Projects Wave 44B Step 0 (#13006):
-- Project Drawing & Document Revision Register
-- (`ludy_projects.project_drawings` and `ludy_projects.project_drawing_revisions`).
-- Protected gate file (`_*.test.sql`). Runs as superuser inside a rolled-back transaction.
--
-- Two-step pre-registration:
--   - Before Slice 1 creates both tables, each assertion checks whether both
--     `to_regclass(...)` lookups are NULL and short-circuits to `true` (or `ok(true, ...)`)
--     WITHOUT using pgTAP SKIP/TODO (the pgTAP gate runner fails on SKIP and TODO).
--   - If only one of the two tables exists, every assertion fails loudly.
--   - As soon as Slice 1 creates both tables, all 23 catalog, constraint, RLS, manager-only
--     write, composite FK, partial-unique single-current IFC, revision uniqueness,
--     immutability, template-guard, search_path, org_purge, agent-isolation, and Client
--     Portal latest-only IFC invariants enforce strictly.
--
-- plan() runs as superuser before any SET LOCAL ROLE (runtime roles cannot create temp tables, T17).
SELECT plan(23);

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
  v_proj_a uuid := '00000000-0000-7000-8000-00000044b001'::uuid;
  v_proj_a2 uuid := '00000000-0000-7000-8000-00000044b002'::uuid;
  v_proj_tpl uuid := '00000000-0000-7000-8000-00000044b003'::uuid;
  v_proj_b uuid := '00000000-0000-7000-8000-00000044b004'::uuid;
  v_dwg_priv uuid := '00000000-0000-7000-8000-00000044b010'::uuid;
  v_dwg_portal_ok uuid := '00000000-0000-7000-8000-00000044b011'::uuid;
  v_dwg_hidden uuid := '00000000-0000-7000-8000-00000044b012'::uuid;
  v_dwg_no_ifc uuid := '00000000-0000-7000-8000-00000044b013'::uuid;
  v_dwg_archived uuid := '00000000-0000-7000-8000-00000044b014'::uuid;
  v_dwg_b uuid := '00000000-0000-7000-8000-00000044b015'::uuid;
  v_rev_priv_draft uuid := '00000000-0000-7000-8000-00000044b020'::uuid;
  v_rev_priv_ifc uuid := '00000000-0000-7000-8000-00000044b021'::uuid;
  v_rev_portal_sup uuid := '00000000-0000-7000-8000-00000044b022'::uuid;
  v_rev_portal_ifc uuid := '00000000-0000-7000-8000-00000044b023'::uuid;
  v_rev_portal_draft uuid := '00000000-0000-7000-8000-00000044b024'::uuid;
  v_rev_portal_review uuid := '00000000-0000-7000-8000-00000044b025'::uuid;
  v_rev_hidden_ifc uuid := '00000000-0000-7000-8000-00000044b026'::uuid;
  v_rev_no_ifc_draft uuid := '00000000-0000-7000-8000-00000044b027'::uuid;
  v_rev_arch_ifc uuid := '00000000-0000-7000-8000-00000044b028'::uuid;
  v_rev_b_ifc uuid := '00000000-0000-7000-8000-00000044b029'::uuid;
  v_portal_link_id uuid := '00000000-0000-7000-8000-00000044b030'::uuid;
  v_portal_hash text := pg_catalog.repeat('d', 64);
  v_sha text := pg_catalog.repeat('a', 64);
  v_sha2 text := pg_catalog.repeat('b', 64);
  v_cnt bigint;
  v_cnt_dwg bigint;
  v_cnt_rev bigint;
  v_rows bigint;
  v_ok boolean;
  v_portal_page jsonb;
  v_portal_text text;
  v_drawings_text text;
  v_drawing_checks_ok boolean := true;
  v_revision_checks_ok boolean := true;
  v_fk_isolation_ok boolean := true;
  v_single_current_ok boolean := true;
  v_template_guard_ok boolean := true;
  v_owner_control_ok boolean := false;
  v_no_ctx_ok boolean := false;
  v_cross_tenant_ok boolean := false;
  v_private_outsider_ok boolean := false;
  v_member_write_denied_ok boolean := false;
  v_immutability_ok boolean := false;
  v_portal_isolation_ok boolean := false;
BEGIN
  IF pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
     OR pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN
    RETURN;
  END IF;

  -- Seed two orgs, owner/member/outsider in Org A, owner in Org B.
  v_user_a := ludy_kernel.identity_upsert('pgtap', 'w44b-a', 'w44b-a@example.test', 'W44B Owner A');
  v_user_member := ludy_kernel.identity_upsert('pgtap', 'w44b-mem', 'w44b-mem@example.test', 'W44B Member A');
  v_user_outsider := ludy_kernel.identity_upsert('pgtap', 'w44b-out', 'w44b-out@example.test', 'W44B Outsider A');
  v_user_b := ludy_kernel.identity_upsert('pgtap', 'w44b-b', 'w44b-b@example.test', 'W44B Owner B');

  v_org_a := ludy_kernel.create_or_replay_org(v_user_a, 'pgtap-w44b-a', 'W44B Org A', NULL::text);
  v_org_b := ludy_kernel.create_or_replay_org(v_user_b, 'pgtap-w44b-b', 'W44B Org B', NULL::text);

  INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
  VALUES
    (v_org_a, v_user_member, 'member'),
    (v_org_a, v_user_outsider, 'member');

  INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, visibility, status, is_template)
  VALUES
    (v_org_a, v_proj_a, 'W44B Private Project A', v_user_a, 'private', 'active', false),
    (v_org_a, v_proj_a2, 'W44B Portal Project A2', v_user_a, 'org', 'active', false),
    (v_org_a, v_proj_tpl, 'W44B Template Project', v_user_a, 'org', 'active', true),
    (v_org_b, v_proj_b, 'W44B Project B', v_user_b, 'org', 'active', false);

  INSERT INTO ludy_projects.project_member (org_id, id, project_id, user_id)
  VALUES
    (v_org_a, '00000000-0000-7000-8000-00000044b041'::uuid, v_proj_a, v_user_a),
    (v_org_a, '00000000-0000-7000-8000-00000044b042'::uuid, v_proj_a, v_user_member);

  -- Seed baseline drawings across Org A private, Org A portal project, and Org B
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_drawings (
      org_id, id, project_id, drawing_number, title, discipline, sheet_size, scale_label,
      description, status, portal_visible, created_by
    ) VALUES
      ($1, $2, $3, 'DWG-PRIV-001', 'Private Architectural Floor Plan', 'architectural', 'A1', '1:100', 'Private sheet', 'active', true, $4),
      ($1, $5, $6, 'DWG-PORTAL-OK', 'Portal Published Structural Plan', 'structural', 'A1', '1:50', 'Published IFC sheet', 'active', true, $4),
      ($1, $7, $6, 'DWG-HIDDEN', 'Internal Hidden MEP Riser', 'mep', 'A2', '1:100', 'Hidden internal', 'active', false, $4),
      ($1, $8, $6, 'DWG-NO-IFC', 'Draft Only Interior Elevation', 'interior', 'A3', '1:25', 'Not yet IFC', 'active', true, $4),
      ($1, $9, $6, 'DWG-ARCHIVED', 'Archived Civil Site Plan', 'civil', 'A1', '1:200', 'Archived sheet', 'archived', true, $4),
      ($10, $11, $12, 'DWG-ORGB', 'Org B Shop Drawing', 'shop_drawing', 'A1', '1:20', 'Cross org sheet', 'active', true, $13)
  $sql$ USING
    v_org_a, v_dwg_priv, v_proj_a, v_user_a,
    v_dwg_portal_ok, v_proj_a2, v_dwg_hidden, v_dwg_no_ifc, v_dwg_archived,
    v_org_b, v_dwg_b, v_proj_b, v_user_b;

  -- Seed baseline revisions (private draft + IFC, portal superseded + current IFC + draft + in_review, hidden IFC, draft-only, archived IFC, Org B IFC)
  EXECUTE $sql$
    INSERT INTO ludy_projects.project_drawing_revisions (
      org_id, id, project_id, drawing_id, revision_code, status, is_current,
      storage_key, filename, mime_type, byte_size, sha256,
      change_summary, review_note, approved_by, approved_at, superseded_at, created_by
    ) VALUES
      ($1, $2, $3, $4, 'REV-0', 'draft', false,
       'projects/' || $1::text || '/' || $2::text, 'priv-rev0.pdf', 'application/pdf', 2048, $5,
       'Initial draft', 'INTERNAL_SECRET_PRIV_DRAFT', NULL, NULL, NULL, $6),
      ($1, $7, $3, $4, 'REV-A', 'approved_ifc', true,
       'projects/' || $1::text || '/' || $7::text, 'priv-reva.pdf', 'application/pdf', 4096, $5,
       'Issued for construction', 'INTERNAL_SECRET_PRIV_IFC', $6, pg_catalog.now() - interval '1 hour', NULL, $6),
      ($1, $8, $9, $10, 'REV-A', 'superseded', false,
       'projects/' || $1::text || '/' || $8::text, 'portal-reva.pdf', 'application/pdf', 3072, $5,
       'Old IFC revision', 'INTERNAL_SECRET_PORTAL_SUP', $6, pg_catalog.now() - interval '3 hours', pg_catalog.now() - interval '2 hours', $6),
      ($1, $11, $9, $10, 'REV-B', 'approved_ifc', true,
       'projects/' || $1::text || '/' || $11::text, 'portal-revb.pdf', 'application/pdf', 5120, $5,
       'Current IFC revision', 'INTERNAL_SECRET_PORTAL_IFC', $6, pg_catalog.now() - interval '2 hours', NULL, $6),
      ($1, $12, $9, $10, 'REV-C', 'draft', false,
       'projects/' || $1::text || '/' || $12::text, 'portal-revc.pdf', 'application/pdf', 2048, $5,
       'Pending draft', 'INTERNAL_SECRET_PORTAL_DRAFT', NULL, NULL, NULL, $6),
      ($1, $13, $9, $10, 'REV-D', 'in_review', false,
       'projects/' || $1::text || '/' || $13::text, 'portal-revd.pdf', 'application/pdf', 2048, $5,
       'Pending review', 'INTERNAL_SECRET_PORTAL_REVIEW', NULL, NULL, NULL, $6)
  $sql$ USING
    v_org_a, v_rev_priv_draft, v_proj_a, v_dwg_priv, v_sha, v_user_a,
    v_rev_priv_ifc, v_rev_portal_sup, v_proj_a2, v_dwg_portal_ok,
    v_rev_portal_ifc, v_rev_portal_draft, v_rev_portal_review;

  EXECUTE $sql$
    INSERT INTO ludy_projects.project_drawing_revisions (
      org_id, id, project_id, drawing_id, revision_code, status, is_current,
      storage_key, filename, mime_type, byte_size, sha256,
      change_summary, review_note, approved_by, approved_at, superseded_at, created_by
    ) VALUES
      ($1, $2, $3, $4, 'REV-H1', 'approved_ifc', true,
       'projects/' || $1::text || '/' || $2::text, 'hidden.pdf', 'application/pdf', 2048, $5,
       'Hidden IFC', 'INTERNAL_SECRET_HIDDEN', $6, TIMESTAMPTZ '2026-12-22T08:00:00Z', NULL, $6),
      ($1, $7, $3, $8, 'REV-N1', 'draft', false,
       'projects/' || $1::text || '/' || $7::text, 'no-ifc.pdf', 'application/pdf', 2048, $5,
       'Draft only', 'INTERNAL_SECRET_NO_IFC', NULL, NULL, NULL, $6),
      ($1, $9, $3, $10, 'REV-X1', 'approved_ifc', true,
       'projects/' || $1::text || '/' || $9::text, 'archived.pdf', 'application/pdf', 2048, $5,
       'Archived IFC', 'INTERNAL_SECRET_ARCHIVED', $6, TIMESTAMPTZ '2026-12-22T08:00:00Z', NULL, $6),
      ($11, $12, $13, $14, 'REV-B1', 'approved_ifc', true,
       'projects/' || $11::text || '/' || $12::text, 'orgb.pdf', 'application/pdf', 2048, $5,
       'Org B IFC', 'INTERNAL_SECRET_ORGB', $15, TIMESTAMPTZ '2026-12-22T08:00:00Z', NULL, $15)
  $sql$ USING
    v_org_a, v_rev_hidden_ifc, v_proj_a2, v_dwg_hidden, v_sha, v_user_a,
    v_rev_no_ifc_draft, v_dwg_no_ifc, v_rev_arch_ifc, v_dwg_archived,
    v_org_b, v_rev_b_ifc, v_proj_b, v_dwg_b, v_user_b;

  -- Probe P2.2: project_drawings domain CHECKs and unique (org_id, project_id, drawing_number)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-BAD-DISC', 'Bad Discipline', 'aerospace', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_drawing_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-BAD-ST', 'Bad Status', 'architectural', 'deleted', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_drawing_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, '   ', 'Blank Number', 'architectural', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_drawing_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-BLANK-T', '   ', 'architectural', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_drawing_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-PRIV-001', 'Duplicate Number', 'architectural', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_a, v_user_a;
    v_drawing_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Probe P2.3: project_drawing_revisions domain CHECKs, approval/supersede integrity, file checks, and revision_code uniqueness
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b051'::uuid, $2, $3, 'REV-BAD-ST', 'published', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b051', 'bad.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Superseded revision cannot have is_current = true
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, superseded_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b052'::uuid, $2, $3, 'REV-SUP-CUR', 'superseded', true,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b052', 'sup.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-20T08:00:00Z', TIMESTAMPTZ '2026-12-21T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Draft and in_review revisions cannot have is_current = true
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b053'::uuid, $2, $3, 'REV-DRF-CUR', 'draft', true,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b053', 'drf.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b054'::uuid, $2, $3, 'REV-REV-CUR', 'in_review', true,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b054', 'rev.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- approved_ifc requires BOTH approved_by AND approved_at, and null superseded_at
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b055'::uuid, $2, $3, 'REV-IFC-NOBY', 'approved_ifc', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b055', 'noby.pdf', 'application/pdf', 1024, $4,
        NULL, TIMESTAMPTZ '2026-12-22T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b056'::uuid, $2, $3, 'REV-IFC-NOAT', 'approved_ifc', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b056', 'noat.pdf', 'application/pdf', 1024, $4,
        $5, NULL, $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, superseded_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b057'::uuid, $2, $3, 'REV-IFC-SUPAT', 'approved_ifc', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b057', 'supat.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-22T08:00:00Z', TIMESTAMPTZ '2026-12-23T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- superseded requires superseded_at; draft forbids approved_by/approved_at/superseded_at
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, superseded_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b058'::uuid, $2, $3, 'REV-SUP-NOAT', 'superseded', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b058', 'supnoat.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-22T08:00:00Z', NULL, $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b059'::uuid, $2, $3, 'REV-DRF-APP', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b059', 'drfapp.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-22T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_no_ifc, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Tenant-scoped storage_key, positive byte_size, allowed mime_type, valid sha256
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05a'::uuid, $2, $3, 'REV-XKEY', 'draft', false,
        'projects/' || $4::text || '/00000000-0000-7000-8000-00000044b05a', 'xkey.pdf', 'application/pdf', 1024, $5, $6
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_org_b, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05b'::uuid, $2, $3, 'REV-ZERO', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b05b', 'zero.pdf', 'application/pdf', 0, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05c'::uuid, $2, $3, 'REV-MIME', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b05c', 'bad.html', 'text/html', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05d'::uuid, $2, $3, 'REV-SHA', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b05d', 'badsha.pdf', 'application/pdf', 1024, 'not-a-sha256', $4
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Duplicate revision_code (exact and case-insensitive collision)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05e'::uuid, $2, $3, 'REV-A', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b05e', 'dup.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b05f'::uuid, $2, $3, 'rev-a', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b05f', 'dupci.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_revision_checks_ok := false;
  EXCEPTION WHEN unique_violation OR check_violation THEN NULL;
  END;

  -- Probe P2.4: composite FKs reject cross-org and cross-project links (23503)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-XORG-PRJ', 'Cross Org Project', 'architectural', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_b, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b061'::uuid, $2, $3, 'REV-XDWG-ORG', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b061', 'xdwg.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_b, v_sha, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b062'::uuid, $2, $3, 'REV-XDWG-PRJ', 'draft', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b062', 'xprj.pdf', 'application/pdf', 1024, $4, $5
      )
    $sql$ USING v_org_a, v_proj_a2, v_dwg_priv, v_sha, v_user_a;
    v_fk_isolation_ok := false;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Probe P2.5: partial unique single-current IFC index rejects second is_current = true on same drawing, while permitting historical superseded revisions
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b063'::uuid, $2, $3, 'REV-DUP-CUR', 'approved_ifc', true,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b063', 'dupcur.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-25T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
    v_single_current_ok := false;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawing_revisions (
        org_id, id, project_id, drawing_id, revision_code, status, is_current,
        storage_key, filename, mime_type, byte_size, sha256,
        approved_by, approved_at, superseded_at, created_by
      ) VALUES (
        $1, '00000000-0000-7000-8000-00000044b064'::uuid, $2, $3, 'REV-HIST-OK', 'superseded', false,
        'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b064', 'hist.pdf', 'application/pdf', 1024, $4,
        $5, TIMESTAMPTZ '2026-12-10T08:00:00Z', TIMESTAMPTZ '2026-12-12T08:00:00Z', $5
      )
    $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
  EXCEPTION WHEN others THEN
    v_single_current_ok := false;
  END;

  -- Probe P5.2: template-project guard rejects drawings on template projects (23514)
  BEGIN
    EXECUTE $sql$
      INSERT INTO ludy_projects.project_drawings (
        org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
      ) VALUES ($1, $2, 'DWG-TPL-001', 'Template Drawing', 'architectural', 'active', false, $3)
    $sql$ USING v_org_a, v_proj_tpl, v_user_a;
    v_template_guard_ok := false;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Sign context tokens for Org A owner, Org A plain member, Org A private-project outsider, and Org B owner.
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

  -- Positive control under Org A owner user context
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawings WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_dwg USING v_org_a, v_proj_a;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt_rev USING v_org_a, v_proj_a;
    EXECUTE $sql$UPDATE ludy_projects.project_drawings SET description = 'owner-ok' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_dwg_priv;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_owner_control_ok := (v_cnt_dwg = 1 AND v_cnt_rev >= 2 AND v_rows = 1);
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.1: unsealed ludy_app sees 0 rows across both tables and fails INSERT with RLS 42501
  BEGIN
    SET LOCAL ROLE ludy_app;
    v_ok := true;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawings' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawing_revisions' INTO v_cnt;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawings (
          org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
        ) VALUES ($1, $2, 'DWG-NOCTX', 'NoCtx', 'architectural', 'active', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_a;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawing_revisions (
          org_id, id, project_id, drawing_id, revision_code, status, is_current,
          storage_key, filename, mime_type, byte_size, sha256, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000044b065'::uuid, $2, $3, 'REV-NOCTX', 'draft', false,
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b065', 'noctx.pdf', 'application/pdf', 1024, $4, $5
        )
      $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_a;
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

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawings WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawing_revisions WHERE org_id = $1' INTO v_cnt USING v_org_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawings (
          org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
        ) VALUES ($1, $2, 'DWG-XINS', 'CrossOrg', 'architectural', 'active', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawing_revisions (
          org_id, id, project_id, drawing_id, revision_code, status, is_current,
          storage_key, filename, mime_type, byte_size, sha256, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000044b066'::uuid, $2, $3, 'REV-XINS', 'draft', false,
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b066', 'xins.pdf', 'application/pdf', 1024, $4, $5
        )
      $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_b;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_drawings SET title = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET change_summary = 'hacked' WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;
    EXECUTE $sql$DELETE FROM ludy_projects.project_drawings WHERE org_id = $1$sql$ USING v_org_a;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_cross_tenant_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.3: Org A non-member outsider sees 0 rows of private-project drawings and revisions (project_visibility)
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_outsider);
    v_ok := v_owner_control_ok;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawings WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 0 THEN v_ok := false; END IF;

    v_private_outsider_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P3.4: plain project member can SELECT visible drawings/revisions but is denied INSERT/UPDATE/DELETE by project_owner_write_allowed
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_member);
    v_ok := true;

    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawings WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt <> 1 THEN v_ok := false; END IF;
    EXECUTE 'SELECT pg_catalog.count(*)::bigint FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND project_id = $2'
      INTO v_cnt USING v_org_a, v_proj_a;
    IF v_cnt < 2 THEN v_ok := false; END IF;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawings (
          org_id, project_id, drawing_number, title, discipline, status, portal_visible, created_by
        ) VALUES ($1, $2, 'DWG-MEM-INS', 'Member Insert', 'architectural', 'active', false, $3)
      $sql$ USING v_org_a, v_proj_a, v_user_member;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    BEGIN
      EXECUTE $sql$
        INSERT INTO ludy_projects.project_drawing_revisions (
          org_id, id, project_id, drawing_id, revision_code, status, is_current,
          storage_key, filename, mime_type, byte_size, sha256, created_by
        ) VALUES (
          $1, '00000000-0000-7000-8000-00000044b067'::uuid, $2, $3, 'REV-MEM-INS', 'draft', false,
          'projects/' || $1::text || '/00000000-0000-7000-8000-00000044b067', 'mem.pdf', 'application/pdf', 1024, $4, $5
        )
      $sql$ USING v_org_a, v_proj_a, v_dwg_priv, v_sha, v_user_member;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy%' THEN v_ok := false; END IF;
    END;

    EXECUTE $sql$UPDATE ludy_projects.project_drawings SET title = 'member-edit' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_dwg_priv;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET change_summary = 'member-edit' WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_rev_priv_draft;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_rev_priv_draft;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    EXECUTE $sql$DELETE FROM ludy_projects.project_drawings WHERE org_id = $1 AND id = $2$sql$
      USING v_org_a, v_dwg_priv;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 0 THEN v_ok := false; END IF;

    v_member_write_denied_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Probe P5.1: approved_ifc and superseded revisions reject in-place overwrites and user DELETE, while permitting controlled approved_ifc -> superseded transition
  BEGIN
    SET LOCAL ROLE ludy_app;
    PERFORM ludy_kernel.enter_user_context(v_org_a, v_token_a);
    v_ok := true;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET storage_key = 'projects/' || $1::text || '/tampered' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET filename = 'tampered.pdf' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET sha256 = $3 WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc, v_sha2;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET revision_code = 'REV-FORGED' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET status = 'draft', is_current = false, approved_by = NULL, approved_at = NULL WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_priv_ifc;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$UPDATE ludy_projects.project_drawing_revisions SET filename = 'tampered-sup.pdf' WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_portal_sup;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    BEGIN
      EXECUTE $sql$DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2$sql$
        USING v_org_a, v_rev_portal_sup;
      v_ok := false;
    EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
    END;

    -- Positive control: superseding an approved_ifc revision cleanly succeeds
    EXECUTE $sql$
      UPDATE ludy_projects.project_drawing_revisions
         SET status = 'superseded', is_current = false, superseded_at = pg_catalog.now()
       WHERE org_id = $1 AND id = $2
    $sql$ USING v_org_a, v_rev_priv_ifc;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN v_ok := false; END IF;

    v_immutability_ok := v_ok;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  -- Spoofing custom GUC ludy.org_purge outside ludy_kernel.org_purge cannot bypass approved_ifc immutability
  IF v_immutability_ok THEN
    BEGIN
      PERFORM pg_catalog.set_config('ludy.org_purge', v_org_a::text, true);
      BEGIN
        EXECUTE $sql$DELETE FROM ludy_projects.project_drawing_revisions WHERE org_id = $1 AND id = $2$sql$
          USING v_org_a, v_rev_priv_ifc;
        v_immutability_ok := false;
      EXCEPTION WHEN insufficient_privilege OR check_violation THEN NULL;
      END;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
    EXCEPTION WHEN SQLSTATE 'P0001' THEN
      IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
    END;
  END IF;

  -- Probe P5.4: Client Portal latest-only IFC isolation via ludy_projects.portal_link_open_v2
  INSERT INTO ludy_projects.portal_link (org_id, id, project_id, label, token_hash, expires_at, created_by)
  VALUES (v_org_a, v_portal_link_id, v_proj_a2, 'W44B Portal Link', v_portal_hash, pg_catalog.now() + interval '7 days', v_user_a);

  BEGIN
    SET LOCAL ROLE ludy_app;
    SELECT page INTO v_portal_page
      FROM ludy_projects.portal_link_open_v2(v_portal_hash, NULL);
    v_portal_text := pg_catalog.coalesce(v_portal_page::text, '');
    v_drawings_text := pg_catalog.coalesce((v_portal_page -> 'drawings')::text, '');

    v_portal_isolation_ok := (
      v_portal_page IS NOT NULL
      AND pg_catalog.jsonb_typeof(v_portal_page -> 'drawings') = 'array'
      AND pg_catalog.jsonb_array_length(v_portal_page -> 'drawings') = 1
      AND pg_catalog.strpos(v_drawings_text, 'DWG-PORTAL-OK') > 0
      AND pg_catalog.strpos(v_drawings_text, 'REV-B') > 0
      AND pg_catalog.strpos(v_drawings_text, v_rev_portal_ifc::text) > 0
      AND pg_catalog.strpos(v_portal_text, 'REV-A') = 0
      AND pg_catalog.strpos(v_portal_text, v_rev_portal_sup::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'REV-C') = 0
      AND pg_catalog.strpos(v_portal_text, v_rev_portal_draft::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'REV-D') = 0
      AND pg_catalog.strpos(v_portal_text, v_rev_portal_review::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'DWG-HIDDEN') = 0
      AND pg_catalog.strpos(v_portal_text, v_dwg_hidden::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'DWG-NO-IFC') = 0
      AND pg_catalog.strpos(v_portal_text, v_dwg_no_ifc::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'DWG-ARCHIVED') = 0
      AND pg_catalog.strpos(v_portal_text, v_dwg_archived::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'DWG-PRIV-001') = 0
      AND pg_catalog.strpos(v_portal_text, v_dwg_priv::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'DWG-ORGB') = 0
      AND pg_catalog.strpos(v_portal_text, v_dwg_b::text) = 0
      AND pg_catalog.strpos(v_portal_text, 'INTERNAL_SECRET_') = 0
      AND pg_catalog.strpos(v_drawings_text, 'projects/' || v_org_a::text || '/') = 0
      AND pg_catalog.strpos(v_drawings_text, 'projects/' || v_org_b::text || '/') = 0
      AND pg_catalog.strpos(v_drawings_text, 'storage_key') = 0
      AND pg_catalog.strpos(v_drawings_text, 'storageKey') = 0
      AND pg_catalog.strpos(v_drawings_text, 'review_note') = 0
      AND pg_catalog.strpos(v_drawings_text, 'reviewNote') = 0
    );
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'probe_rollback';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'probe_rollback' THEN RAISE; END IF;
  END;

  PERFORM pg_catalog.set_config('test.w44b_drawing_checks_ok', v_drawing_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_revision_checks_ok', v_revision_checks_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_fk_isolation_ok', v_fk_isolation_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_single_current_ok', v_single_current_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_template_guard_ok', v_template_guard_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_no_ctx_ok', v_no_ctx_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_cross_tenant_ok', v_cross_tenant_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_private_outsider_ok', v_private_outsider_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_member_write_denied_ok', v_member_write_denied_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_immutability_ok', v_immutability_ok::text, true);
  PERFORM pg_catalog.set_config('test.w44b_portal_isolation_ok', v_portal_isolation_ok::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Pillar 1: Schema, Tenancy, RLS, Policies, Composite FKs, Indexes, and search_path (9 tests)
-- ---------------------------------------------------------------------------
SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL
  THEN ok(true, 'P1.1: ludy_projects.project_drawings pending Wave 44B Slice 1')
  ELSE has_table('ludy_projects', 'project_drawings', 'P1.1: ludy_projects.project_drawings exists')
END;

SELECT CASE
  WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
   AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL
  THEN ok(true, 'P1.2: ludy_projects.project_drawing_revisions pending Wave 44B Slice 1')
  ELSE has_table('ludy_projects', 'project_drawing_revisions', 'P1.2: ludy_projects.project_drawing_revisions exists')
END;

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_drawings',
          'ludy_projects.project_drawing_revisions'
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
  'P1.3: both Wave 44B tables have NOT NULL uuid org_id, PRIMARY KEY (org_id, id), and non-runtime owner'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'ludy_projects.project_drawings',
          'ludy_projects.project_drawing_revisions'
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
  'P1.4: both Wave 44B tables enable + force RLS and install unconditional agent_write_guard trigger'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_drawings',
          'project_drawing_revisions'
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
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'INSERT'
              AND 'ludy_tenant' = ANY(p.roles)
              AND p.with_check LIKE '%project_owner_write_allowed%'
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'UPDATE'
              AND 'ludy_tenant' = ANY(p.roles)
              AND p.qual LIKE '%project_owner_write_allowed%'
              AND p.with_check LIKE '%project_owner_write_allowed%'
         )
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_policies p
            WHERE p.schemaname = 'ludy_projects' AND p.tablename = t.name
              AND p.permissive = 'RESTRICTIVE' AND p.cmd = 'DELETE'
              AND 'ludy_tenant' = ANY(p.roles)
              AND p.qual LIKE '%project_owner_write_allowed%'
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
    ) = 2
  ) END,
  'P1.5: both Wave 44B tables enforce tenant_isolation, briefing_sealed_closed, project_visibility, user/system SELECT, project_owner_write_allowed INSERT/UPDATE/DELETE, ludy_tenant grants, and PUBLIC/anon/authenticated revokes'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_drawings')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id']::text[]
    )
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint co
       WHERE co.conrelid = pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
         AND co.contype = 'f' AND co.confrelid = pg_catalog.to_regclass('ludy_projects.project_drawings')
         AND ARRAY(
               SELECT a.attname::text FROM pg_catalog.unnest(co.conkey) WITH ORDINALITY k(attnum, ord)
               JOIN pg_catalog.pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = k.attnum ORDER BY k.ord
             ) = ARRAY['org_id', 'project_id', 'drawing_id']::text[]
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
        JOIN pg_catalog.pg_class target ON target.oid = co.confrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = target.relnamespace
       WHERE co.conrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_drawings'),
         pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
       )
         AND co.contype = 'f'
         AND ns.nspname NOT IN ('ludy_projects', 'ludy_kernel')
    )
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_constraint co
       WHERE co.conrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_drawings'),
         pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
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
  'P1.6: composite same-org same-project FKs, zero cross-module FKs, and G3 covering btree composite FK indexes hold across both tables'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_index i
       WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
         AND i.indisunique
         AND i.indisvalid
         AND i.indisready
         AND i.indnkeyatts = 2
         AND i.indpred IS NOT NULL
         AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) IN (
           'is_current',
           '(is_current)',
           '(is_current = true)',
           'is_current = true'
         )
         AND ARRAY(
               SELECT a.attname::text
                 FROM pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS u(attnum, ord)
                 JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
                WHERE u.ord <= i.indnkeyatts
                ORDER BY u.ord
             ) = ARRAY['org_id', 'drawing_id']::text[]
    )
  ) END,
  'P1.7: project_drawing_revisions carries partial unique index on (org_id, drawing_id) WHERE is_current = true'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_index i
       WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_drawings')
         AND i.indisunique
         AND i.indisvalid
         AND i.indisready
         AND i.indpred IS NULL
         AND i.indnkeyatts = 3
         AND pg_catalog.pg_get_indexdef(i.indexrelid) ~ 'org_id.*project_id.*drawing_number'
    )
    AND EXISTS (
      SELECT 1
        FROM pg_catalog.pg_index i
       WHERE i.indrelid = pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
         AND i.indisunique
         AND i.indisvalid
         AND i.indisready
         AND i.indpred IS NULL
         AND i.indnkeyatts = 3
         AND pg_catalog.pg_get_indexdef(i.indexrelid) ~ 'org_id.*drawing_id.*revision_code'
    )
  ) END,
  'P1.8: project_drawings enforces unique (org_id, project_id, drawing_number) and project_drawing_revisions enforces unique (org_id, drawing_id, revision_code)'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_trigger tg
        JOIN pg_catalog.pg_proc p ON p.oid = tg.tgfoid
       WHERE tg.tgrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_drawings'),
         pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
       )
         AND NOT tg.tgisinternal
         AND (
           p.proconfig IS NULL
           OR NOT ('search_path=pg_catalog, pg_temp' = ANY(p.proconfig))
           OR pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
         )
    )
  ) END,
  'P1.9: every trigger function attached to Wave 44B tables pins search_path = pg_catalog, pg_temp and revokes PUBLIC execute'
);

-- ---------------------------------------------------------------------------
-- Pillar 2: Column Types, Domain CHECKs, Uniqueness, FK Rejection, Single-Current IFC (5 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM pg_catalog.pg_attribute a
       WHERE a.attrelid IN (
         pg_catalog.to_regclass('ludy_projects.project_drawings'),
         pg_catalog.to_regclass('ludy_projects.project_drawing_revisions')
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
  'P2.1: Wave 44B tables contain zero float, money, or naive timestamp columns'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_drawing_checks_ok', true) = 'true' END,
  'P2.2: project_drawings enforces discipline, status, non-blank drawing_number/title, and unique (org_id, project_id, drawing_number)'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_revision_checks_ok', true) = 'true' END,
  'P2.3: project_drawing_revisions enforces status/approval/supersede CHECKs, tenant-scoped storage_key, positive byte_size, mime_type, sha256, and unique revision_code'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_fk_isolation_ok', true) = 'true' END,
  'P2.4: composite FKs reject cross-org and cross-project project_id and drawing_id references'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_single_current_ok', true) = 'true' END,
  'P2.5: single-current partial unique index blocks a second is_current = true IFC revision on the same drawing while permitting historical superseded rows'
);

-- ---------------------------------------------------------------------------
-- Pillar 3: Cross-Tenant Isolation, Private-Project Visibility, and Manager-Only Writes (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_no_ctx_ok', true) = 'true' END,
  'P3.1: unsealed ludy_app sees 0 Wave 44B rows and fails INSERT with RLS 42501'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_cross_tenant_ok', true) = 'true' END,
  'P3.2: Org B cannot SELECT, INSERT, UPDATE, or DELETE Org A drawings or revisions'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_private_outsider_ok', true) = 'true' END,
  'P3.3: Org A owner reads/updates private-project drawings while non-member outsider sees 0 private-project drawings and revisions'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_member_write_denied_ok', true) = 'true' END,
  'P3.4: plain project member can read visible drawings/revisions but is denied INSERT, UPDATE, and DELETE by project_owner_write_allowed'
);

-- ---------------------------------------------------------------------------
-- Pillar 4: ludy_kernel.org_purge Coverage & Deletion Order (1 test)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    pg_catalog.to_regclass('ludy_projects.project_drawings') IS NOT NULL
    AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NOT NULL
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawing_revisions'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawings'''
    ) > 0
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawing_revisions'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawings'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawings'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
    AND pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project_drawing_revisions'''
    ) < pg_catalog.strpos(
      pg_catalog.pg_get_functiondef('ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure),
      '''ludy_projects.project'''
    )
  ) END,
  'P4.1: ludy_kernel.org_purge deletes project_drawing_revisions ahead of project_drawings and both ahead of project'
);

-- ---------------------------------------------------------------------------
-- Pillar 5: Approved/Superseded Immutability, Template Guard, Agent Isolation, Client Portal (4 tests)
-- ---------------------------------------------------------------------------
SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_immutability_ok', true) = 'true' END,
  'P5.1: approved_ifc and superseded revisions block in-place overwrites and user DELETE while permitting controlled approved_ifc -> superseded transition'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_template_guard_ok', true) = 'true' END,
  'P5.2: template-project guard rejects drawings on template projects'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE (
    (
      SELECT pg_catalog.count(*)::bigint
        FROM pg_catalog.unnest(ARRAY[
          'project_drawings',
          'project_drawing_revisions'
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
  'P5.3: both Wave 44B tables are closed to agent reads and excluded from member_vy_table allowlist'
);

SELECT ok(
  CASE WHEN pg_catalog.to_regclass('ludy_projects.project_drawings') IS NULL
        AND pg_catalog.to_regclass('ludy_projects.project_drawing_revisions') IS NULL THEN true
  ELSE pg_catalog.current_setting('test.w44b_portal_isolation_ok', true) = 'true' END,
  'P5.4: portal_link_open_v2 exposes only active portal_visible drawings with current approved_ifc revision and leaks zero drafts, superseded revisions, hidden/archived/cross-project/cross-org rows, review_note secrets, or storage_keys'
);

SELECT * FROM finish();
