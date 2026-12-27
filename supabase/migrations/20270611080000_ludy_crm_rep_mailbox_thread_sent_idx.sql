-- SPDX-License-Identifier: AGPL-3.0-only
-- CRM Wave J4 (#13216): Index rep_mailbox_message and rep_mailbox_proposal so per-thread extraction
-- eligibility, split-thread reply lookup, superseding, and outbound-reply auto-dismiss run as fast
-- index range scans instead of scanning full contact or member history.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS rep_mailbox_message_thread_sent_idx
  ON ludy_crm.rep_mailbox_message (org_id, member_id, thread_id, sent_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS rep_mailbox_message_reply_to_idx
  ON ludy_crm.rep_mailbox_message (org_id, member_id, reply_to_provider_message_id)
  WHERE reply_to_provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS rep_mailbox_proposal_member_pending_kind_idx
  ON ludy_crm.rep_mailbox_proposal (org_id, member_id, kind)
  WHERE status = 'pending';
