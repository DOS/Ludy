-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071, docs/plan/ludy-mail.md):
-- Creates ludy_mail schema, 8 tenant tables (mailbox_account, mailbox_member, folder, thread,
-- thread_folder, message, message_attachment, thread_link), definer-only sealed credential vault
-- (mailbox_credential), cycle-free RLS helpers (can_read_mailbox, can_manage_shared_mailbox),
-- sealed credential definers (mailbox_credential_put, mailbox_credential_drop,
-- mailbox_credential_open_for_sync, mailbox_credential_open_for_revoke), shared-only export
-- helpers (mail_shared_export_rows, mail_private_counts), and restated ludy_kernel.org_purge.

SET LOCAL lock_timeout = '2s';

CREATE SCHEMA IF NOT EXISTS ludy_mail;
GRANT USAGE ON SCHEMA ludy_mail TO ludy_tenant, ludy_worker;

-- ============================================================================
-- 1. ludy_mail.mailbox_account
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.mailbox_account (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.mailbox_account
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  scope text NOT NULL CHECK (scope IN ('private', 'shared')),
  -- Nullable for scope='shared'; not an ON DELETE CASCADE FK to tenant_member so member removal
  -- leaves the row in 'disconnecting' state until OAuth token revocation finishes.
  owner_user_id uuid,
  provider text NOT NULL CHECK (provider IN ('gmail', 'outlook', 'imap_smtp', 'hosted_jmap', 'sandbox')),
  email_address text NOT NULL CHECK (pg_catalog.length(email_address) BETWEEN 3 AND 254),
  display_name text NOT NULL CHECK (pg_catalog.length(display_name) BETWEEN 1 AND 200),
  signature_markdown text NOT NULL DEFAULT '' CHECK (pg_catalog.length(signature_markdown) <= 4000),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'needs_reauth', 'disconnecting', 'disconnected', 'suspended')),
  sync_cursor text CHECK (sync_cursor IS NULL OR pg_catalog.length(sync_cursor) <= 4096),
  last_synced_at timestamptz,
  auto_ai_triage_enabled boolean NOT NULL DEFAULT true,
  imap_host text CHECK (imap_host IS NULL OR pg_catalog.length(imap_host) BETWEEN 1 AND 255),
  imap_port integer,
  smtp_host text CHECK (smtp_host IS NULL OR pg_catalog.length(smtp_host) BETWEEN 1 AND 255),
  smtp_port integer,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT mailbox_account_scope_owner_ck CHECK (
    (scope = 'private' AND owner_user_id IS NOT NULL)
    OR (scope = 'shared' AND owner_user_id IS NULL)
  ),
  CONSTRAINT mailbox_account_imap_pair_ck CHECK (
    (imap_host IS NULL AND imap_port IS NULL)
    OR (imap_host IS NOT NULL AND imap_port = 993)
  ),
  CONSTRAINT mailbox_account_smtp_pair_ck CHECK (
    (smtp_host IS NULL AND smtp_port IS NULL)
    OR (smtp_host IS NOT NULL AND (smtp_port = 465 OR smtp_port = 587))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS mailbox_account_private_active_uq
  ON ludy_mail.mailbox_account (org_id, owner_user_id, provider, pg_catalog.lower(email_address))
  WHERE scope = 'private' AND status <> 'disconnected';

CREATE UNIQUE INDEX IF NOT EXISTS mailbox_account_shared_active_uq
  ON ludy_mail.mailbox_account (org_id, provider, pg_catalog.lower(email_address))
  WHERE scope = 'shared' AND status <> 'disconnected';

CREATE INDEX IF NOT EXISTS mailbox_account_org_status_idx
  ON ludy_mail.mailbox_account (org_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS mailbox_account_owner_idx
  ON ludy_mail.mailbox_account (org_id, owner_user_id, status)
  WHERE owner_user_id IS NOT NULL;

-- Prevent changing a mailbox's scope or owner_user_id after creation (guards against scope-hijack UPDATEs).
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_account_immutable_scope()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.scope IS DISTINCT FROM OLD.scope OR NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id THEN
    RAISE EXCEPTION 'MAILBOX_SCOPE_IMMUTABLE' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.mailbox_account_immutable_scope() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.mailbox_account_immutable_scope() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_mailbox_account_immutable_scope ON ludy_mail.mailbox_account;
DROP TRIGGER IF EXISTS z_mailbox_account_immutable_scope ON ludy_mail.mailbox_account;
CREATE TRIGGER z_mailbox_account_immutable_scope
  AFTER UPDATE ON ludy_mail.mailbox_account
  FOR EACH ROW EXECUTE FUNCTION ludy_mail.mailbox_account_immutable_scope();

-- ============================================================================
-- 2. ludy_mail.mailbox_member
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.mailbox_member (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.mailbox_member
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('manager', 'sender', 'viewer')),
  added_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT mailbox_member_unique UNIQUE (org_id, mailbox_id, user_id),
  CONSTRAINT mailbox_member_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  -- migration-lint: cross-module #13414 shared mailbox member must be an org member in ludy_kernel.tenant_member
  CONSTRAINT mailbox_member_user_fk
    FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS mailbox_member_user_idx
  ON ludy_mail.mailbox_member (org_id, user_id, mailbox_id);

CREATE INDEX IF NOT EXISTS mailbox_member_mailbox_role_idx
  ON ludy_mail.mailbox_member (org_id, mailbox_id, role);

-- Enforce that mailbox_member rows may only attach to scope='shared' mailboxes.
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_member_shared_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_mail.mailbox_account a
    WHERE a.org_id = NEW.org_id
      AND a.id = NEW.mailbox_id
      AND a.scope = 'shared'
  ) THEN
    RAISE EXCEPTION 'MAILBOX_NOT_SHARED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.mailbox_member_shared_only() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.mailbox_member_shared_only() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_mailbox_member_shared_only ON ludy_mail.mailbox_member;
DROP TRIGGER IF EXISTS z_mailbox_member_shared_only ON ludy_mail.mailbox_member;
CREATE TRIGGER z_mailbox_member_shared_only
  AFTER INSERT OR UPDATE ON ludy_mail.mailbox_member
  FOR EACH ROW EXECUTE FUNCTION ludy_mail.mailbox_member_shared_only();

-- ============================================================================
-- 3. ludy_mail.mailbox_credential (definer-only sealed vault; MACHINERY)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.mailbox_credential (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.mailbox_credential
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 65536),
  token_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT mailbox_credential_mailbox_uq UNIQUE (org_id, mailbox_id),
  CONSTRAINT mailbox_credential_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_mail.mailbox_credential ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_mail.mailbox_credential FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_auth_reader;
-- migration-lint: cross-module #13414 install agent_write_guard on definer-only mailbox_credential
SELECT ludy_kernel.agent_write_guard_install('ludy_mail.mailbox_credential');

-- ============================================================================
-- 4. ludy_mail.folder
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.folder (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.folder
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'custom')),
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 200),
  provider_folder_id text NOT NULL CHECK (pg_catalog.length(provider_folder_id) BETWEEN 1 AND 256),
  imap_uidvalidity bigint,
  imap_uidnext bigint,
  imap_highestmodseq bigint,
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT folder_mailbox_id_uq UNIQUE (org_id, mailbox_id, id),
  CONSTRAINT folder_provider_uq UNIQUE (org_id, mailbox_id, provider_folder_id),
  CONSTRAINT folder_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS folder_mailbox_sort_idx
  ON ludy_mail.folder (org_id, mailbox_id, sort_order ASC, id ASC);

-- ============================================================================
-- 5. ludy_mail.thread
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.thread (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.thread
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  provider_thread_id text NOT NULL CHECK (pg_catalog.length(provider_thread_id) BETWEEN 1 AND 256),
  subject text NOT NULL DEFAULT '' CHECK (pg_catalog.length(subject) <= 1000),
  snippet text NOT NULL DEFAULT '' CHECK (pg_catalog.length(snippet) <= 600),
  participants jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(participants) = 'array' AND pg_catalog.jsonb_array_length(participants) <= 100),
  last_message_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  is_flagged boolean NOT NULL DEFAULT false,
  is_important boolean NOT NULL DEFAULT false,
  has_attachments boolean NOT NULL DEFAULT false,
  has_invoice_candidate boolean NOT NULL DEFAULT false,
  labels text[] NOT NULL DEFAULT '{}' CHECK (pg_catalog.cardinality(labels) <= 50),
  ai_summary text CHECK (ai_summary IS NULL OR pg_catalog.length(ai_summary) <= 2000),
  ai_action_items jsonb CHECK (ai_action_items IS NULL OR pg_catalog.jsonb_typeof(ai_action_items) = 'array'),
  ai_category text CHECK (ai_category IS NULL OR pg_catalog.length(ai_category) <= 64),
  ai_tainted boolean NOT NULL DEFAULT false,
  ai_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT thread_mailbox_id_uq UNIQUE (org_id, mailbox_id, id),
  CONSTRAINT thread_provider_uq UNIQUE (org_id, mailbox_id, provider_thread_id),
  CONSTRAINT thread_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS thread_mailbox_recent_idx
  ON ludy_mail.thread (org_id, mailbox_id, last_message_at DESC, id DESC);

-- ============================================================================
-- 6. ludy_mail.thread_folder
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.thread_folder (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.thread_folder
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  last_message_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT thread_folder_uq UNIQUE (org_id, mailbox_id, folder_id, thread_id),
  CONSTRAINT thread_folder_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  CONSTRAINT thread_folder_folder_fk
    FOREIGN KEY (org_id, mailbox_id, folder_id) REFERENCES ludy_mail.folder (org_id, mailbox_id, id) ON DELETE CASCADE,
  CONSTRAINT thread_folder_thread_fk
    FOREIGN KEY (org_id, mailbox_id, thread_id) REFERENCES ludy_mail.thread (org_id, mailbox_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS thread_folder_list_idx
  ON ludy_mail.thread_folder (org_id, mailbox_id, folder_id, last_message_at DESC, thread_id DESC);

CREATE INDEX IF NOT EXISTS thread_folder_thread_idx
  ON ludy_mail.thread_folder (org_id, mailbox_id, thread_id);

-- ============================================================================
-- 7. ludy_mail.message
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.message (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.message
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  folder_id uuid NOT NULL,
  provider_message_id text CHECK (provider_message_id IS NULL OR pg_catalog.length(provider_message_id) BETWEEN 1 AND 256),
  rfc_message_id text CHECK (rfc_message_id IS NULL OR pg_catalog.length(rfc_message_id) <= 512),
  in_reply_to text CHECK (in_reply_to IS NULL OR pg_catalog.length(in_reply_to) <= 512),
  references_ids text[] NOT NULL DEFAULT '{}' CHECK (pg_catalog.cardinality(references_ids) <= 100),
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  status text NOT NULL CHECK (status IN ('received', 'draft', 'queued', 'sending', 'sent', 'ambiguous', 'failed')),
  draft_author_user_id uuid,
  draft_visibility text NOT NULL DEFAULT 'author_only' CHECK (draft_visibility IN ('author_only', 'shared')),
  draft_version integer NOT NULL DEFAULT 1 CHECK (draft_version >= 1),
  draft_content_hash text CHECK (draft_content_hash IS NULL OR draft_content_hash ~ '^[0-9a-f]{64}$'),
  from_address text NOT NULL CHECK (pg_catalog.length(from_address) BETWEEN 1 AND 254),
  from_name text CHECK (from_name IS NULL OR pg_catalog.length(from_name) <= 200),
  to_addresses jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(to_addresses) = 'array' AND pg_catalog.jsonb_array_length(to_addresses) <= 200),
  cc_addresses jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(cc_addresses) = 'array' AND pg_catalog.jsonb_array_length(cc_addresses) <= 200),
  bcc_addresses jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(bcc_addresses) = 'array' AND pg_catalog.jsonb_array_length(bcc_addresses) <= 200),
  subject text NOT NULL DEFAULT '' CHECK (pg_catalog.length(subject) <= 1000),
  body_text text NOT NULL DEFAULT '' CHECK (pg_catalog.length(body_text) <= 200000),
  sanitized_html_key text CHECK (
    sanitized_html_key IS NULL
    OR (
      pg_catalog.left(sanitized_html_key, 42) = 'mail/' || org_id::text || '/'
      AND pg_catalog.substr(sanitized_html_key, 43) ~ '^[0-9a-f]{64}$'
    )
  ),
  has_remote_images boolean NOT NULL DEFAULT false,
  sent_at timestamptz,
  tainted boolean NOT NULL DEFAULT true,
  external_call_key text CHECK (external_call_key IS NULL OR pg_catalog.length(external_call_key) BETWEEN 1 AND 256),
  error_code text CHECK (error_code IS NULL OR pg_catalog.length(error_code) <= 128),
  search_tsv tsvector,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT message_mailbox_id_uq UNIQUE (org_id, mailbox_id, id),
  CONSTRAINT message_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_thread_fk
    FOREIGN KEY (org_id, mailbox_id, thread_id) REFERENCES ludy_mail.thread (org_id, mailbox_id, id) ON DELETE CASCADE,
  CONSTRAINT message_folder_fk
    FOREIGN KEY (org_id, mailbox_id, folder_id) REFERENCES ludy_mail.folder (org_id, mailbox_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS message_provider_uq
  ON ludy_mail.message (org_id, mailbox_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS message_external_call_uq
  ON ludy_mail.message (org_id, mailbox_id, external_call_key)
  WHERE external_call_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS message_thread_sent_idx
  ON ludy_mail.message (org_id, mailbox_id, thread_id, sent_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS message_folder_idx
  ON ludy_mail.message (org_id, mailbox_id, folder_id);

CREATE INDEX IF NOT EXISTS message_search_tsv_idx
  ON ludy_mail.message USING gin (search_tsv);

-- ============================================================================
-- 8. ludy_mail.message_attachment
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.message_attachment (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.message_attachment
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  message_id uuid NOT NULL,
  filename text NOT NULL CHECK (pg_catalog.length(filename) BETWEEN 1 AND 512),
  content_type text NOT NULL CHECK (pg_catalog.length(content_type) BETWEEN 1 AND 255),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text NOT NULL CHECK (storage_key = 'mail/' || org_id::text || '/' || sha256),
  is_inline boolean NOT NULL DEFAULT false,
  content_id text CHECK (content_id IS NULL OR pg_catalog.length(content_id) <= 255),
  invoice_candidate boolean NOT NULL DEFAULT false,
  finance_file_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT message_attachment_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  CONSTRAINT message_attachment_message_fk
    FOREIGN KEY (org_id, mailbox_id, message_id) REFERENCES ludy_mail.message (org_id, mailbox_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS message_attachment_message_idx
  ON ludy_mail.message_attachment (org_id, mailbox_id, message_id);

-- ============================================================================
-- 9. ludy_mail.thread_link
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_mail.thread_link (
  -- migration-lint: cross-module #13414 tenant root foreign key on ludy_mail.thread_link
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  mailbox_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('messenger_message', 'task', 'crm_party', 'crm_deal', 'finance_document')),
  target_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT thread_link_unique UNIQUE (org_id, thread_id, target_kind, target_id),
  CONSTRAINT thread_link_mailbox_fk
    FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  CONSTRAINT thread_link_thread_fk
    FOREIGN KEY (org_id, mailbox_id, thread_id) REFERENCES ludy_mail.thread (org_id, mailbox_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS thread_link_target_idx
  ON ludy_mail.thread_link (org_id, target_kind, target_id);

CREATE INDEX IF NOT EXISTS thread_link_thread_idx
  ON ludy_mail.thread_link (org_id, mailbox_id, thread_id);

-- ============================================================================
-- 10. Cycle-free RLS helper functions (ludy_tenant executable)
-- ============================================================================
-- Neither helper reads ctx_verified() or ctx_acting_user_id() (ADR-0071, Step 0 invariant).
-- migration-lint: cross-module #13414 can_read_mailbox verifies active membership in ludy_kernel.tenant_member and user_account
CREATE OR REPLACE FUNCTION ludy_mail.can_read_mailbox(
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
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member tm
          JOIN ludy_kernel.user_account u ON u.id = tm.user_id
          WHERE tm.org_id = p_org_id
            AND tm.user_id = ludy_kernel.ctx_user_id()
            AND u.disabled_at IS NULL
        )
        AND EXISTS (
          SELECT 1
          FROM ludy_mail.mailbox_account a
          WHERE a.org_id = p_org_id
            AND a.id = p_mailbox_id
            AND (
              (a.scope = 'private' AND a.owner_user_id = ludy_kernel.ctx_user_id())
              OR (
                a.scope = 'shared'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_mail.mailbox_member mm
                  WHERE mm.org_id = p_org_id
                    AND mm.mailbox_id = p_mailbox_id
                    AND mm.user_id = ludy_kernel.ctx_user_id()
                )
              )
            )
        )
      )
    );
$$;

-- Allows system context, active org owner/admin (never for a private mailbox), or an explicit
-- shared-mailbox manager to manage shared mailbox rows and memberships without RLS recursion.
-- migration-lint: cross-module #13414 can_manage_shared_mailbox checks active role in ludy_kernel.tenant_member and user_account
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
              OR EXISTS (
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
    );
$$;

REVOKE ALL ON FUNCTION
  ludy_mail.can_read_mailbox(uuid, uuid),
  ludy_mail.can_manage_shared_mailbox(uuid, uuid)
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
      'REVOKE ALL ON FUNCTION ludy_mail.can_read_mailbox(uuid, uuid), ludy_mail.can_manage_shared_mailbox(uuid, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.can_read_mailbox(uuid, uuid),
  ludy_mail.can_manage_shared_mailbox(uuid, uuid)
TO ludy_tenant;

-- ============================================================================
-- 11. Tenant RLS, restrictive policies, and grants on all 8 tenant tables
-- ============================================================================

-- mailbox_account
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.mailbox_account
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.mailbox_account');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.mailbox_account;
CREATE POLICY mcp_sealed_closed ON ludy_mail.mailbox_account AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.mailbox_account;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.mailbox_account AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.mailbox_account;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.mailbox_account;
CREATE POLICY mailbox_visibility_select ON ludy_mail.mailbox_account AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (scope = 'private' AND ludy_kernel.ctx_actor_type() = 'user' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
    OR (scope = 'shared' AND (ludy_mail.can_read_mailbox(org_id, id) OR ludy_mail.can_manage_shared_mailbox(org_id, id)))
  );
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.mailbox_account;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.mailbox_account AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (scope = 'private' AND ludy_kernel.ctx_actor_type() = 'user' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
    OR (scope = 'shared' AND ludy_mail.can_manage_shared_mailbox(org_id, id))
  );
DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.mailbox_account;
CREATE POLICY mailbox_visibility_update ON ludy_mail.mailbox_account AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (scope = 'private' AND ludy_kernel.ctx_actor_type() = 'user' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
    OR (scope = 'shared' AND ludy_mail.can_manage_shared_mailbox(org_id, id))
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (scope = 'private' AND ludy_kernel.ctx_actor_type() = 'user' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
    OR (scope = 'shared' AND ludy_mail.can_manage_shared_mailbox(org_id, id))
  );
DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.mailbox_account;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.mailbox_account AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (scope = 'private' AND ludy_kernel.ctx_actor_type() = 'user' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
    OR (scope = 'shared' AND ludy_mail.can_manage_shared_mailbox(org_id, id))
  );

-- mailbox_member
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.mailbox_member
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.mailbox_member');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.mailbox_member;
CREATE POLICY mcp_sealed_closed ON ludy_mail.mailbox_member AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.mailbox_member;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.mailbox_member AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.mailbox_member;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.mailbox_member;
CREATE POLICY mailbox_visibility_select ON ludy_mail.mailbox_member AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id) OR ludy_mail.can_manage_shared_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.mailbox_member;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.mailbox_member AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_mail.can_manage_shared_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.mailbox_member;
CREATE POLICY mailbox_visibility_update ON ludy_mail.mailbox_member AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_mail.can_manage_shared_mailbox(org_id, mailbox_id))
  WITH CHECK (ludy_mail.can_manage_shared_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.mailbox_member;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.mailbox_member AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_mail.can_manage_shared_mailbox(org_id, mailbox_id));

-- folder
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.folder
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.folder');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.folder;
CREATE POLICY mcp_sealed_closed ON ludy_mail.folder AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.folder;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.folder AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.folder;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.folder;
CREATE POLICY mailbox_visibility_select ON ludy_mail.folder AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.folder;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.folder AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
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
CREATE POLICY mailbox_visibility_update ON ludy_mail.folder AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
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
      ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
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
CREATE POLICY mailbox_visibility_delete ON ludy_mail.folder AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(folder.org_id, folder.mailbox_id)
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

-- thread
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.thread
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.thread');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.thread;
CREATE POLICY mcp_sealed_closed ON ludy_mail.thread AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.thread;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.thread AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.thread;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread;
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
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
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread.org_id, thread.mailbox_id)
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
    )
  );

-- thread_folder
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.thread_folder
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.thread_folder');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.thread_folder;
CREATE POLICY mcp_sealed_closed ON ludy_mail.thread_folder AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.thread_folder;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.thread_folder AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.thread_folder;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread_folder;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread_folder AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread_folder;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread_folder AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread_folder;
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread_folder AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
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
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread_folder;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread_folder AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_folder.org_id, thread_folder.mailbox_id)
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
    )
  );

-- message (with author_only draft isolation for shared mailboxes and viewer read-only enforcement)
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.message
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.message');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.message;
CREATE POLICY mcp_sealed_closed ON ludy_mail.message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.message;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.message;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.message;
CREATE POLICY mailbox_visibility_select ON ludy_mail.message AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_mail.can_read_mailbox(org_id, mailbox_id)
    AND (
      (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
      OR status <> 'draft'
      OR draft_visibility = 'shared'
      OR draft_author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.message;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.message AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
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
CREATE POLICY mailbox_visibility_update ON ludy_mail.message AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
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
      ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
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
CREATE POLICY mailbox_visibility_delete ON ludy_mail.message AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message.org_id, message.mailbox_id)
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

-- message_attachment (inherits parent message draft privacy via ludy_mail.message RLS)
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.message_attachment
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.message_attachment');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.message_attachment;
CREATE POLICY mcp_sealed_closed ON ludy_mail.message_attachment AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.message_attachment;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.message_attachment AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.message_attachment;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.message_attachment;
CREATE POLICY mailbox_visibility_select ON ludy_mail.message_attachment AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
    AND EXISTS (
      SELECT 1 FROM ludy_mail.message m
      WHERE m.org_id = message_attachment.org_id
        AND m.mailbox_id = message_attachment.mailbox_id
        AND m.id = message_attachment.message_id
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.message_attachment;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.message_attachment AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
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
CREATE POLICY mailbox_visibility_update ON ludy_mail.message_attachment AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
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
      ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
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
CREATE POLICY mailbox_visibility_delete ON ludy_mail.message_attachment AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(message_attachment.org_id, message_attachment.mailbox_id)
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

-- thread_link
-- migration-lint: cross-module #13414 apply tenant RLS to ludy_mail.thread_link
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.thread_link');
DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.thread_link;
CREATE POLICY mcp_sealed_closed ON ludy_mail.thread_link AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');
DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.thread_link;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.thread_link AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');
DROP POLICY IF EXISTS mailbox_visibility ON ludy_mail.thread_link;
DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.thread_link;
CREATE POLICY mailbox_visibility_select ON ludy_mail.thread_link AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id));
DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.thread_link;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.thread_link AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.thread_link;
CREATE POLICY mailbox_visibility_update ON ludy_mail.thread_link AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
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
    )
  )
  WITH CHECK (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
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
    )
  );
DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.thread_link;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.thread_link AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
    OR (
      ludy_mail.can_read_mailbox(thread_link.org_id, thread_link.mailbox_id)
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
    )
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  ludy_mail.mailbox_account,
  ludy_mail.mailbox_member,
  ludy_mail.folder,
  ludy_mail.thread,
  ludy_mail.thread_folder,
  ludy_mail.message,
  ludy_mail.message_attachment,
  ludy_mail.thread_link
TO ludy_tenant;

-- ============================================================================
-- 12. Sealed credential definers (put/drop for ludy_tenant; open_* for ludy_worker)
-- ============================================================================

-- Stores or replaces a CredentialBroker-sealed envelope in definer-only ludy_mail.mailbox_credential.
-- migration-lint: cross-module #13414 mailbox_credential_put verifies active tenant, mail app, and active role in ludy_kernel.tenant, tenant_member, and user_account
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
            OR EXISTS (
              SELECT 1
              FROM ludy_mail.mailbox_member mm
              WHERE mm.org_id = v_org AND mm.mailbox_id = p_mailbox_id
                AND mm.user_id = v_user AND mm.role = 'manager'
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

-- Wipes a mailbox's sealed credential (ADR-0053 keeping duty: allowed while mail is off or org is offboarding).
-- migration-lint: cross-module #13414 mailbox_credential_drop verifies tenant status and active role in ludy_kernel.tenant, tenant_member, and user_account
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
            OR EXISTS (
              SELECT 1
              FROM ludy_mail.mailbox_member mm
              WHERE mm.org_id = v_org AND mm.mailbox_id = p_mailbox_id
                AND mm.user_id = v_user AND mm.role = 'manager'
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
      'REVOKE ALL ON FUNCTION ludy_mail.mailbox_credential_put(uuid, text, bytea, timestamptz), ludy_mail.mailbox_credential_drop(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.mailbox_credential_put(uuid, text, bytea, timestamptz),
  ludy_mail.mailbox_credential_drop(uuid)
TO ludy_tenant;

-- Worker-only credential opener for active sync/send jobs. Requires active tenant, mail app ON,
-- active mailbox, and (for private mailboxes) an active non-disabled owner member.
-- migration-lint: cross-module #13414 mailbox_credential_open_for_sync verifies active tenant, mail app, and owner membership in ludy_kernel
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_open_for_sync(p_mailbox_id uuid)
RETURNS TABLE (
  mailbox_id uuid,
  provider text,
  scope text,
  email_address text,
  status text,
  imap_host text,
  imap_port integer,
  smtp_host text,
  smtp_port integer,
  key_id text,
  envelope bytea,
  token_expires_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_mailbox ludy_mail.mailbox_account%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'mail')
  ) THEN
    RETURN;
  END IF;
  SELECT * INTO v_mailbox
  FROM ludy_mail.mailbox_account a
  WHERE a.org_id = v_org AND a.id = p_mailbox_id AND a.status = 'active';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_mailbox.scope = 'private' AND NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member tm
    JOIN ludy_kernel.user_account u ON u.id = tm.user_id
    WHERE tm.org_id = v_org AND tm.user_id = v_mailbox.owner_user_id
      AND tm.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
  ) THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT v_mailbox.id, v_mailbox.provider, v_mailbox.scope, v_mailbox.email_address,
           v_mailbox.status, v_mailbox.imap_host, v_mailbox.imap_port, v_mailbox.smtp_host,
           v_mailbox.smtp_port, c.key_id, c.envelope, c.token_expires_at
    FROM ludy_mail.mailbox_credential c
    WHERE c.org_id = v_org AND c.mailbox_id = p_mailbox_id;
END $$;

-- Worker-only credential opener for disconnect/revocation jobs (ADR-0053 keeping duty: works while
-- mail is off or org is offboarding, strictly for mailboxes in status='disconnecting').
-- migration-lint: cross-module #13414 mailbox_credential_open_for_revoke verifies active or offboarding tenant in ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_open_for_revoke(p_mailbox_id uuid)
RETURNS TABLE (
  mailbox_id uuid,
  provider text,
  scope text,
  email_address text,
  status text,
  imap_host text,
  imap_port integer,
  smtp_host text,
  smtp_port integer,
  key_id text,
  envelope bytea,
  token_expires_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_mailbox ludy_mail.mailbox_account%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status IN ('active', 'offboarding')
  ) THEN
    RETURN;
  END IF;
  SELECT * INTO v_mailbox
  FROM ludy_mail.mailbox_account a
  WHERE a.org_id = v_org AND a.id = p_mailbox_id AND a.status = 'disconnecting';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT v_mailbox.id, v_mailbox.provider, v_mailbox.scope, v_mailbox.email_address,
           v_mailbox.status, v_mailbox.imap_host, v_mailbox.imap_port, v_mailbox.smtp_host,
           v_mailbox.smtp_port, c.key_id, c.envelope, c.token_expires_at
    FROM ludy_mail.mailbox_credential c
    WHERE c.org_id = v_org AND c.mailbox_id = p_mailbox_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_mail.mailbox_credential_open_for_sync(uuid),
  ludy_mail.mailbox_credential_open_for_revoke(uuid)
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
      'REVOKE ALL ON FUNCTION ludy_mail.mailbox_credential_open_for_sync(uuid), ludy_mail.mailbox_credential_open_for_revoke(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.mailbox_credential_open_for_sync(uuid),
  ludy_mail.mailbox_credential_open_for_revoke(uuid)
TO ludy_worker;

-- Worker-only credential-reseal helpers for CREDENTIAL_KEY rotation (#776, #13414).
-- Never granted to ludy_app or tenant roles; callable solely by ludy_worker inside worker reseal passes.
-- migration-lint: cross-module #13414 mailbox_credential_reseal_due joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, mailbox_id uuid, key_id text, sealed_at timestamptz)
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
  SELECT k.org_id, k.mailbox_id, k.key_id, k.updated_at AS sealed_at
  FROM ludy_mail.mailbox_credential k
  JOIN ludy_mail.mailbox_account a
    ON a.org_id = k.org_id
   AND a.id = k.mailbox_id
   AND a.provider <> 'sandbox'
   AND a.status IN ('active', 'paused', 'needs_reauth', 'disconnecting')
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.updated_at, k.mailbox_id) > (p_after_sealed, p_after_id))
  ORDER BY k.updated_at, k.mailbox_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

-- migration-lint: cross-module #13414 mailbox_credential_key_counts joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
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
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (
      WHERE a.id IS NOT NULL
        AND a.provider <> 'sandbox'
        AND a.status IN ('active', 'paused', 'needs_reauth', 'disconnecting')
        AND t.status IN ('active', 'offboarding')
    ),
    pg_catalog.count(*) FILTER (
      WHERE a.id IS NULL
        OR a.provider = 'sandbox'
        OR a.status NOT IN ('active', 'paused', 'needs_reauth', 'disconnecting')
        OR t.status IS NULL
        OR t.status NOT IN ('active', 'offboarding')
    )
  FROM ludy_mail.mailbox_credential k
  LEFT JOIN ludy_mail.mailbox_account a ON a.org_id = k.org_id AND a.id = k.mailbox_id
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id;
END $$;

-- migration-lint: cross-module #13414 mailbox_credential_reseal_get joins ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_reseal_get(
  p_org uuid,
  p_mailbox_id uuid
)
RETURNS TABLE (mailbox_id uuid, provider text, key_id text, envelope bytea)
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
  SELECT k.mailbox_id, a.provider, k.key_id, k.envelope
  FROM ludy_mail.mailbox_credential k
  JOIN ludy_mail.mailbox_account a
    ON a.org_id = k.org_id
   AND a.id = k.mailbox_id
   AND a.provider <> 'sandbox'
   AND a.status IN ('active', 'paused', 'needs_reauth', 'disconnecting')
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE k.org_id = p_org AND k.mailbox_id = p_mailbox_id;
END $$;

-- migration-lint: cross-module #13414 mailbox_credential_reseal checks ludy_kernel.tenant
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_reseal(
  p_org uuid,
  p_mailbox_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_envelope bytea
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cred ludy_mail.mailbox_credential%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAILBOX_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_cred
  FROM ludy_mail.mailbox_credential k
  WHERE k.org_id = p_org AND k.mailbox_id = p_mailbox_id
  FOR UPDATE;
  IF NOT FOUND
     OR v_cred.key_id IS DISTINCT FROM p_from_key_id
     OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_cred.envelope), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_mail.mailbox_account a
       JOIN ludy_kernel.tenant t ON t.org_id = a.org_id
       WHERE a.org_id = p_org
         AND a.id = p_mailbox_id
         AND a.provider <> 'sandbox'
         AND a.status IN ('active', 'paused', 'needs_reauth', 'disconnecting')
         AND t.status IN ('active', 'offboarding')
     ) THEN
    RETURN false;
  END IF;
  UPDATE ludy_mail.mailbox_credential k
  SET key_id = p_key_id,
      envelope = p_envelope,
      updated_at = pg_catalog.now()
  WHERE k.org_id = p_org AND k.mailbox_id = p_mailbox_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  ludy_mail.mailbox_credential_reseal_due(text, integer, timestamptz, uuid),
  ludy_mail.mailbox_credential_key_counts(),
  ludy_mail.mailbox_credential_reseal_get(uuid, uuid),
  ludy_mail.mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)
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
      'REVOKE ALL ON FUNCTION ludy_mail.mailbox_credential_reseal_due(text, integer, timestamptz, uuid), ludy_mail.mailbox_credential_key_counts(), ludy_mail.mailbox_credential_reseal_get(uuid, uuid), ludy_mail.mailbox_credential_reseal(uuid, uuid, text, text, text, bytea) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_mail.mailbox_credential_reseal_due(text, integer, timestamptz, uuid),
  ludy_mail.mailbox_credential_key_counts(),
  ludy_mail.mailbox_credential_reseal_get(uuid, uuid),
  ludy_mail.mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)
TO ludy_worker;

-- ============================================================================
-- 13. Org offboarding export helpers (shared mailboxes + child tables + private counts)
-- ============================================================================
-- migration-lint: cross-module #13414 shared-only mail export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  scope text,
  provider text,
  email_address text,
  display_name text,
  signature_markdown text,
  status text,
  last_synced_at timestamptz,
  auto_ai_triage_enabled boolean,
  imap_host text,
  imap_port integer,
  smtp_host text,
  smtp_port integer,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.org_id, a.id, a.scope, a.provider, a.email_address, a.display_name,
           a.signature_markdown, a.status, a.last_synced_at, a.auto_ai_triage_enabled,
           a.imap_host, a.imap_port, a.smtp_host, a.smtp_port, a.created_at, a.updated_at
    FROM ludy_mail.mailbox_account a
    WHERE a.org_id = v_org AND a.scope = 'shared'
    ORDER BY a.id;
END $$;

-- migration-lint: cross-module #13414 shared-only mailbox_member export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_member_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  user_id uuid,
  role text,
  added_by uuid,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.org_id, m.id, m.mailbox_id, m.user_id, m.role, m.added_by, m.created_at, m.updated_at
    FROM ludy_mail.mailbox_member m
    JOIN ludy_mail.mailbox_account a ON a.org_id = m.org_id AND a.id = m.mailbox_id AND a.scope = 'shared'
    WHERE m.org_id = v_org
    ORDER BY m.id;
END $$;

-- migration-lint: cross-module #13414 shared-only folder export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_folder_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  kind text,
  name text,
  provider_folder_id text,
  unread_count integer,
  sort_order integer,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT f.org_id, f.id, f.mailbox_id, f.kind, f.name, f.provider_folder_id,
           f.unread_count, f.sort_order, f.created_at, f.updated_at
    FROM ludy_mail.folder f
    JOIN ludy_mail.mailbox_account a ON a.org_id = f.org_id AND a.id = f.mailbox_id AND a.scope = 'shared'
    WHERE f.org_id = v_org
    ORDER BY f.id;
END $$;

-- migration-lint: cross-module #13414 shared-only thread export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_thread_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  provider_thread_id text,
  subject text,
  snippet text,
  participants jsonb,
  last_message_at timestamptz,
  message_count integer,
  unread_count integer,
  is_flagged boolean,
  is_important boolean,
  has_attachments boolean,
  has_invoice_candidate boolean,
  labels text[],
  ai_summary text,
  ai_action_items jsonb,
  ai_category text,
  ai_tainted boolean,
  ai_updated_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT
      t.org_id,
      t.id,
      t.mailbox_id,
      t.provider_thread_id,
      CASE WHEN pd.has_private_draft THEN COALESCE(lm.subject, '') ELSE t.subject END AS subject,
      CASE WHEN pd.has_private_draft THEN pg_catalog.left(COALESCE(lm.body_text, ''), 200) ELSE t.snippet END AS snippet,
      CASE WHEN pd.has_private_draft THEN COALESCE(sp.participants, '[]'::jsonb) ELSE t.participants END AS participants,
      CASE WHEN pd.has_private_draft THEN COALESCE(sm.last_message_at, t.created_at) ELSE t.last_message_at END AS last_message_at,
      CASE WHEN pd.has_private_draft THEN sm.message_count ELSE t.message_count END AS message_count,
      CASE WHEN pd.has_private_draft THEN LEAST(t.unread_count, sm.message_count) ELSE t.unread_count END AS unread_count,
      t.is_flagged,
      t.is_important,
      CASE WHEN pd.has_private_draft THEN COALESCE(sa.has_attachments, false) ELSE t.has_attachments END AS has_attachments,
      CASE WHEN pd.has_private_draft THEN COALESCE(sa.has_invoice_candidate, false) ELSE t.has_invoice_candidate END AS has_invoice_candidate,
      t.labels,
      CASE WHEN pd.has_private_draft THEN NULL::text ELSE t.ai_summary END AS ai_summary,
      CASE WHEN pd.has_private_draft THEN NULL::jsonb ELSE t.ai_action_items END AS ai_action_items,
      CASE WHEN pd.has_private_draft THEN NULL::text ELSE t.ai_category END AS ai_category,
      CASE WHEN pd.has_private_draft THEN false ELSE t.ai_tainted END AS ai_tainted,
      CASE WHEN pd.has_private_draft THEN NULL::timestamptz ELSE t.ai_updated_at END AS ai_updated_at,
      t.created_at,
      t.updated_at
    FROM ludy_mail.thread t
    JOIN ludy_mail.mailbox_account a
      ON a.org_id = t.org_id AND a.id = t.mailbox_id AND a.scope = 'shared'
    JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::integer AS message_count,
        pg_catalog.max(COALESCE(m.sent_at, m.created_at)) AS last_message_at
      FROM ludy_mail.message m
      WHERE m.org_id = t.org_id
        AND m.mailbox_id = t.mailbox_id
        AND m.thread_id = t.id
        AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
    ) sm ON sm.message_count > 0
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1
        FROM ludy_mail.message pm
        WHERE pm.org_id = t.org_id
          AND pm.mailbox_id = t.mailbox_id
          AND pm.thread_id = t.id
          AND pm.status = 'draft'
          AND pm.draft_visibility = 'author_only'
      ) AS has_private_draft
    ) pd
    LEFT JOIN LATERAL (
      SELECT m.subject, m.body_text
      FROM ludy_mail.message m
      WHERE m.org_id = t.org_id
        AND m.mailbox_id = t.mailbox_id
        AND m.thread_id = t.id
        AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
      ORDER BY COALESCE(m.sent_at, m.created_at) DESC, m.id DESC
      LIMIT 1
    ) lm ON pd.has_private_draft
    LEFT JOIN LATERAL (
      SELECT COALESCE(pg_catalog.jsonb_agg(DISTINCT addr), '[]'::jsonb) AS participants
      FROM (
        SELECT m.from_address AS addr
        FROM ludy_mail.message m
        WHERE m.org_id = t.org_id
          AND m.mailbox_id = t.mailbox_id
          AND m.thread_id = t.id
          AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
        UNION
        SELECT CASE WHEN pg_catalog.jsonb_typeof(elem) = 'string' THEN elem #>> '{}' ELSE elem->>'address' END AS addr
        FROM ludy_mail.message m
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(m.to_addresses) elem
        WHERE m.org_id = t.org_id
          AND m.mailbox_id = t.mailbox_id
          AND m.thread_id = t.id
          AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
        UNION
        SELECT CASE WHEN pg_catalog.jsonb_typeof(elem) = 'string' THEN elem #>> '{}' ELSE elem->>'address' END AS addr
        FROM ludy_mail.message m
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(m.cc_addresses) elem
        WHERE m.org_id = t.org_id
          AND m.mailbox_id = t.mailbox_id
          AND m.thread_id = t.id
          AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
      ) addrs
      WHERE addr IS NOT NULL
    ) sp ON pd.has_private_draft
    LEFT JOIN LATERAL (
      SELECT
        EXISTS (
          SELECT 1
          FROM ludy_mail.message_attachment att
          JOIN ludy_mail.message m
            ON m.org_id = att.org_id AND m.mailbox_id = att.mailbox_id AND m.id = att.message_id
          WHERE m.org_id = t.org_id
            AND m.mailbox_id = t.mailbox_id
            AND m.thread_id = t.id
            AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
        ) AS has_attachments,
        EXISTS (
          SELECT 1
          FROM ludy_mail.message_attachment att
          JOIN ludy_mail.message m
            ON m.org_id = att.org_id AND m.mailbox_id = att.mailbox_id AND m.id = att.message_id
          WHERE m.org_id = t.org_id
            AND m.mailbox_id = t.mailbox_id
            AND m.thread_id = t.id
            AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
            AND att.invoice_candidate = true
        ) AS has_invoice_candidate
    ) sa ON pd.has_private_draft
    WHERE t.org_id = v_org
    ORDER BY t.id;
END $$;

-- migration-lint: cross-module #13414 shared-only thread_folder export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_thread_folder_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  folder_id uuid,
  thread_id uuid,
  last_message_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT
      tf.org_id,
      tf.id,
      tf.mailbox_id,
      tf.folder_id,
      tf.thread_id,
      CASE
        WHEN EXISTS (
          SELECT 1
          FROM ludy_mail.message pm
          WHERE pm.org_id = tf.org_id
            AND pm.mailbox_id = tf.mailbox_id
            AND pm.thread_id = tf.thread_id
            AND pm.status = 'draft'
            AND pm.draft_visibility = 'author_only'
        ) THEN COALESCE(sm.last_message_at, tf.last_message_at)
        ELSE tf.last_message_at
      END AS last_message_at
    FROM ludy_mail.thread_folder tf
    JOIN ludy_mail.mailbox_account a ON a.org_id = tf.org_id AND a.id = tf.mailbox_id AND a.scope = 'shared'
    JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::integer AS message_count,
        pg_catalog.max(COALESCE(m.sent_at, m.created_at)) AS last_message_at
      FROM ludy_mail.message m
      WHERE m.org_id = tf.org_id
        AND m.mailbox_id = tf.mailbox_id
        AND m.thread_id = tf.thread_id
        AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
    ) sm ON sm.message_count > 0
    WHERE tf.org_id = v_org
    ORDER BY tf.id;
END $$;

-- migration-lint: cross-module #13414 shared-only message export helper in ludy_kernel (excludes private mailboxes and author_only drafts)
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_message_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  thread_id uuid,
  folder_id uuid,
  provider_message_id text,
  rfc_message_id text,
  in_reply_to text,
  references_ids text[],
  direction text,
  status text,
  draft_author_user_id uuid,
  draft_visibility text,
  from_address text,
  from_name text,
  to_addresses jsonb,
  cc_addresses jsonb,
  bcc_addresses jsonb,
  subject text,
  body_text text,
  sanitized_html_key text,
  has_remote_images boolean,
  sent_at timestamptz,
  tainted boolean,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.org_id, m.id, m.mailbox_id, m.thread_id, m.folder_id, m.provider_message_id,
           m.rfc_message_id, m.in_reply_to, m.references_ids, m.direction, m.status,
           m.draft_author_user_id, m.draft_visibility, m.from_address, m.from_name,
           m.to_addresses, m.cc_addresses, m.bcc_addresses, m.subject, m.body_text,
           m.sanitized_html_key, m.has_remote_images, m.sent_at, m.tainted,
           m.created_at, m.updated_at
    FROM ludy_mail.message m
    JOIN ludy_mail.mailbox_account a ON a.org_id = m.org_id AND a.id = m.mailbox_id AND a.scope = 'shared'
    WHERE m.org_id = v_org
      AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
    ORDER BY m.id;
END $$;

-- migration-lint: cross-module #13414 shared-only message_attachment export helper in ludy_kernel (excludes private mailboxes and author_only draft attachments)
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_attachment_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  message_id uuid,
  filename text,
  content_type text,
  size_bytes bigint,
  sha256 text,
  storage_key text,
  is_inline boolean,
  content_id text,
  invoice_candidate boolean,
  finance_file_id uuid,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT att.org_id, att.id, att.mailbox_id, att.message_id, att.filename, att.content_type,
           att.size_bytes, att.sha256, att.storage_key, att.is_inline, att.content_id,
           att.invoice_candidate, att.finance_file_id, att.created_at
    FROM ludy_mail.message_attachment att
    JOIN ludy_mail.message m ON m.org_id = att.org_id AND m.mailbox_id = att.mailbox_id AND m.id = att.message_id
    JOIN ludy_mail.mailbox_account a ON a.org_id = att.org_id AND a.id = att.mailbox_id AND a.scope = 'shared'
    WHERE att.org_id = v_org
      AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
    ORDER BY att.id;
END $$;

-- migration-lint: cross-module #13414 shared-only thread_link export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_thread_link_export_rows()
RETURNS TABLE (
  org_id uuid,
  id uuid,
  mailbox_id uuid,
  thread_id uuid,
  target_kind text,
  target_id uuid,
  created_by uuid,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT tl.org_id, tl.id, tl.mailbox_id, tl.thread_id, tl.target_kind, tl.target_id, tl.created_by, tl.created_at
    FROM ludy_mail.thread_link tl
    JOIN ludy_mail.mailbox_account a ON a.org_id = tl.org_id AND a.id = tl.mailbox_id AND a.scope = 'shared'
    WHERE tl.org_id = v_org
      AND EXISTS (
        SELECT 1
        FROM ludy_mail.message m
        WHERE m.org_id = tl.org_id
          AND m.mailbox_id = tl.mailbox_id
          AND m.thread_id = tl.thread_id
          AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
      )
    ORDER BY tl.id;
END $$;

-- migration-lint: cross-module #13414 private mailbox count-only export helper in ludy_kernel for org offboarding
CREATE OR REPLACE FUNCTION ludy_kernel.mail_private_counts()
RETURNS TABLE (
  org_id uuid,
  owner_user_id uuid,
  private_mailbox_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_EXPORT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_EXPORT_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT a.org_id, a.owner_user_id, pg_catalog.count(*)
    FROM ludy_mail.mailbox_account a
    WHERE a.org_id = v_org AND a.scope = 'private'
    GROUP BY a.org_id, a.owner_user_id
    ORDER BY a.owner_user_id;
END $$;

-- migration-lint: cross-module #13414 revoke mail export helpers from PUBLIC
REVOKE ALL ON FUNCTION
  ludy_kernel.mail_shared_export_rows(),
  ludy_kernel.mail_shared_member_export_rows(),
  ludy_kernel.mail_shared_folder_export_rows(),
  ludy_kernel.mail_shared_thread_export_rows(),
  ludy_kernel.mail_shared_thread_folder_export_rows(),
  ludy_kernel.mail_shared_message_export_rows(),
  ludy_kernel.mail_shared_attachment_export_rows(),
  ludy_kernel.mail_shared_thread_link_export_rows(),
  ludy_kernel.mail_private_counts()
FROM PUBLIC;

-- migration-lint: cross-module #13414 revoke mail export helpers from non-worker roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #13414 revoke mail export helpers from runtime roles
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.mail_shared_export_rows(), ludy_kernel.mail_shared_member_export_rows(), ludy_kernel.mail_shared_folder_export_rows(), ludy_kernel.mail_shared_thread_export_rows(), ludy_kernel.mail_shared_thread_folder_export_rows(), ludy_kernel.mail_shared_message_export_rows(), ludy_kernel.mail_shared_attachment_export_rows(), ludy_kernel.mail_shared_thread_link_export_rows(), ludy_kernel.mail_private_counts() FROM %I',
      v_role
    );
  END LOOP;
END $$;

-- migration-lint: cross-module #13414 grant mail export helpers to ludy_worker only
GRANT EXECUTE ON FUNCTION
  ludy_kernel.mail_shared_export_rows(),
  ludy_kernel.mail_shared_member_export_rows(),
  ludy_kernel.mail_shared_folder_export_rows(),
  ludy_kernel.mail_shared_thread_export_rows(),
  ludy_kernel.mail_shared_thread_folder_export_rows(),
  ludy_kernel.mail_shared_message_export_rows(),
  ludy_kernel.mail_shared_attachment_export_rows(),
  ludy_kernel.mail_shared_thread_link_export_rows(),
  ludy_kernel.mail_private_counts()
TO ludy_worker;

-- ============================================================================
-- 14. Restate ludy_kernel.org_purge(integer) adding all 9 ludy_mail.* tables
--     and mail/<org_id>/<sha256> blob key cleanup
-- ============================================================================
-- migration-lint: cross-module #13414 org_purge restates the full cross-module table list from 20270611280000_ludy_finance_expense_categorization_rules.sql verbatim, adding all 9 ludy_mail.* tables and mail/<org_id>/ blob cleanup
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_coworker_attachment_keys text[];
  v_mail_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_mail.thread_link', 'ludy_mail.message_attachment', 'ludy_mail.message',
    'ludy_mail.thread_folder', 'ludy_mail.thread', 'ludy_mail.folder',
    'ludy_mail.mailbox_credential', 'ludy_mail.mailbox_member', 'ludy_mail.mailbox_account',
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.journey_step_log', 'ludy_email.journey_enrollment', 'ludy_email.journey',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.vy_activity_step',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_creative_request', 'ludy_ads.ad_creative_asset', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_rfi_submittal_entry', 'ludy_projects.project_rfi_submittal',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.expense_categorization_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event_attendee', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.help_article', 'ludy_crm.help_collection', 'ludy_crm.help_center_inquiry', 'ludy_crm.help_center_settings', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
    'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);
  DELETE FROM ludy_finance.cost_object_target WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.cost_object_target', v_n);

  DELETE FROM ludy_ads.ad_manage_change WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_manage_change', v_n);
  DELETE FROM ludy_ads.ad_autopilot_action WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_action', v_n);
  DELETE FROM ludy_ads.ad_autopilot_policy WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_policy', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);
  v_coworker_attachment_keys := ARRAY(
    SELECT DISTINCT a.storage_key FROM ludy_kernel.member_coworker_attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'coworker/' || v_org::text || '/%' ORDER BY 1);
  v_mail_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT m.sanitized_html_key AS k FROM ludy_mail.message m
      WHERE m.org_id = v_org AND m.sanitized_html_key IS NOT NULL
        AND m.sanitized_html_key LIKE 'mail/' || v_org::text || '/%'
      UNION
      SELECT ma.storage_key AS k FROM ludy_mail.message_attachment ma
      WHERE ma.org_id = v_org
        AND ma.storage_key LIKE 'mail/' || v_org::text || '/%'
    ) s ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys || v_mail_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #13414 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13414 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13414 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13414 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
