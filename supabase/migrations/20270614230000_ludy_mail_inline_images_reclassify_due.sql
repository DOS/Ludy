-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail (#14231, follow-up to #13671/#13675, Refs #13355):
-- Worker-only keyset scan of non-draft, non-erased messages holding inline raster attachments so the
-- background backfill can read each message's sanitized HTML blob from object storage and reclassify
-- only attachments whose Content-ID is unused in the HTML.

SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS message_attachment_inline_cid_idx
  ON ludy_mail.message_attachment (message_id)
  WHERE is_inline = true AND content_id IS NOT NULL;

-- migration-lint: cross-module #14231 inline_images_reclassify_due reads active orgs and mail app state across ludy_kernel.tenant and ludy_kernel.org_app_on
CREATE OR REPLACE FUNCTION ludy_mail.inline_images_reclassify_due(
  p_after_message_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50
)
RETURNS TABLE (
  org_id uuid,
  mailbox_id uuid,
  message_id uuid,
  sanitized_html_key text,
  candidates jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MAIL_INLINE_RECLASSIFY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    m.org_id,
    m.mailbox_id,
    m.id AS message_id,
    m.sanitized_html_key,
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object('id', a.id, 'contentId', a.content_id, 'sizeBytes', a.size_bytes)
      ORDER BY a.created_at ASC, a.id ASC
    ) AS candidates
  FROM ludy_mail.message_attachment a
  JOIN ludy_mail.message m
    ON m.org_id = a.org_id
   AND m.mailbox_id = a.mailbox_id
   AND m.id = a.message_id
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
  WHERE a.is_inline = true
    AND a.content_id IS NOT NULL
    AND pg_catalog.lower(a.content_type) IN (
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/pjpeg',
      'image/gif',
      'image/webp'
    )
    AND a.message_id > COALESCE(p_after_message_id, '00000000-0000-0000-0000-000000000000'::uuid)
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(m.org_id, 'mail')
    AND m.status IN ('received', 'sent')
    AND m.pii_erased_at IS NULL
  GROUP BY m.org_id, m.mailbox_id, m.id, m.sanitized_html_key
  ORDER BY m.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

REVOKE ALL ON FUNCTION ludy_mail.inline_images_reclassify_due(uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_mail.inline_images_reclassify_due(uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_mail.inline_images_reclassify_due(uuid, integer) TO ludy_worker;
