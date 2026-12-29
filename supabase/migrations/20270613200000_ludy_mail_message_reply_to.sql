-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail keeps the Reply-To addresses of an email (#13785, Refs #13355), so an answer to a contact form or a
-- marketplace email reaches the person and not the noreply sender. Same shape as to_addresses: a JSON array of
-- {"email", "name"}. The constant default rewrites no row. Emails stored before this keep an empty list, which means
-- "answer the sender". The table's grants, RLS policies and triggers cover the new column.
-- The organisation export of shared mailboxes gets the column through a new helper
-- (ludy_kernel.mail_shared_message_export_rows_v2) so re-applying 20270612000000_ludy_mail_core.sql
-- keeps the original mail_shared_message_export_rows() signature intact. Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS reply_to_addresses jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Validation runs in 20270613210000_ludy_mail_message_reply_to_validate.sql so the ACCESS EXCLUSIVE
-- lock from ADD COLUMN is released before scanning existing rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.message'::pg_catalog.regclass
      AND conname = 'message_reply_to_addresses_check'
  ) THEN
    ALTER TABLE ludy_mail.message
      ADD CONSTRAINT message_reply_to_addresses_check
      CHECK (
        pg_catalog.jsonb_typeof(reply_to_addresses) = 'array'
        AND pg_catalog.jsonb_array_length(reply_to_addresses) <= 20
      ) NOT VALID;
  END IF;
END $$;

-- Keep ludy_kernel.mail_shared_message_export_rows() untouched so re-applying 20270612000000 succeeds.
-- Add mail_shared_message_export_rows_v2() with the same worker-only checks and grants plus reply_to_addresses.
-- ludy:contract adr=0071
-- migration-lint: cross-module #13785 shared-only message export helper v2 in ludy_kernel (excludes private mailboxes and author_only drafts)
CREATE OR REPLACE FUNCTION ludy_kernel.mail_shared_message_export_rows_v2()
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
  reply_to_addresses jsonb,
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
           m.to_addresses, m.cc_addresses, m.bcc_addresses, m.reply_to_addresses, m.subject, m.body_text,
           m.sanitized_html_key, m.has_remote_images, m.sent_at, m.tainted,
           m.created_at, m.updated_at
    FROM ludy_mail.message m
    JOIN ludy_mail.mailbox_account a ON a.org_id = m.org_id AND a.id = m.mailbox_id AND a.scope = 'shared'
    WHERE m.org_id = v_org
      AND (m.status <> 'draft' OR m.draft_visibility = 'shared')
    ORDER BY m.id;
END $$;

-- migration-lint: cross-module #13785 revoke the mail export helper v2 from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_shared_message_export_rows_v2() FROM PUBLIC;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #13785 revoke the mail export helper v2 from runtime roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_shared_message_export_rows_v2() FROM %I', v_role);
  END LOOP;
END $$;

-- migration-lint: cross-module #13785 grant the mail export helper v2 to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_shared_message_export_rows_v2() TO ludy_worker;
