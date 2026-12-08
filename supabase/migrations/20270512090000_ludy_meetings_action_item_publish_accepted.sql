-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #7522): publishing the minutes moves the action items the recorder ACCEPTED in the draft too. Idempotent; applied files stay untouched.
--
-- An item the recorder accepted in the draft ("Tạo việc", "Tạo N việc rõ ràng") is still the meeting's own action item: stage 'draft', status 'accepted', a team task made from it. The publish command moved
-- suggested draft items only, because the tenant role's action_item update policy covers status 'suggested' only (20261203000000) and that stays: an accepted item is not edited and not deleted by the
-- tenant role. So an accepted item stayed a draft for good, and the shared minutes, the readers, the MCP minutes and the series' open items never saw it, while the task made from it pointed at an item nobody
-- else could read. One definer gives the publish the one thing it needs, and nothing the policy keeps closed:
--   ludy_meetings.action_item_publish_accepted(meeting)   the recorder of the meeting only (a user actor, the meeting's recorder from the sealed context), checked before the lock and AGAIN under the row lock:
--                                                         locks the accepted draft items of the meeting in id order (the lock order of the redaction definers), refuses the whole call while one of them is
--                                                         still the model's text the recorder has not read (MEETINGS_DRAFT_NOT_REVIEWED: the same rule the taint trigger holds for a suggested item), moves
--                                                         them to stage 'published' and returns their ids and nothing else (a definer of this schema never returns meeting text). It writes stage and updated_at
--                                                         of accepted draft items of that meeting, and nothing else: title, status, task_id and the flags stay as they are.
-- Granted to the tenant role and the app login (as action_item_redact_write is); the invariant suite names it (org-app-public-definers, promoted from the pending entry of #7522).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.action_item_publish_accepted(p_meeting_id uuid)
RETURNS TABLE(item_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_ids uuid[] := ARRAY[]::uuid[];
  v_row record;
BEGIN
  IF v_org IS NULL OR p_meeting_id IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The rows, locked in id order: accepted draft items of this meeting only.
  FOR v_row IN
    SELECT i.id, i.tainted
      FROM ludy_meetings.action_item i
     WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.stage = 'draft' AND i.status = 'accepted'
     ORDER BY i.id
       FOR NO KEY UPDATE
  LOOP
    v_ids := v_ids || v_row.id;
    -- Text the model wrote is shared only after the recorder has read it (meetings.draft.review) or rewritten it: the whole call is refused, and nothing of the publish is kept (the same transaction).
    IF v_row.tainted THEN
      RAISE EXCEPTION 'MEETINGS_DRAFT_NOT_REVIEWED' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- The recorder again, now that the rows are locked: whoever records the meeting at this point is who may publish it.
  IF NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.cardinality(v_ids) = 0 THEN
    RETURN;
  END IF;
  UPDATE ludy_meetings.action_item i
     SET stage = 'published', updated_at = pg_catalog.now()
   WHERE i.org_id = v_org AND i.meeting_id = p_meeting_id AND i.id = ANY (v_ids) AND i.stage = 'draft' AND i.status = 'accepted';
  RETURN QUERY SELECT x.id FROM pg_catalog.unnest(v_ids) AS x(id) ORDER BY x.id;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.action_item_publish_accepted(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.action_item_publish_accepted(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.action_item_publish_accepted(uuid) TO ludy_tenant, ludy_app;
