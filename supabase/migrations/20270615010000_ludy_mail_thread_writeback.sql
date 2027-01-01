-- SPDX-License-Identifier: AGPL-3.0-only
-- Durable per-thread writeback state for ludy_mail (#13642):
-- Tracks pending move, read/unread, and star/flag changes made in Ludy so the worker
-- pushes them to Gmail, Outlook, IMAP or sandbox outside the DB transaction and retries
-- safely, while preventing stale sync passes from undoing in-flight local changes.
-- Metadata-only nullable/constant-default columns on ludy_mail.thread; existing RLS and
-- table grants apply automatically.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.thread
  ADD COLUMN IF NOT EXISTS writeback_gen bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_move_folder_id uuid,
  ADD COLUMN IF NOT EXISTS pending_move_gen bigint,
  ADD COLUMN IF NOT EXISTS pending_move_at timestamptz,
  ADD COLUMN IF NOT EXISTS pending_move_remove_labels text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS pending_read boolean,
  ADD COLUMN IF NOT EXISTS pending_read_gen bigint,
  ADD COLUMN IF NOT EXISTS pending_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS pending_flag boolean,
  ADD COLUMN IF NOT EXISTS pending_flag_gen bigint,
  ADD COLUMN IF NOT EXISTS writeback_cursor_at timestamptz,
  ADD COLUMN IF NOT EXISTS writeback_cursor_id uuid,
  ADD COLUMN IF NOT EXISTS writeback_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS writeback_next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS writeback_lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS writeback_last_error text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.thread'::regclass
      AND conname = 'thread_writeback_gen_ck'
  ) THEN
    ALTER TABLE ludy_mail.thread
      ADD CONSTRAINT thread_writeback_gen_ck CHECK (writeback_gen >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.thread'::regclass
      AND conname = 'thread_writeback_attempts_ck'
  ) THEN
    ALTER TABLE ludy_mail.thread
      ADD CONSTRAINT thread_writeback_attempts_ck CHECK (writeback_attempts >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.thread'::regclass
      AND conname = 'thread_writeback_last_error_ck'
  ) THEN
    ALTER TABLE ludy_mail.thread
      ADD CONSTRAINT thread_writeback_last_error_ck
      CHECK (writeback_last_error IS NULL OR pg_catalog.length(writeback_last_error) <= 128);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.thread'::regclass
      AND conname = 'thread_pending_move_remove_labels_ck'
  ) THEN
    ALTER TABLE ludy_mail.thread
      ADD CONSTRAINT thread_pending_move_remove_labels_ck
      CHECK (pg_catalog.cardinality(pending_move_remove_labels) <= 50);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS thread_pending_writeback_idx
  ON ludy_mail.thread (org_id, mailbox_id, writeback_next_attempt_at ASC NULLS FIRST, id ASC)
  WHERE pending_move_folder_id IS NOT NULL
     OR pending_read IS NOT NULL
     OR pending_flag IS NOT NULL;

-- Prioritize active mailboxes with due pending writebacks ahead of routine sync rotation
-- so retryable move/read/flag changes are never starved beyond the 50-mailbox sweep cap.
-- migration-lint: cross-module #13642 mailboxes_due_for_sync reads active and disconnecting mailboxes across ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailboxes_due_for_sync(p_limit integer DEFAULT 50)
RETURNS TABLE (
  org_id uuid,
  mailbox_id uuid,
  provider text,
  status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT a.org_id, a.id AS mailbox_id, a.provider, a.status
  FROM ludy_mail.mailbox_account a
  JOIN ludy_kernel.tenant t ON t.org_id = a.org_id
  WHERE (
    a.status = 'disconnecting'
    AND t.status IN ('active', 'offboarding')
  ) OR (
    a.status = 'active'
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'mail')
    AND (
      a.scope = 'shared'
      OR EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u ON u.id = tm.user_id
        WHERE tm.org_id = a.org_id
          AND tm.user_id = a.owner_user_id
          AND tm.role IN ('owner', 'admin', 'member')
          AND u.disabled_at IS NULL
      )
    )
  )
  ORDER BY
    (a.status = 'disconnecting') DESC,
    EXISTS (
      SELECT 1
      FROM ludy_mail.thread th
      WHERE th.org_id = a.org_id
        AND th.mailbox_id = a.id
        AND (
          th.pending_move_folder_id IS NOT NULL
          OR th.pending_read IS NOT NULL
          OR th.pending_flag IS NOT NULL
        )
        AND (
          th.writeback_next_attempt_at IS NULL
          OR th.writeback_next_attempt_at <= pg_catalog.now()
        )
        AND (
          th.writeback_lease_until IS NULL
          OR th.writeback_lease_until <= pg_catalog.now()
        )
    ) DESC,
    a.last_synced_at ASC NULLS FIRST,
    a.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

REVOKE ALL ON FUNCTION ludy_mail.mailboxes_due_for_sync(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.mailboxes_due_for_sync(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_mail.mailboxes_due_for_sync(integer) TO ludy_worker;
