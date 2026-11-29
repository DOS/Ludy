-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Email E3 (#540), from the security review: the DKIM private keys of sender domains (ludy_email.dkim_key, sealed by the credential broker,
-- ADR-0025) go through the credential reseal after a key rotation, as channel credentials (#776) and team chat alert targets do, so a rotation that
-- drops CREDENTIAL_KEY_PREVIOUS never orphans them. Idempotent; applied files stay untouched.
--
-- dkim_key_reseal_due   the keys still under a key id other than the current one, of active and offboarding orgs, in pages after a (sealed_at, id) cursor
--                       (ids and key ids only); worker login only.
-- dkim_key_key_counts   how many keys each key id still seals: those of active and offboarding orgs (resealed by the worker) and the others; worker login only.
-- dkim_key_get          the sealed key of one domain of an active or offboarding org, for the reseal; worker login only.
-- dkim_key_reseal       stores a resealed key only if the stored envelope is still the one the worker read (its key id and the hex SHA-256 of its bytes) and the
--                       key changes, under a row lock; returns whether it stored it; worker login only.
-- The pass calls these directly, as machinery (like ludy_ads.sync_runs_prune), not through a command: a command that runs while the app is off for an org
-- needs a `runsWhenOff` entry in the exact list of apps/kernel/test/invariant/app-gate-keeping.test.ts, and the rotation must reach the keys of an org that
-- switched Email off.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_email.dkim_key_reseal_due(p_key_id text, p_limit int, p_after_sealed timestamptz, p_after_id uuid)
RETURNS TABLE (org_id uuid, id uuid, sender_domain_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.org_id, k.id, k.sender_domain_id, k.key_id, k.sealed_at
  FROM ludy_email.dkim_key k
  JOIN ludy_kernel.tenant t ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;

CREATE OR REPLACE FUNCTION ludy_email.dkim_key_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (WHERE t.status IN ('active', 'offboarding')),
    pg_catalog.count(*) FILTER (WHERE t.status IS NULL OR t.status NOT IN ('active', 'offboarding'))
  FROM ludy_email.dkim_key k
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id
$$;

CREATE OR REPLACE FUNCTION ludy_email.dkim_key_get(p_org uuid, p_domain_id uuid)
RETURNS TABLE (domain text, key_id text, envelope bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT d.domain, k.key_id, k.envelope
    FROM ludy_email.dkim_key k
    JOIN ludy_email.sender_domain d ON d.org_id = k.org_id AND d.id = k.sender_domain_id
    JOIN ludy_kernel.tenant t ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
    WHERE k.org_id = p_org AND k.sender_domain_id = p_domain_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.dkim_key_reseal(p_org uuid, p_domain_id uuid, p_from_key_id text, p_from_sha256 text, p_key_id text, p_envelope bytea)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key ludy_email.dkim_key%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_key FROM ludy_email.dkim_key k WHERE k.org_id = p_org AND k.sender_domain_id = p_domain_id FOR UPDATE;
  IF NOT FOUND OR v_key.key_id IS DISTINCT FROM p_from_key_id OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_key.envelope), 'hex') IS DISTINCT FROM p_from_sha256 THEN
    RETURN false;
  END IF;
  UPDATE ludy_email.dkim_key k SET key_id = p_key_id, envelope = p_envelope, sealed_at = pg_catalog.now() WHERE k.org_id = p_org AND k.sender_domain_id = p_domain_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_email.dkim_key_reseal_due(text, int, timestamptz, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_email.dkim_key_key_counts() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_email.dkim_key_get(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_email.dkim_key_reseal(uuid, uuid, text, text, text, bytea) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.dkim_key_reseal_due(text, int, timestamptz, uuid) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_email.dkim_key_key_counts() TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_email.dkim_key_get(uuid, uuid) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_email.dkim_key_reseal(uuid, uuid, text, text, text, bytea) TO ludy_worker;
