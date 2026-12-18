-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Non-blocking partial indexes on ludy_kernel.mail_message (direct Message-ID and SES provider_message_id campaign reply lookups)
-- and ludy_kernel.proposal (latest email.reply.suppress_approved proposal lookup per conversation for Hộp thư, campaign analytics, and Dy auto-drafts) (#9834).
CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_message_campaign_msgid_idx
  ON ludy_kernel.mail_message (org_id, pg_catalog.lower(message_id_header))
  WHERE source = 'email.campaign' AND message_id_header IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_message_campaign_provider_msgid_idx
  ON ludy_kernel.mail_message (org_id, provider_message_id)
  WHERE source = 'email.campaign' AND provider_message_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS proposal_email_reply_suppress_conv_idx
  ON ludy_kernel.proposal (org_id, (payload ->> 'conversationId'), created_at DESC, id DESC)
  WHERE command = 'email.reply.suppress_approved';
