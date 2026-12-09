-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 4B Slice 30 (#7840, Refs #3318, #3319, #7829):
-- Multi-installment payment schedule per contract envelope with per-milestone VietQR codes,
-- RLS tenant isolation (agent reads none), and read-only public_record_view projection.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.envelope_installment
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_installment (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 24),
  label text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(label)) BETWEEN 1 AND 200
    AND label = pg_catalog.btrim(label)
    AND label !~ '[[:cntrl:]]'
  ),
  amount numeric(18, 4) NOT NULL CHECK (amount > 0 AND amount <= 9999999999999999.9999),
  currency text NOT NULL DEFAULT 'VND' CHECK (currency = 'VND'),
  percent numeric(5, 2) CHECK (percent IS NULL OR (percent > 0 AND percent <= 100)),
  due_date date,
  due_trigger text CHECK (
    due_trigger IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(due_trigger)) BETWEEN 1 AND 200
      AND due_trigger = pg_catalog.btrim(due_trigger)
      AND due_trigger !~ '[[:cntrl:]]'
    )
  ),
  memo_token text NOT NULL CHECK (memo_token ~ '^(CK|TT)-[A-Z0-9]{4,16}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'waived')),
  paid_at timestamptz,
  paid_by uuid REFERENCES ludy_kernel.user_account (id),
  paid_note text CHECK (
    paid_note IS NULL
    OR (
      pg_catalog.char_length(paid_note) <= 300
      AND paid_note !~ '[[:cntrl:]]'
    )
  ),
  created_by uuid REFERENCES ludy_kernel.user_account (id),
  updated_by uuid REFERENCES ludy_kernel.user_account (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_installment_envelope_fk FOREIGN KEY (org_id, envelope_id)
    REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_installment_envelope_seq_uq UNIQUE (org_id, envelope_id, seq),
  CONSTRAINT envelope_installment_memo_uq UNIQUE (org_id, memo_token),
  CONSTRAINT envelope_installment_vnd_integer_ck CHECK (
    currency <> 'VND' OR amount = pg_catalog.trunc(amount)
  )
);

CREATE INDEX IF NOT EXISTS envelope_installment_org_status_due_idx
  ON ludy_sign.envelope_installment (org_id, status, due_date ASC NULLS LAST, envelope_id);

CREATE INDEX IF NOT EXISTS envelope_installment_created_by_idx
  ON ludy_sign.envelope_installment (created_by)
  WHERE created_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS envelope_installment_paid_by_idx
  ON ludy_sign.envelope_installment (paid_by)
  WHERE paid_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS envelope_installment_updated_by_idx
  ON ludy_sign.envelope_installment (updated_by)
  WHERE updated_by IS NOT NULL;

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#7840).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_installment');

-- migration-lint: cross-module install agent write guard from ludy_kernel (#7840).
SELECT ludy_kernel.agent_write_guard_install('ludy_sign.envelope_installment');

DROP POLICY IF EXISTS envelope_installment_select ON ludy_sign.envelope_installment;
CREATE POLICY envelope_installment_select ON ludy_sign.envelope_installment
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_installment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS envelope_installment_insert ON ludy_sign.envelope_installment;
CREATE POLICY envelope_installment_insert ON ludy_sign.envelope_installment
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_installment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_installment_update ON ludy_sign.envelope_installment;
CREATE POLICY envelope_installment_update ON ludy_sign.envelope_installment
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_installment.org_id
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
        WHERE m.org_id = envelope_installment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_installment_delete ON ludy_sign.envelope_installment;
CREATE POLICY envelope_installment_delete ON ludy_sign.envelope_installment
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_installment.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Update ludy_sign.public_record_view (project read-only installments array)
-- Restates 20270514030000_ludy_sign_pdf_form_direct_link.sql verbatim plus
-- non-confidential installment schedule projection (zero new ludy_app definers).
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to preserve public ceremony view (#7840).
CREATE OR REPLACE FUNCTION ludy_sign.public_record_view(
  p_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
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
  v_in_person boolean := false;
  v_comments_enabled boolean := false;
  v_signer_identity_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_fields jsonb := '[]'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_deposit jsonb;
  v_deposit_preview jsonb := NULL;
  v_dep_values jsonb := '{}'::jsonb;
  v_installments jsonb := '[]'::jsonb;
  v_installment_bank jsonb := NULL;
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
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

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
     OR (
       v_signer.user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_lookup.org_id
           AND m.user_id = v_signer.user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_in_person := v_tok.in_person_host_user_id IS NOT NULL;
  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'seq', i.seq,
          'label', i.label,
          'amount', pg_catalog.trunc(i.amount)::text,
          'currency', i.currency,
          'percent', CASE WHEN i.percent IS NOT NULL THEN pg_catalog.trim_scale(i.percent)::text ELSE NULL END,
          'dueDate', CASE WHEN i.due_date IS NOT NULL THEN pg_catalog.to_char(i.due_date, 'YYYY-MM-DD') ELSE NULL END,
          'dueTrigger', i.due_trigger,
          'paymentCode', i.memo_token,
          'status', i.status,
          'paidAt', CASE WHEN i.paid_at IS NOT NULL
            THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY i.seq ASC, i.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_installments
    FROM ludy_sign.envelope_installment i
    WHERE i.org_id = v_lookup.org_id
      AND i.envelope_id = v_env.id;

    IF pg_catalog.jsonb_array_length(v_installments) > 0 THEN
      SELECT pg_catalog.jsonb_build_object(
        'bankCode', dp.bank_code,
        'bankName', dp.bank_name,
        'accountNumber', dp.account_number,
        'accountHolder', dp.account_holder
      )
      INTO v_installment_bank
      FROM ludy_sign.deposit_profile dp
      WHERE dp.org_id = v_lookup.org_id
        AND dp.is_default = true
      LIMIT 1;
    END IF;
  END IF;

  -- Direct-link .docx merge handshake before document inspection passes.
  IF v_env.direct_link_id IS NOT NULL
     AND v_env.status = 'draft'
     AND v_signer.status = 'waiting'
     AND v_signer.user_id IS NULL
     AND v_tok.used_at IS NULL
     AND NOT v_in_person
     AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now) THEN
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;
    IF v_env.inspect_status = 'pending' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'preparing',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
    IF v_env.inspect_status = 'failed' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'prepare_failed',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
  END IF;

  IF v_tok.used_at IS NOT NULL
     AND v_signer.status = 'signed'
     AND NOT v_in_person
     AND v_env.status IN ('sent', 'in_progress', 'completed')
     AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
    IF v_deposit IS NULL AND pg_catalog.jsonb_array_length(v_installments) = 0 THEN
      RETURN NULL;
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'deposit', v_deposit,
      'installments', v_installments,
      'installmentBank', v_installment_bank
    );
  END IF;

  IF v_tok.used_at IS NOT NULL
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR v_env.inspect_status IS DISTINCT FROM 'passed'
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_sign.signing_token
  SET last_viewed_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id;

  IF v_signer.status = 'pending' THEN
    v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
    v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
    v_actor_label := pg_catalog.left(v_actor_label, 254);

    UPDATE ludy_sign.signer
    SET status = 'viewed',
        viewed_at = COALESCE(v_signer.viewed_at, v_now),
        signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
        signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    IF v_tok.in_person_host_user_id IS NOT NULL THEN
      PERFORM ludy_sign.public_append_event_with_host(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object(
          'routingOrder', v_signer.routing_order,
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
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object('routingOrder', v_signer.routing_order),
        v_ip_hash,
        v_ua,
        v_now
      );
    END IF;
  END IF;

  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'otp_required',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'maskedEmail', ludy_sign.mask_email(v_signer.email),
      'inPerson', v_in_person
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'docIndex', d.doc_index,
        'title', d.title,
        'pageCount', COALESCE(d.page_count, 1),
        'pageDimensions', COALESCE(d.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', d.source_sha256
      )
      ORDER BY d.doc_index ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_documents
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  IF pg_catalog.jsonb_array_length(v_documents) = 0 THEN
    v_documents := pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'id', NULL,
        'docIndex', 1,
        'title', v_env.title,
        'pageCount', COALESCE(v_env.page_count, 1),
        'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', v_env.source_sha256
      )
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'documentId', f.document_id,
        'fieldKey', f.field_key,
        'fieldType', f.field_type,
        'pageNumber', f.page_number,
        'xNorm', f.x_norm::text,
        'yNorm', f.y_norm::text,
        'wNorm', f.w_norm::text,
        'hNorm', f.h_norm::text,
        'label', f.label,
        'required', f.required,
        'fontSizePt', f.font_size_pt,
        'valueText', f.value_text,
        'valueChecked', f.value_checked,
        'options', f.options_json,
        'condition', f.condition_json,
        'formula', f.formula_json,
        'attachment', CASE WHEN f.attachment_file_id IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'fileId', f.attachment_file_id,
          'filename', f.attachment_filename,
          'contentType', f.attachment_content_type,
          'sizeBytes', f.attachment_size_bytes,
          'sha256', f.attachment_sha256,
          'uploadedAt', CASE WHEN f.filled_at IS NOT NULL
            THEN pg_catalog.to_char(f.filled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ELSE NULL END
      )
      ORDER BY COALESCE(d.doc_index, 1) ASC, f.page_number, f.y_norm, f.x_norm, f.id
    ),
    '[]'::jsonb
  )
  INTO v_fields
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values
  INTO v_dep_values
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  IF NOT v_in_person AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT pg_catalog.jsonb_build_object(
      'amountMode', 'formula',
      'formulaFieldKey', ed.formula_field_key,
      'depositPercent', ed.deposit_percent
    )
    INTO v_deposit_preview
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL
    LIMIT 1;
  END IF;

  v_comments_enabled :=
    (NOT v_in_person)
    AND (v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes'))
    AND v_signer.require_email_otp
    AND v_otp_verified;

  IF v_comments_enabled THEN
    v_signer_identity_hash := pg_catalog.encode(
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
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', sub.id,
          'parentCommentId', sub.parent_comment_id,
          'documentId', sub.document_id,
          'docIndex', sub.doc_index,
          'pageNumber', sub.page_number,
          'quoteExcerpt', sub.quote_excerpt,
          'authorType', sub.author_type,
          'authorLabel', sub.author_label,
          'body', sub.body,
          'status', sub.status,
          'tainted', sub.tainted,
          'createdAt', pg_catalog.to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'resolvedAt', CASE WHEN sub.resolved_at IS NOT NULL
            THEN pg_catalog.to_char(sub.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY sub.created_at ASC, sub.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_comments
    FROM (
      SELECT c.*
      FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_lookup.org_id
        AND c.envelope_id = v_env.id
        AND c.signer_id = v_signer.id
        AND c.signer_identity_hash = v_signer_identity_hash
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200
    ) sub;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'state', 'ready',
    'orgName', v_tenant.name,
    'title', v_env.title,
    'message', v_env.message,
    'signerName', v_signer.name,
    'roleLabel', v_signer.role_label,
    'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'expiresAt', pg_catalog.to_char(v_tok.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pageCount', COALESCE(v_env.page_count, 1),
    'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
    'documents', v_documents,
    'requireEmailOtp', v_signer.require_email_otp,
    'otpVerified', v_otp_verified,
    'allowDelegation', (v_env.allow_delegation AND v_tok.in_person_host_user_id IS NULL AND v_signer.user_id IS NULL AND v_signer.signer_role IN ('signer', 'approver') AND v_signer.delegation_count < 2),
    'delegationCount', v_signer.delegation_count,
    'delegatedFromName', v_signer.delegated_from_name,
    'inPerson', v_in_person,
    'fields', v_fields,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'depositPreview', v_deposit_preview,
    'commentsEnabled', v_comments_enabled,
    'comments', v_comments,
    'installments', v_installments,
    'installmentBank', v_installment_bank,
    'sharedSummary', CASE
      WHEN v_env.share_summary_with_signers AND v_env.shared_summary_json IS NOT NULL THEN v_env.shared_summary_json
      ELSE NULL
    END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_record_view(text, text, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.public_record_view(text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_sign.public_record_view(text, text, text) TO ludy_app;
