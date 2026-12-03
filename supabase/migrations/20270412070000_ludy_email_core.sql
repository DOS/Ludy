-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Email E3 (issue #540, plan docs/plan/email.md sections 3.1 and 3.4, ADR-0034): the Email module's schema and its
-- sender domains. Idempotent; applied files stay untouched.
--
-- ludy_email.sender_domain  one row per domain an org sends from. The org publishes four DNS records: a verification TXT
--                           (proof the org controls the domain), SPF, the DKIM public key Ludy generated for it (the
--                           private half is sealed in ludy_email.dkim_key), and DMARC. A worker job reads them (resolver
--                           lookups only, no HTTP) when the domain is added, when a person asks, and daily, and writes
--                           the result: status pending (never proven), verified, or failing (it was verified and its
--                           records went away). Only the system context writes the check result; an owner or admin
--                           adds, rechecks and removes.
--                           One org per verified domain in a deployment: the partial unique index
--                           sender_domain_held_uq holds a domain for the org whose row is verified or failing, until
--                           that row is removed, so no other org can reach verified for it and no tenant can send as
--                           another's domain.
-- ludy_email.dkim_key       the sealed DKIM private key of a domain (envelope-encrypted by the deployment's credential
--                           key, ADR-0025, as ludy_kernel.credential). Definer-only machinery: no login role holds a
--                           grant on it. Written once by dkim_key_put when the domain is added; the signing step of a
--                           later E step reads it.
--
-- The worker's queue email-domain-check is a sweep (no data) that claims the domains that are due
-- (ludy_email.domain_checks_claim: worker login only, domains of active orgs that keep the module on) and records each
-- result through the command email.sender_domain.record_check in that org's system context.
SET LOCAL lock_timeout = '2s';

CREATE SCHEMA IF NOT EXISTS ludy_email;
GRANT USAGE ON SCHEMA ludy_email TO ludy_tenant, ludy_worker;

CREATE TABLE IF NOT EXISTS ludy_email.sender_domain (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  -- Lower case, ASCII (punycode for an international name), at least two labels, a letter in the last one.
  domain text NOT NULL CHECK (pg_catalog.length(domain) <= 253 AND domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failing')),
  -- The value the org publishes in the verification TXT record: random, one per row, so another org's proof is no proof.
  verify_token text NOT NULL CHECK (verify_token ~ '^[0-9a-f]{32}$'),
  dkim_selector text NOT NULL CHECK (dkim_selector ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
  -- The public key as base64 of its DER SubjectPublicKeyInfo: what goes after p= in the DKIM record.
  dkim_public_key text NOT NULL CHECK (pg_catalog.length(dkim_public_key) BETWEEN 100 AND 1000 AND dkim_public_key ~ '^[A-Za-z0-9+/]+=*$'),
  -- What the last check found; null before the first check.
  txt_ok boolean,
  spf_ok boolean,
  dkim_ok boolean,
  dmarc_present boolean,
  -- Why the last check could not say: 'dns_unavailable' (the resolver did not answer); null when it read every record. (A single value, so no CHECK: the union lives in schema.ts.)
  check_error text,
  -- Another org holds this domain verified: this row cannot become verified until that org removes its row.
  held_elsewhere boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  failing_since timestamptz,
  checked_at timestamptz,
  check_requested_at timestamptz,
  -- The sweep takes the rows whose time has come; a claim moves it forward as a lease, a recorded check sets the next
  -- time (an hour while pending, a day after).
  next_check_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sender_domain_org_domain_uq UNIQUE (org_id, domain),
  CONSTRAINT sender_domain_verified CHECK ((status = 'pending') = (verified_at IS NULL)),
  CONSTRAINT sender_domain_failing CHECK ((status = 'failing') = (failing_since IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS sender_domain_due_idx ON ludy_email.sender_domain (next_check_at);
-- One org per verified domain in the deployment (plan 3.4). A failing domain is still held: it stops sending, but nobody
-- else takes it while its records are only late or briefly gone; removing the row lets it go.
CREATE UNIQUE INDEX IF NOT EXISTS sender_domain_held_uq ON ludy_email.sender_domain (domain) WHERE status IN ('verified', 'failing');

SELECT ludy_kernel.apply_tenant_rls('ludy_email.sender_domain');
-- A domain row is removed by its owner or admin (the command), never edited by hand: updates are limited to the columns
-- the check and the recheck request move, and the guard below says who moves which.
REVOKE UPDATE ON ludy_email.sender_domain FROM ludy_tenant;
GRANT UPDATE (status, txt_ok, spf_ok, dkim_ok, dmarc_present, check_error, held_elsewhere, verified_at, failing_since, checked_at, check_requested_at, next_check_at, updated_at)
  ON ludy_email.sender_domain TO ludy_tenant;

-- Who may write what. A new row starts pending and unchecked, in the org of the context. An update changes the check's
-- result (status and what it found) only in a system context, which is the worker's record_check; a user (owner or
-- admin, by the command) may only bring next_check_at forward to ask for a recheck. Run for every role, staff included.
CREATE OR REPLACE FUNCTION ludy_email.sender_domain_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.verified_at IS NOT NULL OR NEW.failing_since IS NOT NULL OR NEW.checked_at IS NOT NULL
       OR NEW.check_requested_at IS NOT NULL
       OR NEW.txt_ok IS NOT NULL OR NEW.spf_ok IS NOT NULL OR NEW.dkim_ok IS NOT NULL OR NEW.dmarc_present IS NOT NULL
       OR NEW.check_error IS NOT NULL OR NEW.held_elsewhere THEN
      RAISE EXCEPTION 'SENDER_DOMAIN_STATE' USING ERRCODE = '42501', DETAIL = 'a sender domain starts pending and unchecked';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.verify_token IS DISTINCT FROM OLD.verify_token OR NEW.dkim_selector IS DISTINCT FROM OLD.dkim_selector
     OR NEW.dkim_public_key IS DISTINCT FROM OLD.dkim_public_key OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF NOT v_system AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.txt_ok IS DISTINCT FROM OLD.txt_ok OR NEW.spf_ok IS DISTINCT FROM OLD.spf_ok
     OR NEW.dkim_ok IS DISTINCT FROM OLD.dkim_ok OR NEW.dmarc_present IS DISTINCT FROM OLD.dmarc_present OR NEW.check_error IS DISTINCT FROM OLD.check_error
     OR NEW.held_elsewhere IS DISTINCT FROM OLD.held_elsewhere OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
     OR NEW.failing_since IS DISTINCT FROM OLD.failing_since OR NEW.checked_at IS DISTINCT FROM OLD.checked_at) THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_CHECK_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'only the domain check records what it found';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.sender_domain_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_sender_domain_guard ON ludy_email.sender_domain;
CREATE TRIGGER b_sender_domain_guard BEFORE INSERT OR UPDATE ON ludy_email.sender_domain FOR EACH ROW EXECUTE FUNCTION ludy_email.sender_domain_guard();
ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;

CREATE TABLE IF NOT EXISTS ludy_email.dkim_key (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  sender_domain_id uuid NOT NULL,
  -- Which credential key sealed the envelope, for rotation.
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 65536),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  -- One key per domain: a second put is refused (dkim_key_put raises DKIM_KEY_EXISTS).
  CONSTRAINT dkim_key_domain_uq UNIQUE (org_id, sender_domain_id),
  CONSTRAINT dkim_key_domain_fk FOREIGN KEY (org_id, sender_domain_id) REFERENCES ludy_email.sender_domain (org_id, id) ON DELETE CASCADE
);
ALTER TABLE ludy_email.dkim_key ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_email.dkim_key FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- A table that is not a tenant table (no policy) still takes the agent write guard, as the other definer-only tables do: no agent writes it.
SELECT ludy_kernel.agent_write_guard_install('ludy_email.dkim_key');

-- Seals the DKIM key of a domain of the org in context, once. Raises NO_CONTEXT (42501) without a context,
-- DKIM_KEY_FORBIDDEN (42501) for an actor that is not an owner or admin of the org (or the system), SENDER_DOMAIN_NOT_FOUND
-- (P0002) for a domain the org does not have, and DKIM_KEY_EXISTS (23505) when the domain already has a key.
CREATE OR REPLACE FUNCTION ludy_email.dkim_key_put(p_domain_id uuid, p_key_id text, p_envelope bytea)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND v_actor_type = 'user' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'DKIM_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM ludy_email.sender_domain d WHERE d.org_id = v_org AND d.id = p_domain_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  BEGIN
    INSERT INTO ludy_email.dkim_key (org_id, sender_domain_id, key_id, envelope) VALUES (v_org, p_domain_id, p_key_id, p_envelope);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'DKIM_KEY_EXISTS' USING ERRCODE = '23505';
  END;
END $$;
REVOKE ALL ON FUNCTION ludy_email.dkim_key_put(uuid, text, bytea) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.dkim_key_put(uuid, text, bytea) TO ludy_tenant;

-- Whether another org holds the domain verified or failing, for the check's record in the system context of an org (the
-- answer is a boolean; the holder is never named). The unique index is the last guard against a race.
CREATE OR REPLACE FUNCTION ludy_email.domain_held_elsewhere(p_domain text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (SELECT 1 FROM ludy_email.sender_domain d WHERE d.domain = p_domain AND d.org_id <> v_org AND d.status IN ('verified', 'failing'));
END $$;
REVOKE ALL ON FUNCTION ludy_email.domain_held_elsewhere(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.domain_held_elsewhere(text) TO ludy_tenant;

-- The domains whose check is due, for the worker's sweep (the worker login's alone): of active orgs that keep the Email app
-- on, oldest due first. Each claimed row's next_check_at moves a quarter of an hour ahead as a lease, so a second sweep (or a
-- crashed one) does not read it again before the lease ends; the recorded check then sets the real next time.
CREATE OR REPLACE FUNCTION ludy_email.domain_checks_claim(p_limit integer)
RETURNS TABLE (org_id uuid, id uuid, domain text, verify_token text, dkim_selector text, dkim_public_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT d.org_id, d.id
    FROM ludy_email.sender_domain d
    JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
    WHERE d.next_check_at <= pg_catalog.now() AND ludy_kernel.org_app_on(d.org_id, 'email')
    ORDER BY d.next_check_at, d.org_id, d.id
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
    FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE ludy_email.sender_domain s SET next_check_at = pg_catalog.now() + interval '15 minutes'
  FROM due WHERE s.org_id = due.org_id AND s.id = due.id
  RETURNING s.org_id, s.id, s.domain, s.verify_token, s.dkim_selector, s.dkim_public_key;
END $$;
REVOKE ALL ON FUNCTION ludy_email.domain_checks_claim(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.domain_checks_claim(integer) TO ludy_worker;

-- The worker's queue: one sweep, every minute, with no data. Stately, so at most one sweep is queued or running.
SELECT ludy_jobs.create_queue('email-domain-check', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
