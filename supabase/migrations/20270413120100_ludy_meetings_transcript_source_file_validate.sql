-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (#6177): validates the constraint 20270413120000 replaced NOT VALID. Every existing row is 'ludy', 'google_meet', 'microsoft_teams' or 'zoom', so it passes. Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.transcript_segment VALIDATE CONSTRAINT transcript_segment_source_check;
