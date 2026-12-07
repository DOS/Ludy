-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 14C Slice 1 (#6949): adds nullable deadline_date (Han chot) separate from due_on (Ngay lam)
-- on ludy_notes.todo and grants column-level UPDATE privilege to ludy_tenant.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.todo ADD COLUMN IF NOT EXISTS deadline_date date;

GRANT UPDATE (deadline_date) ON ludy_notes.todo TO ludy_tenant;
