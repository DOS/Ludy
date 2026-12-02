-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfills hide_uncertain on pre-existing pending hide/unhide requests whose external_call already ended
-- ambiguously, in its own transaction outside the schema ALTER TABLE lock (#2331 item 6).
UPDATE ludy_kernel.conversation_message m
   SET hide_uncertain = true,
       hide_uncertain_at = COALESCE(ec.finished_at, ec.updated_at, ec.started_at, now())
  FROM ludy_kernel.external_call ec
 WHERE m.hide_request IS NOT NULL
   AND m.hide_uncertain = false
   AND ec.org_id = m.org_id
   AND ec.key = 'conversation.hide:' || m.id::text || ':' || m.hide_attempt::text
   AND ec.state = 'ambiguous';
