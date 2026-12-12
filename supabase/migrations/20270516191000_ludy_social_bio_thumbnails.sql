-- SPDX-License-Identifier: AGPL-3.0-only
-- Stored grid thumbnail reference for Social post media and bio page image reads (#8199, F12).
-- Adds nullable thumb_file_id to ludy_social.post_media and updates ludy_social.bio_page_file(text, uuid)
-- (same signature, org_app_on gate, and ludy_app grant) so ?size=thumb serves the bounded stored
-- thumbnail (<= 512 KiB) when present instead of reading up to 10 MiB originals.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.post_media
  ADD COLUMN IF NOT EXISTS thumb_file_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_social.post_media'::regclass
       AND conname = 'post_media_thumb_file_fk'
  ) THEN
    ALTER TABLE ludy_social.post_media
      ADD CONSTRAINT post_media_thumb_file_fk
      FOREIGN KEY (org_id, thumb_file_id) REFERENCES ludy_kernel.file (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS post_media_thumb_file_idx
  ON ludy_social.post_media (org_id, thumb_file_id)
  WHERE thumb_file_id IS NOT NULL;

-- Restate ludy_social.bio_page_file(text, uuid) with optional thumbnail variant lookup via
-- transaction-local setting ludy_social.bio_file_variant ('thumb' | 'full'). Records the
-- resolved variant ('thumb' only when a dedicated thumb_file_id matched, else 'full') in
-- ludy_social.bio_file_resolved_variant without changing the function signature or columns.
CREATE OR REPLACE FUNCTION ludy_social.bio_page_file(p_slug text, p_file uuid)
RETURNS TABLE (storage_key text, generation text, sha256 text, content_type text, size_bytes bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.bio_page;
  v_variant text;
  v_thumb_id uuid;
BEGIN
  PERFORM pg_catalog.set_config('ludy_social.bio_file_resolved_variant', 'full', true);
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' OR p_file IS NULL THEN
    RETURN;
  END IF;
  SELECT b.* INTO v_page
  FROM ludy_social.bio_page b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE b.slug = p_slug AND b.published;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF p_file IS DISTINCT FROM v_page.avatar_file_id
     AND NOT (v_page.show_posts AND EXISTS (SELECT 1 FROM ludy_social.bio_page_posts(v_page.org_id) x WHERE x.file_id = p_file)) THEN
    RETURN;
  END IF;

  v_variant := COALESCE(NULLIF(pg_catalog.current_setting('ludy_social.bio_file_variant', true), ''), 'full');
  IF v_variant = 'thumb' AND v_page.show_posts THEN
    SELECT pm.thumb_file_id INTO v_thumb_id
      FROM ludy_social.bio_page_posts(v_page.org_id) x
      JOIN ludy_social.post_media pm
        ON pm.org_id = v_page.org_id
       AND pm.post_id = x.post_id
       AND pm.file_id = x.file_id
     WHERE x.file_id = p_file
       AND pm.thumb_file_id IS NOT NULL
     LIMIT 1;
    IF v_thumb_id IS NOT NULL THEN
      RETURN QUERY
        SELECT f.storage_key, f.generation, f.sha256, f.content_type, f.size_bytes::bigint
          FROM ludy_kernel.file f
         WHERE f.org_id = v_page.org_id
           AND f.id = v_thumb_id
           AND f.source = 'social'
           AND f.content_type IN ('image/jpeg', 'image/png', 'image/webp')
           AND f.size_bytes <= 524288;
      IF FOUND THEN
        PERFORM pg_catalog.set_config('ludy_social.bio_file_resolved_variant', 'thumb', true);
        RETURN;
      END IF;
    END IF;
  END IF;

  RETURN QUERY
    SELECT f.storage_key, f.generation, f.sha256, f.content_type, f.size_bytes::bigint
      FROM ludy_kernel.file f
     WHERE f.org_id = v_page.org_id
       AND f.id = p_file
       AND f.content_type IN ('image/jpeg', 'image/png', 'image/webp');
END $$;

REVOKE ALL ON FUNCTION ludy_social.bio_page_file(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_file(text, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_file(text, uuid) TO ludy_app;
