-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_event_meetings_transcript_extract_job_idx ON ludy_kernel.audit_event (org_id, (detail ->> 'jobId'), id DESC) WHERE command IN ('meetings.transcript_extract.request', 'meetings.transcript_extract.complete') AND outcome = 'ok';
