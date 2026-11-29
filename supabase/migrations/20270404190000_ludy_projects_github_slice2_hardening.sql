-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects GitHub Integration Slice 2 hardening (#5223, follow-up to #5159 / PR #5178):
--   1. Prevents in-flight outbound done <-> reopen toggle overwrite races by distinguishing IN_FLIGHT /
--      SUPERSEDED_IN_FLIGHT deliveries, preserving compensating outbound enqueues past Layer 2 when an
--      in-flight opposite delivery was superseded, holding sibling dispatch while an earlier attempt is
--      actively mid-flight (5m crash TTL), guarding stale record_outbound against newer applied deliveries,
--      and preventing finish/finalize from overwriting 'skipped' to 'applied'.
--   2. Restates ludy_projects.github_outbound_enqueue_for_task with inline member_briefing rejection
--      (AGENT_FORBIDDEN 42501) and MEMBERS role-check symmetry matching projects.github.outbound_enqueue.
--   3. Fixes ludy_projects.github_outbound_has_work() volatility from STABLE to VOLATILE for clock_timestamp().
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Context-bound outbound enqueue with inline MEMBERS/briefing guards & race-safe superseding
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module verifies org_app_on('projects'), active tenant, tenant_member role, and active GitHub channel_connection in caller tx
CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_enqueue_for_task(
  p_task_id uuid,
  p_prev_status text,
  p_next_status text,
  p_event_at timestamptz DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_uid uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := COALESCE(p_event_at, pg_catalog.clock_timestamp());
  v_wall_now timestamptz := pg_catalog.clock_timestamp();
  v_target_state text;
  v_has_inflight_opposite boolean;
  v_delivery_id uuid;
  v_count integer := 0;
  v_link record;
BEGIN
  IF (v_ctx ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_org IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'GITHUB_SYNC_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;

  -- Reject 'agent' actor contexts because agent_write_guard restricts direct agent writes on github_sync_delivery;
  -- agent task transitions emit an outbox event relayed as 'system' via projects.github.outbound_enqueue_system.
  IF v_actor NOT IN ('user', 'system') THEN
    RETURN 0;
  END IF;

  -- Inline role-check symmetry with projects.github.outbound_enqueue's MEMBERS gate:
  -- human callers must hold owner, admin, or member membership in the active org.
  IF v_actor = 'user' AND (
    v_uid IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = v_org
        AND m.user_id = v_uid
        AND m.role IN ('owner', 'admin', 'member')
    )
  ) THEN
    RAISE EXCEPTION 'GITHUB_SYNC_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_task_id IS NULL OR p_prev_status IS NULL OR p_next_status IS NULL OR p_prev_status = p_next_status THEN
    RETURN 0;
  END IF;

  IF p_next_status = 'done' THEN
    v_target_state := 'closed';
  ELSIF p_prev_status = 'done' AND p_next_status IN ('todo', 'in_progress', 'waiting', 'in_review') THEN
    v_target_state := 'open';
  ELSE
    RETURN 0;
  END IF;

  IF NOT ludy_kernel.org_app_on(v_org, 'projects') THEN
    RETURN 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active'
  ) THEN
    RETURN 0;
  END IF;

  FOR v_link IN
    SELECT l.id AS link_id, l.project_id, l.repo_full_name, l.external_number, l.external_state
    FROM ludy_projects.project_task pt
    JOIN ludy_projects.project p
      ON p.org_id = pt.org_id AND p.id = pt.project_id
    JOIN ludy_projects.github_project_binding b
      ON b.org_id = pt.org_id AND b.project_id = pt.project_id
    JOIN ludy_kernel.channel_connection c
      ON c.org_id = b.org_id AND c.id = b.channel_connection_id
    JOIN ludy_projects.github_task_link l
      ON l.org_id = pt.org_id AND l.project_id = pt.project_id AND l.task_id = pt.task_id
    JOIN ludy_projects.github_project_repo r
      ON r.org_id = l.org_id AND r.project_id = l.project_id
     AND pg_catalog.lower(r.repo_full_name) = pg_catalog.lower(l.repo_full_name)
    WHERE pt.org_id = v_org
      AND pt.task_id = p_task_id
      AND p.status <> 'archived'
      AND NOT p.is_template
      AND (
        ludy_projects.actor_bypasses_private_projects()
        OR ludy_projects.project_visible(v_org, p.id)
      )
      AND b.github_enabled = true
      AND b.outbound_close_issue_on_done = true
      AND b.paused_at IS NULL
      AND c.status = 'active'
      AND l.kind = 'issue'
      AND l.hydrating = false
    ORDER BY l.created_at ASC, l.id ASC
  LOOP
    -- Cancel superseded queued outbound deliveries for the same linked issue so rapid toggles cannot replay out of order.
    -- Track whether an active or already-attempted opposite-state delivery was superseded before record_outbound converged.
    WITH superseded AS (
      UPDATE ludy_projects.github_sync_delivery d
         SET status = 'skipped',
             error_code = CASE
               WHEN d.error_code = 'IN_FLIGHT' THEN 'SUPERSEDED_IN_FLIGHT'
               ELSE 'SUPERSEDED'
             END,
             summary = 'Superseded by newer task status transition',
             processed_at = v_now
       WHERE d.org_id = v_org
         AND d.link_id = v_link.link_id
         AND d.direction = 'outbound'
         AND d.status = 'queued'
      RETURNING d.attempt_count, d.target_remote_state
    )
    SELECT (
      EXISTS (
        SELECT 1
        FROM superseded s
        WHERE s.attempt_count > 0
          AND s.target_remote_state IS DISTINCT FROM v_target_state
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_projects.github_sync_delivery d
        WHERE d.org_id = v_org
          AND d.link_id = v_link.link_id
          AND d.direction = 'outbound'
          AND d.status = 'skipped'
          AND d.error_code = 'SUPERSEDED_IN_FLIGHT'
          AND d.target_remote_state IS DISTINCT FROM v_target_state
          AND d.next_attempt_at > v_wall_now - interval '5 minutes'
      )
    ) INTO v_has_inflight_opposite;

    -- Layer 2 loop-breaker: skip enqueue when linked issue state already matches desired remote state,
    -- unless an in-flight or previously attempted opposite-state delivery may still change remote state.
    IF v_link.external_state NOT IN ('open', 'closed')
       OR (v_link.external_state = v_target_state AND NOT v_has_inflight_opposite) THEN
      CONTINUE;
    END IF;

    v_delivery_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_projects.github_sync_delivery (
      id, org_id, project_id, direction, delivery_id, event_type,
      repo_full_name, external_number, task_id, link_id,
      idempotency_key, target_remote_state, status, received_at, next_attempt_at
    )
    VALUES (
      v_delivery_id,
      v_org,
      v_link.project_id,
      'outbound',
      'outbound:' || v_delivery_id::text,
      'issues.state',
      v_link.repo_full_name,
      v_link.external_number,
      p_task_id,
      v_link.link_id,
      'outbound:' || v_delivery_id::text,
      v_target_state,
      'queued',
      v_now,
      v_now
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

-- ---------------------------------------------------------------------------
-- 2. VOLATILE readiness probe and serialized sweep / defer / claim / finalize definers
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module checks ludy_kernel.org_app_on('projects') before waking outbound sweep
CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_has_work()
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_SYNC_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'GITHUB_SYNC_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_projects.github_sync_delivery d
    WHERE d.direction = 'outbound'
      AND d.status = 'queued'
      AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
      AND d.attempt_count < 5
      AND d.next_attempt_at <= v_now
      AND d.received_at > v_now - interval '8 hours'
      AND ludy_kernel.org_app_on(d.org_id, 'projects')
      AND (
        d.link_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_projects.github_sync_delivery inflight
          WHERE inflight.org_id = d.org_id
            AND inflight.link_id = d.link_id
            AND inflight.direction = 'outbound'
            AND inflight.id <> d.id
            AND inflight.error_code IN ('IN_FLIGHT', 'SUPERSEDED_IN_FLIGHT')
            AND inflight.next_attempt_at > v_now - interval '5 minutes'
        )
      )
    LIMIT 1
  )
  OR EXISTS (
    SELECT 1
    FROM ludy_projects.github_sync_delivery d
    WHERE d.direction = 'outbound'
      AND d.status = 'queued'
      AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
      AND d.received_at <= v_now - interval '8 hours'
    LIMIT 1
  )
  OR EXISTS (
    SELECT 1
    FROM ludy_projects.github_sync_delivery d
    WHERE d.direction = 'outbound'
      AND d.status = 'queued'
      AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
      AND d.attempt_count >= 5
    LIMIT 1
  );
END $$;

-- migration-lint: cross-module checks ludy_kernel.org_app_on('projects') to exclude off-app orgs from sweep dispatch
CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_sweep(p_limit integer DEFAULT 100)
RETURNS TABLE (
  id uuid,
  org_id uuid,
  project_id uuid,
  task_id uuid,
  link_id uuid,
  repo_full_name text,
  external_number integer,
  target_remote_state text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_SYNC_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'GITHUB_SYNC_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_projects.github_sync_delivery d
     SET status = 'skipped',
         error_code = 'EXPIRED',
         summary = 'Outbound delivery expired before execution',
         processed_at = v_now
   WHERE d.direction = 'outbound'
     AND d.status = 'queued'
     AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
     AND d.received_at <= v_now - interval '8 hours';

  UPDATE ludy_projects.github_sync_delivery d
     SET status = 'failed',
         error_code = 'MAX_ATTEMPTS',
         summary = 'Outbound delivery retry cap reached',
         processed_at = v_now
   WHERE d.direction = 'outbound'
     AND d.status = 'queued'
     AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
     AND d.attempt_count >= 5;

  RETURN QUERY
  SELECT d.id, d.org_id, d.project_id, d.task_id, d.link_id,
         d.repo_full_name, d.external_number, d.target_remote_state
  FROM ludy_projects.github_sync_delivery d
  WHERE d.direction = 'outbound'
    AND d.status = 'queued'
    AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
    AND d.attempt_count < 5
    AND d.next_attempt_at <= v_now
    AND d.received_at > v_now - interval '8 hours'
    AND ludy_kernel.org_app_on(d.org_id, 'projects')
    AND (
      d.link_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM ludy_projects.github_sync_delivery inflight
        WHERE inflight.org_id = d.org_id
          AND inflight.link_id = d.link_id
          AND inflight.direction = 'outbound'
          AND inflight.id <> d.id
          AND inflight.error_code IN ('IN_FLIGHT', 'SUPERSEDED_IN_FLIGHT')
          AND inflight.next_attempt_at > v_now - interval '5 minutes'
      )
    )
  ORDER BY d.next_attempt_at ASC, d.received_at ASC, d.id ASC
  LIMIT v_limit;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_defer(
  p_org_id uuid,
  p_delivery_id uuid DEFAULT NULL,
  p_delay_seconds integer DEFAULT 900
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_delay integer := LEAST(GREATEST(COALESCE(p_delay_seconds, 900), 1), 3600);
  v_count integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_SYNC_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (v_ctx ->> 'kind') = 'member_briefing'
     OR (v_ctx_actor IS NOT NULL AND v_ctx_actor IS DISTINCT FROM 'system') THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_org_id IS NULL THEN
    RETURN 0;
  END IF;
  IF v_ctx_org IS NOT NULL AND v_ctx_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'GITHUB_SYNC_ORG_MISMATCH' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_projects.github_sync_delivery d
     SET next_attempt_at = v_now + pg_catalog.make_interval(secs => v_delay)
   WHERE d.org_id = p_org_id
     AND d.direction = 'outbound'
     AND d.status = 'queued'
     AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
     AND d.attempt_count < 5
     AND d.received_at > v_now - interval '8 hours'
     AND d.next_attempt_at <= v_now
     AND (p_delivery_id IS NULL OR d.id = p_delivery_id);

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_delivery_claim(p_org_id uuid, p_delivery_id uuid)
RETURNS TABLE (
  id uuid,
  project_id uuid,
  task_id uuid,
  link_id uuid,
  repo_full_name text,
  external_number integer,
  target_remote_state text,
  attempt_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_now timestamptz := pg_catalog.clock_timestamp();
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

  RETURN QUERY
  UPDATE ludy_projects.github_sync_delivery d
     SET attempt_count = d.attempt_count + 1,
         error_code = 'IN_FLIGHT',
         next_attempt_at = v_now
   WHERE d.org_id = p_org_id
     AND d.id = p_delivery_id
     AND d.direction = 'outbound'
     AND d.status = 'queued'
     AND (d.error_code IS DISTINCT FROM 'IN_FLIGHT' OR d.next_attempt_at <= v_now - interval '5 minutes')
     AND d.attempt_count < 5
     AND d.received_at > v_now - interval '8 hours'
     AND (
       d.link_id IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM ludy_projects.github_sync_delivery inflight
         WHERE inflight.org_id = d.org_id
           AND inflight.link_id = d.link_id
           AND inflight.direction = 'outbound'
           AND inflight.id <> d.id
           AND inflight.error_code IN ('IN_FLIGHT', 'SUPERSEDED_IN_FLIGHT')
           AND inflight.next_attempt_at > v_now - interval '5 minutes'
       )
     )
  RETURNING d.id, d.project_id, d.task_id, d.link_id,
            d.repo_full_name, d.external_number, d.target_remote_state, d.attempt_count;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_delivery_is_active(p_org_id uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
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

  RETURN EXISTS (
    SELECT 1
    FROM ludy_projects.github_sync_delivery d
    WHERE d.org_id = p_org_id
      AND d.id = p_id
      AND d.direction = 'outbound'
      AND d.status = 'queued'
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_delivery_can_record(p_org_id uuid, p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_link_id uuid;
  v_received_at timestamptz;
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

  SELECT d.link_id, d.received_at
    INTO v_link_id, v_received_at
  FROM ludy_projects.github_sync_delivery d
  WHERE d.org_id = p_org_id
    AND d.id = p_id
    AND d.direction = 'outbound';

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_link_id IS NULL THEN
    RETURN true;
  END IF;

  RETURN NOT EXISTS (
    SELECT 1
    FROM ludy_projects.github_sync_delivery newer
    WHERE newer.org_id = p_org_id
      AND newer.link_id = v_link_id
      AND newer.direction = 'outbound'
      AND newer.status = 'applied'
      AND (newer.received_at, newer.id) > (v_received_at, p_id)
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_outbound_delivery_finalize(
  p_org_id uuid,
  p_id uuid,
  p_status text,
  p_task_id uuid,
  p_error_code text,
  p_summary text
)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_prev_status text;
  v_prev_error text;
  v_final_status text;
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

  SELECT d.status, d.error_code
    INTO v_prev_status, v_prev_error
  FROM ludy_projects.github_sync_delivery d
  WHERE d.org_id = p_org_id AND d.id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'skipped';
  END IF;

  IF p_status = 'queued' THEN
    IF v_prev_status = 'queued' THEN
      UPDATE ludy_projects.github_sync_delivery d
         SET error_code = CASE WHEN d.error_code = 'IN_FLIGHT' THEN 'RETRY_PENDING' ELSE d.error_code END
       WHERE d.org_id = p_org_id AND d.id = p_id
      RETURNING d.status INTO v_final_status;
      RETURN v_final_status;
    END IF;
    IF v_prev_status = 'skipped' AND v_prev_error = 'SUPERSEDED_IN_FLIGHT' THEN
      UPDATE ludy_projects.github_sync_delivery d
         SET error_code = 'SUPERSEDED'
       WHERE d.org_id = p_org_id AND d.id = p_id
      RETURNING d.status INTO v_final_status;
      PERFORM pg_catalog.pg_notify('ludy_outbox', '');
      RETURN v_final_status;
    END IF;
    RETURN v_prev_status;
  END IF;

  IF v_prev_status = 'queued' THEN
    UPDATE ludy_projects.github_sync_delivery d
       SET status = p_status,
           task_id = p_task_id,
           error_code = CASE WHEN p_error_code IS NULL THEN NULL ELSE pg_catalog.left(p_error_code, 64) END,
           summary = CASE WHEN p_summary IS NULL THEN NULL ELSE pg_catalog.left(p_summary, 500) END,
           processed_at = v_now
     WHERE d.org_id = p_org_id AND d.id = p_id
    RETURNING d.status INTO v_final_status;
    RETURN v_final_status;
  END IF;

  IF v_prev_status = 'skipped' AND v_prev_error = 'SUPERSEDED_IN_FLIGHT' THEN
    UPDATE ludy_projects.github_sync_delivery d
       SET error_code = 'SUPERSEDED'
     WHERE d.org_id = p_org_id AND d.id = p_id
    RETURNING d.status INTO v_final_status;
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
    RETURN v_final_status;
  END IF;

  RETURN v_prev_status;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.github_sync_delivery_finish(
  p_org_id uuid,
  p_id uuid,
  p_status text,
  p_task_id uuid,
  p_error_code text,
  p_summary text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_prev_status text;
  v_prev_error text;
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

  SELECT d.status, d.error_code
    INTO v_prev_status, v_prev_error
  FROM ludy_projects.github_sync_delivery d
  WHERE d.org_id = p_org_id AND d.id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_prev_status = 'queued' THEN
    UPDATE ludy_projects.github_sync_delivery d
       SET status = p_status,
           task_id = p_task_id,
           error_code = CASE WHEN p_error_code IS NULL THEN NULL ELSE pg_catalog.left(p_error_code, 64) END,
           summary = CASE WHEN p_summary IS NULL THEN NULL ELSE pg_catalog.left(p_summary, 500) END,
           processed_at = pg_catalog.clock_timestamp()
     WHERE d.org_id = p_org_id AND d.id = p_id;
  ELSIF v_prev_status = 'skipped' AND v_prev_error = 'SUPERSEDED_IN_FLIGHT' THEN
    UPDATE ludy_projects.github_sync_delivery d
       SET error_code = 'SUPERSEDED'
     WHERE d.org_id = p_org_id AND d.id = p_id;
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
END $$;

REVOKE ALL ON FUNCTION
  ludy_projects.github_outbound_enqueue_for_task(uuid, text, text, timestamptz),
  ludy_projects.github_outbound_has_work(),
  ludy_projects.github_outbound_sweep(integer),
  ludy_projects.github_outbound_defer(uuid, uuid, integer),
  ludy_projects.github_outbound_delivery_claim(uuid, uuid),
  ludy_projects.github_outbound_delivery_is_active(uuid, uuid),
  ludy_projects.github_outbound_delivery_can_record(uuid, uuid),
  ludy_projects.github_outbound_delivery_finalize(uuid, uuid, text, uuid, text, text),
  ludy_projects.github_sync_delivery_finish(uuid, uuid, text, uuid, text, text)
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
      'REVOKE ALL ON FUNCTION ludy_projects.github_outbound_enqueue_for_task(uuid, text, text, timestamptz), ludy_projects.github_outbound_has_work(), ludy_projects.github_outbound_sweep(integer), ludy_projects.github_outbound_defer(uuid, uuid, integer), ludy_projects.github_outbound_delivery_claim(uuid, uuid), ludy_projects.github_outbound_delivery_is_active(uuid, uuid), ludy_projects.github_outbound_delivery_can_record(uuid, uuid), ludy_projects.github_outbound_delivery_finalize(uuid, uuid, text, uuid, text, text), ludy_projects.github_sync_delivery_finish(uuid, uuid, text, uuid, text, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_outbound_enqueue_for_task(uuid, text, text, timestamptz)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_projects.github_outbound_has_work(),
  ludy_projects.github_outbound_sweep(integer),
  ludy_projects.github_outbound_defer(uuid, uuid, integer),
  ludy_projects.github_outbound_delivery_claim(uuid, uuid),
  ludy_projects.github_outbound_delivery_is_active(uuid, uuid),
  ludy_projects.github_outbound_delivery_can_record(uuid, uuid),
  ludy_projects.github_outbound_delivery_finalize(uuid, uuid, text, uuid, text, text),
  ludy_projects.github_sync_delivery_finish(uuid, uuid, text, uuid, text, text)
TO ludy_worker;
