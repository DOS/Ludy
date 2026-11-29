-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 5B overtime follow-up (#4877): make the month vs work_date parity CHECK safe on malformed months.
-- PostgreSQL does not fix the evaluation order of several CHECK constraints, so a raw insert with a non-numeric
-- month (such as 'abcd-ef') could raise 22P02 (invalid_text_representation) from substr(month, ...)::integer in
-- overtime_request_month_work_date_parity_ck before the month format CHECK raised 23514. The parity check now
-- tests month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' first, through CASE so the casts run only on a well-formed month, and a
-- malformed month fails it with 23514 (check_violation) whichever CHECK is evaluated first.
-- Idempotent: the constraint is dropped and added again, and every existing row already satisfies it.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.overtime_request
  DROP CONSTRAINT IF EXISTS overtime_request_month_work_date_parity_ck;

ALTER TABLE ludy_hr.overtime_request
  ADD CONSTRAINT overtime_request_month_work_date_parity_ck
  CHECK (
    CASE
      WHEN month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN
        pg_catalog.extract('year'::text, work_date)::integer = pg_catalog.substr(month, 1, 4)::integer
        AND pg_catalog.extract('month'::text, work_date)::integer = pg_catalog.substr(month, 6, 2)::integer
      ELSE false
    END
  ) NOT VALID;

ALTER TABLE ludy_hr.overtime_request
  VALIDATE CONSTRAINT overtime_request_month_work_date_parity_ck;
