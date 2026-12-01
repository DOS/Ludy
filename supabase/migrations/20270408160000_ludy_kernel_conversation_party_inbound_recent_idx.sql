-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#5264, follow-up of #4994 SG2): the customer_replied page of crm.signals.attention and crm.party.attention (modules/crm/src/attention.ts,
-- loadCustomerReplied) reads an org's threads that name a contact and have an inbound message, newest last message first then by id, a page at a time.
-- The partial predicate is the query's own (party_id IS NOT NULL AND last_inbound_at IS NOT NULL) and the key is its order and keyset cursor
-- (last_message_at DESC NULLS LAST, id DESC), so the page is read off this index and stopped at the page size instead of filtering every thread of the org.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_party_inbound_recent_idx ON ludy_kernel.conversation (org_id, last_message_at DESC NULLS LAST, id DESC) WHERE party_id IS NOT NULL AND last_inbound_at IS NOT NULL;
