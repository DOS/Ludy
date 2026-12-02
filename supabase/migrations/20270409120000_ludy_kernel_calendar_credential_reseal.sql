-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #2134, review follow-up of #2132 / #2123): include ludy_kernel.calendar_credential in the
-- credential key reseal sweep and key counts after a CREDENTIAL_KEY rotation (#776, ADR-0025).
--
--   calendar_credential_usable(org_id, connection_id)      true for a disconnecting connection (still needed by the
--                                                          worker to revoke the grant at the provider) or an active
--                                                          connection whose owning member is still an active editor
--                                                          (owner, admin, or member) and not disabled (the rule of
--                                                          calendar_credential_get). Internal helper: no role holds EXECUTE.
--   calendar_credential_reseal_due(key_id, limit, sealed, id)
--                                                          cross-org keyset scan of usable calendar credentials sealed
--                                                          under a key other than the current one, for active and
--                                                          offboarding orgs. Worker login only, outside any context.
--   calendar_credential_key_counts()                       per-key counts of usable (active) and non-usable (inactive)
--                                                          calendar credentials. Worker login only, outside any context.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS calendar_credential_sealed_idx
  ON ludy_kernel.calendar_credential (sealed_at, id);

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_credential_usable(p_org_id uuid, p_connection_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM ludy_kernel.calendar_connection c
    WHERE c.org_id = p_org_id
      AND c.id = p_connection_id
      AND (
        c.status = 'disconnecting'
        OR (
          c.status = 'active'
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
  )
$$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_credential_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, connection_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CALENDAR_CREDENTIAL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CALENDAR_CREDENTIAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.org_id, k.id AS connection_id, k.key_id, k.sealed_at
    FROM ludy_kernel.calendar_credential k
    JOIN ludy_kernel.tenant t ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
    WHERE k.key_id <> p_key_id
      AND ludy_kernel.calendar_credential_usable(k.org_id, k.id)
      AND (p_after_sealed IS NULL OR (k.sealed_at, k.id) > (p_after_sealed, p_after_id))
    ORDER BY k.sealed_at, k.id
    LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.calendar_credential_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CALENDAR_CREDENTIAL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CALENDAR_CREDENTIAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.key_id,
      pg_catalog.count(*) FILTER (WHERE ludy_kernel.calendar_credential_usable(k.org_id, k.id)),
      pg_catalog.count(*) FILTER (WHERE NOT ludy_kernel.calendar_credential_usable(k.org_id, k.id))
    FROM ludy_kernel.calendar_credential k
    GROUP BY k.key_id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_usable(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_reseal_due(text, integer, timestamptz, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_key_counts() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_usable(uuid, uuid) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_reseal_due(text, integer, timestamptz, uuid) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.calendar_credential_key_counts() FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_credential_reseal_due(text, integer, timestamptz, uuid) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.calendar_credential_key_counts() TO ludy_worker;
