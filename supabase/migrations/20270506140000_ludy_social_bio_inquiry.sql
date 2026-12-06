-- SPDX-License-Identifier: AGPL-3.0-only
-- Optional inquiry form block on an org's link-in-bio page (#6828, owner decision 2026-12-06).
--
-- ludy_social.bio_page.inquiry_enabled  toggle for the optional inquiry form on PUBLIC_URL/b/<slug>.
-- ludy_social.bio_inquiry               immutable consent proof per accepted submission (consent_version,
--                                       consented_at, page_id, conversation_id). Stores no customer PII:
--                                       the visitor's name, phone and message live only in the Hộp thư
--                                       conversation so PDPL erasure removes them cleanly.
-- ludy_social.bio_page_view             restated to expose inquiryEnabled while keeping org_app_on.
-- ludy_social.bio_page_inquiry_submit   public definer (ludy_app only) that resolves org_id strictly from
--                                       the published bio page slug with org_app_on('social'), enforces a
--                                       per-page hourly cap and pending backlog caps, records consent in
--                                       ludy_social.bio_inquiry, and parks the tainted inquiry payload in
--                                       ludy_kernel.conversation_inbound_pending for the worker.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.bio_page
  ADD COLUMN IF NOT EXISTS inquiry_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS ludy_social.bio_inquiry (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  page_id uuid NOT NULL,
  conversation_id uuid,
  consent_version text NOT NULL CHECK (pg_catalog.length(consent_version) BETWEEN 1 AND 64),
  consented_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT bio_inquiry_page_fk FOREIGN KEY (org_id, page_id) REFERENCES ludy_social.bio_page (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS bio_inquiry_page_recent_idx
  ON ludy_social.bio_inquiry (org_id, page_id, created_at);

SELECT ludy_kernel.apply_tenant_rls('ludy_social.bio_inquiry');

-- Restate bio_page_view to include inquiryEnabled while keeping the active-tenant + org_app_on check.
CREATE OR REPLACE FUNCTION ludy_social.bio_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.bio_page;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  SELECT b.* INTO v_page
  FROM ludy_social.bio_page b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE b.slug = p_slug AND b.published;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'title', v_page.title,
    'about', v_page.about,
    'avatar', v_page.avatar_file_id IS NOT NULL,
    'avatarId', v_page.avatar_file_id,
    'buttons', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('label', b.value->>'label') ORDER BY b.ordinality) FROM pg_catalog.jsonb_array_elements(v_page.buttons) WITH ORDINALITY b), '[]'::jsonb),
    'posts', CASE WHEN v_page.show_posts THEN coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('postId', x.post_id, 'fileId', x.file_id, 'excerpt', x.excerpt, 'linked', x.link IS NOT NULL))
      FROM ludy_social.bio_page_posts(v_page.org_id) x), '[]'::jsonb) ELSE '[]'::jsonb END,
    'inquiryEnabled', v_page.inquiry_enabled
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_view(text) TO ludy_app;

-- Public bio page inquiry submission (#6828): resolves org_id strictly from the published bio page slug with
-- org_app_on('social'), enforces a per-page hourly cap (30/h) and pending queue caps, records consent in
-- ludy_social.bio_inquiry, and parks the tainted inquiry payload in ludy_kernel.conversation_inbound_pending.
CREATE OR REPLACE FUNCTION ludy_social.bio_page_inquiry_submit(
  p_slug text,
  p_name text,
  p_phone text,
  p_message text,
  p_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.bio_page;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_phone text := pg_catalog.btrim(coalesce(p_phone, ''));
  v_message text := pg_catalog.btrim(coalesce(p_message, ''));
  v_consent text := pg_catalog.btrim(coalesce(p_consent_version, ''));
  v_bucket text;
  v_id uuid;
  v_consented_at timestamptz;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100
     OR pg_catalog.length(v_phone) NOT BETWEEN 6 AND 30
     OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6
     OR pg_catalog.length(v_message) NOT BETWEEN 1 AND 2000
     OR pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.strpos(v_name, pg_catalog.chr(0)) > 0
     OR pg_catalog.strpos(v_phone, pg_catalog.chr(0)) > 0
     OR pg_catalog.strpos(v_message, pg_catalog.chr(0)) > 0
     OR pg_catalog.strpos(v_consent, pg_catalog.chr(0)) > 0 THEN
    RAISE EXCEPTION 'invalid bio inquiry' USING ERRCODE = '22023';
  END IF;

  SELECT b.* INTO v_page
  FROM ludy_social.bio_page b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE b.slug = p_slug AND b.published AND b.inquiry_enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Serialize per bio page so the hourly cap holds under concurrent requests.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.bio_inquiry:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.bio_inquiry i
    WHERE i.org_id = v_page.org_id
      AND i.page_id = v_page.id
      AND i.created_at > pg_catalog.now() - interval '1 hour'
  ) >= 30 THEN
    RAISE EXCEPTION 'bio inquiry limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'bio_inquiry' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'bio_inquiry' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'bio inquiry backlog full' USING ERRCODE = '54000';
  END IF;

  INSERT INTO ludy_social.bio_inquiry (org_id, page_id, consent_version)
  VALUES (v_page.org_id, v_page.id, v_consent)
  RETURNING id, consented_at INTO v_id, v_consented_at;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'inquiryId', v_id,
      'orgId', v_page.org_id,
      'pageId', v_page.id,
      'slug', v_page.slug,
      'name', v_name,
      'phone', v_phone,
      'message', v_message,
      'consentVersion', v_consent,
      'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('bio_inquiry', v_bucket, v_body);

  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) TO ludy_app;
