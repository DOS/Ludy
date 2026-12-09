-- SPDX-License-Identifier: AGPL-3.0-only
-- Meetings C1 (#7696): when a meeting is deleted (recorder delete, owner compliance delete, text retention purge, or shred replay),
-- release any platform recording pointing at it so the recordings card does not keep a dead "imported" link and the member can import it again.
-- - An imported, failed, importing, staged, or claimed row pointing at the deleted meeting returns to 'suggested' with meeting_id, staging_key,
--   staged_at, and error_code cleared. Its picked_file_id / picked_at are kept so a Google Meet pick survives a retry or re-import.
-- - A dismissed row keeps status 'dismissed' (honouring the member's dismissal, #3587) and clears its stale meeting_id.
-- - The function lives in ludy_meetings, returns trigger, pins search_path = pg_catalog, pg_temp, and revokes EXECUTE from PUBLIC and every
--   runtime role. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module ludy_kernel.meeting_platform_recording is owned by Meetings C1 (#3173); partial index supports the Meetings delete trigger (#7696)
CREATE INDEX IF NOT EXISTS meeting_platform_recording_meeting_idx
  ON ludy_kernel.meeting_platform_recording (org_id, meeting_id)
  WHERE meeting_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_delete_release_platform_recording() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE ludy_kernel.meeting_platform_recording r
  SET status = CASE WHEN r.status = 'dismissed' THEN 'dismissed' ELSE 'suggested' END,
      meeting_id = NULL,
      staging_key = NULL,
      staged_at = NULL,
      error_code = NULL,
      updated_at = pg_catalog.now()
  WHERE r.org_id = OLD.org_id
    AND r.meeting_id = OLD.id;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_delete_release_platform_recording() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_delete_release_platform_recording() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS meeting_delete_release_platform_recording ON ludy_meetings.meeting;
CREATE TRIGGER meeting_delete_release_platform_recording
  AFTER DELETE ON ludy_meetings.meeting
  FOR EACH ROW
  EXECUTE FUNCTION ludy_meetings.meeting_delete_release_platform_recording();

-- Backfill any pre-existing orphaned rows whose meeting was deleted before this trigger existed.
-- migration-lint: cross-module backfill of #7696 for Meetings C1 recording rows in ludy_kernel.meeting_platform_recording whose meeting was deleted before this trigger existed
UPDATE ludy_kernel.meeting_platform_recording r
SET status = CASE WHEN r.status = 'dismissed' THEN 'dismissed' ELSE 'suggested' END,
    meeting_id = NULL,
    staging_key = NULL,
    staged_at = NULL,
    error_code = NULL,
    updated_at = pg_catalog.now()
WHERE r.meeting_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM ludy_meetings.meeting m
    WHERE m.org_id = r.org_id AND m.id = r.meeting_id
  );
