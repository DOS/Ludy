-- SPDX-License-Identifier: AGPL-3.0-only
-- Tracks unresolved platform hide/unhide uncertainty (with timestamp), observation ordering timestamp, request
-- timestamps, and outbox event ids on conversation_message, and defines the worker-only paginated query for stale
-- comment hides (#2331 item 6).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS hide_uncertain boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hide_uncertain_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_settled_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_event_id uuid,
  ADD COLUMN IF NOT EXISTS hide_active_calls text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS hide_overlap_attempt integer,
  ADD COLUMN IF NOT EXISTS hide_rejected boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hide_call_seq integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hide_contradicted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hide_call_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_settled_call_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS hide_uncheckable boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hide_recheck_after timestamptz;
GRANT UPDATE (hide_uncertain, hide_uncertain_at, hide_observed_at, hide_settled_at, hide_requested_at, hide_event_id, hide_active_calls, hide_overlap_attempt, hide_rejected, hide_call_seq, hide_contradicted, hide_call_started_at, hide_settled_call_started_at, hide_uncheckable, hide_recheck_after)
  ON ludy_kernel.conversation_message TO ludy_tenant;

ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS hide_uncertain_cursor uuid;
GRANT UPDATE (hide_uncertain_cursor) ON ludy_kernel.channel_connection TO ludy_tenant;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.conversation_message'::pg_catalog.regclass
       AND conname = 'conversation_message_hide_call_seq_chk'
  ) THEN
    ALTER TABLE ludy_kernel.conversation_message
      ADD CONSTRAINT conversation_message_hide_call_seq_chk CHECK (hide_call_seq BETWEEN 0 AND 1000) NOT VALID;
  END IF;
END $$;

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
  v_batch integer := LEAST(GREATEST(v_limit * 4, 200), 1000);
  v_jobs boolean := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
  v_after_org uuid := p_after_org;
  v_after_id uuid := p_after_id;
  v_last_org uuid;
  v_last_id uuid;
  v_scanned integer := 0;
  v_found integer := 0;
  v_pages integer := 0;
  v_pid int := pg_catalog.pg_backend_pid();
  rec record;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  -- Cross-org worker scan: refuse any sealed org/user context, legacy org/user GUC, or active context lock.
  IF ludy_kernel.ctx_verified() IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.classid = 1280656473::oid
         AND l.objid = v_pid::oid
         AND l.objsubid = 2
         AND l.pid = v_pid
         AND l.granted
     ) THEN
    RAISE EXCEPTION 'NOT_ORGLESS' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.hide_request IS NOT NULL) THEN
    RETURN;
  END IF;

  LOOP
    v_pages := v_pages + 1;
    v_last_org := NULL;
    v_last_id := NULL;
    v_scanned := 0;

    FOR rec IN
      WITH candidates AS MATERIALIZED (
        SELECT
          m.org_id,
          m.id,
          m.hide_attempt,
          m.hide_call_seq,
          -- Verify hide_event_id belongs to the current hide_attempt before trusting hide_event_id / hide_requested_at
          -- so a mixed-version rolling upgrade where an old API bumped hide_attempt without updating hide_event_id
          -- cleanly falls back to the legacy lookup path.
          cur_ev.id AS effective_event_id,
          CASE WHEN cur_ev.id IS NOT NULL THEN m.hide_requested_at ELSE NULL END AS effective_requested_at
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
        LEFT JOIN ludy_kernel.outbox_event cur_ev
          ON cur_ev.org_id = m.org_id
         AND cur_ev.id = m.hide_event_id
         AND (cur_ev.payload->>'hideAttempt') = m.hide_attempt::text
        WHERE m.hide_request IS NOT NULL
          AND (
            v_after_org IS NULL
            OR (m.org_id, m.id) > (v_after_org, COALESCE(v_after_id, '00000000-0000-0000-0000-000000000000'::uuid))
          )
        ORDER BY m.org_id, m.id
        LIMIT v_batch
      ),
      -- Only consulted for pre-upgrade or rolling-upgrade rows without a matching current hide_event_id.
      legacy_pending_outbox AS MATERIALIZED (
        SELECT
          oe.org_id,
          oe.payload->>'messageId' AS message_id_text
        FROM ludy_kernel.outbox_pending op
        JOIN ludy_kernel.outbox_event oe ON oe.org_id = op.org_id AND oe.id = op.event_id
        WHERE oe.type = 'kernel.conversation.hide_queued'
          AND EXISTS (
            SELECT 1
            FROM candidates c
            WHERE c.effective_event_id IS NULL
              AND c.org_id = oe.org_id
              AND c.id::text = (oe.payload->>'messageId')
          )
        UNION ALL
        SELECT
          oe.org_id,
          oe.payload->>'messageId' AS message_id_text
        FROM ludy_kernel.outbox_held oh
        JOIN ludy_kernel.outbox_event oe ON oe.org_id = oh.org_id AND oe.id = oh.event_id
        WHERE oe.type = 'kernel.conversation.hide_queued'
          AND EXISTS (
            SELECT 1
            FROM candidates c
            WHERE c.effective_event_id IS NULL
              AND c.org_id = oe.org_id
              AND c.id::text = (oe.payload->>'messageId')
          )
      ),
      evaluated AS (
        SELECT
          c.org_id,
          c.id AS message_id,
          c.hide_attempt,
          (
            v_jobs
            AND EXISTS (
              SELECT 1
              FROM ludy_jobs.job j
              WHERE j.name = 'kernel-conversation-reply'
                AND j.data->>'action' = 'hide'
                AND j.data->>'orgId' = c.org_id::text
                AND j.data->>'messageId' = c.id::text
                AND j.state = 'failed'
                AND j.singleton_key LIKE (c.org_id::text || ':kernel-conversation-reply:hide:' || c.id::text || ':%')
                AND (j.group_id IS NULL OR j.group_id = c.org_id::text || ':kernel-conversation-reply:org')
                AND COALESCE(j.completed_on, j.created_on) < pg_catalog.now() - pg_catalog.make_interval(mins => 1)
                AND j.data->>'hideAttempt' = c.hide_attempt::text
            )
          ) AS is_dead_lettered,
          (
            v_jobs
            AND EXISTS (
              SELECT 1
              FROM ludy_jobs.job j
              WHERE j.name = 'kernel-conversation-reply'
                AND j.data->>'action' = 'hide'
                AND j.data->>'orgId' = c.org_id::text
                AND j.data->>'messageId' = c.id::text
                AND j.state IN ('created', 'retry', 'active')
                AND (
                  j.data->>'hideAttempt' = c.hide_attempt::text
                  OR (
                    j.data->>'hideAttempt' IS NULL
                    AND (
                      (c.effective_event_id IS NOT NULL AND j.singleton_key = c.org_id::text || ':kernel-conversation-reply:hide:' || c.id::text || ':' || c.effective_event_id::text)
                      OR c.effective_requested_at IS NULL
                    )
                  )
                )
            )
          ) AS has_live_job,
          COALESCE(call_summary.has_open_call, false) AS has_open_call,
          COALESCE(call_summary.has_stale_call, false) AS has_stale_call,
          CASE
            WHEN c.effective_event_id IS NOT NULL THEN (
              EXISTS (
                SELECT 1
                FROM ludy_kernel.outbox_pending op
                WHERE op.org_id = c.org_id
                  AND op.event_id = c.effective_event_id
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.outbox_held oh
                WHERE oh.org_id = c.org_id
                  AND oh.module = 'kernel'
                  AND oh.event_id = c.effective_event_id
              )
            )
            ELSE EXISTS (
              SELECT 1
              FROM legacy_pending_outbox lpo
              WHERE lpo.org_id = c.org_id
                AND lpo.message_id_text = c.id::text
            )
          END AS has_pending_outbox,
          (
            c.effective_requested_at IS NULL
            AND EXISTS (
              SELECT 1
              FROM ludy_kernel.audit_event a
              WHERE a.org_id = c.org_id
                AND a.occurred_at >= pg_catalog.now() - pg_catalog.make_interval(mins => 10)
                AND a.command = 'kernel.conversation.hide'
                AND a.target_id = c.id
            )
          ) AS has_recent_legacy_audit,
          c.effective_requested_at
        FROM candidates c
        LEFT JOIN LATERAL (
          SELECT
            bool_or(ec.state IN ('started', 'ambiguous')) AS has_open_call,
            (
              bool_or(ec.state IN ('started', 'ambiguous'))
              AND max(ec.updated_at) FILTER (WHERE ec.state IN ('started', 'ambiguous'))
                  < pg_catalog.now() - pg_catalog.make_interval(mins => 10)
            ) AS has_stale_call
          FROM ludy_kernel.external_call base_ec
          JOIN pg_catalog.generate_series(
            1,
            LEAST(CASE WHEN c.hide_call_seq > base_ec.calls THEN c.hide_call_seq ELSE base_ec.calls END, 1000)
          ) gs(seq) ON true
          JOIN ludy_kernel.external_call ec
            ON ec.org_id = c.org_id
           AND ec.key = 'conversation.hide:' || c.id::text || ':' || c.hide_attempt::text
                 || CASE WHEN gs.seq > 1 THEN ':' || gs.seq::text ELSE '' END
          WHERE base_ec.org_id = c.org_id
            AND base_ec.key = 'conversation.hide:' || c.id::text || ':' || c.hide_attempt::text
        ) call_summary ON true
      ),
      classified AS (
        SELECT
          e.org_id,
          e.message_id,
          e.hide_attempt,
          (
            e.is_dead_lettered
            OR (
              NOT e.has_open_call
              AND NOT e.has_pending_outbox
              AND (
                (e.effective_requested_at IS NOT NULL AND e.effective_requested_at < pg_catalog.now() - pg_catalog.make_interval(mins => 10))
                OR (e.effective_requested_at IS NULL AND NOT e.has_recent_legacy_audit)
              )
            )
          ) AS can_force,
          e.has_live_job,
          e.has_stale_call
        FROM evaluated e
      )
      SELECT
        cl.org_id,
        cl.message_id,
        cl.hide_attempt,
        cl.can_force AS is_dead_lettered,
        (NOT cl.has_live_job AND (cl.has_stale_call OR cl.can_force)) AS is_stale
      FROM classified cl
      ORDER BY cl.org_id, cl.message_id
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
