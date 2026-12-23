-- SPDX-License-Identifier: AGPL-3.0-only
-- Public quote customer decline and revision request with zero-PII Dy wake (Issue #11935, plan docs/plan/crm-quotes.md O1).
-- Adds non-tenant-updatable customer response columns to ludy_crm.quote, updates ludy_crm.quote_guard()
-- without weakening frozen-quote, accepted_envelope_id, or human-only payment invariants, extends
-- ludy_crm.quote_link_view(text) and ludy_crm.quote_link_accept(...), adds atomic SECURITY DEFINER
-- ludy_crm.quote_link_decline(text, text, text, text, text), and registers zero-PII Dy wake types
-- engage.quote_declined and engage.quote_revision_requested in ludy_kernel.mcp_wake_event_type.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Customer public decline / revision-request columns on ludy_crm.quote
-- ---------------------------------------------------------------------------
-- Never granted UPDATE to ludy_tenant (matching accepted_* columns): written solely by the
-- SECURITY DEFINER public-link function ludy_crm.quote_link_decline(...).
ALTER TABLE ludy_crm.quote
  ADD COLUMN IF NOT EXISTS customer_response_action text,
  ADD COLUMN IF NOT EXISTS customer_response_reason_code text,
  ADD COLUMN IF NOT EXISTS customer_response_note text,
  ADD COLUMN IF NOT EXISTS customer_response_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_response_idempotency_key text;

ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_customer_response_action_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_customer_response_action_check
  CHECK (customer_response_action IS NULL OR customer_response_action IN ('decline', 'request_revision'));

ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_customer_response_reason_code_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_customer_response_reason_code_check
  CHECK (customer_response_reason_code IS NULL OR customer_response_reason_code IN ('price', 'scope', 'timeline', 'other'));

ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_customer_response_note_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_customer_response_note_check
  CHECK (
    customer_response_note IS NULL
    OR (
      pg_catalog.length(customer_response_note) <= 500
      AND customer_response_note !~ '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]'
    )
  );

ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_customer_response_idempotency_key_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_customer_response_idempotency_key_check
  CHECK (customer_response_idempotency_key IS NULL OR customer_response_idempotency_key ~ '^[A-Za-z0-9_-]{8,64}$');

CREATE INDEX IF NOT EXISTS quote_customer_response_idx
  ON ludy_crm.quote (org_id, customer_response_at DESC)
  WHERE customer_response_action IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Restate ludy_crm.quote_guard() to protect customer_response_* columns
--    while preserving all frozen-quote, accepted_envelope_id, and #6822 payment invariants
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.quote_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_source ludy_crm.quote;
  v_old jsonb;
  v_new jsonb;
  -- The columns an edit, a send and a revision's own save are allowed to change as bookkeeping.
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
  v_pay_propose_cols text[] := ARRAY['payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id'];
  v_pay_paid_cols text[] := ARRAY['payment_status', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'];
BEGIN
  -- Hard database-level invariant (#6822): NO actor (not even system, agent, or MCP) can mark a quote
  -- paid except a real human user session (`ctx_actor_type() = 'user'` with a non-null `ctx_user_id()`).
  -- System contexts (`'system'`), agent contexts, and MCP write contexts (`'agent'` with NULL `ctx_user_id()`) are all refused.
  -- Only superuser/migration statements with no runtime context (`v_actor IS NULL`) bypass this check.
  IF v_actor IS NOT NULL THEN
    IF TG_OP = 'INSERT' AND NEW.payment_status = 'paid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'a quote cannot be created as paid';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may confirm a quote as paid';
      END IF;
      IF OLD.status NOT IN ('sent', 'accepted')
         OR NEW.payment_paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
         OR NEW.payment_paid_at IS NULL
         OR NEW.payment_paid_source IS NULL
         OR NEW.payment_paid_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'paid confirmation requires a sent or accepted quote, the confirming user, timestamp, source and exact total';
      END IF;
    END IF;
  END IF;

  -- Only the system context and a statement with no context at all are not held for other transitions: any other actor (a person, an agent) is.
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only a draft quote is deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- A row for another org is the tenant policy's to refuse (its own message), not this guard's.
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.sent_via IS NOT NULL OR NEW.first_viewed_at IS NOT NULL
       OR NEW.decided_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.accepted_envelope_id IS NOT NULL
       OR NEW.accepted_by_name IS NOT NULL OR NEW.accepted_note IS NOT NULL OR NEW.accepted_at IS NOT NULL
       OR NEW.accepted_line_nos IS NOT NULL OR NEW.accepted_idempotency_key IS NOT NULL
       OR NEW.customer_response_action IS NOT NULL OR NEW.customer_response_reason_code IS NOT NULL
       OR NEW.customer_response_note IS NOT NULL OR NEW.customer_response_at IS NOT NULL
       OR NEW.customer_response_idempotency_key IS NOT NULL
       OR NEW.sent_pdf_sha256 IS NOT NULL OR NEW.sent_localization_pack IS NOT NULL
       OR NEW.issuer_entity_id IS NOT NULL OR NEW.buyer_name IS NOT NULL
       OR NEW.buyer_tax_code IS NOT NULL OR NEW.buyer_address IS NOT NULL OR NEW.buyer_email IS NOT NULL
       OR NEW.seller_name IS NOT NULL OR NEW.seller_tax_code IS NOT NULL OR NEW.seller_address IS NOT NULL OR NEW.seller_phone IS NOT NULL OR NEW.seller_email IS NOT NULL OR NEW.seller_bank_note IS NOT NULL
       OR NEW.seller_logo_file_id IS NOT NULL OR NEW.seller_logo_frozen
       OR NEW.payment_code IS NOT NULL OR NEW.payment_status <> 'unpaid'
       OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
       OR NEW.payment_dismissed_source IS NOT NULL OR NEW.payment_dismissed_ref_id IS NOT NULL
       OR NEW.payment_paid_at IS NOT NULL OR NEW.payment_paid_by IS NOT NULL OR NEW.payment_paid_source IS NOT NULL OR NEW.payment_paid_ref_id IS NOT NULL OR NEW.payment_paid_amount IS NOT NULL THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is created as a fresh draft';
    END IF;
    IF NEW.revises_id IS NOT NULL THEN
      SELECT q.* INTO v_source FROM ludy_crm.quote q WHERE q.org_id = NEW.org_id AND q.id = NEW.revises_id;
      IF v_source.id IS NULL OR v_source.deal_id IS DISTINCT FROM NEW.deal_id OR v_source.party_id IS DISTINCT FROM NEW.party_id
         OR v_source.status NOT IN ('sent', 'declined') OR NEW.revision IS DISTINCT FROM v_source.revision + 1 THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a revision names a sent or declined quote of the same deal and customer, and the next revision number';
      END IF;
    ELSIF NEW.revision <> 1 THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote that revises none is revision 1';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  -- A statement that changes nothing changes nothing, whoever runs it and whatever the quote's state.
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.deal_id, NEW.party_id, NEW.revises_id, NEW.revision, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.deal_id, OLD.party_id, OLD.revises_id, OLD.revision, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'QUOTE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a quote keeps its deal, its customer, the quote it revises and its revision';
  END IF;
  IF OLD.status = 'draft' THEN
    IF NEW.status = 'draft' THEN
      -- An edit changes the Q1 columns (including currency while draft) only.
      IF (NEW.number, NEW.sent_at, NEW.sent_via, NEW.first_viewed_at, NEW.decided_at, NEW.decline_reason, NEW.accepted_envelope_id,
          NEW.accepted_by_name, NEW.accepted_note, NEW.accepted_at, NEW.accepted_line_nos, NEW.accepted_idempotency_key,
          NEW.customer_response_action, NEW.customer_response_reason_code, NEW.customer_response_note, NEW.customer_response_at, NEW.customer_response_idempotency_key,
          NEW.sent_pdf_sha256, NEW.sent_localization_pack,
          NEW.issuer_entity_id, NEW.buyer_name, NEW.buyer_tax_code, NEW.buyer_address, NEW.buyer_email,
          NEW.seller_name, NEW.seller_tax_code, NEW.seller_address, NEW.seller_phone, NEW.seller_email, NEW.seller_bank_note, NEW.seller_logo_file_id, NEW.seller_logo_frozen,
          NEW.payment_code, NEW.payment_status, NEW.payment_proposed_at, NEW.payment_proposed_source, NEW.payment_proposed_ref_id, NEW.payment_proposed_amount, NEW.payment_dismissed_source, NEW.payment_dismissed_ref_id,
          NEW.payment_paid_at, NEW.payment_paid_by, NEW.payment_paid_source, NEW.payment_paid_ref_id, NEW.payment_paid_amount)
         IS DISTINCT FROM (OLD.number, OLD.sent_at, OLD.sent_via, OLD.first_viewed_at, OLD.decided_at, OLD.decline_reason, OLD.accepted_envelope_id,
          OLD.accepted_by_name, OLD.accepted_note, OLD.accepted_at, OLD.accepted_line_nos, OLD.accepted_idempotency_key,
          OLD.customer_response_action, OLD.customer_response_reason_code, OLD.customer_response_note, OLD.customer_response_at, OLD.customer_response_idempotency_key,
          OLD.sent_pdf_sha256, OLD.sent_localization_pack,
          OLD.issuer_entity_id, OLD.buyer_name, OLD.buyer_tax_code, OLD.buyer_address, OLD.buyer_email,
          OLD.seller_name, OLD.seller_tax_code, OLD.seller_address, OLD.seller_phone, OLD.seller_email, OLD.seller_bank_note, OLD.seller_logo_file_id, OLD.seller_logo_frozen,
          OLD.payment_code, OLD.payment_status, OLD.payment_proposed_at, OLD.payment_proposed_source, OLD.payment_proposed_ref_id, OLD.payment_proposed_amount, OLD.payment_dismissed_source, OLD.payment_dismissed_ref_id,
          OLD.payment_paid_at, OLD.payment_paid_by, OLD.payment_paid_source, OLD.payment_paid_ref_id, OLD.payment_paid_amount) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a draft is sent by the send command, not edited into a sent one';
      END IF;
    ELSIF NEW.status = 'sent' THEN
      -- The send: what the customer will see is what was saved (the totals, the currency, the validity, the notes and the terms do not change in the same statement).
      IF (NEW.subtotal, NEW.vat_amount, NEW.total, NEW.valid_until, NEW.remarks, NEW.terms, NEW.currency)
         IS DISTINCT FROM (OLD.subtotal, OLD.vat_amount, OLD.total, OLD.valid_until, OLD.remarks, OLD.terms, OLD.currency) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is sent as it was saved';
      END IF;
      IF NEW.number IS NULL OR NEW.number !~ '^BG-[0-9]{4}-[0-9]{4,}$' OR NEW.sent_at IS NULL OR NEW.sent_via IS NULL OR NEW.issuer_entity_id IS NULL OR NEW.buyer_name IS NULL OR NEW.seller_name IS NULL
         OR NEW.sent_pdf_sha256 IS NULL OR NEW.sent_pdf_sha256 !~ '^[0-9a-f]{64}$'
         OR (NEW.sent_localization_pack IS NOT NULL AND NEW.sent_localization_pack NOT IN ('vn', 'global'))
         OR NEW.first_viewed_at IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.accepted_envelope_id IS NOT NULL
         OR NEW.accepted_by_name IS NOT NULL OR NEW.accepted_note IS NOT NULL OR NEW.accepted_at IS NOT NULL
         OR NEW.accepted_line_nos IS NOT NULL OR NEW.accepted_idempotency_key IS NOT NULL
         OR NEW.customer_response_action IS NOT NULL OR NEW.customer_response_reason_code IS NOT NULL
         OR NEW.customer_response_note IS NOT NULL OR NEW.customer_response_at IS NOT NULL
         OR NEW.customer_response_idempotency_key IS NOT NULL
         OR (NEW.payment_code IS NOT NULL AND (NEW.currency <> 'VND' OR NEW.payment_code !~ '^LDYQ[A-Z0-9]{8}$'))
         OR NEW.payment_status <> 'unpaid'
         OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
         OR NEW.payment_dismissed_source IS NOT NULL OR NEW.payment_dismissed_ref_id IS NOT NULL
         OR NEW.payment_paid_at IS NOT NULL OR NEW.payment_paid_by IS NOT NULL OR NEW.payment_paid_source IS NOT NULL OR NEW.payment_paid_ref_id IS NOT NULL OR NEW.payment_paid_amount IS NOT NULL THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has its number, time, way, issuing entity, seller, buyer and sent pdf digest, and none of the decision or paid facts';
      END IF;
      IF NEW.total <= 0 OR NEW.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1
         OR NEW.sent_at < pg_catalog.now() - pg_catalog.make_interval(days => 1) OR NEW.sent_at > pg_catalog.now() + pg_catalog.make_interval(days => 1) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has a total above zero, a validity that has not passed and a send time of now';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM ludy_crm.quote_line l WHERE l.org_id = NEW.org_id AND l.quote_id = NEW.id AND l.kind = 'item' AND l.selected) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has a selected priced line';
      END IF;
      -- A revision keeps the number of the quote it revises.
      IF NEW.revises_id IS NOT NULL THEN
        SELECT q.* INTO v_source FROM ludy_crm.quote q WHERE q.org_id = NEW.org_id AND q.id = NEW.revises_id;
        IF v_source.id IS NULL OR v_source.number IS DISTINCT FROM NEW.number OR v_source.status NOT IN ('sent', 'declined') THEN
          RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a revision is sent under the number of the quote it revises';
        END IF;
      END IF;
    ELSE
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a draft is sent and nothing else';
    END IF;
  ELSIF OLD.status = 'sent' AND NEW.status IN ('accepted', 'declined') THEN
    -- A person records the customer's decision (Q4, ADR-0050): only the status, the decision time, a decline's reason, and (for eSign accept) accepted_envelope_id change;
    -- the quote was not expired; an acceptance has its sales order, made earlier in the same transaction.
    IF NEW.status = 'declined' AND OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'a quote with confirmed or proposed payment cannot be declined';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status' - 'decided_at' - 'decline_reason' - 'accepted_envelope_id')
       IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status' - 'decided_at' - 'decline_reason' - 'accepted_envelope_id') THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a decision changes the status, its time and its reason only';
    END IF;
    IF NEW.decided_at IS NULL
       OR (NEW.status = 'accepted' AND NEW.decline_reason IS NOT NULL)
       OR (NEW.status = 'declined' AND NEW.accepted_envelope_id IS NOT NULL)
       OR NEW.decided_at < pg_catalog.now() - pg_catalog.make_interval(days => 1)
       OR NEW.decided_at > pg_catalog.now() + pg_catalog.make_interval(days => 1) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a decision has the time of now, and an acceptance has no decline reason';
    END IF;
    IF OLD.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote past its validity is revised, not decided';
    END IF;
    IF NEW.status = 'accepted' AND NOT EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = NEW.org_id AND o.quote_id = NEW.id) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an accepted quote has its sales order';
    END IF;
    IF NEW.status = 'accepted' AND NEW.accepted_envelope_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = NEW.org_id AND o.quote_id = NEW.id AND o.accepted_via = 'esign'
    ) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an accepted envelope requires an order accepted via esign';
    END IF;
  ELSIF OLD.status IN ('sent', 'declined') AND NEW.status = 'superseded' THEN
    -- Replaced by the revision that was sent in this transaction (a declined quote is revised too): nothing but the status changes.
    IF OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'a quote with confirmed or proposed payment cannot be superseded';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status')
       OR NOT EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = OLD.org_id AND r.revises_id = OLD.id AND r.status = 'sent') THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a sent or declined quote is only replaced by its sent revision';
    END IF;
  ELSIF OLD.status IN ('sent', 'accepted') AND NEW.status = OLD.status THEN
    -- Payment proposal staging, dismissal, or human paid confirmation on a sent/accepted quote (#6822).
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot change quote payment state';
    END IF;
    IF OLD.payment_status = 'unpaid' AND NEW.payment_status = 'proposed' THEN
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR OLD.currency <> 'VND' OR OLD.payment_code IS NULL
         OR NEW.payment_proposed_at IS NULL OR NEW.payment_proposed_source IS NULL
         OR NEW.payment_proposed_ref_id IS NULL OR NEW.payment_proposed_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a payment match proposal requires a VND quote with a transfer code and exact total match';
      END IF;
    ELSIF OLD.payment_status = 'proposed' AND NEW.payment_status = 'unpaid' THEN
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL
         OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
         OR NEW.payment_dismissed_source IS DISTINCT FROM OLD.payment_proposed_source
         OR NEW.payment_dismissed_ref_id IS DISTINCT FROM OLD.payment_proposed_ref_id THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'dismissing a payment proposal clears the proposal fields and records the dismissed reference';
      END IF;
    ELSIF OLD.payment_status IN ('unpaid', 'proposed') AND NEW.payment_status = 'paid' THEN
      IF (v_new - v_pay_paid_cols) IS DISTINCT FROM (v_old - v_pay_paid_cols) THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'confirming payment changes only the paid columns';
      END IF;
    ELSE
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
    END IF;
  ELSE
    RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. Extend ludy_crm.quote_link_view(text) with customer response state (#11935)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11935 extend audited ludy_crm.quote_link_view with customer response fields while preserving Finance VietQR resolution
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_can_self_accept boolean := false;
  v_can_respond boolean := false;
  v_finance_on boolean := false;
  v_order_cancelled boolean := false;
  v_has_partial_collection boolean := false;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RETURN NULL;
  END IF;
  -- Locked first (a send of a revision waits), so the status read here is the one the two updates below act on.
  SELECT q.* INTO v_quote FROM ludy_crm.quote q WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status NOT IN ('sent', 'accepted', 'declined') THEN
    RETURN NULL;
  END IF;
  -- The quote row first, then the link: the send of a revision locks them in that order too, so the two cannot deadlock.
  IF v_quote.first_viewed_at IS NULL THEN
    UPDATE ludy_crm.quote SET first_viewed_at = pg_catalog.now() WHERE org_id = v_quote.org_id AND id = v_quote.id AND status IN ('sent', 'accepted', 'declined');
  END IF;
  UPDATE ludy_crm.quote_link SET views = views + 1, first_viewed_at = coalesce(first_viewed_at, pg_catalog.now()) WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  v_can_self_accept := (
    v_quote.status = 'sent'
    AND v_quote.valid_until >= v_today
    AND v_quote.customer_response_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.quote r
      WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.party p
      WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL
    )
  );
  SELECT EXISTS (
    SELECT 1 FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = v_quote.org_id
      AND (v_quote.issuer_entity_id IS NULL OR i.legal_entity_id = v_quote.issuer_entity_id)
      AND i.reference_kind = 'quote'
      AND (i.reference_id = v_quote.id::text OR (v_quote.payment_code IS NOT NULL AND i.reference_id = v_quote.payment_code))
      AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
  ) INTO v_has_partial_collection;

  v_can_respond := v_can_self_accept AND v_quote.payment_status = 'unpaid' AND NOT v_has_partial_collection;

  v_finance_on := ludy_kernel.org_app_on(v_quote.org_id, 'finance');
  v_order_cancelled := (
    v_quote.status = 'accepted'
    AND EXISTS (
      SELECT 1 FROM ludy_crm.sales_order o
      WHERE o.org_id = v_quote.org_id AND o.quote_id = v_quote.id AND o.status = 'cancelled'
    )
  );

  IF v_quote.status IN ('sent', 'accepted') AND v_finance_on THEN
    SELECT pg_catalog.jsonb_build_object(
      'provider', i.provider,
      'status', i.status,
      'amount', pg_catalog.trim_scale(i.amount)::text,
      'currency', i.currency,
      'paymentUrl', CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
      'qrData', i.qr_data,
      'virtualAccountNumber', i.virtual_account_number,
      'bankCode', i.bank_code,
      'expiresAt', CASE WHEN i.expires_at IS NOT NULL
        THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN i.paid_at IS NOT NULL
        THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END
    )
    INTO v_payment_collection
    FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = v_quote.org_id
      AND (v_quote.issuer_entity_id IS NULL OR i.legal_entity_id = v_quote.issuer_entity_id)
      AND i.reference_kind = 'quote'
      AND (i.reference_id = v_quote.id::text OR (v_quote.payment_code IS NOT NULL AND i.reference_id = v_quote.payment_code))
      AND i.amount = v_quote.total
      AND i.currency = v_quote.currency
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND v_quote.payment_status = 'unpaid'
          AND (v_quote.status = 'accepted' OR v_quote.customer_response_at IS NULL)
          AND NOT v_order_cancelled
          AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, i.created_at DESC
    LIMIT 1;

    -- Local Finance VietQR for VND quotes with a unique transfer code (#6822):
    -- Strictly VND only; never exposes seller/buyer PII; returns paid state once human-confirmed,
    -- or pending VND bank account candidates (excluding 1122 foreign-currency accounts) for verified
    -- EMVCo VietQR generation in quoteView when unexpired, not cancelled, no customer response recorded,
    -- and no partial collection exists.
    IF v_quote.currency = 'VND' AND v_quote.payment_code IS NOT NULL THEN
      IF v_quote.payment_status = 'paid' THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_quote.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_quote.payment_paid_amount, v_quote.total))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_quote.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_quote.payment_status = 'unpaid'
        AND (v_quote.status = 'accepted' OR v_quote.customer_response_at IS NULL)
        AND NOT v_order_cancelled
        AND NOT v_has_partial_collection
        AND v_quote.issuer_entity_id IS NOT NULL
        AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today) THEN
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
        INTO v_vietqr_candidates
        FROM (
          SELECT b.bank_code, b.account_number
          FROM ludy_finance.bank_account_number b
          WHERE b.org_id = v_quote.org_id
            AND b.legal_entity_id = v_quote.issuer_entity_id
            AND b.bank_code IS NOT NULL
            AND pg_catalog.left(b.bank_account, 4) <> '1122'
          ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
          LIMIT 10
        ) c;
        IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', v_quote.payment_code,
            'amount', pg_catalog.trim_scale(v_quote.total)::text,
            'currency', 'VND',
            'candidates', v_vietqr_candidates,
            'paidAt', NULL
          );
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'number', v_quote.number,
      'revision', v_quote.revision,
      'status', v_quote.status,
      'expired', v_quote.status = 'sent' AND v_quote.valid_until < v_today,
      'validUntil', v_quote.valid_until,
      'sentAt', v_quote.sent_at,
      'notes', v_quote.remarks,
      'terms', v_quote.terms,
      'currency', v_quote.currency,
      'localizationPack', COALESCE(v_quote.sent_localization_pack, 'vn'),
      'subtotal', v_quote.subtotal::text,
      'vatAmount', v_quote.vat_amount::text,
      'total', v_quote.total::text,
      'canSelfAccept', v_can_self_accept,
      'canRespond', v_can_respond,
      'acceptedByName', v_quote.accepted_by_name,
      'acceptedNote', v_quote.accepted_note,
      'acceptedAt', CASE WHEN v_quote.accepted_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'customerResponseAction', v_quote.customer_response_action,
      'customerResponseReasonCode', v_quote.customer_response_reason_code,
      -- Never echo free-text customer note on public quote_link_view so other link holders cannot read it (#11935).
      'customerResponseNote', NULL,
      'customerResponseAt', CASE WHEN v_quote.customer_response_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.customer_response_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paymentStatus', v_quote.payment_status,
      'paymentPaidAt', CASE WHEN v_quote.payment_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      -- The seller as it was when the quote was sent; a quote sent before the snapshot existed (no seller_name) shows the live letterhead.
      'seller', CASE WHEN v_quote.seller_name IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'name', v_quote.seller_name,
          'taxCode', v_quote.seller_tax_code,
          'address', v_quote.seller_address,
          'phone', v_quote.seller_phone,
          'email', v_quote.seller_email,
          'bankNote', v_quote.seller_bank_note)
        ELSE (
        SELECT pg_catalog.jsonb_build_object(
          'name', coalesce(e.name, t.name),
          'taxCode', e.tax_code,
          'address', t.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', s.bank_note)
        FROM ludy_kernel.tenant t
        LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = t.org_id AND e.id = v_quote.issuer_entity_id
        LEFT JOIN ludy_crm.quote_setting s ON s.org_id = t.org_id
        WHERE t.org_id = v_quote.org_id) END,
      -- Whether the quote's letterhead has a logo (the one frozen at the send, else the org's own); the image itself comes from quote_link_logo, by the same token.
      'hasLogo', EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = v_quote.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
          AND f.id = CASE WHEN v_quote.seller_logo_frozen THEN v_quote.seller_logo_file_id
                          ELSE (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_quote.org_id) END),
      'buyer', pg_catalog.jsonb_build_object('name', v_quote.buyer_name, 'taxCode', v_quote.buyer_tax_code, 'address', v_quote.buyer_address),
      'lines', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'lineNo', l.line_no,
          'kind', l.kind,
          'description', l.description,
          'unit', l.unit,
          'quantity', l.quantity::text,
          'unitPrice', l.unit_price::text,
          'discountPercent', l.discount_percent::text,
          'vatRate', l.vat_rate,
          'amount', l.amount::text,
          'vatAmount', l.vat_amount::text,
          'optional', l.optional,
          'selected', CASE
            WHEN v_quote.status = 'accepted' AND v_quote.accepted_line_nos IS NOT NULL THEN (l.kind = 'text' OR l.line_no = ANY(v_quote.accepted_line_nos))
            ELSE l.selected
          END) ORDER BY l.line_no)
        FROM ludy_crm.quote_line l
        WHERE l.org_id = v_quote.org_id AND l.quote_id = v_quote.id), '[]'::jsonb),
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr));
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_view(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_crm.quote_link_accept(...) to refuse quotes awaiting a requested revision (#11935)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_accept(
  p_token text,
  p_selected_line_nos smallint[],
  p_accepted_by_name text,
  p_accepted_note text,
  p_idempotency_key text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_name text;
  v_note text;
  v_idem text;
  v_input_count integer;
  v_distinct_count integer;
  v_matched_count integer;
  v_missing_mandatory boolean;
  v_locked_nos smallint[];
  v_subtotal numeric(20, 4);
  v_vat_amount numeric(20, 4);
  v_total numeric(20, 4);
  v_clear_proposal boolean := false;
  v_updated integer;
  v_event uuid;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')) THEN
    RETURN NULL;
  END IF;

  -- Lock quote first (same lock order as quote_link_view and quoteSend revision supersede) to prevent deadlocks and concurrent replay.
  SELECT q.* INTO v_quote FROM ludy_crm.quote q WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status = 'draft' THEN
    RETURN NULL;
  END IF;
  -- Re-lock and re-verify the link after locking the quote (maintaining quote -> quote_link lock order) so a concurrent revocation cannot be missed.
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.org_id = v_quote.org_id AND l.id = v_link.id FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  -- Refuse quotes for erased parties.
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.party p WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_PARTY_ERASED', 'httpStatus', 410, 'message', 'Báo giá này không còn hiệu lực');
  END IF;

  v_idem := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  IF v_idem IS NOT NULL AND v_idem !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    v_idem := NULL;
  END IF;

  -- Idempotent replay for the exact same idempotency key; distinct replays get 409 QUOTE_ALREADY_ACCEPTED.
  IF v_quote.status = 'accepted' THEN
    IF v_idem IS NOT NULL AND v_quote.accepted_idempotency_key = v_idem THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'quoteId', v_quote.id,
        'status', 'accepted',
        'subtotal', pg_catalog.trim_scale(v_quote.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(v_quote.vat_amount)::text,
        'total', pg_catalog.trim_scale(v_quote.total)::text,
        'selectedLineNos', COALESCE(pg_catalog.to_jsonb(v_quote.accepted_line_nos), '[]'::jsonb),
        'acceptedByName', COALESCE(v_quote.accepted_by_name, ''),
        'acceptedNote', v_quote.accepted_note,
        'acceptedAt', pg_catalog.to_char(COALESCE(v_quote.accepted_at, v_quote.decided_at, v_now) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_ALREADY_ACCEPTED', 'httpStatus', 409, 'message', 'Báo giá này đã được chấp nhận trước đó');
  END IF;

  IF v_quote.status IN ('declined', 'superseded') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_WITHDRAWN', 'httpStatus', 410, 'message', 'Báo giá này đã bị thu hồi hoặc đã có bản thay thế');
  END IF;
  IF v_quote.status <> 'sent' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_NOT_DECIDABLE', 'httpStatus', 409, 'message', 'Báo giá này hiện không thể chấp nhận');
  END IF;
  IF v_quote.customer_response_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_REVISION_REQUESTED', 'httpStatus', 409, 'message', 'Báo giá này đang chờ bản sửa đổi mới theo yêu cầu của khách hàng');
  END IF;
  IF v_quote.valid_until < v_today THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_EXPIRED', 'httpStatus', 410, 'message', 'Báo giá này đã hết hạn hiệu lực');
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_WITHDRAWN', 'httpStatus', 410, 'message', 'Báo giá này đã có bản sửa đổi mới hơn');
  END IF;
  IF v_quote.issuer_entity_id IS NULL OR v_quote.buyer_name IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_INCOMPLETE', 'httpStatus', 422, 'message', 'Báo giá chưa đủ thông tin người bán và người mua');
  END IF;

  v_name := pg_catalog.btrim(COALESCE(p_accepted_by_name, ''));
  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Vui lòng nhập họ và tên người xác nhận hợp lệ');
  END IF;
  v_note := NULLIF(pg_catalog.btrim(COALESCE(p_accepted_note, '')), '');
  IF v_note IS NOT NULL AND pg_catalog.length(v_note) > 500 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Ghi chú tối đa 500 ký tự');
  END IF;

  v_input_count := COALESCE(pg_catalog.cardinality(p_selected_line_nos), 0);
  IF v_input_count = 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_SELECTION_EMPTY', 'httpStatus', 422, 'message', 'Vui lòng chọn ít nhất một mục hàng để chấp nhận báo giá');
  END IF;

  -- Reject NULL elements, duplicate line numbers, unknown line numbers, or text lines.
  SELECT pg_catalog.count(DISTINCT n)::int INTO v_distinct_count
  FROM pg_catalog.unnest(p_selected_line_nos) AS n
  WHERE n IS NOT NULL;
  IF v_distinct_count <> v_input_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_LINE_SELECTION_INVALID', 'httpStatus', 422, 'message', 'Danh sách mục hàng được chọn không hợp lệ');
  END IF;

  SELECT pg_catalog.count(*)::int INTO v_matched_count
  FROM ludy_crm.quote_line l
  WHERE l.org_id = v_quote.org_id
    AND l.quote_id = v_quote.id
    AND l.kind = 'item'
    AND l.line_no = ANY(p_selected_line_nos);
  IF v_matched_count <> v_input_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_LINE_SELECTION_INVALID', 'httpStatus', 422, 'message', 'Danh sách mục hàng được chọn không hợp lệ');
  END IF;

  -- Refuse deselecting any mandatory line (optional = false).
  SELECT EXISTS (
    SELECT 1 FROM ludy_crm.quote_line l
    WHERE l.org_id = v_quote.org_id
      AND l.quote_id = v_quote.id
      AND l.kind = 'item'
      AND NOT l.optional
      AND NOT (l.line_no = ANY(p_selected_line_nos))
  ) INTO v_missing_mandatory;
  IF v_missing_mandatory THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_MANDATORY_LINE_REQUIRED', 'httpStatus', 422, 'message', 'Không thể bỏ chọn các mục bắt buộc trong báo giá');
  END IF;

  SELECT pg_catalog.array_agg(n ORDER BY n) INTO v_locked_nos
  FROM pg_catalog.unnest(p_selected_line_nos) AS n;

  -- Recalculate final persisted totals strictly server-side from NUMERIC quote_line amounts (never trusting client totals).
  SELECT
    COALESCE(pg_catalog.sum(l.amount), 0)::numeric(20, 4),
    COALESCE(pg_catalog.sum(l.vat_amount), 0)::numeric(20, 4)
  INTO v_subtotal, v_vat_amount
  FROM ludy_crm.quote_line l
  WHERE l.org_id = v_quote.org_id
    AND l.quote_id = v_quote.id
    AND l.kind = 'item'
    AND l.line_no = ANY(v_locked_nos);
  v_total := v_subtotal + v_vat_amount;

  IF v_total <= 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_SELECTION_EMPTY', 'httpStatus', 422, 'message', 'Tổng tiền các mục đã chọn phải lớn hơn 0');
  END IF;

  -- Payment integrity (#6822): never let optional-line toggles change the total of a quote already confirmed paid,
  -- and clear any stale proposed bank-feed match if the accepted total changed so re-matching can run cleanly.
  IF v_total IS DISTINCT FROM v_quote.total THEN
    IF v_quote.payment_status = 'paid' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_ALREADY_PAID', 'httpStatus', 409, 'message', 'Báo giá này đã được xác nhận thanh toán nên không thể thay đổi tổng tiền');
    END IF;
    IF v_quote.payment_status = 'proposed' THEN
      v_clear_proposal := true;
    END IF;
  END IF;

  -- Persist acceptance and locked selected lines on ludy_crm.quote (never mutating ludy_crm.quote_line).
  UPDATE ludy_crm.quote
  SET status = 'accepted',
      decided_at = v_now,
      accepted_at = v_now,
      accepted_by_name = v_name,
      accepted_note = v_note,
      accepted_line_nos = v_locked_nos,
      accepted_idempotency_key = v_idem,
      subtotal = v_subtotal,
      vat_amount = v_vat_amount,
      total = v_total,
      payment_status = CASE WHEN v_clear_proposal THEN 'unpaid' ELSE payment_status END,
      payment_proposed_at = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_at END,
      payment_proposed_source = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_source END,
      payment_proposed_ref_id = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_ref_id END,
      payment_proposed_amount = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_amount END,
      version = version + 1,
      updated_at = v_now
  WHERE org_id = v_quote.org_id AND id = v_quote.id AND status = 'sent' AND customer_response_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RETURN NULL;
  END IF;

  -- Emit zero-PII outbox event so worker finalizes sales order inside Runtime.execute() and wakes Dy (engage.quote_accepted).
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (
    v_quote.org_id,
    'crm.quote.self_accepted',
    pg_catalog.jsonb_build_object(
      'quoteId', v_quote.id,
      'dealId', v_quote.deal_id,
      'linkId', v_link.id,
      'acceptedOn', v_today::text
    ),
    'system'
  )
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_quote.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'quoteId', v_quote.id,
    'status', 'accepted',
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'selectedLineNos', pg_catalog.to_jsonb(v_locked_nos),
    'acceptedByName', v_name,
    'acceptedNote', v_note,
    'acceptedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_accept(text, smallint[], text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_accept(text, smallint[], text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Atomic public quote decline / revision request definer (#11935)
-- ---------------------------------------------------------------------------
-- Security pins:
--  1) Derives org_id and quote_id strictly from the SHA-256-hashed fragment token (never caller IDs).
--  2) SECURITY DEFINER, SET search_path = pg_catalog, pg_temp, REVOKE ALL FROM PUBLIC, GRANT EXECUTE to ludy_app only,
--     enforcing active tenant and ludy_kernel.org_app_on(org_id, 'crm') inside SQL.
--  3) Locks quote -> quote_link FOR UPDATE (matching quote_link_view/quote_link_accept/quoteSend lock order),
--     refuses non-live states (draft/accepted/declined/superseded/expired/paid/proposed/active revision/erased party/already responded)
--     with uniform opaque NULL (-> 404 QUOTE_LINK_INVALID) so no token or state can be enumerated.
--  4) Exact idempotency_key + payload replay returns the recorded response without mutating or emitting a duplicate outbox wake.
--  5) Emits zero-PII outbox event crm.quote.public_declined (IDs, action, reasonCode, Vietnam calendar day only; zero note or customer PII).
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_decline(
  p_token text,
  p_action text,
  p_reason_code text,
  p_note text,
  p_idempotency_key text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_note text;
  v_idem text;
  v_new_status text;
  v_updated integer;
  v_event uuid;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RETURN NULL;
  END IF;

  -- Lock quote first (quote -> quote_link order) to prevent deadlocks and race conditions.
  SELECT q.* INTO v_quote FROM ludy_crm.quote q
  WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status = 'draft' THEN
    RETURN NULL;
  END IF;
  -- Re-lock and re-verify the link after locking the quote so a concurrent revocation is never missed.
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.org_id = v_quote.org_id AND l.id = v_link.id FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  -- Refuse quotes for erased parties with uniform opaque NULL.
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.party p
    WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  v_idem := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  IF v_idem IS NOT NULL AND v_idem !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    v_idem := NULL;
  END IF;

  IF p_note IS NULL OR pg_catalog.length(p_note) <= 1000 THEN
    v_note := NULLIF(
      pg_catalog.btrim(
        pg_catalog.regexp_replace(
          pg_catalog.replace(pg_catalog.replace(COALESCE(p_note, ''), E'\r\n', E'\n'), E'\r', E'\n'),
          '[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]',
          '',
          'g'
        )
      ),
      ''
    );
  END IF;

  -- Exact idempotent replay on an already-responded quote returns the persisted response without double-emitting a wake,
  -- only while the quote remains in the expected post-response status. Any conflicting or non-matching replay returns opaque NULL (-> 404).
  IF v_quote.customer_response_at IS NOT NULL THEN
    IF v_idem IS NOT NULL
       AND (p_note IS NULL OR pg_catalog.length(p_note) <= 1000)
       AND (
         (v_quote.customer_response_action = 'decline' AND v_quote.status = 'declined')
         OR (v_quote.customer_response_action = 'request_revision' AND v_quote.status = 'sent')
       )
       AND v_quote.customer_response_idempotency_key = v_idem
       AND v_quote.customer_response_action = p_action
       AND v_quote.customer_response_reason_code = p_reason_code
       AND v_quote.customer_response_note IS NOT DISTINCT FROM v_note THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'quoteId', v_quote.id,
        'status', v_quote.status,
        'action', v_quote.customer_response_action,
        'reasonCode', v_quote.customer_response_reason_code,
        'note', v_quote.customer_response_note,
        'respondedAt', pg_catalog.to_char(v_quote.customer_response_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
    END IF;
    RETURN NULL;
  END IF;

  -- Allow transition ONLY from a live, unexpired, unpaid sent quote with no received payment collection and no newer active revision.
  IF v_quote.status <> 'sent'
     OR v_quote.valid_until < v_today
     OR v_quote.payment_status <> 'unpaid'
     OR EXISTS (
       SELECT 1 FROM ludy_finance.payment_collection_intent i
       WHERE i.org_id = v_quote.org_id
         AND (v_quote.issuer_entity_id IS NULL OR i.legal_entity_id = v_quote.issuer_entity_id)
         AND i.reference_kind = 'quote'
         AND (i.reference_id = v_quote.id::text OR (v_quote.payment_code IS NOT NULL AND i.reference_id = v_quote.payment_code))
         AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_crm.quote r
       WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')
     ) THEN
    RETURN NULL;
  END IF;

  -- Closed enums and bounded scrubbed note (validated after eligibility so ineligible quotes never leak 422 vs 404).
  IF p_action IS NULL OR p_action NOT IN ('decline', 'request_revision') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Hành động phản hồi báo giá không hợp lệ');
  END IF;
  IF p_reason_code IS NULL OR p_reason_code NOT IN ('price', 'scope', 'timeline', 'other') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Lý do phản hồi báo giá không hợp lệ');
  END IF;
  IF (p_note IS NOT NULL AND pg_catalog.length(p_note) > 1000) OR (v_note IS NOT NULL AND pg_catalog.length(v_note) > 500) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Ghi chú tối đa 500 ký tự');
  END IF;

  IF p_action = 'decline' THEN
    v_new_status := 'declined';
    UPDATE ludy_crm.quote
    SET status = 'declined',
        decided_at = v_now,
        customer_response_action = 'decline',
        customer_response_reason_code = p_reason_code,
        customer_response_note = v_note,
        customer_response_at = v_now,
        customer_response_idempotency_key = v_idem,
        version = version + 1,
        updated_at = v_now
    WHERE org_id = v_quote.org_id
      AND id = v_quote.id
      AND status = 'sent'
      AND payment_status = 'unpaid'
      AND customer_response_at IS NULL;
  ELSE
    v_new_status := 'sent';
    UPDATE ludy_crm.quote
    SET customer_response_action = 'request_revision',
        customer_response_reason_code = p_reason_code,
        customer_response_note = v_note,
        customer_response_at = v_now,
        customer_response_idempotency_key = v_idem,
        version = version + 1,
        updated_at = v_now
    WHERE org_id = v_quote.org_id
      AND id = v_quote.id
      AND status = 'sent'
      AND payment_status = 'unpaid'
      AND customer_response_at IS NULL;
  END IF;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RETURN NULL;
  END IF;

  -- Emit zero-PII outbox event so worker writes activity/audit inside Runtime.execute() and wakes Dy.
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (
    v_quote.org_id,
    'crm.quote.public_declined',
    pg_catalog.jsonb_build_object(
      'quoteId', v_quote.id,
      'dealId', v_quote.deal_id,
      'linkId', v_link.id,
      'action', p_action,
      'reasonCode', p_reason_code,
      'respondedOn', v_today::text
    ),
    'system'
  )
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_quote.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'quoteId', v_quote.id,
    'status', v_new_status,
    'action', p_action,
    'reasonCode', p_reason_code,
    'note', v_note,
    'respondedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_decline(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_decline(text, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Register zero-PII Dy wake types engage.quote_declined and engage.quote_revision_requested (#11935)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11935 register zero-PII engage.quote_declined and engage.quote_revision_requested in ludy_kernel.mcp_wake_event_type (ADR-0051 decision 13)
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  (
    'engage.quote_declined',
    'ludy.engage.write',
    '{"quote_id":"id","deal_id":"id","reason_code":["price","scope","timeline","other"],"responded_on":"date"}'::jsonb,
    'ADR-0051'
  ),
  (
    'engage.quote_revision_requested',
    'ludy.engage.write',
    '{"quote_id":"id","deal_id":"id","reason_code":["price","scope","timeline","other"],"responded_on":"date"}'::jsonb,
    'ADR-0051'
  )
ON CONFLICT (type) DO NOTHING;
