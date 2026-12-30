-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13922 (docs/plan/public-org-subdomain.md): extend existing ludy_projects.public_roadmap_resolve_board
-- (same 3-arg signature, zero new SECURITY DEFINER functions) so the reserved sentinel p_board_slug = '-'
-- resolves the org's deterministic default enabled public roadmap board (created_at ASC, id ASC).
-- Guaranteed never to collide with a real board slug because roadmap_board.slug matches
-- ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$. Preserves org_app_on, active tenant, enabled = true,
-- private-project hiding, and NULL (opaque 404) when 0 enabled public boards exist.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.public_roadmap_resolve_board(
  p_org_slug text,
  p_board_slug text,
  p_voter_email text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_board_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_board_slug, '')));
  v_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_voter_email, ''))), '');
  v_board record;
  v_voter_hash text := NULL;
  v_has_sub boolean := false;
BEGIN
  IF v_org_slug = '' OR v_board_slug = '' THEN
    RETURN NULL;
  END IF;

  SELECT
    b.org_id,
    b.id AS board_id,
    b.slug,
    b.embed_allowed_origins
  INTO v_board
  FROM ludy_projects.roadmap_board b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id
  WHERE t.slug = v_org_slug
    AND (v_board_slug = '-' OR b.slug = v_board_slug)
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(b.org_id, 'projects')
    AND b.enabled = true
    AND (
      b.project_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM ludy_projects.project p
        WHERE p.org_id = b.org_id
          AND p.id = b.project_id
          AND COALESCE(pg_catalog.to_jsonb(p)->>'visibility', 'public') = 'private'
      )
    )
  ORDER BY b.created_at ASC, b.id ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_email IS NOT NULL AND ludy_projects.roadmap_is_single_email(v_email) THEN
    v_voter_hash := ludy_projects.roadmap_keyed_email_hash(v_board.org_id, v_email);
    SELECT EXISTS (
      SELECT 1
      FROM ludy_projects.roadmap_subscriber s
      WHERE s.org_id = v_board.org_id
        AND s.board_id = v_board.board_id
        AND s.voter_email_hash = v_voter_hash
    )
    INTO v_has_sub;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_board.org_id,
    'boardId', v_board.board_id,
    'boardSlug', v_board.slug,
    'origins', pg_catalog.to_jsonb(v_board.embed_allowed_origins),
    'voterEmailHash', v_voter_hash,
    'hasSubscriber', v_has_sub
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.public_roadmap_resolve_board(text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.public_roadmap_resolve_board(text, text, text) TO ludy_app;
