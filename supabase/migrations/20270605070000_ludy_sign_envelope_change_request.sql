-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 38B Slice 108 (#11871):
--   1. Counterparty clause change-request thread table ludy_sign.envelope_change_request
--      (PRIMARY KEY (org_id, id), RLS via ludy_kernel.apply_tenant_rls, user/system only,
--      envelope-visibility restrictive policy protecting hr_contract & meeting_minutes,
--      agent reads none).
--   2. Passcode- and OTP-gated SECURITY DEFINER RPC
--      ludy_sign.public_submit_change_request(text, integer, text, text)
--      enforcing ludy_kernel.org_app_on(org_id, 'sign'), active tenant, valid unsigned
--      signing token, bounds, sanitization, and max 20 open requests per signer.
--   3. Updated ludy_kernel.org_purge(integer) including ludy_sign.envelope_change_request
--      ahead of ludy_sign.signer and ludy_sign.envelope.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.envelope_change_request
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_change_request (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  signer_id uuid NOT NULL,
  page_number integer NOT NULL CHECK (page_number BETWEEN 1 AND 500),
  clause_excerpt text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(clause_excerpt) <= 400),
  comment text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(comment)) BETWEEN 1 AND 2000),
  author_label text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(author_label) <= 200),
  signer_identity_hash text,
  author_email_hash text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'addressed', 'dismissed')),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_change_request_envelope_fk FOREIGN KEY (org_id, envelope_id)
    REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_change_request_signer_fk FOREIGN KEY (org_id, signer_id)
    REFERENCES ludy_sign.signer (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS envelope_change_request_org_envelope_idx
  ON ludy_sign.envelope_change_request (org_id, envelope_id, created_at DESC);

CREATE INDEX IF NOT EXISTS envelope_change_request_org_signer_idx
  ON ludy_sign.envelope_change_request (org_id, signer_id);

CREATE OR REPLACE FUNCTION ludy_sign.envelope_change_request_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.envelope_change_request_touch_updated_at()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS envelope_change_request_touch_updated_at ON ludy_sign.envelope_change_request;
CREATE TRIGGER envelope_change_request_touch_updated_at
  BEFORE UPDATE ON ludy_sign.envelope_change_request
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.envelope_change_request_touch_updated_at();

SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_change_request');

-- migration-lint: cross-module install agent write guard from ludy_kernel (#11871).
SELECT ludy_kernel.agent_write_guard_install('ludy_sign.envelope_change_request');

DROP POLICY IF EXISTS envelope_change_request_select ON ludy_sign.envelope_change_request;
CREATE POLICY envelope_change_request_select ON ludy_sign.envelope_change_request
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_change_request.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS envelope_change_request_insert ON ludy_sign.envelope_change_request;
CREATE POLICY envelope_change_request_insert ON ludy_sign.envelope_change_request
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_change_request.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_change_request_update ON ludy_sign.envelope_change_request;
CREATE POLICY envelope_change_request_update ON ludy_sign.envelope_change_request
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_change_request.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_change_request.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_change_request_delete ON ludy_sign.envelope_change_request;
CREATE POLICY envelope_change_request_delete ON ludy_sign.envelope_change_request
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_change_request.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS hr_contract_envelope_access ON ludy_sign.envelope_change_request;
CREATE POLICY hr_contract_envelope_access ON ludy_sign.envelope_change_request
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_change_request.org_id
        AND e.id = envelope_change_request.envelope_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_change_request.org_id
        AND e.id = envelope_change_request.envelope_id
    )
  );

-- ---------------------------------------------------------------------------
-- 2. ludy_sign.public_submit_change_request(text, integer, text, text)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant and ludy_kernel.org_app_on to enforce active tenant and sign app gate (#11871).
CREATE OR REPLACE FUNCTION ludy_sign.public_submit_change_request(
  p_token_hash text,
  p_page_number integer,
  p_clause_excerpt text,
  p_comment text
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
  v_waiting boolean := false;
  v_excerpt text;
  v_comment text;
  v_author_label text;
  v_identity_hash text;
  v_email_hash text;
  v_open_count bigint;
  v_inserted record;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  IF p_page_number IS NULL OR p_page_number < 1 OR p_page_number > 500 THEN
    RETURN NULL;
  END IF;

  v_excerpt := pg_catalog.btrim(
    pg_catalog.regexp_replace(COALESCE(p_clause_excerpt, ''), E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g')
  );
  v_comment := pg_catalog.btrim(
    pg_catalog.regexp_replace(COALESCE(p_comment, ''), E'[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g')
  );
  IF pg_catalog.char_length(v_excerpt) > 400
     OR pg_catalog.char_length(v_comment) < 1
     OR pg_catalog.char_length(v_comment) > 2000 THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_hash;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Canonical lock order: envelope -> signer (FOR UPDATE to serialize open-request cap) -> signing_token.
  SELECT e.id, e.status, e.routing_mode, e.expires_at
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.id, s.signer_role, s.routing_order, s.require_email_otp, s.status, s.passcode_hash, s.passcode_verified_at,
         s.name, s.email, s.delegation_count
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tok.id, tok.expires_at, tok.used_at, tok.revoked_at, tok.in_person_host_user_id
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.used_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR (v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL)
     OR (v_signer.require_email_otp AND ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NULL)
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_env.routing_mode = 'sequential' THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_sign.signer prev
      WHERE prev.org_id = v_lookup.org_id
        AND prev.envelope_id = v_lookup.envelope_id
        AND prev.signer_role <> 'cc'
        AND prev.routing_order < v_signer.routing_order
        AND prev.status NOT IN ('signed', 'approved')
    )
    INTO v_waiting;
    IF v_waiting THEN
      RETURN NULL;
    END IF;
  END IF;

  v_author_label := pg_catalog.left(pg_catalog.btrim(COALESCE(v_signer.name, 'Signer')), 200);
  IF v_author_label = '' THEN
    v_author_label := 'Signer';
  END IF;
  v_identity_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        v_lookup.org_id::text
          || '|' || v_signer.id::text
          || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.name, '')))
          || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.email, '')))
          || '|' || v_signer.delegation_count::text,
        'UTF8'
      )
    ),
    'hex'
  );
  IF v_signer.email IS NOT NULL AND pg_catalog.btrim(v_signer.email) <> '' THEN
    v_email_hash := pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_lookup.org_id::text || '|' || pg_catalog.lower(pg_catalog.btrim(v_signer.email)),
          'UTF8'
        )
      ),
      'hex'
    );
  ELSE
    v_email_hash := NULL;
  END IF;

  SELECT count(*)
  INTO v_open_count
  FROM ludy_sign.envelope_change_request r
  WHERE r.org_id = v_lookup.org_id
    AND r.envelope_id = v_lookup.envelope_id
    AND r.signer_id = v_lookup.signer_id
    AND r.signer_identity_hash IS NOT DISTINCT FROM v_identity_hash
    AND r.status = 'open';

  IF v_open_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object('error', 'limit_reached');
  END IF;

  INSERT INTO ludy_sign.envelope_change_request (
    org_id, envelope_id, signer_id, page_number, clause_excerpt, comment,
    author_label, signer_identity_hash, author_email_hash, status, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_lookup.envelope_id, v_lookup.signer_id, p_page_number, v_excerpt, v_comment,
    v_author_label, v_identity_hash, v_email_hash, 'open', v_now, v_now
  )
  RETURNING id, page_number, status, created_at
  INTO v_inserted;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_inserted.id,
    'pageNumber', v_inserted.page_number,
    'status', v_inserted.status,
    'createdAt', pg_catalog.to_char(v_inserted.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_submit_change_request(text, integer, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_submit_change_request(text, integer, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 2b. Restate ludy_sign.personal_erase_unsealed_signers(text, text) to erase ludy_sign.envelope_change_request (#11871)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.text_mentions to restate personal_erase_unsealed_signers with ludy_sign.envelope_change_request coverage (#11871).
CREATE OR REPLACE FUNCTION ludy_sign.personal_erase_unsealed_signers(
  p_kind text,
  p_value text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_email text;
  v_erase_email_hash text;
  v_digits text;
  v_local_phone text;
  v_intl_phone text;
  v_env_ids uuid[];
  v_signer_ids uuid[];
  v_preserve_signer_ids uuid[];
  v_delete_signer_ids uuid[];
  v_delegator_only_ids uuid[];
  v_target_comment_ids uuid[];
  v_touched_env_ids uuid[];
  v_pres_env_ids uuid[];
  v_delegator_env_ids uuid[];
  v_comment_env_ids uuid[];
  v_approval_note_env_ids uuid[];
  v_bulk_recipient_ids uuid[];
  v_approval_step_ids uuid[];
  v_otps integer := 0;
  v_signers integer := 0;
  v_emails integer := 0;
  v_phones integer := 0;
  v_typed integer := 0;
  v_uas integer := 0;
  v_field_sigs integer := 0;
  v_del_names integer := 0;
  v_del_emails integer := 0;
  v_del_reasons integer := 0;
  v_pres_signers integer := 0;
  v_pres_emails integer := 0;
  v_pres_phones integer := 0;
  v_pres_typed integer := 0;
  v_pres_uas integer := 0;
  v_pres_del_names integer := 0;
  v_pres_del_emails integer := 0;
  v_pres_del_reasons integer := 0;
  v_del_only_names integer := 0;
  v_del_only_emails integer := 0;
  v_del_only_reasons integer := 0;
  v_erased_comments integer := 0;
  v_erased_change_requests integer := 0;
  v_fixed_roles integer := 0;
  v_template_approvers integer := 0;
  v_approval_decision_notes integer := 0;
  v_bulk_names integer := 0;
  v_bulk_emails integer := 0;
  v_bulk_phones integer := 0;
  v_bulk_merge_values integer := 0;
  v_row_cnt integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR ludy_kernel.ctx_user_id() IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_kind = 'email' THEN
    v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_value, '')));
    IF v_email = '' THEN
      RETURN pg_catalog.jsonb_build_object(
        'signers', 0, 'emails', 0, 'phones', 0,
        'typedSignatures', 0, 'userAgents', 0, 'fieldSignatures', 0, 'otps', 0,
        'delegatedNames', 0, 'delegatedEmails', 0, 'delegationReasons', 0,
        'comments', 0, 'changeRequests', 0, 'fixedRoles', 0, 'templateApprovers', 0, 'approvalDecisionNotes', 0,
        'bulkRecipientNames', 0, 'bulkRecipientEmails', 0, 'bulkRecipientPhones', 0, 'bulkRecipientMergeValues', 0
      );
    END IF;
    v_erase_email_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_org::text || '|' || v_email, 'UTF8')),
      'hex'
    );
  ELSIF p_kind = 'digits' THEN
    v_digits := pg_catalog.regexp_replace(COALESCE(p_value, ''), '[^0-9]', '', 'g');
    IF v_digits !~ '^[0-9]{8,20}$' THEN
      RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
    END IF;
    v_local_phone := CASE WHEN v_digits LIKE '84%' THEN '0' || pg_catalog.substr(v_digits, 3) ELSE v_digits END;
    v_intl_phone := CASE WHEN v_local_phone LIKE '0%' THEN '84' || pg_catalog.substr(v_local_phone, 2) ELSE v_local_phone END;
  ELSE
    RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', v_org::text, true);

  IF p_kind = 'email' THEN
    PERFORM 1
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY r.id
    FOR UPDATE OF r;

    UPDATE ludy_sign.template_role r
    SET fixed_user_id = NULL,
        updated_at = pg_catalog.now()
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_fixed_roles = ROW_COUNT;

    PERFORM 1
    FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_org
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = ta.approver_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY ta.id
    FOR UPDATE OF ta;

    DELETE FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_org
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = ta.approver_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_template_approvers = ROW_COUNT;
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> envelope_comment -> envelope_approval_step -> bulk_send_recipient.
  v_env_ids := ARRAY(
    SELECT e.id
    FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.status IN ('draft', 'voided', 'expired', 'declined')
      AND e.sealed_file_id IS NULL
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_sign.signer s
          WHERE s.org_id = e.org_id
            AND s.envelope_id = e.id
            AND (
              (p_kind = 'email' AND (
                (s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
                OR (s.delegated_from_email IS NOT NULL AND pg_catalog.lower(s.delegated_from_email) = v_email)
              ))
              OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
            )
        )
        OR (
          p_kind = 'email'
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = e.org_id
              AND c.envelope_id = e.id
              AND c.author_type = 'signer'
              AND c.author_email_hash = v_erase_email_hash
          )
        )
        OR (
          p_kind = 'email'
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_change_request cr
            WHERE cr.org_id = e.org_id
              AND cr.envelope_id = e.id
              AND cr.author_email_hash = v_erase_email_hash
          )
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_approval_step st
          WHERE st.org_id = e.org_id
            AND st.envelope_id = e.id
            AND st.decision_note IS NOT NULL
            AND (
              ludy_kernel.text_mentions(st.decision_note, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END)
              OR (p_kind = 'email' AND EXISTS (
                SELECT 1
                FROM ludy_kernel.user_account u
                WHERE (u.id = st.approver_user_id OR u.id = st.decided_by)
                  AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
              ))
            )
        )
      )
    ORDER BY e.id
    FOR UPDATE OF e
  );

  IF COALESCE(pg_catalog.array_length(v_env_ids, 1), 0) > 0 THEN
    PERFORM 1
    FROM ludy_sign.signer s
    WHERE s.org_id = v_org
      AND s.envelope_id = ANY (v_env_ids)
    ORDER BY s.id
    FOR UPDATE OF s;

    v_signer_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND (
          (p_kind = 'email' AND s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
          OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        )
      ORDER BY s.id
    );

    v_delegator_only_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND p_kind = 'email'
        AND s.delegated_from_email IS NOT NULL
        AND pg_catalog.lower(s.delegated_from_email) = v_email
        AND NOT (s.id = ANY (COALESCE(v_signer_ids, '{}'::uuid[])))
      ORDER BY s.id
    );

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.signer_id = ANY (v_signer_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = v_org AND f.signer_id = ANY (v_signer_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.signing_otp o WHERE o.org_id = v_org AND o.signer_id = ANY (v_signer_ids) ORDER BY o.id FOR UPDATE;
    END IF;

    PERFORM 1
    FROM ludy_sign.envelope_comment c
    WHERE c.org_id = v_org
      AND c.envelope_id = ANY (v_env_ids)
    ORDER BY c.id
    FOR UPDATE;

    PERFORM 1
    FROM ludy_sign.envelope_change_request cr
    WHERE cr.org_id = v_org
      AND cr.envelope_id = ANY (v_env_ids)
    ORDER BY cr.id
    FOR UPDATE;

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      v_preserve_signer_ids := ARRAY(
        SELECT s.id
        FROM ludy_sign.signer s
        WHERE s.org_id = v_org
          AND s.id = ANY (v_signer_ids)
          AND (
            EXISTS (
              SELECT 1
              FROM ludy_sign.envelope_change_request cr
              WHERE cr.org_id = s.org_id
                AND cr.signer_id = s.id
                AND cr.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
                  pg_catalog.sha256(
                    pg_catalog.convert_to(
                      s.org_id::text
                        || '|' || s.id::text
                        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                        || '|' || s.delegation_count::text,
                      'UTF8'
                    )
                  ),
                  'hex'
                )
            )
            OR EXISTS (
              SELECT 1
              FROM ludy_sign.envelope_comment c
              WHERE c.org_id = s.org_id
                AND c.signer_id = s.id
                AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
                  pg_catalog.sha256(
                    pg_catalog.convert_to(
                      s.org_id::text
                        || '|' || s.id::text
                        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                        || '|' || s.delegation_count::text,
                      'UTF8'
                    )
                  ),
                  'hex'
                )
            )
          )
        ORDER BY s.id
      );

      v_delete_signer_ids := ARRAY(
        SELECT x
        FROM pg_catalog.unnest(v_signer_ids) AS x
        WHERE NOT (x = ANY (COALESCE(v_preserve_signer_ids, '{}'::uuid[])))
        ORDER BY x
      );

      DELETE FROM ludy_sign.signing_otp o
      WHERE o.org_id = v_org
        AND o.signer_id = ANY (v_signer_ids);
      GET DIAGNOSTICS v_otps = ROW_COUNT;

      DELETE FROM ludy_sign.signing_token t
      WHERE t.org_id = v_org
        AND t.signer_id = ANY (v_signer_ids);

      WITH removed_fields AS (
        DELETE FROM ludy_sign.field f
        WHERE f.org_id = v_org
          AND f.signer_id = ANY (v_signer_ids)
        RETURNING (f.signature_png_base64 IS NOT NULL) AS has_sig
      )
      SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE has_sig), 0)::integer
      INTO v_field_sigs
      FROM removed_fields;

      IF COALESCE(pg_catalog.array_length(v_delete_signer_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids)
          AND c.parent_comment_id IS NOT NULL;
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_change_request cr
        WHERE cr.org_id = v_org
          AND cr.signer_id = ANY (v_delete_signer_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_change_requests := v_erased_change_requests + v_row_cnt;

        WITH removed_signers AS (
          DELETE FROM ludy_sign.signer s
          WHERE s.org_id = v_org
            AND s.id = ANY (v_delete_signer_ids)
          RETURNING
            s.envelope_id,
            (s.email IS NOT NULL) AS has_email,
            (s.phone IS NOT NULL) AS has_phone,
            (s.signature_typed_text IS NOT NULL) AS has_typed,
            (s.signer_user_agent IS NOT NULL) AS has_ua,
            (s.delegated_from_name IS NOT NULL) AS has_del_name,
            (s.delegated_from_email IS NOT NULL) AS has_del_email,
            (s.delegation_reason IS NOT NULL) AS has_del_reason
        )
        SELECT
          pg_catalog.count(*)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM removed_signers r ORDER BY r.envelope_id)
        INTO v_signers, v_emails, v_phones, v_typed, v_uas, v_del_names, v_del_emails, v_del_reasons, v_touched_env_ids
        FROM removed_signers;
      END IF;

      IF COALESCE(pg_catalog.array_length(v_preserve_signer_ids, 1), 0) > 0 THEN
        v_target_comment_ids := ARRAY(
          SELECT c.id
          FROM ludy_sign.envelope_comment c
          JOIN ludy_sign.signer s
            ON s.org_id = c.org_id
           AND s.id = c.signer_id
          WHERE c.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
            AND c.parent_comment_id IS NULL
            AND (
              c.signer_identity_hash IS NOT DISTINCT FROM pg_catalog.encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    s.org_id::text
                      || '|' || s.id::text
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                      || '|' || s.delegation_count::text,
                    'UTF8'
                  )
                ),
                'hex'
              )
              OR (p_kind = 'email' AND c.author_type = 'signer' AND c.author_email_hash = v_erase_email_hash)
            )
          ORDER BY c.id
        );

        DELETE FROM ludy_sign.envelope_change_request cr
        USING ludy_sign.signer s
        WHERE cr.org_id = v_org
          AND s.org_id = cr.org_id
          AND s.id = cr.signer_id
          AND s.id = ANY (v_preserve_signer_ids)
          AND (
            cr.signer_identity_hash IS NOT DISTINCT FROM pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                    || '|' || s.delegation_count::text,
                  'UTF8'
                )
              ),
              'hex'
            )
            OR (p_kind = 'email' AND cr.author_email_hash = v_erase_email_hash)
          );
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_change_requests := v_erased_change_requests + v_row_cnt;

        IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;

          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;
        END IF;

        WITH scrubbed_pres AS (
          UPDATE ludy_sign.signer s
          SET name = 'Erased signer',
              email = NULL,
              phone = NULL,
              delivery_mode = 'link',
              require_email_otp = false,
              token_last_reminded_at = NULL,
              pre_expiry_reminded_at = NULL,
              viewed_at = NULL,
              signed_at = NULL,
              declined_at = NULL,
              decline_reason = NULL,
              otp_verified_at = NULL,
              signature_kind = NULL,
              signature_typed_text = NULL,
              signer_user_agent = NULL,
              signer_ip_hash = NULL,
              consent_accepted_at = NULL,
              delegated_from_name = NULL,
              delegated_from_email = NULL,
              delegation_reason = NULL,
              updated_at = pg_catalog.now()
          FROM ludy_sign.signer prev
          WHERE prev.org_id = s.org_id
            AND prev.id = s.id
            AND s.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
          RETURNING
            s.envelope_id,
            (prev.name IS DISTINCT FROM 'Erased signer') AS had_name,
            (prev.email IS NOT NULL) AS had_email,
            (prev.phone IS NOT NULL) AS had_phone,
            (prev.signature_typed_text IS NOT NULL) AS had_typed,
            (prev.signer_user_agent IS NOT NULL) AS had_ua,
            (prev.delegated_from_name IS NOT NULL) AS had_del_name,
            (prev.delegated_from_email IS NOT NULL) AS had_del_email,
            (prev.delegation_reason IS NOT NULL) AS had_del_reason
        )
        SELECT
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed_pres r ORDER BY r.envelope_id)
        INTO v_pres_signers, v_pres_emails, v_pres_phones, v_pres_typed, v_pres_uas, v_pres_del_names, v_pres_del_emails, v_pres_del_reasons, v_pres_env_ids
        FROM scrubbed_pres;
      END IF;
    END IF;

    IF COALESCE(pg_catalog.array_length(v_delegator_only_ids, 1), 0) > 0 THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        JOIN ludy_sign.signer s
          ON s.org_id = c.org_id
         AND s.id = c.signer_id
        WHERE c.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
            pg_catalog.sha256(
              pg_catalog.convert_to(
                s.org_id::text
                  || '|' || s.id::text
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                  || '|' || s.delegation_count::text,
                'UTF8'
              )
            ),
            'hex'
          )
          AND c.signer_identity_hash IN (
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|0',
                  'UTF8'
                )
              ),
              'hex'
            ),
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|1',
                  'UTF8'
                )
              ),
              'hex'
            )
          )
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.parent_comment_id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;

      WITH scrubbed AS (
        UPDATE ludy_sign.signer s
        SET delegated_from_name = NULL,
            delegated_from_email = NULL,
            delegation_reason = NULL,
            updated_at = pg_catalog.now()
        FROM ludy_sign.signer prev
        WHERE prev.org_id = s.org_id
          AND prev.id = s.id
          AND s.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
        RETURNING
          s.envelope_id,
          (prev.delegated_from_name IS NOT NULL) AS had_del_name,
          (prev.delegated_from_email IS NOT NULL) AS had_del_email,
          (prev.delegation_reason IS NOT NULL) AS had_del_reason
      )
      SELECT
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
        ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed r ORDER BY r.envelope_id)
      INTO v_del_only_names, v_del_only_emails, v_del_only_reasons, v_delegator_env_ids
      FROM scrubbed;
    END IF;

    IF p_kind = 'email' THEN
      DELETE FROM ludy_sign.envelope_change_request cr
      WHERE cr.org_id = v_org
        AND cr.envelope_id = ANY (v_env_ids)
        AND cr.author_email_hash = v_erase_email_hash;
      GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
      v_erased_change_requests := v_erased_change_requests + v_row_cnt;

      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.envelope_id = ANY (v_env_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.author_email_hash = v_erase_email_hash
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        WITH erased_replies AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        erased_roots AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        all_erased AS (
          SELECT envelope_id FROM erased_replies
          UNION ALL
          SELECT envelope_id FROM erased_roots
        )
        SELECT
          pg_catalog.count(*)::integer,
          ARRAY(SELECT DISTINCT ae.envelope_id FROM all_erased ae ORDER BY ae.envelope_id)
        INTO v_row_cnt, v_comment_env_ids
        FROM all_erased;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;
    END IF;

    v_approval_step_ids := ARRAY(
      SELECT st.id
      FROM ludy_sign.envelope_approval_step st
      WHERE st.org_id = v_org
        AND st.envelope_id = ANY (v_env_ids)
        AND st.decision_note IS NOT NULL
        AND (
          ludy_kernel.text_mentions(st.decision_note, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END)
          OR (p_kind = 'email' AND EXISTS (
            SELECT 1
            FROM ludy_kernel.user_account u
            WHERE (u.id = st.approver_user_id OR u.id = st.decided_by)
              AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
          ))
        )
      ORDER BY st.id
      FOR UPDATE OF st
    );

    IF COALESCE(pg_catalog.array_length(v_approval_step_ids, 1), 0) > 0 THEN
      WITH scrubbed_notes AS (
        UPDATE ludy_sign.envelope_approval_step st
        SET decision_note = NULL,
            updated_at = pg_catalog.now()
        WHERE st.org_id = v_org
          AND st.id = ANY (v_approval_step_ids)
        RETURNING st.envelope_id
      )
      SELECT
        pg_catalog.count(*)::integer,
        ARRAY(SELECT DISTINCT sn.envelope_id FROM scrubbed_notes sn ORDER BY sn.envelope_id)
      INTO v_approval_decision_notes, v_approval_note_env_ids
      FROM scrubbed_notes;
    END IF;

    v_touched_env_ids := ARRAY(
      SELECT DISTINCT x
      FROM pg_catalog.unnest(
        COALESCE(v_touched_env_ids, '{}'::uuid[])
        || COALESCE(v_pres_env_ids, '{}'::uuid[])
        || COALESCE(v_delegator_env_ids, '{}'::uuid[])
        || COALESCE(v_comment_env_ids, '{}'::uuid[])
        || COALESCE(v_approval_note_env_ids, '{}'::uuid[])
      ) AS x
      ORDER BY x
    );

    IF COALESCE(pg_catalog.array_length(v_touched_env_ids, 1), 0) > 0 THEN
      UPDATE ludy_sign.envelope e
      SET version = e.version + 1,
          updated_at = pg_catalog.now()
      WHERE e.org_id = v_org
        AND e.id = ANY (v_touched_env_ids)
        AND e.status IN ('draft', 'voided', 'expired', 'declined')
        AND e.sealed_file_id IS NULL;
    END IF;
  END IF;

  -- Redact matching bulk_send_recipient staging rows (executed legal signer evidence remains on ludy_sign.signer).
  v_bulk_recipient_ids := ARRAY(
    SELECT r.id
    FROM ludy_sign.bulk_send_recipient r
    WHERE r.org_id = v_org
      AND (
        r.recipient_name IS DISTINCT FROM '[erased]'
        OR r.recipient_email IS NOT NULL
        OR r.recipient_phone IS NOT NULL
        OR r.merge_values_json IS NOT NULL
      )
      AND (
        (p_kind = 'email' AND r.recipient_email IS NOT NULL AND pg_catalog.lower(r.recipient_email) = v_email)
        OR (p_kind = 'digits' AND r.recipient_phone IS NOT NULL AND pg_catalog.regexp_replace(r.recipient_phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        OR (r.merge_values_json IS NOT NULL AND ludy_kernel.text_mentions(r.merge_values_json::text, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END))
      )
    ORDER BY r.id
    FOR UPDATE OF r
  );

  IF COALESCE(pg_catalog.array_length(v_bulk_recipient_ids, 1), 0) > 0 THEN
    WITH scrubbed_bulk AS (
      UPDATE ludy_sign.bulk_send_recipient r
      SET recipient_name = '[erased]',
          recipient_email = NULL,
          recipient_phone = NULL,
          merge_values_json = NULL,
          updated_at = pg_catalog.now()
      FROM ludy_sign.bulk_send_recipient prev
      WHERE prev.org_id = r.org_id
        AND prev.id = r.id
        AND r.org_id = v_org
        AND r.id = ANY (v_bulk_recipient_ids)
      RETURNING
        (prev.recipient_name IS DISTINCT FROM '[erased]') AS had_name,
        (prev.recipient_email IS NOT NULL) AS had_email,
        (prev.recipient_phone IS NOT NULL) AS had_phone,
        (prev.merge_values_json IS NOT NULL) AS had_merge
    )
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_merge), 0)::integer
    INTO v_bulk_names, v_bulk_emails, v_bulk_phones, v_bulk_merge_values
    FROM scrubbed_bulk;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', '', true);

  RETURN pg_catalog.jsonb_build_object(
    'signers', v_signers + v_pres_signers,
    'emails', v_emails + v_pres_emails,
    'phones', v_phones + v_pres_phones,
    'typedSignatures', v_typed + v_pres_typed,
    'userAgents', v_uas + v_pres_uas,
    'fieldSignatures', v_field_sigs,
    'otps', v_otps,
    'delegatedNames', v_del_names + v_pres_del_names + v_del_only_names,
    'delegatedEmails', v_del_emails + v_pres_del_emails + v_del_only_emails,
    'delegationReasons', v_del_reasons + v_pres_del_reasons + v_del_only_reasons,
    'comments', v_erased_comments,
    'changeRequests', v_erased_change_requests,
    'fixedRoles', v_fixed_roles,
    'templateApprovers', v_template_approvers,
    'approvalDecisionNotes', v_approval_decision_notes,
    'bulkRecipientNames', v_bulk_names,
    'bulkRecipientEmails', v_bulk_emails,
    'bulkRecipientPhones', v_bulk_phones,
    'bulkRecipientMergeValues', v_bulk_merge_values
  );
END $$;

-- ---------------------------------------------------------------------------
-- 3. Restate ludy_kernel.org_purge(integer) to include ludy_sign.envelope_change_request
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11871 org_purge restates the full cross-module table list from 20270605060000_ludy_projects_snags_warranty_retention.sql to delete ludy_sign.envelope_change_request ahead of ludy_sign.signer and ludy_sign.envelope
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
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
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
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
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

-- migration-lint: cross-module #11829 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11829 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11829 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11829 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
