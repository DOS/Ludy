-- SPDX-License-Identifier: AGPL-3.0-only
-- Align ludy_kernel.mail_shared_thread_export_rows() has_attachments logic with
-- recomputeThreadMetadata / listedAsFile in modules/mail/src/threads.ts (#13673, Refs #13355).
-- When a shared thread has a private (author_only) draft, ignore inline raster pictures that
-- carry a Content-ID so exported has_attachments matches the non-private-draft path.
-- Keeps the existing function signature, SECURITY DEFINER, search_path, and ludy_worker-only
-- execute privilege. Idempotent.
SET LOCAL lock_timeout = '2s';

-- ludy:contract adr=0071
-- migration-lint: cross-module #13673 align shared-only thread export has_attachments filter with listedAsFile in ludy_kernel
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
            -- Match listedAsFile in modules/mail/src/threads.ts (#13671, #13673): inline raster pictures with a Content-ID are body images.
            AND NOT (
              att.is_inline
              AND att.content_id IS NOT NULL
              AND pg_catalog.lower(att.content_type) IN (
                'image/png', 'image/jpeg', 'image/jpg', 'image/pjpeg', 'image/gif', 'image/webp'
              )
            )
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

-- migration-lint: cross-module #13673 revoke mail shared thread export helper from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_shared_thread_export_rows() FROM PUBLIC;

-- migration-lint: cross-module #13673 revoke mail shared thread export helper from non-worker roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #13673 revoke mail shared thread export helper from runtime roles
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.mail_shared_thread_export_rows() FROM %I',
      v_role
    );
  END LOOP;
END $$;

-- migration-lint: cross-module #13673 grant mail shared thread export helper to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_shared_thread_export_rows() TO ludy_worker;
