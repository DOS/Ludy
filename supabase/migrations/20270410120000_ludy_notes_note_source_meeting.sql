-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Notes (issue #5888): the meeting whose transcript a note was made from. Set only on insert, by the Notes command notes.note.from_meeting_procedure (a written procedure that Vy drafted from a meeting and
-- the recorder saved as a private, tainted note); no UPDATE is granted on the column, so a member can neither clear nor move it. A note linked to a meeting by hand, or saved from a summary, has none.
-- The trigger of ludy_meetings.meeting deletes the notes with a meeting as source when the meeting goes (20270410120100_ludy_meetings_procedure_note_erasure.sql). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.note ADD COLUMN IF NOT EXISTS source_meeting_id uuid;
CREATE INDEX IF NOT EXISTS note_source_meeting_idx ON ludy_notes.note (org_id, source_meeting_id) WHERE source_meeting_id IS NOT NULL;
