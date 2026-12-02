-- SPDX-License-Identifier: AGPL-3.0-only
-- Tracks unresolved platform hide/unhide uncertainty on conversation_message and defines the worker-only paginated
-- query for stale comment hides (#2331 item 6).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS hide_uncertain boolean NOT NULL DEFAULT false;
GRANT UPDATE (hide_uncertain) ON ludy_kernel.conversation_message TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stale_hides(
  p_limit integer,
  p_after_org uuid DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
)
RETURNS TABLE (
  org_id uuid,
  message_id uuid,
  hide_attempt integer,
  dead_lettered boolean,
  cursor_org uuid,
  cursor_id uuid
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000);
  v_batch integer := LEAST(GREATEST(v_limit * 4, 500), 1000);
  v_jobs boolean := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
  v_after_org uuid := p_after_org;
  v_after_id uuid := p_after_id;
  v_last_org uuid;
  v_last_id uuid;
  v_scanned integer := 0;
  v_found integer := 0;
  v_pages integer := 0;
  v_live_keys text[] := ARRAY[]::text[];
  v_live_legacy text[] := ARRAY[]::text[];
  v_failed_keys text[] := ARRAY[]::text[];
  rec record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.hide_request IS NOT NULL) THEN
    RETURN;
  END IF;

  -- Snapshot live and recent dead-lettered hide job keys once per call instead of scanning ludy_jobs.job per page.
  IF v_jobs THEN
    SELECT
      COALESCE(
        pg_catalog.array_agg(DISTINCT (j.data->>'orgId') || ':' || (j.data->>'messageId') || ':' || (j.data->>'hideAttempt'))
          FILTER (WHERE j.data->>'hideAttempt' IS NOT NULL),
        ARRAY[]::text[]
      ),
      COALESCE(
        pg_catalog.array_agg(DISTINCT (j.data->>'orgId') || ':' || (j.data->>'messageId'))
          FILTER (WHERE j.data->>'hideAttempt' IS NULL),
        ARRAY[]::text[]
      )
    INTO v_live_keys, v_live_legacy
    FROM ludy_jobs.job j
    WHERE j.name = 'kernel-conversation-reply'
      AND j.state IN ('created', 'retry', 'active')
      AND j.data->>'action' = 'hide';

    SELECT
      COALESCE(
        pg_catalog.array_agg(DISTINCT (j.data->>'orgId') || ':' || (j.data->>'messageId') || ':' || (j.data->>'hideAttempt')),
        ARRAY[]::text[]
      )
    INTO v_failed_keys
    FROM ludy_jobs.job j
    WHERE j.name = 'kernel-conversation-reply'
      AND j.state = 'failed'
      AND j.completed_on IS NOT NULL
      AND j.completed_on >= pg_catalog.now() - pg_catalog.make_interval(days => 7)
      AND j.completed_on < pg_catalog.now() - pg_catalog.make_interval(mins => 1)
      AND j.data->>'action' = 'hide'
      AND j.data->>'hideAttempt' IS NOT NULL
      AND j.singleton_key LIKE ((j.data->>'orgId') || ':kernel-conversation-reply:hide:' || (j.data->>'messageId') || ':%')
      AND (j.group_id IS NULL OR j.group_id = (j.data->>'orgId') || ':kernel-conversation-reply:org');
  END IF;

  LOOP
    v_pages := v_pages + 1;
    v_last_org := NULL;
    v_last_id := NULL;
    v_scanned := 0;

    FOR rec IN
      WITH candidates AS (
        SELECT
          m.org_id,
          m.id,
          m.hide_attempt
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
        WHERE m.hide_request IS NOT NULL
          AND (
            v_after_org IS NULL
            OR (m.org_id, m.id) > (v_after_org, COALESCE(v_after_id, '00000000-0000-0000-0000-000000000000'::uuid))
          )
        ORDER BY m.org_id, m.id
        LIMIT v_batch
      ),
      evaluated AS (
        SELECT
          c.org_id,
          c.id AS message_id,
          c.hide_attempt,
          ((c.org_id::text || ':' || c.id::text || ':' || c.hide_attempt::text) = ANY(v_failed_keys)) AS is_dead_lettered,
          (
            (c.org_id::text || ':' || c.id::text) = ANY(v_live_legacy)
            OR (c.org_id::text || ':' || c.id::text || ':' || c.hide_attempt::text) = ANY(v_live_keys)
          ) AS has_live_job,
          EXISTS (
            SELECT 1
            FROM ludy_kernel.external_call ec
            WHERE ec.org_id = c.org_id
              AND ec.key = 'conversation.hide:' || c.id::text || ':' || c.hide_attempt::text
              AND ec.state IN ('started', 'ambiguous')
              AND ec.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 10)
          ) AS has_stale_call
        FROM candidates c
      )
      SELECT
        e.org_id,
        e.message_id,
        e.hide_attempt,
        e.is_dead_lettered,
        (NOT e.has_live_job AND (e.has_stale_call OR e.is_dead_lettered)) AS is_stale
      FROM evaluated e
      ORDER BY e.org_id, e.message_id
    LOOP
      v_scanned := v_scanned + 1;
      v_last_org := rec.org_id;
      v_last_id := rec.message_id;
      IF rec.is_stale THEN
        org_id := rec.org_id;
        message_id := rec.message_id;
        hide_attempt := rec.hide_attempt;
        dead_lettered := rec.is_dead_lettered;
        cursor_org := NULL;
        cursor_id := NULL;
        RETURN NEXT;
        v_found := v_found + 1;
        EXIT WHEN v_found >= v_limit;
      END IF;
    END LOOP;

    EXIT WHEN v_found >= v_limit OR v_scanned < v_batch OR v_pages >= 20;
    v_after_org := v_last_org;
    v_after_id := v_last_id;
  END LOOP;

  IF v_last_org IS NOT NULL AND (v_found >= v_limit OR (v_pages >= 20 AND v_scanned >= v_batch)) THEN
    org_id := NULL;
    message_id := NULL;
    hide_attempt := NULL;
    dead_lettered := NULL;
    cursor_org := v_last_org;
    cursor_id := v_last_id;
    RETURN NEXT;
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_stale_hides(integer, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_stale_hides(integer, uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_stale_hides(integer, uuid, uuid) TO ludy_worker;
