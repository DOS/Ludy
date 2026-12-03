-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_event_meetings_hr_status_idx ON ludy_kernel.audit_event (org_id, target_id, occurred_at DESC) WHERE target_type = 'meetings.meeting' AND command IN ('meetings.transcript.redact', 'meetings.result.publish') AND outcome = 'ok';
