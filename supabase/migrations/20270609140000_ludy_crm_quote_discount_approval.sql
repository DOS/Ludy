-- SPDX-License-Identifier: AGPL-3.0-only
-- An optional quote discount threshold (#11936, docs/plan/crm-quotes.md question O2). NULL (the default) is off: every org sends quotes as before.
--
-- ludy_crm.quote_setting  gains discount_approval_threshold_pct, written by an owner or an admin only (the table's restrictive policies already hold that).
-- ludy_crm.quote          gains who asked for and who gave the approval of a discount, each bound to the version of the draft it was about (every save raises
--                         it). The database also keeps a digest of the approved lines, which it computes itself, so an approval never covers other lines.
-- ludy_crm.quote_discount_guard  a trigger of its own beside quote_guard (whose body is unchanged): only a person who is an owner or an admin records an approval, in their own name and
--                         for the draft's current version, and a member's send of a quote above the threshold needs that approval. The rule is the one of modules/crm/src/quote-discount.ts.
-- No table is added, so the org purge is unchanged. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.quote_setting ADD COLUMN IF NOT EXISTS discount_approval_threshold_pct numeric(5,2);
ALTER TABLE ludy_crm.quote_setting DROP CONSTRAINT IF EXISTS quote_setting_discount_threshold_check;
ALTER TABLE ludy_crm.quote_setting
  ADD CONSTRAINT quote_setting_discount_threshold_check
  CHECK (discount_approval_threshold_pct IS NULL OR (discount_approval_threshold_pct >= 0 AND discount_approval_threshold_pct <= 100));
GRANT UPDATE (discount_approval_threshold_pct) ON ludy_crm.quote_setting TO ludy_tenant;

ALTER TABLE ludy_crm.quote
  ADD COLUMN IF NOT EXISTS discount_requested_version integer,
  ADD COLUMN IF NOT EXISTS discount_requested_by uuid REFERENCES ludy_kernel.user_account(id),
  ADD COLUMN IF NOT EXISTS discount_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS discount_approved_version integer,
  ADD COLUMN IF NOT EXISTS discount_approved_by uuid REFERENCES ludy_kernel.user_account(id),
  ADD COLUMN IF NOT EXISTS discount_approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS discount_approved_pct numeric(5,2),
  ADD COLUMN IF NOT EXISTS discount_approved_digest text;
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_discount_requested_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_discount_requested_check
  CHECK ((discount_requested_version IS NULL) = (discount_requested_by IS NULL) AND (discount_requested_version IS NULL) = (discount_requested_at IS NULL));
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_discount_approved_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_discount_approved_check
  CHECK ((discount_approved_version IS NULL) = (discount_approved_by IS NULL) AND (discount_approved_version IS NULL) = (discount_approved_at IS NULL)
    AND (discount_approved_version IS NULL) = (discount_approved_pct IS NULL) AND (discount_approved_version IS NULL) = (discount_approved_digest IS NULL));
-- discount_approved_digest has no UPDATE grant: only the guard below writes it.
GRANT UPDATE (discount_requested_version, discount_requested_by, discount_requested_at, discount_approved_version, discount_approved_by, discount_approved_at, discount_approved_pct)
  ON ludy_crm.quote TO ludy_tenant;

-- The drafts waiting for an owner or an admin (Home's read): few rows, found without reading every quote.
CREATE INDEX IF NOT EXISTS quote_discount_requested_idx
  ON ludy_crm.quote (org_id, discount_requested_at)
  WHERE status = 'draft' AND discount_requested_version IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_crm.quote_discount_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_asked boolean;
  v_decided boolean;
  v_manager boolean;
  v_threshold numeric;
  v_promo_kind text;
  v_promo_value numeric;
  v_promo_max numeric;
  v_fixed_bonus numeric;
  v_excess numeric;
  v_excess_cap numeric;
  v_digest text;
BEGIN
  -- As quote_guard: the system context and a statement with no context at all are not held.
  IF v_actor IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.discount_requested_version IS NOT NULL OR NEW.discount_approved_version IS NOT NULL OR NEW.discount_approved_digest IS NOT NULL THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is created with no discount request or approval';
    END IF;
    RETURN NEW;
  END IF;

  v_asked := (NEW.discount_requested_version, NEW.discount_requested_by, NEW.discount_requested_at)
             IS DISTINCT FROM (OLD.discount_requested_version, OLD.discount_requested_by, OLD.discount_requested_at);
  v_decided := (NEW.discount_approved_version, NEW.discount_approved_by, NEW.discount_approved_at, NEW.discount_approved_pct)
               IS DISTINCT FROM (OLD.discount_approved_version, OLD.discount_approved_by, OLD.discount_approved_at, OLD.discount_approved_pct);
  IF NOT v_asked AND NOT v_decided AND NOT (OLD.status = 'draft' AND NEW.status = 'sent') THEN
    RETURN NEW;
  END IF;

  IF v_asked OR v_decided THEN
    -- Of a draft as it stands: never together with an edit (a new version) or a send.
    IF OLD.status <> 'draft' OR NEW.status <> 'draft' OR NEW.version IS DISTINCT FROM OLD.version THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a discount is asked for and approved on a draft as it was saved';
    END IF;
    IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
      RAISE EXCEPTION 'QUOTE_DISCOUNT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a person asks for or approves a discount';
    END IF;
    IF v_asked AND NEW.discount_requested_version IS NOT NULL
       AND (NEW.discount_requested_version IS DISTINCT FROM OLD.version OR NEW.discount_requested_by IS DISTINCT FROM v_user) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a discount request names the draft''s version and the person asking';
    END IF;
  END IF;

  IF NEW.promo_code_id IS NOT NULL THEN
    SELECT p.discount_kind, p.discount_value, p.max_discount_amount
      INTO v_promo_kind, v_promo_value, v_promo_max
      FROM ludy_crm.promo_code p
      WHERE p.org_id = NEW.org_id AND p.id = NEW.promo_code_id;
    IF NOT FOUND THEN
      v_promo_kind := 'fixed';
      v_promo_value := GREATEST(COALESCE(NEW.promo_discount_amount, 0), 0);
      v_promo_max := NULL;
    END IF;
  ELSIF COALESCE(NEW.promo_discount_amount, 0) > 0 THEN
    v_promo_kind := 'fixed';
    v_promo_value := NEW.promo_discount_amount;
    v_promo_max := NULL;
  END IF;

  -- What an approval covers: the currency, quote-level promo code terms and amount, and every line as stored now.
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
           pg_catalog.jsonb_build_array(
             NEW.currency,
             NEW.promo_code_id,
             COALESCE(NEW.promo_discount_amount, 0),
             v_promo_kind,
             v_promo_value,
             v_promo_max,
             pg_catalog.jsonb_agg(
               pg_catalog.jsonb_build_array(l.line_no, l.kind, l.description, l.unit, l.quantity, l.unit_price, l.discount_percent, l.vat_rate, l.optional, l.selected) ORDER BY l.line_no)
           )::text,
           'UTF8')), 'hex')
    INTO v_digest
    FROM ludy_crm.quote_line l
    WHERE l.org_id = OLD.org_id AND l.quote_id = OLD.id;

  v_manager := v_actor = 'user' AND EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin'));

  IF v_decided THEN
    IF NOT v_manager THEN
      RAISE EXCEPTION 'QUOTE_DISCOUNT_MANAGER_ONLY' USING ERRCODE = '42501', DETAIL = 'only an owner or an admin approves a discount';
    END IF;
    IF NEW.discount_approved_version IS NOT NULL
       AND (NEW.discount_approved_version IS DISTINCT FROM OLD.version OR NEW.discount_approved_by IS DISTINCT FROM v_user) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a discount approval names the draft''s version and the approver';
    END IF;
    NEW.discount_approved_digest := CASE WHEN NEW.discount_approved_version IS NULL THEN NULL ELSE v_digest END;
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'sent' AND NOT v_manager
     AND (OLD.discount_approved_version IS DISTINCT FROM OLD.version OR OLD.discount_approved_digest IS DISTINCT FROM v_digest) THEN
    SELECT s.discount_approval_threshold_pct INTO v_threshold FROM ludy_crm.quote_setting s WHERE s.org_id = NEW.org_id;
    IF v_threshold IS NOT NULL AND v_threshold < 100 THEN
      -- Above the threshold when some non-empty choice of the optional lines (combined with the promo code's live terms) is.
      IF v_promo_kind = 'percent' THEN
        v_promo_value := LEAST(GREATEST(COALESCE(v_promo_value, 0), 0), 100);
        SELECT COALESCE(pg_catalog.sum(
                 CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * ((l.discount_percent + v_promo_value * (100 - l.discount_percent) / 100) - v_threshold), 0)
                      ELSE l.quantity * l.unit_price * ((l.discount_percent + v_promo_value * (100 - l.discount_percent) / 100) - v_threshold) END), 0)
          INTO v_excess
          FROM ludy_crm.quote_line l
          WHERE l.org_id = NEW.org_id AND l.quote_id = NEW.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0;
        IF v_excess > 0 AND v_promo_max IS NOT NULL THEN
          SELECT CASE
                   WHEN pg_catalog.bool_or(NOT l.optional OR l.discount_percent > v_threshold) THEN
                     COALESCE(pg_catalog.sum(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - v_threshold), 0)
                                                  ELSE l.quantity * l.unit_price * (l.discount_percent - v_threshold) END), 0)
                     + 100 * GREATEST(v_promo_max, 0)
                   ELSE
                     COALESCE(pg_catalog.max(l.quantity * l.unit_price * (l.discount_percent - v_threshold)) + 100 * GREATEST(v_promo_max, 0), 0)
                 END
            INTO v_excess_cap
            FROM ludy_crm.quote_line l
            WHERE l.org_id = NEW.org_id AND l.quote_id = NEW.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0;
          v_excess := LEAST(v_excess, v_excess_cap);
        END IF;
      ELSE
        v_fixed_bonus := CASE
                           WHEN v_promo_kind = 'fixed' THEN GREATEST(LEAST(COALESCE(v_promo_value, 0), COALESCE(v_promo_max, COALESCE(v_promo_value, 0))), 0)
                           ELSE 0
                         END;
        SELECT CASE
                 WHEN pg_catalog.bool_or(NOT l.optional OR l.discount_percent > v_threshold) THEN
                   COALESCE(pg_catalog.sum(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - v_threshold), 0)
                                                ELSE l.quantity * l.unit_price * (l.discount_percent - v_threshold) END), 0)
                   + 100 * v_fixed_bonus
                 ELSE
                   COALESCE(pg_catalog.max(l.quantity * l.unit_price * (l.discount_percent - v_threshold)) + 100 * v_fixed_bonus, 0)
               END
          INTO v_excess
          FROM ludy_crm.quote_line l
          WHERE l.org_id = NEW.org_id AND l.quote_id = NEW.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0;
      END IF;
      IF v_excess > 0 THEN
        RAISE EXCEPTION 'QUOTE_DISCOUNT_APPROVAL_REQUIRED' USING ERRCODE = '42501', DETAIL = 'a discount above the threshold is approved by an owner or an admin before a member sends it';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_discount_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS quote_discount_guard ON ludy_crm.quote;
CREATE TRIGGER quote_discount_guard BEFORE INSERT OR UPDATE ON ludy_crm.quote
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.quote_discount_guard();
ALTER TABLE ludy_crm.quote ENABLE ALWAYS TRIGGER quote_discount_guard;
