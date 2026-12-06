-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign VietQR deposit (#6757, follow-up of #6709):
-- Authoritative inline PL/pgSQL EMVCo NAPAS 247 (QRIBFTTA) TLV + CRC-16/CCITT-FALSE
-- verification in ludy_sign.freeze_envelope_deposit_snapshot against the 36 sourced
-- NAPAS BINs from VN_BANK_BINS (packages/l10n-vn/src/banks.ts). Allows user-initiated
-- sign.envelope.send to freeze verified EMVCo payloads while rejecting any tampered
-- BIN, account, amount, memo, or CRC payload.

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
  v_sourced_bin text;
  v_clean_acct text;
  v_clean_memo text;
  v_amount_text text;
  v_beneficiary text;
  v_merchant text;
  v_add_data text;
  v_unsigned text;
  v_bytes bytea;
  v_crc integer;
  v_i integer;
  v_bit integer;
  v_expected_emvco text;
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
      v_sourced_bin := CASE pg_catalog.upper(pg_catalog.btrim(v_profile.bank_code))
        WHEN 'AGRIBANK' THEN '970405'
        WHEN 'BIDV' THEN '970418'
        WHEN 'VCB' THEN '970436'
        WHEN 'CTG' THEN '970415'
        WHEN 'COOPBANK' THEN '970446'
        WHEN 'ABB' THEN '970425'
        WHEN 'ACB' THEN '970416'
        WHEN 'BAB' THEN '970409'
        WHEN 'BVB' THEN '970438'
        WHEN 'CBB' THEN '970444'
        WHEN 'EIB' THEN '970431'
        WHEN 'HDB' THEN '970437'
        WHEN 'KLB' THEN '970452'
        WHEN 'LPB' THEN '970449'
        WHEN 'MBB' THEN '970422'
        WHEN 'MSB' THEN '970426'
        WHEN 'NAB' THEN '970428'
        WHEN 'NCB' THEN '970419'
        WHEN 'OCB' THEN '970448'
        WHEN 'OJB' THEN '970414'
        WHEN 'PGB' THEN '970430'
        WHEN 'PVCB' THEN '970412'
        WHEN 'SCB' THEN '970429'
        WHEN 'SGB' THEN '970400'
        WHEN 'SHB' THEN '970443'
        WHEN 'SSB' THEN '970440'
        WHEN 'STB' THEN '970403'
        WHEN 'TCB' THEN '970407'
        WHEN 'TPB' THEN '970423'
        WHEN 'VAB' THEN '970427'
        WHEN 'VCCB' THEN '970454'
        WHEN 'VIB' THEN '970441'
        WHEN 'VPB' THEN '970432'
        WHEN 'IVB' THEN '970434'
        WHEN 'SHBVN' THEN '970424'
        WHEN 'WOO' THEN '970457'
        ELSE NULL
      END;

      IF v_sourced_bin IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_clean_acct := pg_catalog.regexp_replace(v_profile.account_number, '\s+', '', 'g');
      v_clean_memo := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_dep.memo_token, '')));
      IF v_clean_acct !~ '^[A-Za-z0-9]{4,34}$'
         OR v_clean_memo !~ '^CK-[A-Z0-9]{6,12}$'
         OR v_dep.amount IS NULL
         OR v_dep.amount <= 0
         OR v_dep.amount <> pg_catalog.trunc(v_dep.amount) THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_amount_text := pg_catalog.trunc(v_dep.amount)::text;
      IF pg_catalog.char_length(v_amount_text) > 13 THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_beneficiary := '00' || pg_catalog.lpad(pg_catalog.char_length(v_sourced_bin)::text, 2, '0') || v_sourced_bin
        || '01' || pg_catalog.lpad(pg_catalog.char_length(v_clean_acct)::text, 2, '0') || v_clean_acct;
      IF pg_catalog.octet_length(v_beneficiary) > 99 THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_merchant := '0010A000000727'
        || '01' || pg_catalog.lpad(pg_catalog.char_length(v_beneficiary)::text, 2, '0') || v_beneficiary
        || '0208QRIBFTTA';
      IF pg_catalog.octet_length(v_merchant) > 99 THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_add_data := '08' || pg_catalog.lpad(pg_catalog.char_length(v_clean_memo)::text, 2, '0') || v_clean_memo;
      IF pg_catalog.octet_length(v_add_data) > 99 THEN
        RETURN pg_catalog.jsonb_build_object(
          'frozen', false,
          'error', 'SIGN_DEPOSIT_EMVCO_INVALID'
        );
      END IF;

      v_unsigned := '000201010212'
        || '38' || pg_catalog.lpad(pg_catalog.char_length(v_merchant)::text, 2, '0') || v_merchant
        || '5303704'
        || '54' || pg_catalog.lpad(pg_catalog.char_length(v_amount_text)::text, 2, '0') || v_amount_text
        || '5802VN'
        || '62' || pg_catalog.lpad(pg_catalog.char_length(v_add_data)::text, 2, '0') || v_add_data
        || '6304';

      v_bytes := pg_catalog.convert_to(v_unsigned, 'UTF8');
      v_crc := 65535;
      FOR v_i IN 0 .. pg_catalog.octet_length(v_bytes) - 1 LOOP
        v_crc := v_crc # (pg_catalog.get_byte(v_bytes, v_i) << 8);
        FOR v_bit IN 0 .. 7 LOOP
          IF (v_crc & 32768) <> 0 THEN
            v_crc := ((v_crc << 1) # 4129) & 65535;
          ELSE
            v_crc := (v_crc << 1) & 65535;
          END IF;
        END LOOP;
      END LOOP;
      v_expected_emvco := v_unsigned || pg_catalog.upper(pg_catalog.lpad(pg_catalog.to_hex(v_crc), 4, '0'));

      IF v_emvco IS DISTINCT FROM v_expected_emvco THEN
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

REVOKE ALL ON FUNCTION
  ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz)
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
      'REVOKE ALL ON FUNCTION ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.freeze_envelope_deposit_snapshot(uuid, uuid, text, uuid, timestamptz)
TO ludy_tenant;
