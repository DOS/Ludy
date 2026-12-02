-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Notes (issue #6036): which kind of copy of a meeting a note is. A note saved from a meeting's summary (notes.note.from_meeting_summary) is text copied from the meeting, yet it had no source_meeting_id
-- (20270410220000, whose header says a note "saved from a summary has none": that is no longer so for a note saved after this migration), so no erasure path of the meeting reached it. It now carries the meeting it came from, as the procedure note does, and this column says which of the two it is:
--   source_kind   'procedure' (a written procedure Vy drafted from the transcript, #5888; every row that has a source today) or 'summary' (the shared summary and decisions, #6036).
-- A 'summary' note always names its meeting (a CHECK). Set only on insert; no UPDATE is granted on it, as on source_meeting_id. The meeting's erasure paths (20270411140100_ludy_meetings_summary_note_erasure.sql) read it. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.note ADD COLUMN IF NOT EXISTS source_kind text NOT NULL DEFAULT 'procedure' CONSTRAINT note_source_kind_check CHECK (source_kind IN ('procedure', 'summary')) CONSTRAINT note_source_kind_needs_meeting CHECK (source_kind <> 'summary' OR source_meeting_id IS NOT NULL);
