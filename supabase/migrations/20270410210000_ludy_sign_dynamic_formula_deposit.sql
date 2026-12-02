-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy eSign Slice 7c-1 (#5964):
--   1. Extend ludy_sign.envelope_deposit with amount_mode ('fixed' | 'formula'), formula_field_key,
--      and deposit_percent (1..100), allowing amount IS NULL until final signer completion for formula mode.
--   2. Update ludy_sign.freeze_envelope_deposit_snapshot so formula deposits freeze only bank profile
--      columns (leaving snapshot_emvco_payload = NULL and snapshot_vietqr_* = NULL so static PNGs never
--      shadow dynamic EMVCo SVGs).
--   3. Update envelope_deposit triggers and public_submit_evaluated so final signer completion atomically
--      resolves formula deposit amount and snapshot_emvco_payload, while withholding incomplete or
--      zero/hidden/unresolved formula deposits across all public summary, QR, and notice RPCs.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_sign.envelope_deposit for fixed vs formula deposit modes
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope_deposit
  ADD COLUMN IF NOT EXISTS amount_mode text NOT NULL DEFAULT 'fixed',
  ADD COLUMN IF NOT EXISTS formula_field_key text,
  ADD COLUMN IF NOT EXISTS deposit_percent smallint;

ALTER TABLE ludy_sign.envelope_deposit
  ALTER COLUMN amount DROP NOT NULL;

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_amount_check;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_amount_check
  CHECK (amount IS NULL OR (amount > 0 AND amount <= 9999999999999999.9999));

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_vnd_integer_ck;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_vnd_integer_ck
  CHECK (amount IS NULL OR currency <> 'VND' OR amount = pg_catalog.trunc(amount));

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_amount_mode_check;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_amount_mode_check
  CHECK (amount_mode IN ('fixed', 'formula'));

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_formula_field_key_check;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_formula_field_key_check
  CHECK (
    formula_field_key IS NULL
    OR (
      formula_field_key ~ '^[a-z][a-z0-9_]{0,63}$'
      AND pg_catalog.lower(formula_field_key) NOT IN ('round', 'min', 'max', 'sum', 'if', 'vat')
    )
  );

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_deposit_percent_check;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_deposit_percent_check
  CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 1 AND 100);

ALTER TABLE ludy_sign.envelope_deposit
  DROP CONSTRAINT IF EXISTS envelope_deposit_mode_fields_ck;
ALTER TABLE ludy_sign.envelope_deposit
  ADD CONSTRAINT envelope_deposit_mode_fields_ck
  CHECK (
    (
      amount_mode = 'fixed'
      AND amount IS NOT NULL
      AND formula_field_key IS NULL
      AND deposit_percent IS NULL
    )
    OR (
      amount_mode = 'formula'
      AND formula_field_key IS NOT NULL
      AND deposit_percent IS NOT NULL
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Update freeze_envelope_deposit_snapshot for formula mode
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.freeze_envelope_deposit_snapshot(
  p_org_id uuid,
  p_envelope_id uuid,
  p_emvco_payload text DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_now timestamptz DEFAULT pg_catalog.clock_timestamp()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ctx_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', COALESCE(p_now, pg_catalog.clock_timestamp()));
  v_env record;
  v_dep record;
  v_profile record;
  v_file_err text;
  v_emvco text := NULLIF(pg_catalog.btrim(COALESCE(p_emvco_payload, '')), '');
  v_actor_id uuid;
  v_is_formula boolean := false;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor <> 'system' THEN
    IF v_actor <> 'user' OR p_org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() OR v_ctx_user IS NULL THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = p_org_id
        AND m.user_id = v_ctx_user
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT ludy_kernel.org_app_on(p_org_id, 'sign') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.status, e.source_kind, e.sent_at
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = p_org_id
    AND e.id = p_envelope_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_ENVELOPE_NOT_FOUND' USING ERRCODE = '42501';
  END IF;

  IF v_env.source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RAISE EXCEPTION 'SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit requests are forbidden on hr_contract and meeting_minutes envelopes';
  END IF;

  IF v_env.status IS DISTINCT FROM 'sent' OR v_env.sent_at IS NULL THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit snapshot can only be frozen when sending an envelope';
  END IF;

  IF v_actor <> 'system' THEN
    v_now := pg_catalog.date_trunc('milliseconds', COALESCE(v_env.sent_at, pg_catalog.clock_timestamp()));
  END IF;

  SELECT ed.*
  INTO v_dep
  FROM ludy_sign.envelope_deposit ed
  WHERE ed.org_id = p_org_id
    AND ed.envelope_id = p_envelope_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('frozen', false);
  END IF;

  IF v_dep.snapshot_frozen_at IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit snapshot is already frozen';
  END IF;

  v_is_formula := (v_dep.amount_mode = 'formula');

  IF v_dep.deposit_profile_id IS NOT NULL THEN
    SELECT dp.*
    INTO v_profile
    FROM ludy_sign.deposit_profile dp
    WHERE dp.org_id = p_org_id
      AND dp.id = v_dep.deposit_profile_id;
  ELSE
    SELECT dp.*
    INTO v_profile
    FROM ludy_sign.deposit_profile dp
    WHERE dp.org_id = p_org_id
      AND dp.is_default = true;
  END IF;

  IF NOT FOUND
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(v_profile.bank_code, ''))) NOT BETWEEN 1 AND 32
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(v_profile.bank_name, ''))) NOT BETWEEN 1 AND 200
     OR COALESCE(v_profile.account_number, '') !~ '^[A-Za-z0-9]{4,34}$'
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(v_profile.account_holder, ''))) NOT BETWEEN 1 AND 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'frozen', false,
      'error', 'SIGN_DEPOSIT_PROFILE_INCOMPLETE'
    );
  END IF;

  IF v_is_formula THEN
    -- Formula deposits defer QR amount/EMVCo until final signer completion and never copy static PNGs.
    v_emvco := NULL;
  ELSE
    IF v_profile.vietqr_file_id IS NOT NULL THEN
      v_file_err := ludy_sign.deposit_guard_file_error(
        p_org_id,
        v_profile.vietqr_file_id,
        v_profile.vietqr_storage_key,
        v_profile.vietqr_generation,
        v_profile.vietqr_sha256
      );
      IF v_file_err IS NOT NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', v_file_err
        );
      END IF;
    END IF;

    IF v_emvco IS NOT NULL THEN
      IF v_actor <> 'system' THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;
      IF pg_catalog.char_length(v_emvco) > 512
         OR v_emvco !~ '^000201010212.*5303704.*5802VN.*6304[0-9A-F]{4}$'
         OR pg_catalog.strpos(v_emvco, v_profile.account_number) = 0
         OR pg_catalog.strpos(v_emvco, v_dep.memo_token) = 0 THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;
    END IF;
  END IF;

  v_actor_id := COALESCE(v_ctx_user, p_user_id);

  PERFORM pg_catalog.set_config('ludy.sign_deposit_freeze', p_envelope_id::text, true);
  BEGIN
    UPDATE ludy_sign.envelope_deposit ed
    SET snapshot_frozen_at = v_now,
        snapshot_bank_code = v_profile.bank_code,
        snapshot_bank_name = v_profile.bank_name,
        snapshot_account_number = v_profile.account_number,
        snapshot_account_holder = v_profile.account_holder,
        snapshot_finance_bank_account = v_profile.finance_bank_account,
        snapshot_vietqr_file_id = CASE WHEN v_is_formula THEN NULL ELSE v_profile.vietqr_file_id END,
        snapshot_vietqr_storage_key = CASE WHEN v_is_formula THEN NULL ELSE v_profile.vietqr_storage_key END,
        snapshot_vietqr_generation = CASE WHEN v_is_formula THEN NULL ELSE v_profile.vietqr_generation END,
        snapshot_vietqr_sha256 = CASE WHEN v_is_formula THEN NULL ELSE v_profile.vietqr_sha256 END,
        snapshot_emvco_payload = CASE WHEN v_is_formula THEN NULL ELSE v_emvco END,
        updated_by = v_actor_id,
        updated_at = v_now
    WHERE ed.org_id = p_org_id
      AND ed.id = v_dep.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_deposit_freeze', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_deposit_freeze', '', true);

  RETURN pg_catalog.jsonb_build_object(
    'frozen', true,
    'memoToken', v_dep.memo_token,
    'amount', CASE WHEN v_dep.amount IS NOT NULL THEN v_dep.amount::text ELSE NULL END,
    'amountMode', v_dep.amount_mode,
    'accountNumber', v_profile.account_number,
    'accountHolder', v_profile.account_holder
  );
END $$;

-- ---------------------------------------------------------------------------
-- 3. Update envelope_deposit triggers to guard formula resolution
-- ---------------------------------------------------------------------------

-- Forward-declare 9-arg public_submit_evaluated so envelope_deposit_caller_guard can resolve its proowner OID.
CREATE OR REPLACE FUNCTION ludy_sign.public_submit_evaluated(
  p_token_sha256 text,
  p_consent_accepted boolean,
  p_signature_kind text,
  p_signature_typed_text text,
  p_fields jsonb,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_message_id_domain text DEFAULT 'crove.invalid',
  p_server_eval jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN pg_catalog.jsonb_build_object('status', 'not_found');
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_deposit_caller_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
  v_freeze_owner oid := (
    SELECT p.proowner FROM pg_catalog.pg_proc p
    WHERE p.oid = 'ludy_sign.freeze_envelope_deposit_snapshot(uuid,uuid,text,uuid,timestamptz)'::pg_catalog.regprocedure
  );
  v_notice_owner oid := (
    SELECT p.proowner FROM pg_catalog.pg_proc p
    WHERE p.oid = 'ludy_sign.public_record_deposit_notice(text,text,text,text,integer,text,text,text,text)'::pg_catalog.regprocedure
  );
  v_submit_owner oid := (
    SELECT p.proowner FROM pg_catalog.pg_proc p
    WHERE p.oid = 'ludy_sign.public_submit_evaluated(text,boolean,text,text,jsonb,text,text,text,jsonb)'::pg_catalog.regprocedure
  );
  v_cleanup_owner oid := (
    SELECT p.proowner FROM pg_catalog.pg_proc p
    WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure
  );
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF v_actor = 'agent' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NULLIF(pg_catalog.current_setting('ludy.sign_deposit_notice', true), '') IS NOT NULL
     AND (v_notice_owner IS NULL OR v_cur_role IS DISTINCT FROM v_notice_owner) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'signer notice and proof fields are recorded only through the public signing link';
  END IF;

  IF NULLIF(pg_catalog.current_setting('ludy.sign_deposit_freeze', true), '') IS NOT NULL
     AND (v_freeze_owner IS NULL OR v_cur_role IS DISTINCT FROM v_freeze_owner) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'deposit snapshot columns can only be frozen by send workflow';
  END IF;

  IF NULLIF(pg_catalog.current_setting('ludy.sign_deposit_resolve', true), '') IS NOT NULL
     AND (v_submit_owner IS NULL OR v_cur_role IS DISTINCT FROM v_submit_owner) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'formula deposit amount can only be resolved on final signer submission';
  END IF;

  IF NULLIF(pg_catalog.current_setting('ludy.sign_meeting_cleanup', true), '') IS NOT NULL
     AND (v_cleanup_owner IS NULL OR v_cur_role IS DISTINCT FROM v_cleanup_owner) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit configuration cannot be deleted once sent or frozen';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_deposit_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_source_kind text;
  v_env_sealed_file_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;

  IF v_actor IS NOT NULL AND v_actor <> 'system' THEN
    IF v_actor = 'agent' THEN
      RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT e.status, e.source_kind, e.sealed_file_id
  INTO v_env_status, v_env_source_kind, v_env_sealed_file_id
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org AND e.id = v_env_id
  FOR SHARE;

  IF TG_OP IN ('INSERT', 'UPDATE') AND v_env_source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RAISE EXCEPTION 'SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit requests are forbidden on hr_contract and meeting_minutes envelopes';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.snapshot_frozen_at IS NULL AND (v_env_status = 'draft' OR v_env_status IS NULL) THEN
      RETURN OLD;
    END IF;
    IF v_env_source_kind = 'meeting_minutes'
       AND v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit configuration cannot be deleted once sent or frozen';
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.snapshot_frozen_at IS NOT NULL
     AND OLD.signer_notice_at IS NULL
     AND pg_catalog.current_setting('ludy.sign_deposit_notice', true) = OLD.envelope_id::text THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY[
          'signer_notice_at', 'signer_notice_note', 'signer_proof_file_id',
          'signer_proof_filename', 'signer_proof_sha256', 'signer_ip_hash', 'updated_at'
        ])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(NEW) - ARRAY[
          'signer_notice_at', 'signer_notice_note', 'signer_proof_file_id',
          'signer_proof_filename', 'signer_proof_sha256', 'signer_ip_hash', 'updated_at'
        ]) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit terms and snapshot cannot mutate when recording signer notice';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.amount_mode = 'formula'
     AND OLD.amount IS NULL
     AND OLD.snapshot_frozen_at IS NOT NULL
     AND v_env_status = 'completed'
     AND pg_catalog.current_setting('ludy.sign_deposit_resolve', true) = OLD.envelope_id::text THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['amount', 'snapshot_emvco_payload', 'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(NEW) - ARRAY['amount', 'snapshot_emvco_payload', 'updated_at'])
       OR NEW.amount IS NULL
       OR NEW.snapshot_vietqr_file_id IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'only formula deposit amount and EMVCo payload may resolve upon completion';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.snapshot_frozen_at IS NULL
     AND NEW.snapshot_frozen_at IS NOT NULL
     AND v_env_status = 'sent'
     AND pg_catalog.current_setting('ludy.sign_deposit_freeze', true) = OLD.envelope_id::text THEN
    IF (NEW.amount, NEW.amount_mode, NEW.formula_field_key, NEW.deposit_percent, NEW.currency,
        NEW.memo_token, NEW.due_days, NEW.deposit_profile_id, NEW.note,
        NEW.signer_notice_at, NEW.signer_notice_note, NEW.signer_proof_file_id,
        NEW.signer_proof_filename, NEW.signer_proof_sha256, NEW.signer_ip_hash)
       IS DISTINCT FROM
       (OLD.amount, OLD.amount_mode, OLD.formula_field_key, OLD.deposit_percent, OLD.currency,
        OLD.memo_token, OLD.due_days, OLD.deposit_profile_id, OLD.note,
        OLD.signer_notice_at, OLD.signer_notice_note, OLD.signer_proof_file_id,
        OLD.signer_proof_filename, OLD.signer_proof_sha256, OLD.signer_ip_hash) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit terms cannot change when freezing snapshot';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.signer_notice_at, NEW.signer_notice_note, NEW.signer_proof_file_id, NEW.signer_proof_filename, NEW.signer_proof_sha256, NEW.signer_ip_hash)
     IS DISTINCT FROM
     (CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_notice_at ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_notice_note ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_file_id ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_filename ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_sha256 ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_ip_hash ELSE NULL END) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'signer notice and proof fields are recorded only through the public signing link';
  END IF;

  IF (NEW.snapshot_frozen_at, NEW.snapshot_bank_code, NEW.snapshot_bank_name, NEW.snapshot_account_number,
      NEW.snapshot_account_holder, NEW.snapshot_finance_bank_account, NEW.snapshot_vietqr_file_id,
      NEW.snapshot_vietqr_storage_key, NEW.snapshot_vietqr_generation, NEW.snapshot_vietqr_sha256, NEW.snapshot_emvco_payload)
     IS DISTINCT FROM
     (CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_frozen_at ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_bank_code ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_bank_name ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_account_number ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_account_holder ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_finance_bank_account ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_file_id ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_storage_key ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_generation ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_sha256 ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_emvco_payload ELSE NULL END) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'deposit snapshot columns can only be frozen by send workflow';
  END IF;

  IF NEW.amount_mode = 'formula' AND NEW.amount IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'formula deposit amount is resolved only upon final signer completion';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit request can only be configured while envelope is draft';
    END IF;
    IF NEW.deposit_profile_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_sign.deposit_profile dp
         WHERE dp.org_id = NEW.org_id AND dp.id = NEW.deposit_profile_id
       ) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_PROFILE_NOT_FOUND'
        USING ERRCODE = '23503',
              DETAIL = 'deposit_profile_id does not belong to this organization';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.snapshot_frozen_at IS NOT NULL OR v_env_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit request cannot be modified after send';
  END IF;

  IF NEW.deposit_profile_id IS NOT NULL
     AND NEW.deposit_profile_id IS DISTINCT FROM OLD.deposit_profile_id
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.deposit_profile dp
       WHERE dp.org_id = NEW.org_id AND dp.id = NEW.deposit_profile_id
     ) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_PROFILE_NOT_FOUND'
      USING ERRCODE = '23503',
            DETAIL = 'deposit_profile_id does not belong to this organization';
  END IF;

  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Gate public deposit summary, QR source, and transfer notice on completion
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.deposit_public_summary_json(
  p_org_id uuid,
  p_envelope_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'amount', pg_catalog.trim_scale(ed.amount)::text,
    'currency', ed.currency,
    'memoToken', ed.memo_token,
    'dueDays', ed.due_days,
    'note', ed.note,
    'bankCode', ed.snapshot_bank_code,
    'bankName', ed.snapshot_bank_name,
    'accountNumber', ed.snapshot_account_number,
    'accountHolder', ed.snapshot_account_holder,
    'hasQrPng', (ed.amount_mode = 'fixed' AND ed.snapshot_vietqr_file_id IS NOT NULL),
    'emvcoPayload', ed.snapshot_emvco_payload,
    'signerNoticeAt', CASE
      WHEN ed.signer_notice_at IS NOT NULL
      THEN pg_catalog.to_char(ed.signer_notice_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END,
    'signerNoticeNote', ed.signer_notice_note,
    'signerProofFilename', ed.signer_proof_filename,
    'signerProofSha256', ed.signer_proof_sha256
  )
  FROM ludy_sign.envelope_deposit ed
  JOIN ludy_sign.envelope e
    ON e.org_id = ed.org_id AND e.id = ed.envelope_id
  WHERE ed.org_id = p_org_id
    AND ed.envelope_id = p_envelope_id
    AND ed.snapshot_frozen_at IS NOT NULL
    AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    AND ed.amount IS NOT NULL
    AND (ed.amount_mode = 'fixed' OR e.status = 'completed');
$$;

CREATE OR REPLACE FUNCTION ludy_sign.public_deposit_qr_source(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_row record;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.org_id,
    tok.id AS token_id,
    tok.revoked_at,
    tok.expires_at AS token_expires_at,
    tok.in_person_host_user_id,
    e.status AS envelope_status,
    e.source_kind,
    s.id AS signer_id,
    s.signer_role,
    s.status AS signer_status,
    s.require_email_otp,
    t.status AS tenant_status,
    ed.amount_mode,
    ed.amount,
    ed.snapshot_frozen_at,
    ed.snapshot_vietqr_file_id,
    ed.snapshot_vietqr_storage_key,
    ed.snapshot_vietqr_generation,
    ed.snapshot_vietqr_sha256
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id AND s.id = tok.signer_id AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  JOIN ludy_sign.envelope_deposit ed
    ON ed.org_id = tok.org_id AND ed.envelope_id = tok.envelope_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.in_person_host_user_id IS NOT NULL
     OR v_row.signer_role = 'cc'
     OR v_row.signer_status IS DISTINCT FROM 'signed'
     OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed')
     OR v_row.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_row.amount_mode <> 'fixed'
     OR v_row.amount IS NULL
     OR v_row.snapshot_frozen_at IS NULL
     OR v_row.snapshot_vietqr_file_id IS NULL
     OR v_row.snapshot_vietqr_storage_key IS NULL
     OR v_row.snapshot_vietqr_generation IS NULL
     OR v_row.snapshot_vietqr_sha256 IS NULL
     OR ludy_sign.deposit_guard_file_error(
          v_row.org_id,
          v_row.snapshot_vietqr_file_id,
          v_row.snapshot_vietqr_storage_key,
          v_row.snapshot_vietqr_generation,
          v_row.snapshot_vietqr_sha256
        ) IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF v_row.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'otpRequired', true
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'otpRequired', false,
    'storageKey', v_row.snapshot_vietqr_storage_key,
    'generation', v_row.snapshot_vietqr_generation,
    'sha256', v_row.snapshot_vietqr_sha256
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_deposit_notice_preflight(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_row record;
  v_otp_required boolean := false;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    tok.org_id,
    tok.id AS token_id,
    tok.revoked_at,
    tok.expires_at AS token_expires_at,
    tok.in_person_host_user_id,
    e.status AS envelope_status,
    e.source_kind,
    s.id AS signer_id,
    s.signer_role,
    s.status AS signer_status,
    s.require_email_otp,
    t.status AS tenant_status,
    ed.envelope_id,
    ed.amount_mode,
    ed.amount,
    ed.snapshot_frozen_at,
    ed.signer_notice_at
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id AND s.id = tok.signer_id AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  JOIN ludy_sign.envelope_deposit ed
    ON ed.org_id = tok.org_id AND ed.envelope_id = tok.envelope_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND
     OR v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.in_person_host_user_id IS NOT NULL
     OR v_row.signer_role = 'cc'
     OR v_row.signer_status IS DISTINCT FROM 'signed'
     OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed')
     OR v_row.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_row.snapshot_frozen_at IS NULL
     OR v_row.amount IS NULL
     OR (v_row.amount_mode = 'formula' AND v_row.envelope_status <> 'completed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  v_otp_required := (
    v_row.require_email_otp
    AND ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NULL
  );

  IF v_otp_required THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'orgId', v_row.org_id,
      'otpRequired', true
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_row.org_id,
    'otpRequired', false,
    'alreadyNoticed', (v_row.signer_notice_at IS NOT NULL),
    'deposit', CASE
      WHEN v_row.signer_notice_at IS NOT NULL
        THEN ludy_sign.deposit_public_summary_json(v_row.org_id, v_row.envelope_id)
      ELSE NULL
    END
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_record_deposit_notice(
  p_token_sha256 text,
  p_note text DEFAULT NULL,
  p_proof_filename text DEFAULT NULL,
  p_proof_content_type text DEFAULT NULL,
  p_proof_size_bytes integer DEFAULT NULL,
  p_proof_sha256 text DEFAULT NULL,
  p_proof_storage_key text DEFAULT NULL,
  p_proof_generation text DEFAULT NULL,
  p_ip_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_deposit_row record;
  v_otp_verified boolean := false;
  v_has_proof boolean := false;
  v_clean_note text;
  v_clean_filename text;
  v_proof_file_id uuid;
  v_existing_file record;
  v_ip_hash text;
  v_actor_label text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> envelope_deposit.
  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.id = v_lookup.signer_id
    AND s.envelope_id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  SELECT ed.*
  INTO v_deposit_row
  FROM ludy_sign.envelope_deposit ed
  WHERE ed.org_id = v_lookup.org_id
    AND ed.envelope_id = v_env.id
  FOR UPDATE;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR v_signer.status IS DISTINCT FROM 'signed'
     OR v_env.status NOT IN ('sent', 'in_progress', 'completed')
     OR v_env.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_deposit_row.snapshot_frozen_at IS NULL
     OR v_deposit_row.amount IS NULL
     OR (v_deposit_row.amount_mode = 'formula' AND v_env.status <> 'completed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before reporting transfer'
    );
  END IF;

  IF v_deposit_row.signer_notice_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'orgId', v_lookup.org_id,
      'deposit', ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id)
    );
  END IF;

  IF p_note IS NOT NULL THEN
    v_clean_note := NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(p_note, '[[:cntrl:]]+', ' ', 'g')), 300), '');
  END IF;

  v_has_proof := p_proof_sha256 IS NOT NULL OR p_proof_storage_key IS NOT NULL OR p_proof_content_type IS NOT NULL OR p_proof_size_bytes IS NOT NULL;
  IF v_has_proof THEN
    IF p_proof_content_type IS DISTINCT FROM 'image/png' AND p_proof_content_type IS DISTINCT FROM 'image/jpeg' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'UNSUPPORTED_TYPE', 'httpStatus', 415, 'message', 'Deposit proof must be PNG or JPEG');
    END IF;
    IF p_proof_size_bytes IS NULL OR p_proof_size_bytes < 1 OR p_proof_size_bytes > 2097152 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOO_LARGE', 'httpStatus', 413, 'message', 'Deposit proof exceeds 2 MB');
    END IF;
    IF p_proof_sha256 IS NULL OR p_proof_sha256 !~ '^[0-9a-f]{64}$'
       OR p_proof_storage_key IS NULL OR pg_catalog.btrim(p_proof_storage_key) = ''
       OR p_proof_generation IS NULL OR pg_catalog.btrim(p_proof_generation) = '' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid deposit proof metadata');
    END IF;
    v_clean_filename := pg_catalog.left(
      COALESCE(
        NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_proof_filename, ''), '[[:cntrl:]/\\]+', '-', 'g')), ''),
        CASE WHEN p_proof_content_type = 'image/png' THEN 'deposit-proof.png' ELSE 'deposit-proof.jpg' END
      ),
      160
    );

    INSERT INTO ludy_kernel.file (
      org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at
    )
    VALUES (
      v_lookup.org_id,
      p_proof_sha256,
      p_proof_storage_key,
      p_proof_generation,
      v_clean_filename,
      p_proof_content_type,
      p_proof_size_bytes::bigint,
      'sign_attachment',
      NULL,
      v_now
    )
    ON CONFLICT (org_id, sha256) DO NOTHING
    RETURNING id INTO v_proof_file_id;

    IF v_proof_file_id IS NULL THEN
      SELECT fl.id, fl.source
      INTO v_existing_file
      FROM ludy_kernel.file fl
      WHERE fl.org_id = v_lookup.org_id
        AND fl.sha256 = p_proof_sha256
      FOR UPDATE;

      IF NOT FOUND
         OR v_existing_file.source <> 'sign_attachment'
         OR EXISTS (
           SELECT 1
           FROM ludy_sign.envelope ce
           WHERE ce.org_id = v_lookup.org_id
             AND ce.source_kind IN ('hr_contract', 'meeting_minutes')
             AND (
               ce.source_file_id = v_existing_file.id
               OR ce.sealed_file_id = v_existing_file.id
               OR ce.certificate_file_id = v_existing_file.id
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.ca_signing_request r
                 WHERE r.org_id = ce.org_id
                   AND r.envelope_id = ce.id
                   AND r.pades_file_id = v_existing_file.id
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.field fld
                 WHERE fld.org_id = ce.org_id
                   AND fld.envelope_id = ce.id
                   AND fld.attachment_file_id = v_existing_file.id
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.envelope_document doc
                 WHERE doc.org_id = ce.org_id
                   AND doc.envelope_id = ce.id
                   AND doc.file_id = v_existing_file.id
               )
             )
         ) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'FILE_SOURCE_CONFLICT',
          'httpStatus', 409,
          'message', 'File already exists under a different source in this organization'
        );
      END IF;
      v_proof_file_id := v_existing_file.id;
    END IF;
  END IF;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', v_env.id::text, true);
  BEGIN
    UPDATE ludy_sign.envelope_deposit ed
    SET signer_notice_at = v_now,
        signer_notice_note = v_clean_note,
        signer_proof_file_id = v_proof_file_id,
        signer_proof_filename = v_clean_filename,
        signer_proof_sha256 = p_proof_sha256,
        signer_ip_hash = v_ip_hash,
        updated_at = v_now
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', '', true);

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'deposit_notice_recorded',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'memoToken', v_deposit_row.memo_token,
      'hasNote', (v_clean_note IS NOT NULL),
      'hasProof', (v_proof_file_id IS NOT NULL),
      'proofSha256', p_proof_sha256
    ),
    v_ip_hash,
    NULL,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'deposit', ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id)
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Update public_submit_context & public_submit_evaluated for dynamic deposits
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_submit_context(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_fields jsonb := '[]'::jsonb;
  v_dep_values jsonb := '{}'::jsonb;
  v_dep_hash text;
  v_has_logic boolean := false;
  v_has_number boolean := false;
  v_dep_row record;
  v_target_field record;
  v_target_json jsonb := NULL;
  v_target_hash text := NULL;
  v_formula_deposit jsonb := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT e.id, e.status, e.expires_at, e.source_kind
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id;

  SELECT s.id, s.signer_role, s.status, s.require_email_otp
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id;

  SELECT tok.id, tok.revoked_at, tok.used_at, tok.expires_at
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR v_signer.status IN ('waiting', 'voided', 'expired')
     OR v_env.status IN ('draft', 'voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF v_signer.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'otp_required');
  END IF;

  SELECT
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', f.id,
          'fieldKey', f.field_key,
          'fieldType', f.field_type,
          'required', f.required,
          'valueText', f.value_text,
          'valueChecked', f.value_checked,
          'condition', f.condition_json,
          'formula', f.formula_json,
          'hasAttachment', (f.attachment_file_id IS NOT NULL)
        )
        ORDER BY COALESCE(d.doc_index, 1) ASC, f.id ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(pg_catalog.bool_or(f.condition_json IS NOT NULL OR f.field_type = 'formula'), false),
    COALESCE(pg_catalog.bool_or(f.field_type = 'number'), false)
  INTO v_fields, v_has_logic, v_has_number
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values, dc.dependency_hash
  INTO v_dep_values, v_dep_hash
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT
      ed.formula_field_key,
      ed.deposit_percent,
      ed.snapshot_bank_code,
      ed.snapshot_account_number,
      ed.memo_token
    INTO v_dep_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.amount IS NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL;

    IF FOUND THEN
      SELECT f.id, f.signer_id, f.field_type, f.value_text, (f.filled_at IS NOT NULL) AS filled
      INTO v_target_field
      FROM ludy_sign.field f
      WHERE f.org_id = v_lookup.org_id
        AND f.envelope_id = v_env.id
        AND f.field_key = v_dep_row.formula_field_key
        AND f.field_type IN ('number', 'formula')
      LIMIT 1;

      IF FOUND THEN
        v_target_json := pg_catalog.jsonb_build_object(
          'id', v_target_field.id,
          'signerId', v_target_field.signer_id,
          'fieldType', v_target_field.field_type,
          'valueText', v_target_field.value_text,
          'filled', v_target_field.filled
        );
        v_target_hash := pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(v_target_json::text, 'UTF8')),
          'hex'
        );
      ELSE
        v_target_json := NULL;
        v_target_hash := pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to('none', 'UTF8')),
          'hex'
        );
      END IF;

      v_formula_deposit := pg_catalog.jsonb_build_object(
        'signerId', v_signer.id,
        'formulaFieldKey', v_dep_row.formula_field_key,
        'depositPercent', v_dep_row.deposit_percent,
        'bankCode', v_dep_row.snapshot_bank_code,
        'accountNumber', v_dep_row.snapshot_account_number,
        'memoToken', v_dep_row.memo_token,
        'targetField', v_target_json,
        'targetHash', v_target_hash
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ready',
    'orgId', v_lookup.org_id,
    'signerId', v_signer.id,
    'hasLogic', v_has_logic,
    'hasNumber', v_has_number,
    'dependencyHash', v_dep_hash,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'fields', v_fields,
    'formulaDeposit', v_formula_deposit
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_submit_evaluated(
  p_token_sha256 text,
  p_consent_accepted boolean,
  p_signature_kind text,
  p_signature_typed_text text,
  p_fields jsonb,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_message_id_domain text DEFAULT 'crove.invalid',
  p_server_eval jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_field record;
  v_sub jsonb;
  v_sub_text text;
  v_sub_png text;
  v_raw_b64 text;
  v_png_bytes bytea;
  v_sub_checked boolean;
  v_saw_sig_png boolean := false;
  v_filled_count integer := 0;
  v_doc_count integer := 1;
  v_sig_kind text;
  v_typed_text text := pg_catalog.left(NULLIF(pg_catalog.btrim(COALESCE(p_signature_typed_text, '')), ''), 200);
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_total_signers integer := 0;
  v_remaining integer := 0;
  v_all_completed boolean := false;
  v_next_env_status text;
  v_next_order integer;
  v_outbox_id uuid;
  v_domain text := CASE WHEN p_message_id_domain IS NOT NULL AND pg_catalog.btrim(p_message_id_domain) ~ '^[A-Za-z0-9.-]{1,120}$'
    THEN pg_catalog.lower(pg_catalog.btrim(p_message_id_domain)) ELSE 'crove.invalid' END;
  v_org_name text;
  v_doc_title text;
  v_next_signer record;
  v_to_email text;
  v_to_hash text;
  v_suppressed boolean;
  v_invalid_field_count integer := 0;
  v_dup_field_count integer := 0;
  v_deposit jsonb;
  v_has_logic boolean := false;
  v_dep_hash text;
  v_hidden_ids uuid[] := ARRAY[]::uuid[];
  v_invalid_hidden_count integer := 0;
  v_is_hidden boolean := false;
  v_computed_val text;
  v_deposit_row record;
  v_has_formula_deposit boolean := false;
  v_target_field record;
  v_target_json jsonb;
  v_target_hash text;
  v_resolved_amount numeric;
  v_resolved_amount_text text;
  v_eval_amount text;
  v_eval_emvco text;
  v_emvco_amount_tag text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Canonical lock order: envelope -> signer (all envelope signers ORDER BY id) -> signing_token -> field (ORDER BY id) -> envelope_deposit.
  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  PERFORM 1
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
  ORDER BY s.id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.id = v_lookup.signer_id;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR v_signer.status IN ('waiting', 'voided', 'expired')
     OR v_env.status IN ('draft', 'voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF NOT COALESCE(p_consent_accepted, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_CONSENT_REQUIRED',
      'httpStatus', 422,
      'message', 'Electronic signature consent must be accepted before submitting'
    );
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before signing'
    );
  END IF;

  IF p_signature_kind IS NOT NULL AND p_signature_kind NOT IN ('draw', 'type') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid signature kind');
  END IF;

  IF p_fields IS NULL OR pg_catalog.jsonb_typeof(p_fields) <> 'array' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'fields must be an array');
  END IF;

  SELECT GREATEST(pg_catalog.count(*)::integer, 1)
  INTO v_doc_count
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  SELECT pg_catalog.count(*)::integer
  INTO v_invalid_field_count
  FROM pg_catalog.jsonb_array_elements(p_fields) elem
  WHERE pg_catalog.jsonb_typeof(elem) <> 'object'
     OR COALESCE(elem->>'fieldId', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_sign.field f
       WHERE f.org_id = v_lookup.org_id
         AND f.envelope_id = v_env.id
         AND f.signer_id = v_signer.id
         AND f.id = (elem->>'fieldId')::uuid
     );

  IF v_invalid_field_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 422,
      'message', 'Submitted field is not assigned to this signer'
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_dup_field_count
  FROM (
    SELECT (elem->>'fieldId')::uuid AS fid
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    GROUP BY (elem->>'fieldId')::uuid
    HAVING pg_catalog.count(*) > 1
  ) dup;

  IF v_dup_field_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DUPLICATE_FIELD',
      'httpStatus', 422,
      'message', 'Duplicate submission for the same field'
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
      AND (f.condition_json IS NOT NULL OR f.field_type = 'formula')
  )
  INTO v_has_logic;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT ed.*
    INTO v_deposit_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.amount IS NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL;
    v_has_formula_deposit := FOUND;
  END IF;

  IF v_has_logic THEN
    IF p_server_eval IS NULL OR pg_catalog.jsonb_typeof(p_server_eval) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Server logic evaluation payload is required for conditional or formula fields'
      );
    END IF;

    SELECT dc.dependency_hash
    INTO v_dep_hash
    FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

    IF COALESCE(p_server_eval->>'dependencyHash', '') IS DISTINCT FROM v_dep_hash THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'STALE_DEPENDENCY',
        'httpStatus', 409,
        'message', 'Referenced upstream field values changed; retry submission'
      );
    END IF;

    IF p_server_eval ? 'hiddenFieldIds' THEN
      IF pg_catalog.jsonb_typeof(p_server_eval->'hiddenFieldIds') <> 'array' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD',
          'httpStatus', 422,
          'message', 'hiddenFieldIds must be an array'
        );
      END IF;

      SELECT pg_catalog.count(*)::integer
      INTO v_invalid_hidden_count
      FROM pg_catalog.jsonb_array_elements_text(p_server_eval->'hiddenFieldIds') AS hid(val)
      WHERE hid.val !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         OR NOT EXISTS (
           SELECT 1
           FROM ludy_sign.field f
           WHERE f.org_id = v_lookup.org_id
             AND f.envelope_id = v_env.id
             AND f.signer_id = v_signer.id
             AND f.id = hid.val::uuid
             AND f.condition_json IS NOT NULL
             AND f.field_type NOT IN ('signature', 'stamp', 'initials')
         );

      IF v_invalid_hidden_count > 0 THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD',
          'httpStatus', 422,
          'message', 'hiddenFieldIds contains an unconditioned or foreign field'
        );
      END IF;

      SELECT COALESCE(
        ARRAY(
          SELECT DISTINCT hid.val::uuid
          FROM pg_catalog.jsonb_array_elements_text(p_server_eval->'hiddenFieldIds') AS hid(val)
        ),
        ARRAY[]::uuid[]
      )
      INTO v_hidden_ids;
    END IF;

    IF (p_server_eval ? 'computedFormulas')
       AND pg_catalog.jsonb_typeof(p_server_eval->'computedFormulas') <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'computedFormulas must be an object'
      );
    END IF;
  ELSIF p_server_eval IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_server_eval) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Invalid server evaluation payload'
      );
    END IF;
    IF (p_server_eval ? 'hiddenFieldIds')
       AND pg_catalog.jsonb_typeof(p_server_eval->'hiddenFieldIds') = 'array'
       AND pg_catalog.jsonb_array_length(p_server_eval->'hiddenFieldIds') > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'hiddenFieldIds is not allowed when signer has no conditional fields'
      );
    END IF;
  END IF;

  IF v_has_formula_deposit AND p_server_eval IS NOT NULL AND p_server_eval ? 'formulaDeposit' THEN
    IF pg_catalog.jsonb_typeof(p_server_eval->'formulaDeposit') <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Invalid formulaDeposit payload'
      );
    END IF;

    SELECT f.id, f.signer_id, f.field_type, f.value_text, (f.filled_at IS NOT NULL) AS filled
    INTO v_target_field
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.field_key = v_deposit_row.formula_field_key
      AND f.field_type IN ('number', 'formula')
    LIMIT 1;

    IF FOUND THEN
      v_target_json := pg_catalog.jsonb_build_object(
        'id', v_target_field.id,
        'signerId', v_target_field.signer_id,
        'fieldType', v_target_field.field_type,
        'valueText', v_target_field.value_text,
        'filled', v_target_field.filled
      );
      v_target_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_target_json::text, 'UTF8')),
        'hex'
      );
    ELSE
      v_target_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to('none', 'UTF8')),
        'hex'
      );
    END IF;

    IF COALESCE(p_server_eval->'formulaDeposit'->>'targetHash', '') IS DISTINCT FROM v_target_hash THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'STALE_DEPENDENCY',
        'httpStatus', 409,
        'message', 'Referenced upstream field values changed; retry submission'
      );
    END IF;
  END IF;

  -- Lock and validate required fields across ALL packet documents under the single consent action.
  FOR v_field IN
    SELECT f.*, d.doc_index AS doc_index, d.title AS doc_title
    FROM ludy_sign.field f
    LEFT JOIN ludy_sign.envelope_document d
      ON d.org_id = f.org_id
     AND d.id = f.document_id
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
    ORDER BY COALESCE(d.doc_index, 1) ASC, f.id ASC
    FOR UPDATE OF f
  LOOP
    v_is_hidden := v_field.id = ANY(v_hidden_ids);
    IF v_is_hidden THEN
      CONTINUE;
    END IF;

    SELECT elem INTO v_sub
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    WHERE (elem->>'fieldId')::uuid = v_field.id
    LIMIT 1;

    IF v_field.field_type IN ('signature', 'stamp') THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Signature text exceeds maximum length');
      END IF;
      IF v_sub_png IS NOT NULL THEN
        v_raw_b64 := CASE
          WHEN v_sub_png LIKE 'data:image/png;base64,%' THEN pg_catalog.substr(v_sub_png, 23)
          WHEN v_sub_png LIKE 'data:%' THEN NULL
          ELSE v_sub_png
        END;
        IF v_raw_b64 IS NULL OR pg_catalog.length(v_raw_b64) > 360000 OR v_raw_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp PNG is malformed');
        END IF;
        BEGIN
          v_png_bytes := pg_catalog.decode(v_raw_b64, 'base64');
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp PNG base64 decode failed');
        END;
        IF pg_catalog.octet_length(v_png_bytes) < 45
           OR pg_catalog.octet_length(v_png_bytes) > 262144
           OR pg_catalog.substr(v_png_bytes, 1, 8) IS DISTINCT FROM '\x89504e470d0a1a0a'::bytea THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp payload does not contain a valid PNG image');
        END IF;
        v_saw_sig_png := true;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', CASE WHEN v_field.field_type = 'stamp'
            THEN 'Required stamp field is missing a PNG stamp'
            ELSE 'Required signature field is missing a PNG signature' END
        );
      END IF;
    ELSIF v_field.field_type = 'initials' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Initials text exceeds maximum length');
      END IF;
      IF v_sub_png IS NOT NULL THEN
        v_raw_b64 := CASE
          WHEN v_sub_png LIKE 'data:image/png;base64,%' THEN pg_catalog.substr(v_sub_png, 23)
          WHEN v_sub_png LIKE 'data:%' THEN NULL
          ELSE v_sub_png
        END;
        IF v_raw_b64 IS NULL OR pg_catalog.length(v_raw_b64) > 360000 OR v_raw_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials PNG is malformed');
        END IF;
        BEGIN
          v_png_bytes := pg_catalog.decode(v_raw_b64, 'base64');
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials PNG base64 decode failed');
        END;
        IF pg_catalog.octet_length(v_png_bytes) < 45
           OR pg_catalog.octet_length(v_png_bytes) > 262144
           OR pg_catalog.substr(v_png_bytes, 1, 8) IS DISTINCT FROM '\x89504e470d0a1a0a'::bytea THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials payload does not contain a valid PNG image');
        END IF;
      END IF;
      IF v_sub_png IS NULL AND v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required initials field must be provided');
      END IF;
    ELSIF v_field.field_type = 'text' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueText' THEN
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      ELSE
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_field.value_text, '')), '');
      END IF;
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Field text exceeds maximum length');
      END IF;
      IF v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required text or date field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'number' THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        IF pg_catalog.length(v_sub_text) > 64 OR v_sub_text !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Number field must contain a valid decimal number');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required number field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'formula' THEN
      v_computed_val := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'computedFormulas'->>(v_field.id::text), '')), '');
      IF v_computed_val IS NULL OR pg_catalog.length(v_computed_val) > 64 OR v_computed_val !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_FIELD', 'httpStatus', 422, 'message', 'Formula field is missing a valid server-computed decimal value');
      END IF;
    ELSIF v_field.field_type = 'date' THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Field text exceeds maximum length');
      END IF;
      IF v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required text or date field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'checkbox' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueChecked' THEN
        IF pg_catalog.jsonb_typeof(v_sub->'valueChecked') <> 'boolean' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Checkbox value must be a boolean');
        END IF;
        v_sub_checked := (v_sub->>'valueChecked')::boolean;
        IF v_field.required AND v_sub_checked IS DISTINCT FROM true THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required checkbox field must be checked');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required checkbox field must be checked');
      END IF;
    ELSIF v_field.field_type IN ('dropdown', 'radio') THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        IF v_field.options_json IS NULL OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements_text(v_field.options_json) AS opt(val)
          WHERE opt.val = v_sub_text
        ) THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_FIELD_OPTION',
            'httpStatus', 422,
            'message', 'Submitted choice is not among the allowed options for this field'
          );
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required choice field must have a selected option'
        );
      END IF;
    ELSIF v_field.field_type = 'attachment' THEN
      IF v_field.required AND v_field.attachment_file_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_ATTACHMENT_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required supporting attachment must be uploaded before submitting'
        );
      END IF;
    END IF;
  END LOOP;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  IF v_tok.expires_at <= v_now
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  UPDATE ludy_sign.signing_token
  SET used_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id
    AND used_at IS NULL
    AND revoked_at IS NULL
    AND expires_at > v_now;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  FOR v_field IN
    SELECT f.*
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
    ORDER BY f.id
  LOOP
    v_is_hidden := v_field.id = ANY(v_hidden_ids);
    IF v_is_hidden THEN
      UPDATE ludy_sign.field
      SET value_text = NULL,
          value_checked = NULL,
          signature_png_base64 = NULL,
          attachment_file_id = NULL,
          attachment_filename = NULL,
          attachment_content_type = NULL,
          attachment_size_bytes = NULL,
          attachment_sha256 = NULL,
          filled_at = NULL,
          updated_at = v_now
      WHERE org_id = v_lookup.org_id AND id = v_field.id;
      CONTINUE;
    END IF;

    SELECT elem INTO v_sub
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    WHERE (elem->>'fieldId')::uuid = v_field.id
    LIMIT 1;

    IF v_field.field_type = 'signature' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        IF v_sub_png LIKE 'data:image/png;base64,%' THEN
          v_sub_png := pg_catalog.substr(v_sub_png, 23);
        END IF;
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = COALESCE(v_typed_text, NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '')),
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'stamp' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        IF v_sub_png LIKE 'data:image/png;base64,%' THEN
          v_sub_png := pg_catalog.substr(v_sub_png, 23);
        END IF;
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), ''),
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'initials' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL AND v_sub_png LIKE 'data:image/png;base64,%' THEN
        v_sub_png := pg_catalog.substr(v_sub_png, 23);
      END IF;
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_png IS NOT NULL OR v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'text' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueText' THEN
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      ELSE
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_field.value_text, '')), '');
      END IF;
      IF v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      ELSIF v_field.value_text IS NOT NULL THEN
        UPDATE ludy_sign.field
        SET value_text = NULL,
            filled_at = NULL,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'formula' THEN
      v_computed_val := pg_catalog.btrim(p_server_eval->'computedFormulas'->>(v_field.id::text));
      v_filled_count := v_filled_count + 1;
      UPDATE ludy_sign.field
      SET value_text = v_computed_val,
          value_checked = NULL,
          signature_png_base64 = NULL,
          filled_at = v_now,
          updated_at = v_now
      WHERE org_id = v_lookup.org_id AND id = v_field.id;
    ELSIF v_field.field_type IN ('date', 'dropdown', 'radio', 'number') THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'checkbox' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueChecked' THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_checked = (v_sub->>'valueChecked')::boolean,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'attachment' THEN
      IF v_field.attachment_file_id IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
      END IF;
    END IF;
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_sig_kind := COALESCE(p_signature_kind, CASE WHEN v_typed_text IS NOT NULL THEN 'type' WHEN v_saw_sig_png THEN 'draw' ELSE NULL END);

  UPDATE ludy_sign.signer
  SET status = 'signed',
      signed_at = v_now,
      consent_accepted_at = COALESCE(v_signer.consent_accepted_at, v_now),
      signature_kind = v_sig_kind,
      signature_typed_text = v_typed_text,
      signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
      signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_signer.id;

  SELECT
    pg_catalog.count(*) FILTER (WHERE s.signer_role <> 'cc')::integer,
    pg_catalog.count(*) FILTER (WHERE s.signer_role <> 'cc' AND s.status <> 'signed')::integer
  INTO v_total_signers, v_remaining
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_env.id;

  v_all_completed := v_remaining = 0;
  v_next_env_status := CASE WHEN v_all_completed THEN 'completed' ELSE 'in_progress' END;

  UPDATE ludy_sign.envelope
  SET status = v_next_env_status,
      completed_at = CASE WHEN v_all_completed THEN v_now ELSE completed_at END,
      version = v_env.version + 1,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_env.id;

  IF v_all_completed AND v_has_formula_deposit THEN
    SELECT ed.*
    INTO v_deposit_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
    FOR UPDATE;

    IF FOUND
       AND v_deposit_row.amount_mode = 'formula'
       AND v_deposit_row.snapshot_frozen_at IS NOT NULL
       AND v_deposit_row.amount IS NULL
       AND v_deposit_row.formula_field_key IS NOT NULL
       AND v_deposit_row.deposit_percent IS NOT NULL THEN
      SELECT f.value_text, f.filled_at
      INTO v_target_field
      FROM ludy_sign.field f
      WHERE f.org_id = v_lookup.org_id
        AND f.envelope_id = v_env.id
        AND f.field_key = v_deposit_row.formula_field_key
        AND f.field_type IN ('number', 'formula')
      LIMIT 1;

      IF FOUND
         AND v_target_field.filled_at IS NOT NULL
         AND v_target_field.value_text IS NOT NULL
         AND pg_catalog.length(v_target_field.value_text) <= 64
         AND v_target_field.value_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_resolved_amount := pg_catalog.round(
          (v_target_field.value_text::numeric * v_deposit_row.deposit_percent::numeric) / 100.0,
          0
        );
        IF v_resolved_amount > 0 AND v_resolved_amount <= 9999999999999999 THEN
          v_resolved_amount_text := pg_catalog.trunc(v_resolved_amount)::text;
          v_eval_amount := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'formulaDeposit'->>'amount', '')), '');
          v_eval_emvco := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'formulaDeposit'->>'emvcoPayload', '')), '');
          v_emvco_amount_tag := '54' || pg_catalog.lpad(pg_catalog.char_length(v_resolved_amount_text)::text, 2, '0') || v_resolved_amount_text;

          IF v_eval_amount IS DISTINCT FROM v_resolved_amount_text THEN
            v_eval_emvco := NULL;
          END IF;
          IF v_eval_emvco IS NOT NULL AND (
            pg_catalog.char_length(v_eval_emvco) > 512
            OR v_eval_emvco !~ '^000201010212.*5303704.*5802VN.*6304[0-9A-F]{4}$'
            OR pg_catalog.strpos(v_eval_emvco, v_deposit_row.snapshot_account_number) = 0
            OR pg_catalog.strpos(v_eval_emvco, v_deposit_row.memo_token) = 0
            OR pg_catalog.strpos(v_eval_emvco, v_emvco_amount_tag) = 0
          ) THEN
            v_eval_emvco := NULL;
          END IF;

          PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', v_env.id::text, true);
          BEGIN
            UPDATE ludy_sign.envelope_deposit ed
            SET amount = pg_catalog.trunc(v_resolved_amount),
                snapshot_emvco_payload = v_eval_emvco,
                updated_at = v_now
            WHERE ed.org_id = v_lookup.org_id
              AND ed.id = v_deposit_row.id;
          EXCEPTION WHEN OTHERS THEN
            PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', '', true);
            RAISE;
          END;
          PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', '', true);
        END IF;
      END IF;
    END IF;
  END IF;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  IF v_tok.in_person_host_user_id IS NOT NULL THEN
    PERFORM ludy_sign.public_append_event_with_host(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'in_person_signed',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'routingOrder', v_signer.routing_order,
        'signatureKind', v_sig_kind,
        'filledFields', v_filled_count,
        'documentCount', v_doc_count,
        'hostUserId', v_tok.in_person_host_user_id::text
      ),
      v_ip_hash,
      v_ua,
      v_now,
      v_tok.in_person_host_user_id
    );
  ELSE
    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'signer_signed',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'routingOrder', v_signer.routing_order,
        'signatureKind', v_sig_kind,
        'filledFields', v_filled_count,
        'documentCount', v_doc_count
      ),
      v_ip_hash,
      v_ua,
      v_now
    );
  END IF;

  PERFORM ludy_sign.webhook_enqueue_internal(
    v_lookup.org_id,
    v_env.id,
    'sign.signer.signed',
    v_next_env_status,
    v_now,
    v_signer.id,
    v_signer.signer_role,
    v_now,
    NULL,
    NULL,
    NULL
  );

  IF v_all_completed THEN
    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      NULL,
      'envelope_completed',
      'system',
      'system:sign-public',
      v_env.source_sha256,
      pg_catalog.jsonb_build_object('completedSignerCount', v_total_signers, 'documentCount', v_doc_count),
      NULL,
      NULL,
      v_now
    );

    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (
      v_lookup.org_id,
      'sign.envelope.seal_queued',
      pg_catalog.jsonb_build_object('envelopeId', v_env.id::text),
      'system'
    )
    RETURNING id INTO v_outbox_id;

    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
    VALUES (v_lookup.org_id, v_outbox_id);

    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  ELSIF v_env.routing_mode = 'sequential' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_sign.signer s
      WHERE s.org_id = v_lookup.org_id
        AND s.envelope_id = v_env.id
        AND s.signer_role <> 'cc'
        AND s.status <> 'signed'
        AND s.routing_order <= v_signer.routing_order
    ) THEN
      SELECT pg_catalog.min(s.routing_order)
      INTO v_next_order
      FROM ludy_sign.signer s
      WHERE s.org_id = v_lookup.org_id
        AND s.envelope_id = v_env.id
        AND s.signer_role <> 'cc'
        AND s.status = 'waiting';

      IF v_next_order IS NOT NULL THEN
        v_org_name := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tenant.name, '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
        v_doc_title := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_env.title, '[[:cntrl:]]+', ' ', 'g')), 300), ''), 'Tai lieu');

        FOR v_next_signer IN
          UPDATE ludy_sign.signer s
          SET status = 'pending',
              updated_at = v_now
          WHERE s.org_id = v_lookup.org_id
            AND s.envelope_id = v_env.id
            AND s.signer_role <> 'cc'
            AND s.status = 'waiting'
            AND s.routing_order = v_next_order
          RETURNING s.id, s.delivery_mode, s.email, s.role_label
        LOOP
          IF v_next_signer.delivery_mode = 'email' AND v_next_signer.email IS NOT NULL THEN
            v_to_email := pg_catalog.lower(pg_catalog.btrim(v_next_signer.email));
            v_to_hash := ludy_kernel.mail_address_hash(v_to_email);
            IF v_to_hash IS NOT NULL THEN
              SELECT EXISTS (
                SELECT 1
                FROM ludy_kernel.mail_suppression ms
                WHERE ms.org_id = v_lookup.org_id
                  AND ms.to_hash = v_to_hash
                  AND ms.scope = 'all'
                  AND ms.lifted_at IS NULL
              )
              INTO v_suppressed;

              INSERT INTO ludy_kernel.mail_message (
                org_id, stream, source, source_id, template_key, to_address, to_hash,
                subject, payload, message_id_header, status, created_by
              )
              VALUES (
                v_lookup.org_id,
                'transactional',
                'sign.envelope.send',
                v_next_signer.id,
                'sign.invite',
                v_to_email,
                v_to_hash,
                pg_catalog.left('Moi ky: ' || v_doc_title, 300),
                pg_catalog.jsonb_build_object(
                  'lang', 'vi',
                  'orgName', v_org_name,
                  'envelopeId', v_env.id::text,
                  'signerId', v_next_signer.id::text,
                  'docTitle', v_doc_title,
                  'roleLabel', COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_next_signer.role_label, '[[:cntrl:]]+', ' ', 'g')), 120), ''), 'Nguoi ky'),
                  'expiresAt', CASE WHEN v_env.expires_at IS NOT NULL
                    THEN pg_catalog.to_char(v_env.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    ELSE NULL END
                ),
                '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
                CASE WHEN v_suppressed THEN 'suppressed' ELSE 'queued' END,
                NULL
              );
            END IF;
          END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;

  IF v_tok.in_person_host_user_id IS NULL THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'signerId', v_signer.id,
    'signerStatus', 'signed',
    'envelopeStatus', v_next_env_status,
    'completed', v_all_completed,
    'inPerson', v_tok.in_person_host_user_id IS NOT NULL,
    'signedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'deposit', v_deposit
  );
END $$;

-- ---------------------------------------------------------------------------
-- 6. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz),
  ludy_sign.envelope_deposit_caller_guard(),
  ludy_sign.envelope_deposit_guard(),
  ludy_sign.deposit_public_summary_json(uuid, uuid),
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz), '
      || 'ludy_sign.envelope_deposit_caller_guard(), '
      || 'ludy_sign.envelope_deposit_guard(), '
      || 'ludy_sign.deposit_public_summary_json(uuid, uuid), '
      || 'ludy_sign.public_deposit_qr_source(text), '
      || 'ludy_sign.public_deposit_notice_preflight(text), '
      || 'ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text), '
      || 'ludy_sign.public_submit_context(text), '
      || 'ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb)
TO ludy_app;
