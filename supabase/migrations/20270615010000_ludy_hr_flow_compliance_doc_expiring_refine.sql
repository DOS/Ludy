-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up refinement (#14293 item 1, Refs #14274) for ludy_hr.flow_compliance_doc_expiring_snapshot:
-- Tighten the expired mandatory document replacement predicate to
-- (repl.issued_on IS NULL OR repl.issued_on <= p_as_of_date) AND
-- (repl.expires_on IS NULL OR repl.expires_on >= p_as_of_date) while keeping
-- (repl.expires_on IS NULL OR repl.expires_on > v_horizon_end) for expiring_soon rows,
-- so renewed mandatory docs in their last horizonDays report expiring_soon rather than expired
-- and future-issued replacements cannot hide an already-expired mandatory document.
-- Item 2 (global localization_pack mandatory kinds) is deferred pending owner approval of the
-- two-step invariant transition on hr-wave47-4-compliance-doc-expiring-flow.db.test.ts:695.
-- Preserves all existing grants, REVOKE ... FROM PUBLIC, SECURITY DEFINER, org_id/tenancy guards,
-- and strictly non-PII aggregate output invariants from 20270615000000.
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
  bucket text,
  state_digest text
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
  flagged_certs AS (
    SELECT
      c.legal_entity_id AS le_id,
      c.id AS record_id,
      c.expires_on,
      CASE
        WHEN c.expires_on < p_as_of_date THEN 'expired'::text
        ELSE 'expiring_soon'::text
      END AS state
    FROM ludy_hr.employee_certificate c
    INNER JOIN active_employees e
      ON e.id = c.employee_id
     AND e.le_id = c.legal_entity_id
    WHERE c.org_id = v_org
      AND c.status = 'valid'
      AND c.completion_status = 'completed'
      AND c.issued_on <= p_as_of_date
      AND c.expires_on IS NOT NULL
      AND c.expires_on <= v_horizon_end
      AND (p_legal_entity_id IS NULL OR c.legal_entity_id = p_legal_entity_id)
  ),
  cert_counts AS (
    SELECT
      fc.le_id,
      COUNT(*) FILTER (WHERE fc.state = 'expired')::integer AS expired_cert_cnt,
      COUNT(*) FILTER (WHERE fc.state = 'expiring_soon')::integer AS expiring_cert_cnt
    FROM flagged_certs fc
    GROUP BY fc.le_id
  ),
  flagged_docs AS (
    SELECT
      d.legal_entity_id AS le_id,
      d.id AS record_id,
      d.expires_on,
      CASE
        WHEN d.status = 'expired'
          OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on < p_as_of_date)
          THEN 'expired'::text
        ELSE 'expiring_soon'::text
      END AS state
    FROM ludy_hr.employee_document d
    INNER JOIN active_employees e
      ON e.id = d.employee_id
     AND e.le_id = d.legal_entity_id
    WHERE d.org_id = v_org
      AND d.erased_at IS NULL
      AND d.status IN ('valid', 'expired')
      AND (
        d.status = 'expired'
        OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on <= v_horizon_end)
      )
      AND (p_legal_entity_id IS NULL OR d.legal_entity_id = p_legal_entity_id)
      AND NOT (
        d.document_kind IN ('cccd_id', 'degree_certificate', 'health_check', 'tax_commitment_08')
        AND EXISTS (
          SELECT 1
            FROM ludy_hr.employee_document repl
           WHERE repl.org_id = v_org
             AND repl.legal_entity_id = d.legal_entity_id
             AND repl.employee_id = d.employee_id
             AND repl.document_kind = d.document_kind
             AND repl.id <> d.id
             AND repl.erased_at IS NULL
             AND repl.status = 'valid'
             AND (
               CASE
                 WHEN d.status = 'expired'
                   OR (d.status = 'valid' AND d.expires_on IS NOT NULL AND d.expires_on < p_as_of_date)
                   THEN (repl.issued_on IS NULL OR repl.issued_on <= p_as_of_date)
                    AND (repl.expires_on IS NULL OR repl.expires_on >= p_as_of_date)
                 ELSE repl.expires_on IS NULL OR repl.expires_on > v_horizon_end
               END
             )
        )
      )
  ),
  doc_counts AS (
    SELECT
      fd.le_id,
      COUNT(*) FILTER (WHERE fd.state = 'expired')::integer AS expired_doc_cnt,
      COUNT(*) FILTER (WHERE fd.state = 'expiring_soon')::integer AS expiring_doc_cnt
    FROM flagged_docs fd
    GROUP BY fd.le_id
  ),
  missing_mandatory AS (
    SELECT
      e.le_id,
      e.id AS employee_id,
      mk.document_kind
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
  ),
  missing_mandatory_counts AS (
    SELECT
      mm.le_id,
      COUNT(*)::integer AS missing_mandatory_doc_cnt
    FROM missing_mandatory mm
    GROUP BY mm.le_id
  ),
  digest_tokens AS (
    SELECT
      fc.le_id,
      'c:' || fc.record_id::text || ':' || fc.expires_on::text || ':' || fc.state AS token
    FROM flagged_certs fc
    UNION ALL
    SELECT
      fd.le_id,
      'd:' || fd.record_id::text || ':' || COALESCE(fd.expires_on::text, '') || ':' || fd.state AS token
    FROM flagged_docs fd
    UNION ALL
    SELECT
      mm.le_id,
      'm:' || mm.employee_id::text || ':' || mm.document_kind AS token
    FROM missing_mandatory mm
  ),
  entity_digests AS (
    SELECT
      dt.le_id,
      pg_catalog.left(
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(
              pg_catalog.string_agg(dt.token, '|' ORDER BY dt.token ASC),
              'UTF8'
            )
          ),
          'hex'
        ),
        24
      ) AS state_digest
    FROM digest_tokens dt
    GROUP BY dt.le_id
  ),
  all_entities AS (
    SELECT cc.le_id FROM cert_counts cc
    UNION
    SELECT dc.le_id FROM doc_counts dc
    UNION
    SELECT mmc.le_id FROM missing_mandatory_counts mmc
  ),
  combined AS (
    SELECT
      ae.le_id,
      COALESCE(cc.expired_cert_cnt, 0)::integer AS expired_cert_cnt,
      COALESCE(cc.expiring_cert_cnt, 0)::integer AS expiring_cert_cnt,
      COALESCE(dc.expired_doc_cnt, 0)::integer AS expired_doc_cnt,
      COALESCE(dc.expiring_doc_cnt, 0)::integer AS expiring_doc_cnt,
      COALESCE(mmc.missing_mandatory_doc_cnt, 0)::integer AS missing_mandatory_doc_cnt,
      COALESCE(ed.state_digest, pg_catalog.repeat('0', 24)) AS state_digest
    FROM all_entities ae
    LEFT JOIN cert_counts cc ON cc.le_id = ae.le_id
    LEFT JOIN doc_counts dc ON dc.le_id = ae.le_id
    LEFT JOIN missing_mandatory_counts mmc ON mmc.le_id = ae.le_id
    LEFT JOIN entity_digests ed ON ed.le_id = ae.le_id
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
    END,
    cb.state_digest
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
