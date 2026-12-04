-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6467, Slice 4 of #2510, ADR-0044): end-of-day (EOD) tax-authority transmission tracking
-- for cash-register (M) sales e-invoices. Idempotent; applied files stay untouched.
--
--   einvoice_draft      adds `eod_transmission_state` ('not_applicable' | 'pending_eod' | 'transmitted' | 'failed',
--                       default 'not_applicable' so non-cash-register and historical rows migrate with zero backfill)
--                       and `eod_transmitted_at` (timestamptz), plus a partial index for pending/failed EOD lookup.
--   einvoice_draft_guard  allows ONLY the system actor to set EOD state on `issued` transition for cash-register series
--                       and to transition `eod_transmission_state` / `eod_transmitted_at` on `issued` cash-register rows
--                       without touching any financial, numbering, or evidence column in the same UPDATE.
--   einvoice_due        includes `issued` cash-register drafts whose EOD transmission is `pending_eod` and due.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Columns, constraints, and partial index on ludy_finance.einvoice_draft
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.einvoice_draft
  ADD COLUMN IF NOT EXISTS eod_transmission_state text NOT NULL DEFAULT 'not_applicable';

ALTER TABLE ludy_finance.einvoice_draft
  ADD COLUMN IF NOT EXISTS eod_transmitted_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'einvoice_draft_eod_state_check'
      AND conrelid = 'ludy_finance.einvoice_draft'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.einvoice_draft
      ADD CONSTRAINT einvoice_draft_eod_state_check
      CHECK (eod_transmission_state IN ('not_applicable', 'pending_eod', 'transmitted', 'failed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'einvoice_draft_eod_time_check'
      AND conrelid = 'ludy_finance.einvoice_draft'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.einvoice_draft
      ADD CONSTRAINT einvoice_draft_eod_time_check
      CHECK (
        (eod_transmission_state = 'transmitted' AND eod_transmitted_at IS NOT NULL)
        OR (eod_transmission_state <> 'transmitted' AND eod_transmitted_at IS NULL)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'einvoice_draft_eod_issued_check'
      AND conrelid = 'ludy_finance.einvoice_draft'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.einvoice_draft
      ADD CONSTRAINT einvoice_draft_eod_issued_check
      CHECK (state = 'issued' OR (eod_transmission_state = 'not_applicable' AND eod_transmitted_at IS NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS einvoice_draft_eod_pending_idx
  ON ludy_finance.einvoice_draft (org_id, issued_at)
  WHERE state = 'issued' AND eod_transmission_state IN ('pending_eod', 'failed');

-- ---------------------------------------------------------------------------
-- 2. Draft guard with EOD transmission rules
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.einvoice_draft_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := (SELECT ludy_kernel.ctx_actor_type()) = 'system';
  v_move text;
  -- Everything a transition may touch besides the state: compared as a whole, with the columns that have their own rule taken out below.
  v_free text[] := ARRAY['state', 'provider_ref', 'idempotency_key', 'updated_at', 'issued_number', 'issued_at', 'authority_code', 'signed_file_id', 'pdf_file_id', 'error_code', 'submitted_at', 'next_check_at', 'check_attempts', 'channel_connection_id', 'pinned_seller_name', 'eod_transmission_state', 'eod_transmitted_at'];
BEGIN
  -- The foreign keys' own action (a member, a party or a file removed) empties `created_by`, `buyer_party_id`, `signed_file_id` or `pdf_file_id`, whatever the state and the writer. It
  -- runs as a trigger inside a trigger, so it is told apart by the trigger depth: a statement a person or the job writes (depth 1) never empties one of the four this way (#2561).
  IF TG_OP = 'UPDATE'
     AND pg_catalog.to_jsonb(NEW) - ARRAY['created_by', 'buyer_party_id', 'signed_file_id', 'pdf_file_id'] = pg_catalog.to_jsonb(OLD) - ARRAY['created_by', 'buyer_party_id', 'signed_file_id', 'pdf_file_id']
     AND (NEW.created_by IS NOT DISTINCT FROM OLD.created_by OR (NEW.created_by IS NULL AND pg_catalog.pg_trigger_depth() > 1))
     AND (NEW.buyer_party_id IS NOT DISTINCT FROM OLD.buyer_party_id OR (NEW.buyer_party_id IS NULL AND pg_catalog.pg_trigger_depth() > 1))
     AND (NEW.signed_file_id IS NOT DISTINCT FROM OLD.signed_file_id OR (NEW.signed_file_id IS NULL AND pg_catalog.pg_trigger_depth() > 1))
     AND (NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id OR (NEW.pdf_file_id IS NULL AND pg_catalog.pg_trigger_depth() > 1)) THEN
    RETURN NEW;
  END IF;

  -- Who made a draft and when never change by a statement, in any state (#2561 item 7): the member's removal empties `created_by` above, nothing else moves it, and `created_at` is
  -- the database's alone. (A draft's other columns have their own rules below.)
  IF TG_OP = 'UPDATE' AND (NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION '%', CASE WHEN v_system THEN 'EINVOICE_STATE' ELSE 'EINVOICE_FIELD_LOCKED' END USING ERRCODE = '42501';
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
       OR NEW.pinned_seller_name IS NOT NULL
       OR NEW.eod_transmission_state <> 'not_applicable' OR NEW.eod_transmitted_at IS NOT NULL THEN
      RAISE EXCEPTION '%', CASE WHEN v_system THEN 'EINVOICE_STATE' ELSE 'EINVOICE_NOT_DRAFT' END USING ERRCODE = '42501';
    END IF;
    -- The key is the database's, never a person's.
    IF NOT v_system THEN
      NEW.idempotency_key := pg_catalog.gen_random_uuid();
    END IF;
    -- So are who made the draft and when (#2561 item 7): the acting user of the context (the system and an agent have none: NULL, as the commands already write them), and now.
    -- No command changes: they insert the acting user and let the two times default, which is the same value. After this the three never change by a statement (the
    -- update rule above), except that a removed member empties `created_by`.
    NEW.created_by := CASE WHEN v_system THEN NULL ELSE ludy_kernel.ctx_user_id() END;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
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
       OR NEW.channel_connection_id IS DISTINCT FROM OLD.channel_connection_id OR NEW.pinned_seller_name IS DISTINCT FROM OLD.pinned_seller_name
       OR NEW.eod_transmission_state IS DISTINCT FROM OLD.eod_transmission_state OR NEW.eod_transmitted_at IS DISTINCT FROM OLD.eod_transmitted_at THEN
      RAISE EXCEPTION 'EINVOICE_FIELD_LOCKED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.state = 'issued' THEN
    -- Terminal for invoice content: either evidence files/schedule are updated (without touching EOD columns),
    -- or EOD transmission state/time is transitioned on a cash-register (M) invoice (without touching any other column).
    IF NEW.state = 'issued'
       AND pg_catalog.to_jsonb(NEW) - ARRAY['signed_file_id', 'pdf_file_id', 'error_code', 'next_check_at', 'updated_at'] = pg_catalog.to_jsonb(OLD) - ARRAY['signed_file_id', 'pdf_file_id', 'error_code', 'next_check_at', 'updated_at']
       AND (OLD.signed_file_id IS NULL OR NEW.signed_file_id IS NOT DISTINCT FROM OLD.signed_file_id)
       AND (OLD.pdf_file_id IS NULL OR NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id) THEN
      RETURN NEW;
    END IF;
    IF NEW.state = 'issued'
       AND pg_catalog.to_jsonb(NEW) - ARRAY['eod_transmission_state', 'eod_transmitted_at', 'updated_at'] = pg_catalog.to_jsonb(OLD) - ARRAY['eod_transmission_state', 'eod_transmitted_at', 'updated_at']
       AND EXISTS (
         SELECT 1 FROM ludy_finance.einvoice_series s
         WHERE s.org_id = OLD.org_id AND s.id = OLD.series_id AND s.symbol ~ '^[CK][0-9]{2}M[A-Z0-9]{2}$'
       )
       AND (OLD.eod_transmission_state || '>' || NEW.eod_transmission_state) IN (
         'pending_eod>transmitted', 'pending_eod>failed',
         'failed>transmitted', 'failed>pending_eod'
       )
       AND ((NEW.eod_transmission_state = 'transmitted' AND NEW.eod_transmitted_at IS NOT NULL)
            OR (NEW.eod_transmission_state IN ('pending_eod', 'failed') AND NEW.eod_transmitted_at IS NULL)) THEN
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
         OR NEW.pinned_seller_name IS DISTINCT FROM OLD.pinned_seller_name
         OR NEW.eod_transmission_state IS DISTINCT FROM OLD.eod_transmission_state OR NEW.eod_transmitted_at IS DISTINCT FROM OLD.eod_transmitted_at THEN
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
       OR NEW.pinned_seller_name IS NOT NULL
       OR NEW.eod_transmission_state <> 'not_applicable' OR NEW.eod_transmitted_at IS NOT NULL THEN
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
    -- Cash-register (M) invoices initialize EOD transmission tracking on `issued`; all other states/series remain `not_applicable`.
    IF v_move IN ('submitting>issued', 'pending>issued') THEN
      IF EXISTS (
        SELECT 1 FROM ludy_finance.einvoice_series s
        WHERE s.org_id = OLD.org_id AND s.id = OLD.series_id AND s.symbol ~ '^[CK][0-9]{2}M[A-Z0-9]{2}$'
      ) THEN
        IF NEW.eod_transmission_state = 'not_applicable' AND NEW.eod_transmitted_at IS NULL THEN
          NEW.eod_transmission_state := 'pending_eod';
        ELSIF NEW.eod_transmission_state NOT IN ('pending_eod', 'transmitted', 'failed')
           OR (NEW.eod_transmission_state = 'transmitted' AND NEW.eod_transmitted_at IS NULL)
           OR (NEW.eod_transmission_state <> 'transmitted' AND NEW.eod_transmitted_at IS NOT NULL) THEN
          RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
        END IF;
      ELSIF NEW.eod_transmission_state <> 'not_applicable' OR NEW.eod_transmitted_at IS NOT NULL THEN
        RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.eod_transmission_state <> 'not_applicable' OR NEW.eod_transmitted_at IS NOT NULL THEN
      RAISE EXCEPTION 'EINVOICE_STATE' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.einvoice_draft_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 3. Sweep query for due e-invoice jobs (including pending EOD checks)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.einvoice_due(p_after_org uuid, p_after_draft uuid, p_limit int)
RETURNS TABLE (org_id uuid, draft_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.org_id, d.id
  FROM ludy_finance.einvoice_draft d
  JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
  WHERE ((d.state IN ('submitting', 'pending')
          AND ((d.next_check_at IS NOT NULL AND d.next_check_at <= pg_catalog.now())
               OR (d.next_check_at IS NULL AND d.state = 'submitting' AND d.submitted_at <= pg_catalog.now() - interval '1 minute')))
         OR (d.state = 'issued' AND d.signed_file_id IS NULL AND d.issued_at <= pg_catalog.now() - interval '10 seconds'
             AND (d.next_check_at IS NULL OR d.next_check_at <= pg_catalog.now()))
         OR (d.state = 'issued' AND d.signed_file_id IS NOT NULL
             AND (d.eod_transmission_state = 'pending_eod'
                  OR (d.eod_transmission_state = 'failed' AND d.issued_at >= pg_catalog.now() - interval '7 days'))
             AND d.issued_at <= pg_catalog.now() - interval '10 seconds'
             AND (d.next_check_at IS NULL OR d.next_check_at <= pg_catalog.now())))
    AND (p_after_org IS NULL OR (d.org_id, d.id) > (p_after_org, p_after_draft))
  ORDER BY d.org_id, d.id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;
REVOKE ALL ON FUNCTION ludy_finance.einvoice_due(uuid, uuid, int) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.einvoice_due(uuid, uuid, int) TO ludy_worker;
