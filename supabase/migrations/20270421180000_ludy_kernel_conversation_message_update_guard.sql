-- SPDX-License-Identifier: AGPL-3.0-only
-- A database guard on conversation_message updates (#2341, from the review of #2323). ludy_tenant holds UPDATE on a readable message's
-- body, attachments and send state, and nothing limited the transitions to the commands' own: a direct UPDATE (only a bug in a command
-- could issue one: the API connection runs no raw SQL) could rewrite a customer's message or mark a queued reply sent.
--
-- ludy_kernel.conversation_message_update_guard() is a BEFORE UPDATE OF (body, attachments, platform_removed_at, send_state,
-- send_attempt) trigger, so the hide and unhide bookkeeping (the hide_* columns, hidden_at/by), external_message_id and sent_at are
-- not touched by it. In a sealed context, a legacy-GUC session or a context-locked transaction it allows only what the commands do:
--   send_state  (outbound rows; inbound rows are held at NULL by their CHECK): queued -> sending, sent, failed, unknown;
--               sending -> sent, failed, unknown; unknown -> sent, failed, queued (a retry); failed -> queued (a retry), sent (a person
--               settles it); sent -> failed (a delivery failure notice). Nothing else (a sent reply never goes back to queued).
--   send_attempt  unchanged, or +1 together with the move to queued from failed or unknown (the retry).
--   platform_removed_at  NULL -> a time once, with body '' and no attachments (the platform removed the message); never changed again.
--   body  unchanged; or blanked by that removal; or, on an inbound message that was not removed, replaced by the system actor
--         (the platform's edit of a customer's message). A member, an agent, or a rewrite of an outbound message is refused.
--   attachments  unchanged; or emptied by the removal; or one file appended to a message that was not removed.
-- A genuine unsealed maintenance session (no context, no legacy GUC, no context advisory lock: the migration runner, a backfill)
-- is not restricted, as the conversation_identity guard (20270414130000) does. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_message_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
  v_actor text;
BEGIN
  IF v_ctx IS NULL THEN
    -- A transaction that entered a context and cleared its GUCs still holds the context advisory lock and is not a maintenance session.
    IF NOT (
      nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
      OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_locks l
        WHERE l.locktype = 'advisory' AND l.classid = 1280656473::oid AND l.objid = v_pid::oid
          AND l.objsubid = 2 AND l.pid = v_pid AND l.granted
      )
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  v_actor := v_ctx ->> 'actor';

  IF NEW.send_state IS DISTINCT FROM OLD.send_state THEN
    IF OLD.direction IS DISTINCT FROM 'out'
       OR NOT (COALESCE(OLD.send_state, '-') || '>' || COALESCE(NEW.send_state, '-')) = ANY (ARRAY[
         'queued>sending', 'queued>sent', 'queued>failed', 'queued>unknown',
         'sending>sent', 'sending>failed', 'sending>unknown',
         'unknown>sent', 'unknown>failed', 'unknown>queued',
         'failed>queued', 'failed>sent',
         'sent>failed'
       ]) THEN
      RAISE EXCEPTION 'CONVERSATION_MESSAGE_SEND_STATE' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.send_attempt IS DISTINCT FROM OLD.send_attempt THEN
    IF NEW.send_attempt <> OLD.send_attempt + 1 OR NEW.send_state IS DISTINCT FROM 'queued' OR OLD.send_state NOT IN ('failed', 'unknown') THEN
      RAISE EXCEPTION 'CONVERSATION_MESSAGE_SEND_STATE' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.platform_removed_at IS DISTINCT FROM OLD.platform_removed_at THEN
    IF OLD.platform_removed_at IS NOT NULL OR NEW.platform_removed_at IS NULL OR NEW.body <> '' OR pg_catalog.cardinality(NEW.attachments) <> 0 THEN
      RAISE EXCEPTION 'CONVERSATION_MESSAGE_BODY' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.body IS DISTINCT FROM OLD.body THEN
    IF NEW.body = '' THEN
      -- Only the removal blanks a body (its platform_removed_at was checked above, and a body cannot be blanked on a removed message again).
      IF OLD.platform_removed_at IS NOT NULL OR NEW.platform_removed_at IS NULL THEN
        RAISE EXCEPTION 'CONVERSATION_MESSAGE_BODY' USING ERRCODE = '23514';
      END IF;
    ELSIF OLD.direction <> 'in' OR OLD.platform_removed_at IS NOT NULL OR v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'CONVERSATION_MESSAGE_BODY' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.attachments IS DISTINCT FROM OLD.attachments THEN
    IF NOT (
      (pg_catalog.cardinality(NEW.attachments) = 0 AND NEW.platform_removed_at IS NOT NULL)
      OR (
        OLD.platform_removed_at IS NULL
        AND pg_catalog.cardinality(NEW.attachments) = pg_catalog.cardinality(OLD.attachments) + 1
        AND NEW.attachments[1:pg_catalog.cardinality(OLD.attachments)] = OLD.attachments
      )
    ) THEN
      RAISE EXCEPTION 'CONVERSATION_MESSAGE_ATTACHMENTS' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_message_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS conversation_message_update_guard ON ludy_kernel.conversation_message;
CREATE TRIGGER conversation_message_update_guard
  BEFORE UPDATE OF body, attachments, platform_removed_at, send_state, send_attempt ON ludy_kernel.conversation_message
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_message_update_guard();
-- Fires under session_replication_role = replica too, like the other guards.
ALTER TABLE ludy_kernel.conversation_message ENABLE ALWAYS TRIGGER conversation_message_update_guard;
