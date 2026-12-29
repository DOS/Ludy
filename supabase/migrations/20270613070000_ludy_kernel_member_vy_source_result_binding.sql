-- SPDX-License-Identifier: AGPL-3.0-only
-- Source transcript result binding for chained post-call private Vy summaries (#13488, Refs #13450, #13392):
--   member_vy_result.source_result_id  nullable uuid column (INSERT-only; no tenant UPDATE grant) binding a
--                                      chained meetings.summary run to its exact source meetings.transcribe
--                                      member_vy_result row.
--   member_vy_result_bind              restated from 20270612020000 to keep source_result_id immutable on
--                                      UPDATE and verify under FOR SHARE on the source row (and under the
--                                      meeting FOR SHARE lock held by start_daily) that the bound source
--                                      transcript result still exists, is ready, and has not expired at both
--                                      INSERT and UPDATE-to-ready time.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.member_vy_result
  ADD COLUMN IF NOT EXISTS source_result_id uuid;

-- Restated from 20270612020000_ludy_kernel_member_vy_post_call_meetings.sql with immutable source_result_id
-- and source transcript liveness enforcement when source_result_id IS NOT NULL.
CREATE OR REPLACE FUNCTION ludy_kernel.member_vy_result_bind() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_body jsonb;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.source_result_id IS DISTINCT FROM OLD.source_result_id THEN
    RAISE EXCEPTION 'new row violates row-level security policy for table "member_vy_result"' USING ERRCODE = '42501', HINT = 'MEMBER_VY_RESULT_RUN_MISMATCH';
  END IF;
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
         OR NEW.source_result_id IS DISTINCT FROM OLD.source_result_id
         OR NEW.tainted IS DISTINCT FROM OLD.tainted
         OR NEW.private_read IS DISTINCT FROM OLD.private_read
         OR NEW.created_at IS DISTINCT FROM OLD.created_at
         OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "member_vy_result"' USING ERRCODE = '42501', HINT = 'MEMBER_VY_RESULT_RUN_MISMATCH';
      END IF;
    END IF;
  END IF;
  -- When a meetings.summary result is bound to a source meetings.transcribe result row (#13488), verify under FOR SHARE
  -- that the source transcript result still exists, is ready, belongs to the same org/member/meeting, and has not expired.
  -- Failing or cancelling a bound run (status = 'failed') remains allowed even after the source row is removed.
  IF NEW.source_result_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.status = 'ready') THEN
    IF NEW.feature IS DISTINCT FROM 'meetings.summary'
       OR NEW.subject_type IS DISTINCT FROM 'meeting'
       OR NEW.source_result_id = NEW.id THEN
      RAISE EXCEPTION 'MEMBER_VY_SOURCE_RESULT_GONE' USING ERRCODE = '23514';
    END IF;
    PERFORM 1
    FROM ludy_kernel.member_vy_result src
    WHERE src.org_id = NEW.org_id
      AND src.id = NEW.source_result_id
      AND src.member_user_id = NEW.member_user_id
      AND src.feature = 'meetings.transcribe'
      AND src.subject_type = 'meeting'
      AND src.subject_id = NEW.subject_id
      AND src.status = 'ready'
      AND src.expires_at > pg_catalog.now()
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MEMBER_VY_SOURCE_RESULT_GONE' USING ERRCODE = '23514';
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
