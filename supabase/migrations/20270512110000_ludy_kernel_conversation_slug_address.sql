-- SPDX-License-Identifier: AGPL-3.0-only
-- Engage Inbox human-readable slug-based conversation email address (<org-slug>@in.ludy.so, #7612).
-- Keeps Finance document intake strictly 24-hex and preserves legacy 24-hex conversation tokens.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Allow slug-shaped tokens for conversation addresses while keeping
--    Finance document addresses strictly 24-hex.
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.inbound_address DROP CONSTRAINT IF EXISTS inbound_address_token_format;
ALTER TABLE ludy_kernel.inbound_address ADD CONSTRAINT inbound_address_token_format CHECK (
  (kind = 'document' AND token ~ '^[0-9a-f]{24}$')
  OR (
    kind = 'conversation'
    AND (
      token ~ '^[0-9a-f]{24}$'
      OR (pg_catalog.length(token) BETWEEN 2 AND 64 AND token ~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$')
    )
  )
) NOT VALID;
ALTER TABLE ludy_kernel.inbound_address VALIDATE CONSTRAINT inbound_address_token_format;

ALTER TABLE ludy_kernel.tenant DROP CONSTRAINT IF EXISTS tenant_conversation_token_format;
ALTER TABLE ludy_kernel.tenant ADD CONSTRAINT tenant_conversation_token_format CHECK (
  conversation_token IS NULL
  OR conversation_token ~ '^[0-9a-f]{24}$'
  OR (pg_catalog.length(conversation_token) BETWEEN 2 AND 64 AND conversation_token ~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$')
) NOT VALID;
ALTER TABLE ludy_kernel.tenant VALIDATE CONSTRAINT tenant_conversation_token_format;

-- ---------------------------------------------------------------------------
-- 2. Issue a slug-based conversation address on first use, falling back to
--    <prefix>-<5 digits> on collision, long slug, UUID-like slug, or reserved
--    local-part.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_address_issue()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_token text;
  v_slug text;
  v_raw text;
  v_prefix text;
  v_use_bare boolean;
  v_digits text;
  v_candidate text;
  v_reserved text[] := ARRAY[
    'bounce', 'unsubscribe', 'postmaster', 'abuse', 'admin', 'root',
    'mailer-daemon', 'hostmaster', 'webmaster', 'noreply', 'no-reply',
    'support', 'billing', 'invoice', 'hoadon', 'security', 'privacy',
    'system', 'ludy', 'mail', 'inbox'
  ];
BEGIN
  IF v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'CONVERSATION_ADDRESS_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT t.conversation_token, t.slug INTO v_token, v_slug
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org AND t.status = 'active'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TENANT_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_token IS NOT NULL THEN
    RETURN v_token;
  END IF;

  v_raw := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_slug, '')));
  IF v_raw = ''
     OR v_raw ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_raw ~ '^[0-9a-f]{24,}$'
     OR pg_catalog.length(v_raw) < 2
     OR v_raw !~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'
     OR v_raw = ANY(v_reserved) THEN
    v_use_bare := false;
    v_prefix := 'org';
  ELSIF pg_catalog.length(v_raw) > 48 THEN
    v_prefix := pg_catalog.rtrim(pg_catalog.left(v_raw, 40), '-');
    IF pg_catalog.length(v_prefix) < 2 OR v_prefix = ANY(v_reserved) THEN
      v_prefix := 'org';
    END IF;
    v_use_bare := false;
  ELSE
    v_use_bare := true;
    v_prefix := pg_catalog.rtrim(pg_catalog.left(v_raw, 40), '-');
    IF pg_catalog.length(v_prefix) < 2 OR v_prefix = ANY(v_reserved) THEN
      v_prefix := 'org';
    END IF;
  END IF;

  v_token := NULL;
  IF v_use_bare THEN
    INSERT INTO ludy_kernel.inbound_address (org_id, token, kind)
    VALUES (v_org, v_raw, 'conversation')
    ON CONFLICT (token) DO NOTHING
    RETURNING token INTO v_token;
  END IF;
  IF v_token IS NULL THEN
    FOR attempt IN 1..10 LOOP
      v_digits := pg_catalog.lpad((('x' || pg_catalog.left(ludy_kernel.random_token(), 7))::bit(28)::integer % 100000)::text, 5, '0');
      v_candidate := v_prefix || '-' || v_digits;
      INSERT INTO ludy_kernel.inbound_address (org_id, token, kind)
      VALUES (v_org, v_candidate, 'conversation')
      ON CONFLICT (token) DO NOTHING
      RETURNING token INTO v_token;
      EXIT WHEN v_token IS NOT NULL;
    END LOOP;
  END IF;
  IF v_token IS NULL THEN
    RAISE EXCEPTION 'INBOUND_TOKEN_EXHAUSTED' USING ERRCODE = '23505';
  END IF;
  UPDATE ludy_kernel.tenant SET conversation_token = v_token WHERE org_id = v_org;
  RETURN v_token;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Rotate the conversation address to <prefix>-<6 hex>, keeping all locks,
--    owner checks, rate limits, and tombstones unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_address_rotate()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_per_day_raw text := NULLIF(pg_catalog.current_setting('ludy.inbound_rotate_limit_per_day', true), '');
  v_total_raw text := NULLIF(pg_catalog.current_setting('ludy.inbound_rotate_limit_total', true), '');
  v_per_day integer;
  v_total integer;
  v_recent integer;
  v_all integer;
  v_oldest timestamptz;
  v_now timestamptz;
  v_lock_timeout text := pg_catalog.current_setting('lock_timeout');
  v_token text;
  v_slug text;
  v_raw text;
  v_prefix text;
  v_candidate text;
  v_active boolean := false;
  v_reserved text[] := ARRAY[
    'bounce', 'unsubscribe', 'postmaster', 'abuse', 'admin', 'root',
    'mailer-daemon', 'hostmaster', 'webmaster', 'noreply', 'no-reply',
    'support', 'billing', 'invoice', 'hoadon', 'security', 'privacy',
    'system', 'ludy', 'mail', 'inbox'
  ];
BEGIN
  IF v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF (v_per_day_raw IS NOT NULL AND v_per_day_raw !~ '^[1-9][0-9]{0,5}$')
     OR (v_total_raw IS NOT NULL AND v_total_raw !~ '^[1-9][0-9]{0,5}$') THEN
    RAISE EXCEPTION 'INBOUND_ROTATE_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;
  v_per_day := COALESCE(v_per_day_raw::integer, 3);
  v_total := COALESCE(v_total_raw::integer, 50);

  PERFORM pg_catalog.set_config('lock_timeout', '3s', true);
  BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.conversation.address_rotate:' || v_org::text, 0));
    SELECT t.slug INTO v_slug FROM ludy_kernel.tenant t WHERE t.org_id = v_org AND t.status = 'active' FOR UPDATE;
    v_active := FOUND;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    RAISE EXCEPTION 'INBOUND_ROTATE_RATE_LIMITED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.json_build_object('rule', 'inbound_rotate_busy', 'retryAfterSeconds', 1)::text;
  END;
  PERFORM pg_catalog.set_config('lock_timeout', v_lock_timeout, true);

  IF NOT v_active THEN
    RAISE EXCEPTION 'TENANT_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'INBOUND_ROTATE_OWNER_ONLY' USING ERRCODE = '42501';
  END IF;

  v_now := pg_catalog.clock_timestamp();
  SELECT (pg_catalog.count(*) FILTER (WHERE a.retired_at IS NOT NULL))::integer,
         (pg_catalog.count(*) FILTER (WHERE a.retired_at > v_now - interval '24 hours'))::integer
    INTO v_all, v_recent
  FROM ludy_kernel.inbound_address a
  WHERE a.org_id = v_org AND a.kind = 'conversation';
  IF v_all >= v_total THEN
    RAISE EXCEPTION 'INBOUND_ROTATE_RATE_LIMITED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.json_build_object('rule', 'inbound_rotate_total', 'limit', v_total)::text;
  END IF;
  IF v_recent >= v_per_day THEN
    SELECT a.retired_at INTO v_oldest
    FROM ludy_kernel.inbound_address a
    WHERE a.org_id = v_org AND a.kind = 'conversation' AND a.retired_at > v_now - interval '24 hours'
    ORDER BY a.retired_at DESC
    OFFSET v_per_day - 1 LIMIT 1;
    RAISE EXCEPTION 'INBOUND_ROTATE_RATE_LIMITED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.json_build_object(
        'rule', 'inbound_rotate_per_day',
        'limit', v_per_day,
        'retryAfterSeconds', GREATEST(1, pg_catalog.ceil(
          pg_catalog.date_part('epoch', v_oldest + interval '24 hours' - v_now)))::integer)::text;
  END IF;

  v_raw := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_slug, '')));
  IF v_raw = ''
     OR v_raw ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR v_raw ~ '^[0-9a-f]{24,}$'
     OR pg_catalog.length(v_raw) < 2
     OR v_raw !~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'
     OR v_raw = ANY(v_reserved) THEN
    v_prefix := 'org';
  ELSE
    v_prefix := pg_catalog.rtrim(pg_catalog.left(v_raw, 40), '-');
    IF pg_catalog.length(v_prefix) < 2 OR v_prefix = ANY(v_reserved) THEN
      v_prefix := 'org';
    END IF;
  END IF;

  UPDATE ludy_kernel.inbound_address SET retired_at = v_now WHERE org_id = v_org AND kind = 'conversation' AND retired_at IS NULL;
  FOR attempt IN 1..10 LOOP
    v_candidate := v_prefix || '-' || pg_catalog.left(ludy_kernel.random_token(), 6);
    INSERT INTO ludy_kernel.inbound_address (org_id, token, kind)
    VALUES (v_org, v_candidate, 'conversation')
    ON CONFLICT (token) DO NOTHING
    RETURNING token INTO v_token;
    EXIT WHEN v_token IS NOT NULL;
  END LOOP;
  IF v_token IS NULL THEN
    RAISE EXCEPTION 'INBOUND_TOKEN_EXHAUSTED' USING ERRCODE = '23505';
  END IF;
  UPDATE ludy_kernel.tenant SET conversation_token = v_token WHERE org_id = v_org;
  RETURN v_token;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Preserve exact owner and EXECUTE matrix.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    EXECUTE pg_catalog.format('GRANT ludy_definer_tenant TO %I WITH INHERIT TRUE, SET TRUE', current_user);
  END IF;
END $$;
GRANT CREATE ON SCHEMA ludy_kernel TO ludy_definer_tenant;
ALTER FUNCTION ludy_kernel.conversation_address_issue() OWNER TO ludy_definer_tenant;
ALTER FUNCTION ludy_kernel.conversation_address_rotate() OWNER TO ludy_definer_tenant;
REVOKE CREATE ON SCHEMA ludy_kernel FROM ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_address_issue() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_address_rotate() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_address_issue() TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_address_rotate() TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Idempotent one-time backfill for active orgs with a 24-hex conversation
--    token that have not yet received any email conversation.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_raw text;
  v_inserted text;
  v_reserved text[] := ARRAY[
    'bounce', 'unsubscribe', 'postmaster', 'abuse', 'admin', 'root',
    'mailer-daemon', 'hostmaster', 'webmaster', 'noreply', 'no-reply',
    'support', 'billing', 'invoice', 'hoadon', 'security', 'privacy',
    'system', 'ludy', 'mail', 'inbox'
  ];
BEGIN
  FOR r IN
    SELECT t.org_id, t.slug
    FROM ludy_kernel.tenant t
    WHERE t.status = 'active'
      AND t.conversation_token ~ '^[0-9a-f]{24}$'
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.conversation c
        WHERE c.org_id = t.org_id AND c.kind = 'email'
      )
    ORDER BY t.created_at, t.org_id
    FOR UPDATE OF t SKIP LOCKED
  LOOP
    v_raw := pg_catalog.lower(pg_catalog.btrim(COALESCE(r.slug, '')));
    IF pg_catalog.length(v_raw) BETWEEN 2 AND 48
       AND v_raw ~ '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'
       AND v_raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND v_raw !~ '^[0-9a-f]{24,}$'
       AND NOT (v_raw = ANY(v_reserved))
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.inbound_address a WHERE a.token = v_raw
       ) THEN
      BEGIN
        v_inserted := NULL;
        UPDATE ludy_kernel.inbound_address
        SET retired_at = pg_catalog.clock_timestamp()
        WHERE org_id = r.org_id AND kind = 'conversation' AND retired_at IS NULL;

        INSERT INTO ludy_kernel.inbound_address (org_id, token, kind)
        VALUES (r.org_id, v_raw, 'conversation')
        ON CONFLICT (token) DO NOTHING
        RETURNING token INTO v_inserted;

        IF v_inserted IS NULL THEN
          RAISE EXCEPTION USING ERRCODE = 'P0002';
        END IF;

        UPDATE ludy_kernel.tenant
        SET conversation_token = v_inserted
        WHERE org_id = r.org_id;
      EXCEPTION WHEN SQLSTATE 'P0002' THEN
        NULL;
      END;
    END IF;
  END LOOP;
END $$;
