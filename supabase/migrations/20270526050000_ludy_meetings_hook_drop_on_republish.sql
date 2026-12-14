-- SPDX-License-Identifier: AGPL-3.0-only
-- A republish drops the queued webhook delivery of the version it replaces (#8880, found by the outward-surfaces audit).
-- The rule of the member webhook (A6) is that a queued delivery is dropped, and its body wiped, when the text of its meeting changes. The drop triggers watched an UPDATE of the
-- summary or decisions of a published result, an item or the title, but a republish never updates a published result: the publish command deletes the old published result and
-- turns the new draft into the published one. So the delivery of the old text stayed queued (retried for up to eight hours after a failing receiver) and could reach the receiver
-- after the correction. This trigger fires when a draft result becomes the published one, which is the moment the previous version is replaced: it calls the same drop function as the
-- other triggers (queued deliveries of that meeting become 'dropped' and lose their body). The publish command stores the delivery of the new version AFTER that move, in the same
-- transaction, so the new event is not dropped; that event carries every published item of the meeting (a snapshot, like its summary), so the items of a dropped event are not lost.
-- It also fires on the first publish of a meeting, where it drops what an earlier publish of items alone left queued (the new event repeats those items). It does not fire on a publish of
-- items alone (no draft result is turned) nor on a delete of a meeting (the deliveries go with the meeting through their foreign key). Idempotent.
SET LOCAL lock_timeout = '2s';

DROP TRIGGER IF EXISTS meeting_result_hook_drop_on_publish ON ludy_meetings.meeting_result;
CREATE TRIGGER meeting_result_hook_drop_on_publish
  AFTER UPDATE OF stage ON ludy_meetings.meeting_result
  FOR EACH ROW WHEN (OLD.stage = 'draft' AND NEW.stage = 'published')
  EXECUTE FUNCTION ludy_meetings.hook_drop_on_text_change();
