-- SPDX-License-Identifier: AGPL-3.0-only
-- CRM public quote optional line items and direct customer self-accept with Dy wake (#9750, docs/plan/crm-quotes.md §8, §10 QT-8/O1).
-- Adds optional/selected flags on ludy_crm.quote_line (CHECK optional OR selected, text lines never optional),
-- customer acceptance metadata and locked selected line numbers on ludy_crm.quote (so quote_line stays frozen after send
-- and no system writer touches quote_line), extends sales_order.accepted_via with 'public_link', updates quote_guard(),
-- updates quote_link_view(), adds ludy_app-callable quote_link_accept(...) emitting a zero-PII outbox event for worker
-- Runtime.execute() order finalization (preserving T10 split-role isolation), and registers the zero-PII engage.quote_accepted
-- Dy wake event type. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Optional line items on ludy_crm.quote_line
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.quote_line ADD COLUMN IF NOT EXISTS optional boolean NOT NULL DEFAULT false;
ALTER TABLE ludy_crm.quote_line ADD COLUMN IF NOT EXISTS selected boolean NOT NULL DEFAULT true;
ALTER TABLE ludy_crm.quote_line DROP CONSTRAINT IF EXISTS quote_line_optional_selected_check;
ALTER TABLE ludy_crm.quote_line
  ADD CONSTRAINT quote_line_optional_selected_check
  CHECK (optional OR selected);
ALTER TABLE ludy_crm.quote_line DROP CONSTRAINT IF EXISTS quote_line_text_not_optional_check;
ALTER TABLE ludy_crm.quote_line
  ADD CONSTRAINT quote_line_text_not_optional_check
  CHECK (kind = 'item' OR (NOT optional AND selected));

-- ---------------------------------------------------------------------------
-- 2. Customer self-accept metadata on ludy_crm.quote
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.quote ADD COLUMN IF NOT EXISTS accepted_by_name text;
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_accepted_by_name_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_accepted_by_name_check
  CHECK (accepted_by_name IS NULL OR pg_catalog.length(accepted_by_name) BETWEEN 1 AND 200);

ALTER TABLE ludy_crm.quote ADD COLUMN IF NOT EXISTS accepted_note text;
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_accepted_note_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_accepted_note_check
  CHECK (accepted_note IS NULL OR pg_catalog.length(accepted_note) <= 500);

ALTER TABLE ludy_crm.quote ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
ALTER TABLE ludy_crm.quote ADD COLUMN IF NOT EXISTS accepted_line_nos smallint[];
ALTER TABLE ludy_crm.quote ADD COLUMN IF NOT EXISTS accepted_idempotency_key text;
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_accepted_idempotency_key_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_accepted_idempotency_key_check
  CHECK (accepted_idempotency_key IS NULL OR accepted_idempotency_key ~ '^[A-Za-z0-9_-]{8,64}$');

-- ---------------------------------------------------------------------------
-- 3. Extend ludy_crm.sales_order.accepted_via with 'public_link'
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_rel regclass := 'ludy_crm.sales_order'::pg_catalog.regclass;
  v_att smallint;
  v_con text;
BEGIN
  SELECT a.attnum INTO v_att
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = v_rel AND a.attname = 'accepted_via' AND NOT a.attisdropped;

  IF v_att IS NOT NULL THEN
    FOR v_con IN
      SELECT c.conname
      FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = v_rel AND c.contype = 'c' AND c.conkey = ARRAY[v_att]
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS %I', v_con);
    END LOOP;
  END IF;
END $$;

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_accepted_via_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_accepted_via_check
  CHECK (accepted_via IS NULL OR accepted_via IN ('chat', 'email', 'phone', 'in_person', 'other', 'esign', 'public_link'));

-- ---------------------------------------------------------------------------
-- 4. Update ludy_crm.quote_guard() to protect self-accept columns from non-system actors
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
BEGIN
  -- Only the system context and a statement with no context at all are not held: any other actor (a person, an agent) is.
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
       OR NEW.sent_pdf_sha256 IS NOT NULL
       OR NEW.issuer_entity_id IS NOT NULL OR NEW.buyer_name IS NOT NULL
       OR NEW.buyer_tax_code IS NOT NULL OR NEW.buyer_address IS NOT NULL OR NEW.buyer_email IS NOT NULL
       OR NEW.seller_name IS NOT NULL OR NEW.seller_tax_code IS NOT NULL OR NEW.seller_address IS NOT NULL OR NEW.seller_phone IS NOT NULL OR NEW.seller_email IS NOT NULL OR NEW.seller_bank_note IS NOT NULL
       OR NEW.seller_logo_file_id IS NOT NULL OR NEW.seller_logo_frozen THEN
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
      -- An edit changes the Q1 columns only.
      IF (NEW.number, NEW.sent_at, NEW.sent_via, NEW.first_viewed_at, NEW.decided_at, NEW.decline_reason, NEW.accepted_envelope_id,
          NEW.accepted_by_name, NEW.accepted_note, NEW.accepted_at, NEW.accepted_line_nos, NEW.accepted_idempotency_key, NEW.sent_pdf_sha256,
          NEW.issuer_entity_id, NEW.buyer_name, NEW.buyer_tax_code, NEW.buyer_address, NEW.buyer_email,
          NEW.seller_name, NEW.seller_tax_code, NEW.seller_address, NEW.seller_phone, NEW.seller_email, NEW.seller_bank_note, NEW.seller_logo_file_id, NEW.seller_logo_frozen)
         IS DISTINCT FROM (OLD.number, OLD.sent_at, OLD.sent_via, OLD.first_viewed_at, OLD.decided_at, OLD.decline_reason, OLD.accepted_envelope_id,
          OLD.accepted_by_name, OLD.accepted_note, OLD.accepted_at, OLD.accepted_line_nos, OLD.accepted_idempotency_key, OLD.sent_pdf_sha256,
          OLD.issuer_entity_id, OLD.buyer_name, OLD.buyer_tax_code, OLD.buyer_address, OLD.buyer_email,
          OLD.seller_name, OLD.seller_tax_code, OLD.seller_address, OLD.seller_phone, OLD.seller_email, OLD.seller_bank_note, OLD.seller_logo_file_id, OLD.seller_logo_frozen) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a draft is sent by the send command, not edited into a sent one';
      END IF;
    ELSIF NEW.status = 'sent' THEN
      -- The send: what the customer will see is what was saved (the totals, the validity, the notes and the terms do not change in the same statement).
      IF (NEW.subtotal, NEW.vat_amount, NEW.total, NEW.valid_until, NEW.remarks, NEW.terms) IS DISTINCT FROM (OLD.subtotal, OLD.vat_amount, OLD.total, OLD.valid_until, OLD.remarks, OLD.terms) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is sent as it was saved';
      END IF;
      IF NEW.number IS NULL OR NEW.number !~ '^BG-[0-9]{4}-[0-9]{4,}$' OR NEW.sent_at IS NULL OR NEW.sent_via IS NULL OR NEW.issuer_entity_id IS NULL OR NEW.buyer_name IS NULL OR NEW.seller_name IS NULL
         OR NEW.sent_pdf_sha256 IS NULL OR NEW.sent_pdf_sha256 !~ '^[0-9a-f]{64}$'
         OR NEW.first_viewed_at IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.accepted_envelope_id IS NOT NULL
         OR NEW.accepted_by_name IS NOT NULL OR NEW.accepted_note IS NOT NULL OR NEW.accepted_at IS NOT NULL
         OR NEW.accepted_line_nos IS NOT NULL OR NEW.accepted_idempotency_key IS NOT NULL THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has its number, time, way, issuing entity, seller, buyer and sent pdf digest, and none of the decision facts';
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
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status')
       OR NOT EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = OLD.org_id AND r.revises_id = OLD.id AND r.status = 'sent') THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a sent or declined quote is only replaced by its sent revision';
    END IF;
  ELSE
    RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 5. Update ludy_crm.quote_link_view(text) with optional/selected & acceptance record
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_payment_collection jsonb := NULL;
  v_can_self_accept boolean := false;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')) THEN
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
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.quote r
      WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.party p
      WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL
    )
  );

  IF v_quote.status IN ('sent', 'accepted') AND ludy_kernel.org_app_on(v_quote.org_id, 'finance') THEN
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
      AND i.reference_kind = 'quote'
      AND i.reference_id = v_quote.id::text
      AND i.amount = v_quote.total
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, i.created_at DESC
    LIMIT 1;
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
      'subtotal', v_quote.subtotal::text,
      'vatAmount', v_quote.vat_amount::text,
      'total', v_quote.total::text,
      'canSelfAccept', v_can_self_accept,
      'acceptedByName', v_quote.accepted_by_name,
      'acceptedNote', v_quote.accepted_note,
      'acceptedAt', CASE WHEN v_quote.accepted_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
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
      'paymentCollection', v_payment_collection));
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_view(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Public quote self-accept definer (ludy_app callable; preserves T10 split-role isolation)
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
      version = version + 1,
      updated_at = v_now
  WHERE org_id = v_quote.org_id AND id = v_quote.id AND status = 'sent';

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
-- 7. Worker-only org discovery for recovering self-accepted quotes missing a sales_order
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.quote_self_accept_pending_orgs(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT q.org_id
  FROM ludy_crm.quote q
  JOIN ludy_kernel.tenant t ON t.org_id = q.org_id AND t.status = 'active'
  WHERE q.status = 'accepted'
    AND q.accepted_line_nos IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order o
      WHERE o.org_id = q.org_id AND o.quote_id = q.id
    )
    AND (p_after IS NULL OR q.org_id > p_after)
    AND ludy_kernel.org_app_on(q.org_id, 'crm')
  ORDER BY q.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_crm.quote_self_accept_pending_orgs(uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.quote_self_accept_pending_orgs(uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_self_accept_pending_orgs(uuid, integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 8. Register zero-PII engage.quote_accepted Dy wake event type
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #9750 registers engage.quote_accepted line wake type in ludy_kernel.mcp_wake_event_type
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.quote_accepted', 'ludy.engage.write',
    '{"quote_id":"id","deal_id":"id","order_id":"id","accepted_on":"date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
