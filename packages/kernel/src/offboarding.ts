// Org offboarding (issue #38, plan §7.9). The owner starts it with kernel.org.offboard (R3): the org moves to
// 'offboarding', where only owners can enter it, and the worker exports the org's data: every table as NDJSON (one row
// per line), streamed from one database snapshot and stored in bounded chunks, plus a manifest, all under the org's
// export prefix (export/<org_id>/) and encrypted at rest when the deployment has an export key (#212). The export is
// recorded by the system command kernel.org.export.record (its audit row lists the parts), owners read it with
// kernel.org.export.get, and the daily retention job deletes it after EXPORT_RETENTION_DAYS. Deleting the org's
// records is a later staff step; accounting records are kept for the legal retention period
// (docs/runbooks/org-offboarding.md has the deletion map).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { DY_BUNDLE_SENTINEL_ITEMS_JSON, FOLLOWUP_MAIL_SOURCE, MORNING_MAIL_SOURCE, SUMMARY_READY_MAIL_SOURCE, TRACKER_ALERT_MAIL_SOURCE, WEEKLY_MAIL_SOURCE } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, exportKey, GENERATION_PATTERN, type QueryContext } from '@ludy/kernel-runtime';
import { computeMeetingMinutesVersion, parseMeetingActionPairs } from './dy-bundle-snapshot.ts';

const OWNERS: readonly MemberRole[] = ['owner'];
const MAIL_SOURCE_NAME = /^[a-z0-9._]+$/;

/**
 * Mail sources left out of what an owner or admin may read about the mail log (#4533, #4967, #5018, #4873):
 * - meetings.followup: carries the meeting summary, decisions, action items (payload), recorder-typed subject and source_id = meetingId (attendees-only meetings stay out of exports and owner/admin finder reads).
 * - meetings.weekly: carries a member's own weekly counts of the attendees-only meetings, published decisions and open action items they read (#4967).
 * - meetings.summary_ready: carries source_id = meetingId and payload.path (/o/<slug>/meetings/<meetingId>) paired with the recorder's address, even for attendees-only or deleted meetings omitted from meeting_export_rows(); audit rows (meetings.summary.ready, meetings.summary.ready_notice) keep ids only per ADR-0047 point 2.
 * - meetings.morning: carries a member's private daily calendar event count (payload.count from per-member calendar_agenda) paired with their address; meetings.morning.notice also keeps count out of its audit row.
 * - meetings.tracker_alert: carries the words of a member's tracked list that were found in a meeting (payload counts per word) paired with their address, and the meeting may be attendees-only (#4873); the audit row of the alert keeps ids only.
 * A source of this list is out of the owner's org export (the mail log, its delivery events and suppression pointers) and out of the personal-data finder's full rows, where it shows id, to_address, status and created_at only. Constant identifiers matching ^[a-z0-9._]+$ only, because export subqueries interpolate them as SQL string literals.
 */
export const MAIL_SOURCES_LEFT_OUT: readonly string[] = Object.freeze([
  FOLLOWUP_MAIL_SOURCE,
  WEEKLY_MAIL_SOURCE,
  SUMMARY_READY_MAIL_SOURCE,
  MORNING_MAIL_SOURCE,
  TRACKER_ALERT_MAIL_SOURCE,
]);
if (MAIL_SOURCES_LEFT_OUT.length === 0 || MAIL_SOURCES_LEFT_OUT.some((source) => !MAIL_SOURCE_NAME.test(source))) {
  throw new Error('MAIL_SOURCES_LEFT_OUT must be non-empty and match /^[a-z0-9._]+$/');
}
const LEFT_OUT_LIST = MAIL_SOURCES_LEFT_OUT.map((source) => `'${source}'`).join(', ');

// The tables an export contains, with the columns left out. Machinery (idempotency keys, outbox, session records,
// inbound address tokens and drop counts) is not tenant data and stays out; so do secrets: the inbound token (the
// owner sees the address in the app) and invite token hashes. The search columns (#673, #1360) are left out too: the folded
// words of the row's own columns. The snapshot reads as the system actor, so only tables an owner may read in full
// belong here.
export const EXPORT_TABLES = {
  'kernel.tenant': { from: 'ludy_kernel.tenant', omit: ['inbound_token', 'conversation_token'] },
  'kernel.org_external_link': { from: 'ludy_kernel.org_external_link', omit: [] },
  'kernel.tenant_member': { from: 'ludy_kernel.tenant_member', omit: [] },
  // Who held which built-in role (#1279), org-wide or for one legal entity.
  'kernel.role_assignment': { from: 'ludy_kernel.role_assignment', omit: [] },
  // The org's legal entities (#1278): the companies and branches its books are kept for.
  'kernel.legal_entity': { from: 'ludy_kernel.legal_entity', omit: [] },
  'kernel.member_invite': { from: 'ludy_kernel.member_invite', omit: ['token_sha256'] },
  'kernel.party': { from: 'ludy_kernel.party', omit: ['search'] },
  'kernel.contact_point': { from: 'ludy_kernel.contact_point', omit: [] },
  // The file rows of meeting audio and video are left out (ADR-0047 point 7, #2579): no export carries a recording, and the rows name the meeting.
  // Files of attendees-only meeting_minutes eSign envelopes and unattached member sign_document uploads stay out too (#3811).
  // PDPL-erased hr_evidence rows stay out permanently so filenames, hashes, and storage keys never leak in org exports (#13285).
  'kernel.file': {
    from: "(SELECT f.* FROM ludy_kernel.file f WHERE f.source NOT IN ('meeting_audio', 'meeting_video') AND (f.source <> 'hr_evidence' OR f.erased_at IS NULL) AND ludy_sign.is_exportable_sign_file(f.org_id, f.id, f.source))",
    omit: [],
  },
  'kernel.inbound_message': { from: 'ludy_kernel.inbound_message', omit: [] },
  'kernel.extraction': { from: 'ludy_kernel.extraction', omit: [] },
  'kernel.proposal': { from: 'ludy_kernel.proposal', omit: [] },
  // Ludy Flows (#13408, Refs #13365): declarative automation flows and non-confidential execution traces.
  // Runs triggered by confidential eSign/meeting events stay out of org exports (docs/plan/ludy-flows.md §2.6).
  'kernel.automation_flow': { from: 'ludy_kernel.automation_flow', omit: [] },
  'kernel.automation_flow_run': {
    from: "(SELECT r.* FROM ludy_kernel.automation_flow_run r WHERE r.trigger_event_type NOT IN ('sign.envelope.completed', 'sign.envelope.expiring_soon', 'sign.envelope.attention_needed', 'sign.obligation.renewal_due', 'sign.installment.due', 'sign.seal_cert.expiring_soon', 'sign.scheduled_send.missed', 'meetings.minutes.published'))",
    omit: [],
  },
  'kernel.automation_flow_step_run': {
    from: "(SELECT s.* FROM ludy_kernel.automation_flow_step_run s JOIN ludy_kernel.automation_flow_run r ON r.org_id = s.org_id AND r.id = s.run_id WHERE r.trigger_event_type NOT IN ('sign.envelope.completed', 'sign.envelope.expiring_soon', 'sign.envelope.attention_needed', 'sign.obligation.renewal_due', 'sign.installment.due', 'sign.seal_cert.expiring_soon', 'sign.scheduled_send.missed', 'meetings.minutes.published'))",
    omit: [],
  },
  'kernel.activity': { from: 'ludy_kernel.activity', omit: [] },
  'kernel.audit_event': { from: 'ludy_kernel.audit_event', omit: [] },
  // The org chart and its work (ADR-0029). Runs and wake-ups are machinery and stay out; the budgets and kill switches the org's people set are exported further down (#3367).
  'kernel.position': { from: 'ludy_kernel.position', omit: [] },
  'kernel.agent': { from: 'ludy_kernel.agent', omit: [] },
  'kernel.agent_playbook': { from: 'ludy_kernel.agent_playbook', omit: [] },
  'kernel.task': { from: 'ludy_kernel.task', omit: [] },
  'kernel.task_comment': { from: 'ludy_kernel.task_comment', omit: [] },
  // Structured Vy timeline steps for exported tasks, proposals, and non-private routine runs (#13278, #13418); external_mcp_action rows and private_read routine runs stay out.
  'kernel.vy_activity_step': {
    from: "(SELECT s.* FROM ludy_kernel.vy_activity_step s WHERE s.subject_type <> 'external_mcp_action' AND (s.subject_type <> 'routine_run' OR EXISTS (SELECT 1 FROM ludy_kernel.vy_routine_run r WHERE r.org_id = s.org_id AND r.id = s.subject_id AND r.private_read = false)))",
    omit: [],
  },
  // Recurring Vy routine definitions and non-private execution history (#13418); private_read runs and their proposal links stay out of org exports.
  'kernel.vy_routine': { from: 'ludy_kernel.vy_routine', omit: [] },
  'kernel.vy_routine_run': {
    from: '(SELECT r.* FROM ludy_kernel.vy_routine_run r WHERE r.private_read = false)',
    omit: [],
  },
  'kernel.vy_routine_run_proposal': {
    from: '(SELECT p.* FROM ludy_kernel.vy_routine_run_proposal p WHERE EXISTS (SELECT 1 FROM ludy_kernel.vy_routine_run r WHERE r.org_id = p.org_id AND r.id = p.routine_run_id AND r.private_read = false))',
    omit: [],
  },
  // Members' calendars (#1313): working hours and events, bookings included. Personal to-do timeblocks (kind = 'todo', ADR-0037 / ADR-0067) stay out of org exports.
  'kernel.availability_rule': { from: 'ludy_kernel.availability_rule', omit: [] },
  'kernel.calendar_event': { from: "(SELECT e.* FROM ludy_kernel.calendar_event e WHERE e.kind <> 'todo')", omit: ['join_url'] },
  'kernel.calendar_event_attendee': { from: 'ludy_kernel.calendar_event_attendee', omit: [] },
  // Connected channel accounts (ADR-0025). Their sealed tokens (ludy_kernel.credential) are secrets and stay out.
  // The keyed hash of the Meta user who granted a connection (Meta's data deletion callback) is the deployment's, not the org's.
  'kernel.channel_connection': { from: 'ludy_kernel.channel_connection', omit: ['granted_by_hash', 'chat_hook', 'chat_hook_next', 'chat_hook_key_id', 'chat_displace_pending', 'chat_hook_rekey_after', 'chat_business_order', 'hide_uncertain_cursor', 'hide_uncertain_pages', 'oauth_hub_slug', 'oauth_hub_connection_id', 'oauth_hub_grantor_id', 'oauth_hub_revoke_pending', 'oauth_hub_revoke_attempts', 'oauth_hub_revoke_next_at'] },
  // Which members use which channels (#2303), and the conversation core (CV6, #2305): the customers' comments and messages, the
  // identities they wrote under, the org's internal notes on them and its retention. Read marks are per-member state and stay out.
  'kernel.channel_access': { from: 'ludy_kernel.channel_access', omit: [] },
  'kernel.conversation_setting': { from: 'ludy_kernel.conversation_setting', omit: [] },
  'kernel.conversation_routing_rule': { from: 'ludy_kernel.conversation_routing_rule', omit: [] },
  'kernel.conversation_faq_rule': { from: 'ludy_kernel.conversation_faq_rule', omit: [] },
  'kernel.conversation_faq_suggestion': { from: 'ludy_kernel.conversation_faq_suggestion', omit: [] },
  // Comment anti-sniping & keyword comment-to-DM automation (#12845): rules, action ledger, Dy suggestions, and keyed-hash opt-outs (omitting deployment-keyed external_user_id_hash).
  'kernel.conversation_comment_rule': { from: 'ludy_kernel.conversation_comment_rule', omit: [] },
  'kernel.conversation_comment_log': { from: 'ludy_kernel.conversation_comment_log', omit: [] },
  'kernel.conversation_comment_opt_out': { from: 'ludy_kernel.conversation_comment_opt_out', omit: ['external_user_id_hash'] },
  'kernel.conversation_comment_suggestion': { from: 'ludy_kernel.conversation_comment_suggestion', omit: [] },
  // Cached platform avatar thumbnails (avatar_data_url, #11991) are omitted from org offboarding exports.
  'kernel.conversation_identity': { from: 'ludy_kernel.conversation_identity', omit: ['avatar_data_url'] },
  'kernel.conversation': { from: 'ludy_kernel.conversation', omit: [] },
  'kernel.conversation_message': { from: 'ludy_kernel.conversation_message', omit: [] },
  // A customer's image: its metadata only (the bytes stay in the store under conversation/<org_id>/, which an export never copies, and the
  // platform's address or media reference is personal data that is gone once the bytes are stored).
  'kernel.conversation_attachment': { from: 'ludy_kernel.conversation_attachment', omit: ['source_url', 'source_ref'] },
  // Vy's drafts that are still in play (a live draft's text, the lengths of the ones a person used) and the org's saved replies (#2310).
  'kernel.conversation_draft': { from: 'ludy_kernel.conversation_draft', omit: [] },
  'kernel.saved_reply': { from: 'ludy_kernel.saved_reply', omit: [] },
  'kernel.web_chat_widget': { from: 'ludy_kernel.web_chat_widget', omit: [] },
  'kernel.conversation_note': { from: 'ludy_kernel.conversation_note', omit: [] },
  // Zalo OA share-info Decree 13 consent records (#8183): exported with conversation history, deleted on contact erasure and org purge.
  'kernel.contact_share_consent': { from: 'ludy_kernel.contact_share_consent', omit: [] },
  // Zalo OA follower broadcasts (#8182): per-OA cap/cooldown settings, broadcast drafts and sent ledger, and opt-out records (omitting deployment-keyed external_user_id_hash).
  'kernel.zalo_broadcast_config': { from: 'ludy_kernel.zalo_broadcast_config', omit: [] },
  'kernel.zalo_broadcast': { from: 'ludy_kernel.zalo_broadcast', omit: [] },
  'kernel.zalo_broadcast_opt_out': { from: 'ludy_kernel.zalo_broadcast_opt_out', omit: ['external_user_id_hash'] },
  // The mail sources left out below (MAIL_SOURCES_LEFT_OUT: the follow-up, weekly, summary-ready and morning meeting mails and the tracked-word alert, #4873) are treated alike in the three tables.
  // Outbound mail (#538): the mail log, its delivery events (#539) and the org's suppression list. The address hashes
  // are keyed by the deployment. Left-out meeting mails (MAIL_SOURCES_LEFT_OUT, #4533, #4967, #5018, #4873) stay out: follow-up mails hold the meeting's summary/decisions/items and recorder-typed subject, weekly mails hold the member's own counts of attendees-only meetings and decisions they read, summary-ready mails link an address to an attendees-only or deleted meeting, morning mails hold a member's private daily calendar count, and tracked-word alert mails count the words of a member's list found in a meeting. The mail log drops the payload 30 days after a mail reaches a final
  // status (mail_retention_purge), but keeps the address and the subject for 13 months, so the rows stay out for as long as they exist. The delivery events (#4577) follow their mail: an event is
  // exported only when its mail is (a mail_event always has its message, by foreign key; the anti-join touches only the small meeting-mail set), so no event points at a message the snapshot does not hold. A suppression row (#4584) is kept whole except that its source_message_id is nulled when it names a left-out mail (the scrub in the snapshot query below).
  'kernel.mail_message': { from: `(SELECT m.* FROM ludy_kernel.mail_message m WHERE m.source NOT IN (${LEFT_OUT_LIST}))`, omit: [] },
  'kernel.mail_suppression': { from: 'ludy_kernel.mail_suppression', omit: [] },
  'kernel.mail_event': { from: `(SELECT e.* FROM ludy_kernel.mail_event e WHERE NOT EXISTS (SELECT 1 FROM ludy_kernel.mail_message m WHERE m.org_id = e.org_id AND m.id = e.message_id AND m.source IN (${LEFT_OUT_LIST})))`, omit: [] },
  // What the org's people decided and set up in the kernel (#3367): budgets and kill switches, how long a proposal waits, the tax profile and the filings marked done,
  // the voucher number series with every allocation and void, which legal entity a record belongs to, the views members shared, availability, permission overrides and the Inbox.
  // What row security keeps to one member (notifications and their mutes, the daily mail setting, a member's own calendar and meeting platform accounts, private views)
  // is not here: the snapshot reads as the system context, which would hand the owner what the app never shows them.
  'kernel.budget_policy': { from: 'ludy_kernel.budget_policy', omit: [] },
  'kernel.kill_switch': { from: 'ludy_kernel.kill_switch', omit: [] },
  'kernel.proposal_policy': { from: 'ludy_kernel.proposal_policy', omit: [] },
  'kernel.tax_profile': { from: 'ludy_kernel.tax_profile', omit: [] },
  'kernel.tax_obligation_done': { from: 'ludy_kernel.tax_obligation_done', omit: [] },
  'kernel.number_series': { from: 'ludy_kernel.number_series', omit: [] },
  'kernel.number_allocation': { from: 'ludy_kernel.number_allocation', omit: [] },
  'kernel.number_series_policy': { from: 'ludy_kernel.number_series_policy', omit: [] },
  'kernel.number_void': { from: 'ludy_kernel.number_void', omit: [] },
  'kernel.record_le': { from: 'ludy_kernel.record_le', omit: [] },
  // Only the views a member shared: a private view is readable by its member alone (the snapshot's system context would see it, so the filter is here, not in RLS).
  'kernel.saved_view': { from: '(SELECT v.* FROM ludy_kernel.saved_view v WHERE v.shared)', omit: [] },
  'kernel.member_availability': { from: 'ludy_kernel.member_availability', omit: [] },
  'kernel.member_permission_override': { from: 'ludy_kernel.member_permission_override', omit: [] },
  'kernel.inbox_item': { from: 'ludy_kernel.inbox_item', omit: [] },
  'finance.purchase_document': { from: 'ludy_finance.purchase_document', omit: ['search'] },
  'finance.purchase_line': { from: 'ludy_finance.purchase_line', omit: [] },
  // The invoice's own VAT table by rate (#685).
  'finance.purchase_tax_rate': { from: 'ludy_finance.purchase_tax_rate', omit: [] },
  'finance.journal_entry': { from: 'ludy_finance.journal_entry', omit: ['search'] },
  'finance.journal_line': { from: 'ludy_finance.journal_line', omit: [] },
  'finance.vendor_account_rule': { from: 'ludy_finance.vendor_account_rule', omit: [] },
  // Learned bank-line rules (#2402, #5427): which party or chart account a statement line's words point at. The keyed hash is org-bound and of no use outside
  // the deployment, so the export leaves it out.
  'finance.bank_party_rule': { from: 'ludy_finance.bank_party_rule', omit: ['key_hash'] },
  'finance.bank_account_rule': { from: 'ludy_finance.bank_account_rule', omit: ['key_hash'] },
  // Learned account rules with their provenance (#1399).
  'finance.categorization_rule': { from: 'ludy_finance.categorization_rule', omit: [] },
  // Self-learning expense categorization & costObject rules (#13375, Wave 31-2).
  'finance.expense_categorization_rule': { from: 'ludy_finance.expense_categorization_rule', omit: [] },
  // Universal multi-file intake batches, items, and Tier 1.5 learned classification rules (Wave 66a, #7989).
  'finance.intake_batch': { from: 'ludy_finance.intake_batch', omit: [] },
  'finance.intake_classification_rule': { from: 'ludy_finance.intake_classification_rule', omit: [] },
  'finance.intake_item': { from: 'ludy_finance.intake_item', omit: [] },
  // The org's sub-accounts (#319): journal lines name them by code.
  'finance.org_account': { from: 'ludy_finance.org_account', omit: [] },
  // The MISA item and warehouse codes per stock account (#1398), which the goods purchase export writes.
  'finance.misa_goods_code': { from: 'ludy_finance.misa_goods_code', omit: [] },
  // 1-row-per-slot MISA 5-catalog master store per legal entity (#13401).
  'finance.misa_master_catalog': { from: 'ludy_finance.misa_master_catalog', omit: [] },
  // Cash and bank vouchers (#327): their journal entries name them.
  'finance.cash_voucher': { from: 'ludy_finance.cash_voucher', omit: [] },
  // General journal vouchers (#888): their journal entries name them.
  'finance.journal_voucher': { from: 'ludy_finance.journal_voucher', omit: [] },
  'finance.ad_invoice_posting': { from: 'ludy_finance.ad_invoice_posting', omit: [] },
  // The tax portal's purchase lists and their rows (#465), kept like the ledger; the files are in kernel.file.
  'finance.portal_invoice_list': { from: 'ludy_finance.portal_invoice_list', omit: [] },
  'finance.portal_invoice_row': { from: 'ludy_finance.portal_invoice_row', omit: [] },
  // The rest of the books and what they are made from (#3201): bank statement lines and the bank feed's accounts, the recorded bank account numbers, the marketplace
  // orders and income reports with the connections and party links they were read through, the stock book, fixed assets and their depreciation, the sales e-invoice
  // drafts and their series, the VAT checks and returns, the period locks and balances, and each entity's regime and, for a household business, its profile (the
  // representative's name is kept_legal and belongs to the owner's copy). Sync cursors and the e-invoice idempotency key are machinery and stay out.
  'finance.bank_line': { from: 'ludy_finance.bank_line', omit: [] },
  'finance.bank_line_voucher_link': { from: 'ludy_finance.bank_line_voucher_link', omit: [] },
  'finance.balance_confirmation_request': { from: 'ludy_finance.balance_confirmation_request', omit: ['link_token_hash'] },
  'finance.employee_advance': { from: 'ludy_finance.employee_advance', omit: [] },
  'finance.expense_claim': { from: 'ludy_finance.expense_claim', omit: [] },
  'finance.expense_claim_line': { from: 'ludy_finance.expense_claim_line', omit: [] },
  'finance.document_request': { from: 'ludy_finance.document_request', omit: [] },
  'finance.document_request_item': { from: 'ludy_finance.document_request_item', omit: [] },
  'finance.bank_feed_account': { from: 'ludy_finance.bank_feed_account', omit: ['cursor'] },
  'finance.bank_feed_listed_account': { from: 'ludy_finance.bank_feed_listed_account', omit: [] },
  'finance.bank_account_number': { from: 'ludy_finance.bank_account_number', omit: [] },
  'finance.channel_order': { from: 'ludy_finance.channel_order', omit: [] },
  'finance.channel_order_line': { from: 'ludy_finance.channel_order_line', omit: [] },
  'finance.channel_settlement': { from: 'ludy_finance.channel_settlement', omit: [] },
  'finance.channel_settlement_line': { from: 'ludy_finance.channel_settlement_line', omit: [] },
  // The mapping of a marketplace report's columns a person confirmed (#4037): the header texts of the mapped columns and their standard fields, never a cell value or a buyer column.
  'finance.marketplace_column_profile': { from: 'ludy_finance.marketplace_column_profile', omit: [] },
  'finance.marketplace_connection': { from: 'ludy_finance.marketplace_connection', omit: ['poll_cursor'] },
  // The link between a marketplace connection and the staged file its poll ingested (#4250): ids and a time only.
  'finance.marketplace_connection_file': { from: 'ludy_finance.marketplace_connection_file', omit: [] },
  // The code AMIS is told for this connection is a routing id of the deployment, not the org's data; the access code is sealed in ludy_kernel.credential, which is never exported.
  'finance.misa_amis_connection': { from: 'ludy_finance.misa_amis_connection', omit: ['org_company_code'] },
  // What was pushed to AMIS and where it stands: ids, codes, dates and states (MISA's own text for a refusal is the reason column). No voucher body is stored.
  'finance.misa_amis_push': { from: 'ludy_finance.misa_amis_push', omit: [] },
  // The last check of a connection's vouchers against the firm's MISA catalogue (#4112): the batch asked about, its state and times, and per party (its tax code) or item (its code) whether one entry matched, with that entry's code and id. No catalogue name or address is stored.
  'finance.misa_amis_match': { from: 'ludy_finance.misa_amis_match', omit: [] },
  'finance.misa_amis_match_check': { from: 'ludy_finance.misa_amis_match_check', omit: [] },
  // The last column check per unrecognised order report: the preview of parsed lines is personal data kept seven days at most and a cache of the file, so it stays out (#4036).
  'finance.marketplace_column_check': { from: 'ludy_finance.marketplace_column_check', omit: ['preview'] },
  'finance.marketplace_party': { from: 'ludy_finance.marketplace_party', omit: [] },
  // Marketplace stock write-back mappings and push batches (#7360, Build 14e-1): ids, SKU codes, quantities, and fixed status/error codes only.
  'finance.marketplace_stock_listing': { from: 'ludy_finance.marketplace_stock_listing', omit: [] },
  'finance.marketplace_stock_push_batch': { from: 'ludy_finance.marketplace_stock_push_batch', omit: [] },
  'finance.marketplace_stock_push_item': { from: 'ludy_finance.marketplace_stock_push_item', omit: [] },
  'finance.stock_item': { from: 'ludy_finance.stock_item', omit: [] },
  'finance.stock_lot': { from: 'ludy_finance.stock_lot', omit: [] },
  'finance.stock_alias': { from: 'ludy_finance.stock_alias', omit: [] },
  'finance.stock_move': { from: 'ludy_finance.stock_move', omit: [] },
  'finance.stock_costing_policy': { from: 'ludy_finance.stock_costing_policy', omit: [] },
  'finance.stock_count': { from: 'ludy_finance.stock_count', omit: [] },
  'finance.stock_count_line': { from: 'ludy_finance.stock_count_line', omit: [] },
  'finance.stock_period': { from: 'ludy_finance.stock_period', omit: [] },
  'finance.stock_period_item': { from: 'ludy_finance.stock_period_item', omit: [] },
  'finance.stock_period_layer': { from: 'ludy_finance.stock_period_layer', omit: [] },
  'finance.stock_transfer': { from: 'ludy_finance.stock_transfer', omit: [] },
  'finance.stock_transfer_line': { from: 'ludy_finance.stock_transfer_line', omit: [] },
  'finance.stock_warehouse': { from: 'ludy_finance.stock_warehouse', omit: [] },
  'finance.fixed_asset': { from: 'ludy_finance.fixed_asset', omit: [] },
  'finance.fixed_asset_end_proposal': { from: 'ludy_finance.fixed_asset_end_proposal', omit: [] },
  'finance.depreciation_line': { from: 'ludy_finance.depreciation_line', omit: [] },
  'finance.einvoice_connection': { from: 'ludy_finance.einvoice_connection', omit: [] },
  'finance.einvoice_notice': { from: 'ludy_finance.einvoice_notice', omit: [] },
  'finance.supplier_bank_account': { from: 'ludy_finance.supplier_bank_account', omit: ['number_sealed', 'account_holder_sealed', 'number_hash'] },
  'finance.supplier_bank_account_change': { from: 'ludy_finance.supplier_bank_account_change', omit: ['old_number_hash', 'new_number_hash'] },
  'finance.supplier_payment': { from: 'ludy_finance.supplier_payment', omit: ['number_hash'] },
  'finance.einvoice_series': { from: 'ludy_finance.einvoice_series', omit: [] },
  // Org-scoped custom Excel export templates (Wave 66c, #7990): column headers, canonical field keys, and formatting preferences; no secrets or customer data.
  'finance.export_template': { from: 'ludy_finance.export_template', omit: [] },
  'finance.einvoice_draft': { from: 'ludy_finance.einvoice_draft', omit: ['idempotency_key'] },
  'finance.einvoice_draft_line': { from: 'ludy_finance.einvoice_draft_line', omit: [] },
  // Recurring sales invoice schedules and idempotent period run log (#10100, Wave 5C-A1; Refs #10099).
  'finance.recurring_sales_invoice': { from: 'ludy_finance.recurring_sales_invoice', omit: [] },
  'finance.recurring_sales_invoice_run': { from: 'ludy_finance.recurring_sales_invoice_run', omit: [] },
  'finance.input_vat_check': { from: 'ludy_finance.input_vat_check', omit: [] },
  'finance.entry_review_mark': { from: 'ludy_finance.entry_review_mark', omit: [] },
  'finance.fct_assessment': { from: 'ludy_finance.fct_assessment', omit: [] },
  'finance.tax_filing_receipt': { from: 'ludy_finance.tax_filing_receipt', omit: [] },
  'finance.tax_risk_explanation': { from: 'ludy_finance.tax_risk_explanation', omit: [] },
  'finance.owner_tax_confirmation': { from: 'ludy_finance.owner_tax_confirmation', omit: [] },
  'finance.period_carry_forward': { from: 'ludy_finance.period_carry_forward', omit: [] },
  'finance.period_review_query': { from: 'ludy_finance.period_review_query', omit: [] },
  'finance.period_review_signoff': { from: 'ludy_finance.period_review_signoff', omit: [] },
  'finance.vat_return_filed': { from: 'ludy_finance.vat_return_filed', omit: [] },
  'finance.purchase_document_void': { from: 'ludy_finance.purchase_document_void', omit: [] },
  'finance.period_lock': { from: 'ludy_finance.period_lock', omit: [] },
  'finance.period_balance_delta': { from: 'ludy_finance.period_balance_delta', omit: [] },
  'finance.legal_entity_books': { from: 'ludy_finance.legal_entity_books', omit: [] },
  'finance.household_profile': { from: 'ludy_finance.household_profile', omit: [] },
  'finance.micro_enterprise_profile': { from: 'ludy_finance.micro_enterprise_profile', omit: [] },
  'finance.marketplace_vat_rate': { from: 'ludy_finance.marketplace_vat_rate', omit: [] },
  // The items an owner entered into the 90-day cash forecast (#5326): planning input, the label in the owner's own words.
  'finance.cash_forecast_item': { from: 'ludy_finance.cash_forecast_item', omit: [] },
  // Monthly operating expense budgets and recurring fixed-expense voucher templates + generation log (#7929, Wave 65a; Refs #7892).
  'finance.cost_object_target': { from: 'ludy_finance.cost_object_target', omit: [] },
  'finance.expense_budget': { from: 'ludy_finance.expense_budget', omit: [] },
  'finance.recurring_expense_template': { from: 'ludy_finance.recurring_expense_template', omit: [] },
  'finance.recurring_expense_generation': { from: 'ludy_finance.recurring_expense_generation', omit: [] },
  // Recurring customer invoice templates and append-only period generation log (#12904, Wave 25-5).
  'finance.recurring_invoice_template': { from: 'ludy_finance.recurring_invoice_template', omit: [] },
  'finance.recurring_invoice_generation': { from: 'ludy_finance.recurring_invoice_generation', omit: [] },
  // What a person told Ludy about an entity and tax year for the CIT estimate (#6774): the founding date, the revenue of a filed return, an expected revenue and a related-company flag. Planning input, no names.
  'finance.cit_year_input': { from: 'ludy_finance.cit_year_input', omit: [] },
  // Per-line human confirm/override decisions on flagged non-deductible expenses in 02/CNKD-TNCN-QTT (#6782).
  'finance.household_qtt_expense_override': { from: 'ludy_finance.household_qtt_expense_override', omit: [] },
  // The open invoices behind an opening balance line of a customer or supplier (#6898): number, dates and amount, no names.
  'finance.opening_invoice': { from: 'ludy_finance.opening_invoice', omit: [] },
  // How long a customer has to pay, and the weekly reminder item.
  'finance.collection_setting': { from: 'ludy_finance.collection_setting', omit: [] },
  'finance.customer_collection': { from: 'ludy_finance.customer_collection', omit: [] },
  'finance.payment_reminder_log': { from: 'ludy_finance.payment_reminder_log', omit: [] },
  // Tingee payment collection and Virtual Accounts (VA) foundation (#9532): collection intents, VA assignments, and webhook event log (omitting signature hash).
  'finance.payment_collection_intent': { from: 'ludy_finance.payment_collection_intent', omit: [] },
  'finance.virtual_account_assignment': { from: 'ludy_finance.virtual_account_assignment', omit: [] },
  'finance.payment_collection_webhook_event': { from: 'ludy_finance.payment_collection_webhook_event', omit: ['signature_sha512'] },
  // Isolated supplier batch payout / disbursement (Wave 26-1, #12946): caps, batches, items, and verified webhook log (omitting signature hash).
  'finance.disbursement_limit_policy': { from: 'ludy_finance.disbursement_limit_policy', omit: [] },
  'finance.disbursement_batch': { from: 'ludy_finance.disbursement_batch', omit: [] },
  'finance.disbursement_batch_item': { from: 'ludy_finance.disbursement_batch_item', omit: [] },
  'finance.disbursement_webhook_event': { from: 'ludy_finance.disbursement_webhook_event', omit: ['signature_sha512'] },
  // The crm module's event types (#1314).
  'crm.event_type': { from: 'ludy_crm.event_type', omit: [] },
  // Visitors' bookings (#1318); the request token's hash is the visitor's credential and stays out.
  'crm.booking': { from: 'ludy_crm.booking', omit: ['request_token_sha256'] },
  // Group classes and capacity-capped event sessions with waitlist (#12628, Wave H2); omit public registration token hash.
  'crm.group_session': { from: 'ludy_crm.group_session', omit: [] },
  'crm.group_session_registration': { from: 'ludy_crm.group_session_registration', omit: ['request_token_sha256'] },
  'crm.booking_zns_config': { from: 'ludy_crm.booking_zns_config', omit: [] },
  'crm.booking_zns_send': { from: 'ludy_crm.booking_zns_send', omit: [] },
  'crm.order_zns_template': { from: 'ludy_crm.order_zns_template', omit: [] },
  'crm.loyalty_tier': { from: 'ludy_crm.loyalty_tier', omit: [] },
  'crm.party_loyalty': { from: 'ludy_crm.party_loyalty', omit: [] },
  // Deterministic CRM lead scoring rules and per-party snapshots (#13109, Wave J2).
  'crm.lead_score_rule': { from: 'ludy_crm.lead_score_rule', omit: [] },
  'crm.lead_score_snapshot': { from: 'ludy_crm.lead_score_snapshot', omit: [] },
  // Customer Support Help Center settings, collections, consent proofs, and FAQ articles (#13306, #13308).
  'crm.help_center_settings': { from: 'ludy_crm.help_center_settings', omit: [] },
  'crm.help_center_inquiry': { from: 'ludy_crm.help_center_inquiry', omit: [] },
  'crm.help_collection': { from: 'ludy_crm.help_collection', omit: [] },
  'crm.help_article': { from: 'ludy_crm.help_article', omit: ['search'] },
  // Prepaid service packages and append-only session credit ledger (#12506, Wave G2).
  'crm.service_pack_template': { from: 'ludy_crm.service_pack_template', omit: [] },
  'crm.customer_service_pack': { from: 'ludy_crm.customer_service_pack', omit: [] },
  'crm.session_credit_ledger': { from: 'ludy_crm.session_credit_ledger', omit: [] },
  // Digital gift cards, store credit wallets, and append-only ledger (#12629, Wave H3); token_sha256 is a public credential hash and stays out.
  'crm.gift_card': { from: 'ludy_crm.gift_card', omit: ['token_sha256'] },
  'crm.gift_card_ledger': { from: 'ludy_crm.gift_card_ledger', omit: [] },
  // External collaborator (CTV / KOC) affiliate partners and append-only VND commission ledger (#12847, Wave I3).
  'crm.affiliate_partner': { from: 'ludy_crm.affiliate_partner', omit: [] },
  'crm.affiliate_commission_ledger': { from: 'ludy_crm.affiliate_commission_ledger', omit: [] },
  'crm.lifecycle_reminder': { from: 'ludy_crm.lifecycle_reminder', omit: [] },
  // Opted-in restock waitlist entries for sold-out mini-catalog items (#12849, Wave I5): non-PII party links and consent timestamps.
  'crm.restock_waitlist': { from: 'ludy_crm.restock_waitlist', omit: [] },
  'crm.party_profile': { from: 'ludy_crm.party_profile', omit: [] },
  'crm.price_list': { from: 'ludy_crm.price_list', omit: [] },
  'crm.price_list_item': { from: 'ludy_crm.price_list_item', omit: [] },
  'crm.item_bundle': { from: 'ludy_crm.item_bundle', omit: [] },
  'crm.item_bundle_line': { from: 'ludy_crm.item_bundle_line', omit: [] },
  'crm.party_whatsapp_consent': { from: 'ludy_crm.party_whatsapp_consent', omit: [] },
  'crm.party_zns_consent': { from: 'ludy_crm.party_zns_consent', omit: [] },
  'crm.whatsapp_template': { from: 'ludy_crm.whatsapp_template', omit: [] },
  'crm.whatsapp_template_config': { from: 'ludy_crm.whatsapp_template_config', omit: [] },
  'crm.whatsapp_template_send': { from: 'ludy_crm.whatsapp_template_send', omit: [] },
  'crm.rep_style_profile': { from: 'ludy_crm.rep_style_profile', omit: [] },
  'crm.sales_target': { from: 'ludy_crm.sales_target', omit: [] },
  // The sales side of the crm module (#3367): the pipeline and its deals with their next steps, the quotes with their lines and settings, the sales orders with their lines and
  // deliveries, and the contact imports with their rows. The hash of a quote's public link token is the visitor's credential and stays out.
  'crm.activity_log': { from: 'ludy_crm.activity_log', omit: [] },
  'crm.attribution_touch': { from: 'ludy_crm.attribution_touch', omit: [] },
  'crm.company_dossier': { from: 'ludy_crm.company_dossier', omit: [] },
  'crm.custom_field_definition': { from: 'ludy_crm.custom_field_definition', omit: [] },
  'crm.custom_field_value': { from: 'ludy_crm.custom_field_value', omit: [] },
  'crm.pipeline': { from: 'ludy_crm.pipeline', omit: [] },
  'crm.pipeline_stage': { from: 'ludy_crm.pipeline_stage', omit: [] },
  'crm.deal': { from: 'ludy_crm.deal', omit: [] },
  'crm.deal_stage_history': { from: 'ludy_crm.deal_stage_history', omit: [] },
  'crm.deal_next_step': { from: 'ludy_crm.deal_next_step', omit: [] },
  'crm.deal_setting': { from: 'ludy_crm.deal_setting', omit: [] },
  'crm.dy_action_bundle': {
    from: "(SELECT dab.* FROM ludy_crm.dy_action_bundle dab WHERE dab.source_kind <> 'meeting_published' OR EXISTS (SELECT 1 FROM ludy_kernel.meeting_export_rows() m WHERE m.org_id = dab.org_id AND m.id = dab.source_id))",
    omit: ['idempotency_key', 'agent_run_ref', 'wake_event_id', 'ai_grant_id', 'source_version', 'context_message_ids'],
  },
  'crm.pre_meeting_brief': {
    from: "(SELECT pmb.* FROM ludy_crm.pre_meeting_brief pmb WHERE pmb.target_kind <> 'meeting' OR EXISTS (SELECT 1 FROM ludy_kernel.meeting_export_rows() m WHERE m.org_id = pmb.org_id AND m.id = pmb.target_id))",
    omit: [],
  },
  'crm.enrichment_run': { from: 'ludy_crm.enrichment_run', omit: ['results'] },
  'crm.enrichment_schedule': { from: 'ludy_crm.enrichment_schedule', omit: [] },
  'crm.promo_code': { from: 'ludy_crm.promo_code', omit: [] },
  'crm.promo_redemption': { from: 'ludy_crm.promo_redemption', omit: [] },
  'crm.referral_program': { from: 'ludy_crm.referral_program', omit: [] },
  'crm.customer_referral_code': { from: 'ludy_crm.customer_referral_code', omit: [] },
  'crm.referral_conversion': { from: 'ludy_crm.referral_conversion', omit: [] },
  'crm.quote': { from: 'ludy_crm.quote', omit: [] },
  'crm.quote_line': { from: 'ludy_crm.quote_line', omit: [] },
  'crm.quote_link': { from: 'ludy_crm.quote_link', omit: ['token_sha256'] },
  'crm.quote_payment_milestone': { from: 'ludy_crm.quote_payment_milestone', omit: [] },
  'crm.quote_preset': { from: 'ludy_crm.quote_preset', omit: [] },
  'crm.quote_setting': { from: 'ludy_crm.quote_setting', omit: [] },
  'crm.retainer': { from: 'ludy_crm.retainer', omit: [] },
  'crm.retainer_cycle': { from: 'ludy_crm.retainer_cycle', omit: [] },
  'crm.sales_order': { from: 'ludy_crm.sales_order', omit: [] },
  'crm.sales_order_line': { from: 'ludy_crm.sales_order_line', omit: [] },
  'crm.sales_order_link': { from: 'ludy_crm.sales_order_link', omit: ['token_sha256'] },
  'crm.sales_order_payment_milestone': { from: 'ludy_crm.sales_order_payment_milestone', omit: [] },
  // Unified Customer Self-Service Hub capability links (#12389, Wave F3); token_sha256 is the visitor's credential and stays out.
  'crm.customer_portal_link': { from: 'ludy_crm.customer_portal_link', omit: ['token_sha256'] },
  // Post-order and post-booking CSAT collector and verified testimonials (#12508, Wave G4); token_hash is the visitor's credential and stays out.
  'crm.customer_feedback': { from: 'ludy_crm.customer_feedback', omit: ['token_hash'] },
  // Order-bound returns, exchanges, and warranty claims (#12631, Wave H5).
  'crm.order_return_claim': { from: 'ludy_crm.order_return_claim', omit: [] },
  'crm.sales_order_delivery': { from: 'ludy_crm.sales_order_delivery', omit: [] },
  'crm.shipping_carrier_config': { from: 'ludy_crm.shipping_carrier_config', omit: [] },
  'crm.sales_order_shipment': { from: 'ludy_crm.sales_order_shipment', omit: [] },
  'crm.import_batch': { from: 'ludy_crm.import_batch', omit: [] },
  // Import rows are temporary staging (a commit, a cancel or the 7-day expiry deletes them): an org that offboards with a staged import carries that file's names and contacts in its copy.
  'crm.import_row': { from: 'ludy_crm.import_row', omit: [] },
  // BYO external enrichment connectors and human-reviewed external enrichment proposals (#9548); sealed keys stay in ludy_crm.enrichment_connector_secret.
  'crm.enrichment_connector': { from: 'ludy_crm.enrichment_connector', omit: [] },
  'crm.enrichment_external_proposal': { from: 'ludy_crm.enrichment_external_proposal', omit: [] },
  // 2-Way Sales Rep Mailbox Sync (#13111): export only shared_with_crm messages and proposals; private_to_rep rows, own-rep connection rows, and sealed tokens stay out.
  'crm.rep_mailbox_message': { from: "(SELECT m.* FROM ludy_crm.rep_mailbox_message m WHERE m.visibility = 'shared_with_crm')", omit: [] },
  'crm.rep_mailbox_proposal': { from: "(SELECT p.* FROM ludy_crm.rep_mailbox_proposal p WHERE p.visibility = 'shared_with_crm')", omit: [] },
  // Ads (#2217, ADR-0040): the org's ad accounts, the daily figures their platforms reported and the sync runs. They hold
  // no credential (that is ludy_kernel.credential, which no export reads) and no personal data; the keyed hashes of the Meta user who granted a connection (granted_by_hash, write_granted_by_hash) are
  // the deployment's, not the org's, and stay out.
  'ads.ad_account': { from: 'ludy_ads.ad_account', omit: ['granted_by_hash', 'write_granted_by_hash'] },
  'ads.ad_invoice': { from: 'ludy_ads.ad_invoice', omit: [] },
  'ads.ad_spend_day': { from: 'ludy_ads.ad_spend_day', omit: [] },
  'ads.ad_sync_run': { from: 'ludy_ads.ad_sync_run', omit: [] },
  // Email (#540, #541, #542, #544, #545, email plan 3.4-3.8, 3.12): sender domains, templates/versions, topics, signup forms, subscriptions, consent events, audiences, campaigns, campaign links, recipients, and marketing settings. The DKIM private keys (ludy_email.dkim_key), opt-in token hashes (ludy_email.opt_in_token), and unsubscribe revocations (ludy_email.unsubscribe_revocation) are sealed/definer machinery and stay out; campaign_approval (AUTHOR_ONLY) is in OWNER_RUN_EXPORT_TABLES.
  'email.sender_domain': { from: 'ludy_email.sender_domain', omit: [] },
  'email.template': { from: 'ludy_email.template', omit: [] },
  'email.template_version': { from: 'ludy_email.template_version', omit: [] },
  'email.topic': { from: 'ludy_email.topic', omit: [] },
  'email.signup_form': { from: 'ludy_email.signup_form', omit: [] },
  'email.subscription': { from: 'ludy_email.subscription', omit: [] },
  'email.consent_event': { from: 'ludy_email.consent_event', omit: [] },
  'email.audience': { from: 'ludy_email.audience', omit: [] },
  'email.audience_member': { from: 'ludy_email.audience_member', omit: [] },
  'email.campaign': { from: 'ludy_email.campaign', omit: [] },
  'email.campaign_link': { from: 'ludy_email.campaign_link', omit: [] },
  'email.campaign_recipient': { from: 'ludy_email.campaign_recipient', omit: [] },
  'email.marketing_setting': { from: 'ludy_email.marketing_setting', omit: [] },
  'email.sequence': { from: 'ludy_email.sequence', omit: [] },
  'email.sequence_step': { from: 'ludy_email.sequence_step', omit: [] },
  'email.sequence_enrollment': { from: 'ludy_email.sequence_enrollment', omit: [] },
  'email.journey': { from: 'ludy_email.journey', omit: [] },
  'email.journey_enrollment': { from: 'ludy_email.journey_enrollment', omit: [] },
  'email.journey_step_log': { from: 'ludy_email.journey_step_log', omit: [] },
  // Analytics V1 (#9060, docs/plan/analytics-v1.md): configured sources, daily rollups, cohort retention, saved views, live-query usage caps, and anomaly alerts.
  'analytics.data_source': { from: 'ludy_analytics.data_source', omit: [] },
  'analytics.metric_daily': { from: 'ludy_analytics.metric_daily', omit: [] },
  'analytics.cohort_retention_daily': { from: 'ludy_analytics.cohort_retention_daily', omit: [] },
  'analytics.saved_view': { from: 'ludy_analytics.saved_view', omit: [] },
  'analytics.query_usage_daily': { from: 'ludy_analytics.query_usage_daily', omit: [] },
  'analytics.anomaly_alert': { from: 'ludy_analytics.anomaly_alert', omit: [] },
  // Notes (#1671, #3559, #3561, #3562, ADR-0037 §6): the shared notes, attachments, shared notebooks, shared templates and links, which the system context's row
  // policies let the snapshot read, without their folded search words; private items stay out,
  // and private_count / private_notebook_count / private_template_count record how many each author had (counts only).
  'notes.note': { from: 'ludy_notes.note', omit: ['search'] },
  'notes.attachment': { from: 'ludy_notes.attachment', omit: ['search'] },
  'notes.notebook': { from: 'ludy_notes.notebook', omit: [] },
  'notes.link': { from: 'ludy_notes.link', omit: [] },
  'notes.note_comment': { from: 'ludy_notes.note_comment', omit: [] },
  'notes.note_read_ack': { from: 'ludy_notes.note_read_ack', omit: [] },
  'notes.note_share_link': { from: 'ludy_notes.note_share_link', omit: ['token_hash'] },
  'notes.notebook_share_link': { from: 'ludy_notes.notebook_share_link', omit: ['token_hash'] },
  'notes.sop_onboarding_pack': { from: 'ludy_notes.sop_onboarding_pack', omit: [] },
  'notes.sop_onboarding_pack_item': { from: 'ludy_notes.sop_onboarding_pack_item', omit: [] },
  'notes.sop_onboarding_assignment': { from: 'ludy_notes.sop_onboarding_assignment', omit: [] },
  'notes.note_template': { from: 'ludy_notes.note_template', omit: [] },
  'notes.private_count': { from: 'ludy_notes.private_counts()', omit: [] },
  'notes.private_notebook_count': { from: 'ludy_notes.private_notebook_counts()', omit: [] },
  'notes.private_template_count': { from: 'ludy_notes.private_template_counts()', omit: [] },
  // Members' own to-dos (#1673) are private by nature, so none is exported; todo_count records how many each member
  // had (ludy_notes.todo_counts(), counts only).
  'notes.todo_count': { from: 'ludy_notes.todo_counts()', omit: [] },
  'social.post': { from: 'ludy_social.post', omit: ['search_text'] },
  'social.post_variant': { from: 'ludy_social.post_variant', omit: ['search_text'] },
  'social.post_approval': { from: 'ludy_social.post_approval', omit: [] },
  // A post's images in order, with their descriptions (#372); the files themselves are in kernel.file.
  'social.post_media': { from: 'ludy_social.post_media', omit: [] },
  // What the platforms reported for published posts (#238).
  'social.metric_snapshot': { from: 'ludy_social.metric_snapshot', omit: [] },
  'social.queue': { from: 'ludy_social.queue', omit: [] },
  'social.queue_slot': { from: 'ludy_social.queue_slot', omit: [] },
  // Meetings (ADR-0047 point 7, #2579, #3388): the meetings shared with the whole org, their links, their readers,
  // and their published, unexpired transcript segments (without the folded search column), summaries/decisions, and
  // action items, plus per recorder how many attendees-only meetings were left out (ludy_kernel.meeting_private_counts,
  // a definer that answers counts only). Never drafts, expired rows, attendees-only meetings, audio, or video.
  'meetings.meeting': { from: 'ludy_kernel.meeting_export_rows()', omit: [] },
  'meetings.private_count': { from: 'ludy_kernel.meeting_private_counts()', omit: [] },
  // The links (a party, a deal, a calendar event, a project) of those shared meetings (L1, #2587): ids only, never of an attendees-only meeting.
  'meetings.link': { from: 'ludy_kernel.meeting_link_export_rows()', omit: [] },
  // The labels the recorder put on those shared, unexpired meetings (#4955): short plain texts, never of an attendees-only meeting.
  'meetings.label': { from: 'ludy_kernel.meeting_label_export_rows()', omit: [] },
  'meetings.reader': { from: 'ludy_kernel.meeting_reader_export_rows()', omit: [] },
  'meetings.transcript_segment': { from: 'ludy_kernel.meeting_transcript_export_rows()', omit: ['search'] },
  'meetings.result': { from: 'ludy_kernel.meeting_result_export_rows()', omit: [] },
  'meetings.action_item': { from: 'ludy_kernel.meeting_action_item_export_rows()', omit: [] },
  // Ludy Mail (#13414, ADR-0071): shared team mailboxes and their members, folders, threads, folder links,
  // non-private messages (excluding author_only drafts), attachment metadata, and cross-app links export via
  // filtered worker-only definers; private member mailboxes stay out completely and are counted per owner only
  // through ludy_kernel.mail_private_counts(). Sealed OAuth/IMAP/SMTP credentials never export.
  'mail.hosted_domain': { from: 'ludy_mail.hosted_domain', omit: [] },
  'mail.shared_mailbox': { from: 'ludy_kernel.mail_shared_export_rows()', omit: [] },
  'mail.shared_member': { from: 'ludy_kernel.mail_shared_member_export_rows()', omit: [] },
  'mail.shared_folder': { from: 'ludy_kernel.mail_shared_folder_export_rows()', omit: [] },
  'mail.shared_thread': { from: 'ludy_kernel.mail_shared_thread_export_rows()', omit: [] },
  'mail.shared_thread_folder': { from: 'ludy_kernel.mail_shared_thread_folder_export_rows()', omit: [] },
  'mail.shared_message': { from: 'ludy_kernel.mail_shared_message_export_rows_v2()', omit: [] },
  'mail.shared_attachment': { from: 'ludy_kernel.mail_shared_attachment_export_rows()', omit: [] },
  'mail.shared_thread_link': { from: 'ludy_kernel.mail_shared_thread_link_export_rows()', omit: [] },
  'mail.private_count': { from: 'ludy_kernel.mail_private_counts()', omit: [] },
  // The rest of the social module's own data (#3367): its calendar notes, goals, ideas and labels, the brand voice and the channel rules, comments and versions of posts, the review
  // and report links with their feedback (the hash of a link's token is the visitor's credential and stays out), the bio pages and short links with their click counts, the
  // external posts the org imported, and the daily snapshots of its accounts. What only one member reads (notifications, mutes, push subscriptions) and what is a cache or a log
  // (fetched link previews and feed items, digest markers, report runs) is in NOT_EXPORTED; so are the sealed chat alert targets and the calendar feed token.
  'social.account_snapshot': { from: 'ludy_social.account_snapshot', omit: [] },
  'social.banned_word': { from: 'ludy_social.banned_word', omit: [] },
  'social.bio_click': { from: 'ludy_social.bio_click', omit: [] },
  'social.bio_inquiry': { from: 'ludy_social.bio_inquiry', omit: [] },
  'social.bio_page': { from: 'ludy_social.bio_page', omit: [] },
  'social.campaign_qr': { from: 'ludy_social.campaign_qr', omit: [] },
  'social.campaign_qr_scan_daily': { from: 'ludy_social.campaign_qr_scan_daily', omit: [] },
  'social.landing_page': { from: 'ludy_social.landing_page', omit: [] },
  'social.landing_page_catalog_item': { from: 'ludy_social.landing_page_catalog_item', omit: [] },
  'social.landing_page_submission': { from: 'ludy_social.landing_page_submission', omit: [] },
  'social.marketing_campaign': { from: 'ludy_social.marketing_campaign', omit: [] },
  'social.marketing_campaign_item': { from: 'ludy_social.marketing_campaign_item', omit: [] },
  'social.brand_voice': { from: 'ludy_social.brand_voice', omit: [] },
  'social.calendar_note': { from: 'ludy_social.calendar_note', omit: [] },
  'social.channel_option': { from: 'ludy_social.channel_option', omit: [] },
  'social.channel_policy': { from: 'ludy_social.channel_policy', omit: [] },
  'social.channel_set': { from: 'ludy_social.channel_set', omit: [] },
  'social.chat_alert': { from: 'ludy_social.chat_alert', omit: [] },
  'social.external_import': { from: 'ludy_social.external_import', omit: [] },
  'social.external_post': { from: 'ludy_social.external_post', omit: [] },
  'social.feed': { from: 'ludy_social.feed', omit: [] },
  'social.goal': { from: 'ludy_social.goal', omit: [] },
  'social.idea': { from: 'ludy_social.idea', omit: [] },
  'social.idea_label': { from: 'ludy_social.idea_label', omit: [] },
  'social.label': { from: 'ludy_social.label', omit: [] },
  'social.listening_item': { from: 'ludy_social.listening_item', omit: [] },
  'social.listening_source': { from: 'ludy_social.listening_source', omit: ['hook_key_hash'] },
  'social.media_archive': { from: 'ludy_social.media_archive', omit: [] },
  'social.media_attribution': { from: 'ludy_social.media_attribution', omit: [] },
  'social.media_tag': { from: 'ludy_social.media_tag', omit: [] },
  'social.occasion_off': { from: 'ludy_social.occasion_off', omit: [] },
  'social.post_label': { from: 'ludy_social.post_label', omit: [] },
  'social.post_version': { from: 'ludy_social.post_version', omit: [] },
  'social.publish_hold': { from: 'ludy_social.publish_hold', omit: [] },
  'social.report_branding': { from: 'ludy_social.report_branding', omit: [] },
  'social.report_schedule': { from: 'ludy_social.report_schedule', omit: [] },
  'social.review_check': { from: 'ludy_social.review_check', omit: [] },
  'social.review_feedback': { from: 'ludy_social.review_feedback', omit: [] },
  'social.review_link_post': { from: 'ludy_social.review_link_post', omit: [] },
  'social.short_link': { from: 'ludy_social.short_link', omit: [] },
  'social.short_link_click': { from: 'ludy_social.short_link_click', omit: [] },
  'social.snippet': { from: 'ludy_social.snippet', omit: [] },
  'social.watermark': { from: 'ludy_social.watermark', omit: [] },
  'social.post_comment': { from: 'ludy_social.post_comment', omit: ['suggest_hash'] },
  'social.report_link': { from: 'ludy_social.report_link', omit: ['token_sha256'] },
  'social.review_link': { from: 'ludy_social.review_link', omit: ['token_sha256'] },
  // Only the views a member shared: a private view is readable by its member alone (the snapshot's system context would see it, so the filter is here).
  'social.saved_view': { from: '(SELECT v.* FROM ludy_social.saved_view v WHERE v.shared)', omit: [] },
  // Ads (#3367): the campaign drafts and requests, the launches with their state and wind-down, the flags, settings and spend caps, and the platform objects. The sealed tokens and
  // the queue that revokes them stay out.
  'ads.ad_autoboost_post': { from: 'ludy_ads.ad_autoboost_post', omit: [] },
  'ads.ad_autoboost_rule': { from: 'ludy_ads.ad_autoboost_rule', omit: [] },
  'ads.ad_autopilot_policy': { from: 'ludy_ads.ad_autopilot_policy', omit: [] },
  'ads.ad_autopilot_action': { from: 'ludy_ads.ad_autopilot_action', omit: [] },
  'ads.ad_campaign_draft': { from: 'ludy_ads.ad_campaign_draft', omit: [] },
  'ads.ad_campaign_request': { from: 'ludy_ads.ad_campaign_request', omit: [] },
  'ads.ad_creative_asset': { from: 'ludy_ads.ad_creative_asset', omit: [] },
  'ads.ad_creative_request': { from: 'ludy_ads.ad_creative_request', omit: [] },
  'ads.ad_flag_setting': { from: 'ludy_ads.ad_flag_setting', omit: [] },
  'ads.ad_launch': { from: 'ludy_ads.ad_launch', omit: [] },
  // The changes of a running ad (#3835, W4): what was asked and where it stands, ids, amounts, dates and codes only.
  'ads.ad_manage_change': { from: 'ludy_ads.ad_manage_change', omit: [] },
  'ads.ad_object': { from: 'ludy_ads.ad_object', omit: [] },
  'ads.ad_org_setting': { from: 'ludy_ads.ad_org_setting', omit: [] },
  'ads.ad_spend_cap': { from: 'ludy_ads.ad_spend_cap', omit: [] },
  'ads.ad_style_profile': { from: 'ludy_ads.ad_style_profile', omit: [] },
  // Outbound Ad Conversions API destinations, hashed delivery log, and explicit VN PDPL party consent state (#13108, Wave J1); sealed API tokens stay out in conversion_destination_secret.
  'ads.conversion_destination': { from: 'ludy_ads.conversion_destination', omit: [] },
  'ads.conversion_event_log': { from: 'ludy_ads.conversion_event_log', omit: [] },
  'ads.party_conversion_consent': { from: 'ludy_ads.party_conversion_consent', omit: [] },
  // Meetings (#3367, #3388): the chat channels' settings. Published transcript segments, results, action items, readers, and links of shared, unexpired meetings are exported above; drafts, notes, expired rows, attendees-only meetings, and recordings stay out.
  'meetings.chat_channel': { from: 'ludy_meetings.chat_channel', omit: [] },
  // Meetings (#3578): the minutes templates the org wrote, its own layout text (a name and sections; no personal data), archived ones included.
  'meetings.minutes_template': { from: 'ludy_meetings.minutes_template', omit: [] },
  // Each member's Vy (ADR-0049, #2822): per member how many private results and memory entries it holds (ludy_kernel.member_vy_private_counts(), a definer that answers counts only, for the
  // worker's system context). Never a body: the results and the memory are sealed to their member, and a person who leaves is purged, so an export carries only that they existed.
  'kernel.member_vy_private_count': { from: 'ludy_kernel.member_vy_private_counts()', omit: [] },
  'projects.member_capacity': { from: 'ludy_projects.member_capacity', omit: [] },
  'projects.portal_link': { from: 'ludy_projects.portal_link', omit: ['token_hash'] },
  'projects.project_intake_form': { from: 'ludy_projects.project_intake_form', omit: ['token_hash'] },
  'projects.portal_task': { from: 'ludy_projects.portal_task', omit: [] },
  'projects.portal_csat_rating': { from: 'ludy_projects.portal_csat_rating', omit: ['submitter_email_hash'] },
  'projects.portal_document_request': { from: 'ludy_projects.portal_document_request', omit: ['uploader_email_hash'] },
  'projects.portal_feedback': { from: 'ludy_projects.portal_feedback', omit: ['submitter_email_hash'] },
  'projects.portal_messaging_settings': { from: 'ludy_projects.portal_messaging_settings', omit: [] },
  'projects.portal_notification': { from: 'ludy_projects.portal_notification', omit: ['recipient_hash'] },
  'projects.portal_update': { from: 'ludy_projects.portal_update', omit: [] },
  'projects.portal_zns_consent': { from: 'ludy_projects.portal_zns_consent', omit: ['phone_hash'] },
  'projects.project': { from: 'ludy_projects.project', omit: [] },
  'projects.project_automation_proposal': { from: 'ludy_projects.project_automation_proposal', omit: [] },
  'projects.project_automation_rule': { from: 'ludy_projects.project_automation_rule', omit: [] },
  'projects.project_automation_run': { from: 'ludy_projects.project_automation_run', omit: [] },
  'projects.project_budget_line': { from: 'ludy_projects.project_budget_line', omit: [] },
  'projects.project_cash_advance': { from: 'ludy_projects.project_cash_advance', omit: [] },
  'projects.project_cash_advance_settlement': { from: 'ludy_projects.project_cash_advance_settlement', omit: [] },
  'projects.project_change_order': { from: 'ludy_projects.project_change_order', omit: ['decided_by_email_hash'] },
  'projects.project_column': { from: 'ludy_projects.project_column', omit: [] },
  'projects.project_comms_channel': { from: 'ludy_projects.project_comms_channel', omit: [] },
  'projects.project_comms_thread': { from: 'ludy_projects.project_comms_thread', omit: [] },
  // Exclude unpublished author-private scheduled comms drafts (#8340) and derived tsvector column from org exports.
  'projects.project_comms_message': {
    from: '(SELECT m.* FROM ludy_projects.project_comms_message m WHERE m.scheduled_for IS NULL OR m.published_at IS NOT NULL)',
    omit: ['search'],
  },
  // Exclude attachments belonging to unpublished author-private scheduled comms drafts (#8340).
  'projects.project_comms_attachment': {
    from: '(SELECT a.* FROM ludy_projects.project_comms_attachment a WHERE EXISTS (SELECT 1 FROM ludy_projects.project_comms_message m WHERE m.org_id = a.org_id AND m.id = a.message_id AND (m.scheduled_for IS NULL OR m.published_at IS NOT NULL)))',
    omit: [],
  },
  'projects.project_custom_field': { from: 'ludy_projects.project_custom_field', omit: [] },
  'projects.project_cycle': { from: 'ludy_projects.project_cycle', omit: [] },
  'projects.project_cycle_snapshot': { from: 'ludy_projects.project_cycle_snapshot', omit: [] },
  'projects.project_cycle_task_history': { from: 'ludy_projects.project_cycle_task_history', omit: [] },
  'projects.project_expense': { from: 'ludy_projects.project_expense', omit: [] },
  'projects.project_goal': { from: 'ludy_projects.project_goal', omit: [] },
  'projects.project_deliverable_proof': { from: 'ludy_projects.project_deliverable_proof', omit: ['decided_by_email_hash'] },
  'projects.project_deliverable_proof_pin': { from: 'ludy_projects.project_deliverable_proof_pin', omit: ['author_email_hash'] },
  'projects.project_deliverable_proof_revision': { from: 'ludy_projects.project_deliverable_proof_revision', omit: [] },
  'projects.project_drawing_revisions': { from: 'ludy_projects.project_drawing_revisions', omit: [] },
  'projects.project_drawings': { from: 'ludy_projects.project_drawings', omit: [] },
  'projects.project_equipment_assets': { from: 'ludy_projects.project_equipment_assets', omit: [] },
  'projects.project_equipment_checkouts': { from: 'ludy_projects.project_equipment_checkouts', omit: [] },
  'projects.project_equipment_photos': { from: 'ludy_projects.project_equipment_photos', omit: [] },
  'projects.project_goal_link': { from: 'ludy_projects.project_goal_link', omit: [] },
  'projects.project_handover_pack': { from: 'ludy_projects.project_handover_pack', omit: [] },
  'projects.project_handovers': { from: 'ludy_projects.project_handovers', omit: [] },
  'projects.project_issue_template': { from: 'ludy_projects.project_issue_template', omit: [] },
  'projects.project_label': { from: 'ludy_projects.project_label', omit: [] },
  'projects.project_material_issue': { from: 'ludy_projects.project_material_issue', omit: [] },
  'projects.project_material_receipt': { from: 'ludy_projects.project_material_receipt', omit: [] },
  'projects.project_material_return': { from: 'ludy_projects.project_material_return', omit: [] },
  'projects.project_member': { from: 'ludy_projects.project_member', omit: [] },
  'projects.project_meta_field': { from: 'ludy_projects.project_meta_field', omit: [] },
  'projects.project_meta_field_value': { from: 'ludy_projects.project_meta_field_value', omit: [] },
  'projects.project_milestone': { from: 'ludy_projects.project_milestone', omit: [] },
  'projects.project_punch_item_photos': { from: 'ludy_projects.project_punch_item_photos', omit: [] },
  'projects.project_punch_items': { from: 'ludy_projects.project_punch_items', omit: [] },
  'projects.project_rfi_submittal': { from: 'ludy_projects.project_rfi_submittal', omit: [] },
  'projects.project_rfi_submittal_entry': { from: 'ludy_projects.project_rfi_submittal_entry', omit: ['external_actor_email_hash'] },
  'projects.project_saved_view': { from: '(SELECT v.* FROM ludy_projects.project_saved_view v WHERE v.shared)', omit: [] },
  'projects.project_site_log': { from: 'ludy_projects.project_site_log', omit: [] },
  'projects.project_site_log_photo': { from: 'ludy_projects.project_site_log_photo', omit: [] },
  'projects.project_snag': { from: 'ludy_projects.project_snag', omit: ['reporter_email_hash'] },
  'projects.project_subcontract': { from: 'ludy_projects.project_subcontract', omit: [] },
  'projects.project_subcontract_cert': { from: 'ludy_projects.project_subcontract_cert', omit: [] },
  'projects.project_task': { from: 'ludy_projects.project_task', omit: [] },
  'projects.project_task_field_value': { from: 'ludy_projects.project_task_field_value', omit: [] },
  'projects.project_task_label': { from: 'ludy_projects.project_task_label', omit: [] },
  'projects.project_warranty': { from: 'ludy_projects.project_warranty', omit: [] },
  'projects.project_work_order': { from: 'ludy_projects.project_work_order', omit: ['token_hash'] },
  'projects.project_work_order_attachment': { from: 'ludy_projects.project_work_order_attachment', omit: ['uploader_ip_hash'] },
  'projects.project_work_order_submission': { from: 'ludy_projects.project_work_order_submission', omit: ['ip_hash'] },
  'projects.task_attachment': { from: 'ludy_projects.task_attachment', omit: [] },
  'projects.github_project_binding': { from: 'ludy_projects.github_project_binding', omit: [] },
  'projects.github_project_repo': { from: 'ludy_projects.github_project_repo', omit: [] },
  'projects.github_task_link': { from: 'ludy_projects.github_task_link', omit: [] },
  'projects.roadmap_board': { from: 'ludy_projects.roadmap_board', omit: [] },
  'projects.roadmap_item': { from: 'ludy_projects.roadmap_item', omit: [] },
  'projects.roadmap_signal': { from: 'ludy_projects.roadmap_signal', omit: [] },
  'projects.roadmap_announcement': { from: 'ludy_projects.roadmap_announcement', omit: [] },
  'projects.roadmap_vote': { from: 'ludy_projects.roadmap_vote', omit: ['voter_email_hash'] },
  'projects.sop_playbook': { from: 'ludy_projects.sop_playbook', omit: [] },
  'projects.sop_playbook_run': { from: 'ludy_projects.sop_playbook_run', omit: [] },
  'projects.task_dependency': { from: 'ludy_projects.task_dependency', omit: [] },
  'projects.time_entry': { from: 'ludy_projects.time_entry', omit: [] },
  // ADR-0047 points 2 and 7: exclude attendees-only or expired meeting triage rows because system export bypasses ludy_meetings RLS.
  'projects.project_triage_item': {
    from: "(SELECT t.* FROM ludy_projects.project_triage_item t WHERE t.source_type <> 'meetings.meeting' OR EXISTS (SELECT 1 FROM ludy_kernel.meeting_export_rows() m WHERE m.org_id = t.org_id AND m.id = t.source_id))",
    omit: [],
  },
  // eSign (#3323, #3526, #3554, #3811, #3821): envelopes, post-signature obligations, signers (omitting deployment-keyed signer_ip_hash), fields, AI analysis summaries, hash-chained signing events, reusable templates, and CA PAdES signing requests (omitting idempotency_key); credential-bearing ca_connection, signing_token, signing_otp, and template_direct_link tables stay out, and attendees-only meeting_minutes envelopes stay out under ADR-0047 point 7.
  'sign.brand_settings': { from: 'ludy_sign.brand_settings', omit: [] },
  'sign.messaging_delivery': { from: 'ludy_sign.messaging_delivery', omit: [] },
  'sign.messaging_settings': { from: 'ludy_sign.messaging_settings', omit: ['sms_credential_ciphertext'] },
  'sign.org_seal_config': { from: 'ludy_sign.org_seal_config', omit: ['credential_ciphertext'] },
  'sign.template_catalog_source': { from: 'ludy_sign.template_catalog_source', omit: ['credential_ciphertext'] },
  'sign.reminder_settings': { from: 'ludy_sign.reminder_settings', omit: [] },
  'sign.deposit_profile': { from: 'ludy_sign.deposit_profile', omit: [] },
  'sign.envelope': {
    from: '(SELECT e.* FROM ludy_sign.envelope e WHERE ludy_sign.is_exportable_envelope_id(e.org_id, e.id))',
    omit: [],
  },
  'sign.envelope_approval_step': {
    from: '(SELECT eas.* FROM ludy_sign.envelope_approval_step eas WHERE ludy_sign.is_exportable_envelope_id(eas.org_id, eas.envelope_id))',
    omit: [],
  },
  'sign.envelope_change_request': {
    from: '(SELECT ecr.* FROM ludy_sign.envelope_change_request ecr WHERE ludy_sign.is_exportable_envelope_id(ecr.org_id, ecr.envelope_id))',
    omit: ['signer_identity_hash', 'author_email_hash'],
  },
  'sign.envelope_comment': {
    from: '(SELECT ec.* FROM ludy_sign.envelope_comment ec WHERE ludy_sign.is_exportable_envelope_id(ec.org_id, ec.envelope_id))',
    omit: ['ip_hash', 'signer_identity_hash', 'author_email_hash'],
  },
  'sign.envelope_anchor_receipt': {
    from: '(SELECT ar.* FROM ludy_sign.envelope_anchor_receipt ar WHERE ludy_sign.is_exportable_envelope_id(ar.org_id, ar.envelope_id))',
    omit: [],
  },
  'sign.envelope_deposit': {
    from: '(SELECT d.* FROM ludy_sign.envelope_deposit d WHERE ludy_sign.is_exportable_envelope_id(d.org_id, d.envelope_id))',
    omit: ['signer_ip_hash'],
  },
  'sign.envelope_document': {
    from: '(SELECT ed.* FROM ludy_sign.envelope_document ed WHERE ludy_sign.is_exportable_envelope_id(ed.org_id, ed.envelope_id))',
    omit: [],
  },
  'sign.folder': { from: 'ludy_sign.folder', omit: [] },
  'sign.clause_snippet': { from: 'ludy_sign.clause_snippet', omit: [] },
  'sign.envelope_folder': {
    from: '(SELECT ef.* FROM ludy_sign.envelope_folder ef WHERE ludy_sign.is_exportable_envelope_id(ef.org_id, ef.envelope_id))',
    omit: [],
  },
  'sign.envelope_installment': {
    from: '(SELECT ei.* FROM ludy_sign.envelope_installment ei WHERE ludy_sign.is_exportable_envelope_id(ei.org_id, ei.envelope_id))',
    omit: [],
  },
  'sign.envelope_obligation': {
    from: '(SELECT o.* FROM ludy_sign.envelope_obligation o WHERE ludy_sign.is_exportable_envelope_id(o.org_id, o.envelope_id))',
    omit: [],
  },
  'sign.envelope_page_text': {
    from: '(SELECT pt.* FROM ludy_sign.envelope_page_text pt WHERE ludy_sign.is_exportable_envelope_id(pt.org_id, pt.envelope_id))',
    omit: ['search'],
  },
  'sign.envelope_post_seal_state': {
    from: '(SELECT eps.* FROM ludy_sign.envelope_post_seal_state eps WHERE ludy_sign.is_exportable_envelope_id(eps.org_id, eps.envelope_id))',
    omit: [],
  },
  'sign.signer': {
    from: '(SELECT s.* FROM ludy_sign.signer s WHERE ludy_sign.is_exportable_envelope_id(s.org_id, s.envelope_id))',
    omit: ['signer_ip_hash'],
  },
  'sign.signer_page_view': {
    from: '(SELECT spv.* FROM ludy_sign.signer_page_view spv WHERE ludy_sign.is_exportable_envelope_id(spv.org_id, spv.envelope_id))',
    omit: [],
  },
  'sign.field': {
    from: '(SELECT f.* FROM ludy_sign.field f WHERE ludy_sign.is_exportable_envelope_id(f.org_id, f.envelope_id))',
    omit: [],
  },
  'sign.kyc_check': {
    from: '(SELECT k.* FROM ludy_sign.kyc_check k WHERE ludy_sign.is_exportable_envelope_id(k.org_id, k.envelope_id))',
    omit: [],
  },
  'sign.ai_analysis': {
    from: '(SELECT a.* FROM ludy_sign.ai_analysis a WHERE ludy_sign.is_exportable_envelope_id(a.org_id, a.envelope_id))',
    omit: [],
  },
  'sign.signing_event': {
    from: '(SELECT ev.* FROM ludy_sign.signing_event ev WHERE ludy_sign.is_exportable_envelope_id(ev.org_id, ev.envelope_id))',
    omit: [],
  },
  'sign.template': { from: 'ludy_sign.template', omit: [] },
  'sign.template_document': { from: 'ludy_sign.template_document', omit: [] },
  'sign.template_role': { from: 'ludy_sign.template_role', omit: [] },
  'sign.template_approver': { from: 'ludy_sign.template_approver', omit: [] },
  'sign.template_field': { from: 'ludy_sign.template_field', omit: [] },
  'sign.bulk_send': { from: 'ludy_sign.bulk_send', omit: [] },
  'sign.bulk_send_recipient': { from: 'ludy_sign.bulk_send_recipient', omit: [] },
  'sign.ca_signing_request': {
    from: "(SELECT r.org_id, r.id, r.envelope_id, r.signer_id, r.ca_connection_id, r.provider, r.digest_sha256, CASE WHEN r.member_ca_connection_id IS NOT NULL THEN 'personal-ca' ELSE r.cert_ref END AS cert_ref, CASE WHEN r.member_ca_connection_id IS NOT NULL THEN NULL ELSE r.external_tx_id END AS external_tx_id, r.status, r.retry_safety, CASE WHEN r.member_ca_connection_id IS NOT NULL THEN NULL ELSE r.challenge_code END AS challenge_code, r.error_code, r.sub_filter, r.pades_file_id, r.pades_storage_key, r.pades_generation, r.pades_sha256, r.poll_attempts, r.next_poll_at, r.signed_at, r.created_by, r.created_at, r.updated_at FROM ludy_sign.ca_signing_request r WHERE ludy_sign.is_exportable_envelope_id(r.org_id, r.envelope_id))",
    omit: [],
  },
  'sign.org_stamp': { from: 'ludy_sign.org_stamp', omit: [] },
  'sign.playbook_rule': { from: 'ludy_sign.playbook_rule', omit: [] },
  'sign.playbook_check': {
    from: '(SELECT pc.* FROM ludy_sign.playbook_check pc WHERE ludy_sign.is_exportable_envelope_id(pc.org_id, pc.envelope_id))',
    omit: [],
  },
} as const satisfies Record<string, { from: string; omit: readonly string[] }>;

export type ExportTable = keyof typeof EXPORT_TABLES;
export const EXPORT_TABLE_NAMES = Object.keys(EXPORT_TABLES) as [ExportTable, ...ExportTable[]];
export const zExportTable = z.enum(EXPORT_TABLE_NAMES);
// v2 (#212): NDJSON chunks under export/<org_id>/, sealed (see apps/kernel/src/export-seal.ts). v1 exports (one JSON
// document per table under org/<org_id>/) are no longer served; the owner asks for a new export.
export const EXPORT_FORMAT = 'crove.org-export.v2';
// Rows per FETCH from the export cursor: the most one batch holds in memory.
export const EXPORT_FETCH_ROWS = 1000;
// Chunks one export may record (with the default 8 MiB chunks, 16 GiB of NDJSON); the audit row of the record lists
// them all. Past it the export fails with EXPORT_TOO_LARGE.
export const EXPORT_MAX_PARTS = 2048;
// How long an export is kept (plan §7.9: 35 to 90 days); the deployment picks within the range (EXPORT_RETENTION_DAYS).
export const EXPORT_RETENTION_MIN_DAYS = 35;
export const EXPORT_RETENTION_MAX_DAYS = 90;
// A new export request while the last one is younger than this and has not finished is refused.
export const EXPORT_REQUEST_COOLDOWN_MINUTES = 15;
// The refusal of an export record whose transaction began before another record of the org that took the lock first
// (#1867): recording again in a new transaction succeeds.
export const EXPORT_RECORD_STALE = 'EXPORT_RECORD_STALE';

const zSha256 = z.string().regex(/^[0-9a-f]{64}$/);
const zGeneration = z.string().regex(GENERATION_PATTERN);
// One stored chunk of a table: rows `rows` of the table, in order after the chunks with a lower number. sha256 is of
// the stored (sealed) bytes, bytes the size of the NDJSON inside.
const zPart = z.object({
  table: zExportTable,
  chunk: z.number().int().nonnegative().max(EXPORT_MAX_PARTS),
  key: z.string().max(200),
  sha256: zSha256,
  generation: zGeneration,
  rows: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type ExportPart = z.infer<typeof zPart>;
export const zExportEncryption = z.enum(['aes-256-gcm', 'none']);
export type ExportEncryption = z.infer<typeof zExportEncryption>;

const zExportRecord = z
  .object({
    format: z.literal(EXPORT_FORMAT),
    manifestKey: z.string().max(200),
    manifestSha256: zSha256,
    manifestGeneration: zGeneration,
    fileCount: z.number().int().nonnegative(),
    encryption: zExportEncryption,
    expiresAt: z.iso.datetime(),
    parts: z.array(zPart).min(1).max(EXPORT_MAX_PARTS),
    // A restore re-recording the org's newest export with the object versions restored (#351, #1726): the record must
    // then be that export's own, but for the versions, and it names the tables the export was made with, which may be
    // fewer than EXPORT_TABLES has since.
    rebind: z.literal(true).optional(),
  })
  .superRefine((record, ctx) => {
    // The tables in EXPORT_TABLES order, each with chunks 0..n-1 in order: the download concatenates them. A new export
    // names every table; a rebound one the tables its own export had.
    let index = 0;
    for (const table of EXPORT_TABLE_NAMES) {
      let chunk = 0;
      while (record.parts[index]?.table === table) {
        if (record.parts[index]?.chunk !== chunk) ctx.addIssue({ code: 'custom', message: `chunks of ${table} out of order`, path: ['parts', index] });
        index++;
        chunk++;
      }
      if (chunk === 0 && !record.rebind) ctx.addIssue({ code: 'custom', message: `no chunk for ${table}`, path: ['parts'] });
    }
    if (index !== record.parts.length) ctx.addIssue({ code: 'custom', message: 'parts in an unexpected order', path: ['parts', index] });
  });
export type ExportRecord = z.infer<typeof zExportRecord>;

// Moves the org to 'offboarding' (only owners can enter it from then on) and asks the worker for an export. The
// owner types the org's slug to confirm. Run again while offboarding, it only asks for a new export (for example after
// a failed one). R3: it takes the org out of service for everyone else, so it needs a fresh second factor (P11). A
// deferred trigger refuses the status change without this command's audit row.
export const offboardOrg = defineCommand({
  name: 'kernel.org.offboard',
  input: z.object({ confirmSlug: z.string().max(48) }),
  risk: 'R3',
  sideEffect: 'irreversible',
  access: OWNERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới đóng được tổ chức');
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'status'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (tenant.slug !== input.confirmSlug) {
      throw new DomainError('SLUG_MISMATCH', 422, 'Mã tổ chức nhập vào không khớp; hãy nhập đúng mã để xác nhận');
    }
    if (tenant.status !== 'active' && tenant.status !== 'offboarding') {
      throw new DomainError('ORG_CLOSED', 409, 'Tổ chức đã đóng');
    }
    const started = tenant.status === 'active';
    if (!started) {
      // Asking again while an export is still being made only queues duplicate work.
      const { rows } = await sql<{ pending: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM ludy_kernel.audit_event r
          WHERE r.org_id = ${ctx.orgId}::uuid AND r.command = 'kernel.org.offboard' AND r.outcome = 'ok' AND r.actor_type <> 'agent'
            AND r.occurred_at > pg_catalog.now() - pg_catalog.make_interval(mins => ${EXPORT_REQUEST_COOLDOWN_MINUTES}::int)
            AND NOT EXISTS (
              SELECT 1 FROM ludy_kernel.audit_event d
              WHERE d.org_id = r.org_id AND d.command = 'kernel.org.export.record' AND d.outcome = 'ok' AND d.actor_type <> 'agent'
                AND d.occurred_at >= r.occurred_at
            )
        ) AS pending`.execute(ctx.trx);
      if (rows[0]?.pending) {
        throw new DomainError('EXPORT_PENDING', 409, 'Dữ liệu đang được xuất; hãy đợi bản xuất hiện tại xong rồi thử lại');
      }
    }
    if (started) {
      await ctx.trx.updateTable('ludy_kernel.tenant').set({ status: 'offboarding' }).where('org_id', '=', ctx.orgId).execute();
    }
    ctx.audit({ previous_status: tenant.status, status: 'offboarding', export_requested: true });
    await ctx.activity(
      'kernel.org',
      ctx.orgId,
      started ? 'org.offboarding_started' : 'org.export_requested',
      started ? 'Bắt đầu đóng tổ chức; chỉ chủ sở hữu còn truy cập được, dữ liệu đang được xuất' : 'Yêu cầu xuất lại dữ liệu tổ chức',
    );
    await ctx.emit('kernel.org.export_requested', { requestedBy: ctx.actor.userId });
    return { status: 'offboarding' as const, exportRequested: true as const };
  },
});

// One batch of a streamed export: up to EXPORT_FETCH_ROWS rows of one table as JSON text, in table order. `last` is
// set on the table's final batch (which may be empty).
export interface ExportBatch {
  table: ExportTable;
  lines: string[];
  last: boolean;
}

// The org's tables for the export job (system only), streamed: a server-side cursor per table hands out
// EXPORT_FETCH_ROWS rows at a time to the sink, which stores them before the next FETCH, so memory stays bounded
// whatever the table's size. Runtime.stream() runs it in one REPEATABLE READ, READ ONLY transaction: every table is
// read from the same snapshot, so the parts agree with each other (no journal line without its entry, no file row
// added between two tables). RLS keeps the rows to the org in context; the org_id filter says so explicitly. With
// `table` it streams that table only.
export const exportSnapshot = defineQuery({
  name: 'kernel.org.export.snapshot',
  input: z.object({ table: zExportTable.optional() }),
  access: 'system',
  stream: true,
  handler: async (ctx, input, sink) => {
    if (!sink) throw new DomainError('STREAM_ONLY', 400, 'Truy vấn này chỉ đọc theo luồng');
    const tables = input.table ? [input.table] : EXPORT_TABLE_NAMES;
    let rows = 0;
    for (const table of tables) {
      const spec = EXPORT_TABLES[table];
      const omit = spec.omit as readonly string[];
      // The worker process a system audit row names (detail.workerInstance, #1951) is the deployment's, never the org's:
      // a host or pod name, left out of the org's copy as the audit log leaves it out (auditDetailLine).
      // Legacy meetings.morning.notice audit rows written before #5018 carried detail.count (a member's private calendar count): strip count here as well as in auditDetailLine without mutating audit_event.
      // For projects.roadmap_signal (#4492, #4601, ADR-0047), omit quote_excerpt on attendees-only, expired, or deleted meetings not exported by meeting_export_rows().
      // For crm.dy_action_bundle (#9313), exclude un-scrubbed meeting_published bundles unless their meeting has published minutes in meeting_export_rows() + meeting_result_export_rows() whose canonical minutesVersion matches source_version (closing V1 leakage before worker invalidation or when CRM is off).
      // For kernel.mail_suppression (#4584), source_message_id is nulled when it names a left-out mail (MAIL_SOURCES_LEFT_OUT), which kernel.mail_message leaves out of the snapshot (#4533, #5018): the row is kept (the address hash and why it is suppressed are the org's own), only the pointer at a mail the snapshot does not hold goes.
      // For projects.project_handover_pack (#10093), saved_wiki_note_id is nulled unless it names an org-visible note in ludy_notes.note so private-project author notes never leak their UUID into the org export.
      // For projects.portal_link (#10619), wiki_notebook_id is nulled unless it names an org-visible notebook in ludy_notes.notebook so a flipped/deleted private notebook UUID never leaks into the org export.
      // For projects.sop_playbook (#10092), source_note_id and source_note_revision are nulled when the linked note is private (hidden from notes.note export) or missing, so org offboarding export never leaks private note UUIDs/revisions stored on private-project playbooks.
      const liveMeetingIds: string[] = [];
      const liveMeetingVersions: string[] = [];
      if (table === 'crm.dy_action_bundle') {
        const { rows: pendingMeetingRefs } = await sql<{ source_id: string }>`
          SELECT DISTINCT t.source_id
          FROM ludy_crm.dy_action_bundle t
          WHERE t.org_id = ${ctx.orgId}::uuid
            AND t.source_kind = 'meeting_published'
            AND t.items IS DISTINCT FROM ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb`.execute(ctx.trx);
        const bundleMeetingIds = pendingMeetingRefs.map((r) => r.source_id);
        if (bundleMeetingIds.length > 0) {
          const { rows: mRows } = await sql<{
            meeting_id: string;
            meeting_title: string;
            meeting_updated_at: string;
            result_id: string;
            result_updated_at: string;
            action_items: unknown;
          }>`
            SELECT m.id AS meeting_id,
                   m.title AS meeting_title,
                   pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS meeting_updated_at,
                   r.id AS result_id,
                   pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS result_updated_at,
                   COALESCE((
                     SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(a.id, a.title) ORDER BY a.id::text COLLATE "C")
                     FROM ludy_kernel.meeting_action_item_export_rows() a
                     WHERE a.org_id = m.org_id
                       AND a.meeting_id = m.id
                       AND a.flags = '[]'::jsonb
                   ), '[]'::jsonb) AS action_items
            FROM ludy_kernel.meeting_export_rows() m
            JOIN ludy_kernel.meeting_result_export_rows() r
              ON r.org_id = m.org_id AND r.meeting_id = m.id
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.id = ANY(${bundleMeetingIds}::uuid[])`.execute(ctx.trx);
          for (const mr of mRows) {
            liveMeetingIds.push(mr.meeting_id);
            liveMeetingVersions.push(
              computeMeetingMinutesVersion({
                meetingId: mr.meeting_id,
                meetingTitle: mr.meeting_title,
                meetingUpdatedAt: mr.meeting_updated_at,
                resultId: mr.result_id,
                resultUpdatedAt: mr.result_updated_at,
                publishedActionItems: parseMeetingActionPairs(mr.action_items),
              }),
            );
          }
        }
      }
      const withClause =
        table === 'projects.roadmap_signal'
          ? sql`WITH visible_meetings AS MATERIALIZED (SELECT m.org_id, m.id FROM ludy_kernel.meeting_export_rows() m)`
          : table === 'crm.dy_action_bundle'
            ? liveMeetingIds.length > 0
              ? sql`WITH live_meeting_versions AS MATERIALIZED (SELECT u.meeting_id, u.live_version FROM ROWS FROM (pg_catalog.unnest(${sql.val(liveMeetingIds)}::uuid[]), pg_catalog.unnest(${sql.val(liveMeetingVersions)}::text[])) AS u(meeting_id, live_version))`
              : sql`WITH live_meeting_versions AS MATERIALIZED (SELECT NULL::uuid AS meeting_id, NULL::text AS live_version WHERE FALSE)`
            : sql``;
      const joinClause =
        table === 'projects.roadmap_signal'
          ? sql`LEFT JOIN visible_meetings vis ON vis.org_id = t.org_id AND vis.id = t.source_id`
          : table === 'crm.dy_action_bundle'
            ? sql`LEFT JOIN live_meeting_versions vis ON t.source_kind = 'meeting_published' AND vis.meeting_id = t.source_id`
            : sql``;
      const whereExtra =
        table === 'crm.dy_action_bundle'
          ? sql`AND (t.source_kind <> 'meeting_published' OR t.items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb OR (vis.meeting_id IS NOT NULL AND t.source_version = vis.live_version))`
          : sql``;
      const scrub =
        table === 'kernel.audit_event'
          ? sql`|| pg_catalog.jsonb_build_object('detail', CASE WHEN pg_catalog.jsonb_typeof(t.detail) = 'object' THEN CASE WHEN t.command = 'meetings.morning.notice' THEN (t.detail - 'workerInstance') - 'count' ELSE t.detail - 'workerInstance' END ELSE t.detail END)`
          : table === 'kernel.mail_suppression'
            ? sql`|| CASE WHEN t.source_message_id IS NOT NULL AND EXISTS (SELECT 1 FROM ludy_kernel.mail_message m WHERE m.org_id = t.org_id AND m.id = t.source_message_id AND m.source IN (${sql.join(MAIL_SOURCES_LEFT_OUT)})) THEN pg_catalog.jsonb_build_object('source_message_id', NULL) ELSE '{}'::jsonb END`
            : table === 'projects.roadmap_signal'
              ? sql`|| CASE WHEN t.source_type = 'meetings.meeting' AND vis.id IS NULL THEN pg_catalog.jsonb_build_object('quote_excerpt', NULL) ELSE '{}'::jsonb END`
              : table === 'projects.project_handover_pack'
                ? sql`|| CASE WHEN t.saved_wiki_note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = t.org_id AND n.id = t.saved_wiki_note_id AND n.visibility = 'org') THEN pg_catalog.jsonb_build_object('saved_wiki_note_id', NULL) ELSE '{}'::jsonb END`
                : table === 'projects.portal_link'
                  ? sql`|| CASE WHEN t.wiki_notebook_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ludy_notes.notebook nb WHERE nb.org_id = t.org_id AND nb.id = t.wiki_notebook_id AND nb.visibility = 'org') THEN pg_catalog.jsonb_build_object('wiki_notebook_id', NULL) ELSE '{}'::jsonb END`
                  : table === 'projects.sop_playbook'
                  ? sql`|| CASE WHEN t.source_note_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = t.org_id AND n.id = t.source_note_id AND n.visibility <> 'private') THEN pg_catalog.jsonb_build_object('source_note_id', NULL, 'source_note_revision', NULL) ELSE '{}'::jsonb END`
                : sql``;
      // spec.from is one of the constant names above, never input.
      await sql`
        DECLARE crove_org_export NO SCROLL CURSOR FOR
        ${withClause}
        SELECT ((to_jsonb(t) - ${sql.val([...omit])}::text[]) ${scrub})::text AS line
        FROM ${sql.raw(spec.from)} t
        ${joinClause}
        WHERE t.org_id = ${ctx.orgId}::uuid ${whereExtra}`.execute(ctx.trx);
      for (;;) {
        const batch = await sql<{ line: string }>`FETCH ${sql.raw(String(EXPORT_FETCH_ROWS))} FROM crove_org_export`.execute(ctx.trx);
        const last = batch.rows.length < EXPORT_FETCH_ROWS;
        rows += batch.rows.length;
        await sink({ table, lines: batch.rows.map((r) => r.line), last } satisfies ExportBatch);
        if (last) break;
      }
      await sql`CLOSE crove_org_export`.execute(ctx.trx);
    }
    return { tables: tables.length, rows };
  },
});

// The tables an owner's export adds by an owner-run read (#2676). Their policy (owner_admin, #2530) refuses the system actor
// the worker runs as, so they are not in EXPORT_TABLES and the snapshot cannot be asked for them: the owner's own session
// reads them live, through a sensitive stream (kernel.org.export.people) that is audited before it reads and that no system
// or agent actor can run. The sealed identity and bank account numbers are left out (they open only with the org's subject
// keys, ADR-0017, and an owner reads them in the app). The pay runs and their lines (#2531) carry no identity or account number: figures, input labels and free text.
export const OWNER_RUN_EXPORT_TABLES = {
  'hr.department': { from: 'ludy_hr.department', omit: [] },
  'hr.approval_delegation': { from: 'ludy_hr.approval_delegation', omit: [] },
  'hr.payroll_employee': { from: 'ludy_hr.payroll_employee', omit: ['national_id_sealed', 'bank_account_sealed', 'tax_code_sealed', 'insurance_number_sealed', 'work_permit_number_sealed'] },
  'hr.payroll_employment': { from: 'ludy_hr.payroll_employment', omit: [] },
  'hr.payroll_dependent': { from: 'ludy_hr.payroll_dependent', omit: ['national_id_sealed', 'tax_code_sealed'] },
  'hr.dependent_request': { from: 'ludy_hr.dependent_request', omit: ['national_id_sealed', 'tax_code_sealed'] },
  'hr.payroll_run': { from: 'ludy_hr.payroll_run', omit: [] },
  'hr.payroll_line': { from: 'ludy_hr.payroll_line', omit: [] },
  // The layouts of the bank's bulk-salary file (#2532): configuration (names, column keys and headers, a content text), no person's data.
  'hr.payroll_bank_template': { from: 'ludy_hr.payroll_bank_template', omit: [] },
  // Monthly employee leave ledger (#3394, #2540): opening balances, annual leave, paid personal leave and unpaid leave days per employee and month.
  'hr.payroll_leave_entry': { from: 'ludy_hr.payroll_leave_entry', omit: [] },
  // Annual leave year-end carry-over, Q1 expiry, and unused-leave payout settlements (#6514 Stage 11B).
  'hr.leave_carryover_entry': { from: 'ludy_hr.leave_carryover_entry', omit: [] },
  // Employee leave requests with L1 -> final approval trail (#4300).
  'hr.leave_request': { from: 'ludy_hr.leave_request', omit: [] },
  'hr.attendance_log': { from: 'ludy_hr.attendance_log', omit: [] },
  'hr.attendance_import_batch': { from: 'ludy_hr.attendance_import_batch', omit: [] },
  'hr.bhxh_c12_reconcile': { from: 'ludy_hr.bhxh_c12_reconcile', omit: [] },
  'hr.attendance_correction_request': { from: 'ludy_hr.attendance_correction_request', omit: [] },
  'hr.comp_off_entry': { from: 'ludy_hr.comp_off_entry', omit: [] },
  'hr.onboarding_submission': {
    from: 'ludy_hr.onboarding_submission',
    omit: ['national_id_sealed', 'bank_account_sealed', 'tax_code_sealed', 'insurance_number_sealed'],
  },
  'hr.overtime_request': { from: 'ludy_hr.overtime_request', omit: [] },
  'hr.probation_review': { from: 'ludy_hr.probation_review', omit: [] },
  'hr.salary_advance_installment': { from: 'ludy_hr.salary_advance_installment', omit: [] },
  'hr.salary_advance_request': { from: 'ludy_hr.salary_advance_request', omit: [] },
  'hr.payroll_adjustment_item': { from: 'ludy_hr.payroll_adjustment_item', omit: [] },
  'hr.business_trip_request': { from: 'ludy_hr.business_trip_request', omit: [] },
  'hr.business_trip_expense': { from: 'ludy_hr.business_trip_expense', omit: [] },
  'hr.staff_expense_policy': { from: 'ludy_hr.staff_expense_policy', omit: [] },
  'hr.staff_expense_claim': { from: 'ludy_hr.staff_expense_claim', omit: [] },
  'hr.commission_plan': { from: 'ludy_hr.commission_plan', omit: [] },
  'hr.commission_statement_line': { from: 'ludy_hr.commission_statement_line', omit: [] },
  'hr.payroll_budget_plan': { from: 'ludy_hr.payroll_budget_plan', omit: [] },
  'hr.headcount_budget_line': { from: 'ludy_hr.headcount_budget_line', omit: [] },
  'hr.global_deduction_rule': { from: 'ludy_hr.global_deduction_rule', omit: [] },
  'hr.contract_addendum': { from: 'ludy_hr.contract_addendum', omit: [] },
  'hr.employee_asset_handover': { from: 'ludy_hr.employee_asset_handover', omit: [] },
  // Omit trigger-only previous_file_ids history so tombstoned UUIDs never leak in org exports (#13423, #13448).
  'hr.employee_certificate': { from: 'ludy_hr.employee_certificate', omit: ['previous_file_ids'] },
  'hr.employee_document': { from: 'ludy_hr.employee_document', omit: ['previous_file_ids'] },
  'hr.employee_lifecycle_change': { from: 'ludy_hr.employee_lifecycle_change', omit: [] },
  'hr.employee_profile_change_request': { from: 'ludy_hr.employee_profile_change_request', omit: ['proposed_bank_account_sealed'] },
  'hr.employee_recognition_discipline': { from: 'ludy_hr.employee_recognition_discipline', omit: [] },
  'hr.employment_letter_request': { from: 'ludy_hr.employment_letter_request', omit: [] },
  'hr.okr_objective': { from: 'ludy_hr.okr_objective', omit: [] },
  'hr.okr_key_result': { from: 'ludy_hr.okr_key_result', omit: [] },
  'hr.shift_template': { from: 'ludy_hr.shift_template', omit: [] },
  'hr.shift_assignment': { from: 'ludy_hr.shift_assignment', omit: [] },
  'hr.shift_open_slot': { from: 'ludy_hr.shift_open_slot', omit: [] },
  'hr.shift_open_claim': { from: 'ludy_hr.shift_open_claim', omit: [] },
  'hr.shift_staffing_target': { from: 'ludy_hr.shift_staffing_target', omit: [] },
  'hr.shift_swap_request': { from: 'ludy_hr.shift_swap_request', omit: [] },
  'hr.timesheet_period': { from: 'ludy_hr.timesheet_period', omit: [] },
  'hr.timesheet_confirmation': { from: 'ludy_hr.timesheet_confirmation', omit: [] },
  'hr.payslip_email_delivery': { from: 'ludy_hr.payslip_email_delivery', omit: [] },
  'hr.payslip_receipt': { from: 'ludy_hr.payslip_receipt', omit: [] },
  'hr.pit_finalization_item': { from: 'ludy_hr.pit_finalization_item', omit: [] },
  'hr.policy_acknowledgement': { from: 'ludy_hr.policy_acknowledgement', omit: [] },
  'hr.work_location': { from: 'ludy_hr.work_location', omit: [] },
  'hr.kiosk_device': { from: 'ludy_hr.kiosk_device', omit: ['token_sha256'] },
  'hr.kiosk_offline_punch': { from: 'ludy_hr.kiosk_offline_punch', omit: [] },
  'hr.workplace_geofence': { from: 'ludy_hr.workplace_geofence', omit: [] },
  'hr.org_holiday_override': { from: 'ludy_hr.org_holiday_override', omit: [] },
  'hr.recurring_allowance': { from: 'ludy_hr.recurring_allowance', omit: [] },
  'hr.attendance_bonus_policy': { from: 'ludy_hr.attendance_bonus_policy', omit: [] },
  'hr.payroll_branch_allocation': { from: 'ludy_hr.payroll_branch_allocation', omit: [] },
  'hr.kpi_commission_entry': { from: 'ludy_hr.kpi_commission_entry', omit: [] },
  'hr.offboarding_task': { from: 'ludy_hr.offboarding_task', omit: [] },
  'hr.employee_journey_item': { from: 'ludy_hr.employee_journey_item', omit: [] },
  'hr.one_on_one_note': { from: 'ludy_hr.one_on_one_note', omit: [] },
  'hr.pulse_survey': { from: 'ludy_hr.pulse_survey', omit: [] },
  'hr.review_cycle': { from: 'ludy_hr.review_cycle', omit: [] },
  'hr.review_participant': { from: 'ludy_hr.review_participant', omit: [] },
  // Lightweight recruiting openings, candidates, scorecards, offers, and transition history (#3425, #4487, #5383), readable by owners and admins only; credential-bearing 1-time interview booking links (#6012) stay out (NOT_EXPORTED).
  'hr.job_opening': { from: 'ludy_hr.job_opening', omit: [] },
  'hr.candidate': { from: 'ludy_hr.candidate', omit: ['cv_storage_key', 'cv_storage_generation'] },
  'hr.candidate_email_delivery': { from: 'ludy_hr.candidate_email_delivery', omit: [] },
  'hr.candidate_stage_transition': { from: 'ludy_hr.candidate_stage_transition', omit: [] },
  'hr.interview_scorecard': { from: 'ludy_hr.interview_scorecard', omit: [] },
  'hr.job_offer': { from: 'ludy_hr.job_offer', omit: [] },
  // Frozen HR copy of published interview or 1:1 meeting minutes attached to a candidate or employee record with its own consent record (#5914, ADR-0063), readable by owners and admins only.
  'hr.record_minutes': { from: 'ludy_hr.record_minutes', omit: [] },
  'hr.chat_channel': { from: 'ludy_hr.chat_channel', omit: [] },
  'hr.chat_delivery': { from: 'ludy_hr.chat_delivery', omit: [] },
  'hr.contractor': { from: 'ludy_hr.contractor', omit: ['national_id_sealed', 'tax_code_sealed', 'bank_account_sealed'] },
  'hr.contractor_commitment': { from: 'ludy_hr.contractor_commitment', omit: [] },
  'hr.contractor_payout': { from: 'ludy_hr.contractor_payout', omit: [] },
  // The glossary the org keeps for Vy's spelling (#4043): plain text an owner or admin wrote (no personal data by its rules). Its owner_admin policy shows the system actor nothing, so the snapshot would
  // export an empty table: the owner's own session reads it here.
  'meetings.glossary_term': { from: 'ludy_meetings.glossary_term', omit: [] },
  // Human-only R2 campaign review decisions (#544): user-context AUTHOR_ONLY RLS blocks the system context, so the owner exports them in their own session.
  'email.campaign_approval': { from: 'ludy_email.campaign_approval', omit: [] },
} as const satisfies Record<string, { from: string; omit: readonly string[] }>;
export type OwnerRunExportTable = keyof typeof OWNER_RUN_EXPORT_TABLES;
export const OWNER_RUN_EXPORT_TABLE_NAMES = Object.keys(OWNER_RUN_EXPORT_TABLES) as [OwnerRunExportTable, ...OwnerRunExportTable[]];
export const zOwnerRunExportTable = z.enum(OWNER_RUN_EXPORT_TABLE_NAMES);

// The refusal of an owner-run table while the org is not closing: the download is part of closing the org, which carries the
// fresh second factor of kernel.org.offboard (R3), so an owner's ordinary session on an active org cannot bulk-read the staff.
export const ORG_NOT_OFFBOARDING = 'ORG_NOT_OFFBOARDING';

// One owner-run table as NDJSON, for the signed-in owner (sensitive: the audit row, which names the table, is committed before
// the read, and only a signed-in person runs it, so the system actor and agents are refused). The tables' own policy lets only an
// owner or admin of this org read a row; access is narrowed to owners here, as the rest of the export, and to an org that is
// closing. Runs through Runtime.stream().
export const exportPeople = defineQuery({
  name: 'kernel.org.export.people',
  input: z.object({ table: zOwnerRunExportTable }),
  access: OWNERS,
  stream: true,
  sensitive: true,
  auditDetail: (input) => ({ table: input.table }),
  handler: async (ctx, input, sink) => {
    if (!sink) throw new DomainError('STREAM_ONLY', 400, 'Truy vấn này chỉ đọc theo luồng');
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('status').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    if (tenant.status !== 'offboarding') throw new DomainError(ORG_NOT_OFFBOARDING, 409, 'Chỉ tải được các tệp này khi tổ chức đang được đóng');
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Truy vấn này chỉ dành cho người dùng', { rule: 'sensitive_user_only' });
    const spec = OWNER_RUN_EXPORT_TABLES[input.table];
    // spec.from is one of the constant names above, never input.
    await sql`
      DECLARE crove_people_export NO SCROLL CURSOR FOR
      SELECT (to_jsonb(t) - ${sql.val([...spec.omit])}::text[])::text AS line
      FROM ${sql.raw(spec.from)} t
      WHERE t.org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
    let rows = 0;
    for (;;) {
      const batch = await sql<{ line: string }>`FETCH ${sql.raw(String(EXPORT_FETCH_ROWS))} FROM crove_people_export`.execute(ctx.trx);
      const last = batch.rows.length < EXPORT_FETCH_ROWS;
      rows += batch.rows.length;
      await sink({ table: input.table, lines: batch.rows.map((r) => r.line), last });
      if (last) break;
    }
    await sql`CLOSE crove_people_export`.execute(ctx.trx);
    return { table: input.table, rows };
  },
});

// What a rebind may change of the export it re-records: the object versions, nothing else.
const withoutGenerations = (record: Omit<ExportRecord, 'rebind'>) =>
  JSON.stringify({
    format: record.format,
    manifestKey: record.manifestKey,
    manifestSha256: record.manifestSha256,
    fileCount: record.fileCount,
    encryption: record.encryption,
    expiresAt: record.expiresAt,
    parts: record.parts.map(({ table, chunk, key, sha256, rows, bytes }) => ({ table, chunk, key, sha256, rows, bytes })),
  });

// Records a finished export (system only). Every key must be a content address under this org's export prefix, and the
// parts must name every table with its chunks in order. A rebind re-records the org's newest export with the restored
// object versions, the same export in every other field, whatever tables were added to EXPORT_TABLES since it was made.
export const recordExport = defineCommand({
  name: 'kernel.org.export.record',
  input: zExportRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const keys = [{ key: input.manifestKey, sha256: input.manifestSha256 }, ...input.parts];
    if (keys.some((k) => k.key !== exportKey(ctx.orgId, k.sha256))) {
      throw new DomainError('INVALID_STORAGE_KEY', 400, 'Khóa lưu trữ không hợp lệ');
    }
    // One record of the org's export at a time, new or rebound (#1867): a rebind reads the newest export only after a
    // record in flight has committed (each statement reads what is committed then). The newest record is the one with the
    // latest occurred_at, the start of its transaction, so a record whose transaction began before one that took the
    // lock first would sort under it: it is refused instead, and its writer records again in a new transaction.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.org_export:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const later = await ctx.trx
      .selectFrom('ludy_kernel.audit_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', 'kernel.org.export.record')
      .where('outcome', '=', 'ok')
      // The rows that stand for an export: the system's records of this format, as the purge check reads them (#1883),
      // rebinds included, since the newest of them decides which export is current.
      .where('actor_type', '=', 'system')
      .where(sql<string>`detail ->> 'format'`, '=', EXPORT_FORMAT)
      .where('occurred_at', '>', sql<Date>`pg_catalog.now()`)
      .limit(1)
      .executeTakeFirst();
    if (later) throw new DomainError('EXPORT_RECORD_STALE', 409, 'Một bản ghi xuất dữ liệu khác vừa được ghi; hãy ghi lại');
    if (input.rebind) {
      const current = await currentExport(ctx.trx, ctx.orgId);
      if (!current || withoutGenerations(current) !== withoutGenerations(input)) {
        throw new DomainError('EXPORT_REBIND_MISMATCH', 409, 'Bản ghi không khớp với bản xuất dữ liệu đang có của tổ chức');
      }
    }
    ctx.audit({
      format: input.format,
      manifest_key: input.manifestKey,
      manifest_sha256: input.manifestSha256,
      manifest_generation: input.manifestGeneration,
      file_count: input.fileCount,
      encryption: input.encryption,
      expires_at: input.expiresAt,
      parts: input.parts,
      ...(input.rebind ? { rebind: true } : {}),
    });
    const tables = new Set(input.parts.map((p) => p.table)).size;
    await ctx.activity(
      'kernel.org',
      ctx.orgId,
      'org.export_ready',
      input.rebind
        ? `Gắn lại bản xuất dữ liệu sau khi khôi phục (${tables} bảng, ${input.parts.length} phần, ${input.fileCount} tệp)`
        : `Đã xuất dữ liệu tổ chức (${tables} bảng, ${input.parts.length} phần, ${input.fileCount} tệp)`,
    );
    return { ok: true as const };
  },
});

// One table of an export, for the settings screen.
export interface ExportTableSummary {
  table: ExportTable;
  rows: number;
  bytes: number;
  chunks: number;
}

export interface OrgExportView {
  status: 'active' | 'offboarding' | 'closed';
  requestedAt: string | null;
  // The tables the owner downloads live while the org is closing (OWNER_RUN_EXPORT_TABLES, #2676).
  ownerRunTables: OwnerRunExportTable[];
  export: {
    createdAt: string;
    expiresAt: string;
    // The download route refuses an expired export even before the retention job deletes it.
    expired: boolean;
    encryption: ExportEncryption;
    manifestKey: string;
    manifestSha256: string;
    manifestGeneration: string;
    fileCount: number;
    parts: ExportPart[];
    tables: ExportTableSummary[];
  } | null;
}

// The tables the export holds. An export stores at least one chunk per table, an empty one included, so a table with
// none was added to EXPORT_TABLES after this export was made (#1726): it is left out, not shown as an empty table.
function summarize(parts: readonly ExportPart[]): ExportTableSummary[] {
  return EXPORT_TABLE_NAMES.map((table) => {
    const own = parts.filter((p) => p.table === table);
    return { table, rows: own.reduce((n, p) => n + p.rows, 0), bytes: own.reduce((n, p) => n + p.bytes, 0), chunks: own.length };
  }).filter((t) => t.chunks > 0);
}

// The detail of a kernel.org.export.record audit row (format 2 and later).
const zRecordedExport = z.object({
  format: z.literal(EXPORT_FORMAT),
  manifest_key: z.string(),
  manifest_sha256: zSha256,
  manifest_generation: zGeneration,
  file_count: z.number().int(),
  encryption: zExportEncryption,
  expires_at: z.iso.datetime(),
  parts: z.array(zPart),
});

// The org's offboarding state and its newest export, for owners. Read from the audit rows of kernel.org.offboard and
// kernel.org.export.record. An export older than the newest request is still shown, so the owner always has the last
// one that finished.
export const orgExportGet = defineQuery({
  name: 'kernel.org.export.get',
  input: z.object({}),
  access: OWNERS,
  handler: async (ctx): Promise<OrgExportView> => {
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('status').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    const newest = (command: string, exports = false) =>
      ctx.trx
        .selectFrom('ludy_kernel.audit_event')
        .select(['occurred_at', 'detail'])
        .where('org_id', '=', ctx.orgId)
        .where('command', '=', command)
        .where('outcome', '=', 'ok')
        // An agent never runs these commands; its audit rows never stand for them (issue #285).
        .where('actor_type', '<>', 'agent')
        // The rows that stand for an export, as the record's stale check reads them (#1883).
        .$if(exports, (q) => q.where('actor_type', '=', 'system').where(sql<string>`detail ->> 'format'`, '=', EXPORT_FORMAT))
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
    const requested = await newest('kernel.org.offboard');
    const recorded = await newest('kernel.org.export.record', true);
    // A v1 record (before #212) does not parse and reads as no export.
    const detail = recorded ? zRecordedExport.safeParse(recorded.detail) : null;
    return {
      status: tenant.status,
      requestedAt: requested ? requested.occurred_at.toISOString() : null,
      ownerRunTables: [...OWNER_RUN_EXPORT_TABLE_NAMES],
      export:
        recorded && detail?.success
          ? {
              createdAt: recorded.occurred_at.toISOString(),
              expiresAt: detail.data.expires_at,
              expired: Date.parse(detail.data.expires_at) <= Date.now(),
              encryption: detail.data.encryption,
              manifestKey: detail.data.manifest_key,
              manifestSha256: detail.data.manifest_sha256,
              manifestGeneration: detail.data.manifest_generation,
              fileCount: detail.data.file_count,
              parts: detail.data.parts,
              tables: summarize(detail.data.parts),
            }
          : null,
    };
  },
});

export const offboardingCommands = [offboardOrg, recordExport];
// A day past an export's expiresAt its blobs may go: the download already refuses it, and the daily job never runs
// ahead of the date the owner was shown.
export const EXPORT_EXPIRY_GRACE_HOURS = 24;

// The blob keys of the org's exports that have not expired yet (plus the grace day), for the retention job (system
// only). Every other export blob of the org (an expired export, or a failed attempt that was never recorded) may be
// deleted. Read from the audit rows of kernel.org.export.record, so the date the owner was shown decides, whatever the
// deployment's EXPORT_RETENTION_DAYS is today.
export const exportLiveKeys = defineQuery({
  name: 'kernel.org.export.live_keys',
  input: z.object({}),
  access: 'system',
  handler: async (ctx): Promise<string[]> => {
    const { rows } = await sql<{ key: string }>`
      SELECT k.key FROM ludy_kernel.audit_event r
      CROSS JOIN LATERAL (
        SELECT r.detail->>'manifest_key' AS key
        UNION ALL
        SELECT p->>'key' FROM pg_catalog.jsonb_array_elements(r.detail->'parts') p
      ) k
      WHERE r.org_id = ${ctx.orgId}::uuid AND r.command = 'kernel.org.export.record' AND r.outcome = 'ok' AND r.actor_type <> 'agent'
        AND r.detail->>'format' = ${EXPORT_FORMAT}
        AND (r.detail->>'expires_at')::timestamptz > pg_catalog.now() - pg_catalog.make_interval(hours => ${EXPORT_EXPIRY_GRACE_HOURS}::int)
        AND k.key IS NOT NULL`.execute(ctx.trx);
    return rows.map((r) => r.key);
  },
});

// The org's newest export record, in the form kernel.org.export.record took it (system only). A restore into a new
// bucket gives every object a new version, so the export no longer downloads; the restore re-records it with the
// restored versions (issue #351, apps/kernel/src/export-rebind.ts). null when there is none, it predates #212 or it
// expired.
export const exportCurrent = defineQuery({
  name: 'kernel.org.export.current',
  input: z.object({}),
  access: 'system',
  handler: async (ctx): Promise<ExportRecord | null> => currentExport(ctx.trx, ctx.orgId),
});

// The org's newest live export record (see exportCurrent), for the query and for a rebind's check.
async function currentExport(trx: QueryContext['trx'], orgId: string): Promise<ExportRecord | null> {
  const row = await trx
    .selectFrom('ludy_kernel.audit_event')
    .select('detail')
    .where('org_id', '=', orgId)
    .where('command', '=', 'kernel.org.export.record')
    .where('outcome', '=', 'ok')
    // The rows that stand for an export, as the record's stale check reads them (#1883).
    .where('actor_type', '=', 'system')
    .where(sql<string>`detail ->> 'format'`, '=', EXPORT_FORMAT)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const parsed = row ? zRecordedExport.safeParse(row.detail) : null;
  if (!parsed?.success || Date.parse(parsed.data.expires_at) <= Date.now()) return null;
  const d = parsed.data;
  return {
    format: d.format,
    manifestKey: d.manifest_key,
    manifestSha256: d.manifest_sha256,
    manifestGeneration: d.manifest_generation,
    fileCount: d.file_count,
    encryption: d.encryption,
    expiresAt: d.expires_at,
    parts: d.parts,
  };
}

export const offboardingQueries = [exportSnapshot, exportPeople, orgExportGet, exportLiveKeys, exportCurrent];
