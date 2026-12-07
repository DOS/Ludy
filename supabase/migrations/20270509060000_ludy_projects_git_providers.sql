-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 15B Slice 1 (#7031, parent Epic #7026):
-- Zero-new-table schema extension for GitLab.com and Bitbucket Cloud on top of ludy_projects.github_* tables:
--   1. Adds provider ('github' | 'gitlab' | 'bitbucket') to github_project_binding, github_project_repo, github_task_link.
--   2. Widens github_project_binding_guard() to allow gitlab_pat and bitbucket_token with strict provider alignment.
--   3. Adds external_repo_id on github_project_repo, allows NULL github_repo_id for non-GitHub providers, widens repo_full_name for GitLab subgroups.
--   4. Widens external_url (provider-strict canonical HTTPS), author_login, and adds latest_commit_sha / latest_commit_message on github_task_link.
--   5. Updates webhook hook definers for gitlab_pat / bitbucket_token and GitLab / Bitbucket event allowlists, plus adds git_webhook_hook_find and git_provider_org_bindings.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.github_project_binding: provider column + guard alignment
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.github_project_binding
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'github';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_binding'::regclass
       AND conname = 'github_project_binding_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_binding
      ADD CONSTRAINT github_project_binding_provider_check
      CHECK (provider IN ('github', 'gitlab', 'bitbucket'));
  END IF;
END $$;

-- migration-lint: cross-module verifies channel_connection.provider aligns with github_project_binding.provider
CREATE OR REPLACE FUNCTION ludy_projects.github_project_binding_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_template boolean;
  v_provider text;
BEGIN
  SELECT p.is_template INTO v_is_template
  FROM ludy_projects.project p
  WHERE p.org_id = NEW.org_id AND p.id = NEW.project_id;
  IF v_is_template IS TRUE THEN
    RAISE EXCEPTION 'GITHUB_TEMPLATE_PROJECT_FORBIDDEN' USING ERRCODE = '22023';
  END IF;

  SELECT c.provider INTO v_provider
  FROM ludy_kernel.channel_connection c
  WHERE c.org_id = NEW.org_id AND c.id = NEW.channel_connection_id;
  IF v_provider IS NULL OR v_provider NOT IN ('github_app', 'github_pat', 'gitlab_pat', 'bitbucket_token') THEN
    RAISE EXCEPTION 'GITHUB_CONNECTION_INVALID' USING ERRCODE = '22023';
  END IF;

  IF (NEW.provider = 'github' AND v_provider NOT IN ('github_app', 'github_pat'))
     OR (NEW.provider = 'gitlab' AND v_provider <> 'gitlab_pat')
     OR (NEW.provider = 'bitbucket' AND v_provider <> 'bitbucket_token') THEN
    RAISE EXCEPTION 'GITHUB_CONNECTION_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NEW.inbound_col_in_progress IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_projects.project_column pc
    WHERE pc.org_id = NEW.org_id AND pc.project_id = NEW.project_id AND pc.id = NEW.inbound_col_in_progress AND pc.task_status = 'in_progress'
  ) THEN
    RAISE EXCEPTION 'GITHUB_INBOUND_COLUMN_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NEW.inbound_col_in_review IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_projects.project_column pc
    WHERE pc.org_id = NEW.org_id AND pc.project_id = NEW.project_id AND pc.id = NEW.inbound_col_in_review AND pc.task_status = 'in_review'
  ) THEN
    RAISE EXCEPTION 'GITHUB_INBOUND_COLUMN_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NEW.inbound_col_done IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_projects.project_column pc
    WHERE pc.org_id = NEW.org_id AND pc.project_id = NEW.project_id AND pc.id = NEW.inbound_col_done AND pc.task_status = 'done'
  ) THEN
    RAISE EXCEPTION 'GITHUB_INBOUND_COLUMN_INVALID' USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS github_project_binding_guard_tr ON ludy_projects.github_project_binding;
CREATE TRIGGER github_project_binding_guard_tr
  AFTER INSERT OR UPDATE OF org_id, project_id, channel_connection_id, provider, inbound_col_in_progress, inbound_col_in_review, inbound_col_done
  ON ludy_projects.github_project_binding
  FOR EACH ROW
  EXECUTE FUNCTION ludy_projects.github_project_binding_guard();

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.github_project_repo: provider, external_repo_id, subgroup paths
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.github_project_repo
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'github',
  ADD COLUMN IF NOT EXISTS external_repo_id text;

UPDATE ludy_projects.github_project_repo
   SET external_repo_id = github_repo_id::text
 WHERE external_repo_id IS NULL
   AND github_repo_id IS NOT NULL;

ALTER TABLE ludy_projects.github_project_repo
  ALTER COLUMN github_repo_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_repo'::regclass
       AND conname = 'github_project_repo_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_repo
      ADD CONSTRAINT github_project_repo_provider_check
      CHECK (provider IN ('github', 'gitlab', 'bitbucket'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_repo'::regclass
       AND conname = 'github_project_repo_github_repo_id_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_repo
      DROP CONSTRAINT github_project_repo_github_repo_id_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_repo'::regclass
       AND conname = 'github_project_repo_id_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_repo
      ADD CONSTRAINT github_project_repo_id_provider_check
      CHECK (
        (provider = 'github' AND github_repo_id IS NOT NULL AND github_repo_id > 0)
        OR (provider <> 'github' AND external_repo_id IS NOT NULL AND pg_catalog.char_length(external_repo_id) BETWEEN 1 AND 128)
      );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_repo'::regclass
       AND conname = 'github_project_repo_repo_full_name_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_repo
      DROP CONSTRAINT github_project_repo_repo_full_name_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_project_repo'::regclass
       AND conname = 'github_project_repo_full_name_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_project_repo
      ADD CONSTRAINT github_project_repo_full_name_provider_check
      CHECK (
        repo_full_name ~ '^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100}){1,10}$'
        AND pg_catalog.char_length(repo_full_name) <= 255
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS github_project_repo_provider_ext_id_uq
  ON ludy_projects.github_project_repo (org_id, project_id, provider, external_repo_id)
  WHERE external_repo_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS github_project_repo_provider_lookup_idx
  ON ludy_projects.github_project_repo (org_id, provider, external_repo_id)
  WHERE external_repo_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.github_task_link & github_sync_delivery: provider, URLs, commits
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.github_task_link
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'github',
  ADD COLUMN IF NOT EXISTS latest_commit_sha text,
  ADD COLUMN IF NOT EXISTS latest_commit_message text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_provider_check
      CHECK (provider IN ('github', 'gitlab', 'bitbucket'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_repo_full_name_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      DROP CONSTRAINT github_task_link_repo_full_name_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_repo_full_name_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_repo_full_name_provider_check
      CHECK (
        repo_full_name ~ '^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100}){1,10}$'
        AND pg_catalog.char_length(repo_full_name) <= 255
      );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_external_url_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      DROP CONSTRAINT github_task_link_external_url_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_external_url_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_external_url_provider_check
      CHECK (
        pg_catalog.char_length(external_url) <= 500
        AND (
          (provider = 'github' AND external_url ~ '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(issues|pull)/[0-9]+$')
          OR (provider = 'gitlab' AND external_url ~ '^https://gitlab\.com/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+){1,10}/-/(issues|merge_requests)/[0-9]+$')
          OR (provider = 'bitbucket' AND external_url ~ '^https://bitbucket\.org/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(issues|pull-requests)/[0-9]+$')
        )
      );
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_author_login_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      DROP CONSTRAINT github_task_link_author_login_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_author_login_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_author_login_provider_check
      CHECK (author_login IS NULL OR author_login ~ '^[A-Za-z0-9_.-]{1,100}(?:\[bot\])?$');
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_latest_commit_sha_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_latest_commit_sha_check
      CHECK (latest_commit_sha IS NULL OR latest_commit_sha ~ '^[0-9a-f]{7,40}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_latest_commit_message_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_latest_commit_message_check
      CHECK (latest_commit_message IS NULL OR pg_catalog.char_length(latest_commit_message) <= 200);
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_sync_delivery'::regclass
       AND conname = 'github_sync_delivery_repo_full_name_check'
  ) THEN
    ALTER TABLE ludy_projects.github_sync_delivery
      DROP CONSTRAINT github_sync_delivery_repo_full_name_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_sync_delivery'::regclass
       AND conname = 'github_sync_delivery_repo_full_name_provider_check'
  ) THEN
    ALTER TABLE ludy_projects.github_sync_delivery
      ADD CONSTRAINT github_sync_delivery_repo_full_name_provider_check
      CHECK (
        repo_full_name IS NULL
        OR (
          repo_full_name ~ '^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100}){1,10}$'
          AND pg_catalog.char_length(repo_full_name) <= 255
        )
      );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Multi-provider webhook hook & binding lookup definers
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module verifies caller org admin role and active git provider connection
CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_hook_set(p_connection_id uuid, p_hook_key_sha256 text)
RETURNS TABLE (hook_id uuid, created boolean, generation integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_existing_id uuid;
  v_gen integer;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'GITHUB_HOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_connection_id IS NULL OR p_hook_key_sha256 IS NULL OR p_hook_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'GITHUB_HOOK_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.channel_connection c
    WHERE c.org_id = v_org
      AND c.id = p_connection_id
      AND c.provider IN ('github_pat', 'gitlab_pat', 'bitbucket_token')
      AND c.status = 'active'
  ) THEN
    RAISE EXCEPTION 'GITHUB_HOOK_CONNECTION_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT h.id INTO v_existing_id
  FROM ludy_projects.github_webhook_hook h
  WHERE h.org_id = v_org AND h.channel_connection_id = p_connection_id
  FOR UPDATE;

  IF v_existing_id IS NULL THEN
    INSERT INTO ludy_projects.github_webhook_hook (org_id, channel_connection_id, hook_key_sha256, created_by)
    VALUES (v_org, p_connection_id, p_hook_key_sha256, v_user)
    RETURNING ludy_projects.github_webhook_hook.id, ludy_projects.github_webhook_hook.generation
      INTO v_existing_id, v_gen;
    RETURN QUERY SELECT v_existing_id, true, v_gen;
    RETURN;
  END IF;

  DELETE FROM ludy_projects.github_webhook_notice n
  WHERE n.org_id = v_org AND n.hook_id = v_existing_id;

  UPDATE ludy_projects.github_webhook_hook h
  SET hook_key_sha256 = p_hook_key_sha256,
      generation = h.generation + 1,
      reject_token = ludy_kernel.uuid_v7(),
      refusals = 0,
      refusals_window_started_at = NULL,
      stopped_at = NULL,
      rotated_at = pg_catalog.clock_timestamp()
  WHERE h.org_id = v_org AND h.id = v_existing_id
  RETURNING h.generation INTO v_gen;

  RETURN QUERY SELECT v_existing_id, false, v_gen;
END $$;

-- migration-lint: cross-module checks active tenant, org_app_on('projects'), and active git provider connection
CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_hook_find(p_key_sha256 text)
RETURNS TABLE (hook_id uuid, org_id uuid, generation integer, stopped boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hook uuid;
  v_org uuid;
  v_conn uuid;
  v_gen integer;
  v_stopped boolean;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT h.id, h.org_id, h.channel_connection_id, h.generation, (h.stopped_at IS NOT NULL)
  INTO v_hook, v_org, v_conn, v_gen, v_stopped
  FROM ludy_projects.github_webhook_hook h
  WHERE h.hook_key_sha256 = p_key_sha256;

  IF v_hook IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'projects')
  ) THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.channel_connection c
    WHERE c.org_id = v_org
      AND c.id = v_conn
      AND c.provider IN ('github_pat', 'gitlab_pat', 'bitbucket_token')
      AND c.status = 'active'
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT v_hook, v_org, v_gen, v_stopped;
END $$;

-- Provider-specific hook lookup so /gitlab/webhook/:hookKey cannot accept a github_pat or bitbucket_token hookKey.
-- migration-lint: cross-module checks active tenant, org_app_on('projects'), and matching git provider connection
CREATE OR REPLACE FUNCTION ludy_projects.git_webhook_hook_find(p_key_sha256 text, p_conn_provider text)
RETURNS TABLE (hook_id uuid, org_id uuid, generation integer, stopped boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hook uuid;
  v_org uuid;
  v_conn uuid;
  v_gen integer;
  v_stopped boolean;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$'
     OR p_conn_provider IS NULL OR p_conn_provider NOT IN ('github_pat', 'gitlab_pat', 'bitbucket_token') THEN
    RETURN;
  END IF;

  SELECT h.id, h.org_id, h.channel_connection_id, h.generation, (h.stopped_at IS NOT NULL)
  INTO v_hook, v_org, v_conn, v_gen, v_stopped
  FROM ludy_projects.github_webhook_hook h
  WHERE h.hook_key_sha256 = p_key_sha256;

  IF v_hook IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'projects')
  ) THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.channel_connection c
    WHERE c.org_id = v_org
      AND c.id = v_conn
      AND c.provider = p_conn_provider
      AND c.status = 'active'
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT v_hook, v_org, v_gen, v_stopped;
END $$;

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
       'Merge Request Hook',
       'Issue Hook',
       'Push Hook',
       'pullrequest:created',
       'pullrequest:updated',
       'pullrequest:fulfilled',
       'pullrequest:rejected',
       'issue:created',
       'issue:updated',
       'repo:push'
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

-- migration-lint: cross-module claims pending webhook notices for active github_pat, gitlab_pat, and bitbucket_token connections
CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_hook_claim(p_limit integer)
RETURNS TABLE (
  org_id uuid,
  reject_token uuid,
  connection_id uuid,
  delivery_id text,
  event_type text,
  signature_256 text,
  body bytea,
  generation integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_cutoff timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'GITHUB_WEBHOOK_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  PERFORM ludy_projects.github_webhook_sweep();
  v_cutoff := pg_catalog.clock_timestamp() - interval '10 minutes';

  RETURN QUERY
  WITH claimed AS (
    DELETE FROM ludy_projects.github_webhook_notice n
    WHERE (n.org_id, n.id) IN (
      SELECT q.org_id, q.id
      FROM ludy_projects.github_webhook_notice q
      ORDER BY q.received_at, q.id
      LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 200)
      FOR UPDATE SKIP LOCKED
    )
    RETURNING n.org_id AS c_org, n.hook_id AS c_hook, n.delivery_id AS c_delivery_id, n.event_type AS c_event_type, n.signature_256 AS c_signature_256, n.body AS c_body, n.received_at AS c_received_at, n.id AS c_id
  )
  SELECT CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN cl.c_org END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN h.reject_token END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN h.channel_connection_id END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN cl.c_delivery_id END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN cl.c_event_type END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN cl.c_signature_256 END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN cl.c_body END,
         CASE WHEN cl.c_received_at >= v_cutoff AND t.org_id IS NOT NULL THEN h.generation END
  FROM claimed cl
  LEFT JOIN ludy_projects.github_webhook_hook h
    ON h.org_id = cl.c_org AND h.id = cl.c_hook AND h.stopped_at IS NULL
  LEFT JOIN ludy_kernel.channel_connection c
    ON c.org_id = h.org_id
   AND c.id = h.channel_connection_id
   AND c.provider IN ('github_pat', 'gitlab_pat', 'bitbucket_token')
   AND c.status = 'active'
  LEFT JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'projects')
  ORDER BY cl.c_received_at, cl.c_id;
END $$;

-- Worker-only binding lookup across github_pat, gitlab_pat, and bitbucket_token using external_repo_id or repo_full_name.
-- migration-lint: cross-module checks active tenant, org_app_on('projects'), and active git provider channel_connection
CREATE OR REPLACE FUNCTION ludy_projects.git_provider_org_bindings(
  p_org_id uuid,
  p_connection_id uuid,
  p_provider text,
  p_external_repo_id text,
  p_repo_full_name text DEFAULT NULL
)
RETURNS TABLE (
  org_id uuid,
  project_id uuid,
  binding_id uuid,
  channel_connection_id uuid,
  task_key_prefix text,
  auto_link_mentions boolean,
  auto_link_branch boolean,
  inbound_in_progress_on_pr boolean,
  inbound_done_on_merge boolean,
  inbound_col_in_progress uuid,
  inbound_col_in_review uuid,
  inbound_col_done uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_WEBHOOK_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org_id IS NULL OR p_connection_id IS NULL
     OR p_provider IS NULL OR p_provider NOT IN ('github', 'gitlab', 'bitbucket')
     OR (p_external_repo_id IS NULL AND p_repo_full_name IS NULL) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT b.org_id, b.project_id, b.id, b.channel_connection_id, b.task_key_prefix,
         b.auto_link_mentions, b.auto_link_branch, b.inbound_in_progress_on_pr, b.inbound_done_on_merge,
         b.inbound_col_in_progress, b.inbound_col_in_review, b.inbound_col_done
  FROM ludy_kernel.channel_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = p_org_id AND t.status = 'active' AND ludy_kernel.org_app_on(p_org_id, 'projects')
  JOIN ludy_projects.github_project_binding b ON b.org_id = p_org_id AND b.channel_connection_id = c.id
  JOIN ludy_projects.project p ON p.org_id = p_org_id AND p.id = b.project_id AND p.status <> 'archived' AND NOT p.is_template
  JOIN ludy_projects.github_project_repo r ON r.org_id = p_org_id AND r.binding_id = b.id
  WHERE c.org_id = p_org_id
    AND c.id = p_connection_id
    AND c.provider IN ('github_pat', 'gitlab_pat', 'bitbucket_token')
    AND c.status = 'active'
    AND b.provider = p_provider
    AND b.github_enabled = true
    AND b.auto_sync_inbound = true
    AND b.paused_at IS NULL
    AND r.provider = p_provider
    AND (
      (p_external_repo_id IS NOT NULL AND r.external_repo_id = p_external_repo_id)
      OR (p_repo_full_name IS NOT NULL AND pg_catalog.lower(r.repo_full_name) = pg_catalog.lower(p_repo_full_name))
    )
  ORDER BY b.org_id, b.project_id;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Function privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_projects.github_project_binding_guard(),
  ludy_projects.github_webhook_hook_set(uuid, text),
  ludy_projects.github_webhook_hook_find(text),
  ludy_projects.git_webhook_hook_find(text, text),
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea),
  ludy_projects.github_webhook_hook_claim(integer),
  ludy_projects.git_provider_org_bindings(uuid, uuid, text, text, text)
FROM PUBLIC;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_projects.github_project_binding_guard(), ludy_projects.github_webhook_hook_set(uuid, text), ludy_projects.github_webhook_hook_find(text), ludy_projects.git_webhook_hook_find(text, text), ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea), ludy_projects.github_webhook_hook_claim(integer), ludy_projects.git_provider_org_bindings(uuid, uuid, text, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_hook_find(text),
  ludy_projects.git_webhook_hook_find(text, text),
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea)
TO ludy_app;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_hook_set(uuid, text)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_hook_claim(integer),
  ludy_projects.git_provider_org_bindings(uuid, uuid, text, text, text)
TO ludy_worker;
