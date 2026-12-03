-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #4305, follow-up to #4284): marks original_deleted_at on a marketplace poll file when the purge worker already deleted its object from storage before
-- marketplace_purge_apply returned applied = false (for instance, because a member imported the staged report or another state change happened between key and apply).
-- The file row, booked report summary and ledger/order entries stay intact while readers of the file bytes cleanly return FILE_ORIGINAL_DELETED instead of a missing-object error.
-- Worker-only in the file's own org system context; idempotent.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_mark_original_deleted(p_org_id uuid, p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM ludy_kernel.file f WHERE f.org_id = p_org_id AND f.id = p_file_id FOR UPDATE OF f;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE ludy_kernel.file f
     SET original_deleted_at = pg_catalog.now()
   WHERE f.org_id = p_org_id
     AND f.id = p_file_id
     AND f.original_deleted_at IS NULL
     AND f.source = 'upload'
     AND f.content_type = 'text/csv'
     AND EXISTS (
       SELECT 1 FROM ludy_finance.marketplace_connection_file l
       WHERE l.org_id = f.org_id AND l.file_id = f.id
     )
     AND NOT EXISTS (
       SELECT 1 FROM ludy_kernel.extraction x
       WHERE x.org_id = f.org_id AND x.file_id = f.id
         AND x.status = 'done'
         AND NOT (x.method = 'unsupported' AND COALESCE(x.result ->> 'kind', '') IN ('marketplace_orders', 'marketplace_income'))
     );
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_mark_original_deleted(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_purge_mark_original_deleted(uuid, uuid) TO ludy_worker;
