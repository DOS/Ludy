-- SPDX-License-Identifier: AGPL-3.0-only
-- Drop a removed or disabled member's calendar connections (issue #2135, review follow-up of #2132 / #2123).
-- Idempotent; applied files stay untouched.
--
-- 1. calendar_connection_user_idx              indexes calendar_connection(user_id) for cross-org cleanup on user disable.
-- 2. calendar_connections_drop_for_member      SECURITY DEFINER called in kernel.member.remove (after deleting the
--                                              tenant_member row) so the owner's session can drop the removed member's
--                                              private calendar_connection rows (cascading calendar_credential,
--                                              calendar_event busy blocks, calendar_event_link, and calendar_agenda).
--                                              Refuses callers who are neither the worker system context nor an active
--                                              owner, and refuses to drop connections of a still-active enabled member.
--                                              Preserves status = 'disconnecting' rows so the worker can still finish
--                                              revoking the grant at the provider (#2144).
-- 3. user_set_disabled (2-arg and 3-arg)       restated from 20261026070000 and 20261106250000 with ludy_* identifiers:
--                                              when disabling an account, also deletes its non-disconnecting
--                                              calendar_connection rows across all orgs under the user_account row lock.
-- 4. calendar_connections_drop_orphans         worker-only definer called on each calendar sync sweep to drop any
--                                              non-disconnecting calendar_connection in an active org whose member left
--                                              or whose account is disabled (defense-in-depth backstop for direct SQL or
--                                              concurrent races). Preserves demoted viewers' rows so they can disconnect.
-- 5. calendar_credential_put                   restated from 20261109090000 to also refuse disabled accounts in user
--                                              context.
-- 6. One-time idempotent backfill              deletes existing orphaned non-disconnecting calendar_connection rows in
--                                              active orgs.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS calendar_connection_user_idx ON ludy_kernel.calendar_connection (user_id);

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_connections_drop_for_member(p_user_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_actor uuid := ludy_kernel.ctx_user_id();
  v_n integer;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type = 'system' THEN
    IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
      RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF v_actor_type IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_actor AND m.role = 'owner' AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL THEN
    RETURN 0;
  END IF;
  -- Never drop connections of someone who is still an active, enabled member of this org.
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = p_user_id AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  WITH doomed AS (
    SELECT c.org_id, c.id
    FROM ludy_kernel.calendar_connection c
    WHERE c.org_id = v_org AND c.user_id = p_user_id AND c.status <> 'disconnecting'
    ORDER BY c.org_id, c.id
    FOR UPDATE
  )
  DELETE FROM ludy_kernel.calendar_connection c
  USING doomed d
  WHERE c.org_id = d.org_id AND c.id = d.id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_connections_drop_orphans(p_limit integer DEFAULT 1000)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 1000);
  v_n integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  WITH doomed AS (
    SELECT c.org_id, c.id
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    WHERE c.status <> 'disconnecting'
      AND (
        NOT EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = c.org_id AND m.user_id = c.user_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.user_account u
          WHERE u.id = c.user_id AND u.disabled_at IS NOT NULL
        )
      )
    ORDER BY c.org_id, c.id
    LIMIT v_limit
    FOR UPDATE OF c SKIP LOCKED
  )
  DELETE FROM ludy_kernel.calendar_connection c
  USING doomed d
  WHERE c.org_id = d.org_id AND c.id = d.id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- Restated from 20261026070000_crove_kernel_user_disable.sql: disabling an account also drops its non-disconnecting
-- calendar connections across all orgs (cascading credentials, busy blocks, links, and agenda cache).
CREATE OR REPLACE FUNCTION ludy_kernel.user_set_disabled(p_ref text, p_disabled boolean)
RETURNS TABLE (outcome text, user_id uuid, changed boolean, disabled_at timestamptz, org_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ref text := pg_catalog.btrim(coalesce(p_ref, ''));
  v_ids uuid[];
  v_id uuid;
  v_before timestamptz;
  v_after timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'USER_STATUS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_disabled IS NULL OR v_ref = '' OR pg_catalog.length(v_ref) > 320 THEN
    outcome := 'invalid';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_ids := ARRAY(SELECT u.id FROM ludy_kernel.user_account u WHERE u.id = v_ref::uuid);
  ELSE
    v_ids := ARRAY(SELECT u.id FROM ludy_kernel.user_account u WHERE pg_catalog.lower(u.email) = pg_catalog.lower(v_ref) ORDER BY u.id);
  END IF;
  IF pg_catalog.cardinality(v_ids) <> 1 THEN
    outcome := CASE WHEN pg_catalog.cardinality(v_ids) = 0 THEN 'not_found' ELSE 'ambiguous' END;
    RETURN NEXT;
    RETURN;
  END IF;
  v_id := v_ids[1];

  SELECT u.disabled_at INTO v_before FROM ludy_kernel.user_account u WHERE u.id = v_id FOR UPDATE;
  IF p_disabled AND v_before IS NULL THEN
    UPDATE ludy_kernel.user_account u SET disabled_at = pg_catalog.now() WHERE u.id = v_id RETURNING u.disabled_at INTO v_after;
  ELSIF NOT p_disabled AND v_before IS NOT NULL THEN
    UPDATE ludy_kernel.user_account u SET disabled_at = NULL WHERE u.id = v_id;
    v_after := NULL;
  ELSE
    v_after := v_before;
  END IF;
  IF p_disabled THEN
    WITH doomed AS (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      WHERE c.user_id = v_id AND c.status <> 'disconnecting'
      ORDER BY c.org_id, c.id
      FOR UPDATE
    )
    DELETE FROM ludy_kernel.calendar_connection c
    USING doomed d
    WHERE c.org_id = d.org_id AND c.id = d.id;
  END IF;

  outcome := 'ok';
  user_id := v_id;
  changed := v_after IS DISTINCT FROM v_before;
  disabled_at := v_after;
  org_ids := ARRAY(SELECT m.org_id FROM ludy_kernel.tenant_member m WHERE m.user_id = v_id ORDER BY m.org_id);
  RETURN NEXT;
END $$;

-- Restated from 20261106250000_crove_kernel_no_personal_events.sql: disabling an account also drops its
-- non-disconnecting calendar connections across all orgs.
CREATE OR REPLACE FUNCTION ludy_kernel.user_set_disabled(p_ref text, p_disabled boolean, p_reason text)
RETURNS TABLE (outcome text, user_id uuid, changed boolean, disabled_at timestamptz, org_ids uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ref text := pg_catalog.btrim(coalesce(p_ref, ''));
  v_ids uuid[];
  v_id uuid;
  v_before timestamptz;
  v_after timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'USER_STATUS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_disabled IS NULL OR v_ref = '' OR pg_catalog.length(v_ref) > 320
     OR pg_catalog.length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 1 AND 500 THEN
    outcome := 'invalid';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_ids := ARRAY(SELECT u.id FROM ludy_kernel.user_account u WHERE u.id = v_ref::uuid);
  ELSE
    v_ids := ARRAY(SELECT u.id FROM ludy_kernel.user_account u WHERE pg_catalog.lower(u.email) = pg_catalog.lower(v_ref) ORDER BY u.id);
  END IF;
  IF pg_catalog.cardinality(v_ids) <> 1 THEN
    outcome := CASE WHEN pg_catalog.cardinality(v_ids) = 0 THEN 'not_found' ELSE 'ambiguous' END;
    RETURN NEXT;
    RETURN;
  END IF;
  v_id := v_ids[1];

  SELECT u.disabled_at INTO v_before FROM ludy_kernel.user_account u WHERE u.id = v_id FOR UPDATE;
  IF p_disabled AND v_before IS NULL THEN
    UPDATE ludy_kernel.user_account u SET disabled_at = pg_catalog.now() WHERE u.id = v_id RETURNING u.disabled_at INTO v_after;
  ELSIF NOT p_disabled AND v_before IS NOT NULL THEN
    UPDATE ludy_kernel.user_account u SET disabled_at = NULL WHERE u.id = v_id;
    v_after := NULL;
  ELSE
    v_after := v_before;
  END IF;
  IF p_disabled THEN
    WITH doomed AS (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      WHERE c.user_id = v_id AND c.status <> 'disconnecting'
      ORDER BY c.org_id, c.id
      FOR UPDATE
    )
    DELETE FROM ludy_kernel.calendar_connection c
    USING doomed d
    WHERE c.org_id = d.org_id AND c.id = d.id;
  END IF;
  UPDATE ludy_kernel.user_account u SET status_reason = pg_catalog.btrim(p_reason) WHERE u.id = v_id;

  outcome := 'ok';
  user_id := v_id;
  changed := v_after IS DISTINCT FROM v_before;
  disabled_at := v_after;
  org_ids := ARRAY(SELECT m.org_id FROM ludy_kernel.tenant_member m WHERE m.user_id = v_id ORDER BY m.org_id);
  RETURN NEXT;
END $$;

-- Restated from 20261109090000_crove_kernel_calendar_connection.sql: also refuses disabled accounts in user context.
CREATE OR REPLACE FUNCTION ludy_kernel.calendar_credential_put(p_connection_id uuid, p_key_id text, p_envelope bytea)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_owner uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT c.user_id INTO v_owner FROM ludy_kernel.calendar_connection c
  WHERE c.org_id = v_org AND c.id = p_connection_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CALENDAR_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT (
    v_actor_type = 'user' AND v_user = v_owner AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  INSERT INTO ludy_kernel.calendar_credential AS k (org_id, id, key_id, envelope)
  VALUES (v_org, p_connection_id, p_key_id, p_envelope)
  ON CONFLICT (org_id, id) DO UPDATE
    SET key_id = EXCLUDED.key_id, envelope = EXCLUDED.envelope, sealed_at = pg_catalog.now();
END $$;

REVOKE ALL ON FUNCTION
  ludy_kernel.calendar_connections_drop_for_member(uuid),
  ludy_kernel.calendar_connections_drop_orphans(integer),
  ludy_kernel.user_set_disabled(text, boolean),
  ludy_kernel.user_set_disabled(text, boolean, text),
  ludy_kernel.calendar_credential_put(uuid, text, bytea)
FROM PUBLIC;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.calendar_connections_drop_for_member(uuid), '
      'ludy_kernel.calendar_connections_drop_orphans(integer), '
      'ludy_kernel.user_set_disabled(text, boolean), '
      'ludy_kernel.user_set_disabled(text, boolean, text), '
      'ludy_kernel.calendar_credential_put(uuid, text, bytea) FROM %I',
      r.rolname);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_for_member(uuid) TO ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_orphans(integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean, text) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_credential_put(uuid, text, bytea) TO ludy_app, ludy_worker;

-- One-time idempotent backfill: drop any existing orphaned calendar connections in active orgs.
DELETE FROM ludy_kernel.calendar_connection c
WHERE c.status <> 'disconnecting'
  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = c.org_id AND t.status = 'active')
  AND (
    NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = c.org_id AND m.user_id = c.user_id
    )
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.user_account u
      WHERE u.id = c.user_id AND u.disabled_at IS NOT NULL
    )
  );
