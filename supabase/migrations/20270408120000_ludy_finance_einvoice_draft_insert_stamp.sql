-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #2561 item 7, follow-up of #2502, ADR-0044): the e-invoice draft guard stamps who made a draft and when, on INSERT. Idempotent; applied files stay untouched.
--
--   Before   A person's INSERT chose `created_by` (any member of the org, or NULL) and `created_at` / `updated_at` (any time). #20270407120000 already refused a statement that
--            changes `created_by` or `created_at` of an existing draft.
--   Now      The INSERT branch of ludy_finance.einvoice_draft_guard() sets `created_by` to the acting user of the context (NULL for the system, an agent or no context),
--            `created_at` and `updated_at` to now(), the way it already sets `idempotency_key` for a person. `finance.einvoice_draft.save`, the correction and the order handoff
--            insert the acting user (NULL unless the actor is a user, which is what the context carries) and let the times default, so no value changes for them.
-- The function is replaced whole (same name, signature, owner and grants); nothing else in it changes. `updated_at` is not forced on UPDATE: the commands set it, it has no
-- integrity meaning, and the update rule's first exit compares the whole row.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.einvoice_draft_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := (SELECT ludy_kernel.ctx_actor_type()) = 'system';
  v_move text;
  -- Everything a transition may touch besides the state: compared as a whole, with the columns that have their own rule taken out below.
  v_free text[] := ARRAY['state', 'provider_ref', 'idempotency_key', 'updated_at', 'issued_number', 'issued_at', 'authority_code', 'signed_file_id', 'pdf_file_id', 'error_code', 'submitted_at', 'next_check_at', 'check_attempts', 'channel_connection_id', 'pinned_seller_name'];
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
       OR NEW.pinned_seller_name IS NOT NULL THEN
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
