-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071, docs/plan/ludy-mail.md):
-- 1. Carry-forward security hardening from Slice 1 (#13414) and Slice 2a (#13416):
--    - Tighten org viewer downgrade guards in can_manage_shared_mailbox, mailbox_credential_put,
--      mailbox_credential_drop (shared branch), and write RLS policies on ludy_mail tables.
--    - Enforce thread-level author_only draft metadata isolation via private_draft_author_user_id
--      on ludy_mail.thread and inherited EXISTS checks on thread_folder and thread_link.
-- 2. Sync and outbound send support:
--    - Add is_read, send_attempt, and provider_uid columns on ludy_mail.message.
--    - Add search_tsv trigger on ludy_mail.message for bounded full-text search.
--    - Add ludy_worker-only sweep helper ludy_mail.mailboxes_due_for_sync(integer).
--    - Register pg-boss queues mail-sync, mail-send, and mail-revoke.

SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Schema additions on ludy_mail.thread and ludy_mail.message
-- ============================================================================

-- Widen sync_cursor length cap from 4096 to 65536 for structured Gmail/Outlook/IMAP sync cursors (#13487).
DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'ludy_mail.mailbox_account'::regclass
      AND c.contype = 'c'
      AND c.conname <> 'mailbox_account_sync_cursor_ck'
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%sync_cursor%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_mail.mailbox_account DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'mailbox_account_sync_cursor_ck'
      AND conrelid = 'ludy_mail.mailbox_account'::regclass
  ) THEN
    ALTER TABLE ludy_mail.mailbox_account
      ADD CONSTRAINT mailbox_account_sync_cursor_ck
      CHECK (sync_cursor IS NULL OR pg_catalog.length(sync_cursor) <= 65536);
  END IF;
END $$;

ALTER TABLE ludy_mail.thread
  ADD COLUMN IF NOT EXISTS private_draft_author_user_id uuid;

CREATE INDEX IF NOT EXISTS thread_private_draft_author_idx
  ON ludy_mail.thread (org_id, mailbox_id, private_draft_author_user_id)
  WHERE private_draft_author_user_id IS NOT NULL;

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS is_read boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS send_attempt integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'message_send_attempt_ck'
      AND conrelid = 'ludy_mail.message'::regclass
  ) THEN
    ALTER TABLE ludy_mail.message
      ADD CONSTRAINT message_send_attempt_ck CHECK (send_attempt >= 0);
  END IF;
END $$;

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS provider_uid bigint;

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS pii_erased_at timestamptz;

CREATE INDEX IF NOT EXISTS message_folder_uid_idx
  ON ludy_mail.message (org_id, mailbox_id, folder_id, provider_uid)
  WHERE provider_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_rfc_id_idx
  ON ludy_mail.message (org_id, mailbox_id, rfc_message_id)
  WHERE rfc_message_id IS NOT NULL;

-- ============================================================================
-- 2. Search vector trigger on ludy_mail.message
-- ============================================================================

CREATE OR REPLACE FUNCTION ludy_mail.message_refresh_search_tsv()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.search_tsv :=
    pg_catalog.setweight(pg_catalog.to_tsvector('pg_catalog.simple', COALESCE(NEW.subject, '')), 'A')
    || pg_catalog.setweight(
      pg_catalog.to_tsvector(
        'pg_catalog.simple',
        COALESCE(NEW.from_address, '') || ' ' || COALESCE(NEW.from_name, '')
      ),
      'B'
    )
    || pg_catalog.setweight(
      pg_catalog.to_tsvector('pg_catalog.simple', pg_catalog.left(COALESCE(NEW.body_text, ''), 65536)),
      'C'
    );
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.message_refresh_search_tsv() FROM PUBLIC;

DROP TRIGGER IF EXISTS a_message_refresh_search_tsv ON ludy_mail.message;
CREATE TRIGGER a_message_refresh_search_tsv
  BEFORE INSERT OR UPDATE OF subject, from_address, from_name, body_text
  ON ludy_mail.message
  FOR EACH ROW EXECUTE FUNCTION ludy_mail.message_refresh_search_tsv();

UPDATE ludy_mail.message
SET search_tsv =
  pg_catalog.setweight(pg_catalog.to_tsvector('pg_catalog.simple', COALESCE(subject, '')), 'A')
  || pg_catalog.setweight(
    pg_catalog.to_tsvector(
      'pg_catalog.simple',
      COALESCE(from_address, '') || ' ' || COALESCE(from_name, '')
    ),
    'B'
  )
  || pg_catalog.setweight(
    pg_catalog.to_tsvector('pg_catalog.simple', pg_catalog.left(COALESCE(body_text, ''), 65536)),
    'C'
  )
WHERE search_tsv IS NULL;

-- ============================================================================
-- 3. Tighten org viewer downgrade guards on existing ludy_mail definers
-- ============================================================================

-- Downgraded org viewers must never manage shared mailboxes even if a stale mailbox_member(role='manager') row exists.
-- migration-lint: cross-module #13487 can_manage_shared_mailbox checks active role in ludy_kernel.tenant_member and user_account
CREATE OR REPLACE FUNCTION ludy_mail.can_manage_shared_mailbox(
  p_org_id uuid,
  p_mailbox_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id IS NOT NULL
    AND p_mailbox_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND (
      (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
      OR (
        ludy_kernel.ctx_actor_type() = 'user'
        AND ludy_kernel.ctx_user_id() IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_mail.mailbox_account a
          WHERE a.org_id = p_org_id
            AND a.id = p_mailbox_id
            AND a.scope <> 'shared'
        )
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member tm
          JOIN ludy_kernel.user_account u ON u.id = tm.user_id
          WHERE tm.org_id = p_org_id
            AND tm.user_id = ludy_kernel.ctx_user_id()
            AND u.disabled_at IS NULL
            AND (
              tm.role IN ('owner', 'admin')
              OR (
                tm.role = 'member'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_mail.mailbox_account a
                  JOIN ludy_mail.mailbox_member mm
                    ON mm.org_id = a.org_id
                   AND mm.mailbox_id = a.id
                  WHERE a.org_id = p_org_id
                    AND a.id = p_mailbox_id
                    AND a.scope = 'shared'
                    AND mm.user_id = ludy_kernel.ctx_user_id()
                    AND mm.role = 'manager'
                )
              )
            )
        )
      )
    );
$$;

-- Downgraded org viewers cannot put credentials on either private or shared mailboxes.
-- migration-lint: cross-module #13487 mailbox_credential_put verifies active tenant, mail app, and non-viewer role in ludy_kernel
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_put(
  p_mailbox_id uuid,
  p_key_id text,
  p_envelope bytea,
  p_token_expires_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_mailbox ludy_mail.mailbox_account%ROWTYPE;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_mailbox
  FROM ludy_mail.mailbox_account a
  WHERE a.org_id = v_org AND a.id = p_mailbox_id
  FOR UPDATE;
  IF NOT FOUND OR v_mailbox.status = 'disconnected' THEN
    RAISE EXCEPTION 'MAILBOX_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_actor = 'system' THEN
    IF ludy_kernel.ctx_agent_id() IS NOT NULL THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF v_actor = 'user' AND v_user IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant t
      WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'mail')
    ) THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_mailbox.scope = 'private' THEN
      IF v_mailbox.owner_user_id IS DISTINCT FROM v_user OR NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u ON u.id = tm.user_id
        WHERE tm.org_id = v_org AND tm.user_id = v_user
          AND tm.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
      ) THEN
        RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u ON u.id = tm.user_id
        WHERE tm.org_id = v_org AND tm.user_id = v_user
          AND u.disabled_at IS NULL
          AND (
            tm.role IN ('owner', 'admin')
            OR (
              tm.role = 'member'
              AND EXISTS (
                SELECT 1
                FROM ludy_mail.mailbox_member mm
                WHERE mm.org_id = v_org AND mm.mailbox_id = p_mailbox_id
                  AND mm.user_id = v_user AND mm.role = 'manager'
              )
            )
          )
      ) THEN
        RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  INSERT INTO ludy_mail.mailbox_credential AS c (org_id, mailbox_id, key_id, envelope, token_expires_at)
  VALUES (v_org, p_mailbox_id, p_key_id, p_envelope, p_token_expires_at)
  ON CONFLICT (org_id, mailbox_id) DO UPDATE
    SET key_id = EXCLUDED.key_id,
        envelope = EXCLUDED.envelope,
        token_expires_at = EXCLUDED.token_expires_at,
        updated_at = pg_catalog.now();
END $$;

-- Downgraded org viewers may still disconnect and wipe their OWN private mailbox credential,
-- but must never drop credentials on shared mailboxes even with a stale mailbox_member(role='manager') row.
-- migration-lint: cross-module #13487 mailbox_credential_drop verifies tenant status and non-viewer shared role in ludy_kernel
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_drop(p_mailbox_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_mailbox ludy_mail.mailbox_account%ROWTYPE;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_mailbox
  FROM ludy_mail.mailbox_account a
  WHERE a.org_id = v_org AND a.id = p_mailbox_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_actor = 'system' THEN
    IF ludy_kernel.ctx_agent_id() IS NOT NULL THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF v_actor = 'user' AND v_user IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant t
      WHERE t.org_id = v_org AND t.status IN ('active', 'offboarding')
    ) THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_mailbox.scope = 'private' THEN
      IF v_mailbox.owner_user_id IS DISTINCT FROM v_user OR NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u ON u.id = tm.user_id
        WHERE tm.org_id = v_org AND tm.user_id = v_user
          AND tm.role IN ('owner', 'admin', 'member', 'viewer') AND u.disabled_at IS NULL
      ) THEN
        RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u ON u.id = tm.user_id
        WHERE tm.org_id = v_org AND tm.user_id = v_user
          AND u.disabled_at IS NULL
          AND (
            tm.role IN ('owner', 'admin')
            OR (
              tm.role = 'member'
              AND EXISTS (
                SELECT 1
                FROM ludy_mail.mailbox_member mm
                WHERE mm.org_id = v_org AND mm.mailbox_id = p_mailbox_id
                  AND mm.user_id = v_user AND mm.role = 'manager'
              )
            )
          )
      ) THEN
        RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSE
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  DELETE FROM ludy_mail.mailbox_credential c
  WHERE c.org_id = v_org AND c.mailbox_id = p_mailbox_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_mail.can_manage_shared_mailbox(uuid, uuid),
  ludy_mail.mailbox_credential_put(uuid, text, bytea, timestamptz),
  ludy_mail.mailbox_credential_drop(uuid)
FROM PUBLIC;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_mail.can_manage_shared_mailbox(uuid, uuid), ludy_mail.mailbox_credential_put(uuid, text, bytea, timestamptz), ludy_mail.mailbox_credential_drop(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.can_manage_shared_mailbox(uuid, uuid),
  ludy_mail.mailbox_credential_put(uuid, text, bytea, timestamptz),
  ludy_mail.mailbox_credential_drop(uuid)
TO ludy_tenant;

-- ============================================================================
-- 4. Tighten RLS policies: author_only thread isolation + org viewer write refusal
-- ============================================================================

-- mailbox_account: prevent downgraded org viewers from inserting new private mailboxes directly
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.mailbox_account;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.mailbox_account AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      scope = 'private'
      AND ludy_kernel.ctx_actor_type() = 'user'
      AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = mailbox_account.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND owner_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
    OR (scope = 'shared' AND ludy_mail.can_manage_shared_mailbox(org_id, id))
  );

-- folder: refuse writes by downgraded org viewers
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.folder AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(folder.org_id, folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = folder.org_id AND a.id = folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = folder.org_id AND mm.mailbox_id = folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.folder AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(folder.org_id, folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = folder.org_id AND a.id = folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = folder.org_id AND mm.mailbox_id = folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(folder.org_id, folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = folder.org_id AND a.id = folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = folder.org_id AND mm.mailbox_id = folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.folder AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(folder.org_id, folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = folder.org_id AND a.id = folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = folder.org_id AND mm.mailbox_id = folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
    )
  );

-- thread: hide author_only draft-only threads from non-authors and refuse org viewer writes
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_mail.can_read_mailbox(org_id, mailbox_id)
    AND (
      (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
      OR private_draft_author_user_id IS NULL
      OR private_draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread.org_id, thread.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread.org_id AND a.id = thread.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread.org_id AND mm.mailbox_id = thread.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        private_draft_author_user_id IS NULL
        OR private_draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread.org_id, thread.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread.org_id AND a.id = thread.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread.org_id AND mm.mailbox_id = thread.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        private_draft_author_user_id IS NULL
        OR private_draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread.org_id, thread.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread.org_id AND a.id = thread.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread.org_id AND mm.mailbox_id = thread.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        private_draft_author_user_id IS NULL
        OR private_draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread.org_id, thread.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread.org_id AND a.id = thread.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread.org_id AND mm.mailbox_id = thread.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        private_draft_author_user_id IS NULL
        OR private_draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

-- thread_folder: inherit ludy_mail.thread privacy + org viewer write refusal
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread_folder;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread_folder AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
    AND EXISTS (
      SELECT 1 FROM ludy_mail.thread t
      WHERE t.org_id = thread_folder.org_id
        AND t.mailbox_id = thread_folder.mailbox_id
        AND t.id = thread_folder.thread_id
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread_folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread_folder AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_folder.org_id AND a.id = thread_folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_folder.org_id AND mm.mailbox_id = thread_folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_folder.org_id
          AND t.mailbox_id = thread_folder.mailbox_id
          AND t.id = thread_folder.thread_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread_folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread_folder AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_folder.org_id AND a.id = thread_folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_folder.org_id AND mm.mailbox_id = thread_folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_folder.org_id
          AND t.mailbox_id = thread_folder.mailbox_id
          AND t.id = thread_folder.thread_id
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_folder.org_id AND a.id = thread_folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_folder.org_id AND mm.mailbox_id = thread_folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_folder.org_id
          AND t.mailbox_id = thread_folder.mailbox_id
          AND t.id = thread_folder.thread_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread_folder;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread_folder AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_folder.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_folder.org_id AND a.id = thread_folder.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_folder.org_id AND mm.mailbox_id = thread_folder.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_folder.org_id
          AND t.mailbox_id = thread_folder.mailbox_id
          AND t.id = thread_folder.thread_id
      )
    )
  );

-- message: refuse writes by downgraded org viewers
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.message;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.message AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message.org_id, message.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message.org_id AND a.id = message.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message.org_id AND mm.mailbox_id = message.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        status <> 'draft'
        OR draft_visibility = 'shared'
        OR draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.message;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.message AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message.org_id, message.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message.org_id AND a.id = message.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message.org_id AND mm.mailbox_id = message.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        status <> 'draft'
        OR draft_visibility = 'shared'
        OR draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message.org_id, message.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message.org_id AND a.id = message.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message.org_id AND mm.mailbox_id = message.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        status <> 'draft'
        OR draft_visibility = 'shared'
        OR draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.message;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.message AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message.org_id, message.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message.org_id AND a.id = message.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message.org_id AND mm.mailbox_id = message.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND (
        status <> 'draft'
        OR draft_visibility = 'shared'
        OR draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

-- message_attachment: refuse writes by downgraded org viewers
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.message_attachment;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.message_attachment AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message_attachment.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message_attachment.org_id AND a.id = message_attachment.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message_attachment.org_id AND mm.mailbox_id = message_attachment.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = message_attachment.org_id
          AND m.mailbox_id = message_attachment.mailbox_id
          AND m.id = message_attachment.message_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.message_attachment;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.message_attachment AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message_attachment.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message_attachment.org_id AND a.id = message_attachment.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message_attachment.org_id AND mm.mailbox_id = message_attachment.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = message_attachment.org_id
          AND m.mailbox_id = message_attachment.mailbox_id
          AND m.id = message_attachment.message_id
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message_attachment.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message_attachment.org_id AND a.id = message_attachment.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message_attachment.org_id AND mm.mailbox_id = message_attachment.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = message_attachment.org_id
          AND m.mailbox_id = message_attachment.mailbox_id
          AND m.id = message_attachment.message_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.message_attachment;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.message_attachment AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = message_attachment.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = message_attachment.org_id AND a.id = message_attachment.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = message_attachment.org_id AND mm.mailbox_id = message_attachment.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.message m
        WHERE m.org_id = message_attachment.org_id
          AND m.mailbox_id = message_attachment.mailbox_id
          AND m.id = message_attachment.message_id
      )
    )
  );

-- thread_link: inherit ludy_mail.thread privacy + org viewer write refusal
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread_link;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread_link AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
    AND EXISTS (
      SELECT 1 FROM ludy_mail.thread t
      WHERE t.org_id = thread_link.org_id
        AND t.mailbox_id = thread_link.mailbox_id
        AND t.id = thread_link.thread_id
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread_link;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread_link AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_link.org_id, thread_link.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_link.org_id AND a.id = thread_link.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_link.org_id AND mm.mailbox_id = thread_link.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_link.org_id
          AND t.mailbox_id = thread_link.mailbox_id
          AND t.id = thread_link.thread_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread_link;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread_link AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_link.org_id, thread_link.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_link.org_id AND a.id = thread_link.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_link.org_id AND mm.mailbox_id = thread_link.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_link.org_id
          AND t.mailbox_id = thread_link.mailbox_id
          AND t.id = thread_link.thread_id
      )
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_link.org_id, thread_link.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_link.org_id AND a.id = thread_link.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_link.org_id AND mm.mailbox_id = thread_link.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_link.org_id
          AND t.mailbox_id = thread_link.mailbox_id
          AND t.id = thread_link.thread_id
      )
    )
  );

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread_link;
-- migration-lint: cross-module #13487 RLS policy verifies active non-viewer membership in ludy_kernel.tenant_member
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread_link AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = thread_link.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN ('owner', 'admin', 'member'))
      AND ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
      AND (
        ludy_mail.can_manage_shared_mailbox(thread_link.org_id, thread_link.mailbox_id)
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_account a
          WHERE a.org_id = thread_link.org_id AND a.id = thread_link.mailbox_id
            AND a.scope = 'private' AND a.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        )
        OR EXISTS (
          SELECT 1 FROM ludy_mail.mailbox_member mm
          WHERE mm.org_id = thread_link.org_id AND mm.mailbox_id = thread_link.mailbox_id
            AND mm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND mm.role IN ('manager', 'sender')
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_mail.thread t
        WHERE t.org_id = thread_link.org_id
          AND t.mailbox_id = thread_link.mailbox_id
          AND t.id = thread_link.thread_id
      )
    )
  );

-- ============================================================================
-- 5. Worker-only sweep helper for mail-sync (ludy_worker ONLY, never ludy_app)
-- ============================================================================

-- migration-lint: cross-module #13487 mailboxes_due_for_sync reads active and disconnecting mailboxes across ludy_kernel.tenant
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
  ORDER BY (a.status = 'disconnecting') DESC, a.last_synced_at ASC NULLS FIRST, a.id ASC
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

-- ============================================================================
-- 6. pg-boss queues for Ludy Mail Slice 2b
-- ============================================================================

-- migration-lint: cross-module #13487 register pg-boss queue mail-sync for Ludy Mail incremental sync and OAuth disconnect revocation
SELECT ludy_jobs.create_queue('mail-sync', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #13487 register pg-boss queue mail-send for Ludy Mail outbound send pipeline
SELECT ludy_jobs.create_queue('mail-send', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #13487 register pg-boss queue mail-revoke for Ludy Mail departed-member credential revocation
SELECT ludy_jobs.create_queue('mail-revoke', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 7. Register 'mail' in ludy_kernel.health() optional module queue list
-- ============================================================================

-- migration-lint: cross-module #13487 adds 'mail' to optional module list in ludy_kernel.health
CREATE OR REPLACE FUNCTION ludy_kernel.health(p_dead_letter_window_seconds integer DEFAULT 3600)
 RETURNS TABLE(checked_at timestamp with time zone, outbox_pending integer, outbox_oldest_age_seconds double precision, inbound_pending integer, inbound_oldest_age_seconds double precision, jobs_schema_present boolean, jobs_queued integer, job_oldest_queued_age_seconds double precision, dead_letter_count integer, worker_heartbeat_age_seconds double precision)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_window interval := pg_catalog.make_interval(secs => LEAST(GREATEST(COALESCE(p_dead_letter_window_seconds, 3600), 60), 604800));
  v_worked text[];
  v_expected text[] := pg_catalog.string_to_array(
    COALESCE(pg_catalog.current_setting('ludy.prober_modules', true), ''),
    ','
  );
BEGIN
  checked_at := pg_catalog.now();

  SELECT pg_catalog.count(*)::int INTO outbox_pending
  FROM (SELECT 1 FROM ludy_kernel.outbox_pending LIMIT 10000) s;
  SELECT GREATEST(EXTRACT(EPOCH FROM checked_at - p.enqueued_at)::double precision, 0) INTO outbox_oldest_age_seconds
  FROM ludy_kernel.outbox_pending p
  ORDER BY p.seq LIMIT 1;

  SELECT pg_catalog.count(*)::int INTO inbound_pending
  FROM (SELECT 1 FROM ludy_kernel.inbound_pending LIMIT 10000) s;
  SELECT EXTRACT(EPOCH FROM checked_at - i.received_at)::double precision INTO inbound_oldest_age_seconds
  FROM ludy_kernel.inbound_pending i ORDER BY i.seq LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.worker_heartbeat h WHERE h.beat_at > checked_at - interval '1 hour' AND h.modules IS NULL) THEN
    SELECT pg_catalog.array_agg(DISTINCT m) INTO v_worked
    FROM ludy_kernel.worker_heartbeat h, pg_catalog.unnest(h.modules) m
    WHERE h.beat_at > checked_at - interval '7 days';
  END IF;

  jobs_schema_present := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
  IF jobs_schema_present THEN
    SELECT pg_catalog.count(*)::int, EXTRACT(EPOCH FROM checked_at - pg_catalog.min(q.start_after))::double precision
    INTO jobs_queued, job_oldest_queued_age_seconds
    FROM (
      SELECT j.start_after FROM ludy_jobs.job j
      WHERE j.state IN ('created', 'retry') AND j.start_after <= checked_at
        AND (v_worked IS NULL OR pg_catalog.split_part(j.name, '-', 1) <> ALL (ARRAY['finance', 'social', 'ads', 'crm', 'notes', 'meetings', 'sign', 'hr', 'projects', 'email', 'messenger', 'mail'])
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_worked)
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_expected))
      ORDER BY j.start_after LIMIT 10000
    ) q;
    SELECT pg_catalog.count(*)::int INTO dead_letter_count
    FROM (
      SELECT 1 FROM ludy_jobs.job j
      WHERE j.state = 'failed' AND COALESCE(j.completed_on, j.created_on) > checked_at - v_window
      LIMIT 10000
    ) d;
  END IF;

  SELECT EXTRACT(EPOCH FROM checked_at - pg_catalog.max(h.beat_at))::double precision INTO worker_heartbeat_age_seconds
  FROM ludy_kernel.worker_heartbeat h;

  RETURN NEXT;
END $$;
-- migration-lint: cross-module #13487 keeps prober-only execute privileges on ludy_kernel.health
REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13487 revokes ludy_kernel.health from non-prober roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13487 grants execute on ludy_kernel.health to ludy_prober
GRANT EXECUTE ON FUNCTION ludy_kernel.health(integer) TO ludy_prober;
