-- SPDX-License-Identifier: AGPL-3.0-only
-- Meetings Hub Slice 1 (Refs #13369, Refs #13354): provider creation metadata and AI Minutes auto-attach flag
-- on ludy_meetings.meeting. Idempotent; applied files stay untouched.
--
-- Non-PII operational metadata only (no join URL, passcode, or participant text is stored here; join URLs stay
-- on ludy_kernel.calendar_event.join_url and ludy_meetings.calendar_agenda.join_url):
-- - meeting_provider: closed code naming the external call provider or manual/sandbox mode.
-- - external_meeting_id: opaque provider meeting or space identifier (max 1024 chars, no control chars).
-- - auto_attach_minutes: whether AI Minutes auto-attach linkage is enabled for this meeting (default false).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.meeting ADD COLUMN IF NOT EXISTS meeting_provider text;
ALTER TABLE ludy_meetings.meeting DROP CONSTRAINT IF EXISTS meeting_provider_check;
ALTER TABLE ludy_meetings.meeting ADD CONSTRAINT meeting_provider_check CHECK (
  meeting_provider IS NULL
  OR meeting_provider IN ('google_meet', 'zoom', 'microsoft_teams', 'sandbox', 'manual')
);

ALTER TABLE ludy_meetings.meeting ADD COLUMN IF NOT EXISTS external_meeting_id text;
ALTER TABLE ludy_meetings.meeting DROP CONSTRAINT IF EXISTS meeting_external_id_check;
ALTER TABLE ludy_meetings.meeting ADD CONSTRAINT meeting_external_id_check CHECK (
  external_meeting_id IS NULL
  OR (pg_catalog.char_length(external_meeting_id) BETWEEN 1 AND 1024 AND external_meeting_id !~ '[[:cntrl:]]')
);

ALTER TABLE ludy_meetings.meeting ADD COLUMN IF NOT EXISTS auto_attach_minutes boolean NOT NULL DEFAULT false;

GRANT UPDATE (meeting_provider, external_meeting_id, auto_attach_minutes) ON ludy_meetings.meeting TO ludy_tenant;
