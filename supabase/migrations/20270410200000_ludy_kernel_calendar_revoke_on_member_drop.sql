-- SPDX-License-Identifier: AGPL-3.0-only
-- Transition removed or disabled members' credentialed calendar connections to 'disconnecting' so the worker revokes
-- the OAuth grant at the provider before deleting the connection row (issue #5839, follow-up of #5732 / #2135).
-- Idempotent; applied files stay untouched.
--
-- 1. calendar_connection_google_account_idx
--                                        partial index on calendar_connection(external_account) WHERE provider = 'google'
--                                        for cross-org/cross-user Google grant lookup.
-- 2. calendar_google_lock_accounts       internal-only VOLATILE SECURITY DEFINER helper (no EXECUTE for any role) that
--                                        serializes retirement and connect checks on Google external_account values
--                                        in deterministic order via pg_advisory_xact_lock.
-- 3. calendar_google_disconnect_pending  SECURITY DEFINER helper (ludy_app, ludy_worker) that refuses connecting a
--                                        Google account in another org or after member removal while a disconnecting
--                                        grant for that Google account is still awaiting worker revocation.
-- 4. calendar_connections_retire_locked  internal-only VOLATILE SECURITY DEFINER helper (no EXECUTE for any role).
--                                        For already-locked calendar_connection rows with status <> 'disconnecting':
--                                        - non-expired credentialed rows move to status = 'disconnecting' with
--                                          status_reason = 'member_removed', updated_at = now(), and their busy blocks
--                                          (calendar_event), booking links (calendar_event_link), and agenda cache
--                                          (ludy_meetings.calendar_agenda) deleted immediately, UNLESS provider = 'google'
--                                          and any other active connection outside this batch (in any active org, any
--                                          user_id) still actively uses the same Google external_account grant (in which
--                                          case deleting the row directly preserves the active Google grant);
--                                        - expired rows, credential-less rows, and shared-grant rows are deleted
--                                          directly (cascading any remaining child rows).
--                                        Returns total rows retired (v_deleted + v_disconnecting).
-- 5. calendar_connections_drop_for_member
-- 6. calendar_connections_drop_orphans
-- 7. user_set_disabled (2-arg and 3-arg)
--                                        restated from 20270409150000 to lock Google external_accounts before locking
--                                        calendar_connection rows, call calendar_connections_retire_locked, and stamp
--                                        status_reason = 'member_removed' on pre-existing disconnecting rows without
--                                        changing updated_at.
-- 8. calendar_sync_due                   restated from 20261110090000 with ludy_* identifiers: also includes
--                                        disconnecting connections in offboarding orgs while keeping active sync
--                                        restricted to active orgs.
-- 9. One-time idempotent backfill        marks existing orphaned disconnecting rows with status_reason = 'member_removed'
--                                        (preserving updated_at) and retires any remaining orphaned non-disconnecting
--                                        calendar_connection rows in active and offboarding orgs.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS calendar_connection_google_account_idx
  ON ludy_kernel.calendar_connection (external_account)
  WHERE provider = 'google';

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_google_lock_accounts(p_accounts text[])
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_acct text;
BEGIN
  IF p_accounts IS NULL OR pg_catalog.cardinality(p_accounts) = 0 THEN
    RETURN;
  END IF;
  FOR v_acct IN
    SELECT DISTINCT a
    FROM pg_catalog.unnest(p_accounts) AS a
    WHERE a IS NOT NULL
    ORDER BY 1
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy.calendar.google:' || v_acct, 0));
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_google_disconnect_pending(p_external_account text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_external_account IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
    WHERE c.provider = 'google'
      AND c.external_account = p_external_account
      AND c.status = 'disconnecting'
      AND (c.status_reason = 'member_removed' OR c.org_id <> v_org OR c.user_id <> v_user)
  );
END $$;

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

  WITH target AS (
    SELECT
      c.org_id,
      c.id,
      (
        c.status <> 'expired'
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.calendar_credential k
          WHERE k.org_id = c.org_id AND k.id = c.id
        )
        AND NOT (
          c.provider = 'google'
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.calendar_connection c2
            JOIN ludy_kernel.tenant t2 ON t2.org_id = c2.org_id AND t2.status = 'active'
            JOIN ludy_kernel.tenant_member m2 ON m2.org_id = c2.org_id AND m2.user_id = c2.user_id
            JOIN ludy_kernel.user_account u2 ON u2.id = m2.user_id
            JOIN ludy_kernel.calendar_credential k2 ON k2.org_id = c2.org_id AND k2.id = c2.id
            WHERE c2.provider = 'google'
              AND c2.external_account = c.external_account
              AND c2.status = 'active'
              AND m2.role IN ('owner', 'admin', 'member')
              AND u2.disabled_at IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM ROWS FROM (pg_catalog.unnest(p_org_ids), pg_catalog.unnest(p_ids)) AS b(org_id, id)
                WHERE b.org_id = c2.org_id AND b.id = c2.id
              )
          )
        )
      ) AS revoke_at_provider
    FROM ludy_kernel.calendar_connection c
    JOIN ROWS FROM (pg_catalog.unnest(p_org_ids), pg_catalog.unnest(p_ids)) AS t(org_id, id)
      ON c.org_id = t.org_id AND c.id = t.id
    WHERE c.status <> 'disconnecting'
  )
  SELECT
    pg_catalog.array_agg(t.org_id ORDER BY t.org_id, t.id) FILTER (WHERE t.revoke_at_provider),
    pg_catalog.array_agg(t.id ORDER BY t.org_id, t.id) FILTER (WHERE t.revoke_at_provider),
    pg_catalog.array_agg(t.org_id ORDER BY t.org_id, t.id) FILTER (WHERE NOT t.revoke_at_provider),
    pg_catalog.array_agg(t.id ORDER BY t.org_id, t.id) FILTER (WHERE NOT t.revoke_at_provider)
  INTO v_disconnect_orgs, v_disconnect_ids, v_delete_orgs, v_delete_ids
  FROM target t;

  IF COALESCE(pg_catalog.cardinality(v_disconnect_ids), 0) > 0 THEN
    DELETE FROM ludy_kernel.calendar_event e
    USING ROWS FROM (pg_catalog.unnest(v_disconnect_orgs), pg_catalog.unnest(v_disconnect_ids)) AS d(org_id, id)
    WHERE e.org_id = d.org_id AND e.source_id = d.id;

    DELETE FROM ludy_kernel.calendar_event_link l
    USING ROWS FROM (pg_catalog.unnest(v_disconnect_orgs), pg_catalog.unnest(v_disconnect_ids)) AS d(org_id, id)
    WHERE l.org_id = d.org_id AND l.connection_id = d.id;

    DELETE FROM ludy_meetings.calendar_agenda a
    USING ROWS FROM (pg_catalog.unnest(v_disconnect_orgs), pg_catalog.unnest(v_disconnect_ids)) AS d(org_id, id)
    WHERE a.org_id = d.org_id AND a.connection_id = d.id;

    UPDATE ludy_kernel.calendar_connection c
    SET status = 'disconnecting',
        status_reason = 'member_removed',
        updated_at = pg_catalog.now()
    FROM ROWS FROM (pg_catalog.unnest(v_disconnect_orgs), pg_catalog.unnest(v_disconnect_ids)) AS d(org_id, id)
    WHERE c.org_id = d.org_id AND c.id = d.id AND c.status <> 'disconnecting';
    GET DIAGNOSTICS v_disconnecting = ROW_COUNT;
  END IF;

  IF COALESCE(pg_catalog.cardinality(v_delete_ids), 0) > 0 THEN
    DELETE FROM ludy_kernel.calendar_connection c
    USING ROWS FROM (pg_catalog.unnest(v_delete_orgs), pg_catalog.unnest(v_delete_ids)) AS d(org_id, id)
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
  v_google_accounts text[];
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

  SELECT pg_catalog.array_agg(DISTINCT c.external_account ORDER BY c.external_account)
  INTO v_google_accounts
  FROM ludy_kernel.calendar_connection c
  WHERE c.org_id = v_org AND c.user_id = p_user_id AND c.provider = 'google' AND c.status <> 'disconnecting';
  PERFORM ludy_kernel.calendar_google_lock_accounts(v_google_accounts);

  UPDATE ludy_kernel.calendar_connection c
  SET status_reason = 'member_removed'
  WHERE c.org_id = v_org AND c.user_id = p_user_id AND c.status = 'disconnecting' AND c.status_reason IS DISTINCT FROM 'member_removed';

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
  v_cand_orgs uuid[];
  v_cand_ids uuid[];
  v_google_accounts text[];
  v_orgs uuid[];
  v_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CALENDAR_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  WITH pending_disc AS (
    SELECT c.org_id, c.id
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
    WHERE c.status = 'disconnecting'
      AND c.status_reason IS DISTINCT FROM 'member_removed'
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
  UPDATE ludy_kernel.calendar_connection c
  SET status_reason = 'member_removed'
  FROM pending_disc d
  WHERE c.org_id = d.org_id AND c.id = d.id;

  SELECT
    pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
    pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id),
    pg_catalog.array_agg(DISTINCT d.external_account ORDER BY d.external_account) FILTER (WHERE d.provider = 'google')
  INTO v_cand_orgs, v_cand_ids, v_google_accounts
  FROM (
    SELECT c.org_id, c.id, c.provider, c.external_account
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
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
  ) d;

  IF v_cand_ids IS NULL OR pg_catalog.cardinality(v_cand_ids) = 0 THEN
    RETURN 0;
  END IF;

  PERFORM ludy_kernel.calendar_google_lock_accounts(v_google_accounts);

  SELECT
    pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
    pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
  INTO v_orgs, v_ids
  FROM (
    SELECT c.org_id, c.id
    FROM ludy_kernel.calendar_connection c
    JOIN ROWS FROM (pg_catalog.unnest(v_cand_orgs), pg_catalog.unnest(v_cand_ids)) AS cand(org_id, id)
      ON c.org_id = cand.org_id AND c.id = cand.id
    WHERE c.status <> 'disconnecting'
    ORDER BY c.org_id, c.id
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
  v_google_accounts text[];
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
    SELECT pg_catalog.array_agg(DISTINCT c.external_account ORDER BY c.external_account)
    INTO v_google_accounts
    FROM ludy_kernel.calendar_connection c
    WHERE c.user_id = v_id AND c.provider = 'google' AND c.status <> 'disconnecting';
    PERFORM ludy_kernel.calendar_google_lock_accounts(v_google_accounts);

    UPDATE ludy_kernel.calendar_connection c
    SET status_reason = 'member_removed'
    WHERE c.user_id = v_id AND c.status = 'disconnecting' AND c.status_reason IS DISTINCT FROM 'member_removed';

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
  v_google_accounts text[];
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
    SELECT pg_catalog.array_agg(DISTINCT c.external_account ORDER BY c.external_account)
    INTO v_google_accounts
    FROM ludy_kernel.calendar_connection c
    WHERE c.user_id = v_id AND c.provider = 'google' AND c.status <> 'disconnecting';
    PERFORM ludy_kernel.calendar_google_lock_accounts(v_google_accounts);

    UPDATE ludy_kernel.calendar_connection c
    SET status_reason = 'member_removed'
    WHERE c.user_id = v_id AND c.status = 'disconnecting' AND c.status_reason IS DISTINCT FROM 'member_removed';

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

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_sync_due(p_after_org uuid, p_after_id uuid, p_limit integer)
RETURNS TABLE (org_id uuid, connection_id uuid, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.org_id, c.id, c.provider
  FROM ludy_kernel.calendar_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
  WHERE (p_after_org IS NULL OR (c.org_id, c.id) > (p_after_org, p_after_id))
    AND (
      c.status = 'disconnecting'
      OR (
        t.status = 'active'
        AND c.status = 'active'
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = c.org_id
            AND m.user_id = c.user_id
            AND m.role IN ('owner', 'admin', 'member')
            AND u.disabled_at IS NULL
        )
      )
    )
  ORDER BY c.org_id, c.id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;

REVOKE ALL ON FUNCTION
  ludy_kernel.calendar_google_lock_accounts(text[]),
  ludy_kernel.calendar_google_disconnect_pending(text),
  ludy_kernel.calendar_connections_retire_locked(uuid[], uuid[]),
  ludy_kernel.calendar_connections_drop_for_member(uuid),
  ludy_kernel.calendar_connections_drop_orphans(integer),
  ludy_kernel.user_set_disabled(text, boolean),
  ludy_kernel.user_set_disabled(text, boolean, text),
  ludy_kernel.calendar_sync_due(uuid, uuid, integer)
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
      'REVOKE ALL ON FUNCTION ludy_kernel.calendar_google_lock_accounts(text[]), ludy_kernel.calendar_google_disconnect_pending(text), ludy_kernel.calendar_connections_retire_locked(uuid[], uuid[]), ludy_kernel.calendar_connections_drop_for_member(uuid), ludy_kernel.calendar_connections_drop_orphans(integer), ludy_kernel.user_set_disabled(text, boolean), ludy_kernel.user_set_disabled(text, boolean, text), ludy_kernel.calendar_sync_due(uuid, uuid, integer) FROM %I',
      r.rolname);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_google_disconnect_pending(text) TO ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_for_member(uuid) TO ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_connections_drop_orphans(integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.user_set_disabled(text, boolean, text) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_sync_due(uuid, uuid, integer) TO ludy_worker;

-- One-time idempotent backfill: first mark pre-existing orphaned disconnecting rows with status_reason = 'member_removed'
-- (without altering updated_at), then retire any remaining orphaned non-disconnecting calendar connections in active and
-- offboarding orgs.
DO $$
DECLARE
  v_cand_orgs uuid[];
  v_cand_ids uuid[];
  v_google_accounts text[];
  v_orgs uuid[];
  v_ids uuid[];
  v_marked integer;
BEGIN
  LOOP
    WITH pending_disc AS (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
      WHERE c.status = 'disconnecting'
        AND c.status_reason IS DISTINCT FROM 'member_removed'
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
    )
    UPDATE ludy_kernel.calendar_connection c
    SET status_reason = 'member_removed'
    FROM pending_disc d
    WHERE c.org_id = d.org_id AND c.id = d.id;
    GET DIAGNOSTICS v_marked = ROW_COUNT;
    EXIT WHEN v_marked = 0;
  END LOOP;

  LOOP
    SELECT
      pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(DISTINCT d.external_account ORDER BY d.external_account) FILTER (WHERE d.provider = 'google')
    INTO v_cand_orgs, v_cand_ids, v_google_accounts
    FROM (
      SELECT c.org_id, c.id, c.provider, c.external_account
      FROM ludy_kernel.calendar_connection c
      JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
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
    ) d;
    EXIT WHEN v_cand_ids IS NULL OR pg_catalog.cardinality(v_cand_ids) = 0;

    PERFORM ludy_kernel.calendar_google_lock_accounts(v_google_accounts);

    SELECT
      pg_catalog.array_agg(d.org_id ORDER BY d.org_id, d.id),
      pg_catalog.array_agg(d.id ORDER BY d.org_id, d.id)
    INTO v_orgs, v_ids
    FROM (
      SELECT c.org_id, c.id
      FROM ludy_kernel.calendar_connection c
      JOIN ROWS FROM (pg_catalog.unnest(v_cand_orgs), pg_catalog.unnest(v_cand_ids)) AS cand(org_id, id)
        ON c.org_id = cand.org_id AND c.id = cand.id
      WHERE c.status <> 'disconnecting'
      ORDER BY c.org_id, c.id
      FOR UPDATE OF c SKIP LOCKED
    ) d;
    EXIT WHEN v_ids IS NULL OR pg_catalog.cardinality(v_ids) = 0;
    PERFORM ludy_kernel.calendar_connections_retire_locked(v_orgs, v_ids);
  END LOOP;
END $$;
