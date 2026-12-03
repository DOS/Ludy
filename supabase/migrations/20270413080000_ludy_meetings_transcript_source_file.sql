-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (#6177): the lines of a transcript file the recorder imported (.vtt, .srt or .txt) are a fifth maker of a transcript line, `file`. Idempotent; applied files stay untouched.
--   ludy_meetings.transcript_segment.source
--       gains 'file' beside 'ludy', 'google_meet', 'microsoft_teams' and 'zoom'. The CHECK is replaced NOT VALID and validated in the next file, as the Zoom one (20270324000000) did, so the
--       migration holds no long lock on a big table (every existing row is one of the four older values, so it passes).
--   The taint trigger (transcript_segment_taint, 20270117180000) is NOT touched: it already refuses an insert whose source is not 'ludy' unless the row is tainted, and refuses any
--   change of source, so a line of an imported file is born unread and keeps its label without a new rule.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.transcript_segment DROP CONSTRAINT IF EXISTS transcript_segment_source_check;
ALTER TABLE ludy_meetings.transcript_segment ADD CONSTRAINT transcript_segment_source_check CHECK (source IN ('ludy', 'google_meet', 'microsoft_teams', 'zoom', 'file')) NOT VALID;
