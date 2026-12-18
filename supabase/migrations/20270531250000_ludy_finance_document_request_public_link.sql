-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 4B Step 2-1 (#9725): Public upload link token lifecycle, counters, file references,
-- and narrow SECURITY DEFINER gate/view/preflight functions on ludy_finance.document_request.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.document_request
  ADD COLUMN IF NOT EXISTS link_token_hash text,
  ADD COLUMN IF NOT EXISTS link_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS link_revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS link_issued_by uuid,
  ADD COLUMN IF NOT EXISTS max_uploads integer NOT NULL DEFAULT 20 CHECK (max_uploads BETWEEN 1 AND 50),
  ADD COLUMN IF NOT EXISTS upload_count integer NOT NULL DEFAULT 0 CHECK (upload_count >= 0),
  ADD COLUMN IF NOT EXISTS general_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE ludy_finance.document_request_item
  ADD COLUMN IF NOT EXISTS received_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS received_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS document_request_link_token_hash_uq
  ON ludy_finance.document_request (link_token_hash)
  WHERE link_token_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_finance.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_hash text;
BEGIN
  IF p_kind = 'document_request_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_finance.document_request r
    JOIN ludy_kernel.tenant t
      ON t.org_id = r.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE r.link_token_hash = v_hash
      AND r.link_revoked_at IS NULL
      AND r.link_expires_at IS NOT NULL
      AND r.link_expires_at > pg_catalog.now()
      AND r.status IN ('draft', 'sent', 'partially_received')
      AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u
          ON u.id = tm.user_id
         AND u.disabled_at IS NULL
        WHERE tm.org_id = r.org_id
          AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
          AND tm.role IN ('owner', 'admin', 'member')
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown finance public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_public_view(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_req record;
  v_items jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    r.org_id,
    r.id,
    t.name AS org_name,
    r.due_date,
    r.note,
    r.status,
    r.upload_count,
    r.max_uploads
  INTO v_req
  FROM ludy_finance.document_request r
  JOIN ludy_kernel.tenant t
    ON t.org_id = r.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE r.link_token_hash = p_token_hash
    AND r.link_revoked_at IS NULL
    AND r.link_expires_at IS NOT NULL
    AND r.link_expires_at > pg_catalog.now()
    AND r.status IN ('draft', 'sent', 'partially_received')
    AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
      WHERE tm.org_id = r.org_id
        AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
        AND tm.role IN ('owner', 'admin', 'member')
    );

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', i.id,
        'bankDate', pg_catalog.to_char(bl.value_date, 'YYYY-MM-DD'),
        'amount', bl.amount::text,
        'description', bl.description,
        'status', i.status,
        'receivedCount', pg_catalog.cardinality(i.received_file_ids)
      )
      ORDER BY bl.value_date ASC, bl.position ASC, i.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM ludy_finance.document_request_item i
  JOIN ludy_finance.bank_line bl
    ON bl.org_id = i.org_id
   AND bl.id = i.bank_line_id
  WHERE i.org_id = v_req.org_id
    AND i.request_id = v_req.id
    AND i.status <> 'waived';

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_req.org_name,
    'dueDate', pg_catalog.to_char(v_req.due_date, 'YYYY-MM-DD'),
    'note', v_req.note,
    'status', v_req.status,
    'uploadCount', v_req.upload_count,
    'maxUploads', v_req.max_uploads,
    'items', v_items
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_public_preflight(p_token_hash text, p_item_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_req record;
  v_item_ok boolean;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    r.org_id,
    r.id,
    r.legal_entity_id,
    r.upload_count,
    r.max_uploads
  INTO v_req
  FROM ludy_finance.document_request r
  JOIN ludy_kernel.tenant t
    ON t.org_id = r.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE r.link_token_hash = p_token_hash
    AND r.link_revoked_at IS NULL
    AND r.link_expires_at IS NOT NULL
    AND r.link_expires_at > pg_catalog.now()
    AND r.status IN ('draft', 'sent', 'partially_received')
    AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
      WHERE tm.org_id = r.org_id
        AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
        AND tm.role IN ('owner', 'admin', 'member')
    );

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_req.upload_count >= v_req.max_uploads THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'limit_reached',
      'orgId', v_req.org_id,
      'uploadCount', v_req.upload_count,
      'maxUploads', v_req.max_uploads
    );
  END IF;

  IF p_item_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.document_request_item i
      WHERE i.org_id = v_req.org_id
        AND i.request_id = v_req.id
        AND i.id = p_item_id
        AND i.status IN ('pending', 'received')
    ) INTO v_item_ok;

    IF NOT v_item_ok THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'invalid_item',
        'orgId', v_req.org_id
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_req.org_id,
    'requestId', v_req.id,
    'legalEntityId', v_req.legal_entity_id,
    'uploadCount', v_req.upload_count,
    'maxUploads', v_req.max_uploads
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_link_issuer_active(p_org uuid, p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org IS NULL OR p_user IS NULL OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member tm
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE tm.org_id = p_org
      AND tm.user_id = p_user
      AND tm.role IN ('owner', 'admin', 'member')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.public_page_org(text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_view(text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) TO ludy_tenant;
