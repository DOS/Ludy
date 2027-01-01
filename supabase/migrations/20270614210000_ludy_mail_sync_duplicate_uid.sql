-- SPDX-License-Identifier: AGPL-3.0-only
-- Per-folder IMAP duplicate UID aliases so two copies of a sent email with the same Message-ID
-- (same Sent folder or across Sent / Sent Items / Sent Messages) never re-download forever, even
-- beyond cursor JSON limits (#13943).

CREATE TABLE IF NOT EXISTS ludy_mail.imap_duplicate_uid (
  org_id         uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id             uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  mailbox_id     uuid NOT NULL,
  folder_id      uuid NOT NULL,
  duplicate_uid  bigint NOT NULL CHECK (duplicate_uid > 0),
  kept_folder_id uuid NOT NULL,
  kept_uid       bigint NOT NULL CHECK (kept_uid > 0),
  created_at     timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at     timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, mailbox_id, folder_id, duplicate_uid),
  CHECK (folder_id <> kept_folder_id OR duplicate_uid <> kept_uid),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES ludy_mail.mailbox_account (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, folder_id) REFERENCES ludy_mail.folder (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, kept_folder_id) REFERENCES ludy_mail.folder (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS imap_duplicate_uid_folder_idx
  ON ludy_mail.imap_duplicate_uid (org_id, folder_id);

CREATE INDEX IF NOT EXISTS imap_duplicate_uid_kept_folder_idx
  ON ludy_mail.imap_duplicate_uid (org_id, kept_folder_id);

CREATE INDEX IF NOT EXISTS imap_duplicate_uid_kept_idx
  ON ludy_mail.imap_duplicate_uid (org_id, mailbox_id, kept_folder_id, kept_uid);

-- migration-lint: cross-module #13943 apply tenant RLS to ludy_mail.imap_duplicate_uid
SELECT ludy_kernel.apply_tenant_rls('ludy_mail.imap_duplicate_uid');

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_mail.imap_duplicate_uid;
CREATE POLICY mcp_sealed_closed ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_mail.imap_duplicate_uid;
CREATE POLICY member_vy_sealed_closed ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS mailbox_visibility_select ON ludy_mail.imap_duplicate_uid;
CREATE POLICY mailbox_visibility_select ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (ludy_mail.can_read_mailbox(org_id, mailbox_id));

DROP POLICY IF EXISTS mailbox_visibility_insert ON ludy_mail.imap_duplicate_uid;
CREATE POLICY mailbox_visibility_insert ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL);

DROP POLICY IF EXISTS mailbox_visibility_update ON ludy_mail.imap_duplicate_uid;
CREATE POLICY mailbox_visibility_update ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL)
  WITH CHECK (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL);

DROP POLICY IF EXISTS mailbox_visibility_delete ON ludy_mail.imap_duplicate_uid;
CREATE POLICY mailbox_visibility_delete ON ludy_mail.imap_duplicate_uid AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_kernel.ctx_actor_type() = 'system' AND ludy_kernel.ctx_agent_id() IS NULL);

REVOKE ALL ON TABLE ludy_mail.imap_duplicate_uid FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_mail.imap_duplicate_uid TO ludy_tenant;
