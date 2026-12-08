-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7126, Stage 15): Unified HR chat notification channels (Telegram Bot and Slack Incoming Webhook),
-- sealed target credentials, employee self-service Telegram opt-in with PDPL consent, and link-only delivery log.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. PDPL-safe summary_meta validator (`ludy_hr.chat_summary_meta_ok`)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.chat_summary_meta_ok(p_meta jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
  v_val jsonb;
  v_count integer := 0;
  v_str text;
BEGIN
  IF p_meta IS NULL OR pg_catalog.jsonb_typeof(p_meta) <> 'object' THEN
    RETURN false;
  END IF;
  IF pg_catalog.octet_length(p_meta::text) > 1024 THEN
    RETURN false;
  END IF;

  FOR v_key, v_val IN SELECT e.key, e.value FROM pg_catalog.jsonb_each(p_meta) AS e LOOP
    v_count := v_count + 1;
    IF v_count > 12 THEN
      RETURN false;
    END IF;
    IF v_key NOT IN ('event', 'title', 'period', 'count', 'status', 'kind', 'channel_label', 'employee_name', 'date') THEN
      RETURN false;
    END IF;
    IF v_key = 'count' THEN
      IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
        CONTINUE;
      END IF;
      IF pg_catalog.jsonb_typeof(v_val) <> 'number'
         OR v_val::text !~ '^[0-9]{1,5}$'
         OR (v_val::text)::integer NOT BETWEEN 0 AND 10000 THEN
        RETURN false;
      END IF;
    ELSE
      IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
        CONTINUE;
      END IF;
      IF pg_catalog.jsonb_typeof(v_val) <> 'string' THEN
        RETURN false;
      END IF;
      v_str := v_val #>> '{}';
      IF pg_catalog.char_length(v_str) > 200 THEN
        RETURN false;
      END IF;
      IF v_str ~* '(bot[0-9]{5,}:|hooks\.slack\.com/services/|luong|lương|salary|gross|net_?pay|thue|thuế|tncn|bhxh|bhyt|bhtn|bao hiem|bảo hiểm|cccd|cmnd|iban|so tai khoan|tai khoan|tài khoản|bank_?account|payslip\.pdf)' THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  RETURN true;
END $$;

-- ============================================================================
-- 2. Tables
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.chat_channel (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('telegram', 'slack')),
  label text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 1 AND 80),
  enabled boolean NOT NULL DEFAULT true,
  saved_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS chat_channel_org_kind_idx
  ON ludy_hr.chat_channel (org_id, kind, enabled);

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.chat_channel');
REVOKE ALL ON TABLE ludy_hr.chat_channel FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_hr.chat_channel TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.chat_channel AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.chat_channel AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS chat_channel_select ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY chat_channel_select ON ludy_hr.chat_channel AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '         WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (chat_channel.kind = ''telegram'' AND chat_channel.enabled = true '
    '        AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '              WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '        AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e '
    '              WHERE e.org_id = chat_channel.org_id AND e.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '                AND e.erased_at IS NULL AND e.status = ''active''))))';

  EXECUTE 'DROP POLICY IF EXISTS chat_channel_insert ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY chat_channel_insert ON ludy_hr.chat_channel AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS chat_channel_update ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY chat_channel_update ON ludy_hr.chat_channel AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS chat_channel_delete ON ludy_hr.chat_channel';
  EXECUTE
    'CREATE POLICY chat_channel_delete ON ludy_hr.chat_channel AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_channel.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';
END $$;

CREATE TABLE IF NOT EXISTS ludy_hr.chat_channel_target (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 4096),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT chat_channel_target_channel_uq UNIQUE (org_id, channel_id),
  CONSTRAINT chat_channel_target_channel_fk FOREIGN KEY (org_id, channel_id)
    REFERENCES ludy_hr.chat_channel (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_hr.chat_channel_target ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_hr.chat_channel_target FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.chat_channel_target FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.chat_channel_target');

CREATE TABLE IF NOT EXISTS ludy_hr.member_chat_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  user_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('telegram')),
  external_chat_id text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(external_chat_id)) BETWEEN 1 AND 64),
  consent_given_at timestamptz NOT NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT member_chat_link_channel_fk FOREIGN KEY (org_id, channel_id)
    REFERENCES ludy_hr.chat_channel (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS member_chat_link_user_active_idx
  ON ludy_hr.member_chat_link (org_id, user_id, kind)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS member_chat_link_channel_idx
  ON ludy_hr.member_chat_link (org_id, channel_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.member_chat_link');
REVOKE ALL ON TABLE ludy_hr.member_chat_link FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_hr.member_chat_link TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.member_chat_link AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.member_chat_link AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS member_chat_link_select ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY member_chat_link_select ON ludy_hr.member_chat_link AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '         WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (member_chat_link.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '        AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '              WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member''))))';

  EXECUTE 'DROP POLICY IF EXISTS member_chat_link_insert ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY member_chat_link_insert ON ludy_hr.member_chat_link AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '         WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (member_chat_link.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '        AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '              WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member''))))';

  EXECUTE 'DROP POLICY IF EXISTS member_chat_link_update ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY member_chat_link_update ON ludy_hr.member_chat_link AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '         WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (member_chat_link.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '        AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '              WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'')))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '         WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (member_chat_link.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '        AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '              WHERE tm.org_id = member_chat_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member''))))';

  EXECUTE 'DROP POLICY IF EXISTS member_chat_link_delete ON ludy_hr.member_chat_link';
  EXECUTE
    'CREATE POLICY member_chat_link_delete ON ludy_hr.member_chat_link AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

CREATE TABLE IF NOT EXISTS ludy_hr.chat_delivery (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  channel_id uuid NOT NULL,
  recipient_user_id uuid NULL,
  kind text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(kind)) BETWEEN 1 AND 64),
  dedupe_key text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(dedupe_key)) BETWEEN 1 AND 200),
  deep_link_path text NOT NULL CHECK (
    pg_catalog.char_length(deep_link_path) <= 256
    AND deep_link_path ~ '^(/o/[A-Za-z0-9._-]+)?/hr/[A-Za-z0-9._/?=&%-]*$'
    AND deep_link_path !~ '(^|/)\.\.(/|$)'
    AND deep_link_path !~* '%2e%2e'
  ),
  summary_meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (ludy_hr.chat_summary_meta_ok(summary_meta)),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped', 'ambiguous')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NULL,
  attempt_started_at timestamptz NULL,
  http_status smallint NULL CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  last_error_code text NULL CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z0-9_]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  sent_at timestamptz NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT chat_delivery_channel_fk FOREIGN KEY (org_id, channel_id)
    REFERENCES ludy_hr.chat_channel (org_id, id) ON DELETE CASCADE,
  CONSTRAINT chat_delivery_dedupe_uq UNIQUE (org_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS chat_delivery_due_idx
  ON ludy_hr.chat_delivery (status, next_attempt_at, created_at)
  WHERE status IN ('queued', 'failed', 'sending');

CREATE INDEX IF NOT EXISTS chat_delivery_channel_idx
  ON ludy_hr.chat_delivery (org_id, channel_id, created_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.chat_delivery');
REVOKE ALL ON TABLE ludy_hr.chat_delivery FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_hr.chat_delivery TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.chat_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.chat_delivery AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS chat_delivery_select ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY chat_delivery_select ON ludy_hr.chat_delivery AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS chat_delivery_insert ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY chat_delivery_insert ON ludy_hr.chat_delivery AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS chat_delivery_update ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY chat_delivery_update ON ludy_hr.chat_delivery AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm '
    '        WHERE tm.org_id = chat_delivery.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS chat_delivery_delete ON ludy_hr.chat_delivery';
  EXECUTE
    'CREATE POLICY chat_delivery_delete ON ludy_hr.chat_delivery AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. Standing, context, and sealed credential definers
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.chat_standing(p_org uuid, p_channel uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM ludy_hr.chat_channel c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    JOIN ludy_kernel.tenant_member m ON m.org_id = c.org_id AND m.user_id = c.saved_by AND m.role IN ('owner', 'admin')
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE c.org_id = p_org AND c.id = p_channel
  )
$$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_system()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END $$;

-- API login (`ludy_app`): seals or drops the credential envelope of a channel owned by an owner/admin in a user context.
CREATE OR REPLACE FUNCTION ludy_hr.chat_target_put(p_channel_id uuid, p_key_id text, p_envelope bytea)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM ludy_hr.chat_channel c WHERE c.org_id = v_org AND c.id = p_channel_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HR_CHAT_CHANNEL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO ludy_hr.chat_channel_target (org_id, channel_id, key_id, envelope)
  VALUES (v_org, p_channel_id, p_key_id, p_envelope)
  ON CONFLICT ON CONSTRAINT chat_channel_target_channel_uq DO UPDATE
    SET key_id = EXCLUDED.key_id, envelope = EXCLUDED.envelope, sealed_at = pg_catalog.now();
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_target_drop(p_channel_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_hr.chat_channel_target t WHERE t.org_id = v_org AND t.channel_id = p_channel_id;
END $$;

-- Worker login (`ludy_worker`): read sealed envelope, rotate keys, and record delivery outcomes.
CREATE OR REPLACE FUNCTION ludy_hr.chat_target_get(p_channel_id uuid)
RETURNS TABLE (key_id text, envelope bytea)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
BEGIN
  IF NOT ludy_hr.chat_standing(v_org, p_channel_id) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT t.key_id, t.envelope
  FROM ludy_hr.chat_channel_target t
  WHERE t.org_id = v_org AND t.channel_id = p_channel_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_target_usable(p_org_id uuid, p_channel_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ludy_hr.chat_standing(p_org_id, p_channel_id)
$$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_target_reseal_due(p_key_id text, p_limit integer, p_after_sealed timestamptz, p_after_id uuid)
RETURNS TABLE (org_id uuid, channel_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.org_id, k.channel_id, k.key_id, k.sealed_at
  FROM ludy_hr.chat_channel_target k
  JOIN ludy_kernel.tenant t ON t.org_id = k.org_id AND t.status = 'active'
  WHERE k.key_id <> p_key_id
    AND ludy_hr.chat_target_usable(k.org_id, k.channel_id)
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.channel_id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.channel_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_target_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (WHERE ludy_hr.chat_target_usable(k.org_id, k.channel_id)),
    pg_catalog.count(*) FILTER (WHERE NOT ludy_hr.chat_target_usable(k.org_id, k.channel_id))
  FROM ludy_hr.chat_channel_target k
  GROUP BY k.key_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_target_reseal(
  p_channel_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_envelope bytea
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_target ludy_hr.chat_channel_target%ROWTYPE;
BEGIN
  SELECT * INTO v_target
  FROM ludy_hr.chat_channel_target t
  WHERE t.org_id = v_org AND t.channel_id = p_channel_id
  FOR UPDATE;
  IF NOT FOUND
     OR v_target.key_id IS DISTINCT FROM p_from_key_id
     OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_target.envelope), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT ludy_hr.chat_standing(v_org, p_channel_id) THEN
    RETURN false;
  END IF;
  UPDATE ludy_hr.chat_channel_target t
  SET key_id = p_key_id, envelope = p_envelope, sealed_at = pg_catalog.now()
  WHERE t.org_id = v_org AND t.channel_id = p_channel_id;
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_open(p_limit integer)
RETURNS TABLE (org_id uuid, id uuid, action text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT d.org_id, d.id,
    CASE
      WHEN d.status = 'sending' THEN 'lost'
      WHEN d.created_at <= pg_catalog.clock_timestamp() - interval '24 hours' THEN 'expire'
      ELSE 'send'
    END
  FROM ludy_hr.chat_delivery d
  JOIN ludy_kernel.tenant t
    ON t.org_id = d.org_id
   AND t.status = 'active'
   AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
  WHERE (d.status = 'sending' AND d.attempt_started_at <= pg_catalog.clock_timestamp() - interval '3 minutes')
     OR (d.status = 'queued'
         AND (d.created_at <= pg_catalog.clock_timestamp() - interval '24 hours'
              OR d.next_attempt_at IS NULL
              OR d.next_attempt_at <= pg_catalog.clock_timestamp()))
     OR (d.status = 'failed' AND d.attempts < 4
         AND d.next_attempt_at IS NOT NULL
         AND (d.created_at <= pg_catalog.clock_timestamp() - interval '24 hours'
              OR d.next_attempt_at <= pg_catalog.clock_timestamp()))
  ORDER BY d.created_at, d.id
  LIMIT GREATEST(1, LEAST(p_limit, 200));
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_context(p_id uuid)
RETURNS TABLE (
  id uuid,
  channel_id uuid,
  channel_kind text,
  channel_enabled boolean,
  channel_standing boolean,
  recipient_user_id uuid,
  recipient_chat_id text,
  recipient_consented boolean,
  kind text,
  deep_link_path text,
  summary_meta jsonb,
  status text,
  attempts integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
BEGIN
  RETURN QUERY
  SELECT
    d.id,
    d.channel_id,
    c.kind,
    c.enabled,
    ludy_hr.chat_standing(d.org_id, d.channel_id),
    d.recipient_user_id,
    l.external_chat_id,
    (l.id IS NOT NULL AND l.revoked_at IS NULL AND l.consent_given_at IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee pe
       WHERE pe.org_id = d.org_id
         AND pe.user_id = d.recipient_user_id
         AND pe.erased_at IS NULL
         AND pe.status = 'active'
     )),
    d.kind,
    d.deep_link_path,
    d.summary_meta,
    d.status,
    d.attempts
  FROM ludy_hr.chat_delivery d
  JOIN ludy_hr.chat_channel c ON c.org_id = d.org_id AND c.id = d.channel_id
  LEFT JOIN LATERAL (
    SELECT mcl.id, mcl.external_chat_id, mcl.revoked_at, mcl.consent_given_at
    FROM ludy_hr.member_chat_link mcl
    WHERE mcl.org_id = d.org_id
      AND mcl.channel_id = d.channel_id
      AND mcl.user_id = d.recipient_user_id
      AND mcl.revoked_at IS NULL
    ORDER BY mcl.created_at DESC
    LIMIT 1
  ) l ON d.recipient_user_id IS NOT NULL
  WHERE d.org_id = v_org AND d.id = p_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_record(
  p_id uuid,
  p_outcome text,
  p_http integer,
  p_code text,
  p_next_attempt_at timestamptz DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_hr.chat_system();
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('begin', 'sent', 'failed', 'ambiguous', 'skipped', 'expired')
     OR (p_http IS NOT NULL AND p_http NOT BETWEEN 100 AND 599)
     OR (p_code IS NOT NULL AND p_code !~ '^[A-Z0-9_]{1,64}$') THEN
    RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_outcome = 'begin' THEN
    UPDATE ludy_hr.chat_delivery d
    SET status = 'sending',
        attempt_started_at = pg_catalog.clock_timestamp(),
        attempts = d.attempts + 1,
        next_attempt_at = NULL
    WHERE d.org_id = v_org
      AND d.id = p_id
      AND (d.status = 'queued'
           OR (d.status = 'failed'
               AND d.attempts < 4
               AND d.next_attempt_at IS NOT NULL
               AND d.next_attempt_at <= pg_catalog.clock_timestamp()))
      AND d.attempt_started_at IS NULL
      AND d.created_at > pg_catalog.clock_timestamp() - interval '24 hours';
    RETURN FOUND;
  END IF;

  IF p_outcome = 'skipped' THEN
    UPDATE ludy_hr.chat_delivery d
    SET status = 'skipped',
        attempt_started_at = NULL,
        next_attempt_at = NULL,
        http_status = p_http,
        last_error_code = p_code
    WHERE d.org_id = v_org AND d.id = p_id AND d.status IN ('queued', 'failed', 'sending');
    RETURN FOUND;
  END IF;

  IF p_outcome = 'expired' THEN
    UPDATE ludy_hr.chat_delivery d
    SET status = 'failed',
        attempt_started_at = NULL,
        next_attempt_at = NULL,
        http_status = p_http,
        last_error_code = COALESCE(p_code, 'DELIVERY_EXPIRED')
    WHERE d.org_id = v_org AND d.id = p_id AND d.status IN ('queued', 'failed');
    RETURN FOUND;
  END IF;

  UPDATE ludy_hr.chat_delivery d
  SET status = p_outcome,
      attempt_started_at = NULL,
      next_attempt_at = CASE WHEN p_outcome = 'failed' THEN p_next_attempt_at ELSE NULL END,
      http_status = p_http,
      last_error_code = CASE WHEN p_outcome = 'sent' THEN NULL ELSE p_code END,
      sent_at = CASE WHEN p_outcome = 'sent' THEN pg_catalog.clock_timestamp() ELSE d.sent_at END
  WHERE d.org_id = v_org AND d.id = p_id AND d.status = 'sending';
  RETURN FOUND;
END $$;

-- ============================================================================
-- 4. Function grants (strict split: API put/drop vs Worker-only definers)
-- ============================================================================
REVOKE ALL ON FUNCTION
  ludy_hr.chat_summary_meta_ok(jsonb),
  ludy_hr.chat_standing(uuid, uuid),
  ludy_hr.chat_system(),
  ludy_hr.chat_target_put(uuid, text, bytea),
  ludy_hr.chat_target_drop(uuid),
  ludy_hr.chat_target_get(uuid),
  ludy_hr.chat_target_usable(uuid, uuid),
  ludy_hr.chat_target_reseal_due(text, integer, timestamptz, uuid),
  ludy_hr.chat_target_key_counts(),
  ludy_hr.chat_target_reseal(uuid, text, text, text, bytea),
  ludy_hr.chat_delivery_open(integer),
  ludy_hr.chat_delivery_context(uuid),
  ludy_hr.chat_delivery_record(uuid, text, integer, text, timestamptz)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_hr.chat_summary_meta_ok(jsonb), '
      'ludy_hr.chat_standing(uuid, uuid), '
      'ludy_hr.chat_system(), '
      'ludy_hr.chat_target_put(uuid, text, bytea), '
      'ludy_hr.chat_target_drop(uuid), '
      'ludy_hr.chat_target_get(uuid), '
      'ludy_hr.chat_target_usable(uuid, uuid), '
      'ludy_hr.chat_target_reseal_due(text, integer, timestamptz, uuid), '
      'ludy_hr.chat_target_key_counts(), '
      'ludy_hr.chat_target_reseal(uuid, text, text, text, bytea), '
      'ludy_hr.chat_delivery_open(integer), '
      'ludy_hr.chat_delivery_context(uuid), '
      'ludy_hr.chat_delivery_record(uuid, text, integer, text, timestamptz) FROM %I',
      v_role);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_summary_meta_ok(jsonb)
TO ludy_tenant, ludy_app, ludy_worker;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_target_put(uuid, text, bytea),
  ludy_hr.chat_target_drop(uuid)
TO ludy_app;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_target_get(uuid),
  ludy_hr.chat_target_reseal_due(text, integer, timestamptz, uuid),
  ludy_hr.chat_target_key_counts(),
  ludy_hr.chat_target_reseal(uuid, text, text, text, bytea),
  ludy_hr.chat_delivery_open(integer),
  ludy_hr.chat_delivery_context(uuid),
  ludy_hr.chat_delivery_record(uuid, text, integer, text, timestamptz)
TO ludy_worker;
