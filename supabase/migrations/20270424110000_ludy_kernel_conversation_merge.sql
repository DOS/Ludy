-- SPDX-License-Identifier: AGPL-3.0-only
-- The columns kernel.conversation.merge moves when it folds one thread of a connection into another (#3139): a message
-- takes the other thread's id and the next seq numbers, a note follows its thread, and a private-reply thread keeps its
-- parent. Nothing else changes grants: a merge is a system command, and the tenant roles still cannot move a row between orgs
-- (org_id stays outside the grant, and the composite foreign keys hold the connection and kind the same).
SET LOCAL lock_timeout = '2s';

GRANT UPDATE (conversation_id, seq) ON ludy_kernel.conversation_message TO ludy_tenant;
GRANT UPDATE (conversation_id) ON ludy_kernel.conversation_note TO ludy_tenant;
GRANT UPDATE (parent_conversation_id) ON ludy_kernel.conversation TO ludy_tenant;

-- Who may move those columns. The grants above reach every tenant session, and RLS lets any member who may write a channel's threads reach the rows, so
-- the merge's system-only rule is also held by the database: a BEFORE UPDATE guard on each column set lets the change through only for the system actor
-- of the row's org (sealed context) or an unsealed maintenance session (no sealed context, no legacy org/user GUC, no active context advisory lock),
-- as the identity and erased_at guards do. A member's, an admin's, an agent's or a replayed-context write of conversation_id, seq or a non-null
-- parent_conversation_id is refused. Clearing parent_conversation_id stays open: the foreign key's own ON DELETE SET NULL runs it for whoever may delete
-- a thread (an owner, an admin or the system), and it only unlinks.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_move_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
BEGIN
  -- Nested on purpose: PL/pgSQL plans a whole condition, so NEW.parent_conversation_id in an AND with the table test would fail on the
  -- two tables that have no such column (record "new" has no field).
  IF TG_TABLE_NAME = 'conversation' THEN
    IF NEW.parent_conversation_id IS NULL THEN
      RETURN NEW;
    END IF;
  END IF;
  IF v_ctx IS NULL THEN
    IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
       OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory'
           AND l.classid = 1280656473::oid
           AND l.objid = v_pid::oid
           AND l.objsubid = 2
           AND l.pid = v_pid
           AND l.granted
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_MOVE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF v_ctx ->> 'actor' IS DISTINCT FROM 'system' OR (v_ctx ->> 'org')::uuid IS DISTINCT FROM OLD.org_id OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'CONVERSATION_MOVE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_move_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_move_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS conversation_message_move_guard ON ludy_kernel.conversation_message;
CREATE TRIGGER conversation_message_move_guard
  BEFORE UPDATE OF conversation_id, seq ON ludy_kernel.conversation_message
  FOR EACH ROW WHEN (OLD.conversation_id IS DISTINCT FROM NEW.conversation_id OR OLD.seq IS DISTINCT FROM NEW.seq)
  EXECUTE FUNCTION ludy_kernel.conversation_move_guard();
ALTER TABLE ludy_kernel.conversation_message ENABLE ALWAYS TRIGGER conversation_message_move_guard;

DROP TRIGGER IF EXISTS conversation_note_move_guard ON ludy_kernel.conversation_note;
CREATE TRIGGER conversation_note_move_guard
  BEFORE UPDATE OF conversation_id ON ludy_kernel.conversation_note
  FOR EACH ROW WHEN (OLD.conversation_id IS DISTINCT FROM NEW.conversation_id)
  EXECUTE FUNCTION ludy_kernel.conversation_move_guard();
ALTER TABLE ludy_kernel.conversation_note ENABLE ALWAYS TRIGGER conversation_note_move_guard;

DROP TRIGGER IF EXISTS conversation_parent_move_guard ON ludy_kernel.conversation;
CREATE TRIGGER conversation_parent_move_guard
  BEFORE UPDATE OF parent_conversation_id ON ludy_kernel.conversation
  FOR EACH ROW WHEN (OLD.parent_conversation_id IS DISTINCT FROM NEW.parent_conversation_id)
  EXECUTE FUNCTION ludy_kernel.conversation_move_guard();
ALTER TABLE ludy_kernel.conversation ENABLE ALWAYS TRIGGER conversation_parent_move_guard;
