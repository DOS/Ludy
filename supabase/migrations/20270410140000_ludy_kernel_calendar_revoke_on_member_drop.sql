-- SPDX-License-Identifier: AGPL-3.0-only
-- Transition removed or disabled members' credentialed calendar connections to 'disconnecting' so the worker revokes
-- the OAuth grant at the provider before deleting the connection row (issue #5839, follow-up of #5732 / #2135).
-- Idempotent; applied files stay untouched.
--
-- 1. calendar_connections_retire_locked  internal-only VOLATILE SECURITY DEFINER helper (no EXECUTE for any role).
--                                        For already-locked calendar_connection rows with status <> 'disconnecting':
--                                        - non-expired rows that still hold a calendar_credential row have their
--                                          busy blocks (calendar_event), booking links (calendar_event_link), and
--                                          agenda cache (ludy_meetings.calendar_agenda) deleted immediately and move
--                                          to status = 'disconnecting' (status_reason = NULL, updated_at = now()) so
--                                          syncCalendars revokes the grant at the provider and finishes deletion;
--                                        - expired rows and credential-less rows are deleted directly (cascading
--                                          any remaining child rows).
--                                        Returns total rows retired (v_deleted + v_disconnecting).
-- 2. calendar_connections_drop_for_member
-- 3. calendar_connections_drop_orphans
-- 4. user_set_disabled (2-arg and 3-arg)
--                                        restated from 20270409150000 to call calendar_connections_retire_locked
--                                        under the same row locks, caller guards, and EXECUTE grants.
-- 5. One-time idempotent backfill        retires any remaining orphaned non-disconnecting calendar_connection rows
--                                        in active orgs using calendar_connections_retire_locked.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_connections_retire_locked(p_org_ids uuid[], p_ids uuid[])
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_disconnect_orgs uuid[];
  v_disconnect_ids uuid[];
  v_delete_orgs uuid[];
  v_delete_ids uuid[];
  v_disconnecting integer := 0;
  v_deleted integer := 0;
BEGIN
  IF p_org_ids IS NULL OR p_ids IS NULL
     OR pg_catalog.cardinality(p_org_ids) = 0
     OR pg_catalog.cardinality(p_ids) = 0
     OR pg_catalog.cardinality(p_org_ids) <> pg_catalog.cardinality(p_ids) THEN
    RETURN 0;
  END IF;

  SELECT
    pg_catalog.array_agg(c.org_id ORDER BY c.org_id, c.id)
      FILTER (WHERE c.status <> 'expired' AND EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_credential k WHERE k.org_id = c.org_id AND k.id = c.id
      )),
    pg_catalog.array_agg(c.id ORDER BY c.org_id, c.id)
      FILTER (WHERE c.status <> 'expired' AND EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_credential k WHERE k.org_id = c.org_id AND k.id = c.id
      )),
    pg_catalog.array_agg(c.org_id ORDER BY c.org_id, c.id)
      FILTER (WHERE c.status = 'expired' OR NOT EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_credential k WHERE k.org_id = c.org_id AND k.id = c.id
      )),
    pg_catalog.array_agg(c.id ORDER BY c.org_id, c.id)
      FILTER (WHERE c.status = 'expired' OR NOT EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_credential k WHERE k.org_id = c.org_id AND k.id = c.id
      ))
  INTO v_disconnect_orgs, v_disconnect_ids, v_delete_orgs, v_delete_ids
  FROM ludy_kernel.calendar_connection c
  JOIN pg_catalog.unnest(p_org_ids, p_ids) AS t(org_id, id)
    ON c.org_id = t.org_id AND c.id = t.id
  WHERE c.status <> 'disconnecting';

  IF COALESCE(pg_catalog.cardinality(v_disconnect_ids), 0) > 0 THEN
    DELETE FROM ludy_kernel.calendar_event e
    USING pg_catalog.unnest(v_disconnect_orgs, v_disconnect_ids) AS d(org_id, id)
    WHERE e.org_id = d.org_id AND e.source_id = d.id;

    DELETE FROM ludy_kernel.calendar_event_link l
    USING pg_catalog.unnest(v_disconnect_orgs, v_disconnect_ids) AS d(org_id, id)
    WHERE l.org_id = d.org_id AND l.connection_id = d.id;

    DELETE FROM ludy_meetings.calendar_agenda a
    USING pg_catalog.unnest(v_disconnect_orgs, v_disconnect_ids) AS d(org_id, id)
    WHERE a.org_id = d.org_id AND a.connection_id = d.id;

    UPDATE ludy_kernel.calendar_connection c
    SET status = 'disconnecting',
        status_reason = NULL,
        updated_at = pg_catalog.now()
    FROM pg_catalog.unnest(v_disconnect_orgs, v_disconnect_ids) AS d(org_id, id)
    WHERE c.org_id = d.org_id AND c.id = d.id AND c.status <> 'disconnecting';
    GET DIAGNOSTICS v_disconnecting = ROW_COUNT;
  END IF;

  IF COALESCE(pg_catalog.cardinality(v_delete_ids), 0) > 0 THEN
    DELETE FROM ludy_kernel.calendar_connection c
    USING pg_catalog.unnest(v_delete_orgs, v_delete_ids) AS d(org_id, id)
    WHERE c.org_id = d.org_id AND c.id = d.id AND c.status <> 'disconnecting';
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  RETURN v_deleted + v_disconnecting;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_connections_drop_for_member(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_actor uuid := ludy_kernel.ctx_user_id();
  v_orgs uuid[];
  v_ids uuid[];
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

  SELECT
    pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
    pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
  INTO v_orgs, v_ids
  FROM (
    SELECT c.org_id, c.id
    FROM ludy_kernel.calendar_connection c
    WHERE c.org_id = v_org AND c.user_id = p_user_id AND c.status <> 'disconnecting'
    ORDER BY c.org_id, c.id
    FOR UPDATE OF c
  ) d;

  RETURN ludy_kernel.calendar_connections_retire_locked(v_orgs, v_ids);
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_connections_drop_orphans(p_limit integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 1000);
  v_orgs uuid[];
  v_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT
    pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
    pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
  INTO v_orgs, v_ids
  FROM (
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
  ) d;

  RETURN ludy_kernel.calendar_connections_retire_locked(v_orgs, v_ids);
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.user_set_disabled(p_ref text, p_disabled boolean)
RETURNS TABLE (outcome text, user_id uuid, changed boolean, disabled_at timestamptz, org_ids uuid[])
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ref text := pg_catalog.btrim(COALESCE(p_ref, ''));
  v_ids uuid[];
  v_id uuid;
  v_before timestamptz;
  v_after timestamptz;
  v_conn_orgs uuid[];
  v_conn_ids uuid[];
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
    SELECT
      pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
    INTO v_conn_orgs, v_conn_ids
    FROM (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      WHERE c.user_id = v_id AND c.status <> 'disconnecting'
      ORDER BY c.org_id, c.id
      FOR UPDATE OF c
    ) d;
    PERFORM ludy_kernel.calendar_connections_retire_locked(v_conn_orgs, v_conn_ids);
  END IF;

  outcome := 'ok';
  user_id := v_id;
  changed := v_after IS DISTINCT FROM v_before;
  disabled_at := v_after;
  org_ids := ARRAY(SELECT m.org_id FROM ludy_kernel.tenant_member m WHERE m.user_id = v_id ORDER BY m.org_id);
  RETURN NEXT;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.user_set_disabled(p_ref text, p_disabled boolean, p_reason text)
RETURNS TABLE (outcome text, user_id uuid, changed boolean, disabled_at timestamptz, org_ids uuid[])
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ref text := pg_catalog.btrim(COALESCE(p_ref, ''));
  v_ids uuid[];
  v_id uuid;
  v_before timestamptz;
  v_after timestamptz;
  v_conn_orgs uuid[];
  v_conn_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'USER_STATUS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_disabled IS NULL OR v_ref = '' OR pg_catalog.length(v_ref) > 320
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(p_reason, ''))) NOT BETWEEN 1 AND 500 THEN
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
    SELECT
      pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
    INTO v_conn_orgs, v_conn_ids
    FROM (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      WHERE c.user_id = v_id AND c.status <> 'disconnecting'
      ORDER BY c.org_id, c.id
      FOR UPDATE OF c
    ) d;
    PERFORM ludy_kernel.calendar_connections_retire_locked(v_conn_orgs, v_conn_ids);
  END IF;
  UPDATE ludy_kernel.user_account u SET status_reason = pg_catalog.btrim(p_reason) WHERE u.id = v_id;

  outcome := 'ok';
  user_id := v_id;
  changed := v_after IS DISTINCT FROM v_before;
  disabled_at := v_after;
  org_ids := ARRAY(SELECT m.org_id FROM ludy_kernel.tenant_member m WHERE m.user_id = v_id ORDER BY m.org_id);
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION
  ludy_kernel.calendar_connections_retire_locked(uuid[], uuid[]),
  ludy_kernel.calendar_connections_drop_for_member(uuid),
  ludy_kernel.calendar_connections_drop_orphans(integer),
  ludy_kernel.user_set_disabled(text, boolean),
  ludy_kernel.user_set_disabled(text, boolean, text)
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
      'REVOKE ALL ON FUNCTION ludy_kernel.calendar_connections_retire_locked(uuid[], uuid[]), ludy_kernel.calendar_connections_drop_for_member(uuid), ludy_kernel.calendar_connections_drop_orphans(integer), ludy_kernel.user_set_disabled(text, boolean), ludy_kernel.user_set_disabled(text, boolean, text) FROM %I',
      r.rolname);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_for_member(uuid) TO ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_orphans(integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean, text) TO ludy_worker;

-- One-time idempotent backfill: retire any existing orphaned non-disconnecting calendar connections in active orgs
-- (non-expired credentialed rows move to disconnecting for provider revoke; expired/credential-less rows delete directly).
DO $$
DECLARE
  v_orgs uuid[];
  v_ids uuid[];
BEGIN
  LOOP
    SELECT
      pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
    INTO v_orgs, v_ids
    FROM (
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
      LIMIT 1000
      FOR UPDATE OF c SKIP LOCKED
    ) d;
    EXIT WHEN v_ids IS NULL OR pg_catalog.cardinality(v_ids) = 0;
    PERFORM ludy_kernel.calendar_connections_retire_locked(v_orgs, v_ids);
  END LOOP;
END $$;
