-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy: idempotent
-- Finance document request reminder sweep pre-filter & partial indexes (issue #10569, Audit R10-1).
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS document_request_due_remind_idx
  ON ludy_finance.document_request (org_id, next_remind_at, id)
  WHERE status IN ('draft', 'sent', 'partially_received')
    AND next_remind_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS document_request_open_due_date_idx
  ON ludy_finance.document_request (org_id, legal_entity_id, due_date)
  WHERE status IN ('draft', 'sent', 'partially_received');

-- Worker-only due-org scanner: returns only active orgs with finance enabled that have at least one
-- open document_request with next_remind_at <= now() and an open item (pending/received).
CREATE OR REPLACE FUNCTION ludy_finance.document_request_reminders_due(
  p_after uuid DEFAULT NULL,
  p_limit int DEFAULT 100
)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit int := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'FINANCE_DOCUMENT_REQUEST_REMINDERS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT tn.org_id
    FROM ludy_kernel.tenant tn
   WHERE tn.status = 'active'
     AND tn.org_id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
     AND ludy_kernel.org_app_on(tn.org_id, 'finance')
     AND EXISTS (
       SELECT 1
         FROM ludy_finance.document_request r
        WHERE r.org_id = tn.org_id
          AND r.status IN ('draft', 'sent', 'partially_received')
          AND r.next_remind_at IS NOT NULL
          AND r.next_remind_at <= pg_catalog.now()
          AND EXISTS (
            SELECT 1
              FROM ludy_finance.document_request_item i
             WHERE i.org_id = r.org_id
               AND i.request_id = r.id
               AND i.status IN ('pending', 'received')
          )
     )
   ORDER BY tn.org_id ASC
   LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.document_request_reminders_due(uuid, int) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_reminders_due(uuid, int) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_reminders_due(uuid, int) TO ludy_worker;
