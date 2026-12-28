-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow post-call private member-Vy support for meetings.transcribe and meetings.summary
-- (#13450, Epic #13392, ADR-0049 2026-12-28 amendment):
--   member_vy_system_feature          adds fail-closed dual-mode columns (allow_user_start DEFAULT false,
--                                     counts_only DEFAULT true) and seeds meetings.transcribe and
--                                     meetings.summary with (allow_user_start = true, counts_only = false).
--   ai_run_member_vy_bind             restated from 20270524200000 (preserving erasure pseudonymisation)
--                                     so user-started runs are allowed when allow_user_start = true while
--                                     system-only features (meetings.brief_daily) remain blocked to users.
--   member_vy_result_bind             restated from 20270329010000 so counts_only = true features keep
--                                     strict counts-only validation while dual-mode meetings features store
--                                     private JSON results exclusively from member_vy/user contexts; system
--                                     actors still cannot insert ready/body rows or update to ready/body.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.member_vy_system_feature
  ADD COLUMN IF NOT EXISTS allow_user_start boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS counts_only boolean NOT NULL DEFAULT true;

INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr, allow_user_start, counts_only)
VALUES
  ('meetings.transcribe', 'meetings', 'ADR-0049', true, false),
  ('meetings.summary', 'meetings', 'ADR-0049', true, false)
ON CONFLICT (feature) DO UPDATE
  SET allow_user_start = EXCLUDED.allow_user_start,
      counts_only = EXCLUDED.counts_only;

-- Restated from 20270524200000_ludy_kernel_member_vy_erasure_pseudonymise.sql with one change:
-- the user branch checks NOT f.allow_user_start so dual-mode features remain user-startable.
CREATE OR REPLACE FUNCTION ludy_kernel.ai_run_member_vy_bind() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_member uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.agent_id IS NULL AND OLD.agent_id IS NOT NULL
       AND NEW.status <> 'running'
       AND NEW.module IS NOT DISTINCT FROM OLD.module
       AND NEW.feature IS NOT DISTINCT FROM OLD.feature
       AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
       AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
       AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
       AND ludy_kernel.ctx_actor_type() = 'system'
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND pg_catalog.current_setting('ludy.member_vy_purge', true) = OLD.org_id::text
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.agent a
         WHERE a.org_id = OLD.org_id AND a.id = OLD.agent_id AND a.kind = 'member_vy'
       ) THEN
      RETURN NEW;
    END IF;
    IF NEW.agent_id IS DISTINCT FROM OLD.agent_id
       OR NEW.module IS DISTINCT FROM OLD.module
       OR NEW.feature IS DISTINCT FROM OLD.feature THEN
      RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
    END IF;
    IF (NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.started_at IS DISTINCT FROM OLD.started_at)
       AND EXISTS (SELECT 1 FROM ludy_kernel.agent a WHERE a.org_id = NEW.org_id AND a.id = NEW.agent_id AND a.kind = 'member_vy')
       AND (NEW.started_at IS DISTINCT FROM OLD.started_at OR NEW.expires_at > OLD.started_at + interval '4 hours') THEN
      RAISE EXCEPTION 'MEMBER_VY_RUN_EXPIRY' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.agent_id IS NULL THEN
    -- member_vy_bind fires alphabetically before refuse_agent_write; let agent_write_guard raise AGENT_FORBIDDEN for agent contexts.
    IF ludy_kernel.ctx_actor_type() = 'agent' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
  END IF;
  SELECT a.member_user_id INTO v_member FROM ludy_kernel.agent a
  WHERE a.org_id = NEW.org_id AND a.id = NEW.agent_id AND a.kind = 'member_vy';
  IF FOUND THEN
    IF v_member IS NULL THEN
      RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
    END IF;
    IF ludy_kernel.ctx_actor_type() = 'user' THEN
      IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
         OR v_member IS DISTINCT FROM ludy_kernel.ctx_user_id()
         OR EXISTS (
           SELECT 1 FROM ludy_kernel.member_vy_system_feature f
           WHERE f.feature = NEW.feature AND NOT f.allow_user_start
         ) THEN
        RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
      END IF;
    ELSIF ludy_kernel.ctx_actor_type() = 'system' THEN
      IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.member_vy_system_feature f
           WHERE f.feature = NEW.feature AND f.module = NEW.module
         )
         OR NOT ludy_kernel.member_vy_member_active(NEW.org_id, v_member) THEN
        RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'MEMBER_VY_RUN_BINDING' USING ERRCODE = '42501';
    END IF;
    IF NEW.expires_at > NEW.started_at + interval '4 hours' THEN
      RAISE EXCEPTION 'MEMBER_VY_RUN_EXPIRY' USING ERRCODE = '23514';
    END IF;
    IF NEW.feature IS NULL THEN
      RAISE EXCEPTION 'MEMBER_VY_RUN_FEATURE' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.feature IS NOT NULL THEN
    RAISE EXCEPTION 'MEMBER_VY_RUN_FEATURE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.ai_run_member_vy_bind() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.ai_run_member_vy_bind() FROM %I', v_role);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS member_vy_bind ON ludy_kernel.ai_run;
CREATE TRIGGER member_vy_bind BEFORE INSERT OR UPDATE OF agent_id, module, feature, started_at, expires_at ON ludy_kernel.ai_run
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.ai_run_member_vy_bind();

-- Restated from 20270329010000_ludy_kernel_member_vy_daily_brief.sql with one change:
-- the counts-only body check applies strictly to catalog rows with counts_only = true.
CREATE OR REPLACE FUNCTION ludy_kernel.member_vy_result_bind() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_body jsonb;
BEGIN
  IF TG_OP = 'INSERT' AND ludy_kernel.ctx_actor_type() = 'system' THEN
    IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
       OR NEW.status IS DISTINCT FROM 'running'
       OR NEW.body IS NOT NULL
       OR NOT EXISTS (
         SELECT 1 FROM ludy_kernel.ai_run r
         JOIN ludy_kernel.agent a ON a.org_id = r.org_id AND a.id = r.agent_id
         JOIN ludy_kernel.member_vy_system_feature f ON f.feature = NEW.feature AND f.module = r.module
         WHERE r.org_id = NEW.org_id AND r.id = NEW.run_id AND a.kind = 'member_vy'
           AND a.member_user_id = NEW.member_user_id AND r.feature = NEW.feature
       )
       OR NOT ludy_kernel.member_vy_member_active(NEW.org_id, NEW.member_user_id) THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "member_vy_result"' USING ERRCODE = '42501', HINT = 'MEMBER_VY_RESULT_RUN_MISMATCH';
    END IF;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.ai_run r
      JOIN ludy_kernel.agent a ON a.org_id = r.org_id AND a.id = r.agent_id
      WHERE r.org_id = NEW.org_id AND r.id = NEW.run_id AND a.kind = 'member_vy' AND a.member_user_id = NEW.member_user_id AND r.feature = NEW.feature) THEN
      RAISE EXCEPTION 'new row violates row-level security policy for table "member_vy_result"' USING ERRCODE = '42501', HINT = 'MEMBER_VY_RESULT_RUN_MISMATCH';
    END IF;
    -- System updates occur only via SECURITY DEFINER run completion/cancel definers failing an already-running row (zero body, zero ready writes).
    IF TG_OP = 'UPDATE' AND ludy_kernel.ctx_actor_type() = 'system' THEN
      IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
         OR OLD.status IS DISTINCT FROM 'running'
         OR NEW.status IS DISTINCT FROM 'failed'
         OR NEW.body IS NOT NULL
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR NEW.id IS DISTINCT FROM OLD.id
         OR NEW.member_user_id IS DISTINCT FROM OLD.member_user_id
         OR NEW.run_id IS DISTINCT FROM OLD.run_id
         OR NEW.feature IS DISTINCT FROM OLD.feature
         OR NEW.subject_type IS DISTINCT FROM OLD.subject_type
         OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
         OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
         OR NEW.tainted IS DISTINCT FROM OLD.tainted
         OR NEW.private_read IS DISTINCT FROM OLD.private_read
         OR NEW.created_at IS DISTINCT FROM OLD.created_at
         OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "member_vy_result"' USING ERRCODE = '42501', HINT = 'MEMBER_VY_RESULT_RUN_MISMATCH';
      END IF;
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.member_vy_system_feature f
    WHERE f.feature = NEW.feature AND f.counts_only
  ) THEN
    IF NEW.status = 'ready' THEN
      IF NEW.body IS NULL
         OR pg_catalog.length(NEW.body) < 2
         OR pg_catalog.length(NEW.body) > 160
         OR NEW.body !~ '^\{[[:space:]]*"[a-z_]{1,12}"[[:space:]]*:[[:space:]]*(0|[1-9][0-9]{0,9})([[:space:]]*,[[:space:]]*"[a-z_]{1,12}"[[:space:]]*:[[:space:]]*(0|[1-9][0-9]{0,9}))*[[:space:]]*\}$' THEN
        RAISE EXCEPTION 'MEMBER_VY_RESULT_COUNTS_ONLY' USING ERRCODE = '23514';
      END IF;
      BEGIN
        v_body := NEW.body::jsonb;
      EXCEPTION WHEN data_exception OR invalid_text_representation THEN
        RAISE EXCEPTION 'MEMBER_VY_RESULT_COUNTS_ONLY' USING ERRCODE = '23514';
      END;
      IF pg_catalog.jsonb_typeof(v_body) <> 'object'
         OR (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(v_body)) NOT BETWEEN 1 AND 6
         OR pg_catalog.regexp_count(NEW.body, '"[a-z_]{1,12}"[[:space:]]*:')
            IS DISTINCT FROM (SELECT pg_catalog.count(*) FROM pg_catalog.jsonb_object_keys(v_body))::integer
         OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_each(v_body) AS e(k, v)
           WHERE e.k <> ALL (ARRAY['v', 'meetings', 'facts', 'sentences', 'lines', 'dropped'])
              OR pg_catalog.jsonb_typeof(e.v) <> 'number'
              OR (e.v::text) !~ '^(0|[1-9][0-9]{0,9})$'
         ) THEN
        RAISE EXCEPTION 'MEMBER_VY_RESULT_COUNTS_ONLY' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.body IS NOT NULL THEN
      RAISE EXCEPTION 'MEMBER_VY_RESULT_COUNTS_ONLY' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.created_at > pg_catalog.now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'MEMBER_VY_RESULT_CREATED_IN_FUTURE' USING ERRCODE = '23514';
  END IF;
  IF NEW.expires_at > LEAST(NEW.created_at, pg_catalog.now()) + interval '31 days' THEN
    RAISE EXCEPTION 'MEMBER_VY_RESULT_EXPIRY_TOO_LONG' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.member_vy_result_bind() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.member_vy_result_bind() FROM %I', v_role);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS member_vy_result_bind ON ludy_kernel.member_vy_result;
CREATE TRIGGER member_vy_result_bind BEFORE INSERT OR UPDATE ON ludy_kernel.member_vy_result
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.member_vy_result_bind();
