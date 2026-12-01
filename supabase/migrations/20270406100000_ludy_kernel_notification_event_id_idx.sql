-- SPDX-License-Identifier: AGPL-3.0-only
-- Partial index for kernel.push.pending (#4589): filters ludy_kernel.notification on (org_id, event_id) for event-driven browser push.
-- ludy_kernel.notification is not a hot table in tools/ci/migration-lint.mjs, so idempotent CREATE INDEX IF NOT EXISTS with a bounded lock_timeout applies inside the migration transaction.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS notification_event_idx
  ON ludy_kernel.notification (org_id, event_id)
  WHERE event_id IS NOT NULL;
