-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: pseudonymise ai_step, ai_run and a member's own Vy agent together on member erasure (#7317, follow-up of #7279 / #7300).
-- Idempotent; applied files stay untouched.
--   agent.created_by, ai_run.agent_id   now nullable so member erasure can break every link from the three tables to the erased member.
--   agent_member_vy_shape_check         allows member_user_id IS NULL on a member_vy agent only once status = 'retired'.
--   agent_created_by_check              allows created_by IS NULL only on a retired, pseudonymised member_vy agent.
--   ai_run_agent_or_finished_check      allows agent_id IS NULL only on a non-running run.
--   ai_run policy member_vy_read        also hides pseudonymised runs (agent_id IS NULL) from tenant contexts; budget accounting and org_purge keep seeing them.
--   agent_member_vy_bind                still refuses NULL created_by / member_user_id on INSERT and refuses edits outside member_vy_member_data_purge.
--   ai_run_member_vy_bind               still refuses NULL agent_id on INSERT and refuses edits outside member_vy_member_data_purge.
--   member_vy_former_members_due        also lists former members who still hold a member_vy agent row (even after their results expired) and counts agent/run times in latest exit.
--   member_vy_member_data_purge         after deleting private Vy rows, nulls ai_step.(agent_id, member_run_id), nulls ai_run.agent_id, and retires/nulls the member_vy agent row.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.agent ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE ludy_kernel.agent DROP CONSTRAINT IF EXISTS agent_member_vy_shape_check;
ALTER TABLE ludy_kernel.agent ADD CONSTRAINT agent_member_vy_shape_check
  CHECK (
    (kind = 'member_vy') = (template_key = 'kernel.member_vy')
    AND (kind = 'org_chart' OR member_user_id IS NOT NULL OR status = 'retired')
    AND (kind <> 'org_chart' OR member_user_id IS NULL)
  );
ALTER TABLE ludy_kernel.agent DROP CONSTRAINT IF EXISTS agent_created_by_check;
ALTER TABLE ludy_kernel.agent ADD CONSTRAINT agent_created_by_check
  CHECK (created_by IS NOT NULL OR (kind = 'member_vy' AND member_user_id IS NULL AND status = 'retired'));

ALTER TABLE ludy_kernel.ai_run ALTER COLUMN agent_id DROP NOT NULL;
ALTER TABLE ludy_kernel.ai_run DROP CONSTRAINT IF EXISTS ai_run_agent_or_finished_check;
ALTER TABLE ludy_kernel.ai_run ADD CONSTRAINT ai_run_agent_or_finished_check
  CHECK (agent_id IS NOT NULL OR status <> 'running');

DROP POLICY IF EXISTS member_vy_read ON ludy_kernel.ai_run;
CREATE POLICY member_vy_read ON ludy_kernel.ai_run AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    ai_run.agent_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.agent a
      WHERE a.org_id = ai_run.org_id AND a.id = ai_run.agent_id AND a.kind = 'member_vy'
        AND (a.member_user_id IS NULL OR a.member_user_id IS DISTINCT FROM (SELECT ludy_kernel.ctx_acting_user_id())))
  )
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION ludy_kernel.agent_member_vy_bind() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by IS NULL THEN
      -- member_vy_bind fires alphabetically before refuse_agent_write; let agent_write_guard raise AGENT_FORBIDDEN for agent contexts.
      IF ludy_kernel.ctx_actor_type() = 'agent' THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'MEMBER_VY_AGENT_BINDING' USING ERRCODE = '42501';
    END IF;
    IF NEW.kind = 'member_vy' THEN
      IF NEW.template_key IS DISTINCT FROM 'kernel.member_vy' THEN
        RAISE EXCEPTION 'MEMBER_VY_AGENT_BINDING' USING ERRCODE = '42501';
      END IF;
      IF ludy_kernel.ctx_actor_type() = 'user' THEN
        IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
           OR NEW.member_user_id IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
          RAISE EXCEPTION 'MEMBER_VY_AGENT_BINDING' USING ERRCODE = '42501';
        END IF;
      ELSIF ludy_kernel.ctx_actor_type() = 'system' THEN
        IF ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
           OR NOT EXISTS (SELECT 1 FROM ludy_kernel.member_vy_system_feature)
           OR NOT ludy_kernel.member_vy_member_active(NEW.org_id, NEW.member_user_id) THEN
          RAISE EXCEPTION 'MEMBER_VY_AGENT_BINDING' USING ERRCODE = '42501';
        END IF;
      ELSE
        RAISE EXCEPTION 'MEMBER_VY_AGENT_BINDING' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.kind = 'member_vy'
     AND NEW.kind = 'member_vy'
     AND NEW.org_id = OLD.org_id
     AND NEW.template_key = OLD.template_key
     AND NEW.member_user_id IS NULL
     AND NEW.created_by IS NULL
     AND NEW.status = 'retired'
     AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     AND ludy_kernel.ctx_actor_type() = 'system'
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND pg_catalog.current_setting('ludy.member_vy_purge', true) = OLD.org_id::text THEN
    RETURN NEW;
  END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.member_user_id IS DISTINCT FROM OLD.member_user_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.kind = 'member_vy' AND NEW.template_key IS DISTINCT FROM OLD.template_key) THEN
    RAISE EXCEPTION 'MEMBER_VY_AGENT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.agent_member_vy_bind() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_member_vy_bind() FROM %I', v_role);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS member_vy_bind ON ludy_kernel.agent;
CREATE TRIGGER member_vy_bind BEFORE INSERT OR UPDATE ON ludy_kernel.agent
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.agent_member_vy_bind();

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
         OR EXISTS (SELECT 1 FROM ludy_kernel.member_vy_system_feature f WHERE f.feature = NEW.feature) THEN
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
REVOKE ALL ON FUNCTION ludy_kernel.ai_run_member_vy_bind() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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

CREATE OR REPLACE FUNCTION ludy_kernel.member_vy_former_members_due(p_limit integer)
RETURNS TABLE (org_id uuid, user_id uuid, recorded boolean) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'MEMBER_VY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT f.org_id, f.user_id, f.recorded FROM (
      SELECT d.org_id, d.user_id,
        COALESCE((
          SELECT x.last_exit >= COALESCE((
              SELECT pg_catalog.max(n.t) FROM (
                SELECT pg_catalog.max(r.created_at) AS t FROM ludy_kernel.member_vy_result r WHERE r.org_id = d.org_id AND r.member_user_id = d.user_id
                UNION ALL
                SELECT pg_catalog.max(GREATEST(m.created_at, m.updated_at)) FROM ludy_kernel.member_vy_memory m WHERE m.org_id = d.org_id AND m.member_user_id = d.user_id
                UNION ALL
                SELECT pg_catalog.max(t.created_at) FROM ludy_meetings.translation t WHERE t.org_id = d.org_id AND t.member_user_id = d.user_id
                UNION ALL
                SELECT pg_catalog.max(l.created_at) FROM ludy_meetings.live_line l JOIN ludy_meetings.meeting lm ON lm.org_id = l.org_id AND lm.id = l.meeting_id
                WHERE l.org_id = d.org_id AND lm.recorder_user_id = d.user_id
                UNION ALL
                SELECT pg_catalog.max(a.created_at) FROM ludy_kernel.agent a WHERE a.org_id = d.org_id AND a.kind = 'member_vy' AND a.member_user_id = d.user_id
                UNION ALL
                SELECT pg_catalog.max(ar.started_at) FROM ludy_kernel.ai_run ar JOIN ludy_kernel.agent a ON a.org_id = ar.org_id AND a.id = ar.agent_id
                WHERE ar.org_id = d.org_id AND a.kind = 'member_vy' AND a.member_user_id = d.user_id) n),
              '-infinity'::timestamptz)
          FROM (
            SELECT pg_catalog.max(a.occurred_at) AS last_exit FROM ludy_kernel.audit_event a
            WHERE a.org_id = d.org_id AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = d.user_id) x
          WHERE x.last_exit IS NOT NULL), false) AS recorded
      FROM (
          SELECT x.org_id, x.member_user_id AS user_id FROM ludy_kernel.member_vy_result x
          UNION
          SELECT y.org_id, y.member_user_id FROM ludy_kernel.member_vy_memory y
          UNION
          SELECT z.org_id, z.member_user_id FROM ludy_meetings.translation z
          UNION
          SELECT w.org_id, wm.recorder_user_id FROM ludy_meetings.live_line w JOIN ludy_meetings.meeting wm ON wm.org_id = w.org_id AND wm.id = w.meeting_id
          UNION
          SELECT a.org_id, a.member_user_id FROM ludy_kernel.agent a WHERE a.kind = 'member_vy' AND a.member_user_id IS NOT NULL) AS d
      WHERE EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = d.org_id AND t.status IN ('active', 'offboarding'))
        AND NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = d.org_id AND m.user_id = d.user_id)
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.audit_event a
          WHERE a.org_id = d.org_id AND a.occurred_at > pg_catalog.now() - interval '30 days'
            AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = d.user_id)) AS f
    ORDER BY f.recorded DESC, f.org_id, f.user_id LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.member_vy_former_members_due(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.member_vy_former_members_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.member_vy_former_members_due(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_kernel.member_vy_member_data_purge(p_org uuid, p_user uuid)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_last_exit timestamptz;
  v_newest timestamptz;
  v_n bigint := 0;
  v_m bigint := 0;
  v_t bigint := 0;
  v_l bigint := 0;
  v_s bigint := 0;
  v_r bigint := 0;
  v_a bigint := 0;
  v_agent_ids uuid[];
  v_run_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEMBER_VY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR v_org IS DISTINCT FROM p_org OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'MEMBER_VY_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- A re-add of this user (ludy_kernel.invite_accept) either committed before this and the check below sees it, or waits
  -- until this transaction ends.
  PERFORM ludy_kernel.membership_lock(v_org, p_user);
  IF EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = p_user) THEN
    RETURN 0;
  END IF;
  -- Nothing goes in the 30 days after the removal (the rule of ludy_notes.member_items_purge).
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.audit_event a
    WHERE a.org_id = v_org AND a.occurred_at > pg_catalog.now() - interval '30 days'
      AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = p_user
  ) THEN
    RETURN 0;
  END IF;
  -- The latest exit must be recorded: a removal in the audit trail, not older than the user's newest private Vy row. Otherwise the membership that made the
  -- rows ended with no record, there is no date to count the 30 days from, and nothing is removed.
  SELECT pg_catalog.max(a.occurred_at) INTO v_last_exit FROM ludy_kernel.audit_event a
  WHERE a.org_id = v_org AND a.command = 'kernel.member.remove' AND a.outcome = 'ok' AND a.target_id = p_user;
  IF v_last_exit IS NULL THEN
    RETURN 0;
  END IF;
  SELECT pg_catalog.max(n.t) INTO v_newest FROM (
    SELECT pg_catalog.max(r.created_at) AS t FROM ludy_kernel.member_vy_result r WHERE r.org_id = v_org AND r.member_user_id = p_user
    UNION ALL
    SELECT pg_catalog.max(GREATEST(m.created_at, m.updated_at)) FROM ludy_kernel.member_vy_memory m WHERE m.org_id = v_org AND m.member_user_id = p_user
    UNION ALL
    SELECT pg_catalog.max(t.created_at) FROM ludy_meetings.translation t WHERE t.org_id = v_org AND t.member_user_id = p_user
    UNION ALL
    SELECT pg_catalog.max(l.created_at) FROM ludy_meetings.live_line l JOIN ludy_meetings.meeting lm ON lm.org_id = l.org_id AND lm.id = l.meeting_id
    WHERE l.org_id = v_org AND lm.recorder_user_id = p_user
    UNION ALL
    SELECT pg_catalog.max(a.created_at) FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.kind = 'member_vy' AND a.member_user_id = p_user
    UNION ALL
    SELECT pg_catalog.max(ar.started_at) FROM ludy_kernel.ai_run ar JOIN ludy_kernel.agent a ON a.org_id = ar.org_id AND a.id = ar.agent_id
    WHERE ar.org_id = v_org AND a.kind = 'member_vy' AND a.member_user_id = p_user) n;
  IF v_newest IS NOT NULL AND v_newest > v_last_exit THEN
    RETURN 0;
  END IF;
  DELETE FROM ludy_kernel.member_vy_result r WHERE r.org_id = v_org AND r.member_user_id = p_user;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM ludy_kernel.member_vy_memory m WHERE m.org_id = v_org AND m.member_user_id = p_user;
  GET DIAGNOSTICS v_m = ROW_COUNT;
  -- The member's machine translations of meetings (summary and transcript), in this org.
  DELETE FROM ludy_meetings.translation t WHERE t.org_id = v_org AND t.member_user_id = p_user;
  GET DIAGNOSTICS v_t = ROW_COUNT;
  -- The live preview lines (the recorder's own tainted draft of the transcript) of the meetings this user recorded: the meetings stay, the user's draft goes.
  DELETE FROM ludy_meetings.live_line l USING ludy_meetings.meeting lm
  WHERE l.org_id = v_org AND lm.org_id = l.org_id AND lm.id = l.meeting_id AND lm.recorder_user_id = p_user;
  GET DIAGNOSTICS v_l = ROW_COUNT;
  -- Pseudonymise ai_step, ai_run and the member's own Vy agent row together (#7317): break every link to the member and their runs while keeping org/module cost history.
  SELECT COALESCE(pg_catalog.array_agg(a.id), ARRAY[]::uuid[])
  INTO v_agent_ids
  FROM (
    SELECT a.id FROM ludy_kernel.agent a
    WHERE a.org_id = v_org AND a.kind = 'member_vy' AND a.member_user_id = p_user
    ORDER BY a.id
    FOR UPDATE
  ) a;
  IF pg_catalog.cardinality(v_agent_ids) > 0 THEN
    SELECT COALESCE(pg_catalog.array_agg(r.id), ARRAY[]::uuid[])
    INTO v_run_ids
    FROM (
      SELECT r.id FROM ludy_kernel.ai_run r
      WHERE r.org_id = v_org AND r.agent_id = ANY (v_agent_ids)
      ORDER BY r.id
      FOR UPDATE
    ) r;
    UPDATE ludy_kernel.ai_step s
    SET agent_id = NULL, member_run_id = NULL
    WHERE s.org_id = v_org
      AND (
        s.agent_id = ANY (v_agent_ids)
        OR (pg_catalog.cardinality(v_run_ids) > 0 AND s.member_run_id = ANY (v_run_ids))
      );
    GET DIAGNOSTICS v_s = ROW_COUNT;
    PERFORM pg_catalog.set_config('ludy.member_vy_purge', v_org::text, true);
    BEGIN
      UPDATE ludy_kernel.ai_run r
      SET agent_id = NULL,
          status = CASE WHEN r.status = 'running' THEN 'cancelled' ELSE r.status END,
          finished_at = CASE WHEN r.status = 'running' THEN pg_catalog.now() ELSE r.finished_at END
      WHERE r.org_id = v_org AND r.agent_id = ANY (v_agent_ids);
      GET DIAGNOSTICS v_r = ROW_COUNT;
      UPDATE ludy_kernel.agent a
      SET member_user_id = NULL,
          created_by = NULL,
          status = 'retired',
          updated_at = pg_catalog.now()
      WHERE a.org_id = v_org AND a.id = ANY (v_agent_ids);
      GET DIAGNOSTICS v_a = ROW_COUNT;
    EXCEPTION WHEN OTHERS THEN
      PERFORM pg_catalog.set_config('ludy.member_vy_purge', '', true);
      RAISE;
    END;
    PERFORM pg_catalog.set_config('ludy.member_vy_purge', '', true);
  END IF;
  RETURN v_n + v_m + v_t + v_l + v_s + v_r + v_a;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.member_vy_member_data_purge(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.member_vy_member_data_purge(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.member_vy_member_data_purge(uuid, uuid) TO ludy_worker;
