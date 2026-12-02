-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6110): the owner's erasure of a value voids the UNSIGNED eSign minutes envelopes of the meetings it rewrote, and keeps the signed ones. Idempotent; applied files stay untouched.
--
-- kernel.personal_data.erase rewrites the lines, summaries, action items and titles that hold a value, but an eSign envelope made from those minutes (source_kind = 'meeting_minutes') holds a frozen copy of
-- the text: the source file and its per-page text (envelope_page_text, #6062), and the title, subject and message of the envelope. An envelope that is not signed yet (draft, sent, in progress) is a
-- document no one has agreed to, so it is voided and erased, exactly as ludy_sign.cleanup_meeting_minutes_envelopes does for a meeting that is deleted; the sender makes a new one from the corrected minutes.
-- It cannot be redacted in place: its file is bound by a SHA-256 that every signer and every signing event refers to, so a changed file would be another document with the old signatures' names on it.
-- A COMPLETED envelope is a signed record that the parties hold and the law may require (the personal data of ludy_sign is keep_record for the same reason): it is never touched here. The erasure counts
-- those it kept and says so. The void itself is ludy_sign.void_meeting_minutes_unsigned (the previous migration), the unsigned half of the cleanup of a deleted meeting.
-- This function is the owner's (as the erasure is), callable by the tenant role and the app login (the context the erasure runs in), and the invariant suite names it. It answers two counts and no text.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.erase_void_minutes_envelopes(p_meetings uuid[])
RETURNS TABLE (voided integer, kept integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_meeting uuid;
BEGIN
  -- The erasure is the owner's (kernel.personal_data.erase is OWNERS only, with a fresh second factor the command checks): so is this.
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  voided := 0;
  kept := 0;
  IF p_meetings IS NULL OR pg_catalog.cardinality(p_meetings) = 0 THEN
    RETURN NEXT;
    RETURN;
  END IF;
  -- Only meetings of this org: the void takes the org from the context, and a meeting id of another org matches no envelope.
  FOR v_meeting IN SELECT DISTINCT x.id FROM pg_catalog.unnest(p_meetings) AS x(id) ORDER BY x.id LOOP
    -- migration-lint: cross-module invokes ludy_sign.void_meeting_minutes_unsigned, the unsigned half of the minutes cleanup (#6110).
    voided := voided + ludy_sign.void_meeting_minutes_unsigned(v_org, v_meeting);
  END LOOP;
  -- migration-lint: cross-module reads ludy_sign.envelope to count the signed minutes envelopes the erasure keeps (#6110).
  SELECT pg_catalog.count(*)::integer INTO kept
    FROM ludy_sign.envelope e
   WHERE e.org_id = v_org AND e.source_kind = 'meeting_minutes' AND e.source_id = ANY (p_meetings) AND e.status = 'completed';
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.erase_void_minutes_envelopes(uuid[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.erase_void_minutes_envelopes(uuid[]) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.erase_void_minutes_envelopes(uuid[]) TO ludy_tenant, ludy_app;
