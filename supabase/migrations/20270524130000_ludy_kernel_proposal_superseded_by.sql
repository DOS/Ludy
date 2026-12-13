-- SPDX-License-Identifier: AGPL-3.0-only
-- Record which newer proposal superseded an older pending proposal when it expired (#8317, follow-up of #8200 / #8314).
-- Idempotent; applied files stay untouched.
--
-- ludy_kernel.proposal.superseded_by
--     the newer proposal in the same org that replaced this one (kernel.mcp.proposal_notify / supersedeOlderReplies).
--     NULL for proposals that expired by org timeout or are not expired. Enforced to be non-self and set only when
--     status = 'expired'. Composite FK (org_id, superseded_by) -> (org_id, id) keeps tenancy intact and is backed by
--     a partial btree index matching conformance rules.
--
-- ludy_kernel.proposal_status_guard()
--     restates 20270405190000_ludy_kernel_proposal_resubmit_guard.sql and adds three guards for superseded_by:
--     1. non-staff INSERT refuses non-null superseded_by (PROPOSAL_STATUS_TRANSITION);
--     2. non-staff INSERT with resubmitted_from requires r.superseded_by IS NULL (matching resubmitSource and
--        preventing org_purge v_keep_proposal from keeping a superseded proposal without its replacement);
--     3. non-staff UPDATE pending -> expired allows non-null superseded_by only in the system context
--        (ctx_actor_type() = 'system'), preventing user contexts from forging replacement links or probing
--        cross-entity proposal ids through the FK.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.proposal
  ADD COLUMN IF NOT EXISTS superseded_by uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'proposal_superseded_by_expired_ck'
      AND conrelid = 'ludy_kernel.proposal'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.proposal
      ADD CONSTRAINT proposal_superseded_by_expired_ck
      CHECK (superseded_by IS NULL OR (status = 'expired' AND superseded_by <> id));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'proposal_superseded_by_fk'
      AND conrelid = 'ludy_kernel.proposal'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.proposal
      ADD CONSTRAINT proposal_superseded_by_fk
      FOREIGN KEY (org_id, superseded_by) REFERENCES ludy_kernel.proposal (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS proposal_superseded_by_idx
  ON ludy_kernel.proposal (org_id, superseded_by)
  WHERE superseded_by IS NOT NULL;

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
       OR pg_catalog.num_nonnulls(NEW.executed_command_id, NEW.decided_by, NEW.decided_by_agent, NEW.decided_at, NEW.result, NEW.superseded_by) > 0 THEN
      RAISE EXCEPTION 'PROPOSAL_STATUS_TRANSITION' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('to', NEW.status)::text;
    END IF;
    -- A resubmitted proposal (#2746) comes only from a user's pending insert referencing an unresubmitted, expired
    -- (decided_at IS NOT NULL), non-superseded (#8317), non-agent source proposal of the same org and command whose
    -- authors array either names the caller as a user author or has zero user entries (matching kernel.proposal.resubmit
    -- and mayResubmit).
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
             AND r.superseded_by IS NULL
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
                 AND r.superseded_by IS NULL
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
        AND (NEW.superseded_by IS NULL OR ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system')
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
