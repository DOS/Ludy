-- SPDX-License-Identifier: AGPL-3.0-only
-- Bio page inquiries are unverified senders (#8160): the visitor typed the phone number and the name, so no thread from the bio_inquiry channel
-- may count as the customer's own message. The ingest now marks each new thread and gives it no party. This migration does the same for the
-- threads made before the fix:
--   1. every bio_inquiry thread gets sender_unverified = true (the citation checks of crm.quote.accept_approved and its card refuse it);
--   2. a thread's party link is dropped unless a person set it on that very thread (a kernel.conversation.link_contact audit row names it), because
--      every other link was inherited from an earlier thread of the same typed phone number, which anyone could have forged.
-- Idempotent: a second run finds nothing left to change.
SET LOCAL lock_timeout = '2s';

UPDATE ludy_kernel.conversation c
SET sender_unverified = true
FROM ludy_kernel.channel_connection ch
WHERE ch.org_id = c.org_id AND ch.id = c.channel_connection_id
  AND ch.provider = 'bio_inquiry'
  AND c.sender_unverified = false;

UPDATE ludy_kernel.conversation c
SET party_id = NULL
FROM ludy_kernel.channel_connection ch
WHERE ch.org_id = c.org_id AND ch.id = c.channel_connection_id
  AND ch.provider = 'bio_inquiry'
  AND c.party_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.audit_event a
    WHERE a.org_id = c.org_id
      -- The bio form shipped with #6917 (2026-12-06): the occurred_at index bounds the scan of the hot audit table.
      AND a.occurred_at >= '2026-12-06'
      AND a.command = 'kernel.conversation.link_contact'
      AND a.outcome = 'ok'
      AND a.target_id = c.id
  );
