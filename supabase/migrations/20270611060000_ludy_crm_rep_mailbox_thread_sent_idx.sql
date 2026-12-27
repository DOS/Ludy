-- SPDX-License-Identifier: AGPL-3.0-only
-- CRM Wave J4 (#13216): Index rep_mailbox_message by (org_id, member_id, thread_id, sent_at DESC, id DESC)
-- so per-thread extraction eligibility, latest-message checks, superseding, and outbound-reply auto-dismiss
-- run as fast index range scans instead of scanning full contact or deal history.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS rep_mailbox_message_thread_sent_idx
  ON ludy_crm.rep_mailbox_message (org_id, member_id, thread_id, sent_at DESC, id DESC);
