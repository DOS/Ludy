-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 15I Slice 1 (#7802, Epic #7801):
-- GitLab.com & Bitbucket Cloud review and CI/pipeline webhook parity on ludy_projects:
--   1. Widens github_task_link_ci_details_url_check on ludy_projects.github_task_link to enforce
--      provider-aligned HTTPS hosts (github.com, gitlab.com, bitbucket.org), <= 2048 chars,
--      no whitespace, and no embedded URL credentials.
--   2. Extends ludy_projects.github_webhook_hook_put(...) event allowlist with GitLab Pipeline Hook
--      and Bitbucket PR review / commit-status events while preserving exact signature and privileges.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.github_task_link: provider-aligned ci_details_url CHECK
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_ci_details_url_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      DROP CONSTRAINT github_task_link_ci_details_url_check;
  END IF;

  ALTER TABLE ludy_projects.github_task_link
    ADD CONSTRAINT github_task_link_ci_details_url_check
    CHECK (
      ci_details_url IS NULL
      OR (
        pg_catalog.char_length(ci_details_url) <= 2048
        AND ci_details_url !~ '[[:space:]]'
        AND ci_details_url !~ '^https://[^/]*@'
        AND (
          (provider = 'github' AND ci_details_url ~ '^https://github\.com/')
          OR (provider = 'gitlab' AND ci_details_url ~ '^https://gitlab\.com/')
          OR (provider = 'bitbucket' AND ci_details_url ~ '^https://bitbucket\.org/')
        )
      )
    );
END $$;

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.github_webhook_hook_put: extend GitLab & Bitbucket allowlist
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module checks active tenant, org_app_on('projects'), and active git provider connection
CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_hook_put(
  p_hook_id uuid,
  p_key_sha256 text,
  p_generation integer,
  p_delivery_id text,
  p_event_type text,
  p_signature_256 text,
  p_body bytea
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_conn uuid;
  v_waiting integer;
  v_rows integer;
BEGIN
  IF p_hook_id IS NULL OR p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$'
     OR p_generation IS NULL OR p_generation < 1
     OR p_delivery_id IS NULL OR pg_catalog.char_length(p_delivery_id) NOT BETWEEN 1 AND 128
     OR p_event_type IS NULL OR p_event_type NOT IN (
       'issues',
       'pull_request',
       'pull_request_review',
       'check_suite',
       'push',
       'installation',
       'installation_repositories',
       'gitlab:Merge Request Hook',
       'gitlab:Issue Hook',
       'gitlab:Push Hook',
       'gitlab:Pipeline Hook',
       'bitbucket:pullrequest:created',
       'bitbucket:pullrequest:updated',
       'bitbucket:pullrequest:fulfilled',
       'bitbucket:pullrequest:rejected',
       'bitbucket:pullrequest:approved',
       'bitbucket:pullrequest:unapproved',
       'bitbucket:pullrequest:changes_request_created',
       'bitbucket:pullrequest:changes_request_removed',
       'bitbucket:issue:created',
       'bitbucket:issue:updated',
       'bitbucket:repo:push',
       'bitbucket:repo:commit_status_created',
       'bitbucket:repo:commit_status_updated'
     )
     OR p_signature_256 IS NULL OR pg_catalog.char_length(p_signature_256) NOT BETWEEN 1 AND 128
     OR p_body IS NULL OR pg_catalog.octet_length(p_body) NOT BETWEEN 1 AND 262144 THEN
    RAISE EXCEPTION 'GITHUB_HOOK_PUT_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT h.org_id INTO v_org
  FROM ludy_projects.github_webhook_hook h
  WHERE h.id = p_hook_id AND h.hook_key_sha256 = p_key_sha256 AND h.generation = p_generation AND h.stopped_at IS NULL;
  IF v_org IS NULL THEN
    RETURN 'gone';
  END IF;

  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org AND t.status = 'active' FOR SHARE OF t;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  SELECT h.channel_connection_id INTO v_conn
  FROM ludy_projects.github_webhook_hook h
  WHERE h.org_id = v_org AND h.id = p_hook_id AND h.hook_key_sha256 = p_key_sha256 AND h.generation = p_generation AND h.stopped_at IS NULL
  FOR UPDATE OF h;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  PERFORM 1 FROM ludy_kernel.channel_connection c
  WHERE c.org_id = v_org
    AND c.id = v_conn
    AND c.provider IN ('github_pat', 'gitlab_pat', 'bitbucket_token')
    AND c.status = 'active'
  FOR SHARE OF c;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_projects.github_webhook_notice n
    WHERE n.org_id = v_org AND n.hook_id = p_hook_id AND n.delivery_id = p_delivery_id
  ) THEN
    RETURN 'duplicate';
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_waiting
  FROM (SELECT 1 FROM ludy_projects.github_webhook_notice n WHERE n.org_id = v_org AND n.hook_id = p_hook_id LIMIT 20) s;
  IF v_waiting >= 20 THEN
    RETURN 'busy';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy.github_webhook_notice_put', 0));
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_projects.github_webhook_notice LIMIT 10001) s) >= 10000 THEN
    RETURN 'busy';
  END IF;

  INSERT INTO ludy_projects.github_webhook_notice (org_id, hook_id, delivery_id, event_type, signature_256, body)
  VALUES (v_org, p_hook_id, p_delivery_id, p_event_type, p_signature_256, p_body)
  ON CONFLICT ON CONSTRAINT github_webhook_notice_delivery_uq DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN 'duplicate';
  END IF;

  UPDATE ludy_projects.github_webhook_hook h
  SET last_seen_at = pg_catalog.clock_timestamp()
  WHERE h.org_id = v_org AND h.id = p_hook_id;

  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN 'accepted';
END $$;

-- ---------------------------------------------------------------------------
-- 3. Function privileges (preserve exact ludy_app-only matrix)
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea)
FROM PUBLIC;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea)
TO ludy_app;
