-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 37 S37-1 (#9727): Extend native push claim & targets to admit the 5 strictly content-free PDPL-safe hr.* kinds
-- while enforcing NOT ('hr' = ANY(COALESCE(t.apps_off, ARRAY[]::text[]))) and preserving all existing security invariants
-- (m.role <> 'viewer', LE scope, 24h freshness, mute check, session checks, worker-only ACLs).
SET LOCAL lock_timeout = '2s';

-- Partial indexes matching the full 7-kind native_push_claim predicate so PostgreSQL uses index scans on every sweep.
CREATE INDEX IF NOT EXISTS notification_native_push_all_pending_idx
  ON ludy_kernel.notification (org_id, created_at, id)
  WHERE read_at IS NULL AND kind IN (
    'kernel.conversation_new',
    'kernel.approval_waiting',
    'hr.approval_waiting',
    'hr.attendance_reminder',
    'hr.timesheet_published',
    'hr.shift_published',
    'hr.payslip_published'
  );

CREATE INDEX IF NOT EXISTS notification_native_push_all_recent_idx
  ON ludy_kernel.notification (created_at, id)
  WHERE read_at IS NULL AND kind IN (
    'kernel.conversation_new',
    'kernel.approval_waiting',
    'hr.approval_waiting',
    'hr.attendance_reminder',
    'hr.timesheet_published',
    'hr.shift_published',
    'hr.payslip_published'
  );

CREATE OR REPLACE FUNCTION ludy_kernel.native_push_claim(p_limit integer DEFAULT 100, p_org_id uuid DEFAULT NULL)
 RETURNS TABLE(org_id uuid, notification_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_limit integer := LEAST(GREATEST(coalesce(p_limit, 100), 1), 500);
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'NATIVE_PUSH_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF p_org_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant t
      WHERE t.org_id = p_org_id AND t.status = 'active'
    ) THEN
      RETURN;
    END IF;
    RETURN QUERY
    WITH candidate AS (
      SELECT n.org_id, n.id AS notification_id
      FROM ludy_kernel.notification n
      JOIN ludy_kernel.tenant t ON t.org_id = n.org_id AND t.status = 'active'
      JOIN ludy_kernel.tenant_member m ON m.org_id = n.org_id AND m.user_id = n.user_id
      JOIN ludy_kernel.user_account u ON u.id = n.user_id AND u.disabled_at IS NULL
      WHERE n.org_id = p_org_id
        AND n.kind IN (
          'kernel.conversation_new',
          'kernel.approval_waiting',
          'hr.approval_waiting',
          'hr.attendance_reminder',
          'hr.timesheet_published',
          'hr.shift_published',
          'hr.payslip_published'
        )
        AND (
          n.kind NOT LIKE 'hr.%'
          OR NOT ('hr' = ANY(COALESCE(t.apps_off, ARRAY[]::text[])))
        )
        AND n.read_at IS NULL
        AND n.created_at >= pg_catalog.now() - interval '24 hours'
        AND m.role <> 'viewer'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.native_push_sent s
          WHERE s.org_id = n.org_id AND s.notification_id = n.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.notification_mute nm
          WHERE nm.org_id = n.org_id AND nm.user_id = n.user_id AND nm.kind = n.kind
        )
        AND (
          n.kind <> 'kernel.approval_waiting'
          OR (
            n.subject_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM ludy_kernel.proposal p
              WHERE p.org_id = n.org_id AND p.id = n.subject_id AND p.status = 'pending'
            )
          )
        )
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.native_push_device d
          WHERE d.org_id = n.org_id
            AND d.user_id = n.user_id
            AND d.failure_count < 10
            AND n.created_at >= d.created_at
            AND NOT EXISTS (
              SELECT 1 FROM ludy_kernel.auth_session s
              WHERE s.user_id = d.user_id AND s.session_id = d.session_id AND s.status = 'revoked'
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_kernel.auth_session_org o
              WHERE o.org_id = d.org_id AND o.user_id = d.user_id AND o.session_id = d.session_id AND o.status = 'revoked'
            )
        )
      ORDER BY n.created_at ASC, n.id ASC
      LIMIT v_limit
      FOR UPDATE OF n SKIP LOCKED
    ),
    claimed AS (
      INSERT INTO ludy_kernel.native_push_sent (org_id, notification_id)
      SELECT c.org_id, c.notification_id FROM candidate c
      ON CONFLICT ON CONSTRAINT native_push_sent_once DO NOTHING
      RETURNING org_id, notification_id
    )
    SELECT cl.org_id, cl.notification_id FROM claimed cl;
  ELSE
    RETURN QUERY
    WITH candidate AS (
      SELECT n.org_id, n.id AS notification_id
      FROM ludy_kernel.notification n
      JOIN ludy_kernel.tenant t ON t.org_id = n.org_id AND t.status = 'active'
      JOIN ludy_kernel.tenant_member m ON m.org_id = n.org_id AND m.user_id = n.user_id
      JOIN ludy_kernel.user_account u ON u.id = n.user_id AND u.disabled_at IS NULL
      WHERE n.kind IN (
          'kernel.conversation_new',
          'kernel.approval_waiting',
          'hr.approval_waiting',
          'hr.attendance_reminder',
          'hr.timesheet_published',
          'hr.shift_published',
          'hr.payslip_published'
        )
        AND (
          n.kind NOT LIKE 'hr.%'
          OR NOT ('hr' = ANY(COALESCE(t.apps_off, ARRAY[]::text[])))
        )
        AND n.read_at IS NULL
        AND n.created_at >= pg_catalog.now() - interval '24 hours'
        AND m.role <> 'viewer'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.native_push_sent s
          WHERE s.org_id = n.org_id AND s.notification_id = n.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.notification_mute nm
          WHERE nm.org_id = n.org_id AND nm.user_id = n.user_id AND nm.kind = n.kind
        )
        AND (
          n.kind <> 'kernel.approval_waiting'
          OR (
            n.subject_id IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM ludy_kernel.proposal p
              WHERE p.org_id = n.org_id AND p.id = n.subject_id AND p.status = 'pending'
            )
          )
        )
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.native_push_device d
          WHERE d.org_id = n.org_id
            AND d.user_id = n.user_id
            AND d.failure_count < 10
            AND n.created_at >= d.created_at
            AND NOT EXISTS (
              SELECT 1 FROM ludy_kernel.auth_session s
              WHERE s.user_id = d.user_id AND s.session_id = d.session_id AND s.status = 'revoked'
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_kernel.auth_session_org o
              WHERE o.org_id = d.org_id AND o.user_id = d.user_id AND o.session_id = d.session_id AND o.status = 'revoked'
            )
        )
      ORDER BY n.created_at ASC, n.id ASC
      LIMIT v_limit
      FOR UPDATE OF n SKIP LOCKED
    ),
    claimed AS (
      INSERT INTO ludy_kernel.native_push_sent (org_id, notification_id)
      SELECT c.org_id, c.notification_id FROM candidate c
      ON CONFLICT ON CONSTRAINT native_push_sent_once DO NOTHING
      RETURNING org_id, notification_id
    )
    SELECT cl.org_id, cl.notification_id FROM claimed cl;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.native_push_targets(
  p_notification_id uuid,
  p_check_upstream boolean DEFAULT false
)
 RETURNS TABLE(
   user_id uuid,
   org_slug text,
   kind text,
   subject_id uuid,
   device_id uuid,
   generation integer,
   platform text,
   token text,
   session_valid boolean
 )
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_auth_ready boolean := ludy_kernel.auth_grants_ready();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NATIVE_PUSH_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NATIVE_PUSH_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_check_upstream AND NOT v_auth_ready THEN
    RAISE EXCEPTION 'AUTH_GRANTS_MISSING' USING ERRCODE = '55000';
  END IF;

  RETURN QUERY
  SELECT
    n.user_id AS user_id,
    t.slug AS org_slug,
    n.kind AS kind,
    n.subject_id AS subject_id,
    d.id AS device_id,
    d.generation AS generation,
    d.platform AS platform,
    d.token AS token,
    ludy_kernel.native_push_device_session_valid(
      d.org_id,
      d.user_id,
      d.session_id,
      d.refreshed_at,
      u.disabled_at,
      u.subject,
      p_check_upstream
    ) AS session_valid
  FROM ludy_kernel.notification n
  JOIN ludy_kernel.tenant t ON t.org_id = n.org_id AND t.status = 'active'
  JOIN ludy_kernel.tenant_member m ON m.org_id = n.org_id AND m.user_id = n.user_id
  JOIN ludy_kernel.user_account u ON u.id = n.user_id
  JOIN ludy_kernel.native_push_device d ON d.org_id = n.org_id AND d.user_id = n.user_id
  WHERE n.org_id = v_org
    AND n.id = p_notification_id
    AND n.kind IN (
      'kernel.conversation_new',
      'kernel.approval_waiting',
      'hr.approval_waiting',
      'hr.attendance_reminder',
      'hr.timesheet_published',
      'hr.shift_published',
      'hr.payslip_published'
    )
    AND (
      n.kind NOT LIKE 'hr.%'
      OR NOT ('hr' = ANY(COALESCE(t.apps_off, ARRAY[]::text[])))
    )
    AND n.read_at IS NULL
    AND n.created_at >= pg_catalog.now() - interval '24 hours'
    AND m.role <> 'viewer'
    AND (
      m.role IN ('owner', 'admin')
      OR NOT EXISTS (
        SELECT 1 FROM ludy_kernel.role_assignment ra
        WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
      )
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.role_assignment ra
        WHERE ra.org_id = m.org_id
          AND ra.user_id = m.user_id
          AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = n.legal_entity_id)
      )
    )
    AND d.failure_count < 10
    AND n.created_at >= d.created_at
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.notification_mute nm
      WHERE nm.org_id = n.org_id AND nm.user_id = n.user_id AND nm.kind = n.kind
    )
    AND (
      n.kind <> 'kernel.conversation_new'
      OR n.subject_id IS NULL
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.conversation_readers(n.subject_id) cr
        WHERE cr.user_id = n.user_id
      )
    )
    AND (
      n.kind <> 'kernel.approval_waiting'
      OR (
        n.subject_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.proposal p
          WHERE p.org_id = n.org_id
            AND p.id = n.subject_id
            AND p.status = 'pending'
            AND (
              m.role IN ('owner', 'admin')
              OR NOT EXISTS (
                SELECT 1 FROM ludy_kernel.role_assignment ra
                WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
              )
              OR EXISTS (
                SELECT 1 FROM ludy_kernel.role_assignment ra
                WHERE ra.org_id = m.org_id
                  AND ra.user_id = m.user_id
                  AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = p.legal_entity_id)
              )
            )
        )
      )
    )
  ORDER BY d.created_at ASC, d.id ASC;
END $$;

REVOKE ALL ON FUNCTION
  ludy_kernel.native_push_claim(integer, uuid),
  ludy_kernel.native_push_targets(uuid, boolean)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_kernel.native_push_claim(integer, uuid), '
      'ludy_kernel.native_push_targets(uuid, boolean) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_kernel.native_push_claim(integer, uuid),
  ludy_kernel.native_push_targets(uuid, boolean)
TO ludy_worker;
