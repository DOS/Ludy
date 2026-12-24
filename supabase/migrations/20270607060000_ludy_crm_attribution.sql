-- SPDX-License-Identifier: AGPL-3.0-only
-- Cross-Channel Attribution & UTM-to-Revenue Funnel Report (issue #12390, Wave F4):
--   - ludy_crm.attribution_touch: tenant-scoped first/last touch attribution per contact (party)
--     and immutable deal-creation attribution snapshots (`deal_id IS NOT NULL`).
--   - First-touch & deal-snapshot immutability BEFORE UPDATE trigger (permitting PDPL erasure
--     scrubbing of UTM/source_ref_id columns under `ludy.pdpl_erase`).
--   - Nullable `attribution jsonb` columns on `ludy_crm.booking` and `ludy_kernel.conversation`
--     for zero-setup UTM capture prior to contact/deal confirmation.
--   - Restates four existing public definers with identical signatures & EXECUTE matrices
--     (`ludy_crm.booking_request`, `ludy_social.bio_page_inquiry_submit`,
--     `ludy_kernel.web_chat_message_enqueue`, `ludy_email.signup_form_submit`) to read the
--     optional transaction-local `ludy.public_utm` JSON setting.
--   - Restates `ludy_kernel.org_purge(integer)` verbatim from 20270607050000_ludy_kernel_web_chat_widget.sql
--     deleting `ludy_crm.attribution_touch` ahead of `ludy_crm.deal`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.attribution_touch
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.attribution_touch (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  party_id uuid NOT NULL,
  deal_id uuid,
  touch_role text NOT NULL CHECK (touch_role IN ('first', 'last')),
  source_kind text NOT NULL CHECK (source_kind IN (
    'landing_page',
    'bio_page',
    'web_chat',
    'email_campaign',
    'booking',
    'meta_ads',
    'social_inbox',
    'direct'
  )),
  source_ref_id text CHECK (source_ref_id IS NULL OR pg_catalog.char_length(source_ref_id) <= 120),
  utm_source text CHECK (utm_source IS NULL OR pg_catalog.char_length(utm_source) <= 120),
  utm_medium text CHECK (utm_medium IS NULL OR pg_catalog.char_length(utm_medium) <= 120),
  utm_campaign text CHECK (utm_campaign IS NULL OR pg_catalog.char_length(utm_campaign) <= 120),
  utm_content text CHECK (utm_content IS NULL OR pg_catalog.char_length(utm_content) <= 120),
  referrer_host text CHECK (referrer_host IS NULL OR pg_catalog.char_length(referrer_host) <= 253),
  touched_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT attribution_touch_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id),
  CONSTRAINT attribution_touch_deal_fk FOREIGN KEY (org_id, deal_id) REFERENCES ludy_crm.deal (org_id, id) ON DELETE CASCADE
);

-- One first-touch and one last-touch row per contact (deal_id IS NULL).
CREATE UNIQUE INDEX IF NOT EXISTS attribution_touch_party_role_uq
  ON ludy_crm.attribution_touch (org_id, party_id, touch_role)
  WHERE deal_id IS NULL;

-- One first-touch and one last-touch immutable snapshot per deal (deal_id IS NOT NULL).
CREATE UNIQUE INDEX IF NOT EXISTS attribution_touch_deal_role_uq
  ON ludy_crm.attribution_touch (org_id, deal_id, touch_role)
  WHERE deal_id IS NOT NULL;

-- Required composite query indexes for bounded funnel & party lookups.
CREATE INDEX IF NOT EXISTS attribution_touch_org_party_touched_idx
  ON ludy_crm.attribution_touch (org_id, party_id, touched_at DESC);

CREATE INDEX IF NOT EXISTS attribution_touch_org_source_touched_idx
  ON ludy_crm.attribution_touch (org_id, source_kind, touched_at DESC);

CREATE INDEX IF NOT EXISTS attribution_touch_org_deal_idx
  ON ludy_crm.attribution_touch (org_id, deal_id)
  WHERE deal_id IS NOT NULL;

-- Enforce immutability of first-touch rows and deal-creation snapshots on UPDATE,
-- while permitting no-op updates and PDPL erasure scrubbing of UTM/source_ref_id columns.
CREATE OR REPLACE FUNCTION ludy_crm.attribution_touch_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_pdpl_org text := nullif(pg_catalog.current_setting('ludy.pdpl_erase', true), '');
  v_is_pdpl_scrub boolean := false;
BEGIN
  IF OLD.touch_role = 'first' OR OLD.deal_id IS NOT NULL THEN
    -- Allow pure no-op updates (e.g., timestamp touch without mutating attribution facts).
    IF NEW.org_id IS NOT DISTINCT FROM OLD.org_id
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
       AND NEW.deal_id IS NOT DISTINCT FROM OLD.deal_id
       AND NEW.touch_role IS NOT DISTINCT FROM OLD.touch_role
       AND NEW.source_kind IS NOT DISTINCT FROM OLD.source_kind
       AND NEW.source_ref_id IS NOT DISTINCT FROM OLD.source_ref_id
       AND NEW.utm_source IS NOT DISTINCT FROM OLD.utm_source
       AND NEW.utm_medium IS NOT DISTINCT FROM OLD.utm_medium
       AND NEW.utm_campaign IS NOT DISTINCT FROM OLD.utm_campaign
       AND NEW.utm_content IS NOT DISTINCT FROM OLD.utm_content
       AND NEW.referrer_host IS NOT DISTINCT FROM OLD.referrer_host
       AND NEW.touched_at IS NOT DISTINCT FROM OLD.touched_at THEN
      RETURN NEW;
    END IF;

    -- Allow PDPL erasure scrubbing of optional reference/UTM fields to NULL while preserving structural keys.
    v_is_pdpl_scrub :=
      v_pdpl_org = OLD.org_id::text
      AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
      AND NEW.id IS NOT DISTINCT FROM OLD.id
      AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
      AND NEW.deal_id IS NOT DISTINCT FROM OLD.deal_id
      AND NEW.touch_role IS NOT DISTINCT FROM OLD.touch_role
      AND NEW.source_kind IS NOT DISTINCT FROM OLD.source_kind
      AND NEW.touched_at IS NOT DISTINCT FROM OLD.touched_at
      AND NEW.source_ref_id IS NULL
      AND NEW.utm_source IS NULL
      AND NEW.utm_medium IS NULL
      AND NEW.utm_campaign IS NULL
      AND NEW.utm_content IS NULL
      AND NEW.referrer_host IS NULL;

    IF v_is_pdpl_scrub THEN
      RETURN NEW;
    END IF;

    IF OLD.deal_id IS NOT NULL THEN
      RAISE EXCEPTION 'ATTRIBUTION_DEAL_SNAPSHOT_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'ATTRIBUTION_FIRST_TOUCH_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Never allow mutating a last-touch row into a first-touch row or re-binding its org/party/deal.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.deal_id IS DISTINCT FROM OLD.deal_id
     OR NEW.touch_role IS DISTINCT FROM OLD.touch_role THEN
    RAISE EXCEPTION 'ATTRIBUTION_TOUCH_IDENTITY_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.attribution_touch_immutable_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.attribution_touch_immutable_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_attribution_touch_immutable_guard ON ludy_crm.attribution_touch;
CREATE TRIGGER a_attribution_touch_immutable_guard
  BEFORE UPDATE ON ludy_crm.attribution_touch
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.attribution_touch_immutable_guard();

-- migration-lint: cross-module #12390 apply standard tenant RLS and agent_write_guard to ludy_crm.attribution_touch
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.attribution_touch');

-- ============================================================================
-- 2. Nullable attribution jsonb on ludy_crm.booking & ludy_kernel.conversation
-- ============================================================================
ALTER TABLE ludy_crm.booking
  ADD COLUMN IF NOT EXISTS attribution jsonb
    CHECK (attribution IS NULL OR pg_catalog.jsonb_typeof(attribution) = 'object');

-- migration-lint: cross-module #12390 add internal attribution jsonb column on ludy_kernel.conversation for UTM retention prior to contact linking
ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS attribution jsonb
    CHECK (attribution IS NULL OR pg_catalog.jsonb_typeof(attribution) = 'object');

-- migration-lint: cross-module #12390 grant column-level UPDATE on ludy_kernel.conversation.attribution to ludy_tenant
GRANT UPDATE (attribution) ON ludy_kernel.conversation TO ludy_tenant;

-- ============================================================================
-- 3. Restate ludy_crm.booking_request (identical signature & grants) to store
--    optional sanitized UTM payload from transaction-local ludy.public_utm GUC.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.booking_request(
  p_org text,
  p_type text,
  p_starts_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_time_zone text,
  p_token_sha256 bytea
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_email text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, '')));
  v_phone text := nullif(pg_catalog.btrim(coalesce(p_phone, '')), '');
  v_note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_id uuid;
  v_event uuid;
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_attribution jsonb := NULL;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR pg_catalog.length(v_email) > 254
     OR (v_phone IS NOT NULL AND pg_catalog.length(v_phone) NOT BETWEEN 3 AND 30) OR (v_note IS NOT NULL AND pg_catalog.length(v_note) > 1000)
     OR p_time_zone IS NULL OR pg_catalog.length(p_time_zone) NOT BETWEEN 1 AND 64 OR p_starts_at IS NULL
     OR p_token_sha256 IS NULL OR pg_catalog.length(p_token_sha256) <> 32 THEN
    RAISE EXCEPTION 'invalid booking request' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  IF p_starts_at < pg_catalog.now() + pg_catalog.make_interval(mins => v_type.min_notice_min)
     OR p_starts_at > pg_catalog.now() + pg_catalog.make_interval(days => v_type.horizon_days) THEN
    RAISE EXCEPTION 'this time is no longer offered' USING ERRCODE = '55000';
  END IF;
  -- Requests of one type are counted one at a time, so the cap holds against requests sent together.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_crm.booking_request:' OPERATOR(pg_catalog.||) v_type.id::text, 0));
  IF (SELECT pg_catalog.count(*) FROM ludy_crm.booking bk WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'booking request limit reached' USING ERRCODE = '54000';
  END IF;

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
        IF v_utm_source IS NOT NULL OR v_utm_medium IS NOT NULL OR v_utm_campaign IS NOT NULL OR v_utm_content IS NOT NULL OR v_referrer_host IS NOT NULL THEN
          v_attribution := pg_catalog.jsonb_build_object(
            'utmSource', v_utm_source,
            'utmMedium', v_utm_medium,
            'utmCampaign', v_utm_campaign,
            'utmContent', v_utm_content,
            'referrerHost', v_referrer_host
          );
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_attribution := NULL;
    END;
  END IF;

  INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, visitor_name, email, phone, note, time_zone, request_token_sha256, attribution)
  VALUES (v_org, v_type.id, p_starts_at, p_starts_at + pg_catalog.make_interval(mins => v_type.duration_min), v_name, v_email, v_phone, v_note, p_time_zone, p_token_sha256, v_attribution)
  RETURNING id INTO v_id;
  -- migration-lint: cross-module #12390 booking_request emits outbox event for booking confirmation worker
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_org, 'crm.booking.requested', pg_catalog.jsonb_build_object('booking_id', v_id), 'system')
  RETURNING id INTO v_event;
  -- migration-lint: cross-module #12390 booking_request enqueues outbox_pending notification
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_org, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) TO ludy_app;

-- ============================================================================
-- 4. Restate ludy_social.bio_page_inquiry_submit (identical signature & grants)
--    to forward optional sanitized UTM fields from ludy.public_utm GUC.
-- ============================================================================
-- migration-lint: cross-module #12390 restate bio_page_inquiry_submit to attach sanitized UTM attribution to pending notice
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
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100
     OR pg_catalog.length(v_phone) NOT BETWEEN 6 AND 30
     OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6
     OR pg_catalog.length(v_message) NOT BETWEEN 1 AND 2000
     OR pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64 THEN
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

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_utm_source := NULL;
      v_utm_medium := NULL;
      v_utm_campaign := NULL;
      v_utm_content := NULL;
      v_referrer_host := NULL;
    END;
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
      'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'referrerHost', v_referrer_host
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('bio_inquiry', v_bucket, v_body);

  RETURN v_id;
END $$;

-- migration-lint: cross-module #12390 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM PUBLIC;
-- migration-lint: cross-module #12390 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12390 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12390 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) TO ludy_app;

-- ============================================================================
-- 5. Restate ludy_kernel.web_chat_message_enqueue (identical signature & grants)
--    to forward optional sanitized UTM fields from ludy.public_utm GUC.
-- ============================================================================
-- migration-lint: cross-module #12390 restate web_chat_message_enqueue to attach sanitized UTM attribution to pending notice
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
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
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

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_utm_source := NULL;
      v_utm_medium := NULL;
      v_utm_campaign := NULL;
      v_utm_content := NULL;
      v_referrer_host := NULL;
    END;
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
      'sentAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'referrerHost', v_referrer_host
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('web_chat', v_bucket, v_body);

  RETURN v_client_msg_id;
END $$;

-- migration-lint: cross-module #12390 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM PUBLIC;
-- migration-lint: cross-module #12390 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12390 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12390 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_email.signup_form_submit (identical signature & grants) to
--    record email_campaign attribution touches when CRM is enabled for the org.
-- ============================================================================
-- migration-lint: cross-module #12390 restate signup_form_submit to capture email_campaign UTM attribution into ludy_crm.attribution_touch
CREATE OR REPLACE FUNCTION ludy_email.signup_form_submit(
  p_slug text,
  p_email text,
  p_name text,
  p_token_sha256 text,
  p_meta_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_form record;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_name text := NULLIF(pg_catalog.btrim(COALESCE(p_name, '')), '');
  v_raw_phone text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_phone', true), '')), '');
  v_raw_company text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_company', true), '')), '');
  v_phone text := NULL;
  v_phone_norm text := NULL;
  v_company text := NULL;
  v_company_party_id uuid := NULL;
  v_hash text;
  v_suppressed boolean := false;
  v_liftable_marketing_suppressed boolean := false;
  v_party_id uuid;
  v_is_new_party boolean := false;
  v_party_kind text;
  v_party_phone text;
  v_party_company_id uuid;
  v_existing_company_id uuid := NULL;
  v_lock_id uuid;
  v_cp_id uuid;
  v_existing_status text;
  v_welcome_sent_at timestamptz;
  v_welcome_eligible boolean := false;
  v_event_id uuid;
  v_sub_id uuid;
  v_token_id uuid;
  v_msg_id uuid;
  v_msg_hdr text;
  v_expires_at timestamptz;
  v_source text;
  v_version text;
  v_expected_form_version text;
  v_actual_form_version text;
  v_evidence jsonb;
  v_now timestamptz := pg_catalog.now();
  v_token_ts timestamptz;
  v_slug_org_id uuid;
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT f.org_id INTO v_slug_org_id
    FROM ludy_email.signup_form f
   WHERE f.slug = p_slug;
  IF v_slug_org_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || v_slug_org_id::text, 0)
    );
  END IF;

  SELECT f.org_id, f.id, f.slug, f.title, f.description, f.topic_id, f.consent_text, f.consent_text_version, f.double_opt_in,
         f.collect_phone, f.collect_company,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text, tp.welcome_template_id
    INTO v_form
    FROM ludy_email.signup_form f
    JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
    JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
   WHERE f.slug = p_slug
     AND f.enabled
     AND ludy_kernel.org_app_on(t.org_id, 'email')
     FOR SHARE OF f, tp;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_form_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_form_version', true), '');
  IF v_expected_form_version IS NOT NULL THEN
    v_actual_form_version := pg_catalog.left(
      pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(v_form.org_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.slug, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.title, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(COALESCE(v_form.description, ''), 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_id::text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.preference_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text_version, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(CASE WHEN v_form.double_opt_in THEN '1' ELSE '0' END, 'UTF8')
        ),
        'hex'
      ),
      32
    );
    IF v_actual_form_version IS DISTINCT FROM v_expected_form_version THEN
      RAISE EXCEPTION 'SIGNUP_FORM_VERSION_CHANGED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF v_name IS NOT NULL THEN
    v_name := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_name, '[[:cntrl:]]+', ' ', 'g')), '');
  END IF;
  IF v_name IS NOT NULL AND v_name ~ '^[=+\-@]' THEN
    v_name := '''' || pg_catalog.left(v_name, 199);
  ELSIF v_name IS NOT NULL AND pg_catalog.length(v_name) > 200 THEN
    v_name := pg_catalog.left(v_name, 200);
  END IF;

  IF v_form.collect_phone AND v_raw_phone IS NOT NULL THEN
    v_phone := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_phone, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_phone IS NOT NULL THEN
      IF pg_catalog.length(v_phone) NOT BETWEEN 6 AND 40
         OR v_phone !~ '^[+0-9() .-]+$'
         OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6 THEN
        RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
      END IF;
      v_phone_norm := pg_catalog.lower(pg_catalog.btrim(v_phone));
    END IF;
  END IF;

  IF v_form.collect_company AND v_raw_company IS NOT NULL THEN
    v_company := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_company, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_company IS NOT NULL AND v_company ~ '^[=+\-@]' THEN
      v_company := '''' || pg_catalog.left(v_company, 119);
    ELSIF v_company IS NOT NULL AND pg_catalog.length(v_company) > 120 THEN
      v_company := pg_catalog.left(v_company, 120);
    END IF;
  END IF;

  IF p_token_sha256 IS NOT NULL AND p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF p_meta_hash IS NOT NULL AND p_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.concat('ludy_email.signup_email:', v_form.org_id::text, ':', v_email), 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_email.signup_form:' OPERATOR(pg_catalog.||) v_form.id::text, 0));
  v_source := 'form_id:' || v_form.id::text;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_form.org_id
       AND ce.source IN (v_source, 'form:' || v_form.slug)
       AND ce.created_at > v_now - interval '1 hour'
  ) >= 120 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT cp.id, cp.party_id
    INTO v_cp_id, v_party_id
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
   WHERE cp.org_id = v_form.org_id
     AND cp.kind = 'email'
     AND cp.value_norm = v_email
     AND cp.erased_at IS NULL
     AND p.duplicate_of IS NULL
   ORDER BY cp.created_at ASC, cp.id ASC
   LIMIT 1;

  IF v_party_id IS NULL THEN
    SELECT p.id
      INTO v_party_id
      FROM ludy_kernel.party p
     WHERE p.org_id = v_form.org_id
       AND p.duplicate_of IS NULL
       AND p.erased_at IS NULL
       AND p.email IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT 1;
  END IF;

  IF v_company IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_email.signup_company:' || v_form.org_id::text || ':' || pg_catalog.lower(v_company), 0)
    );
    SELECT co.id
      INTO v_existing_company_id
      FROM ludy_kernel.party co
     WHERE co.org_id = v_form.org_id
       AND co.kind = 'organization'
       AND co.duplicate_of IS NULL
       AND co.erased_at IS NULL
       AND pg_catalog.lower(pg_catalog.btrim(co.name)) = pg_catalog.lower(v_company)
     ORDER BY co.created_at ASC, co.id ASC
     LIMIT 1;
  END IF;

  FOR v_lock_id IN
    SELECT DISTINCT x.id
      FROM pg_catalog.unnest(ARRAY[v_party_id, v_existing_company_id]::uuid[]) AS x(id)
     WHERE x.id IS NOT NULL
     ORDER BY x.id ASC
  LOOP
    IF v_lock_id = v_party_id THEN
      SELECT p.kind, p.phone, p.company_id
        INTO v_party_kind, v_party_phone, v_party_company_id
        FROM ludy_kernel.party p
       WHERE p.org_id = v_form.org_id
         AND p.id = v_lock_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL
         FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        v_cp_id := NULL;
        v_party_id := NULL;
      END IF;
    ELSE
      SELECT co.id
        INTO v_existing_company_id
        FROM ludy_kernel.party co
       WHERE co.org_id = v_form.org_id
         AND co.id = v_lock_id
         AND co.kind = 'organization'
         AND co.duplicate_of IS NULL
         AND co.erased_at IS NULL
         FOR SHARE;
      IF NOT FOUND THEN
        v_existing_company_id := NULL;
      END IF;
    END IF;
  END LOOP;

  IF v_cp_id IS NOT NULL THEN
    SELECT cp.id
      INTO v_cp_id
      FROM ludy_kernel.contact_point cp
     WHERE cp.org_id = v_form.org_id
       AND cp.id = v_cp_id
       AND cp.erased_at IS NULL
       FOR UPDATE;
    IF NOT FOUND THEN
      v_cp_id := NULL;
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_form.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.scope <> 'followup'
       AND ms.lifted_at IS NULL
       AND (
         ms.scope = 'all'
         OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
       )
  ) INTO v_suppressed;

  IF v_suppressed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  IF NOT v_form.double_opt_in AND EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', false,
      'sendConfirmation', false
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
       AND ms.reason IN ('complaint', 'unsubscribe_all')
  ) INTO v_liftable_marketing_suppressed;

  IF v_cp_id IS NULL THEN
    IF v_party_id IS NULL THEN
      v_is_new_party := true;
      IF v_company IS NOT NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      v_party_id := ludy_kernel.uuid_v7();
      INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, company_id, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, v_party_id, 'person', COALESCE(v_name, 'Người đăng ký'), v_email, v_phone, v_company_party_id, 'external', v_now, v_now);
      v_party_kind := 'person';
      v_party_phone := v_phone;
      v_party_company_id := v_company_party_id;
    END IF;

    v_cp_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_party_id, 'email', v_email, 'external', v_now, v_now);
  END IF;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.opt_in_token ot
     WHERE ot.org_id = v_form.org_id
       AND ot.contact_point_id = v_cp_id
       AND ot.topic_id = v_form.topic_id
       AND ot.created_at > v_now - interval '1 hour'
  ) >= 5 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT s.id, s.status, s.welcome_sent_at INTO v_sub_id, v_existing_status, v_welcome_sent_at
    FROM ludy_email.subscription s
   WHERE s.org_id = v_form.org_id
     AND s.contact_point_id = v_cp_id
     AND s.topic_id = v_form.topic_id
   FOR UPDATE;

  IF v_existing_status = 'subscribed' AND NOT (v_form.double_opt_in AND v_liftable_marketing_suppressed) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  IF v_is_new_party THEN
    IF v_phone_norm IS NOT NULL THEN
      INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
    END IF;
  ELSIF NOT v_form.double_opt_in THEN
    IF (v_phone IS NOT NULL AND v_party_phone IS NULL)
       OR (v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL) THEN
      IF v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      UPDATE ludy_kernel.party p
         SET phone = COALESCE(p.phone, v_phone),
             company_id = CASE WHEN p.kind = 'person' THEN COALESCE(p.company_id, v_company_party_id) ELSE p.company_id END,
             updated_at = v_now
       WHERE p.org_id = v_form.org_id
         AND p.id = v_party_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL;

      IF v_phone_norm IS NOT NULL AND v_party_phone IS NULL AND NOT EXISTS (
        SELECT 1
          FROM ludy_kernel.contact_point cp_phone
         WHERE cp_phone.org_id = v_form.org_id
           AND cp_phone.party_id = v_party_id
           AND cp_phone.kind = 'phone'
           AND cp_phone.value_norm = v_phone_norm
           AND cp_phone.erased_at IS NULL
      ) THEN
        INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
        VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
      END IF;
    END IF;
  END IF;

  -- Record email_campaign attribution touch for new or directly opted-in parties when CRM is active (#12390).
  IF v_party_id IS NOT NULL AND (v_is_new_party OR NOT v_form.double_opt_in) AND ludy_kernel.org_app_on(v_form.org_id, 'crm') THEN
    IF v_utm_raw IS NOT NULL THEN
      BEGIN
        v_utm_json := v_utm_raw::jsonb;
        IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
          v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
          IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
            v_referrer_host := NULL;
          END IF;
        END IF;
      EXCEPTION WHEN others THEN
        v_utm_source := NULL;
        v_utm_medium := NULL;
        v_utm_campaign := NULL;
        v_utm_content := NULL;
        v_referrer_host := NULL;
      END;
    END IF;

    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      touched_at, created_at, updated_at
    ) VALUES (
      v_form.org_id, v_party_id, 'first', 'email_campaign', pg_catalog.left('form:' || v_form.slug, 120),
      v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_referrer_host,
      v_now, v_now, v_now
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL DO NOTHING;

    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      touched_at, created_at, updated_at
    ) VALUES (
      v_form.org_id, v_party_id, 'last', 'email_campaign', pg_catalog.left('form:' || v_form.slug, 120),
      v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_referrer_host,
      v_now, v_now, v_now
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL DO UPDATE
      SET source_kind = EXCLUDED.source_kind,
          source_ref_id = EXCLUDED.source_ref_id,
          utm_source = EXCLUDED.utm_source,
          utm_medium = EXCLUDED.utm_medium,
          utm_campaign = EXCLUDED.utm_campaign,
          utm_content = EXCLUDED.utm_content,
          referrer_host = EXCLUDED.referrer_host,
          touched_at = EXCLUDED.touched_at,
          updated_at = EXCLUDED.updated_at;
  END IF;

  v_version := ludy_email.normalize_consent_text_version(v_form.org_id, v_form.consent_text_version);
  v_evidence := pg_catalog.jsonb_build_object('consentTextVersion', v_version);
  IF p_meta_hash IS NOT NULL THEN
    v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', p_meta_hash);
  END IF;

  IF v_form.double_opt_in THEN
    IF p_token_sha256 IS NULL THEN
      RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
    END IF;

    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'double_opt_in', v_source, v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'pending', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at;

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = v_form.org_id
       AND contact_point_id = v_cp_id
       AND topic_id = v_form.topic_id
       AND consumed_at IS NULL;

    v_token_ts := pg_catalog.clock_timestamp();
    v_expires_at := v_token_ts + interval '24 hours';
    v_token_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.opt_in_token (org_id, id, contact_point_id, topic_id, consent_event_id, to_hash, token_sha256, source, consent_text_version, expires_at, created_at)
    VALUES (v_form.org_id, v_token_id, v_cp_id, v_form.topic_id, v_event_id, v_hash, p_token_sha256, v_source, v_version, v_expires_at, v_token_ts);

    v_msg_id := ludy_kernel.uuid_v7();
    v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
    INSERT INTO ludy_kernel.mail_message (
      org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at
    ) VALUES (
      v_form.org_id, v_msg_id, 'transactional', 'email.signup.confirm', v_token_id, 'email.signup_direct_confirm',
      v_email, v_hash, 'Xác nhận đăng ký nhận email từ ' || v_form.org_name,
      pg_catalog.jsonb_build_object(
        'contactPointId', v_cp_id,
        'topicId', v_form.topic_id,
        'orgName', v_form.org_name,
        'topicName', v_form.topic_name,
        'preferenceText', v_form.preference_text,
        'formTitle', v_form.title,
        'source', v_source,
        'consentTextVersion', v_version
      ),
      v_msg_hdr, 'sending', v_now, v_now
    );

    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', true,
      'sendConfirmation', true,
      'messageId', v_msg_id,
      'messageIdHeader', v_msg_hdr,
      'orgName', v_form.org_name,
      'formTitle', v_form.title,
      'topicName', v_form.topic_name,
      'preferenceText', v_form.preference_text,
      'expiresAt', v_expires_at
    );
  END IF;

  INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'form', v_source, v_evidence, v_now)
  RETURNING id INTO v_event_id;

  INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'subscribed', v_event_id, v_now, v_now)
  ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
    SET status = EXCLUDED.status,
        latest_event_id = EXCLUDED.latest_event_id,
        updated_at = EXCLUDED.updated_at;

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_form.org_id
     AND contact_point_id = v_cp_id
     AND topic_id = v_form.topic_id
     AND consumed_at IS NULL;

  v_welcome_eligible := v_form.welcome_template_id IS NOT NULL AND v_welcome_sent_at IS NULL;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_form.org_id,
    'formId', v_form.id,
    'doubleOptIn', false,
    'sendConfirmation', false,
    'contactPointId', v_cp_id,
    'topicId', v_form.topic_id,
    'welcomeEligible', v_welcome_eligible
  );
END $$;

-- migration-lint: cross-module #12390 restated ludy_email.signup_form_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #12390 restated ludy_email.signup_form_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) TO ludy_app;

-- ============================================================================
-- 7. Restate ludy_kernel.org_purge(integer) verbatim from
--    20270607050000_ludy_kernel_web_chat_widget.sql adding
--    ludy_crm.attribution_touch ahead of ludy_crm.deal (#12390).
-- ============================================================================
-- migration-lint: cross-module #12390 org_purge restates the full cross-module table list from 20270607050000_ludy_kernel_web_chat_widget.sql to delete ludy_crm.attribution_touch ahead of ludy_crm.deal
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
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.attribution_touch', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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

-- migration-lint: cross-module #12390 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12390 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12390 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12390 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
