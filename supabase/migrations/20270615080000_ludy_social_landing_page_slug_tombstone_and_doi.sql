-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up hardening for campaign landing pages (Refs #12258, follow-up to #12224):
--   1. Create definer-only ludy_social.landing_page_slug_tombstone (pre-registered in Step 0 #14541)
--      to permanently reserve once-published landing page slugs across deletion, rename, and org purge
--      so another tenant cannot reclaim a previously published /p/<slug> URL.
--   2. Backfill tombstones for any already-published rows in ludy_social.landing_page.
--   3. Restate ludy_social.landing_page_subscription_sync() and trigger zz_landing_page_subscription_sync:
--      - ignore scope = 'followup' suppressions (ms.scope <> 'followup'), matching #12254 / #12178;
--      - fire on UPDATE OF status, latest_event_id so DOI confirmation for already-subscribed contacts
--        (where status remains 'subscribed' while latest_event_id advances to a confirm/double_opt_in event)
--        enrolls and links pending landing page submissions cleanly.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Definer-only slug tombstone / reservation table
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_social.landing_page_slug_tombstone (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id),
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$'),
  page_id uuid,
  published_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS landing_page_slug_tombstone_slug_uq
  ON ludy_social.landing_page_slug_tombstone (slug);

CREATE INDEX IF NOT EXISTS landing_page_slug_tombstone_org_idx
  ON ludy_social.landing_page_slug_tombstone (org_id, published_at DESC);

ALTER TABLE ludy_social.landing_page_slug_tombstone ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE ludy_social.landing_page_slug_tombstone FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_social.landing_page_slug_tombstone FROM %I', v_role);
  END LOOP;
END $$;

INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, created_at)
SELECT lp.org_id, lp.slug, lp.id, lp.published_at, pg_catalog.now()
  FROM ludy_social.landing_page lp
 WHERE lp.published_at IS NOT NULL
ON CONFLICT (slug) DO NOTHING;

-- ============================================================================
-- 2. Trigger guard reserving once-published slugs atomically across orgs
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_social.landing_page_slug_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_owner_org uuid;
  v_lock_a text;
  v_lock_b text;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_social.landing_page_slug:' || OLD.slug, 0)
    );
    IF OLD.published_at IS NOT NULL OR OLD.status = 'published' THEN
      INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
      VALUES (OLD.org_id, OLD.slug, OLD.id, COALESCE(OLD.published_at, v_now), v_now, v_now)
      ON CONFLICT (slug) DO UPDATE
        SET page_id = EXCLUDED.page_id,
            published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
            retired_at = v_now
        WHERE ludy_social.landing_page_slug_tombstone.org_id = EXCLUDED.org_id;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'ORG_ID_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Lock involved slugs in ascending order so concurrent cross-renames never deadlock.
  IF TG_OP = 'UPDATE' AND OLD.slug IS DISTINCT FROM NEW.slug THEN
    v_lock_a := LEAST(OLD.slug, NEW.slug);
    v_lock_b := GREATEST(OLD.slug, NEW.slug);
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_social.landing_page_slug:' || v_lock_a, 0)
    );
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_social.landing_page_slug:' || v_lock_b, 0)
    );
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_social.landing_page_slug:' || NEW.slug, 0)
    );
  END IF;

  -- Block any org from claiming or renaming to a slug reserved by another org.
  SELECT t.org_id
    INTO v_owner_org
    FROM ludy_social.landing_page_slug_tombstone t
   WHERE t.slug = NEW.slug;
  IF v_owner_org IS NOT NULL AND v_owner_org <> NEW.org_id THEN
    RAISE EXCEPTION 'LANDING_PAGE_SLUG_TAKEN'
      USING ERRCODE = '23505', CONSTRAINT = 'landing_page_slug_tombstone_slug_uq';
  END IF;

  -- Preserve the previous slug permanently when a once-published page is renamed.
  IF TG_OP = 'UPDATE' AND OLD.slug IS DISTINCT FROM NEW.slug
     AND (OLD.published_at IS NOT NULL OR OLD.status = 'published') THEN
    INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
    VALUES (OLD.org_id, OLD.slug, OLD.id, COALESCE(OLD.published_at, v_now), v_now, v_now)
    ON CONFLICT (slug) DO UPDATE
      SET page_id = EXCLUDED.page_id,
          published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
          retired_at = v_now
      WHERE ludy_social.landing_page_slug_tombstone.org_id = EXCLUDED.org_id;
  END IF;

  -- Record or refresh reservation when a page is published or has published_at set.
  IF NEW.status = 'published' OR NEW.published_at IS NOT NULL THEN
    INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
    VALUES (
      NEW.org_id,
      NEW.slug,
      NEW.id,
      COALESCE(NEW.published_at, v_now),
      CASE WHEN NEW.status = 'published' THEN NULL ELSE v_now END,
      v_now
    )
    ON CONFLICT (slug) DO UPDATE
      SET page_id = EXCLUDED.page_id,
          published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
          retired_at = CASE WHEN NEW.status = 'published' THEN NULL ELSE v_now END
      WHERE ludy_social.landing_page_slug_tombstone.org_id = EXCLUDED.org_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'LANDING_PAGE_SLUG_TAKEN'
        USING ERRCODE = '23505', CONSTRAINT = 'landing_page_slug_tombstone_slug_uq';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_slug_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_slug_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_landing_page_slug_guard ON ludy_social.landing_page;
CREATE TRIGGER a_landing_page_slug_guard
  BEFORE INSERT OR UPDATE OF slug, status, published_at OR DELETE ON ludy_social.landing_page
  FOR EACH ROW EXECUTE FUNCTION ludy_social.landing_page_slug_guard();

-- ============================================================================
-- 3. Restate ludy_social.landing_page_subscription_sync() for followup scope & DOI confirm
-- ============================================================================
-- migration-lint: cross-module #12258 landing_page_subscription_sync ignores scope = 'followup' suppressions and enrolls pending landing page submissions when an already-subscribed contact confirms DOI (status stays 'subscribed', latest_event_id advances to confirm/double_opt_in)
CREATE OR REPLACE FUNCTION ludy_social.landing_page_subscription_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cur_status text;
  v_email_norm text;
  v_now timestamptz := pg_catalog.now();
  v_rec record;
  v_enrollment_id uuid;
BEGIN
  IF NEW.status <> 'subscribed' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'subscribed' THEN
    IF NEW.latest_event_id IS NOT DISTINCT FROM OLD.latest_event_id
       OR NEW.latest_event_id IS NULL THEN
      RETURN NEW;
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_email.consent_event ce
       WHERE ce.org_id = NEW.org_id
         AND ce.id = NEW.latest_event_id
         AND ce.contact_point_id = NEW.contact_point_id
         AND ce.topic_id = NEW.topic_id
         AND ce.action = 'confirm'
         AND ce.basis = 'double_opt_in'
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT s.status
    INTO v_cur_status
    FROM ludy_email.subscription s
   WHERE s.org_id = NEW.org_id
     AND s.id = NEW.id;
  IF v_cur_status IS DISTINCT FROM 'subscribed' THEN
    RETURN NEW;
  END IF;

  IF NOT ludy_kernel.org_app_on(NEW.org_id, 'email')
     OR NOT ludy_kernel.org_app_on(NEW.org_id, 'social') THEN
    RETURN NEW;
  END IF;

  SELECT cp.value_norm
    INTO v_email_norm
    FROM ludy_kernel.contact_point cp
   WHERE cp.org_id = NEW.org_id
     AND cp.id = NEW.contact_point_id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
     AND cp.value_norm IS NOT NULL;
  IF v_email_norm IS NULL THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = NEW.org_id
       AND ms.to_hash = ludy_kernel.mail_address_hash(v_email_norm)
       AND ms.scope <> 'followup'
       AND ms.lifted_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  FOR v_rec IN
    SELECT sub.id AS submission_id,
           seq.id AS sequence_id,
           st.delay_hours AS first_delay_hours
      FROM ludy_social.landing_page_submission sub
      JOIN ludy_social.landing_page lp
        ON lp.org_id = sub.org_id
       AND lp.id = sub.page_id
      JOIN ludy_email.sequence seq
        ON seq.org_id = sub.org_id
       AND seq.id = COALESCE(sub.email_sequence_id, lp.email_sequence_id)
      JOIN LATERAL (
        SELECT ss.delay_hours
          FROM ludy_email.sequence_step ss
         WHERE ss.org_id = seq.org_id
           AND ss.sequence_id = seq.id
         ORDER BY ss.step_order ASC
         LIMIT 1
      ) st ON true
     WHERE sub.org_id = NEW.org_id
       AND sub.email_contact_point_id = NEW.contact_point_id
       AND sub.email_marketing_consent = true
       AND sub.email_enrollment_id IS NULL
       AND seq.topic_id = NEW.topic_id
       AND seq.status = 'active'
       AND seq.approved_content_hash IS NOT NULL
       AND seq.approved_by IS NOT NULL
       AND seq.approved_at IS NOT NULL
       AND EXISTS (
         SELECT 1
           FROM ludy_email.consent_event ce
          WHERE ce.org_id = sub.org_id
            AND ce.contact_point_id = NEW.contact_point_id
            AND ce.topic_id = NEW.topic_id
            AND ce.evidence->>'messageId' = sub.id::text
       )
  LOOP
    INSERT INTO ludy_email.sequence_enrollment (
      org_id,
      sequence_id,
      contact_point_id,
      status,
      current_step,
      next_send_at,
      enrolled_at,
      completed_at,
      stopped_at,
      updated_at
    )
    VALUES (
      NEW.org_id,
      v_rec.sequence_id,
      NEW.contact_point_id,
      'active',
      0,
      v_now + pg_catalog.make_interval(hours => v_rec.first_delay_hours),
      v_now,
      NULL,
      NULL,
      v_now
    )
    ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING;

    SELECT e.id
      INTO v_enrollment_id
      FROM ludy_email.sequence_enrollment e
     WHERE e.org_id = NEW.org_id
       AND e.sequence_id = v_rec.sequence_id
       AND e.contact_point_id = NEW.contact_point_id
       AND e.status = 'active'
     LIMIT 1;

    IF v_enrollment_id IS NOT NULL THEN
      UPDATE ludy_social.landing_page_submission
         SET email_enrollment_id = v_enrollment_id
       WHERE org_id = NEW.org_id
         AND id = v_rec.submission_id
         AND email_enrollment_id IS NULL;
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_subscription_sync()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module #12258 drop/recreate idempotent deferred constraint trigger on ludy_email.subscription for landing page DOI sync
DROP TRIGGER IF EXISTS zz_landing_page_subscription_sync ON ludy_email.subscription;
-- migration-lint: cross-module #12258 attach deferred constraint trigger on ludy_email.subscription firing on status or latest_event_id updates
CREATE CONSTRAINT TRIGGER zz_landing_page_subscription_sync
  AFTER INSERT OR UPDATE OF status, latest_event_id ON ludy_email.subscription
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_social.landing_page_subscription_sync();
