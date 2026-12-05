-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 12 Slice 3 (#6488, ADR-0065 D3): Deeper GitHub Sync on ADR-0060:
--   1. Adds opt-in inbound_reopen_on_issue_reopened on ludy_projects.github_project_binding (default false).
--   2. Adds review_state, ci_state, ci_details_url, and last_check_at on ludy_projects.github_task_link.
--   3. Extends github_webhook_pending_enqueue and github_webhook_hook_put event allowlists for
--      pull_request_review and check_suite.
--   4. Adds worker-only ludy_projects.github_create_issue_delivery_begin for idempotent outbound
--      GitHub issue creation claim in ludy_worker.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.github_project_binding
  ADD COLUMN IF NOT EXISTS inbound_reopen_on_issue_reopened boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_projects.github_task_link
  ADD COLUMN IF NOT EXISTS review_state text,
  ADD COLUMN IF NOT EXISTS ci_state text,
  ADD COLUMN IF NOT EXISTS ci_details_url text,
  ADD COLUMN IF NOT EXISTS last_check_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_review_state_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_review_state_check
      CHECK (review_state IS NULL OR review_state IN ('pending', 'approved', 'changes_requested', 'commented'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_ci_state_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_ci_state_check
      CHECK (ci_state IS NULL OR ci_state IN ('pending', 'success', 'failure', 'neutral'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.github_task_link'::regclass
       AND conname = 'github_task_link_ci_details_url_check'
  ) THEN
    ALTER TABLE ludy_projects.github_task_link
      ADD CONSTRAINT github_task_link_ci_details_url_check
      CHECK (ci_details_url IS NULL OR (pg_catalog.length(ci_details_url) <= 2048 AND ci_details_url ~ '^https://github\.com/'));
  END IF;
END $$;

-- Extend webhook event allowlists for pull_request_review and check_suite (ADR-0065 D3).
CREATE OR REPLACE FUNCTION ludy_projects.github_webhook_pending_enqueue(
  p_delivery_id text,
  p_event_type text,
  p_signature_256 text,
  p_installation_id bigint,
  p_body bytea
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_seq bigint;
BEGIN
  IF p_delivery_id IS NULL OR pg_catalog.char_length(p_delivery_id) NOT BETWEEN 1 AND 128
     OR p_event_type IS NULL OR p_event_type NOT IN (
       'issues',
       'pull_request',
       'pull_request_review',
       'check_suite',
       'push',
       'installation',
       'installation_repositories'
     )
     OR p_signature_256 IS NULL OR pg_catalog.char_length(p_signature_256) NOT BETWEEN 1 AND 128
     OR (p_installation_id IS NOT NULL AND p_installation_id <= 0)
     OR p_body IS NULL OR pg_catalog.octet_length(p_body) NOT BETWEEN 1 AND 262144 THEN
    RAISE EXCEPTION 'GITHUB_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy.github_webhook_pending_enqueue', 0));
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_projects.github_webhook_pending LIMIT 10001) s) >= 10000 THEN
    RAISE EXCEPTION 'GITHUB_WEBHOOK_BACKLOG' USING ERRCODE = '53400';
  END IF;

  INSERT INTO ludy_projects.github_webhook_pending (delivery_id, event_type, signature_256, installation_id, body)
  VALUES (p_delivery_id, p_event_type, p_signature_256, p_installation_id, p_body)
  RETURNING seq INTO v_seq;

  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN v_seq;
END $$;

-- migration-lint: cross-module checks active tenant, org_app_on('projects'), and active github_pat channel_connection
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
       'installation_repositories'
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
  WHERE c.org_id = v_org AND c.id = v_conn AND c.provider = 'github_pat' AND c.status = 'active'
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

-- Worker-only claim for human-confirmed outbound issue creation: prevents duplicate issue creation
-- across retries or concurrent triggers on the same (org, project, task, repo) while permitting clean retries
-- when a prior attempt settled as failed/skipped without linking an issue.
CREATE OR REPLACE FUNCTION ludy_projects.github_create_issue_delivery_begin(
  p_org_id uuid,
  p_project_id uuid,
  p_task_id uuid,
  p_delivery_id text,
  p_repo_full_name text
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_repo_lower text := pg_catalog.lower(pg_catalog.coalesce(p_repo_full_name, ''));
  v_idem_key text;
  v_id uuid;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_SYNC_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (v_ctx ->> 'kind') = 'member_briefing'
     OR (v_ctx_actor IS NOT NULL AND v_ctx_actor IS DISTINCT FROM 'system') THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'GITHUB_SYNC_ORG_MISMATCH' USING ERRCODE = '42501';
  END IF;

  IF p_org_id IS NULL OR p_project_id IS NULL OR p_task_id IS NULL
     OR p_delivery_id IS NULL OR pg_catalog.char_length(p_delivery_id) NOT BETWEEN 1 AND 128
     OR p_repo_full_name IS NULL OR p_repo_full_name !~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' THEN
    RAISE EXCEPTION 'GITHUB_CREATE_ISSUE_INVALID' USING ERRCODE = '22023';
  END IF;

  v_idem_key := 'create_issue:' || p_project_id::text || ':' || p_task_id::text || ':' || v_repo_lower;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy.github_create_issue:' || p_org_id::text || ':' || v_idem_key, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM ludy_projects.github_task_link l
    WHERE l.org_id = p_org_id
      AND l.project_id = p_project_id
      AND l.task_id = p_task_id
      AND l.kind = 'issue'
      AND pg_catalog.lower(l.repo_full_name) = v_repo_lower
  ) THEN
    RETURN NULL;
  END IF;

  -- Allow retry of a previously failed/skipped create_issue attempt, and recover stale queued claims > 10m.
  UPDATE ludy_projects.github_sync_delivery d
     SET idempotency_key = NULL
   WHERE d.org_id = p_org_id
     AND d.idempotency_key = v_idem_key
     AND d.delivery_id <> p_delivery_id
     AND (
       d.status IN ('failed', 'skipped')
       OR (d.status = 'queued' AND d.received_at <= pg_catalog.clock_timestamp() - interval '10 minutes')
     );

  SELECT d.id
    INTO v_id
  FROM ludy_projects.github_sync_delivery d
  WHERE d.org_id = p_org_id
    AND d.project_id = p_project_id
    AND d.direction = 'outbound'
    AND d.delivery_id = p_delivery_id
  FOR UPDATE;

  IF FOUND THEN
    UPDATE ludy_projects.github_sync_delivery d
       SET attempt_count = d.attempt_count + 1,
           error_code = NULL,
           received_at = pg_catalog.clock_timestamp()
     WHERE d.id = v_id
       AND d.status = 'queued'
       AND (d.error_code = 'RETRY_PENDING' OR d.error_code IS NULL OR d.received_at <= pg_catalog.clock_timestamp() - interval '5 minutes')
       AND d.attempt_count < 5
    RETURNING d.id INTO v_id;
    RETURN v_id;
  END IF;

  INSERT INTO ludy_projects.github_sync_delivery (
    org_id,
    project_id,
    direction,
    delivery_id,
    event_type,
    repo_full_name,
    external_number,
    task_id,
    idempotency_key,
    target_remote_state,
    status
  )
  VALUES (
    p_org_id,
    p_project_id,
    'outbound',
    p_delivery_id,
    'issues.create',
    p_repo_full_name,
    NULL,
    p_task_id,
    v_idem_key,
    'open',
    'queued'
  )
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_projects.github_webhook_pending_enqueue(text, text, text, bigint, bytea),
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea),
  ludy_projects.github_create_issue_delivery_begin(uuid, uuid, uuid, text, text)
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
      'REVOKE ALL ON FUNCTION ludy_projects.github_webhook_pending_enqueue(text, text, text, bigint, bytea), ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea), ludy_projects.github_create_issue_delivery_begin(uuid, uuid, uuid, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_webhook_pending_enqueue(text, text, text, bigint, bytea),
  ludy_projects.github_webhook_hook_put(uuid, text, integer, text, text, text, bytea)
TO ludy_app;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_create_issue_delivery_begin(uuid, uuid, uuid, text, text)
TO ludy_worker;
