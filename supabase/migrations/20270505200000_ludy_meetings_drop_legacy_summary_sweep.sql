-- SPDX-License-Identifier: AGPL-3.0-only
-- Contract step of #5935 / #5822 (#5990): PR #5935 shipped live in v0.3.20 and v0.3.21, so drop the legacy
-- Meetings-scoped stale-run definer and the retired meetings-summary-sweep pg-boss queue kept for rollback safety.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- ludy:contract adr=0049
DROP FUNCTION IF EXISTS ludy_meetings.summary_runs_expired_due(integer);

-- migration-lint: cross-module Contract step of #5935: remove legacy Meetings schedule rows and queue meetings-summary-sweep
DELETE FROM ludy_jobs.schedule WHERE name = 'meetings-summary-sweep';
-- migration-lint: cross-module Contract step of #5935: drop legacy Meetings queue meetings-summary-sweep via pg-boss delete_queue
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ludy_jobs.queue WHERE name = 'meetings-summary-sweep') THEN
    PERFORM ludy_jobs.delete_queue('meetings-summary-sweep');
  END IF;
END $$;
