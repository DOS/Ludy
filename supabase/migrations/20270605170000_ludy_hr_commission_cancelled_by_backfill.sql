-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 39C S39C-1 follow-up (#10976):
-- Backfill ludy_hr.commission_statement_line.cancelled_by for historical cancelled rows
-- from unambiguous successful hr.commission.statement.cancel audit events in a separate
-- transaction (after ALTER TABLE ACCESS EXCLUSIVE lock is released).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM ludy_hr.commission_statement_line
     WHERE status = 'cancelled'
       AND cancelled_by IS NULL
  ) THEN
    UPDATE ludy_hr.commission_statement_line l
       SET cancelled_by = src.actor_id
      FROM (
        SELECT a.org_id,
               a.target_id,
               pg_catalog.min(a.actor_id::text)::uuid AS actor_id
          FROM ludy_kernel.audit_event a
         WHERE a.command = 'hr.commission.statement.cancel'
           AND a.outcome = 'ok'
           AND a.actor_type = 'user'
           AND a.target_type = 'hr.commission_statement_line'
           AND a.actor_id IS NOT NULL
           AND a.target_id IS NOT NULL
           AND EXISTS (
             SELECT 1
               FROM ludy_hr.commission_statement_line c
              WHERE c.org_id = a.org_id
                AND c.id = a.target_id
                AND c.status = 'cancelled'
                AND c.cancelled_by IS NULL
           )
         GROUP BY a.org_id, a.target_id
        HAVING pg_catalog.count(DISTINCT a.actor_id) = 1
      ) src
     WHERE l.org_id = src.org_id
       AND l.id = src.target_id
       AND l.status = 'cancelled'
       AND l.cancelled_by IS NULL;
  END IF;
END $$;
