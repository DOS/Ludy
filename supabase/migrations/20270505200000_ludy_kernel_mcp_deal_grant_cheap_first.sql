-- SPDX-License-Identifier: AGPL-3.0-only
-- The deal grant trigger asks the cheap question first (issue #6556, a P3 finding of the security review of #6651): `ludy_kernel.mcp_deal_grant` (20270504140000) called `ctx_mcp_engage_write()`, which reads and
-- verifies the sealed context, on every update of a deal, a person's stage move included, before it looked at the three columns it guards. It now compares the columns first and reads the sealed context only
-- when the title, the amount or the expected close day really changed, so a person's edit and a move of the stage never pay for it. Nothing else changes: the same INSERT stamp, the same refusal, the same
-- trigger (not touched here). The kind is already pinned: `ctx_mcp_engage_write()` is true only for the context kind `mcp_engage_write` with the whole-org scope, so no other kind is let through by it.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_deal_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_agent uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.ai_grant_id := CASE WHEN ludy_kernel.ctx_mcp_engage_write() THEN (ludy_kernel.ctx_verified() ->> 'agent')::uuid ELSE NULL END;
    RETURN NEW;
  END IF;
  NEW.ai_grant_id := OLD.ai_grant_id;
  -- Nested on purpose: the sealed context is read only once a guarded column changed (an AND would not promise the order).
  IF NEW.title IS DISTINCT FROM OLD.title OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.expected_close IS DISTINCT FROM OLD.expected_close THEN
    IF ludy_kernel.ctx_mcp_engage_write() THEN
      v_agent := (ludy_kernel.ctx_verified() ->> 'agent')::uuid;
      IF v_agent IS NULL OR OLD.ai_grant_id IS DISTINCT FROM v_agent OR OLD.actor_origin IS DISTINCT FROM 'mcp' OR OLD.closed_at IS NOT NULL THEN
        RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'ludy_crm.deal';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_deal_grant() FROM PUBLIC;
