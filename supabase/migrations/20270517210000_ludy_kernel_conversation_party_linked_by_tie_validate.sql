-- SPDX-License-Identifier: AGPL-3.0-only
-- Validates conversation_party_linked_by_tie_ck (#8221), added NOT VALID in the _tie migration. VALIDATE CONSTRAINT scans the table under a lock that does not block reads or writes
-- (SHARE UPDATE EXCLUSIVE), and it sits in its own file so the scan is its own transaction. Idempotent: validating a validated constraint is a no-op.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_party_linked_by_tie_ck;
