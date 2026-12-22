-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #11699, Refs #11267, ADR-0070): Accounting Partner Connect Slice 1.
-- Immutable, append-only tenant-isolated partner API access audit log (kept with the books on org_purge).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.partner_access_audit (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.partner_access_audit (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  -- Soft reference to ludy_kernel.partner_grant(org_id, id) verified on insert by partner_access_audit_record
  -- so org_purge can remove live grants while keeping this immutable compliance audit trail with the books.
  grant_id uuid NOT NULL,
  client_id text NOT NULL CHECK (pg_catalog.char_length(client_id) BETWEEN 1 AND 512),
  scope_used text CHECK (
    scope_used IS NULL OR scope_used IN (
      'finance:partner:read',
      'finance:partner:dossier',
      'finance:partner:doc-request',
      'finance:partner:propose'
    )
  ),
  http_method text NOT NULL CHECK (http_method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')),
  endpoint text NOT NULL CHECK (pg_catalog.char_length(endpoint) BETWEEN 1 AND 256),
  http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  request_ref text CHECK (request_ref IS NULL OR pg_catalog.char_length(request_ref) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS partner_access_audit_org_created_idx
  ON ludy_finance.partner_access_audit (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS partner_access_audit_grant_idx
  ON ludy_finance.partner_access_audit (org_id, grant_id, created_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.partner_access_audit', true);
SELECT ludy_kernel.make_append_only('ludy_finance.partner_access_audit');

REVOKE ALL ON TABLE ludy_finance.partner_access_audit FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_finance.partner_access_audit FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_finance.partner_access_audit FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT ON TABLE ludy_finance.partner_access_audit TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.partner_access_audit_record definer
-- ---------------------------------------------------------------------------
-- Appends one immutable audit row after verifying (org_id, grant_id, client_id) ownership in ludy_kernel.partner_grant.
-- Allows recording both allowed requests and post-revocation/post-expiry refusals; stores structured metadata only.
CREATE OR REPLACE FUNCTION ludy_finance.partner_access_audit_record(
  p_org_id uuid,
  p_grant_id uuid,
  p_client_id text,
  p_scope_used text,
  p_http_method text,
  p_endpoint text,
  p_http_status integer,
  p_request_ref text
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_method text := pg_catalog.upper(pg_catalog.btrim(p_http_method));
  v_endpoint text := pg_catalog.btrim(p_endpoint);
  v_ref text := CASE WHEN p_request_ref IS NULL THEN NULL ELSE pg_catalog.btrim(p_request_ref) END;
  v_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_grant_id IS NULL
     OR p_client_id IS NULL OR pg_catalog.char_length(p_client_id) NOT BETWEEN 1 AND 512
     OR (p_scope_used IS NOT NULL AND p_scope_used NOT IN (
          'finance:partner:read',
          'finance:partner:dossier',
          'finance:partner:doc-request',
          'finance:partner:propose'
        ))
     OR v_method IS NULL OR v_method NOT IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS')
     OR v_endpoint IS NULL OR pg_catalog.char_length(v_endpoint) NOT BETWEEN 1 AND 256
     OR p_http_status IS NULL OR p_http_status NOT BETWEEN 100 AND 599
     OR (v_ref IS NOT NULL AND pg_catalog.char_length(v_ref) NOT BETWEEN 1 AND 128) THEN
    RAISE EXCEPTION 'PARTNER_AUDIT_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.partner_grant g
    WHERE g.org_id = p_org_id AND g.id = p_grant_id AND g.client_id = p_client_id
  ) THEN
    RAISE EXCEPTION 'PARTNER_AUDIT_INVALID' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_finance.partner_access_audit (
    org_id, grant_id, client_id, scope_used, http_method, endpoint, http_status, request_ref
  )
  VALUES (
    p_org_id, p_grant_id, p_client_id, p_scope_used, v_method, v_endpoint, p_http_status, v_ref
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_finance.partner_access_audit_record(uuid, uuid, text, text, text, text, integer, text)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_finance.partner_access_audit_record(uuid, uuid, text, text, text, text, integer, text)
TO ludy_app;
