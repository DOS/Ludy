-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 47-4 (#14274): worker-only, strictly non-PII aggregate SECURITY DEFINER snapshot for
-- Ludy Flows scheduled trigger hr.compliance_doc.expiring_soon.
-- ludy_hr.employee_certificate and ludy_hr.employee_document enforce RESTRICTIVE RLS requiring
-- ctx_actor_type() = 'user' (plus sealed-closed MCP/member-Vy policies on employee_document),
-- so SystemActor flow sweeps and dispatch read ONLY per-legal_entity_id aggregate counts and
-- urgency bucket: zero employee names, zero employee UUIDs, zero CCCDs, zero certificate numbers,
-- and zero file names or IDs.
-- Expiry semantics mirror computeCertificateExpiryState (modules/hr/src/certificates.ts) and
-- computeDocumentExpiryState / buildMandatoryChecklistForEmployee (modules/hr/src/employee-documents.ts),
-- excluding erased or inactive employees (erased_at IS NULL AND status = 'active') and erased documents.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_compliance_doc_expiring_snapshot(
  p_as_of_date date,
  p_horizon_days integer DEFAULT 30,
  p_legal_entity_id uuid DEFAULT NULL
)
RETURNS TABLE (
  legal_entity_id uuid,
  expired_cert_count integer,
  expiring_cert_count integer,
  expired_doc_count integer,
  expiring_doc_count integer,
  missing_mandatory_doc_count integer,
  bucket text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_horizon_end date;
BEGIN
  IF p_as_of_date IS NULL
     OR p_horizon_days IS NULL
     OR p_horizon_days < 1
     OR p_horizon_days > 60 THEN
    RETURN;
  END IF;

  SELECT t.status, t.apps_off
    INTO v_status, v_apps_off
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org;

  IF NOT FOUND
     OR v_status IS DISTINCT FROM 'active'
     OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  v_horizon_end := p_as_of_date + p_horizon_days;

  RETURN QUERY
  WITH active_employees AS (
    SELECT
      e.id,
      e.legal_entity_id AS le_id
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = v_org
      AND e.erased_at IS NULL
      AND e.status = 'active'
      AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
  ),
  cert_counts AS (
    SELECT
      c.legal_entity_id AS le_id,
      COUNT(*) FILTER (WHERE c.expires_on < p_as_of_date)::integer AS expired_cert_cnt,
      COUNT(*) FILTER (
        WHERE c.expires_on >= p_as_of_date
          AND c.expires_on <= v_horizon_end
      )::integer AS expiring_cert_cnt
    FROM ludy_hr.employee_certificate c
    INNER JOIN active_employees e
      ON e.id = c.employee_id
     AND e.le_id = c.legal_entity_id
    WHERE c.org_id = v_org
      AND c.status = 'valid'
      AND c.completion_status = 'completed'
      AND c.expires_on IS NOT NULL
      AND c.expires_on <= v_horizon_end
      AND (p_legal_entity_id IS NULL OR c.legal_entity_id = p_legal_entity_id)
    GROUP BY c.legal_entity_id
  ),
  doc_counts AS (
    SELECT
      d.legal_entity_id AS le_id,
      COUNT(*) FILTER (
        WHERE d.status = 'expired'
           OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on < p_as_of_date)
      )::integer AS expired_doc_cnt,
      COUNT(*) FILTER (
        WHERE d.status = 'valid'
          AND d.expires_on IS NOT NULL
          AND d.expires_on >= p_as_of_date
          AND d.expires_on <= v_horizon_end
      )::integer AS expiring_doc_cnt
    FROM ludy_hr.employee_document d
    INNER JOIN active_employees e
      ON e.id = d.employee_id
     AND e.le_id = d.legal_entity_id
    WHERE d.org_id = v_org
      AND d.erased_at IS NULL
      AND d.status IN ('valid', 'expired')
      AND (p_legal_entity_id IS NULL OR d.legal_entity_id = p_legal_entity_id)
    GROUP BY d.legal_entity_id
  ),
  missing_mandatory_counts AS (
    SELECT
      e.le_id,
      COUNT(*)::integer AS missing_mandatory_doc_cnt
    FROM active_employees e
    CROSS JOIN (
      VALUES
        ('cccd_id'::text),
        ('degree_certificate'::text),
        ('health_check'::text),
        ('tax_commitment_08'::text)
    ) AS mk(document_kind)
    WHERE NOT EXISTS (
      SELECT 1
        FROM ludy_hr.employee_document d
       WHERE d.org_id = v_org
         AND d.legal_entity_id = e.le_id
         AND d.employee_id = e.id
         AND d.document_kind = mk.document_kind
         AND d.erased_at IS NULL
         AND d.status <> 'revoked'
    )
    GROUP BY e.le_id
  ),
  all_entities AS (
    SELECT cc.le_id FROM cert_counts cc
    UNION
    SELECT dc.le_id FROM doc_counts dc
    UNION
    SELECT mm.le_id FROM missing_mandatory_counts mm
  ),
  combined AS (
    SELECT
      ae.le_id,
      COALESCE(cc.expired_cert_cnt, 0)::integer AS expired_cert_cnt,
      COALESCE(cc.expiring_cert_cnt, 0)::integer AS expiring_cert_cnt,
      COALESCE(dc.expired_doc_cnt, 0)::integer AS expired_doc_cnt,
      COALESCE(dc.expiring_doc_cnt, 0)::integer AS expiring_doc_cnt,
      COALESCE(mm.missing_mandatory_doc_cnt, 0)::integer AS missing_mandatory_doc_cnt
    FROM all_entities ae
    LEFT JOIN cert_counts cc ON cc.le_id = ae.le_id
    LEFT JOIN doc_counts dc ON dc.le_id = ae.le_id
    LEFT JOIN missing_mandatory_counts mm ON mm.le_id = ae.le_id
  )
  SELECT
    cb.le_id,
    cb.expired_cert_cnt,
    cb.expiring_cert_cnt,
    cb.expired_doc_cnt,
    cb.expiring_doc_cnt,
    cb.missing_mandatory_doc_cnt,
    CASE
      WHEN (cb.expired_cert_cnt + cb.expired_doc_cnt) > 0 THEN 'expired'::text
      WHEN (cb.expiring_cert_cnt + cb.expiring_doc_cnt) > 0 THEN 'expiring_soon'::text
      ELSE 'missing_mandatory'::text
    END
  FROM combined cb
  WHERE (
    cb.expired_cert_cnt
    + cb.expiring_cert_cnt
    + cb.expired_doc_cnt
    + cb.expiring_doc_cnt
    + cb.missing_mandatory_doc_cnt
  ) > 0
  ORDER BY cb.le_id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
        OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_compliance_doc_expiring_snapshot(date, integer, uuid)
  TO ludy_worker;
