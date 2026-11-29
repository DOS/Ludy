-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #2636, follow-up of #2502, ADR-0044 points 3 to 5): pin the seller legal entity's name with the approval.
-- Idempotent; applied files stay untouched.
--
--   einvoice_draft.pinned_seller_name   the legal entity's name at the moment the approver approved the issue, written atomically
--                                       with `state = 'submitting'` by ludy_finance.einvoice_submit and cleared back to NULL only when
--                                       a rejected or pre-send failed draft returns to `draft`.
--   einvoice_content_hash               now includes the legal entity's name (`ludy_kernel.legal_entity.name`), so renaming the
--                                       entity before approval invalidates an open request and shows the new name on a fresh one.
--   einvoice_submit                     keeps its 2-argument `(uuid, text)` signature and `ludy_definer_einvoice` ownership; locks the
--                                       entity row `FOR SHARE`, verifies the content hash and approved execution, and pins
--                                       `pinned_seller_name`.
--   einvoice_draft_guard                protects `pinned_seller_name` from direct edits and admits `SELLER_NAME_CHANGED` on
--                                       `failed -> draft`.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Pinned seller name column on ludy_finance.einvoice_draft
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.einvoice_draft
  ADD COLUMN IF NOT EXISTS pinned_seller_name text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'einvoice_draft_pinned_seller_name_check'
      AND conrelid = 'ludy_finance.einvoice_draft'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.einvoice_draft
      ADD CONSTRAINT einvoice_draft_pinned_seller_name_check
      CHECK (pinned_seller_name IS NULL OR char_length(pinned_seller_name) BETWEEN 1 AND 200);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Content hash now includes the seller legal entity's current name
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.einvoice_content_hash(p_org uuid, p_draft uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    (pg_catalog.jsonb_build_array(
      d.legal_entity_id::text, COALESCE(d.series_id::text, ''), d.invoice_date::text, d.currency, d.buyer_kind,
      COALESCE(d.buyer_tax_code, ''), COALESCE(d.buyer_name, ''), COALESCE(d.buyer_address, ''), COALESCE(d.buyer_email, ''),
      d.subtotal::text, d.vat_amount::text, d.total::text,
      COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_array(l.line_no::text, l.description, COALESCE(l.unit, ''), l.quantity::text, l.unit_price::text, l.amount::text, l.vat_rate, l.vat_amount::text)
          ORDER BY l.line_no)
        FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = d.org_id AND l.draft_id = d.id), '[]'::pg_catalog.jsonb))
     || CASE WHEN d.sale_date IS NULL THEN '[]'::pg_catalog.jsonb ELSE pg_catalog.jsonb_build_array(d.sale_date::text, COALESCE(d.late_reason, '')) END
     || CASE WHEN d.buyer_identity IS NULL THEN '[]'::pg_catalog.jsonb ELSE pg_catalog.jsonb_build_array(d.buyer_identity_kind, d.buyer_identity) END
     || CASE WHEN d.buyer_nationality IS NULL THEN '[]'::pg_catalog.jsonb ELSE pg_catalog.jsonb_build_array(d.buyer_nationality) END
     || CASE WHEN d.correction_kind IS NULL THEN '[]'::pg_catalog.jsonb
             ELSE pg_catalog.jsonb_build_array(d.correction_kind, d.original_draft_id::text, d.reason_code, COALESCE(d.agreement_file_id::text, '')) END
     || CASE WHEN d.correction_rate_basis IS NULL THEN '[]'::pg_catalog.jsonb ELSE pg_catalog.jsonb_build_array(d.correction_rate_basis) END
     || pg_catalog.jsonb_build_array(e.name))::text,
    'UTF8')), 'hex')
  FROM ludy_finance.einvoice_draft d
  JOIN ludy_kernel.legal_entity e ON e.org_id = d.org_id AND e.id = d.legal_entity_id
  WHERE d.org_id = p_org AND d.id = p_draft
$$;
REVOKE ALL ON FUNCTION ludy_finance.einvoice_content_hash(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_finance.einvoice_content_hash(uuid, uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Submit definer pins the seller name seen in the content hash
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.einvoice_submit(p_draft uuid, p_content_hash text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_draft ludy_finance.einvoice_draft%ROWTYPE;
  v_seller_name text;
BEGIN
  -- A signed-in owner or admin of the org in context: the agent and system contexts never issue, and the approval below says the same again.
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'EINVOICE_ISSUE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The draft is locked before anything about it is read (and its lines are written under a KEY SHARE of it), so what is hashed below is what is committed.
  SELECT * INTO v_draft FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.id = p_draft FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EINVOICE_ISSUE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_draft.state <> 'draft' OR v_draft.series_id IS NULL THEN
    RAISE EXCEPTION 'EINVOICE_ISSUE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- Lock the legal entity FOR SHARE so a concurrent rename cannot land between checking the content hash and pinning the seller name on the draft.
  SELECT e.name INTO v_seller_name
    FROM ludy_kernel.legal_entity e
   WHERE e.org_id = v_org AND e.id = v_draft.legal_entity_id
   FOR SHARE;
  IF NOT FOUND OR v_seller_name IS NULL THEN
    RAISE EXCEPTION 'EINVOICE_ISSUE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_content_hash IS NULL OR ludy_finance.einvoice_content_hash(v_org, p_draft) IS DISTINCT FROM p_content_hash THEN
    RAISE EXCEPTION 'EINVOICE_CONTENT_CHANGED' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_finance.approved_execution('finance.einvoice.issue', pg_catalog.jsonb_build_object('draftId', p_draft::text, 'contentHash', p_content_hash), v_draft.total) THEN
    RAISE EXCEPTION 'EINVOICE_ISSUE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The state, the submit time, the pinned seller name and a refusal's old code cleared: the draft guard admits exactly this change from this owner.
  UPDATE ludy_finance.einvoice_draft d
     SET state = 'submitting',
         submitted_at = pg_catalog.clock_timestamp(),
         error_code = NULL,
         pinned_seller_name = v_seller_name,
         updated_at = pg_catalog.now()
   WHERE d.org_id = v_org AND d.id = p_draft;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.einvoice_submit(uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.einvoice_submit(uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Draft guard preserves all existing transitions and protects pinned_seller_name
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.einvoice_draft_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := (SELECT ludy_kernel.ctx_actor_type()) = 'system';
  v_move text;
  -- Everything a transition may touch besides the state: compared as a whole, with the columns that have their own rule taken out below.
  v_free text[] := ARRAY['state', 'provider_ref', 'idempotency_key', 'updated_at', 'issued_number', 'issued_at', 'authority_code', 'signed_file_id', 'pdf_file_id', 'error_code', 'submitted_at', 'next_check_at', 'check_attempts', 'channel_connection_id', 'pinned_seller_name'];
BEGIN
  IF TG_OP = 'UPDATE'
     AND pg_catalog.to_jsonb(NEW) - ARRAY['created_by', 'buyer_party_id', 'signed_file_id', 'pdf_file_id'] = pg_catalog.to_jsonb(OLD) - ARRAY['created_by', 'buyer_party_id', 'signed_file_id', 'pdf_file_id']
     AND (NEW.created_by IS NULL OR NEW.created_by IS NOT DISTINCT FROM OLD.created_by)
     AND (NEW.buyer_party_id IS NULL OR NEW.buyer_party_id IS NOT DISTINCT FROM OLD.buyer_party_id)
     -- The evidence links are emptied only by the foreign key's own action (a trigger inside a trigger), never by a statement a person or the job writes.
     AND (NEW.signed_file_id IS NOT DISTINCT FROM OLD.signed_file_id OR (NEW.signed_file_id IS NULL AND pg_catalog.pg_trigger_depth() > 1))
     AND (NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id OR (NEW.pdf_file_id IS NULL AND pg_catalog.pg_trigger_depth() > 1)) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'draft' THEN
      RETURN OLD;
    END IF;
    -- The org's purge, and only it (the checks of ludy_kernel.purge_append_only_guard): the role that owns org_purge, the transaction-local mark it sets
    -- around these deletes, the worker login in the org's system context, the org offboarding. Nested, so every other caller meets only the catalog checks.
    IF (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER) = (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure)
       AND pg_catalog.current_setting('ludy.org_purge', true) = OLD.org_id::text THEN
      IF pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
         AND ludy_kernel.ctx_actor_type() = 'system'
         AND ludy_kernel.ctx_org_id() = OLD.org_id
         AND EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id AND t.status = 'offboarding') THEN
        RETURN OLD;
      END IF;
    END IF;
    RAISE EXCEPTION '%', CASE WHEN v_system THEN 'EINVOICE_STATE' ELSE 'EINVOICE_NOT_DRAFT' END USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' OR NEW.provider_ref IS NOT NULL
       OR NEW.issued_number IS NOT NULL OR NEW.issued_at IS NOT NULL OR NEW.authority_code IS NOT NULL OR NEW.signed_file_id IS NOT NULL OR NEW.pdf_file_id IS NOT NULL
       OR NEW.error_code IS NOT NULL OR NEW.submitted_at IS NOT NULL OR NEW.next_check_at IS NOT NULL OR NEW.check_attempts <> 0 OR NEW.channel_connection_id IS NOT NULL
       OR NEW.pinned_seller_name IS NOT NULL THEN
      RAISE EXCEPTION '%', CASE WHEN v_system THEN 'EINVOICE_STATE' ELSE 'EINVOICE_NOT_DRAFT' END USING ERRCODE = '42501';
    END IF;
    -- The key is the database's, never a person's.
    IF NOT v_system THEN
      NEW.idempotency_key := pg_catalog.gen_random_uuid();
    END IF;
    RETURN NEW;
  END IF;

  -- An update.
  IF NOT v_system THEN
    -- The person's approved issue: the one move draft -> submitting, by the owner of ludy_finance.einvoice_submit and no one else.
    IF OLD.state = 'draft' AND NEW.state = 'submitting' THEN
      IF (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER) IS DISTINCT FROM (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_finance.einvoice_submit(uuid, text)'::pg_catalog.regprocedure) THEN
        RAISE EXCEPTION 'EINVOICE_FIELD_LOCKED' USING ERRCODE = '42501';
      END IF;
      IF pg_catalog.to_jsonb(NEW) - ARRAY['state', 'submitted_at', 'error_code', 'updated_at', 'pinned_seller_name'] <> pg_catalog.to_jsonb(OLD) - ARRAY['state', 'submitted_at', 'error_code', 'updated_at', 'pinned_seller_name']
         OR OLD.submitted_at IS NOT NULL OR NEW.submitted_at IS NULL OR NEW.error_code IS NOT NULL OR NEW.series_id IS NULL THEN
        RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
      END IF;
      -- The role's identity is not the approval: the same approved execution the definer tests, for this draft and its total, is required here too, so a session that can act as
      -- the role still cannot move a draft to `submitting` without the approval the database can see.
      IF NOT ludy_finance.approved_execution('finance.einvoice.issue', pg_catalog.jsonb_build_object('draftId', NEW.id::text), NEW.total) THEN
        RAISE EXCEPTION 'EINVOICE_FIELD_LOCKED' USING ERRCODE = '42501';
      END IF;
      IF OLD.pinned_seller_name IS NOT NULL OR NEW.pinned_seller_name IS NULL THEN
        RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.state <> 'draft' THEN
      RAISE EXCEPTION 'EINVOICE_NOT_DRAFT' USING ERRCODE = '42501';
    END IF;
    IF NEW.state IS DISTINCT FROM OLD.state OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.issued_number IS DISTINCT FROM OLD.issued_number OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.authority_code IS DISTINCT FROM OLD.authority_code
       OR NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id OR NEW.pdf_file_id IS DISTINCT FROM OLD.pdf_file_id OR NEW.error_code IS DISTINCT FROM OLD.error_code
       OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at OR NEW.next_check_at IS DISTINCT FROM OLD.next_check_at OR NEW.check_attempts IS DISTINCT FROM OLD.check_attempts
       OR NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id OR NEW.pinned_seller_name IS DISTINCT FROM OLD.pinned_seller_name THEN
      RAISE EXCEPTION 'EINVOICE_FIELD_LOCKED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.state = 'issued' THEN
    -- Terminal: only the evidence is added after it, once the files are fetched and stored: the two file links (each set once, from empty), the error code of that step and when
    -- it is tried again (a schedule: nothing of the invoice itself).
    IF NEW.state = 'issued'
       AND pg_catalog.to_jsonb(NEW) - ARRAY['signed_file_id', 'pdf_file_id', 'error_code', 'next_check_at', 'updated_at'] = pg_catalog.to_jsonb(OLD) - ARRAY['signed_file_id', 'pdf_file_id', 'error_code', 'next_check_at', 'updated_at']
       AND (OLD.signed_file_id IS NULL OR NEW.signed_file_id IS NOT DISTINCT FROM OLD.signed_file_id)
       AND (OLD.pdf_file_id IS NULL OR NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
  END IF;
  IF NEW.state = OLD.state THEN
    -- No move. A draft is edited (its key, reference and issue columns stay); any other state changes only what a poll changes: the error code, the next check
    -- time, the attempts, and the time touched.
    IF OLD.state = 'draft' THEN
      IF NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.provider_ref IS DISTINCT FROM OLD.provider_ref
         OR NEW.issued_number IS DISTINCT FROM OLD.issued_number OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.authority_code IS DISTINCT FROM OLD.authority_code
         OR NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id OR NEW.pdf_file_id IS DISTINCT FROM OLD.pdf_file_id OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
         OR NEW.next_check_at IS DISTINCT FROM OLD.next_check_at OR NEW.check_attempts IS DISTINCT FROM OLD.check_attempts OR NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id
         OR NEW.pinned_seller_name IS DISTINCT FROM OLD.pinned_seller_name THEN
        RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
      END IF;
    ELSIF pg_catalog.to_jsonb(NEW) - ARRAY['updated_at', 'error_code', 'next_check_at', 'check_attempts', 'channel_connection_id'] <> pg_catalog.to_jsonb(OLD) - ARRAY['updated_at', 'error_code', 'next_check_at', 'check_attempts', 'channel_connection_id']
          -- The connection of the first send is set once, from empty.
          OR (OLD.channel_connection_id IS NOT NULL AND NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id) THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  v_move := OLD.state || '>' || NEW.state;
  -- draft -> submitting is the person's approved issue, never the system's.
  IF v_move NOT IN ('submitting>pending', 'submitting>issued', 'submitting>rejected', 'submitting>failed', 'pending>issued', 'pending>rejected', 'pending>failed',
                    'failed>draft', 'rejected>draft') THEN
    RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
  END IF;
  -- A failed draft goes back only when nothing was sent: the codes of what stopped it before the send.
  IF v_move = 'failed>draft' AND (OLD.error_code IS NULL OR OLD.error_code <> ALL (ARRAY['PROVIDER_NOT_READY', 'TAX_CODE_NEEDED', 'SELLER_TAX_CODE_CHANGED', 'SELLER_NAME_CHANGED', 'DRAFT_MISMATCH', 'CREDENTIALS', 'PROVIDER_UNAVAILABLE'])) THEN
    RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
  END IF;
  -- And only when the ledger agrees nothing was sent: the issue call of the old key is absent or failed, never started, ambiguous or succeeded.
  IF v_move = 'failed>draft' AND EXISTS (
       SELECT 1 FROM ludy_kernel.external_call c WHERE c.org_id = OLD.org_id AND c.key = 'einvoice:issue:' || OLD.idempotency_key::text AND c.state <> 'failed') THEN
    RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
  END IF;
  -- The content stays as it was.
  IF pg_catalog.to_jsonb(NEW) - v_free <> pg_catalog.to_jsonb(OLD) - v_free THEN
    RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
  END IF;
  -- The fields set once, from empty: the provider's reference, the number, the time issued, the authority code and the two files.
  IF (OLD.provider_ref IS NOT NULL AND NEW.provider_ref IS DISTINCT FROM OLD.provider_ref)
     OR (OLD.issued_number IS NOT NULL AND NEW.issued_number IS DISTINCT FROM OLD.issued_number)
     OR (OLD.issued_at IS NOT NULL AND NEW.issued_at IS DISTINCT FROM OLD.issued_at)
     OR (OLD.authority_code IS NOT NULL AND NEW.authority_code IS DISTINCT FROM OLD.authority_code)
     OR (OLD.signed_file_id IS NOT NULL AND NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id)
     OR (OLD.pdf_file_id IS NOT NULL AND NEW.pdf_file_id IS DISTINCT FROM OLD.pdf_file_id)
     OR (OLD.channel_connection_id IS NOT NULL AND NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id) THEN
    IF v_move NOT IN ('rejected>draft', 'failed>draft') THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF v_move IN ('rejected>draft', 'failed>draft') THEN
    -- A fresh key and a clean slate: no reference, number, time, authority code, file, submit time, next check, attempt, connection or pinned seller name of the rejected try
    -- (the error code stays, so the person sees why it was rejected until the next issue clears it).
    IF NEW.idempotency_key = OLD.idempotency_key OR NEW.provider_ref IS NOT NULL OR NEW.issued_number IS NOT NULL OR NEW.issued_at IS NOT NULL OR NEW.authority_code IS NOT NULL
       OR NEW.signed_file_id IS NOT NULL OR NEW.pdf_file_id IS NOT NULL OR NEW.submitted_at IS NOT NULL OR NEW.next_check_at IS NOT NULL OR NEW.check_attempts <> 0 OR NEW.channel_connection_id IS NOT NULL
       OR NEW.pinned_seller_name IS NOT NULL THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- The same key, the submit time and the pinned seller name as they were.
    IF NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at OR NEW.pinned_seller_name IS DISTINCT FROM OLD.pinned_seller_name THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
    -- An issued invoice has its number and time (the table's check says so too); the files only come with a number.
    IF NEW.state <> 'issued' AND (NEW.issued_number IS DISTINCT FROM OLD.issued_number OR NEW.issued_at IS DISTINCT FROM OLD.issued_at) THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.einvoice_draft_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
