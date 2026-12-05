-- SPDX-License-Identifier: AGPL-3.0-only
-- Partial index on published meeting_result rows with decisions (#6566): speeds up decisions.list,
-- linkedTargets, and decisionAskLines queries that filter stage = 'published' and non-empty decisions.
-- ludy_meetings.meeting_result is not a hot table, so a plain build is allowed. Idempotent.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS meeting_result_published_decisions_idx
  ON ludy_meetings.meeting_result (org_id, meeting_id)
  WHERE stage = 'published' AND pg_catalog.jsonb_array_length(decisions) > 0;
