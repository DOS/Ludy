-- SPDX-License-Identifier: AGPL-3.0-only
-- Time-Boxed Flash Sales, Limited-Quantity Drops, and Restock Waitlist Alerts on Mini-Catalog (Issue #12849, Wave I5):
--   1. Adds optional flash-sale window (`flash_price_amount`, `flash_starts_at`, `flash_ends_at`) and limited-quantity
--      drop controls (`quantity_cap`, `quantity_sold`, `out_of_stock`) with strict CHECK constraints on
--      `ludy_social.landing_page_catalog_item`.
--   2. Adds nullable `catalog_item_id` on `ludy_crm.sales_order_line` so cancelling an unpaid landing-page order
--      releases its reserved drop quantity cleanly without cross-module SQL joins.
--   3. Creates tenant table `ludy_crm.restock_waitlist` (`org_id`, `PRIMARY KEY (org_id, id)`,
--      standard `apply_tenant_rls`, contact details strictly on `ludy_kernel.party` only; no cross-module FKs).
--   4. Restates `ludy_social.landing_page_view(text)`, `ludy_social.landing_page_promo_preview(text, jsonb)`, and
--      `ludy_social.landing_page_checkout(text, jsonb, text)` (carrying forward `#12847` affiliate attribution from
--      `20270609150000_ludy_crm_affiliate_ctv_commissions.sql`) with deterministic `FOR UPDATE` locking, atomic
--      `quantity_sold + qty <= quantity_cap` enforcement (SQLSTATE `P0004`), and time-boxed `flash_price_amount`
--      pricing inside `[flash_starts_at, flash_ends_at]`.
--   5. Creates `ludy_app`-only `SECURITY DEFINER` RPC `ludy_social.landing_page_restock_waitlist_join(text, jsonb)`
--      enforcing `org_app_on(social)` and `org_app_on(crm)`, sold-out check, PDPL consent, and idempotent opaque output.
--   6. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270610020000_ludy_kernel_org_purge_post_seal_state.sql` adding
--      `'ludy_crm.restock_waitlist'` ahead of `v_social` and `ludy_kernel.party`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Flash-sale window & limited-quantity drop columns on landing_page_catalog_item
-- ============================================================================
ALTER TABLE ludy_social.landing_page_catalog_item
  ADD COLUMN IF NOT EXISTS flash_price_amount numeric(20, 4) NULL,
  ADD COLUMN IF NOT EXISTS flash_starts_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS flash_ends_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS quantity_cap integer NULL,
  ADD COLUMN IF NOT EXISTS quantity_sold integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS out_of_stock boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz NULL;

-- Make sort_order nullable for archived historical items and defer the unique constraint so
-- in-place reordering / inserting ahead of kept items works atomically inside one transaction (#12849).
ALTER TABLE ludy_social.landing_page_catalog_item
  ALTER COLUMN sort_order DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_page_sort_uq'
      AND NOT condeferrable
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      DROP CONSTRAINT landing_page_catalog_item_page_sort_uq;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_page_sort_uq'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_page_sort_uq
      UNIQUE (org_id, page_id, sort_order) DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_archive_ck'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_archive_ck
      CHECK (
        (archived_at IS NULL AND sort_order IS NOT NULL)
        OR (archived_at IS NOT NULL AND sort_order IS NULL AND active = false)
      );
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_flash_window_chk'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_flash_window_chk
      CHECK (
        (flash_price_amount IS NULL AND flash_starts_at IS NULL AND flash_ends_at IS NULL)
        OR (
          flash_price_amount IS NOT NULL
          AND flash_starts_at IS NOT NULL
          AND flash_ends_at IS NOT NULL
          AND flash_price_amount > 0
          AND flash_price_amount < unit_price
          AND flash_starts_at < flash_ends_at
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_quantity_cap_chk'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_quantity_cap_chk
      CHECK (quantity_cap IS NULL OR quantity_cap >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_quantity_sold_chk'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_quantity_sold_chk
      CHECK (quantity_sold >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_catalog_item'::regclass
      AND conname = 'landing_page_catalog_item_quantity_bounds_chk'
  ) THEN
    ALTER TABLE ludy_social.landing_page_catalog_item
      ADD CONSTRAINT landing_page_catalog_item_quantity_bounds_chk
      CHECK (quantity_cap IS NULL OR quantity_sold <= quantity_cap);
  END IF;
END $$;

-- ============================================================================
-- 2. Nullable catalog_item_id on ludy_crm.sales_order_line (for cancel release)
-- ============================================================================
-- migration-lint: cross-module #12849 add nullable catalog_item_id on ludy_crm.sales_order_line so cancelling an unpaid landing-page order releases mini-catalog quantity_sold via runtime command without cross-module SQL
ALTER TABLE ludy_crm.sales_order_line
  ADD COLUMN IF NOT EXISTS catalog_item_id uuid NULL;

-- ============================================================================
-- 3. Tenant table ludy_crm.restock_waitlist (standard apply_tenant_rls, zero PII columns)
-- ============================================================================
-- migration-lint: cross-module #12849 create ludy_crm.restock_waitlist referencing ludy_kernel.tenant and ludy_kernel.party (contact details stay strictly on party; page_id and catalog_item_id are validated at runtime without cross-module SQL FKs)
CREATE TABLE IF NOT EXISTS ludy_crm.restock_waitlist (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  page_id uuid NOT NULL,
  catalog_item_id uuid NOT NULL,
  party_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CONSTRAINT restock_waitlist_status_chk CHECK (status IN ('waiting', 'notified', 'cancelled', 'erased')),
  consent_version text NOT NULL CONSTRAINT restock_waitlist_consent_version_chk CHECK (pg_catalog.char_length(pg_catalog.btrim(consent_version)) BETWEEN 1 AND 64),
  consented_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  notified_at timestamptz NULL,
  notified_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT restock_waitlist_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id)
);

-- migration-lint: cross-module #12849 unique active waiting entry per (org, catalog_item, party)
CREATE UNIQUE INDEX IF NOT EXISTS restock_waitlist_active_uniq
  ON ludy_crm.restock_waitlist (org_id, catalog_item_id, party_id)
  WHERE status = 'waiting';

-- migration-lint: cross-module #12849 supporting indexes for catalog_item, page, and party FK lookups
CREATE INDEX IF NOT EXISTS restock_waitlist_org_item_status_idx
  ON ludy_crm.restock_waitlist (org_id, catalog_item_id, status, created_at ASC, id ASC);

-- migration-lint: cross-module #12849 supporting index for page_id composite FK
CREATE INDEX IF NOT EXISTS restock_waitlist_org_page_idx
  ON ludy_crm.restock_waitlist (org_id, page_id);

-- migration-lint: cross-module #12849 supporting index for party_id composite FK
CREATE INDEX IF NOT EXISTS restock_waitlist_org_party_idx
  ON ludy_crm.restock_waitlist (org_id, party_id);

-- migration-lint: cross-module #12849 apply standard tenant RLS on ludy_crm.restock_waitlist
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.restock_waitlist');

-- migration-lint: cross-module #12849 lock down ludy_crm.restock_waitlist grants to ludy_tenant only
REVOKE ALL ON ludy_crm.restock_waitlist FROM PUBLIC;
-- migration-lint: cross-module #12849 grant standard tenant table access on ludy_crm.restock_waitlist to ludy_tenant
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_crm.restock_waitlist TO ludy_tenant;

-- ============================================================================
-- 4. Restate ludy_social.landing_page_view(text) adding flash-sale & stock fields
-- ============================================================================
-- migration-lint: cross-module #12849 restate ludy_social.landing_page_view from 20270608010000 adding flash-sale pricing window and limited-quantity stock status on catalog items
CREATE OR REPLACE FUNCTION ludy_social.landing_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_org_name text;
  v_now timestamptz := pg_catalog.now();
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
          'flashPriceAmount', CASE WHEN ci.flash_price_amount IS NOT NULL THEN pg_catalog.trim_scale(ci.flash_price_amount)::text ELSE NULL END,
          'flashStartsAt', CASE WHEN ci.flash_starts_at IS NOT NULL THEN pg_catalog.to_char(ci.flash_starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
          'flashEndsAt', CASE WHEN ci.flash_ends_at IS NOT NULL THEN pg_catalog.to_char(ci.flash_ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
          'flashActive', (ci.flash_price_amount IS NOT NULL AND v_now >= ci.flash_starts_at AND v_now <= ci.flash_ends_at),
          'effectivePrice', pg_catalog.trim_scale(
            CASE
              WHEN ci.flash_price_amount IS NOT NULL AND v_now >= ci.flash_starts_at AND v_now <= ci.flash_ends_at
                THEN ci.flash_price_amount
              ELSE ci.unit_price
            END
          )::text,
          'quantityCap', ci.quantity_cap,
          'quantitySold', ci.quantity_sold,
          'remainingQuantity', CASE WHEN ci.quantity_cap IS NULL THEN NULL ELSE GREATEST(0, ci.quantity_cap - ci.quantity_sold) END,
          'outOfStock', ci.out_of_stock,
          'soldOut', (ci.out_of_stock OR (ci.quantity_cap IS NOT NULL AND ci.quantity_sold >= ci.quantity_cap)),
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

REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_view(text) TO ludy_app;

-- ============================================================================
-- 5. Restate ludy_social.landing_page_promo_preview(text, jsonb)
-- ============================================================================
-- migration-lint: cross-module #12849 restate ludy_social.landing_page_promo_preview from 20270608110000 applying active flash_price_amount and rejecting sold-out/exceeded quantity_cap items (P0004)
CREATE OR REPLACE FUNCTION ludy_social.landing_page_promo_preview(p_slug text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_now timestamptz := pg_catalog.now();
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_effective_price numeric(20, 4);
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_expired_quote_holds integer := 0;
  v_promo_discount numeric(20, 4) := 0;
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_applied numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid catalog preview' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    v_qty := v_qty_text::integer;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    IF v_cat.out_of_stock OR (v_cat.quantity_cap IS NOT NULL AND v_cat.quantity_sold + v_qty > v_cat.quantity_cap) THEN
      RAISE EXCEPTION 'catalog_item_out_of_stock' USING ERRCODE = 'P0004';
    END IF;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_effective_price := CASE
      WHEN v_cat.flash_price_amount IS NOT NULL AND v_now >= v_cat.flash_starts_at AND v_now <= v_cat.flash_ends_at
        THEN v_cat.flash_price_amount
      ELSE v_cat.unit_price
    END;

    -- Guard against flash-sale window closing between page render and checkout submission (#12849):
    -- when the client submits the displayed unit price, refuse with P0001 (409 LANDING_PAGE_STALE) if it changed.
    IF NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'expectedUnitPrice', '')), '') IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(pg_catalog.btrim(v_item ->> 'expectedUnitPrice'), 'numeric') THEN
        RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
      END IF;
      IF pg_catalog.btrim(v_item ->> 'expectedUnitPrice')::numeric <> v_effective_price THEN
        RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_effective_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
      AND pc.status = 'active'
      AND pc.restricted_party_id IS NULL
      AND (pc.starts_at IS NULL OR pc.starts_at <= v_now)
      AND (pc.expires_at IS NULL OR pc.expires_at > v_now)
      AND (pc.currency IS NULL OR pc.currency = v_currency)
      AND (pc.min_order_amount IS NULL OR v_subtotal >= pc.min_order_amount);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > v_now);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_amount_due := v_total - v_gc_applied;
  ELSE
    v_amount_due := v_total;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'valid', true,
    'promoCode', CASE WHEN v_promo_code IS NOT NULL THEN v_promo.code ELSE NULL END,
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'discountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'giftCardCode', CASE WHEN v_gc_code IS NOT NULL THEN v_gc.code_norm ELSE NULL END,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_social.landing_page_checkout(text, jsonb, text)
-- ============================================================================
-- migration-lint: cross-module #12849 restate ludy_social.landing_page_checkout carrying forward 20270609150000 affiliate attribution (#12847) and adding deterministic FOR UPDATE catalog-item locking, atomic quantity_sold + qty <= quantity_cap enforcement (P0004), active flash_price_amount pricing, and catalog_item_id stored on sales_order_line
CREATE OR REPLACE FUNCTION ludy_social.landing_page_checkout(p_slug text, p_payload jsonb, p_token_sha256 text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_buyer_name text;
  v_email text;
  v_phone text;
  v_phone_k text;
  v_shipping_address text;
  v_note text;
  v_consent text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_referral_code text;
  v_affiliate_code text;
  v_affiliate_partner_id uuid := NULL;
  v_affiliate_code_applied text := NULL;
  v_at_pos integer;
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_effective_price numeric(20, 4);
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_resolved_lines jsonb := '[]'::jsonb;
  v_line_no smallint := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_promo_code_id uuid := NULL;
  v_promo_code_applied text := NULL;
  v_promo_discount numeric(20, 4) := 0;
  v_expired_quote_holds integer := 0;
  v_party_uses integer := 0;
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_id uuid := NULL;
  v_gc_code_applied text := NULL;
  v_gc_applied numeric(20, 4) := 0;
  v_gc_new_balance numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
  v_bucket text;
  v_entity_id uuid;
  v_party_id uuid;
  v_party_ids uuid[];
  v_order_id uuid := ludy_kernel.uuid_v7();
  v_alloc record;
  v_year text;
  v_order_number text;
  v_payment_code text := NULL;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_seed bytea;
  v_cand text;
  v_attempt integer;
  v_i integer;
  v_submission_id uuid;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_page_id := pg_catalog.btrim(COALESCE(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(COALESCE(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at <> '' THEN
    IF NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
      RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
       <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
      RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_buyer_name := pg_catalog.btrim(COALESCE(p_payload ->> 'buyerName', COALESCE(p_payload ->> 'name', '')));
  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(COALESCE(p_payload ->> 'phone', ''));
  v_shipping_address := pg_catalog.btrim(COALESCE(p_payload ->> 'shippingAddress', ''));
  v_note := pg_catalog.btrim(COALESCE(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(COALESCE(p_payload ->> 'consentVersion', ''));
  v_utm_source := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'referrerHost', ''))), '');
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'referralCode', ''))), '');
  v_affiliate_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'affiliateCode', COALESCE(p_payload ->> 'ctv', '')))), '');

  -- Keep UTM/referrer/referral attribution strictly non-PII and non-enumerating.
  IF v_utm_source IS NOT NULL AND (pg_catalog.length(v_utm_source) > 80 OR v_utm_source !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_source ~ '[0-9]{7,}') THEN
    v_utm_source := NULL;
  END IF;
  IF v_utm_medium IS NOT NULL AND (pg_catalog.length(v_utm_medium) > 80 OR v_utm_medium !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_medium ~ '[0-9]{7,}') THEN
    v_utm_medium := NULL;
  END IF;
  IF v_utm_campaign IS NOT NULL AND (pg_catalog.length(v_utm_campaign) > 80 OR v_utm_campaign !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_campaign ~ '[0-9]{7,}') THEN
    v_utm_campaign := NULL;
  END IF;
  IF v_utm_content IS NOT NULL AND (pg_catalog.length(v_utm_content) > 80 OR v_utm_content !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_content ~ '[0-9]{7,}') THEN
    v_utm_content := NULL;
  END IF;
  IF v_utm_term IS NOT NULL AND (pg_catalog.length(v_utm_term) > 80 OR v_utm_term !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_term ~ '[0-9]{7,}') THEN
    v_utm_term := NULL;
  END IF;
  IF v_referrer_host IS NOT NULL AND (pg_catalog.length(v_referrer_host) > 253 OR v_referrer_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$') THEN
    v_referrer_host := NULL;
  END IF;
  IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
    v_referral_code := NULL;
  END IF;
  IF v_affiliate_code IS NOT NULL AND v_affiliate_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    v_affiliate_code := NULL;
  END IF;

  v_at_pos := pg_catalog.strpos(v_email, '@');
  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_buyer_name) NOT BETWEEN 1 AND 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_shipping_address) > 400
     OR pg_catalog.length(v_note) > 500
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  -- Validate selected item syntax and duplicates first, then acquire deterministic ascending-id FOR UPDATE locks
  -- on all requested catalog items to eliminate AB-BA deadlocks and prevent overselling under concurrent checkouts.
  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);
  END LOOP;

  -- Lock all requested catalog rows in ascending UUID order before reading or reserving stock.
  PERFORM 1
  FROM ludy_social.landing_page_catalog_item ci
  WHERE ci.org_id = v_page.org_id
    AND ci.page_id = v_page.id
    AND ci.id = ANY(v_seen_ids)
  ORDER BY ci.id ASC
  FOR UPDATE;

  -- Price and atomically reserve each requested catalog item from server-side catalog definitions ONLY.
  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    v_item_id := pg_catalog.lower(pg_catalog.btrim(v_item ->> 'itemId'))::uuid;
    v_qty := pg_catalog.btrim(v_item ->> 'quantity')::integer;

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;

    IF v_cat.out_of_stock OR (v_cat.quantity_cap IS NOT NULL AND v_cat.quantity_sold + v_qty > v_cat.quantity_cap) THEN
      RAISE EXCEPTION 'catalog_item_out_of_stock' USING ERRCODE = 'P0004';
    END IF;

    UPDATE ludy_social.landing_page_catalog_item
    SET quantity_sold = quantity_sold + v_qty,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_cat.id;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_effective_price := CASE
      WHEN v_cat.flash_price_amount IS NOT NULL AND v_now >= v_cat.flash_starts_at AND v_now <= v_cat.flash_ends_at
        THEN v_cat.flash_price_amount
      ELSE v_cat.unit_price
    END;

    -- Guard against flash-sale window closing between page render and checkout submission (#12849):
    -- when the client submits the displayed unit price, refuse with P0001 (409 LANDING_PAGE_STALE) if it changed.
    IF NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'expectedUnitPrice', '')), '') IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(pg_catalog.btrim(v_item ->> 'expectedUnitPrice'), 'numeric') THEN
        RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
      END IF;
      IF pg_catalog.btrim(v_item ->> 'expectedUnitPrice')::numeric <> v_effective_price THEN
        RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_effective_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
    v_line_no := v_line_no + 1;
    v_resolved_lines := v_resolved_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineNo', v_line_no,
        'description', v_cat.display_title,
        'unit', v_cat.unit,
        'quantity', v_qty,
        'unitPrice', v_effective_price,
        'vatRate', v_cat.vat_rate,
        'amount', v_line_amount,
        'vatAmount', v_line_vat,
        'stockItemId', CASE WHEN v_cat.source_kind = 'stock_item' THEN v_cat.source_id ELSE NULL END,
        'catalogItemId', v_cat.id
      )
    );
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  -- Serialize per landing page so the hourly cap holds under concurrent checkouts.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > v_now - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  -- Resolve org's default legal entity for numbering & VietQR bank lookup.
  SELECT le.id INTO v_entity_id
  FROM ludy_kernel.legal_entity le
  WHERE le.org_id = v_page.org_id
  ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
  LIMIT 1;
  IF v_entity_id IS NULL THEN
    RAISE EXCEPTION 'ORG_DEFAULT_ENTITY_MISSING' USING ERRCODE = '55000';
  END IF;

  -- Resolve or create canonical non-erased party (match by phone_key first, then lower(btrim(email))).
  v_party_id := NULL;
  IF v_phone <> '' THEN
    v_phone_k := ludy_kernel.phone_key(v_phone);
    IF v_phone_k IS NOT NULL THEN
      SELECT canonical.id INTO v_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party canonical
        ON canonical.org_id = p.org_id
       AND canonical.id = COALESCE(p.duplicate_of, p.id)
      WHERE p.org_id = v_page.org_id
        AND p.phone IS NOT NULL
        AND ludy_kernel.phone_key(p.phone) = v_phone_k
        AND p.erased_at IS NULL
        AND canonical.erased_at IS NULL
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1;
    END IF;
  END IF;
  IF v_party_id IS NULL AND v_email <> '' THEN
    SELECT canonical.id INTO v_party_id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party canonical
      ON canonical.org_id = p.org_id
     AND canonical.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = v_page.org_id
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
      AND p.erased_at IS NULL
      AND canonical.erased_at IS NULL
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  IF v_party_id IS NULL THEN
    INSERT INTO ludy_kernel.party (
      org_id, kind, name, phone, phone_trust, email, email_trust, address, source_trust, actor_origin, tainted
    )
    VALUES (
      v_page.org_id,
      'person',
      v_buyer_name,
      NULLIF(v_phone, ''),
      CASE WHEN v_phone <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_email, ''),
      CASE WHEN v_email <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_shipping_address, ''),
      'external',
      'ui',
      true
    )
    RETURNING id INTO v_party_id;
  END IF;

  -- Atomic Wave F1 promo validation & reservation under FOR UPDATE row lock (only when allow_promo_code is enabled).
  -- Party-restricted referral reward vouchers (restricted_party_id IS NOT NULL) are refused uniformly on public checkout (#12629).
  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
    FOR UPDATE;
    IF NOT FOUND
       OR v_promo.status <> 'active'
       OR v_promo.restricted_party_id IS NOT NULL
       OR (v_promo.starts_at IS NOT NULL AND v_promo.starts_at > v_now)
       OR (v_promo.expires_at IS NOT NULL AND v_promo.expires_at <= v_now)
       OR (v_promo.currency IS NOT NULL AND v_promo.currency <> v_currency)
       OR (v_promo.min_order_amount IS NOT NULL AND v_subtotal < v_promo.min_order_amount) THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < v_today;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.max_uses_per_party IS NOT NULL THEN
      SELECT COALESCE(pg_catalog.array_agg(p.id), ARRAY[v_party_id]::uuid[]) INTO v_party_ids
      FROM ludy_kernel.party p
      WHERE p.org_id = v_page.org_id
        AND (p.id = v_party_id OR p.duplicate_of = v_party_id);
      SELECT pg_catalog.count(*)::int INTO v_party_uses
      FROM ludy_crm.promo_redemption pr
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.party_id = ANY(v_party_ids)
        AND pr.status = 'applied'
        AND NOT (pr.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < v_today);
      IF v_party_uses >= v_promo.max_uses_per_party THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    v_promo_code_id := v_promo.id;
    v_promo_code_applied := v_promo.code;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  -- Optional atomic Gift Card / Store Credit redemption under FOR UPDATE row lock (#12629, Wave H3).
  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > v_now)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_new_balance := v_gc.balance_amount - v_gc_applied;
    v_gc_id := v_gc.id;
    v_gc_code_applied := v_gc.code_norm;
    v_amount_due := v_total - v_gc_applied;

    UPDATE ludy_crm.gift_card
    SET balance_amount = v_gc_new_balance,
        status = CASE WHEN v_gc_new_balance = 0 THEN 'depleted' ELSE 'active' END,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_gc.id;
  ELSE
    v_amount_due := v_total;
  END IF;

  SELECT a.period_key, a.number INTO v_alloc
  FROM ludy_kernel.number_allocate(v_page.org_id, v_entity_id, 'crm.sales_order', v_today, 'crm.sales_order', v_order_id) a;
  v_year := CASE WHEN v_alloc.period_key ~ '^[0-9]{4}' THEN pg_catalog.substr(v_alloc.period_key, 1, 4) ELSE pg_catalog.to_char(v_today, 'YYYY') END;
  v_order_number := 'DH-' OPERATOR(pg_catalog.||) v_year OPERATOR(pg_catalog.||) '-' OPERATOR(pg_catalog.||)
    CASE
      WHEN pg_catalog.length(v_alloc.number::text) >= 4 THEN v_alloc.number::text
      ELSE pg_catalog.lpad(v_alloc.number::text, 4, '0')
    END;

  -- Allocate unique VND VietQR payment transfer code (^LDYDH[A-Z0-9]{8}$).
  IF v_currency = 'VND' THEN
    FOR v_attempt IN 1..8 LOOP
      v_seed := pg_catalog.sha256(
        pg_catalog.convert_to(v_order_id::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) v_attempt::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) pg_catalog.gen_random_uuid()::text, 'UTF8')
      );
      v_cand := 'LDYDH';
      FOR v_i IN 0..7 LOOP
        v_cand := v_cand OPERATOR(pg_catalog.||) pg_catalog.substr(v_alphabet, (pg_catalog.get_byte(v_seed, v_i) % 32) + 1, 1);
      END LOOP;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order o
        WHERE o.org_id = v_page.org_id AND o.payment_code = v_cand
      ) THEN
        v_payment_code := v_cand;
        EXIT;
      END IF;
    END LOOP;
    IF v_payment_code IS NULL THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_CODE_EXHAUSTED' USING ERRCODE = '53000';
    END IF;
  END IF;

  -- Resolve optional single-level active affiliate collaborator code (strictly non-enumerating, anti-self-purchase, #12847).
  IF v_affiliate_code IS NOT NULL THEN
    SELECT ap.id, ap.code_norm
    INTO v_affiliate_partner_id, v_affiliate_code_applied
    FROM ludy_crm.affiliate_partner ap
    JOIN ludy_kernel.party ap_p0
      ON ap_p0.org_id = ap.org_id AND ap_p0.id = ap.party_id
    JOIN ludy_kernel.party ap_p
      ON ap_p.org_id = ap_p0.org_id AND ap_p.id = COALESCE(ap_p0.duplicate_of, ap_p0.id)
    WHERE ap.org_id = v_page.org_id
      AND ap.code_norm = v_affiliate_code
      AND ap.status = 'active'
      AND ap.erased_at IS NULL
      AND ap_p.erased_at IS NULL
      AND ap_p.id <> v_party_id
      AND ap_p0.id <> v_party_id
      AND NOT (
        v_email <> ''
        AND (
          (ap_p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p.email)) = v_email)
          OR (ap_p0.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p0.email)) = v_email)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm = v_email
          )
        )
      )
      AND NOT (
        v_phone_k IS NOT NULL
        AND (
          (ap_p.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p.phone) = v_phone_k)
          OR (ap_p0.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p0.phone) = v_phone_k)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'phone'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND ludy_kernel.phone_key(cp.value_norm) = v_phone_k
          )
        )
      )
    LIMIT 1;
  END IF;

  -- Create ONLY a pending_confirmation sales_order (NEVER posts ledger, invoice, or stock).
  INSERT INTO ludy_crm.sales_order (
    org_id, id, quote_id, deal_id, party_id, issuer_entity_id,
    number, order_date, status, currency,
    buyer_name, buyer_tax_code, buyer_address, buyer_email,
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, gift_card_id, gift_card_code, gift_card_applied_amount, total,
    affiliate_partner_id, affiliate_code,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_gc_id, v_gc_code_applied, v_gc_applied, v_total,
    v_affiliate_partner_id, v_affiliate_code_applied,
    v_payment_code, 'unpaid',
    NULL, NULL, 'landing_page', v_page.id,
    v_page.created_by
  );

  INSERT INTO ludy_crm.sales_order_line (
    org_id, order_id, line_no, kind, description, unit,
    quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
  )
  SELECT
    v_page.org_id,
    v_order_id,
    (l ->> 'lineNo')::smallint,
    'item',
    l ->> 'description',
    NULLIF(l ->> 'unit', ''),
    (l ->> 'quantity')::numeric(20, 6),
    (l ->> 'unitPrice')::numeric(24, 8),
    0,
    CASE WHEN (l ->> 'vatRate') = 'exempt' THEN 'KCT' ELSE (l ->> 'vatRate') END,
    (l ->> 'amount')::numeric(20, 4),
    (l ->> 'vatAmount')::numeric(20, 4),
    CASE WHEN NULLIF(l ->> 'stockItemId', '') IS NOT NULL THEN (l ->> 'stockItemId')::uuid ELSE NULL END,
    CASE WHEN NULLIF(l ->> 'catalogItemId', '') IS NOT NULL THEN (l ->> 'catalogItemId')::uuid ELSE NULL END
  FROM pg_catalog.jsonb_array_elements(v_resolved_lines) AS l;

  IF v_note <> '' THEN
    INSERT INTO ludy_crm.sales_order_line (
      org_id, order_id, line_no, kind, description, unit,
      quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
    )
    VALUES (
      v_page.org_id,
      v_order_id,
      (v_line_no + 1)::smallint,
      'text',
      pg_catalog.left(v_note, 500),
      NULL,
      NULL,
      NULL,
      0,
      NULL,
      0,
      0,
      NULL,
      NULL
    );
  END IF;

  IF v_promo_code_id IS NOT NULL THEN
    UPDATE ludy_crm.promo_code
    SET redemption_count = redemption_count + 1,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_promo_code_id;

    INSERT INTO ludy_crm.promo_redemption (
      org_id, promo_code_id, target_kind, quote_id, sales_order_id, party_id,
      currency, order_subtotal, discount_amount, status, applied_by
    )
    VALUES (
      v_page.org_id, v_promo_code_id, 'sales_order', NULL, v_order_id, v_party_id,
      v_currency, v_subtotal, v_promo_discount, 'applied', v_page.created_by
    );
  END IF;

  IF v_gc_id IS NOT NULL AND v_gc_applied > 0 THEN
    INSERT INTO ludy_crm.gift_card_ledger (
      org_id, gift_card_id, entry_kind, delta_amount, balance_after, currency,
      quote_id, sales_order_id, party_id, note, actor_user_id, occurred_at
    )
    VALUES (
      v_page.org_id, v_gc_id, 'redeem', -v_gc_applied, v_gc_new_balance, v_currency,
      NULL, v_order_id, v_party_id, 'landing_page_checkout', NULL, v_now
    );
  END IF;

  -- Issue public capability-token order link (30 days; raw token never stored in Postgres).
  INSERT INTO ludy_crm.sales_order_link (
    org_id, order_id, token_sha256, expires_at, created_by
  )
  VALUES (
    v_page.org_id, v_order_id, p_token_sha256, v_now + interval '30 days', v_page.created_by
  );

  -- Record strictly PII-free order submission row.
  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, party_id, sales_order_id, promo_code_id,
    submission_kind, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, v_party_id, v_order_id, v_promo_code_id,
    'order', 'queued', v_consent, false,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id INTO v_submission_id;

  -- Enqueue ZERO-PII worker notice for Wave F4 attribution, loyalty rollup, activity log, referral attribution, and Dy wake.
  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'orgId', v_page.org_id,
      'submissionId', v_submission_id,
      'pageId', v_page.id,
      'pageSlug', v_page.slug,
      'orderId', v_order_id,
      'partyId', v_party_id,
      'placedOn', v_today::text,
      'amount', pg_catalog.trim_scale(v_total)::text,
      'currency', v_currency,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host,
      'referralCode', v_referral_code
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page_checkout', v_bucket, v_body);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orderId', v_order_id,
    'orderNumber', v_order_number,
    'submissionId', v_submission_id,
    'status', 'pending_confirmation',
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'promoCode', v_promo_code_applied,
    'promoDiscountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'giftCardCode', v_gc_code_applied,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text,
    'paymentCode', v_payment_code
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;

-- ============================================================================
-- 7. Public definer ludy_social.landing_page_restock_waitlist_join(text, jsonb)
-- ============================================================================
-- migration-lint: cross-module #12849 public definer ludy_social.landing_page_restock_waitlist_join checks org_app_on(social) and org_app_on(crm), stores contact details strictly on ludy_kernel.party, and inserts one non-PII row in ludy_crm.restock_waitlist with uniform opaque response
CREATE OR REPLACE FUNCTION ludy_social.landing_page_restock_waitlist_join(p_slug text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_cat ludy_social.landing_page_catalog_item;
  v_now timestamptz := pg_catalog.now();
  v_expected_page_id text;
  v_expected_updated_at text;
  v_item_id_text text;
  v_item_id uuid;
  v_name text;
  v_email text;
  v_phone text;
  v_phone_k text;
  v_consent text;
  v_at_pos integer;
  v_party_id uuid;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid restock waitlist submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Bind waitlist join to the exact page ID and config timestamp rendered to the visitor so slug
  -- reassignment across orgs or mid-session config edits cannot route PII or consent elsewhere.
  v_expected_page_id := pg_catalog.btrim(COALESCE(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(COALESCE(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at = '' OR NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
    RAISE EXCEPTION 'invalid restock waitlist submission' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
     <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;

  v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'catalogItemId', '')));
  v_name := pg_catalog.btrim(COALESCE(p_payload ->> 'name', ''));
  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(COALESCE(p_payload ->> 'phone', ''));
  v_consent := pg_catalog.btrim(COALESCE(p_payload ->> 'consentVersion', ''));
  v_at_pos := pg_catalog.strpos(v_email, '@');

  IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_name) > 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid restock waitlist submission' USING ERRCODE = '22023';
  END IF;
  v_item_id := v_item_id_text::uuid;

  SELECT ci.* INTO v_cat
  FROM ludy_social.landing_page_catalog_item ci
  WHERE ci.org_id = v_page.org_id
    AND ci.page_id = v_page.id
    AND ci.id = v_item_id
    AND ci.active
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid restock waitlist submission' USING ERRCODE = '22023';
  END IF;

  -- Waitlist joins are strictly for sold-out items (manually marked out_of_stock or quantity_sold >= quantity_cap).
  IF NOT (v_cat.out_of_stock OR (v_cat.quantity_cap IS NOT NULL AND v_cat.quantity_sold >= v_cat.quantity_cap)) THEN
    RAISE EXCEPTION 'catalog_item_in_stock' USING ERRCODE = 'P0005';
  END IF;

  -- Serialize per landing page so the hourly cap and per-item waiting cap hold under concurrent requests.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.restock_waitlist:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_crm.restock_waitlist rw
    WHERE rw.org_id = v_page.org_id
      AND rw.page_id = v_page.id
      AND rw.created_at > v_now - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'restock waitlist limit reached' USING ERRCODE = '54000';
  END IF;

  -- Resolve or create canonical non-erased party. Never mutate an existing party from an unauthenticated join:
  -- when the visitor submits an email, only match a phone-matched party if it already carries that exact email;
  -- otherwise match by email or create a separate unverified, tainted party holding the submitted contact details.
  v_party_id := NULL;
  IF v_phone <> '' THEN
    v_phone_k := ludy_kernel.phone_key(v_phone);
    IF v_phone_k IS NOT NULL THEN
      SELECT canonical.id INTO v_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party canonical
        ON canonical.org_id = p.org_id
       AND canonical.id = COALESCE(p.duplicate_of, p.id)
      WHERE p.org_id = v_page.org_id
        AND p.phone IS NOT NULL
        AND ludy_kernel.phone_key(p.phone) = v_phone_k
        AND p.erased_at IS NULL
        AND canonical.erased_at IS NULL
        AND (
          v_email = ''
          OR (canonical.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(canonical.email)) = v_email)
        )
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1;
    END IF;
  END IF;
  IF v_party_id IS NULL AND v_email <> '' THEN
    SELECT canonical.id INTO v_party_id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party canonical
      ON canonical.org_id = p.org_id
     AND canonical.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = v_page.org_id
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
      AND canonical.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(canonical.email)) = v_email
      AND p.erased_at IS NULL
      AND canonical.erased_at IS NULL
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  -- If the canonical contact (or any duplicate merged into it) already has an active waiting row for this item, succeed silently with the exact same response.
  IF v_party_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM ludy_crm.restock_waitlist rw
    JOIN ludy_kernel.party rp
      ON rp.org_id = rw.org_id
     AND rp.id = rw.party_id
    WHERE rw.org_id = v_page.org_id
      AND rw.catalog_item_id = v_cat.id
      AND rw.status = 'waiting'
      AND COALESCE(rp.duplicate_of, rp.id) = v_party_id
  ) THEN
    RETURN pg_catalog.jsonb_build_object('accepted', true);
  END IF;

  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_crm.restock_waitlist rw
    WHERE rw.org_id = v_page.org_id
      AND rw.catalog_item_id = v_cat.id
      AND rw.status = 'waiting'
  ) >= 500 THEN
    RAISE EXCEPTION 'restock waitlist limit reached' USING ERRCODE = '54000';
  END IF;

  IF v_party_id IS NULL THEN
    INSERT INTO ludy_kernel.party (
      org_id, kind, name, phone, phone_trust, email, email_trust, source_trust, actor_origin, tainted
    )
    VALUES (
      v_page.org_id,
      'person',
      COALESCE(NULLIF(v_name, ''), NULLIF(v_email, ''), NULLIF(v_phone, '')),
      NULLIF(v_phone, ''),
      CASE WHEN v_phone <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_email, ''),
      CASE WHEN v_email <> '' THEN 'unverified' ELSE NULL END,
      'external',
      'ui',
      true
    )
    RETURNING id INTO v_party_id;
  END IF;

  INSERT INTO ludy_crm.restock_waitlist (
    org_id, page_id, catalog_item_id, party_id, status, consent_version, consented_at
  )
  VALUES (
    v_page.org_id, v_page.id, v_cat.id, v_party_id, 'waiting', v_consent, v_now
  )
  ON CONFLICT (org_id, catalog_item_id, party_id) WHERE status = 'waiting' DO NOTHING;

  -- Return identical opaque body for new and already-waiting contacts (zero PII, UUID, or membership disclosure).
  RETURN pg_catalog.jsonb_build_object('accepted', true);
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_restock_waitlist_join(text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_restock_waitlist_join(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_restock_waitlist_join(text, jsonb) TO ludy_app;

-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) verbatim adding ludy_crm.restock_waitlist
-- ============================================================================
-- migration-lint: cross-module #12849 org_purge restates the full cross-module table list from 20270610020000_ludy_kernel_org_purge_post_seal_state.sql verbatim, adding ludy_crm.restock_waitlist ahead of ludy_social.landing_page_catalog_item and ludy_kernel.party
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
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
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
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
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
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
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
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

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

-- migration-lint: cross-module #12849 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12849 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12849 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12849 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
