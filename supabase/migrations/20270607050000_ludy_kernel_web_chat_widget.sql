-- SPDX-License-Identifier: AGPL-3.0-only
-- Website live chat widget (web_chat) for /p/<slug>, /b/<slug>, and external sites (#12307, Wave E5):
--   1. ludy_kernel.web_chat_widget: per-org website live chat widget configuration (user/system read,
--      owner/admin or system write, agent reads none, immutable audit/identity columns).
--   2. ludy_kernel.web_chat_session: MACHINERY table storing SHA-256 visitor session token hashes only
--      (RLS enabled + forced, zero grants to any login role; definer-only access).
--   3. ludy_social.bio_page.web_chat_enabled & ludy_social.landing_page.web_chat_enabled (default true).
--   4. Restate ludy_social.public_page_org(text, text) adding kind = 'web_chat' with org_app_on('social'),
--      plus ludy_social.bio_page_view(text) and ludy_social.landing_page_view(text) exposing webChatWidgetKey.
--   5. Five public definers (ludy_app only) enforcing active tenant, org_app_on('social'), and widget enabled:
--      web_chat_widget_public_config, web_chat_session_create, web_chat_message_enqueue,
--      web_chat_messages_poll, web_chat_session_mark_read.
--   6. PDPL erasure definer (ludy_tenant only): web_chat_sessions_erase_for_conversations(uuid[]).
--   7. Defense-in-depth trigger c_web_chat_guard on ludy_kernel.conversation enforcing sender_unverified = true
--      and human-only party_id linking (mirroring bio_inquiry_guard).
--   8. Extend conversation_routing_rule.channel_provider and ludy_crm.sales_order.source_channel CHECKs
--      to include 'web_chat'.
--   9. Restate ludy_kernel.org_purge(integer) whole to delete web_chat_session and web_chat_widget.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_kernel.web_chat_widget (per-org live chat widget configuration)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_kernel.web_chat_widget (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  widget_key text NOT NULL CHECK (widget_key ~ '^wc_[a-f0-9]{32}$'),
  enabled boolean NOT NULL DEFAULT false,
  show_on_bio_page boolean NOT NULL DEFAULT true,
  show_on_landing_pages boolean NOT NULL DEFAULT true,
  title text NOT NULL DEFAULT 'Trò chuyện với chúng tôi' CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 80),
  greeting text NOT NULL DEFAULT 'Xin chào! Chúng tôi có thể giúp gì cho bạn?' CHECK (pg_catalog.char_length(pg_catalog.btrim(greeting)) BETWEEN 1 AND 300),
  offline_message text NOT NULL DEFAULT 'Hiện chúng tôi đang ngoài giờ làm việc. Hãy để lại tin nhắn, chúng tôi sẽ phản hồi sớm nhất.' CHECK (pg_catalog.char_length(pg_catalog.btrim(offline_message)) BETWEEN 1 AND 300),
  accent text NOT NULL DEFAULT 'blue' CHECK (accent IN ('blue', 'emerald', 'amber', 'rose', 'slate')),
  locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  require_contact_info boolean NOT NULL DEFAULT false,
  allowed_origins text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (pg_catalog.cardinality(allowed_origins) <= 20),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS web_chat_widget_key_uq
  ON ludy_kernel.web_chat_widget (widget_key);

CREATE INDEX IF NOT EXISTS web_chat_widget_org_order_idx
  ON ludy_kernel.web_chat_widget (org_id, created_at ASC, id ASC);

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.web_chat_widget');
REVOKE ALL ON TABLE ludy_kernel.web_chat_widget FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_kernel.web_chat_widget FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_kernel.web_chat_widget FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_kernel.web_chat_widget TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_widget_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (
       NOT (ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id())
       AND NEW.org_id IS DISTINCT FROM OLD.org_id
     )
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'WEB_CHAT_WIDGET_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.web_chat_widget_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_web_chat_widget_immutable_guard ON ludy_kernel.web_chat_widget;
CREATE TRIGGER b_web_chat_widget_immutable_guard
  BEFORE UPDATE ON ludy_kernel.web_chat_widget
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.web_chat_widget_immutable_guard();

DROP POLICY IF EXISTS web_chat_widget_select ON ludy_kernel.web_chat_widget;
CREATE POLICY web_chat_widget_select ON ludy_kernel.web_chat_widget
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS web_chat_widget_insert ON ludy_kernel.web_chat_widget;
CREATE POLICY web_chat_widget_insert ON ludy_kernel.web_chat_widget
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND web_chat_widget.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND web_chat_widget.updated_by = (SELECT ludy_kernel.ctx_user_id())
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = web_chat_widget.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS web_chat_widget_update ON ludy_kernel.web_chat_widget;
CREATE POLICY web_chat_widget_update ON ludy_kernel.web_chat_widget
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = web_chat_widget.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = web_chat_widget.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS web_chat_widget_delete ON ludy_kernel.web_chat_widget;
CREATE POLICY web_chat_widget_delete ON ludy_kernel.web_chat_widget
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = web_chat_widget.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

-- ============================================================================
-- 2. ludy_kernel.web_chat_session (MACHINERY: definer-only visitor sessions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_kernel.web_chat_session (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  widget_id uuid NOT NULL,
  conversation_id uuid NULL,
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[a-f0-9]{64}$'),
  source_kind text NOT NULL DEFAULT 'external' CHECK (source_kind IN ('bio_page', 'landing_page', 'external')),
  source_slug text NULL CHECK (source_slug IS NULL OR pg_catalog.char_length(source_slug) BETWEEN 1 AND 80),
  origin_host text NULL CHECK (origin_host IS NULL OR pg_catalog.char_length(origin_host) BETWEEN 1 AND 253),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'expired')),
  visitor_read_seq bigint NOT NULL DEFAULT 0 CHECK (visitor_read_seq >= 0),
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  consent_version text NULL CHECK (consent_version IS NULL OR pg_catalog.char_length(consent_version) <= 64),
  consented_at timestamptz NULL,
  last_seen_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT web_chat_session_widget_fk
    FOREIGN KEY (org_id, widget_id) REFERENCES ludy_kernel.web_chat_widget (org_id, id) ON DELETE CASCADE,
  CONSTRAINT web_chat_session_conversation_fk
    FOREIGN KEY (org_id, conversation_id) REFERENCES ludy_kernel.conversation (org_id, id) ON DELETE SET NULL (conversation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS web_chat_session_token_sha256_uq
  ON ludy_kernel.web_chat_session (token_sha256);

CREATE INDEX IF NOT EXISTS web_chat_session_org_widget_recent_idx
  ON ludy_kernel.web_chat_session (org_id, widget_id, created_at DESC);

CREATE INDEX IF NOT EXISTS web_chat_session_org_conv_idx
  ON ludy_kernel.web_chat_session (org_id, conversation_id)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS web_chat_session_org_widget_expires_idx
  ON ludy_kernel.web_chat_session (org_id, widget_id, expires_at ASC);

ALTER TABLE ludy_kernel.web_chat_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE ludy_kernel.web_chat_session FORCE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_kernel.web_chat_session');
REVOKE ALL ON TABLE ludy_kernel.web_chat_session FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_kernel.web_chat_session FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_kernel.web_chat_session FROM authenticated';
  END IF;
END $$;

-- ============================================================================
-- 3. Per-page live chat toggles on ludy_social.bio_page & ludy_social.landing_page
-- ============================================================================
-- migration-lint: cross-module #12307 add per-page web_chat_enabled toggle on bio_page
ALTER TABLE ludy_social.bio_page
  ADD COLUMN IF NOT EXISTS web_chat_enabled boolean NOT NULL DEFAULT true;

-- migration-lint: cross-module #12307 add per-page web_chat_enabled toggle on landing_page
ALTER TABLE ludy_social.landing_page
  ADD COLUMN IF NOT EXISTS web_chat_enabled boolean NOT NULL DEFAULT true;

-- ============================================================================
-- 4. Restate ludy_social.public_page_org, bio_page_view, landing_page_view
-- ============================================================================
-- migration-lint: cross-module #12307 extend ludy_social.public_page_org with kind = 'web_chat' gated by org_app_on('social')
CREATE OR REPLACE FUNCTION ludy_social.public_page_org(p_kind text, p_key text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_kind = 'review_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.review_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now();
    RETURN v_org;
  ELSIF p_kind = 'report_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.report_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now();
    RETURN v_org;
  ELSIF p_kind = 'short_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9]{10,16}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.short_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE l.code = p_key;
    RETURN v_org;
  ELSIF p_kind = 'bio' THEN
    IF p_key IS NULL OR p_key !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.bio_page b
    JOIN ludy_kernel.tenant t
      ON t.org_id = b.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE b.slug = p_key
      AND b.published;
    RETURN v_org;
  ELSIF p_kind = 'landing_page' THEN
    IF p_key IS NULL OR p_key !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.landing_page p
    JOIN ludy_kernel.tenant t
      ON t.org_id = p.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE p.slug = p_key
      AND p.status = 'published';
    RETURN v_org;
  ELSIF p_kind = 'web_chat' THEN
    IF p_key IS NULL OR p_key !~ '^wc_[a-f0-9]{32}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_kernel.web_chat_widget w
    JOIN ludy_kernel.tenant t
      ON t.org_id = w.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE w.widget_key = p_key
      AND w.enabled;
    RETURN v_org;
  ELSIF p_kind = 'calendar_feed' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_social.calendar_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'social')
    WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND f.revoked_at IS NULL;
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown social public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

-- migration-lint: cross-module #12307 restated ludy_social.public_page_org EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.public_page_org(text, text) FROM PUBLIC;
-- migration-lint: cross-module #12307 restated ludy_social.public_page_org EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE ANY (ARRAY['ludy\_%', 'crove\_%']) AND rolname <> current_user LOOP
    -- migration-lint: cross-module #12307 restated ludy_social.public_page_org EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12307 restated ludy_social.public_page_org EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.public_page_org(text, text) TO ludy_app;

-- migration-lint: cross-module #12307 restate ludy_social.bio_page_view to expose webChatWidgetKey when page & org widget are enabled
CREATE OR REPLACE FUNCTION ludy_social.bio_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.bio_page;
  v_web_chat_widget_key text := NULL;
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
  IF v_page.web_chat_enabled THEN
    SELECT w.widget_key INTO v_web_chat_widget_key
    FROM ludy_kernel.web_chat_widget w
    WHERE w.org_id = v_page.org_id
      AND w.enabled
      AND w.show_on_bio_page
    ORDER BY w.created_at ASC, w.id ASC
    LIMIT 1;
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
    'inquiryEnabled', v_page.inquiry_enabled,
    'webChatWidgetKey', v_web_chat_widget_key
  );
END $$;

-- migration-lint: cross-module #12307 restated ludy_social.bio_page_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12307 restated ludy_social.bio_page_view EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12307 restated ludy_social.bio_page_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12307 restated ludy_social.bio_page_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_view(text) TO ludy_app;

-- migration-lint: cross-module #12307 restate ludy_social.landing_page_view to expose webChatWidgetKey while preserving email opt-in check
CREATE OR REPLACE FUNCTION ludy_social.landing_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_org_name text;
  v_email_opt_in boolean := false;
  v_web_chat_widget_key text := NULL;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE p.slug = p_slug
    AND p.status = 'published';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_page.org_id;

  v_email_opt_in := v_page.email_sequence_id IS NOT NULL
    AND ludy_kernel.org_app_on(v_page.org_id, 'email')
    AND EXISTS (
      SELECT 1
      FROM ludy_email.sequence s
      JOIN ludy_email.topic tp
        ON tp.org_id = s.org_id
       AND tp.id = s.topic_id
      WHERE s.org_id = v_page.org_id
        AND s.id = v_page.email_sequence_id
        AND s.status = 'active'
        AND s.approved_content_hash IS NOT NULL
        AND s.approved_by IS NOT NULL
        AND s.approved_at IS NOT NULL
        AND tp.archived_at IS NULL
    );

  IF v_page.web_chat_enabled THEN
    SELECT w.widget_key INTO v_web_chat_widget_key
    FROM ludy_kernel.web_chat_widget w
    WHERE w.org_id = v_page.org_id
      AND w.enabled
      AND w.show_on_landing_pages
    ORDER BY w.created_at ASC, w.id ASC
    LIMIT 1;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'pageId', v_page.id,
    'pageUpdatedAt', pg_catalog.to_char(v_page.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'slug', v_page.slug,
    'title', v_page.title,
    'orgName', v_org_name,
    'headline', v_page.headline,
    'subheadline', v_page.subheadline,
    'heroFileId', v_page.hero_file_id,
    'accent', v_page.accent,
    'benefits', v_page.benefits,
    'offerTitle', v_page.offer_title,
    'offerHighlight', v_page.offer_highlight,
    'offerNote', v_page.offer_note,
    'faqs', v_page.faqs,
    'ctaLabel', v_page.cta_label,
    'thankYouMessage', v_page.thank_you_message,
    'formFields', v_page.form_fields,
    'emailOptInEnabled', v_email_opt_in,
    'emailConsentLabel', v_page.email_consent_label,
    'webChatWidgetKey', v_web_chat_widget_key
  );
END $$;

-- migration-lint: cross-module #12307 restated ludy_social.landing_page_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12307 restated ludy_social.landing_page_view EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12307 restated ludy_social.landing_page_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12307 restated ludy_social.landing_page_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_view(text) TO ludy_app;

-- ============================================================================
-- 5. Five public definers (ludy_app only) for website live chat widget
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_widget_public_config(p_widget_key text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_org_name text;
  v_online boolean := false;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$' THEN
    RETURN NULL;
  END IF;
  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_widget.org_id;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    LEFT JOIN ludy_kernel.member_availability a
      ON a.org_id = m.org_id
     AND a.user_id = m.user_id
    WHERE m.org_id = v_widget.org_id
      AND m.role IN ('owner', 'admin', 'member')
      AND (
        m.role IN ('owner', 'admin')
        OR (
          EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            JOIN ludy_kernel.role_permission rp ON rp.role_key = ra.role_key
            WHERE ra.org_id = m.org_id
              AND ra.user_id = m.user_id
              AND ra.legal_entity_id IS NULL
              AND rp.permission = 'kernel.conversation.direct.read'
          )
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            JOIN ludy_kernel.role_permission rp ON rp.role_key = ra.role_key
            WHERE ra.org_id = m.org_id
              AND ra.user_id = m.user_id
              AND ra.legal_entity_id IS NULL
              AND rp.permission = 'kernel.conversation.direct.write'
          )
          AND (
            NOT EXISTS (
              SELECT 1 FROM ludy_kernel.channel_access ca
              WHERE ca.org_id = m.org_id AND ca.user_id = m.user_id
            )
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.channel_access ca
              JOIN ludy_kernel.channel_connection cc
                ON cc.org_id = ca.org_id
               AND cc.id = ca.channel_connection_id
              WHERE ca.org_id = m.org_id
                AND ca.user_id = m.user_id
                AND cc.provider = 'web_chat'
                AND cc.status = 'active'
            )
          )
        )
      )
      AND (
        a.user_id IS NULL
        OR a.status = 'available'
        OR (a.until IS NOT NULL AND a.until <= pg_catalog.now())
      )
  ) INTO v_online;

  RETURN pg_catalog.jsonb_build_object(
    'widgetKey', v_widget.widget_key,
    'title', v_widget.title,
    'greeting', v_widget.greeting,
    'offlineMessage', v_widget.offline_message,
    'accent', v_widget.accent,
    'locale', v_widget.locale,
    'requireContactInfo', v_widget.require_contact_info,
    'allowedOrigins', pg_catalog.to_jsonb(v_widget.allowed_origins),
    'orgName', v_org_name,
    'online', v_online
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_widget_public_config(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_widget_public_config(text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_widget_public_config(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_session_create(
  p_widget_key text,
  p_token_sha256 text,
  p_source_kind text,
  p_source_slug text,
  p_origin_host text,
  p_expires_at timestamptz
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_slug text := nullif(pg_catalog.btrim(coalesce(p_source_slug, '')), '');
  v_host text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_origin_host, ''))), '');
  v_id uuid;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$' THEN
    RETURN NULL;
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$'
     OR p_source_kind IS NULL OR p_source_kind NOT IN ('bio_page', 'landing_page', 'external')
     OR (v_slug IS NOT NULL AND pg_catalog.char_length(v_slug) > 80)
     OR (v_host IS NOT NULL AND pg_catalog.char_length(v_host) > 253)
     OR p_expires_at IS NULL
     OR p_expires_at <= v_now
     OR p_expires_at > v_now + interval '30 days' THEN
    RAISE EXCEPTION 'invalid web chat session' USING ERRCODE = '22023';
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_kernel.web_chat_session_create:' OPERATOR(pg_catalog.||) v_widget.id::text, 0)
  );
  -- Bounded cleanup of expired sessions for this widget so the table stays bounded over long org lifetimes.
  DELETE FROM ludy_kernel.web_chat_session s
  WHERE (s.org_id, s.id) IN (
    SELECT ex.org_id, ex.id
    FROM ludy_kernel.web_chat_session ex
    WHERE ex.org_id = v_widget.org_id
      AND ex.widget_id = v_widget.id
      AND ex.expires_at < v_now
    ORDER BY ex.expires_at ASC
    LIMIT 50
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM (
      SELECT 1
      FROM ludy_kernel.web_chat_session s
      WHERE s.org_id = v_widget.org_id
        AND s.widget_id = v_widget.id
        AND s.created_at > v_now - interval '1 hour'
      LIMIT 201
    ) q
  ) >= 200 THEN
    RAISE EXCEPTION 'web chat session limit reached' USING ERRCODE = '54000';
  END IF;

  INSERT INTO ludy_kernel.web_chat_session (
    org_id, widget_id, token_sha256, source_kind, source_slug, origin_host, status, last_seen_at, expires_at
  )
  VALUES (
    v_widget.org_id, v_widget.id, p_token_sha256, p_source_kind, v_slug, v_host, 'active', v_now, p_expires_at
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_session_create(text, text, text, text, text, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_session_create(text, text, text, text, text, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_session_create(text, text, text, text, text, timestamptz) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_message_enqueue(
  p_widget_key text,
  p_token_sha256 text,
  p_message_text text,
  p_visitor_name text,
  p_visitor_email text,
  p_visitor_phone text,
  p_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_message text := pg_catalog.btrim(coalesce(p_message_text, ''));
  v_name text := nullif(pg_catalog.btrim(coalesce(p_visitor_name, '')), '');
  v_email text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_visitor_email, ''))), '');
  v_phone text := nullif(pg_catalog.btrim(coalesce(p_visitor_phone, '')), '');
  v_consent text := nullif(pg_catalog.btrim(coalesce(p_consent_version, '')), '');
  v_bucket text;
  v_client_msg_id uuid := ludy_kernel.uuid_v7();
  v_body bytea;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.char_length(v_message) NOT BETWEEN 1 AND 2000
     OR (v_name IS NOT NULL AND pg_catalog.char_length(v_name) > 100)
     OR (v_email IS NOT NULL AND pg_catalog.char_length(v_email) > 254)
     OR (v_phone IS NOT NULL AND (pg_catalog.char_length(v_phone) NOT BETWEEN 6 AND 30 OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_consent IS NOT NULL AND pg_catalog.char_length(v_consent) > 64) THEN
    RAISE EXCEPTION 'invalid web chat message' USING ERRCODE = '22023';
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.* INTO v_session
  FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_widget.org_id
    AND s.widget_id = v_widget.id
    AND s.token_sha256 = p_token_sha256
    AND s.status = 'active'
    AND s.expires_at > v_now
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF (v_name IS NOT NULL OR v_email IS NOT NULL OR v_phone IS NOT NULL) AND v_consent IS NULL THEN
    RAISE EXCEPTION 'web chat contact consent required' USING ERRCODE = '22023';
  END IF;

  IF v_widget.require_contact_info AND v_session.message_count = 0 THEN
    IF v_name IS NULL OR (v_email IS NULL AND v_phone IS NULL) OR v_consent IS NULL THEN
      RAISE EXCEPTION 'web chat contact info required' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_session.message_count >= 200 THEN
    RAISE EXCEPTION 'web chat session limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_widget.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'web_chat' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'web_chat' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'web chat backlog full' USING ERRCODE = '54000';
  END IF;

  UPDATE ludy_kernel.web_chat_session
  SET message_count = message_count + 1,
      consent_version = COALESCE(consent_version, v_consent),
      consented_at = COALESCE(consented_at, CASE WHEN v_consent IS NOT NULL THEN v_now ELSE NULL END),
      last_seen_at = v_now,
      updated_at = v_now,
      expires_at = GREATEST(expires_at, v_now + interval '7 days')
  WHERE org_id = v_session.org_id
    AND id = v_session.id;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'orgId', v_widget.org_id,
      'widgetId', v_widget.id,
      'sessionId', v_session.id,
      'clientMessageId', v_client_msg_id,
      'sourceKind', v_session.source_kind,
      'sourceSlug', v_session.source_slug,
      'originHost', v_session.origin_host,
      'message', v_message,
      'visitorName', v_name,
      'visitorEmail', v_email,
      'visitorPhone', v_phone,
      'consentVersion', v_consent,
      'sentAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('web_chat', v_bucket, v_body);

  RETURN v_client_msg_id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_messages_poll(
  p_widget_key text,
  p_token_sha256 text,
  p_after_seq bigint
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_after bigint := GREATEST(coalesce(p_after_seq, 0), 0);
  v_conv_id uuid;
  v_messages jsonb := '[]'::jsonb;
  v_has_more boolean := false;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.* INTO v_session
  FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_widget.org_id
    AND s.widget_id = v_widget.id
    AND s.token_sha256 = p_token_sha256
    AND s.status = 'active'
    AND s.expires_at > v_now;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_conv_id := NULL;
  IF v_session.conversation_id IS NOT NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.id = v_session.conversation_id;
  END IF;
  IF v_conv_id IS NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.kind = 'direct'
      AND c.external_thread_id = 'web_chat:' OPERATOR(pg_catalog.||) v_session.id::text
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1;
  END IF;

  IF v_session.conversation_id IS DISTINCT FROM v_conv_id
     OR v_session.last_seen_at < v_now - interval '60 seconds' THEN
    UPDATE ludy_kernel.web_chat_session
    SET conversation_id = v_conv_id,
        last_seen_at = v_now,
        updated_at = v_now
    WHERE org_id = v_session.org_id
      AND id = v_session.id;
  END IF;

  IF v_conv_id IS NOT NULL THEN
    WITH raw_rows AS (
      SELECT
        m.seq,
        m.direction,
        coalesce(m.body, '') AS body,
        pg_catalog.to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at,
        CASE
          WHEN m.direction = 'out' AND m.seq <= v_session.visitor_read_seq THEN 'read'
          WHEN m.direction = 'out' THEN coalesce(m.send_state, 'sent')
          ELSE 'sent'
        END AS delivery_state,
        CASE
          WHEN m.external_message_id LIKE 'wc-msg:%' THEN pg_catalog.substr(m.external_message_id, 8)
          ELSE NULL
        END AS client_message_id
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = v_session.org_id
        AND m.conversation_id = v_conv_id
        AND m.seq > v_after
        AND m.hidden_at IS NULL
        AND m.platform_removed_at IS NULL
        AND m.direction IN ('in', 'out')
      ORDER BY m.seq ASC
      LIMIT 51
    ),
    bounded AS (
      SELECT seq, direction, body, sent_at, delivery_state, client_message_id
      FROM raw_rows
      ORDER BY seq ASC
      LIMIT 50
    )
    SELECT
      coalesce(
        (SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'seq', b.seq,
            'direction', b.direction,
            'body', b.body,
            'sentAt', b.sent_at,
            'deliveryState', b.delivery_state,
            'clientMessageId', b.client_message_id
          ) ORDER BY b.seq ASC
        ) FROM bounded b),
        '[]'::jsonb
      ),
      (SELECT pg_catalog.count(*) > 50 FROM raw_rows)
    INTO v_messages, v_has_more;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_session.status,
    'visitorReadSeq', v_session.visitor_read_seq,
    'hasMore', v_has_more,
    'messages', v_messages
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_session_mark_read(
  p_widget_key text,
  p_token_sha256 text,
  p_read_seq bigint
)
RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_conv_id uuid;
  v_max_seq bigint := 0;
  v_next bigint;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;
  IF p_read_seq IS NULL OR p_read_seq < 0 THEN
    RAISE EXCEPTION 'invalid read seq' USING ERRCODE = '22023';
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.* INTO v_session
  FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_widget.org_id
    AND s.widget_id = v_widget.id
    AND s.token_sha256 = p_token_sha256
    AND s.status = 'active'
    AND s.expires_at > v_now
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_conv_id := NULL;
  IF v_session.conversation_id IS NOT NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.id = v_session.conversation_id;
  END IF;
  IF v_conv_id IS NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.kind = 'direct'
      AND c.external_thread_id = 'web_chat:' OPERATOR(pg_catalog.||) v_session.id::text
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1;
  END IF;

  IF v_conv_id IS NOT NULL THEN
    SELECT coalesce(c.last_seq, 0) INTO v_max_seq
    FROM ludy_kernel.conversation c
    WHERE c.org_id = v_session.org_id
      AND c.id = v_conv_id;
  END IF;

  v_next := GREATEST(v_session.visitor_read_seq, LEAST(p_read_seq, v_max_seq));

  UPDATE ludy_kernel.web_chat_session
  SET conversation_id = v_conv_id,
      visitor_read_seq = v_next,
      last_seen_at = v_now,
      updated_at = v_now
  WHERE org_id = v_session.org_id
    AND id = v_session.id;

  RETURN v_next;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_session_mark_read(text, text, bigint) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_session_mark_read(text, text, bigint) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_session_mark_read(text, text, bigint) TO ludy_app;

-- ============================================================================
-- 6. PDPL erasure definer (ludy_tenant only): erase web_chat_session rows
--    belonging to erased conversations (system or org owner/admin only)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_sessions_erase_for_conversations(p_conversation_ids uuid[])
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text;
  v_user uuid;
  v_deleted integer := 0;
BEGIN
  IF v_ctx IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'WEB_CHAT_SESSION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  v_actor := v_ctx ->> 'actor';
  IF v_actor = 'system' THEN
    NULL;
  ELSIF v_actor = 'user' AND (v_ctx ->> 'kind') IS NULL THEN
    v_user := ludy_kernel.ctx_user_id();
    IF v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = v_org
        AND m.user_id = v_user
        AND m.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'WEB_CHAT_SESSION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'WEB_CHAT_SESSION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_conversation_ids IS NULL OR pg_catalog.cardinality(p_conversation_ids) = 0 THEN
    RETURN 0;
  END IF;

  DELETE FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_org
    AND (
      s.conversation_id = ANY (p_conversation_ids)
      OR s.id IN (
        SELECT pg_catalog.substr(c.external_thread_id, 10)::uuid
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = c.org_id
         AND ch.id = c.channel_connection_id
         AND ch.provider = 'web_chat'
        WHERE c.org_id = v_org
          AND c.id = ANY (p_conversation_ids)
          AND c.external_thread_id ~ '^web_chat:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      )
    );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[]) TO ludy_tenant;

-- ============================================================================
-- 7. Defense-in-depth trigger on ludy_kernel.conversation for web_chat
--    (mirrors bio_inquiry_guard: sender_unverified = true, human-only party link)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_web_chat_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_is_web_chat boolean;
  v_ctx jsonb;
  v_pid int;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.sender_unverified = true
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.channel_connection_id IS NOT DISTINCT FROM OLD.channel_connection_id
     AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
     AND NEW.party_linked_by IS NOT DISTINCT FROM OLD.party_linked_by THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.channel_connection ch
    WHERE ch.org_id = NEW.org_id
      AND ch.id = NEW.channel_connection_id
      AND ch.provider = 'web_chat'
  ) INTO v_is_web_chat;

  IF NOT COALESCE(v_is_web_chat, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.sender_unverified := true;
    NEW.party_id := NULL;
    NEW.party_linked_by := NULL;
    RETURN NEW;
  END IF;

  IF NEW.sender_unverified IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'WEB_CHAT_SENDER_UNVERIFIED_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF NEW.party_id IS NOT NULL
     AND (
       NEW.party_id IS DISTINCT FROM OLD.party_id
       OR NEW.party_linked_by IS DISTINCT FROM OLD.party_linked_by
       OR NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
     ) THEN
    v_ctx := ludy_kernel.ctx_verified();
    IF v_ctx IS NULL THEN
      v_pid := pg_catalog.pg_backend_pid();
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
         )
         OR NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles r
           WHERE r.rolname = SESSION_USER
             AND (
               r.rolsuper
               OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
             )
         ) THEN
        RAISE EXCEPTION 'WEB_CHAT_PARTY_LINK_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF v_ctx ->> 'actor' IS DISTINCT FROM 'user'
         OR (v_ctx ->> 'org')::uuid IS DISTINCT FROM OLD.org_id
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR (v_ctx ->> 'kind') IS NOT NULL
         OR NEW.party_linked_by IS DISTINCT FROM 'person' THEN
        RAISE EXCEPTION 'WEB_CHAT_PARTY_LINK_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_web_chat_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_web_chat_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS c_web_chat_guard ON ludy_kernel.conversation;
CREATE TRIGGER c_web_chat_guard
  BEFORE INSERT OR UPDATE ON ludy_kernel.conversation
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_web_chat_guard();
ALTER TABLE ludy_kernel.conversation ENABLE ALWAYS TRIGGER c_web_chat_guard;

-- ============================================================================
-- 8. Extend CHECK constraints for web_chat on routing rules & CRM sales orders
-- ============================================================================
ALTER TABLE ludy_kernel.conversation_routing_rule
  DROP CONSTRAINT IF EXISTS conversation_routing_rule_channel_provider_check;
ALTER TABLE ludy_kernel.conversation_routing_rule
  ADD CONSTRAINT conversation_routing_rule_channel_provider_check CHECK (
    channel_provider IS NULL
    OR channel_provider IN (
      'sandbox',
      'facebook_page',
      'instagram',
      'threads',
      'zalo_oa',
      'whatsapp',
      'telegram',
      'youtube',
      'google_business',
      'tiktok_shop',
      'email',
      'bio_inquiry',
      'landing_page',
      'web_chat'
    )
  );

-- migration-lint: cross-module #12307 extend ludy_crm.sales_order.source_channel CHECK to include web_chat
ALTER TABLE ludy_crm.sales_order
  DROP CONSTRAINT IF EXISTS sales_order_source_channel_check;
-- migration-lint: cross-module #12307 re-add ludy_crm.sales_order.source_channel CHECK including web_chat
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_source_channel_check CHECK (
    source_channel IS NULL
    OR source_channel IN (
      'zalo_oa',
      'facebook_page',
      'instagram',
      'whatsapp',
      'telegram',
      'threads',
      'youtube',
      'google_business',
      'tiktok_shop',
      'email',
      'bio_inquiry',
      'web_chat',
      'sandbox'
    )
  );

-- ============================================================================
-- 9. Restate ludy_kernel.org_purge(integer) whole to include web_chat_session
--    and web_chat_widget ahead of conversation & channel_connection (#12307).
-- ============================================================================
-- migration-lint: cross-module #12307 org_purge restates the full cross-module table list from 20270606190000_ludy_projects_site_logs.sql to delete ludy_kernel.web_chat_session and ludy_kernel.web_chat_widget ahead of conversation and channel_connection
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
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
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
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.landing_page_submission', 'ludy_social.landing_page',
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
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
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
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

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

-- migration-lint: cross-module #12307 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12307 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12307 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12307 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
