-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfills hide_uncertain and hide_active_attempts on pre-existing pending hide/unhide requests whose
-- external_call already started or ended ambiguously, outside the schema ALTER TABLE lock (#2331 item 6).
UPDATE ludy_kernel.conversation_message m
   SET hide_uncertain = CASE WHEN ec.state = 'ambiguous' THEN true ELSE m.hide_uncertain END,
       hide_uncertain_at = CASE
         WHEN ec.state = 'ambiguous' AND m.hide_uncertain = false
           THEN COALESCE(ec.finished_at, ec.updated_at, ec.started_at, now())
         ELSE m.hide_uncertain_at
       END,
       hide_active_attempts = CASE
         WHEN ec.state = 'started' AND NOT (m.hide_attempt = ANY(m.hide_active_attempts))
           THEN array_append(m.hide_active_attempts, m.hide_attempt)
         ELSE m.hide_active_attempts
       END
  FROM ludy_kernel.external_call ec
 WHERE m.hide_request IS NOT NULL
   AND ec.org_id = m.org_id
   AND ec.key = 'conversation.hide:' || m.id::text || ':' || m.hide_attempt::text
   AND (
     (ec.state = 'ambiguous' AND m.hide_uncertain = false)
     OR (ec.state = 'started' AND NOT (m.hide_attempt = ANY(m.hide_active_attempts)))
   );
