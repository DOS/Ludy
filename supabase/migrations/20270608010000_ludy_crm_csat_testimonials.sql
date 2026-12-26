-- SPDX-License-Identifier: AGPL-3.0-only
-- Native Post-Order and Post-Booking CSAT Collector & Verified Testimonials Social Proof Block (Issue #12508, Wave G4):
--   1. Creates tenant table `ludy_crm.customer_feedback` (256-bit base64url token stored ONLY as SHA-256 hex digest,
--      single-submission idempotency per order/booking via partial unique indexes, DB-level CHECK enforcing
--      4-5 star + explicit public_consent + submitted_at + non-erased before moderation_status='approved',
--      apply_tenant_rls, REVOKE DELETE, column-level GRANT UPDATE, RESTRICTIVE human/system INSERT/UPDATE policies,
--      and BEFORE UPDATE guard trigger `ludy_crm.customer_feedback_guard()`).
--   2. Adds `show_testimonials` (default true) and `testimonial_ids` (uuid[] max 6) to `ludy_social.landing_page`.
--   3. Extends `ludy_crm.public_page_org(text, text)` with `'feedback_link'`.
--   4. Creates `ludy_app`-only `SECURITY DEFINER` RPCs:
--      - `ludy_crm.feedback_link_view(text)`
--      - `ludy_crm.feedback_link_submit(text, smallint, text, boolean, text)`
--      - `ludy_crm.customer_portal_feedback_submit(text, text, uuid, smallint, text, boolean, text)`
--   5. Restates `ludy_crm.customer_portal_link_view(text)` preserving both #12423 fixes verbatim and adding
--      opaque XOR-masked feedback targets (zero UUIDs) + feedback status per eligible order and booking.
--   6. Creates internal `SECURITY INVOKER` helper `ludy_crm.public_verified_testimonials(uuid, integer, uuid[])`
--      and wires verified testimonials into restated `ludy_social.landing_page_view(text)`,
--      `ludy_social.bio_page_view(text)`, and `ludy_crm.booking_page(text, text, timestamptz, timestamptz)`.
--   7. Registers zero-PII wake event `'engage.csat_low_received'` in `ludy_kernel.mcp_wake_event_type`.
--   8. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270607160000_ludy_sign_member_ca_connection.sql`,
--      inserting `'ludy_crm.customer_feedback'` ahead of `'ludy_crm.booking'`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Tenant table ludy_crm.customer_feedback
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_crm.customer_feedback (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  party_id uuid NOT NULL,
  source_kind text NOT NULL CONSTRAINT customer_feedback_source_kind_chk CHECK (source_kind IN ('order', 'booking')),
  sales_order_id uuid NULL,
  booking_id uuid NULL,
  token_hash text NULL CONSTRAINT customer_feedback_token_hash_chk CHECK (token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  revoked_at timestamptz NULL,
  revoked_by uuid NULL,
  submitted_at timestamptz NULL,
  rating smallint NULL CONSTRAINT customer_feedback_rating_chk CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  comment text NULL CONSTRAINT customer_feedback_comment_chk CHECK (comment IS NULL OR pg_catalog.char_length(comment) <= 1000),
  display_name text NULL CONSTRAINT customer_feedback_display_name_chk CHECK (display_name IS NULL OR pg_catalog.char_length(display_name) <= 80),
  public_consent boolean NOT NULL DEFAULT false,
  moderation_status text NOT NULL DEFAULT 'pending' CONSTRAINT customer_feedback_moderation_status_chk CHECK (moderation_status IN ('pending', 'approved', 'hidden')),
  moderated_by uuid NULL,
  moderated_at timestamptz NULL,
  recovery_status text NOT NULL DEFAULT 'none' CONSTRAINT customer_feedback_recovery_status_chk CHECK (recovery_status IN ('none', 'open', 'resolved')),
  recovery_note text NULL CONSTRAINT customer_feedback_recovery_note_chk CHECK (recovery_note IS NULL OR pg_catalog.char_length(recovery_note) <= 1000),
  recovery_resolved_by uuid NULL,
  recovery_resolved_at timestamptz NULL,
  erased_at timestamptz NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT customer_feedback_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT customer_feedback_order_fk FOREIGN KEY (org_id, sales_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE CASCADE,
  CONSTRAINT customer_feedback_booking_fk FOREIGN KEY (org_id, booking_id) REFERENCES ludy_crm.booking (org_id, id) ON DELETE CASCADE,
  CONSTRAINT customer_feedback_source_ref_chk CHECK (
    (source_kind = 'order' AND sales_order_id IS NOT NULL AND booking_id IS NULL)
    OR (source_kind = 'booking' AND booking_id IS NOT NULL AND sales_order_id IS NULL)
  ),
  CONSTRAINT customer_feedback_token_or_submitted_chk CHECK (token_hash IS NOT NULL OR submitted_at IS NOT NULL),
  CONSTRAINT customer_feedback_submitted_rating_chk CHECK (
    (submitted_at IS NULL AND rating IS NULL AND comment IS NULL AND display_name IS NULL AND public_consent = false)
    OR (submitted_at IS NOT NULL AND (rating IS NOT NULL OR erased_at IS NOT NULL))
  ),
  CONSTRAINT customer_feedback_expiry_chk CHECK (expires_at IS NULL OR expires_at > created_at),
  CONSTRAINT customer_feedback_revoked_chk CHECK (revoked_by IS NULL OR revoked_at IS NOT NULL),
  CONSTRAINT customer_feedback_public_gate_chk CHECK (
    moderation_status <> 'approved'
    OR (submitted_at IS NOT NULL AND rating >= 4 AND public_consent = true AND erased_at IS NULL)
  ),
  CONSTRAINT customer_feedback_recovery_resolved_chk CHECK (
    recovery_resolved_by IS NULL OR (recovery_status = 'resolved' AND recovery_resolved_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_feedback_token_hash_uq
  ON ludy_crm.customer_feedback (token_hash)
  WHERE token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS customer_feedback_order_active_uq
  ON ludy_crm.customer_feedback (org_id, sales_order_id)
  WHERE sales_order_id IS NOT NULL AND (revoked_at IS NULL OR submitted_at IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS customer_feedback_booking_active_uq
  ON ludy_crm.customer_feedback (org_id, booking_id)
  WHERE booking_id IS NOT NULL AND (revoked_at IS NULL OR submitted_at IS NOT NULL);

CREATE INDEX IF NOT EXISTS customer_feedback_org_submitted_idx
  ON ludy_crm.customer_feedback (org_id, submitted_at DESC, id DESC)
  WHERE submitted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS customer_feedback_org_public_idx
  ON ludy_crm.customer_feedback (org_id, submitted_at DESC, id DESC)
  WHERE submitted_at IS NOT NULL AND rating >= 4 AND public_consent = true AND moderation_status = 'approved' AND erased_at IS NULL;

CREATE INDEX IF NOT EXISTS customer_feedback_org_recovery_idx
  ON ludy_crm.customer_feedback (org_id, submitted_at DESC, id DESC)
  WHERE submitted_at IS NOT NULL AND rating <= 3 AND recovery_status = 'open' AND erased_at IS NULL;

CREATE INDEX IF NOT EXISTS customer_feedback_order_fk_idx
  ON ludy_crm.customer_feedback (org_id, sales_order_id);

CREATE INDEX IF NOT EXISTS customer_feedback_booking_fk_idx
  ON ludy_crm.customer_feedback (org_id, booking_id);

CREATE INDEX IF NOT EXISTS customer_feedback_org_party_idx
  ON ludy_crm.customer_feedback (org_id, party_id, created_at DESC);

-- migration-lint: cross-module #12508 apply standard tenant RLS and agent_write_guard to ludy_crm.customer_feedback
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.customer_feedback');
REVOKE UPDATE, DELETE ON ludy_crm.customer_feedback FROM ludy_tenant;
GRANT UPDATE (
  updated_at,
  revoked_at,
  revoked_by,
  moderation_status,
  moderated_by,
  moderated_at,
  recovery_status,
  recovery_note,
  recovery_resolved_by,
  recovery_resolved_at,
  comment,
  display_name,
  public_consent,
  erased_at
) ON ludy_crm.customer_feedback TO ludy_tenant;

DROP POLICY IF EXISTS customer_feedback_insert ON ludy_crm.customer_feedback;
CREATE POLICY customer_feedback_insert ON ludy_crm.customer_feedback AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_feedback.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.party p
        WHERE p.org_id = customer_feedback.org_id
          AND p.id = customer_feedback.party_id
          AND p.erased_at IS NULL
          AND p.duplicate_of IS NULL
      )
      AND customer_feedback.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND customer_feedback.created_at BETWEEN pg_catalog.now() - pg_catalog.make_interval(mins => 1) AND pg_catalog.now() + pg_catalog.make_interval(mins => 1)
      AND customer_feedback.token_hash IS NOT NULL
      AND customer_feedback.revoked_at IS NULL
      AND customer_feedback.revoked_by IS NULL
      AND customer_feedback.submitted_at IS NULL
      AND customer_feedback.rating IS NULL
      AND customer_feedback.comment IS NULL
      AND customer_feedback.display_name IS NULL
      AND customer_feedback.public_consent = false
      AND customer_feedback.moderation_status = 'pending'
      AND customer_feedback.moderated_by IS NULL
      AND customer_feedback.moderated_at IS NULL
      AND customer_feedback.recovery_status = 'none'
      AND customer_feedback.recovery_note IS NULL
      AND customer_feedback.recovery_resolved_by IS NULL
      AND customer_feedback.recovery_resolved_at IS NULL
      AND customer_feedback.erased_at IS NULL
    )
  );

DROP POLICY IF EXISTS customer_feedback_update ON ludy_crm.customer_feedback;
CREATE POLICY customer_feedback_update ON ludy_crm.customer_feedback AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_feedback.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_feedback.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- Guard trigger on ludy_crm.customer_feedback: allows no-op updates (NEW IS NOT DISTINCT FROM OLD),
-- system/definer updates, owner/admin PDPL erasure (ludy.pdpl_erase GUC), and strict human transitions
-- (revoke unsubmitted link once; owner/admin moderate submitted non-erased rows; resolve 1-3 star recovery).
CREATE OR REPLACE FUNCTION ludy_crm.customer_feedback_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user_id uuid;
  v_role text;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL
     OR ludy_kernel.ctx_actor_type() = 'system'
     OR NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  -- Immutable identity and customer submission facts never change under human context.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.sales_order_id IS DISTINCT FROM OLD.sales_order_id
     OR NEW.booking_id IS DISTINCT FROM OLD.booking_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
     OR NEW.rating IS DISTINCT FROM OLD.rating THEN
    RAISE EXCEPTION 'CUSTOMER_FEEDBACK_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'feedback identity and submitted rating cannot be altered';
  END IF;

  v_user_id := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = NEW.org_id AND m.user_id = v_user_id
  LIMIT 1;

  -- PDPL erasure / free-text redaction window opened only by kernel.personal_data.erase (owner/admin).
  IF pg_catalog.current_setting('ludy.pdpl_erase', true) = NEW.org_id::text AND v_role IN ('owner', 'admin') THEN
    IF (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL)
       OR (OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL)
       OR (NEW.erased_at IS NOT NULL AND (NEW.public_consent IS TRUE OR NEW.moderation_status = 'approved')) THEN
      RAISE EXCEPTION 'CUSTOMER_FEEDBACK_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'PDPL erase cannot un-revoke or approve feedback';
    END IF;
    RETURN NEW;
  END IF;

  -- Outside PDPL erase, humans cannot alter customer-submitted text, consent, or erased_at.
  IF NEW.comment IS DISTINCT FROM OLD.comment
     OR NEW.display_name IS DISTINCT FROM OLD.display_name
     OR NEW.public_consent IS DISTINCT FROM OLD.public_consent
     OR NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    RAISE EXCEPTION 'CUSTOMER_FEEDBACK_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'customer feedback text and public consent are immutable outside PDPL erasure';
  END IF;

  -- Link revocation: once only, before submission, in revoker's own name.
  IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by THEN
    IF OLD.submitted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS DISTINCT FROM v_user_id THEN
      RAISE EXCEPTION 'CUSTOMER_FEEDBACK_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'an unsubmitted feedback link is revoked once, in the name of the revoker';
    END IF;
  END IF;

  -- Testimonial moderation: owner/admin only on submitted non-erased rows.
  IF NEW.moderation_status IS DISTINCT FROM OLD.moderation_status
     OR NEW.moderated_by IS DISTINCT FROM OLD.moderated_by
     OR NEW.moderated_at IS DISTINCT FROM OLD.moderated_at THEN
    IF v_role NOT IN ('owner', 'admin')
       OR OLD.submitted_at IS NULL
       OR OLD.erased_at IS NOT NULL
       OR NEW.moderated_by IS DISTINCT FROM v_user_id
       OR NEW.moderated_at IS NULL THEN
      RAISE EXCEPTION 'CUSTOMER_FEEDBACK_MODERATION_FORBIDDEN'
        USING ERRCODE = '42501', DETAIL = 'only owners and admins may moderate submitted non-erased customer feedback';
    END IF;
  END IF;

  -- Recovery status & note: only on submitted 1-3 star non-erased rows.
  IF NEW.recovery_status IS DISTINCT FROM OLD.recovery_status
     OR NEW.recovery_note IS DISTINCT FROM OLD.recovery_note
     OR NEW.recovery_resolved_by IS DISTINCT FROM OLD.recovery_resolved_by
     OR NEW.recovery_resolved_at IS DISTINCT FROM OLD.recovery_resolved_at THEN
    IF OLD.submitted_at IS NULL OR OLD.erased_at IS NOT NULL OR COALESCE(OLD.rating, 5) > 3 THEN
      RAISE EXCEPTION 'CUSTOMER_FEEDBACK_RECOVERY_INVALID'
        USING ERRCODE = '42501', DETAIL = 'recovery actions apply only to submitted 1-3 star non-erased feedback';
    END IF;
    IF NEW.recovery_status = 'resolved' AND (NEW.recovery_resolved_by IS DISTINCT FROM v_user_id OR NEW.recovery_resolved_at IS NULL) THEN
      RAISE EXCEPTION 'CUSTOMER_FEEDBACK_RECOVERY_INVALID'
        USING ERRCODE = '42501', DETAIL = 'resolving recovery must record the acting user and timestamp';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.customer_feedback_guard() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.customer_feedback_guard() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS customer_feedback_guard ON ludy_crm.customer_feedback;
CREATE TRIGGER customer_feedback_guard BEFORE UPDATE ON ludy_crm.customer_feedback
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.customer_feedback_guard();
ALTER TABLE ludy_crm.customer_feedback ENABLE ALWAYS TRIGGER customer_feedback_guard;

-- ---------------------------------------------------------------------------
-- 2. Verified testimonials display controls on ludy_social.landing_page
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12508 add verified testimonials toggle and optional pinned selection (max 6) on ludy_social.landing_page
ALTER TABLE ludy_social.landing_page
  ADD COLUMN IF NOT EXISTS show_testimonials boolean NOT NULL DEFAULT true;

-- migration-lint: cross-module #12508 add optional pinned verified testimonial ids array (max 6) on ludy_social.landing_page
ALTER TABLE ludy_social.landing_page
  ADD COLUMN IF NOT EXISTS testimonial_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[];

-- migration-lint: cross-module #12508 enforce max 6 pinned testimonials on ludy_social.landing_page
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page'::regclass
      AND conname = 'landing_page_testimonial_ids_max_chk'
  ) THEN
    -- migration-lint: cross-module #12508 enforce max 6 pinned testimonials on ludy_social.landing_page
    ALTER TABLE ludy_social.landing_page
      ADD CONSTRAINT landing_page_testimonial_ids_max_chk CHECK (pg_catalog.cardinality(testimonial_ids) <= 6);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Extend ludy_crm.public_page_org(text, text) with 'feedback_link'
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.public_page_org(p_kind text, p_key text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_org_slug text;
  v_type_slug text;
  v_token text;
BEGIN
  IF p_kind = 'booking_page' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) > 121 OR p_key !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$' THEN
      RETURN NULL;
    END IF;
    v_org_slug := pg_catalog.split_part(p_key, '/', 1);
    v_type_slug := pg_catalog.split_part(p_key, '/', 2);
    IF pg_catalog.length(v_org_slug) > 60 OR pg_catalog.length(v_type_slug) > 60 THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_kernel.tenant t
    JOIN ludy_crm.event_type e
      ON e.org_id = t.org_id
     AND e.slug = v_type_slug
     AND e.active
    WHERE t.slug = v_org_slug
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'crm');
    RETURN v_org;
  ELSIF p_kind = 'booking_manage' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) > 197 OR p_key !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*/[0-9a-f]{32}\.[0-9]{1,9}\.[0-9a-f]{32}$' THEN
      RETURN NULL;
    END IF;
    v_org_slug := pg_catalog.split_part(p_key, '/', 1);
    v_type_slug := pg_catalog.split_part(p_key, '/', 2);
    v_token := pg_catalog.split_part(p_key, '/', 3);
    IF pg_catalog.length(v_org_slug) > 60 OR pg_catalog.length(v_type_slug) > 60 THEN
      RETURN NULL;
    END IF;
    SELECT f.org_id INTO v_org
    FROM ludy_crm.booking_manage_find(v_org_slug, v_type_slug, v_token) f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm');
    RETURN v_org;
  ELSIF p_kind = 'booking_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.booking_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND f.revoked_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = f.org_id
          AND m.user_id = f.user_id
          AND m.role IN ('owner', 'admin', 'member')
          AND u.disabled_at IS NULL
      );
    RETURN v_org;
  ELSIF p_kind = 'quote_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.quote_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    JOIN ludy_crm.quote q
      ON q.org_id = l.org_id
     AND q.id = l.quote_id
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND q.status IN ('sent', 'accepted', 'declined');
    RETURN v_org;
  ELSIF p_kind = 'order_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.sales_order_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    JOIN ludy_crm.sales_order o
      ON o.org_id = l.org_id
     AND o.id = l.order_id
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND o.status IN ('pending_confirmation', 'confirmed', 'cancelled');
    RETURN v_org;
  ELSIF p_kind = 'customer_portal_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    WITH RECURSIVE link_row AS (
      SELECT l.org_id, l.party_id
      FROM ludy_crm.customer_portal_link l
      JOIN ludy_kernel.tenant t
        ON t.org_id = l.org_id
       AND t.status = 'active'
       AND ludy_kernel.org_app_on(t.org_id, 'crm')
      WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
        AND l.revoked_at IS NULL
        AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now())
      LIMIT 1
    ),
    party_chain(org_id, id, duplicate_of, erased_at, depth) AS (
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, 1
      FROM link_row lr
      JOIN ludy_kernel.party p
        ON p.org_id = lr.org_id
       AND p.id = lr.party_id
      WHERE p.erased_at IS NULL
      UNION ALL
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p
        ON p.org_id = pc.org_id
       AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
        AND p.erased_at IS NULL
    )
    SELECT pc.org_id INTO v_org
    FROM party_chain pc
    WHERE pc.duplicate_of IS NULL
    ORDER BY pc.depth DESC
    LIMIT 1;
    RETURN v_org;
  ELSIF p_kind = 'feedback_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    WITH RECURSIVE link_row AS (
      SELECT f.org_id, f.party_id
      FROM ludy_crm.customer_feedback f
      JOIN ludy_kernel.tenant t
        ON t.org_id = f.org_id
       AND t.status = 'active'
       AND ludy_kernel.org_app_on(t.org_id, 'crm')
      WHERE f.token_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
        AND f.erased_at IS NULL
        AND (
          f.submitted_at IS NOT NULL
          OR (f.revoked_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now()))
        )
      LIMIT 1
    ),
    party_chain(org_id, id, duplicate_of, erased_at, depth) AS (
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, 1
      FROM link_row lr
      JOIN ludy_kernel.party p
        ON p.org_id = lr.org_id
       AND p.id = lr.party_id
      WHERE p.erased_at IS NULL
      UNION ALL
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p
        ON p.org_id = pc.org_id
       AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
        AND p.erased_at IS NULL
    )
    SELECT pc.org_id INTO v_org
    FROM party_chain pc
    WHERE pc.duplicate_of IS NULL
    ORDER BY pc.depth DESC
    LIMIT 1;
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown crm public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Public CSAT feedback link & Customer Hub inline submit definers (ludy_app only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.feedback_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_row ludy_crm.customer_feedback;
  v_tenant ludy_kernel.tenant;
  v_canonical_id uuid;
  v_seller_name text;
  v_source_label text;
  v_source_date text;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  SELECT f.* INTO v_row
  FROM ludy_crm.customer_feedback f
  WHERE f.token_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_row.id IS NULL OR v_row.erased_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF v_row.submitted_at IS NULL AND (v_row.revoked_at IS NOT NULL OR (v_row.expires_at IS NOT NULL AND v_row.expires_at <= pg_catalog.now())) THEN
    RETURN NULL;
  END IF;

  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_row.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_row.org_id AND p.id = v_row.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_row.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(le.name, v_tenant.name) INTO v_seller_name
  FROM (SELECT 1) AS _one
  LEFT JOIN (
    SELECT e.name
    FROM ludy_kernel.legal_entity e
    WHERE e.org_id = v_row.org_id
    ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
    LIMIT 1
  ) le ON true;

  IF v_row.source_kind = 'order' THEN
    SELECT o.number, o.order_date::text
    INTO v_source_label, v_source_date
    FROM ludy_crm.sales_order o
    WHERE o.org_id = v_row.org_id AND o.id = v_row.sales_order_id;
  ELSE
    SELECT et.title, (b.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text
    INTO v_source_label, v_source_date
    FROM ludy_crm.booking b
    JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
    WHERE b.org_id = v_row.org_id AND b.id = v_row.booking_id;
  END IF;
  IF v_source_label IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
    'sellerName', v_seller_name,
    'sourceKind', v_row.source_kind,
    'sourceLabel', v_source_label,
    'sourceDate', v_source_date,
    'alreadySubmitted', v_row.submitted_at IS NOT NULL,
    'submittedRating', CASE WHEN v_row.submitted_at IS NOT NULL THEN v_row.rating ELSE NULL END,
    'submittedAt', CASE WHEN v_row.submitted_at IS NOT NULL
      THEN pg_catalog.to_char(v_row.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.feedback_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.feedback_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.feedback_link_view(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.feedback_link_submit(
  p_token text,
  p_rating smallint,
  p_comment text,
  p_public_consent boolean,
  p_display_name text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_row ludy_crm.customer_feedback;
  v_canonical_id uuid;
  v_comment text;
  v_display_name text;
  v_public_consent boolean;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  IF p_rating IS NULL OR p_rating < 1 OR p_rating > 5 THEN
    RAISE EXCEPTION 'INVALID_RATING' USING ERRCODE = '22023';
  END IF;

  v_comment := NULLIF(pg_catalog.btrim(COALESCE(p_comment, '')), '');
  IF v_comment IS NOT NULL AND pg_catalog.char_length(v_comment) > 1000 THEN
    RAISE EXCEPTION 'COMMENT_TOO_LONG' USING ERRCODE = '22023';
  END IF;

  v_display_name := NULLIF(pg_catalog.btrim(COALESCE(p_display_name, '')), '');
  IF v_display_name IS NOT NULL THEN
    IF pg_catalog.char_length(v_display_name) > 80
       OR v_display_name ~* '[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}'
       OR pg_catalog.char_length(pg_catalog.regexp_replace(v_display_name, '[^0-9]', '', 'g')) >= 8
       OR v_display_name ~* '(https?://|www\.)' THEN
      RAISE EXCEPTION 'INVALID_DISPLAY_NAME' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT f.* INTO v_row
  FROM ludy_crm.customer_feedback f
  JOIN ludy_kernel.tenant t
    ON t.org_id = f.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE f.token_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_row.id IS NULL OR v_row.erased_at IS NOT NULL THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_row.org_id AND p.id = v_row.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_row.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Consistent lock order: canonical party FOR KEY SHARE, then feedback row FOR UPDATE.
  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_row.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT f.* INTO v_row
  FROM ludy_crm.customer_feedback f
  WHERE f.org_id = v_row.org_id AND f.id = v_row.id
  FOR UPDATE;
  IF v_row.id IS NULL OR v_row.erased_at IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF v_row.submitted_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'already_submitted',
      'rating', v_row.rating,
      'submittedAt', pg_catalog.to_char(v_row.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'publicConsent', v_row.public_consent
    );
  END IF;

  IF v_row.revoked_at IS NOT NULL OR (v_row.expires_at IS NOT NULL AND v_row.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  v_public_consent := COALESCE(p_public_consent, false) AND p_rating >= 4;

  UPDATE ludy_crm.customer_feedback
  SET updated_at = v_now,
      submitted_at = v_now,
      rating = p_rating,
      comment = v_comment,
      display_name = v_display_name,
      public_consent = v_public_consent,
      moderation_status = 'pending',
      recovery_status = CASE WHEN p_rating <= 3 THEN 'open' ELSE 'none' END
  WHERE org_id = v_row.org_id
    AND id = v_row.id
    AND submitted_at IS NULL
    AND revoked_at IS NULL
    AND erased_at IS NULL;

  -- migration-lint: cross-module #12508 record zero-PII audit_event on public feedback link submission
  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_row.org_id,
    v_now,
    'system',
    NULL,
    'crm.feedback.public_submit',
    ludy_kernel.uuid_v7(),
    'ok',
    'crm.customer_feedback',
    v_row.id,
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_row.id::text || ':' || p_rating::text || ':' || v_public_consent::text,
          'UTF8'
        )
      ),
      'hex'
    ),
    pg_catalog.jsonb_build_object(
      'sourceKind', v_row.source_kind,
      'rating', p_rating,
      'publicConsent', v_public_consent
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'submitted',
    'rating', p_rating,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'publicConsent', v_public_consent
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.feedback_link_submit(text, smallint, text, boolean, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.feedback_link_submit(text, smallint, text, boolean, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.feedback_link_submit(text, smallint, text, boolean, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.customer_portal_feedback_submit(
  p_token text,
  p_source_kind text,
  p_source_id uuid,
  p_rating smallint,
  p_comment text,
  p_public_consent boolean,
  p_display_name text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.customer_portal_link;
  v_canonical_id uuid;
  v_party_ids uuid[];
  v_creator_role text;
  v_existing ludy_crm.customer_feedback;
  v_feedback_id uuid;
  v_comment text;
  v_display_name text;
  v_public_consent boolean;
  v_eligible boolean := false;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  IF p_source_kind NOT IN ('order', 'booking') OR p_source_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_SOURCE' USING ERRCODE = '22023';
  END IF;
  IF p_rating IS NULL OR p_rating < 1 OR p_rating > 5 THEN
    RAISE EXCEPTION 'INVALID_RATING' USING ERRCODE = '22023';
  END IF;

  v_comment := NULLIF(pg_catalog.btrim(COALESCE(p_comment, '')), '');
  IF v_comment IS NOT NULL AND pg_catalog.char_length(v_comment) > 1000 THEN
    RAISE EXCEPTION 'COMMENT_TOO_LONG' USING ERRCODE = '22023';
  END IF;

  v_display_name := NULLIF(pg_catalog.btrim(COALESCE(p_display_name, '')), '');
  IF v_display_name IS NOT NULL THEN
    IF pg_catalog.char_length(v_display_name) > 80
       OR v_display_name ~* '[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}'
       OR pg_catalog.char_length(pg_catalog.regexp_replace(v_display_name, '[^0-9]', '', 'g')) >= 8
       OR v_display_name ~* '(https?://|www\.)' THEN
      RAISE EXCEPTION 'INVALID_DISPLAY_NAME' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  JOIN ludy_kernel.tenant t
    ON t.org_id = l.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_link.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock canonical party first, then portal link, then serialize feedback creation per (org, source).
  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.org_id = v_link.org_id AND l.id = v_link.id
  FOR SHARE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE cluster(id, depth) AS (
    SELECT p.id, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
    UNION
    SELECT p.id, c.depth + 1
    FROM cluster c
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.duplicate_of = c.id
    WHERE c.depth < 10 AND p.erased_at IS NULL
  )
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT id), ARRAY[v_canonical_id]::uuid[])
  INTO v_party_ids
  FROM cluster;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id AND tm.user_id = v_link.created_by
  LIMIT 1;

  IF p_source_kind = 'order' THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_crm.sales_order o
      WHERE o.org_id = v_link.org_id
        AND o.id = p_source_id
        AND o.party_id = ANY(v_party_ids)
        AND o.status = 'confirmed'
        AND (
          o.payment_status = 'paid'
          OR (
            EXISTS (SELECT 1 FROM ludy_crm.sales_order_line l WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item')
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_crm.sales_order_line l
              LEFT JOIN (
                SELECT d1.line_no, pg_catalog.sum(d1.quantity) AS delivered_qty
                FROM ludy_crm.sales_order_delivery d1
                WHERE d1.org_id = o.org_id
                  AND d1.order_id = o.id
                  AND d1.kind = 'delivery'
                  AND NOT EXISTS (
                    SELECT 1 FROM ludy_crm.sales_order_delivery r
                    WHERE r.org_id = d1.org_id AND r.reverses_id = d1.id AND r.kind = 'reversal'
                  )
                GROUP BY d1.line_no
              ) d ON d.line_no = l.line_no
              WHERE l.org_id = o.org_id
                AND l.order_id = o.id
                AND l.kind = 'item'
                AND (l.quantity IS NULL OR COALESCE(d.delivered_qty, 0) < l.quantity)
            )
          )
        )
    ) INTO v_eligible;
  ELSE
    SELECT EXISTS (
      SELECT 1
      FROM ludy_crm.booking b
      JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
      LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
      WHERE b.org_id = v_link.org_id
        AND b.id = p_source_id
        AND b.party_id = ANY(v_party_ids)
        AND b.party_unverified = false
        AND b.status = 'confirmed'
        AND b.ends_at <= v_now
        AND b.ends_at >= v_now - interval '90 days'
        AND (
          v_creator_role IN ('owner', 'admin')
          OR (
            v_creator_role = 'member'
            AND (
              e.host_user_id = v_link.created_by
              OR ev.user_id = v_link.created_by
              OR EXISTS (
                SELECT 1 FROM ludy_kernel.calendar_event h
                WHERE h.org_id = b.org_id
                  AND h.id = ANY(b.hold_event_ids)
                  AND h.user_id = v_link.created_by
              )
            )
          )
        )
    ) INTO v_eligible;
  END IF;

  IF NOT v_eligible THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('crm.feedback:' || v_link.org_id::text || ':' || p_source_kind || ':' || p_source_id::text, 0)
  );

  SELECT f.* INTO v_existing
  FROM ludy_crm.customer_feedback f
  WHERE f.org_id = v_link.org_id
    AND (
      (p_source_kind = 'order' AND f.sales_order_id = p_source_id)
      OR (p_source_kind = 'booking' AND f.booking_id = p_source_id)
    )
    AND (f.submitted_at IS NOT NULL OR f.revoked_at IS NULL)
  ORDER BY (f.submitted_at IS NOT NULL) DESC, f.created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF v_existing.id IS NOT NULL AND v_existing.submitted_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'already_submitted',
      'rating', v_existing.rating,
      'submittedAt', pg_catalog.to_char(v_existing.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'publicConsent', v_existing.public_consent
    );
  END IF;

  v_public_consent := COALESCE(p_public_consent, false) AND p_rating >= 4;

  IF v_existing.id IS NOT NULL AND v_existing.revoked_at IS NULL AND v_existing.erased_at IS NULL THEN
    UPDATE ludy_crm.customer_feedback
    SET updated_at = v_now,
        submitted_at = v_now,
        rating = p_rating,
        comment = v_comment,
        display_name = v_display_name,
        public_consent = v_public_consent,
        moderation_status = 'pending',
        recovery_status = CASE WHEN p_rating <= 3 THEN 'open' ELSE 'none' END
    WHERE org_id = v_existing.org_id AND id = v_existing.id;
    v_feedback_id := v_existing.id;
  ELSE
    INSERT INTO ludy_crm.customer_feedback (
      org_id,
      party_id,
      source_kind,
      sales_order_id,
      booking_id,
      token_hash,
      expires_at,
      created_by,
      submitted_at,
      rating,
      comment,
      display_name,
      public_consent,
      moderation_status,
      recovery_status
    ) VALUES (
      v_link.org_id,
      v_canonical_id,
      p_source_kind,
      CASE WHEN p_source_kind = 'order' THEN p_source_id ELSE NULL END,
      CASE WHEN p_source_kind = 'booking' THEN p_source_id ELSE NULL END,
      NULL,
      NULL,
      NULL,
      v_now,
      p_rating,
      v_comment,
      v_display_name,
      v_public_consent,
      'pending',
      CASE WHEN p_rating <= 3 THEN 'open' ELSE 'none' END
    )
    RETURNING id INTO v_feedback_id;
  END IF;

  -- migration-lint: cross-module #12508 record zero-PII audit_event on customer portal CSAT submission
  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_link.org_id,
    v_now,
    'system',
    NULL,
    'crm.feedback.portal_submit',
    ludy_kernel.uuid_v7(),
    'ok',
    'crm.customer_feedback',
    v_feedback_id,
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_feedback_id::text || ':' || p_rating::text || ':' || v_public_consent::text,
          'UTF8'
        )
      ),
      'hex'
    ),
    pg_catalog.jsonb_build_object(
      'sourceKind', p_source_kind,
      'rating', p_rating,
      'publicConsent', v_public_consent
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'submitted',
    'rating', p_rating,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'publicConsent', v_public_consent
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.customer_portal_feedback_submit(text, text, uuid, smallint, text, boolean, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.customer_portal_feedback_submit(text, text, uuid, smallint, text, boolean, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.customer_portal_feedback_submit(text, text, uuid, smallint, text, boolean, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Restate ludy_crm.customer_portal_link_view(text) preserving #12423 fixes
--    and Wave G2 servicePacks (#12506) from 20270607230000_ludy_crm_service_packs.sql,
--    and adding zero-UUID XOR-masked inline CSAT feedback targets.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12508 restated ludy_crm.customer_portal_link_view preserving #12423 fixes and Wave G2 servicePacks while adding opaque CSAT feedback targets
CREATE OR REPLACE FUNCTION ludy_crm.customer_portal_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.customer_portal_link;
  v_tenant ludy_kernel.tenant;
  v_canonical_id uuid;
  v_party_ids uuid[];
  v_creator_role text;
  v_finance_on boolean := false;
  v_token_mask bytea;
  v_quotes jsonb := '[]'::jsonb;
  v_orders jsonb := '[]'::jsonb;
  v_retainers jsonb := '[]'::jsonb;
  v_bookings jsonb := '[]'::jsonb;
  v_service_packs jsonb := '[]'::jsonb;
  v_has_unpaid_order boolean := false;
  v_seller jsonb;
  v_has_logo boolean := false;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  v_token_mask := pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'));

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.token_sha256 = pg_catalog.encode(v_token_mask, 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= pg_catalog.now()) THEN
    RETURN NULL;
  END IF;

  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Resolve canonical non-erased keeper party (COALESCE(duplicate_of, id) chain up to 10 hops).
  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_link.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock canonical party first (consistent lock order), verify not erased, then lock and re-verify link.
  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.org_id = v_link.org_id AND l.id = v_link.id
  FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= pg_catalog.now()) THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_crm.customer_portal_link
  SET views = views + 1,
      first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now()),
      last_viewed_at = pg_catalog.now()
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  -- Non-erased party cluster: canonical keeper plus merged non-erased duplicates pointing to it.
  WITH RECURSIVE cluster(id, depth) AS (
    SELECT p.id, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
    UNION
    SELECT p.id, c.depth + 1
    FROM cluster c
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.duplicate_of = c.id
    WHERE c.depth < 10 AND p.erased_at IS NULL
  )
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT id), ARRAY[v_canonical_id]::uuid[])
  INTO v_party_ids
  FROM cluster;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by
  LIMIT 1;

  v_finance_on := ludy_kernel.org_app_on(v_link.org_id, 'finance');

  -- 1. Non-draft Quotes (LIMIT 20): zero internal notes, margins, deals, or internal UUIDs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'number', qx.number,
        'revision', qx.revision,
        'status', qx.status,
        'validUntil', qx.valid_until::text,
        'currency', qx.currency,
        'subtotal', pg_catalog.trim_scale(qx.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(qx.vat_amount)::text,
        'total', pg_catalog.trim_scale(qx.total)::text,
        'sentAt', CASE WHEN qx.sent_at IS NOT NULL
          THEN pg_catalog.to_char(qx.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'decidedAt', CASE WHEN qx.decided_at IS NOT NULL
          THEN pg_catalog.to_char(qx.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'paymentStatus', qx.effective_payment_status,
        'lineCount', qx.line_count
      ) ORDER BY COALESCE(qx.sent_at, qx.updated_at) DESC, qx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_quotes
  FROM (
    SELECT
      q.id,
      q.number,
      q.revision,
      q.status,
      q.valid_until,
      q.currency,
      q.subtotal,
      q.vat_amount,
      q.total,
      q.sent_at,
      q.decided_at,
      q.updated_at,
      CASE
        WHEN COALESCE(q.payment_status, 'unpaid') = 'unpaid'
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order so
            WHERE so.org_id = q.org_id AND so.quote_id = q.id AND so.status = 'confirmed' AND so.payment_status = 'paid'
          ) THEN 'paid'
        WHEN COALESCE(q.payment_status, 'unpaid') = 'unpaid'
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order so
            WHERE so.org_id = q.org_id AND so.quote_id = q.id AND so.status = 'confirmed' AND so.payment_status = 'proposed'
          ) THEN 'proposed'
        ELSE COALESCE(q.payment_status, 'unpaid')
      END AS effective_payment_status,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.quote_line ql WHERE ql.org_id = q.org_id AND ql.quote_id = q.id AND ql.kind = 'item') AS line_count
    FROM ludy_crm.quote q
    WHERE q.org_id = v_link.org_id
      AND q.party_id = ANY(v_party_ids)
      AND q.status IN ('sent', 'accepted', 'declined')
      AND q.number IS NOT NULL
    ORDER BY COALESCE(q.sent_at, q.updated_at) DESC, q.id DESC
    LIMIT 20
  ) qx;

  -- 2. Confirmed & cancelled Sales Orders (LIMIT 20): payment status, VND VietQR candidates, fulfillment & zero-PII shipping tracking, plus zero-UUID inline CSAT feedback state.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'number', ox.number,
        'orderDate', ox.order_date::text,
        'status', ox.status,
        'confirmedAt', pg_catalog.to_char(ox.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'cancelledAt', CASE WHEN ox.cancelled_at IS NOT NULL
          THEN pg_catalog.to_char(ox.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'currency', ox.currency,
        'subtotal', pg_catalog.trim_scale(ox.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(ox.vat_amount)::text,
        'total', pg_catalog.trim_scale(ox.total)::text,
        'paymentCode', CASE WHEN ox.currency = 'VND' THEN ox.payment_code ELSE NULL END,
        'paymentStatus', ox.effective_payment_status,
        'paymentPaidAt', CASE WHEN ox.payment_paid_at IS NOT NULL
          THEN pg_catalog.to_char(ox.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'hasPartialCollection', ox.has_partial_collection,
        'vietQr', ox.viet_qr,
        'fulfillment', pg_catalog.jsonb_build_object(
          'status', ox.fulfillment_status,
          'deliveredLines', ox.delivered_lines,
          'totalLines', ox.total_lines,
          'shipments', ox.shipments
        ),
        'feedback', pg_catalog.jsonb_build_object(
          'eligible', ox.feedback_eligible,
          'submitted', ox.feedback_submitted_at IS NOT NULL,
          'rating', ox.feedback_rating,
          'submittedAt', CASE WHEN ox.feedback_submitted_at IS NOT NULL
            THEN pg_catalog.to_char(ox.feedback_submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'targetRef', CASE WHEN ox.feedback_eligible AND ox.feedback_submitted_at IS NULL
            THEN ox.feedback_target_ref
            ELSE NULL END
        )
      ) ORDER BY ox.order_date DESC, ox.confirmed_at DESC, ox.id DESC
    ),
    '[]'::jsonb
  ),
  COALESCE(pg_catalog.bool_or(ox.status = 'confirmed' AND ox.effective_payment_status = 'unpaid' AND NOT ox.has_partial_collection), false)
  INTO v_orders, v_has_unpaid_order
  FROM (
    SELECT
      o.id,
      o.number,
      o.order_date,
      o.status,
      o.confirmed_at,
      o.cancelled_at,
      o.currency,
      o.subtotal,
      o.vat_amount,
      o.total,
      o.payment_code,
      o.payment_paid_at,
      eff.effective_payment_status,
      pc.has_partial_collection,
      CASE
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL AND eff.effective_payment_status = 'paid' THEN
          pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(o.payment_paid_amount, o.total))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN o.payment_paid_at IS NOT NULL
              THEN pg_catalog.to_char(o.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          )
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL
          AND eff.effective_payment_status = 'unpaid' AND NOT pc.has_partial_collection AND o.issuer_entity_id IS NOT NULL
          AND bank_c.candidates IS NOT NULL AND pg_catalog.jsonb_array_length(bank_c.candidates) > 0 THEN
          pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(o.total)::text,
            'currency', 'VND',
            'candidates', bank_c.candidates,
            'paidAt', NULL
          )
        ELSE NULL
      END AS viet_qr,
      ful.total_lines,
      ful.delivered_lines,
      CASE
        WHEN ful.total_lines > 0 AND ful.delivered_lines >= ful.total_lines THEN 'delivered'
        WHEN ful.any_delivered THEN 'partial'
        ELSE 'pending'
      END AS fulfillment_status,
      COALESCE(ship.shipments, '[]'::jsonb) AS shipments,
      (o.status = 'confirmed' AND (o.payment_status = 'paid' OR (ful.total_lines > 0 AND ful.delivered_lines >= ful.total_lines))) AS feedback_eligible,
      fb.submitted_at AS feedback_submitted_at,
      fb.rating AS feedback_rating,
      (
        SELECT pg_catalog.string_agg(
          pg_catalog.lpad(pg_catalog.to_hex(pg_catalog.get_byte(pg_catalog.uuid_send(o.id), gs.i) # pg_catalog.get_byte(v_token_mask, gs.i)), 2, '0'),
          '' ORDER BY gs.i
        )
        FROM pg_catalog.generate_series(0, 15) AS gs(i)
      ) AS feedback_target_ref
    FROM (
      SELECT so.*
      FROM ludy_crm.sales_order so
      WHERE so.org_id = v_link.org_id
        AND so.party_id = ANY(v_party_ids)
        AND so.status IN ('confirmed', 'cancelled')
      ORDER BY so.order_date DESC, so.confirmed_at DESC, so.id DESC
      LIMIT 20
    ) o
    LEFT JOIN ludy_crm.quote lq
      ON lq.org_id = o.org_id AND lq.id = o.quote_id
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN o.payment_status = 'unpaid' AND COALESCE(lq.payment_status, 'unpaid') <> 'unpaid' THEN 'proposed'
        ELSE o.payment_status
      END AS effective_payment_status
    ) eff
    CROSS JOIN LATERAL (
      -- Money already collected blocks a second transfer whether or not Finance is on now (#12423): seller.bankNote
      -- and transfer instructions are shown with Finance off, so this check must not depend on v_finance_on.
      SELECT CASE
        WHEN o.status = 'confirmed' THEN EXISTS (
          SELECT 1 FROM ludy_finance.payment_collection_intent i
          WHERE i.org_id = o.org_id
            AND (o.issuer_entity_id IS NULL OR i.legal_entity_id = o.issuer_entity_id)
            AND i.provider = 'tingee'
            AND (
              (i.reference_kind = 'sales_order' AND (i.reference_id = o.id::text OR (o.payment_code IS NOT NULL AND i.reference_id = o.payment_code)))
              OR (o.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = o.quote_id::text OR (lq.payment_code IS NOT NULL AND i.reference_id = lq.payment_code)))
            )
            AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
        )
        ELSE false
      END AS has_partial_collection
    ) pc
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number)) AS candidates
      FROM (
        SELECT b.bank_code, b.account_number
        FROM ludy_finance.bank_account_number b
        WHERE v_finance_on
          AND o.status = 'confirmed'
          AND o.currency = 'VND'
          AND o.payment_code IS NOT NULL
          AND eff.effective_payment_status = 'unpaid'
          AND NOT pc.has_partial_collection
          AND o.issuer_entity_id IS NOT NULL
          AND b.org_id = o.org_id
          AND b.legal_entity_id = o.issuer_entity_id
          AND b.bank_code IS NOT NULL
          AND pg_catalog.left(b.bank_account, 4) <> '1122'
        ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
        LIMIT 10
      ) c
    ) bank_c ON true
    CROSS JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::int AS total_lines,
        pg_catalog.count(*) FILTER (WHERE COALESCE(d.delivered_qty, 0) >= COALESCE(l.quantity, 0) AND l.quantity IS NOT NULL)::int AS delivered_lines,
        COALESCE(pg_catalog.bool_or(COALESCE(d.delivered_qty, 0) > 0), false) AS any_delivered
      FROM ludy_crm.sales_order_line l
      LEFT JOIN (
        SELECT d1.line_no, pg_catalog.sum(d1.quantity) AS delivered_qty
        FROM ludy_crm.sales_order_delivery d1
        WHERE d1.org_id = o.org_id
          AND d1.order_id = o.id
          AND d1.kind = 'delivery'
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.sales_order_delivery r
            WHERE r.org_id = d1.org_id AND r.reverses_id = d1.id AND r.kind = 'reversal'
          )
        GROUP BY d1.line_no
      ) d ON d.line_no = l.line_no
      WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item'
    ) ful
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'carrier', s.carrier,
          'status', s.status,
          'trackingCode', s.tracking_code,
          'expectedDeliveryAt', CASE WHEN s.expected_delivery_at IS NOT NULL
            THEN pg_catalog.to_char(s.expected_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'statusAt', CASE WHEN s.status_at IS NOT NULL
            THEN pg_catalog.to_char(s.status_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ORDER BY s.created_at DESC
      ) AS shipments
      FROM (
        SELECT sh.carrier, sh.status, sh.tracking_code, sh.expected_delivery_at, sh.status_at, sh.created_at
        FROM ludy_crm.sales_order_shipment sh
        WHERE sh.org_id = o.org_id
          AND sh.order_id = o.id
          AND sh.status NOT IN ('quoting', 'quoted')
          -- A quote that failed or was cancelled before the carrier took the parcel has no tracking code; it must not
          -- consume the five-row limit and hide real shipments (#12423).
          AND NOT (sh.status IN ('failed', 'cancelled') AND sh.tracking_code IS NULL)
        ORDER BY sh.created_at DESC
        LIMIT 5
      ) s
    ) ship ON true
    LEFT JOIN LATERAL (
      SELECT cf.submitted_at, cf.rating
      FROM ludy_crm.customer_feedback cf
      WHERE cf.org_id = o.org_id
        AND cf.sales_order_id = o.id
        AND cf.submitted_at IS NOT NULL
        AND cf.erased_at IS NULL
      ORDER BY cf.submitted_at DESC
      LIMIT 1
    ) fb ON true
  ) ox;

  -- 3. Active & paused Recurring Retainers (LIMIT 20): zero internal title/notes, cancel_reason, owner, or UUIDs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'cadence', rx.cadence,
        'status', rx.status,
        'amount', pg_catalog.trim_scale(rx.amount)::text,
        'currency', rx.currency,
        'nextRenewalDate', rx.next_renewal_date::text,
        'cycleCount', rx.cycle_count
      ) ORDER BY (rx.status = 'active') DESC, rx.next_renewal_date ASC, rx.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_retainers
  FROM (
    SELECT r.id, r.cadence, r.status, r.amount, r.currency, r.next_renewal_date, r.cycle_count
    FROM ludy_crm.retainer r
    WHERE r.org_id = v_link.org_id
      AND r.party_id = ANY(v_party_ids)
      AND r.status IN ('active', 'paused')
    ORDER BY (r.status = 'active') DESC, r.next_renewal_date ASC, r.id ASC
    LIMIT 20
  ) rx;

  -- 4. Verified upcoming & recent Bookings (LIMIT 20): scoped to the link creator's booking visibility
  -- (owner/admin see org bookings; member sees only bookings they host or hold); zero visitor PII or private URLs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'eventTitle', bx.event_title,
        'durationMin', bx.duration_min,
        'startsAt', pg_catalog.to_char(bx.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'endsAt', pg_catalog.to_char(bx.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'timeZone', bx.time_zone,
        'status', bx.status,
        'locationKind', bx.location_kind,
        'feedback', pg_catalog.jsonb_build_object(
          'eligible', bx.feedback_eligible,
          'submitted', bx.feedback_submitted_at IS NOT NULL,
          'rating', bx.feedback_rating,
          'submittedAt', CASE WHEN bx.feedback_submitted_at IS NOT NULL
            THEN pg_catalog.to_char(bx.feedback_submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'targetRef', CASE WHEN bx.feedback_eligible AND bx.feedback_submitted_at IS NULL
            THEN bx.feedback_target_ref
            ELSE NULL END
        )
      ) ORDER BY (bx.starts_at >= pg_catalog.now()) DESC,
        CASE WHEN bx.starts_at >= pg_catalog.now() THEN bx.starts_at END ASC NULLS LAST,
        bx.starts_at DESC, bx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_bookings
  FROM (
    SELECT
      b.id,
      e.title AS event_title,
      e.duration_min,
      b.starts_at,
      b.ends_at,
      b.time_zone,
      b.status,
      e.location_kind,
      (b.status = 'confirmed' AND b.ends_at <= pg_catalog.now()) AS feedback_eligible,
      fb.submitted_at AS feedback_submitted_at,
      fb.rating AS feedback_rating,
      (
        SELECT pg_catalog.string_agg(
          pg_catalog.lpad(pg_catalog.to_hex(pg_catalog.get_byte(pg_catalog.uuid_send(b.id), gs.i) # pg_catalog.get_byte(v_token_mask, gs.i)), 2, '0'),
          '' ORDER BY gs.i
        )
        FROM pg_catalog.generate_series(0, 15) AS gs(i)
      ) AS feedback_target_ref
    FROM ludy_crm.booking b
    JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
    LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
    LEFT JOIN LATERAL (
      SELECT cf.submitted_at, cf.rating
      FROM ludy_crm.customer_feedback cf
      WHERE cf.org_id = b.org_id
        AND cf.booking_id = b.id
        AND cf.submitted_at IS NOT NULL
        AND cf.erased_at IS NULL
      ORDER BY cf.submitted_at DESC
      LIMIT 1
    ) fb ON true
    WHERE b.org_id = v_link.org_id
      AND b.party_id = ANY(v_party_ids)
      AND b.party_unverified = false
      AND b.status IN ('confirmed', 'pending', 'cancelled')
      AND b.ends_at >= pg_catalog.now() - interval '90 days'
      AND (
        v_creator_role IN ('owner', 'admin')
        OR (
          v_creator_role = 'member'
          AND (
            e.host_user_id = v_link.created_by
            OR ev.user_id = v_link.created_by
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.calendar_event h
              WHERE h.org_id = b.org_id
                AND h.id = ANY(b.hold_event_ids)
                AND h.user_id = v_link.created_by
            )
          )
        )
      )
    ORDER BY (b.starts_at >= pg_catalog.now()) DESC,
      CASE WHEN b.starts_at >= pg_catalog.now() THEN b.starts_at END ASC NULLS LAST,
      b.starts_at DESC, b.id DESC
    LIMIT 20
  ) bx;

  -- 5. Prepaid Service Packages and recent check-in history (LIMIT 20 packs, LIMIT 10 ledger rows per pack;
  -- zero internal notes, actor names, booking notes, or internal UUIDs).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'name', spx.name,
        'totalSessions', spx.total_sessions,
        'remainingSessions', spx.remaining_sessions,
        'status', spx.effective_status,
        'grantedAt', pg_catalog.to_char(spx.granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'expiresAt', CASE WHEN spx.expires_at IS NOT NULL
          THEN pg_catalog.to_char(spx.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'recentHistory', spx.recent_history
      ) ORDER BY (spx.effective_status = 'active') DESC,
        spx.expires_at ASC NULLS LAST,
        spx.granted_at DESC, spx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_service_packs
  FROM (
    SELECT
      sp.id,
      sp.name,
      sp.total_sessions,
      sp.remaining_sessions,
      CASE
        WHEN sp.status = 'active' AND sp.expires_at IS NOT NULL AND sp.expires_at <= pg_catalog.now() THEN 'expired'
        ELSE sp.status
      END AS effective_status,
      sp.granted_at,
      sp.expires_at,
      COALESCE(hist.entries, '[]'::jsonb) AS recent_history
    FROM (
      SELECT p.*
      FROM ludy_crm.customer_service_pack p
      WHERE p.org_id = v_link.org_id
        AND p.party_id = ANY(v_party_ids)
        AND p.status IN ('active', 'exhausted', 'expired')
      ORDER BY (p.status = 'active' AND (p.expires_at IS NULL OR p.expires_at > pg_catalog.now())) DESC,
        p.expires_at ASC NULLS LAST,
        p.granted_at DESC, p.id DESC
      LIMIT 20
    ) sp
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'entryKind', h.entry_kind,
          'delta', h.delta,
          'balanceAfter', h.balance_after,
          'occurredAt', pg_catalog.to_char(h.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) ORDER BY h.occurred_at DESC, h.id DESC
      ) AS entries
      FROM (
        SELECT l.id, l.entry_kind, l.delta, l.balance_after, l.occurred_at
        FROM ludy_crm.session_credit_ledger l
        WHERE l.org_id = sp.org_id
          AND l.pack_id = sp.id
        ORDER BY l.occurred_at DESC, l.id DESC
        LIMIT 10
      ) h
    ) hist ON true
  ) spx;

  SELECT pg_catalog.jsonb_build_object(
    'name', COALESCE(e.name, v_tenant.name),
    'taxCode', e.tax_code,
    'address', v_tenant.address,
    'phone', s.phone,
    'email', s.email,
    'bankNote', CASE WHEN v_has_unpaid_order THEN s.bank_note ELSE NULL END
  )
  INTO v_seller
  FROM (SELECT 1) AS _one
  LEFT JOIN (
    SELECT le.name, le.tax_code
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = v_link.org_id
    ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
    LIMIT 1
  ) e ON true
  LEFT JOIN ludy_crm.quote_setting s ON s.org_id = v_link.org_id;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_crm.quote_setting s
    JOIN ludy_kernel.file f
      ON f.org_id = s.org_id
     AND f.id = s.logo_file_id
     AND f.source = 'social'
     AND f.content_type IN ('image/png', 'image/jpeg')
    WHERE s.org_id = v_link.org_id
  ) INTO v_has_logo;

  RETURN pg_catalog.jsonb_build_object(
    'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
    'seller', v_seller,
    'hasLogo', v_has_logo,
    'quotes', v_quotes,
    'orders', v_orders,
    'retainers', v_retainers,
    'bookings', v_bookings,
    'servicePacks', v_service_packs
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.customer_portal_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.customer_portal_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.customer_portal_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Internal verified testimonials helper (SECURITY INVOKER, revoked from all
--    login roles) and public page wiring (/p/<slug>, /b/<slug>, /book/<slug>).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.public_verified_testimonials(
  p_org_id uuid,
  p_limit integer,
  p_ids uuid[] DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 6), 1), 12);
  v_result jsonb := '[]'::jsonb;
BEGIN
  IF p_org_id IS NULL OR NOT ludy_kernel.org_app_on(p_org_id, 'crm') THEN
    RETURN '[]'::jsonb;
  END IF;

  IF p_ids IS NOT NULL AND pg_catalog.cardinality(p_ids) > 0 THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'rating', fx.rating,
          'comment', fx.comment,
          'displayName', fx.display_name,
          'sourceKind', fx.source_kind,
          'submittedAt', pg_catalog.to_char(fx.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) ORDER BY fx.pos ASC, fx.submitted_at DESC, fx.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_result
    FROM (
      SELECT
        f.id,
        f.rating,
        NULLIF(pg_catalog.btrim(COALESCE(f.comment, '')), '') AS comment,
        COALESCE(NULLIF(pg_catalog.btrim(COALESCE(f.display_name, '')), ''), 'Khách hàng đã xác thực') AS display_name,
        f.source_kind,
        f.submitted_at,
        pg_catalog.array_position(p_ids, f.id) AS pos
      FROM ludy_crm.customer_feedback f
      WHERE f.org_id = p_org_id
        AND f.submitted_at IS NOT NULL
        AND f.rating >= 4
        AND f.public_consent = true
        AND f.moderation_status = 'approved'
        AND f.erased_at IS NULL
        AND f.id = ANY(p_ids)
      ORDER BY pg_catalog.array_position(p_ids, f.id) ASC, f.submitted_at DESC, f.id DESC
      LIMIT v_limit
    ) fx;
  ELSE
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'rating', fx.rating,
          'comment', fx.comment,
          'displayName', fx.display_name,
          'sourceKind', fx.source_kind,
          'submittedAt', pg_catalog.to_char(fx.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) ORDER BY fx.rating DESC, fx.submitted_at DESC, fx.id DESC
      ),
      '[]'::jsonb
    )
    INTO v_result
    FROM (
      SELECT
        f.id,
        f.rating,
        NULLIF(pg_catalog.btrim(COALESCE(f.comment, '')), '') AS comment,
        COALESCE(NULLIF(pg_catalog.btrim(COALESCE(f.display_name, '')), ''), 'Khách hàng đã xác thực') AS display_name,
        f.source_kind,
        f.submitted_at
      FROM ludy_crm.customer_feedback f
      WHERE f.org_id = p_org_id
        AND f.submitted_at IS NOT NULL
        AND f.rating >= 4
        AND f.public_consent = true
        AND f.moderation_status = 'approved'
        AND f.erased_at IS NULL
      ORDER BY f.rating DESC, f.submitted_at DESC, f.id DESC
      LIMIT v_limit
    ) fx;
  END IF;

  RETURN v_result;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.public_verified_testimonials(uuid, integer, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.public_verified_testimonials(uuid, integer, uuid[]) FROM %I', r.rolname);
  END LOOP;
END $$;

-- migration-lint: cross-module #12508 restate ludy_social.landing_page_view to expose showTestimonials and verified CRM testimonials (gated by org_app_on(crm))
CREATE OR REPLACE FUNCTION ludy_social.landing_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_org_name text;
  v_email_opt_in boolean := false;
  v_web_chat_widget_key text := NULL;
  v_catalog_active boolean := false;
  v_catalog_items jsonb := '[]'::jsonb;
  v_testimonials jsonb := '[]'::jsonb;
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

  IF v_page.catalog_enabled AND ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', ci.id,
          'sortOrder', ci.sort_order,
          'displayTitle', ci.display_title,
          'description', ci.description,
          'unit', ci.unit,
          'mediaFileId', ci.media_file_id,
          'unitPrice', pg_catalog.trim_scale(ci.unit_price)::text,
          'currency', ci.currency,
          'vatRate', ci.vat_rate,
          'maxQty', ci.max_qty
        ) ORDER BY ci.sort_order ASC, ci.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_catalog_items
    FROM (
      SELECT c.*
      FROM ludy_social.landing_page_catalog_item c
      WHERE c.org_id = v_page.org_id
        AND c.page_id = v_page.id
        AND c.active
      ORDER BY c.sort_order ASC, c.id ASC
      LIMIT 12
    ) ci;
    v_catalog_active := pg_catalog.jsonb_array_length(v_catalog_items) > 0;
  END IF;

  IF v_page.show_testimonials THEN
    v_testimonials := ludy_crm.public_verified_testimonials(
      v_page.org_id,
      6,
      CASE WHEN pg_catalog.cardinality(v_page.testimonial_ids) > 0 THEN v_page.testimonial_ids ELSE NULL END
    );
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
    'webChatWidgetKey', v_web_chat_widget_key,
    'allowPromoCode', v_page.allow_promo_code,
    'catalogEnabled', v_catalog_active,
    'checkoutCtaLabel', v_page.checkout_cta_label,
    'catalogItems', v_catalog_items,
    'showTestimonials', v_page.show_testimonials,
    'testimonials', v_testimonials
  );
END $$;

-- migration-lint: cross-module #12508 restated ludy_social.landing_page_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12508 restated ludy_social.landing_page_view EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12508 restated ludy_social.landing_page_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12508 restated ludy_social.landing_page_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_view(text) TO ludy_app;

-- migration-lint: cross-module #12508 restate ludy_social.bio_page_view to expose up to 3 verified CRM testimonials (gated by org_app_on(crm))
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
    'webChatWidgetKey', v_web_chat_widget_key,
    'testimonials', ludy_crm.public_verified_testimonials(v_page.org_id, 3, NULL)
  );
END $$;

-- migration-lint: cross-module #12508 restated ludy_social.bio_page_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12508 restated ludy_social.bio_page_view EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12508 restated ludy_social.bio_page_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12508 restated ludy_social.bio_page_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_view(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.booking_page(p_org text, p_type text, p_from timestamptz, p_to timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text;
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_zns_available boolean;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '62 days' THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.org_name, b.event_type_id INTO v_org, v_name, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  SELECT
    COALESCE(t.localization_pack, 'vn') = 'vn'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = t.org_id
        AND cc.provider = 'zalo_oa'
        AND cc.status = 'active'
    )
  INTO v_zns_available
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;
  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_name,
    'znsAvailable', COALESCE(v_zns_available, false),
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug, 'title', v_type.title, 'description', v_type.description, 'durationMin', v_type.duration_min,
      'bufferBeforeMin', v_type.buffer_before_min, 'bufferAfterMin', v_type.buffer_after_min, 'minNoticeMin', v_type.min_notice_min,
      'horizonDays', v_type.horizon_days, 'dailyLimit', v_type.daily_limit, 'locationKind', v_type.location_kind,
      'depositRequired', v_type.deposit_required,
      'depositAmount', CASE WHEN v_type.deposit_required AND v_type.deposit_amount IS NOT NULL
        THEN pg_catalog.trim_scale(v_type.deposit_amount)::text ELSE NULL END,
      'depositCurrency', CASE WHEN v_type.deposit_required THEN v_type.deposit_currency ELSE NULL END,
      'depositHoldMinutes', v_type.deposit_hold_minutes),
    'assignment', v_type.assignment,
    'hours', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
        ORDER BY r.weekday, r.start_minute)
      FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = v_type.host_user_id), '[]'::jsonb),
    'busy', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
      FROM ludy_kernel.calendar_event ev
      WHERE ev.org_id = v_org AND ev.user_id = v_type.host_user_id AND ev.status = 'active'
        AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb),
    'hosts', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'hours', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
            ORDER BY r.weekday, r.start_minute)
          FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = h.user_id), '[]'::jsonb),
        'busy', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
          FROM ludy_kernel.calendar_event ev
          WHERE ev.org_id = v_org AND ev.user_id = h.user_id AND ev.status = 'active'
            AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb))
        ORDER BY h.position)
      FROM pg_catalog.unnest(ARRAY[v_type.host_user_id] OPERATOR(pg_catalog.||) v_type.co_host_user_ids) WITH ORDINALITY AS h (user_id, position)
      JOIN ludy_kernel.tenant_member m ON m.org_id = v_org AND m.user_id = h.user_id AND m.role IN ('owner', 'admin', 'member')), '[]'::jsonb),
    -- Count both confirmed bookings and active awaiting_deposit holds toward the type's daily limit (#12388).
    'booked', coalesce((
      SELECT pg_catalog.jsonb_agg(bk.starts_at ORDER BY bk.starts_at)
      FROM ludy_crm.booking bk
      WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.status IN ('confirmed', 'awaiting_deposit')
        AND bk.starts_at >= p_from - interval '1 day' AND bk.starts_at < p_to + interval '1 day'), '[]'::jsonb),
    'testimonials', ludy_crm.public_verified_testimonials(v_org, 4, NULL));
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. Register zero-PII wake event 'engage.csat_low_received'
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12508 register zero-PII engage.csat_low_received wake event type
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.csat_low_received', 'ludy.engage.write',
   '{"feedback_id":"id","party_id":"id","source":["order","booking"],"source_id":"id","rating":["one","two","three"],"submitted_on":"date"}'::jsonb,
   'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;

-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) whole to include customer_feedback
--    ahead of booking, sales_order, and party (#12508).
-- ============================================================================
-- migration-lint: cross-module #12508 org_purge restates the full cross-module table list from 20270607230000_ludy_crm_service_packs.sql to delete ludy_crm.customer_feedback ahead of ludy_crm.booking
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
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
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
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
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
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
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
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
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

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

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

-- migration-lint: cross-module #12508 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12508 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12508 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12508 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
