-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #2746, finding F7 of #2744): a resubmitted proposal inherits authors only from an expired
-- source proposal of the same org and the same command, and at most once per source. Idempotent; applied files stay
-- untouched.
--
-- Why: proposal_status_guard (20261105030000) let a user's pending proposal insert inherit authors from
-- resubmitted_from without checking that the source had the same command or a resubmittable status. With raw SQL
-- in an owner's own context (the #1793/#1822 threat model), in a two-approver org an owner could point at an old
-- proposal they created and another approver edited, inherit both as authors, and reach owner_override on an
-- unrelated proposal.
--
-- What this migration enforces:
--   - proposal_resubmitted_from_uq: partial unique index on (org_id, resubmitted_from) WHERE resubmitted_from IS NOT NULL
--     (created in 20261028010000 and restated idempotently with IF NOT EXISTS).
--   - ludy_kernel.proposal_status_guard(): keeps every existing rule from 20261105030000 (as rebranded to ludy_kernel
--     and ludy_finance in 20270315090000 / 20270316140000), refuses non-staff INSERT with status = 'expired', and when
--     NEW.resubmitted_from IS NOT NULL on non-staff INSERT requires NEW.status = 'pending', ctx_actor_type() = 'user',
--     a source row r in the same org with r.id IS DISTINCT FROM NEW.id, r.command IS NOT DISTINCT FROM NEW.command,
--     r.status = 'expired', r.decided_at IS NOT NULL (matching kernel.proposal.resubmit / packages/kernel/src/queries.ts),
--     r.requested_by_agent IS NULL, jsonb_typeof(r.authors) = 'array', caller authorized by mayResubmit (caller in user
--     authors or zero user authors in r.authors), and no other proposal in NEW.org_id already referencing
--     NEW.resubmitted_from. Inherited non-caller author entries must match elements of r.authors by exact JSONB equality.
--     On non-staff UPDATE, resubmitted_from is frozen (immutable).
SET LOCAL lock_timeout = '2s';

CREATE UNIQUE INDEX IF NOT EXISTS proposal_resubmitted_from_uq
  ON ludy_kernel.proposal (org_id, resubmitted_from)
  WHERE resubmitted_from IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_kernel.proposal_status_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_allowed boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
         OR pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IN ('approved', 'executed', 'expired')
       OR pg_catalog.num_nonnulls(NEW.executed_command_id, NEW.decided_by, NEW.decided_by_agent, NEW.decided_at, NEW.result) > 0 THEN
      RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('to', NEW.status)::text;
    END IF;
    -- A resubmitted proposal (#2746) comes only from a user's pending insert referencing an unresubmitted, expired
    -- (decided_at IS NOT NULL), non-agent source proposal of the same org and command whose authors array either names
    -- the caller as a user author or has zero user entries (matching kernel.proposal.resubmit and mayResubmit).
    IF NEW.resubmitted_from IS NOT NULL THEN
      IF NEW.status IS DISTINCT FROM 'pending'
         OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.proposal r
           WHERE r.org_id = NEW.org_id
             AND r.id = NEW.resubmitted_from
             AND r.id IS DISTINCT FROM NEW.id
             AND r.command IS NOT DISTINCT FROM NEW.command
             AND r.status = 'expired'
             AND r.decided_at IS NOT NULL
             AND r.requested_by_agent IS NULL
             AND pg_catalog.jsonb_typeof(r.authors) = 'array'
             AND (
               r.authors @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id()))
               OR NOT EXISTS (
                 SELECT 1
                 FROM pg_catalog.jsonb_array_elements(
                   CASE WHEN pg_catalog.jsonb_typeof(r.authors) = 'array' THEN r.authors ELSE '[]'::jsonb END
                 ) a
                 WHERE a->>'type' = 'user'
               )
             )
         )
         OR EXISTS (
           SELECT 1 FROM ludy_kernel.proposal p2
           WHERE p2.org_id = NEW.org_id
             AND p2.resubmitted_from = NEW.resubmitted_from
             AND p2.id IS DISTINCT FROM NEW.id
         ) THEN
        RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
          DETAIL = pg_catalog.json_build_object('to', NEW.status, 'frozen', 'resubmitted_from')::text;
      END IF;
    END IF;
    -- A user's pending proposal (kernel.proposal.request, resubmit) names its writer among the authors, and no other
    -- author but exact elements of the proposal it asks for again; its snapshot is the database's own, taken here in
    -- the same statement (#1793), so the gate's P10 and P12 stand on what the database itself records.
    IF NEW.status = 'pending' AND ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'user' THEN
      IF NOT coalesce(NEW.authors @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id())), false)
         OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_array_elements(
             CASE WHEN pg_catalog.jsonb_typeof(NEW.authors) = 'array' THEN NEW.authors ELSE '[]'::jsonb END
           ) e
           WHERE e IS DISTINCT FROM pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id())
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.proposal r
               WHERE NEW.resubmitted_from IS NOT NULL AND r.org_id = NEW.org_id AND r.id = NEW.resubmitted_from
                 AND r.id IS DISTINCT FROM NEW.id
                 AND r.command IS NOT DISTINCT FROM NEW.command
                 AND r.status = 'expired'
                 AND r.decided_at IS NOT NULL
                 AND r.requested_by_agent IS NULL
                 AND pg_catalog.jsonb_typeof(r.authors) = 'array'
                 AND (
                   r.authors @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id()))
                   OR NOT EXISTS (
                     SELECT 1
                     FROM pg_catalog.jsonb_array_elements(
                       CASE WHEN pg_catalog.jsonb_typeof(r.authors) = 'array' THEN r.authors ELSE '[]'::jsonb END
                     ) a
                     WHERE a->>'type' = 'user'
                   )
                 )
                 AND EXISTS (
                   SELECT 1
                   FROM pg_catalog.jsonb_array_elements(
                     CASE WHEN pg_catalog.jsonb_typeof(r.authors) = 'array' THEN r.authors ELSE '[]'::jsonb END
                   ) a
                   WHERE a = e
                 ))) THEN
        RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
          DETAIL = pg_catalog.json_build_object('to', NEW.status, 'frozen', 'policy')::text;
      END IF;
      NEW.eligible_approvers := ludy_kernel.approval_eligible_now(NEW.org_id, NEW.command);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('from', OLD.status, 'deleted', true)::text;
    END IF;
    RETURN OLD;
  END IF;

  -- What P10 and P12 stand on (#1793): outside the system context (the worker reads files and records agents'
  -- proposals), a proposal's command and snapshot do not change; its authors only grow, and only by the writer; and a
  -- change of its content is a new revision whose writer is among the authors (as kernel.proposal.edit makes it), so
  -- nobody approves content they wrote while not counted as its author.
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     AND ((NEW.command, NEW.eligible_approvers) IS DISTINCT FROM (OLD.command, OLD.eligible_approvers)
          OR (OLD.authors IS NOT NULL AND NOT coalesce(NEW.authors @> OLD.authors, false))
          OR EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(CASE WHEN pg_catalog.jsonb_typeof(NEW.authors) = 'array' THEN NEW.authors ELSE '[]'::jsonb END) e
            WHERE NOT coalesce(OLD.authors @> pg_catalog.jsonb_build_array(e), false) AND e IS DISTINCT FROM pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id()))
          OR ((NEW.payload, NEW.title, NEW.request_input, NEW.duplicate_of, NEW.revision)
                IS DISTINCT FROM (OLD.payload, OLD.title, OLD.request_input, OLD.duplicate_of, OLD.revision)
              AND NOT (NEW.revision > OLD.revision AND coalesce(NEW.authors @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', ludy_kernel.ctx_user_id())), false)))) THEN
    RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('from', OLD.status, 'to', NEW.status, 'frozen', 'policy')::text;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('from', OLD.status, 'frozen', 'id')::text;
  END IF;

  IF NEW.resubmitted_from IS DISTINCT FROM OLD.resubmitted_from THEN
    RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('from', OLD.status, 'frozen', 'resubmitted_from')::text;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE
      -- Only the worker's system context (an agent's approval, kernel.agent.proposal.approve) moves it itself; a user's
      -- approval goes through ludy_kernel.proposal_approve, a definer this guard does not check (#1793).
      WHEN OLD.status = 'pending' AND NEW.status = 'approved' THEN
        NEW.executed_command_id IS NOT NULL AND ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system'
      WHEN OLD.status = 'pending' AND NEW.status = 'rejected' THEN
        NEW.decided_by IS NOT NULL AND NEW.decided_at IS NOT NULL
      WHEN OLD.status = 'pending' AND NEW.status = 'expired' THEN
        NEW.decided_at IS NOT NULL
      -- The proposal's command ran in this transaction, for this proposal, as this actor: the runtime writes its ok row
      -- before the execution marks the proposal executed (#1816).
      -- For a ledger command, its effect too: a journal entry for this proposal, posted in this transaction (#1842). The
      -- command stays as it was approved, the system context included, so the checks are of the command that executes.
      WHEN OLD.status = 'approved' AND NEW.status = 'executed' THEN
        NEW.command IS NOT DISTINCT FROM OLD.command
        AND ludy_kernel.proposal_execution_recorded(NEW.org_id, NEW.id, OLD.command)
        AND ludy_finance.ledger_effect_recorded(NEW.org_id, NEW.id, OLD.command)
      ELSE false
    END;
    IF NOT v_allowed THEN
      RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('from', OLD.status, 'to', NEW.status)::text;
    END IF;
  END IF;

  -- The decision of an approved or decided proposal stays as it was made.
  IF OLD.status <> 'pending'
     AND (NEW.decided_by, NEW.decided_by_agent, NEW.decided_at, NEW.executed_command_id)
         IS DISTINCT FROM (OLD.decided_by, OLD.decided_by_agent, OLD.decided_at, OLD.executed_command_id) THEN
    RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('from', OLD.status, 'to', NEW.status, 'frozen', 'decision')::text;
  END IF;
  -- A terminal proposal stays as it is, every column of it. org_id is left to the tenant policy, whose WITH CHECK
  -- refuses a move to another org (and the RLS matrix expects that refusal, not this one).
  IF OLD.status IN ('executed', 'rejected', 'failed', 'expired')
     AND pg_catalog.to_jsonb(NEW) - 'org_id' IS DISTINCT FROM pg_catalog.to_jsonb(OLD) - 'org_id' THEN
    RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('from', OLD.status, 'to', NEW.status, 'frozen', 'content')::text;
  END IF;
  RETURN NEW;
END $$;
-- A trigger function only; nobody calls it directly.
REVOKE ALL ON FUNCTION ludy_kernel.proposal_status_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.proposal_status_guard() FROM %I', v_role);
  END LOOP;
END $$;
