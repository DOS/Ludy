-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up hardening for campaign landing pages (Refs #12258, follow-up to #12224):
--   1. Create definer-only ludy_social.landing_page_slug_tombstone (pre-registered in Step 0 #14541)
--      with RLS, zero runtime grants, and agent_write_guard to permanently reserve slugs that
--      were actually published across deletion, rename, and org purge.
--   2. Backfill tombstones for any already-published rows in ludy_social.landing_page.
--   3. Restate ludy_email.subscription_guard() so unrelated metadata updates (such as welcome_sent_at)
--      succeed when status and latest_event_id are unchanged while a DOI opt_in event is pending.
--   4. Restate ludy_social.landing_page_subscription_sync() and trigger zz_landing_page_subscription_sync:
--      - ignore scope = 'followup' suppressions (ms.scope <> 'followup'), matching #12254 / #12178;
--      - fire on UPDATE OF status, latest_event_id so DOI confirmation for already-subscribed contacts
--        enrolls ONLY the specific submission matching the confirmed opt_in_token.consent_event_id.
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

-- migration-lint: cross-module #12258 install agent_write_guard on ludy_social.landing_page_slug_tombstone to satisfy agents.db.test.ts
SELECT ludy_kernel.agent_write_guard_install('ludy_social.landing_page_slug_tombstone');

-- Backfill currently-published slugs, then historically-published slugs proven by audit_event
-- (never inferring from published_at IS NOT NULL alone, which could reserve a renamed unpublished draft slug).
INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
SELECT lp.org_id,
       lp.slug,
       lp.id,
       COALESCE(lp.published_at, pg_catalog.now()),
       NULL,
       pg_catalog.now()
  FROM ludy_social.landing_page lp
 WHERE lp.status = 'published'
ON CONFLICT (slug) DO NOTHING;

-- migration-lint: cross-module #12258 backfill tombstones from social.landing_page.publish/update audit_event history so only slugs actually published are reserved
INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
SELECT ae.org_id,
       ae.detail->>'slug' AS slug,
       CASE
         WHEN (ae.detail->>'page_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN (ae.detail->>'page_id')::uuid
         ELSE NULL
       END AS page_id,
       ae.occurred_at,
       pg_catalog.now(),
       pg_catalog.now()
  FROM ludy_kernel.audit_event ae
 WHERE ae.outcome = 'ok'
   AND (
     (ae.command = 'social.landing_page.publish' AND ae.detail->>'publish' = 'true')
     OR (ae.command = 'social.landing_page.update' AND ae.detail->>'status' = 'published')
   )
   AND (ae.detail->>'slug') ~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$'
 ORDER BY ae.occurred_at ASC
ON CONFLICT (slug) DO NOTHING;

-- ============================================================================
-- 2. Trigger guard reserving actually-published slugs atomically across orgs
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
    -- Only reserve slugs that were actually published (OLD.status = 'published'), or refresh retired_at
    -- on a tombstone already created when this slug was published earlier. Never reserve an unpublished draft rename.
    IF OLD.status = 'published' THEN
      INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
      VALUES (OLD.org_id, OLD.slug, OLD.id, COALESCE(OLD.published_at, v_now), v_now, v_now)
      ON CONFLICT (slug) DO UPDATE
        SET page_id = EXCLUDED.page_id,
            published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
            retired_at = v_now
        WHERE ludy_social.landing_page_slug_tombstone.org_id = EXCLUDED.org_id;
    ELSE
      UPDATE ludy_social.landing_page_slug_tombstone
         SET retired_at = COALESCE(retired_at, v_now)
       WHERE slug = OLD.slug
         AND org_id = OLD.org_id;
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

  -- Retire the previous slug when a currently-published page is renamed or unpublished.
  IF TG_OP = 'UPDATE' AND OLD.status = 'published'
     AND (OLD.slug IS DISTINCT FROM NEW.slug OR NEW.status <> 'published') THEN
    INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
    VALUES (OLD.org_id, OLD.slug, OLD.id, COALESCE(OLD.published_at, v_now), v_now, v_now)
    ON CONFLICT (slug) DO UPDATE
      SET page_id = EXCLUDED.page_id,
          published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
          retired_at = v_now
      WHERE ludy_social.landing_page_slug_tombstone.org_id = EXCLUDED.org_id;
  END IF;

  -- Record or reactivate reservation ONLY when NEW.status = 'published'.
  -- Renaming an unpublished draft (even if the page was previously published under another slug) must not reserve the new slug.
  IF NEW.status = 'published' THEN
    INSERT INTO ludy_social.landing_page_slug_tombstone (org_id, slug, page_id, published_at, retired_at, created_at)
    VALUES (NEW.org_id, NEW.slug, NEW.id, COALESCE(NEW.published_at, v_now), NULL, v_now)
    ON CONFLICT (slug) DO UPDATE
      SET page_id = EXCLUDED.page_id,
          published_at = GREATEST(ludy_social.landing_page_slug_tombstone.published_at, EXCLUDED.published_at),
          retired_at = NULL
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
-- AFTER INSERT OR UPDATE OR DELETE so PostgreSQL evaluates RLS WITH CHECK (42501) before ORG_ID_IMMUTABLE / tombstone checks run.
CREATE TRIGGER a_landing_page_slug_guard
  AFTER INSERT OR UPDATE OF slug, status, published_at, org_id OR DELETE ON ludy_social.landing_page
  FOR EACH ROW EXECUTE FUNCTION ludy_social.landing_page_slug_guard();

-- ============================================================================
-- 3. Restate ludy_email.subscription_guard() allowing non-status/non-event updates
-- ============================================================================
-- migration-lint: cross-module #12258 allow unrelated subscription updates (e.g. welcome_sent_at) when status and latest_event_id are unchanged so a pending DOI opt_in event on an already-subscribed contact does not block welcome enqueue
CREATE OR REPLACE FUNCTION ludy_email.subscription_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_latest_id uuid;
  v_action text;
  v_basis text;
  v_expected text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.contact_point_id IS DISTINCT FROM OLD.contact_point_id
       OR NEW.topic_id IS DISTINCT FROM OLD.topic_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'SUBSCRIPTION_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.latest_event_id IS NOT DISTINCT FROM OLD.latest_event_id THEN
      RAISE EXCEPTION 'SUBSCRIPTION_EVENT_REQUIRED' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.latest_event_id IS NOT DISTINCT FROM OLD.latest_event_id THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT ce.id, ce.action, ce.basis INTO v_latest_id, v_action, v_basis
    FROM ludy_email.consent_event ce
   WHERE ce.org_id = NEW.org_id
     AND ce.contact_point_id = NEW.contact_point_id
     AND ce.topic_id = NEW.topic_id
   ORDER BY ce.created_at DESC, ce.id DESC
   LIMIT 1;
  IF NOT FOUND OR v_latest_id IS DISTINCT FROM NEW.latest_event_id THEN
    RAISE EXCEPTION 'SUBSCRIPTION_EVENT_REQUIRED' USING ERRCODE = '23514';
  END IF;

  v_expected := CASE
    WHEN v_action = 'opt_out' THEN 'unsubscribed'
    WHEN v_action = 'confirm' THEN 'subscribed'
    WHEN v_action = 'opt_in' AND v_basis = 'double_opt_in' THEN 'pending'
    WHEN v_action = 'opt_in' THEN 'subscribed'
    ELSE NULL
  END;

  IF NEW.status IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'SUBSCRIPTION_STATUS_MISMATCH' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

-- migration-lint: cross-module #12258 keep subscription_guard execute matrix locked down
REVOKE ALL ON FUNCTION ludy_email.subscription_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 4. Restate ludy_social.landing_page_subscription_sync() for followup scope & exact DOI confirm
-- ============================================================================
-- migration-lint: cross-module #12258 landing_page_subscription_sync ignores scope = 'followup' suppressions and enrolls only the exact landing page submission confirmed via opt_in_token.consent_event_id when an already-subscribed contact confirms DOI
CREATE OR REPLACE FUNCTION ludy_social.landing_page_subscription_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cur_status text;
  v_email_norm text;
  v_confirmed_event_id uuid := NULL;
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
    SELECT ot.consent_event_id
      INTO v_confirmed_event_id
      FROM ludy_email.consent_event ce
      LEFT JOIN ludy_email.opt_in_token ot
        ON ot.org_id = ce.org_id
       AND ot.contact_point_id = ce.contact_point_id
       AND ot.topic_id = ce.topic_id
       AND ot.consumed_at IS NOT NULL
       AND ot.id = CASE
         WHEN (ce.evidence->>'tokenId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN (ce.evidence->>'tokenId')::uuid
         ELSE NULL
       END
     WHERE ce.org_id = NEW.org_id
       AND ce.id = NEW.latest_event_id
       AND ce.contact_point_id = NEW.contact_point_id
       AND ce.topic_id = NEW.topic_id
       AND ce.action = 'confirm'
       AND ce.basis = 'double_opt_in';
    IF v_confirmed_event_id IS NULL THEN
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
            AND (v_confirmed_event_id IS NULL OR ce.id = v_confirmed_event_id)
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
