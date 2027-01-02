// SPDX-License-Identifier: AGPL-3.0-only
// Every table of a covered schema (every crove_* schema, COVERED_SCHEMAS) with an org_id column is in the owner export (EXPORT_TABLES, packages/kernel/src/offboarding.ts)
// or on NOT_EXPORTED with the reason (#3201). EXPORT_TABLES is a hand-kept list, so a table a migration adds would
// otherwise be left out of the owner's copy of their data without anyone noticing. offboarding.db.test.ts reads the catalog of its
// migrated database and fails on such a table; org-export-coverage.test.ts checks the reading and the messages on planted catalogs.
import { EXPORT_TABLES, OWNER_RUN_EXPORT_TABLES } from '@ludy/kernel';

// The schemas the check covers: every crove_* schema with org_id tables. A new schema is a failure until its tables are decided (exported or named below).
export const COVERED_SCHEMAS: readonly string[] = ['ludy_finance', 'ludy_kernel', 'ludy_crm', 'ludy_hr', 'ludy_meetings', 'ludy_notes', 'ludy_social', 'ludy_ads', 'ludy_projects', 'ludy_sign', 'ludy_email', 'ludy_analytics', 'ludy_messenger', 'ludy_mail'];

// The tables the export leaves out, with why (docs/runbooks/org-offboarding.md says the same in its export list).
export const NOT_EXPORTED: Readonly<Record<string, string>> = {
  // Credentials, tokens and keys: secrets, or useless outside this deployment.
  'ludy_kernel.conversation_outbound_staging': 'transient 24-hour pre-send outbound reply staging rows (#13812); sent attachments are promoted and exported via ludy_kernel.conversation_attachment',
  'ludy_kernel.credential': 'sealed channel connection tokens: a credential (the connection row is exported without them)',
  'ludy_kernel.calendar_credential': 'sealed calendar tokens: a credential',
  'ludy_kernel.meeting_platform_credential': 'sealed meeting platform tokens: a credential',
  'ludy_kernel.oauth_state': 'the state of a sign-in in flight: a short-lived credential',
  'ludy_kernel.extension_auth_code': 'a browser extension sign-in code (hash): a credential',
  'ludy_kernel.extension_token': 'a browser extension token (hash): a credential',
  'ludy_kernel.subject_key': "the org's wrapped subject keys (ADR-0017): key material, useless outside the deployment",
  'ludy_kernel.agent_grant': 'the access grants of AI clients: credential-bearing, readable only through definer functions, ended when the org closes',
  'ludy_kernel.agent_grant_wake': 'the wake-up webhooks of those grants, with their sealed secrets: credential-bearing, definer-only',
  'ludy_kernel.partner_grant': 'OAuth 2.1 accounting partner access grants: credential-linked integration state ended when the org closes (#11699)',
  'ludy_finance.partner_access_audit': 'append-only partner API access audit log: kept with the books for compliance and viewed via dedicated audit export, not mixed into general org snapshots (#11699)',
  'ludy_kernel.api_key': 'scoped unified org REST API key hashes (key_sha256): definer-only credentials (#10368)',
  'ludy_kernel.external_mcp_server_secret': 'sealed external Remote MCP server bearer/OAuth token envelopes: definer-only credentials (#11758)',
  'ludy_kernel.external_mcp_server': 'org external Remote MCP server connector registry: deployment-bound integration config ended when the org closes (#11758)',
  'ludy_kernel.external_mcp_tool': 'cached external Remote MCP tool schemas and per-tool toggles: deployment-bound integration cache ended when the org closes (#11758)',
  'ludy_kernel.external_mcp_action_proposal': 'human-reviewed external Remote MCP write action proposals: transient tainted integration queue ended when the org closes (#11758)',
  'ludy_kernel.conversation_routing_cursor': 'transient deterministic round-robin pointer state for Inbox smart routing: runtime machinery (#12124)',
  'ludy_kernel.automation_flow_emitted_event': 'runtime outbox event causation lineage mapping flow runs to emitted event IDs for loop prevention: runtime machinery (#13408)',
  'ludy_kernel.conversation_faq_hit': 'per-conversation/rule FAQ auto-reply cooldown log: runtime rate-limit machinery, no message content (#12306)',
  'ludy_kernel.web_chat_session': 'public website live chat visitor session token hashes (token_sha256): ephemeral definer-only credentials purged with the org and on PDPL erasure (#12307)',
  // Private to one member by row security (no owner or admin path): the snapshot reads as the system context, which would give the owner what the app never shows them.
  'ludy_kernel.notification': "private to its member: a member's own notifications are readable by that member alone",
  'ludy_kernel.notification_mute': "private to its member: a member's own mutes are readable by that member alone",
  'ludy_kernel.push_subscription': 'private to its member: a browser push subscription (endpoint and keys)',
  'ludy_kernel.native_push_device': 'private to its member: a mobile device push registration (device token)',
  'ludy_kernel.native_push_sent': 'worker delivery ledger of native push dispatches; no member data',
  'ludy_kernel.today_mail': "private to its member: a member's own daily mail setting is readable by that member alone",
  'ludy_kernel.member_home_layout': "private to its member: a member's own Global Home layout preference is readable by that member alone",
  'ludy_kernel.member_nav_prefs': "private to its member: a member's own pinned AppRail sub-apps preference is readable by that member alone (#12196)",
  'ludy_kernel.member_coworker_attachment': "private to its member: a member's own Vy chat file and image attachments are readable by that member alone in a user context (#13114)",
  'ludy_kernel.member_coworker_thread': "private to its member: a member's own external coworker chat threads are readable by that member alone in a user context (#5681)",
  'ludy_kernel.member_vy_channel': "private to its member: a member's own Vy topic channels are readable by that member alone in a user context (#13588)",
  'ludy_messenger.channel': 'private channels and 1:1 DMs carry member-scoped visibility; excluded from system-context org snapshot export to prevent exposing other members private DMs (#9580)',
  'ludy_messenger.channel_member': 'private channel and DM memberships carry member-scoped visibility; excluded from system-context org snapshot export (#9580)',
  'ludy_messenger.message': 'private channel and DM message bodies carry member-scoped visibility; excluded from system-context org snapshot export (#9580)',
  'ludy_messenger.message_attachment': 'private channel and DM file attachments carry member-scoped visibility; excluded from system-context org snapshot export (#13802)',
  'ludy_messenger.message_attachment_blob_cleanup': 'async BlobStore delete queue for deleted Messenger attachments: runtime machinery (#13802)',
  'ludy_messenger.message_reaction': 'reactions on private channels and DMs carry member-scoped visibility; excluded from system-context org snapshot export (#9580)',
  'ludy_messenger.read_cursor': "private to its member: a member's own Messenger read cursors are readable by that member alone (#9580)",
  'ludy_messenger.incoming_webhook': 'channel-scoped Messenger incoming webhook token hashes (hook_key_sha256, token_sha256): definer-only credentials (#11757)',
  'ludy_messenger.outgoing_webhook': 'outbound Messenger webhook endpoints with broker-sealed HMAC secrets (secret_envelope): definer-only credentials (#11757)',
  'ludy_messenger.outgoing_webhook_delivery': 'an outbound Messenger webhook delivery queue and PII-minimal log row: runtime machinery (#11757)',
  'ludy_kernel.calendar_connection': "private to its member: a member's own connected calendar account is readable by that member alone",
  'ludy_kernel.meeting_platform_connection': "private to its member: a member's own connected meeting platform account is readable by that member alone",
  'ludy_crm.booking_feed': "a member's calendar feed token (hash): a credential",
  'ludy_notes.todo_feed': "a member's personal to-do ICS feed token (hash): a credential, private to its member",
  'ludy_projects.project_calendar_feed': "a member's project ICS calendar feed token (hash): a credential, private to its member (#9409)",
  'ludy_crm.party_attention_seen': "private to its member: a member's own seen marks on contact attention items (#4993)",
  'ludy_crm.rep_mailbox_connection': "private to its member: a sales rep's own connected Gmail or Microsoft 365 mailbox account is readable by that member alone (#13111)",
  'ludy_finance.bank_feed_hook': "a bank feed connection's webhook hook key (hash): a credential, definer-only",
  'ludy_finance.payment_collection_hook': "a payment collection connection's webhook hook key (hash): a credential, definer-only (#12908)",
  'ludy_finance.marketplace_hook': "a marketplace connection's push hook key (hash): a credential, definer-only",
  'ludy_finance.marketplace_hook_notice': "a raw marketplace push waiting for the worker (treated as personal data), deleted when the worker claims it and, when older than ten minutes, by the next claim or the nightly sweep: machinery, definer-only",
  'ludy_finance.bank_feed_webhook_notice': "a signed provider notice waiting for the worker (a raw body: personal data), deleted when the worker claims it and, when older than ten minutes, by the next claim or the nightly sweep: machinery, definer-only",
  'ludy_finance.disbursement_webhook_hook': "a disbursement connection's webhook hook key (hash): a credential, definer-only (#12946)",
  'ludy_finance.disbursement_webhook_notice': "a transient signed disbursement webhook notice waiting for worker verification, deleted on claim and by 10-minute sweep: machinery, definer-only (#12946)",
  'ludy_finance.payment_collection_webhook_notice': "a signed payment collection provider notice waiting for the worker (a raw body: personal data), deleted when the worker claims it and, when older than ten minutes, by the next claim or the nightly sweep: machinery, definer-only (#12908)",
  // Credentials: sealed or hashed, useless outside this deployment.
  'ludy_ads.ad_token_seal': 'sealed ad platform tokens: a credential',
  'ludy_ads.conversion_destination_secret': 'sealed outbound Ad Conversions API destination access tokens (envelope): definer-only credentials (#13108)',
  'ludy_crm.enrichment_connector_secret': 'sealed CRM BYO enrichment connector keys (envelope): definer-only credentials (#9548)',
  'ludy_crm.rep_mailbox_credential': 'sealed sales rep mailbox OAuth tokens (envelope): definer-only credentials (#13111)',
  'ludy_email.api_daily_usage': 'per-org UTC daily transactional API send counter (#10368): definer-only rate-limit machinery',
  'ludy_email.dkim_key': 'sealed DKIM private keys: a credential, definer-only',
  'ludy_email.opt_in_token': 'single-use hashed double opt-in confirmation tokens (token_sha256 only): definer-only machinery',
  'ludy_email.provider_account': 'per-org BYO email provider integration settings and webhook routing key: deployment-bound integration config ended when the org closes (#11940)',
  'ludy_email.provider_account_secret': 'sealed per-org BYO email provider API keys and webhook signing secrets: definer-only credentials (#11940)',
  'ludy_email.provider_event_pending': 'transient per-org BYO email provider webhook delivery buffer deleted on worker claim: definer-only machinery (#11940)',
  'ludy_email.unsubscribe_revocation': 'hashed unsubscribe token revocation markers (token_sha256 only): definer-only machinery (#543)',
  'ludy_email.webhook_delivery': 'an outbound External Email API webhook delivery queue and PII-minimal log row: runtime machinery (#10370)',
  'ludy_email.webhook_endpoint': 'outbound External Email API webhook endpoints with broker-sealed HMAC secrets (secret_envelope): definer-only credentials (#10370)',
  'ludy_social.calendar_feed': "a calendar feed's token (hash): a credential, the row says nothing without it",
  'ludy_social.chat_alert_target': 'the sealed address of a chat alert: a credential',
  'ludy_social.landing_page_slug_tombstone': 'permanent tombstones reserving once-published landing page slugs across deletion, rename, and purge (#12258): definer-only machinery',
  'ludy_social.listening_source_secret': 'the sealed webhook signing secret of a BYO social listening source: a credential, definer-only (#9894)',
  'ludy_meetings.chat_channel_target': 'the sealed address of a meeting chat channel: a credential',
  'ludy_meetings.media_key': "the wrapped keys of a meeting's recording: key material",
  'ludy_meetings.bot_session': 'a meeting bot session: the SHA-256 of a one-time capture grant, runtime machinery (#6080)',
  'ludy_meetings.member_hook': "a member's own webhook with its sealed secret: a credential, private to its member",
  'ludy_sign.api_key': 'scoped external eSign REST API key hashes (key_sha256): definer-only credentials',
  'ludy_social.api_key': 'scoped external Social REST API key hashes (key_sha256): definer-only credentials (#13453)',
  'ludy_sign.ca_connection': 'sealed CA provider credentials (secret_envelope): definer-only credentials',
  'ludy_sign.member_ca_connection': "private to its member: a member's own sealed personal CA credentials (secret_envelope), definer-only (#12483)",
  'ludy_sign.webhook': 'outbound eSign webhook endpoints with broker-sealed HMAC secrets (secret_envelope): definer-only credentials',
  'ludy_sign.webhook_delivery': 'an outbound eSign webhook delivery queue and log row: runtime machinery',
  'ludy_sign.signing_token': 'signing link token hashes: credentials',
  'ludy_sign.signing_otp': 'email signing OTP hashes: short-lived credentials',
  'ludy_sign.template_direct_link': 'template direct signing link token hashes: credentials',
  'ludy_projects.roadmap_otp': 'public roadmap email OTP challenges and session claims: ephemeral credentials, definer-only',
  'ludy_projects.portal_otp': 'client portal email OTP challenges and attempt counters: ephemeral credentials, definer-only',
  'ludy_notes.note_share_otp': 'public note share link email OTP challenges and attempt counters: ephemeral credentials, definer-only',
  'ludy_notes.notebook_share_otp': 'public multi-page wiki notebook share link email OTP challenges and attempt counters: ephemeral credentials, definer-only',
  'ludy_projects.roadmap_subscriber': 'sealed public roadmap voter emails and unsubscribe token hashes: definer-only privacy boundary',
  'ludy_projects.github_webhook_hook': 'per-connection PAT GitHub webhook SHA-256 secret hashes and refusal counters: definer-only credential metadata',
  'ludy_projects.github_webhook_notice': 'transient raw GitHub webhook buffers deleted on worker claim and 10-minute sweep: definer-only machinery',
  'ludy_projects.github_sync_delivery': 'idempotent inbound/outbound GitHub sync delivery metadata ledger: definer-only operational machinery',
  'ludy_projects.task_attachment_blob_cleanup': 'async BlobStore deletion sweep queue for deleted project task attachments (#6340): definer-only machinery',
  'ludy_hr.attendance_qr_config': 'office attendance QR check-in SHA-256 secret hashes: operational credential config',
  'ludy_hr.branch_qr_secret': 'per-branch 256-bit HMAC keys for rotating attendance QR tokens (#10094 Stage 38B): definer-only credential machinery',
  'ludy_hr.employee_kiosk_pin': 'salted scrypt hashes and salts for employee kiosk attendance PINs (#10094 Stage 38B): definer-only credential machinery, wiped on employee erasure',
  'ludy_hr.chat_channel_target': 'sealed Telegram Bot token / Slack webhook envelopes for HR chat notifications: credentials, definer-only',
  'ludy_hr.interview_booking_link': '1-time candidate interview slot-picker token hashes: credentials',
  'ludy_hr.preboarding_invite': '1-time public pre-boarding token hashes and staged employee onboarding PII before payroll_employee approval: credentials and transient staging',
  'ludy_hr.member_chat_link': 'personal employee Telegram chat link and PDPL consent timestamp: private member contact preference, revoked on erasure',
  'ludy_hr.pulse_participation': 'keyed HMAC participation tokens preventing duplicate pulse eNPS submissions: definer-only privacy machinery',
  'ludy_hr.pulse_response': 'de-identified anonymous pulse eNPS responses: never exported as individual rows to preserve < 5 respondent anonymity and prevent audit-timestamp correlation',
  'ludy_hr.pulse_survey_secret': 'per-survey 256-bit HMAC keys for anonymous pulse participation tokens: definer-only credential machinery',
  // Private to one member by row security (no owner or admin path), or readable only through the meeting's recorder and reader checks.
  'ludy_social.notification': "private to its member: a member's own social notifications are readable by that member alone",
  'ludy_social.notification_mail_off': "private to its member: a member's own mail preference",
  'ludy_social.notification_mute': "private to its member: a member's own mutes",
  'ludy_notes.todo': "private to its member: a member's own to-dos (counts are in notes.todo_count)",
  'ludy_notes.todo_filter': "private to its member: a member's own saved smart filters on My Work (never exported under ADR-0037)",
  'ludy_notes.todo_list': "private to its member: a member's own to-do lists (never exported under ADR-0037)",
  'ludy_sign.member_signature': "private to its member: a member's own saved signature and initials are readable by that member alone",
  'ludy_sign.envelope_star': "private to its member: a member's own starred eSign envelope bookmarks are readable by that member alone",
  'ludy_projects.project_comms_bookmark': "private to its member: a member's own saved Project Comms message bookmarks are readable by that member alone (#8340)",
  'ludy_notes.note_meta': "a trigger-kept metadata copy of a member's live notes for the member-bound MCP grant (#7656): rebuilt from the notes, which the export already holds when shared",
  'ludy_notes.note_version': 'rolling 20-snapshot revision history of notes: current shared notes are exported in notes.note and private notes stay out (ADR-0037)',
  'ludy_meetings.calendar_agenda': "private to its member: a member's own agenda of upcoming meetings",
  'ludy_meetings.meeting_brief_draft': "private to its member: pre-meeting facts drafts readable and writable only by that member",
  'ludy_meetings.morning_brief_lines': "private to its member: short-lived 36h Vy daily briefing prep lines readable only by that member and inside the render-time member_briefing context",
  'ludy_meetings.morning_notice': "private to its member: a member's own setting for the morning notice of the day's meetings (a time of day, a time zone, a language)",
  'ludy_meetings.summary_mail_preview': "private to its recorder (and opted-in active internal attendees inside sealed member_briefing render): short-lived 36h post-meeting AI summary email preview (#13619, ADR-0049); system context reads none",
  'ludy_meetings.summary_mail_setting': "private to its member: a recorder's own opt-in preference for auto-emailing post-meeting summaries to internal org attendees (#13619); system context reads none",
  'ludy_meetings.next_meeting_block': "the meeting's recorder only: per-meeting link to manual calendar blocks (#6239, which are exported via kernel.calendar_event); the system context is refused by RLS",
  'ludy_meetings.weekly_notice': "private to its member: a member's own setting for the weekly notice of the week's meetings (a Monday time of day, a time zone, a language)",
  'ludy_meetings.sample_dismissal': "private to its member: a member's own write-once dismissal of the first-use sample meeting (#6178), read by that member in a user context; the system context is refused by RLS",
  'ludy_meetings.minutes_hr_link': "id-only marker on an attendees-only meeting that published minutes were attached to HR (#5914, ADR-0063): readable only by the meeting's recorder, owners and admins in a user context (the system context reads none), and the HR copy itself is exported via hr.record_minutes",
  'ludy_meetings.minutes_link': "a link to the published minutes for people outside the org (#4822): a token hash is a credential, and a link names a meeting that its reader may not be allowed to read",
  'ludy_meetings.chat_post': "readable by the meeting's recorder alone, as the author",
  'ludy_meetings.chat_post_body': "the body of those posts: readable by the meeting's recorder alone",
  'ludy_meetings.audio_segment': "the meeting's readers only; is_meeting_reader refuses the system context; no export carries a recording (ADR-0047 point 7)",
  'ludy_meetings.meeting_chapter': "the meeting's recorder, or its readers once published: the system context is refused by the row policy (a user context only), so it is not exported; chapter titles stay out of org export",
  'ludy_meetings.tracker_alert': "a member's own opt-in to tracker alerts (no word, no meeting, no text), read by that member in a user context: the system context is refused by the row policy, so it is not exported",
  'ludy_meetings.tracker_term': "the words an owner or admin chose to follow across the org's meetings, read by the members of the org in a user context: the system context is refused by the row policy, so it is not exported",
  'ludy_meetings.meeting_highlight': "the meeting's recorder and its readers: the system context is refused by the row policy (a user context only), so it is not exported; highlight marks stay out of org export",
  'ludy_meetings.live_chunk': "the meeting's recorder only: a live transcript in progress",
  'ludy_meetings.live_line': "the meeting's recorder only: a live transcript in progress",
  'ludy_meetings.capture_session': "the meeting's recorder only: the record that a call is being captured (the kind of client and times; no content, no address)",
  'ludy_meetings.meeting_note': "the meeting's recorder only",
  'ludy_meetings.meeting_video': "the meeting's attendees only: no export carries a recording (ADR-0047 point 7)",
  'ludy_meetings.minutes_version': "the meeting's readers, once the minutes are shared and the recorder has published it: the system context is refused by is_meeting_reader, so it is not exported (the original minutes follow the same rule)",
  'ludy_meetings.translation': "private to the member who asked for it, within the meeting's attendees",
  // Exported by another route.
  'ludy_meetings.meeting': 'only the meetings shared with the org, through ludy_kernel.meeting_export_rows() (meetings.meeting); attendees-only ones are counted in meetings.private_count',
  'ludy_meetings.meeting_link': 'the links of those shared meetings, through ludy_kernel.meeting_link_export_rows() (meetings.link)',
  'ludy_meetings.meeting_label': 'the labels of those shared, unexpired meetings, through ludy_kernel.meeting_label_export_rows() (meetings.label)',
  'ludy_meetings.meeting_reader': 'the readers of those shared, unexpired meetings, through ludy_kernel.meeting_reader_export_rows() (meetings.reader)',
  'ludy_meetings.transcript_segment': 'the published transcript segments of those shared, unexpired meetings, through ludy_kernel.meeting_transcript_export_rows() (meetings.transcript_segment)',
  'ludy_meetings.meeting_result': 'the published summary and decisions of those shared, unexpired meetings, through ludy_kernel.meeting_result_export_rows() (meetings.result)',
  'ludy_meetings.action_item': 'the published action items of those shared, unexpired meetings, through ludy_kernel.meeting_action_item_export_rows() (meetings.action_item)',
  // Ludy Mail (#13414, ADR-0071): shared mailboxes and their child records export via dedicated filtered ludy_kernel.mail_shared_*_export_rows() definers; private mailboxes stay out and are counted per owner in ludy_kernel.mail_private_counts() (mail.private_count); sealed credentials never export.
  'ludy_mail.hosted_dkim_key': 'sealed 2048-bit RSA DKIM private key per hosted custom domain (envelope): definer-only credentials (#13551)',
  'ludy_mail.imap_duplicate_uid': 'IMAP sync bookkeeping mapping duplicate folder UIDs to kept UIDs (UUIDs and integer UIDs only, no message content, #13943)',
  'ludy_mail.mailbox_credential': 'sealed Gmail/Microsoft OAuth and IMAP/SMTP credentials per mailbox (envelope): definer-only credentials (#13414)',
  'ludy_mail.mailbox_account': 'shared mailboxes export through ludy_kernel.mail_shared_export_rows() (mail.shared_mailbox); private mailboxes stay out and are counted per owner in mail.private_count (#13414)',
  'ludy_mail.mailbox_member': 'shared mailbox memberships export through ludy_kernel.mail_shared_member_export_rows() (mail.shared_member) (#13414)',
  'ludy_mail.folder': 'shared mailbox folders export through ludy_kernel.mail_shared_folder_export_rows() (mail.shared_folder); private mailbox folders stay out (#13414)',
  'ludy_mail.thread': 'shared mailbox threads export through ludy_kernel.mail_shared_thread_export_rows() (mail.shared_thread); private mailbox threads stay out (#13414)',
  'ludy_mail.thread_folder': 'shared mailbox thread-folder mappings export through ludy_kernel.mail_shared_thread_folder_export_rows() (mail.shared_thread_folder); private mailbox mappings stay out (#13414)',
  'ludy_mail.message': 'shared mailbox messages (excluding author_only drafts) export through ludy_kernel.mail_shared_message_export_rows_v2() (mail.shared_message); private mailbox messages and private drafts stay out (#13414, #13785)',
  'ludy_mail.message_attachment': 'shared mailbox attachment metadata (excluding author_only draft attachments and raw blobs) exports through ludy_kernel.mail_shared_attachment_export_rows() (mail.shared_attachment); private mailbox attachments stay out (#13414)',
  'ludy_mail.thread_link': 'shared mailbox thread links export through ludy_kernel.mail_shared_thread_link_export_rows() (mail.shared_thread_link); private mailbox links stay out (#13414)',
  // Runtime machinery, caches and logs.
  'ludy_meetings.hook_delivery': 'a webhook delivery queue row: runtime machinery',
  'ludy_social.digest_week': 'a weekly digest marker (sent_at): machinery',
  'ludy_social.feed_item': 'the items a feed produced: a fetch cache, the posts they became are in social.post',
  'ludy_social.link_preview': 'a cache of fetched link previews',
  'ludy_social.report_schedule_run': 'a log of scheduled report runs: machinery',
  // Runtime machinery: recomputed, expiring or only meaningful while the org runs.
  'ludy_ads.ad_token_revoke': 'the queue that revokes platform tokens, with the keyed hash of the grantor: machinery',
  'ludy_kernel.agent_wake_delivery': 'a wake-up delivery queue row: runtime machinery',
  'ludy_kernel.agent_wake_signal_seen': 'which wake-up signals were seen: runtime machinery',
  'ludy_kernel.agent_wakeup': 'agent wake-ups: runtime machinery (offboarding already says so)',
  'ludy_kernel.ai_budget_reservation': 'short-lived in-flight AI budget reservation holds: runtime machinery',
  'ludy_kernel.ai_overage_event': 'lock-serialized AI overage usage reporting queue (#12738 Slice 1B): ids, billing period, currency and decimal amounts only, runtime machinery',
  'ludy_kernel.ai_run': 'agent run records with their cost and status: runtime machinery',
  'ludy_kernel.ai_step': 'the per-call AI metering ledger (#7279): ids, counts, cost and fixed codes only, kept 180 days; the budget report already shows the aggregates',
  'ludy_kernel.auth_session_org': "a member's session in the org: session record, not tenant data",
  'ludy_kernel.calendar_event_link': 'the sync state between a calendar event and its external copy (hash, attempts): recomputed by the next sync',
  'ludy_kernel.conversation_composing': 'who is typing in a conversation: expires in seconds',
  'ludy_kernel.conversation_read': 'read marks are per-member state (the conversation core comment says so)',
  'ludy_projects.project_comms_read': 'per-member thread read cursors and mute state (#7717), purged on org close and member removal',
  'ludy_kernel.external_call': 'the ledger of calls to outside platforms (idempotency of outbound calls): runtime machinery, no personal data',
  'ludy_kernel.file_upload': 'an upload in flight (staging key, expiry): runtime machinery',
  'ludy_kernel.idempotency_key': 'idempotency keys and their stored responses: machinery',
  'ludy_kernel.inbound_address': 'inbound address tokens are secrets and permanent tombstones (#37)',
  'ludy_kernel.inbound_drop': 'drop counts of an inbound address: machinery',
  'ludy_kernel.meeting_platform_recording': "a meeting platform's recording list and staging keys: an import queue; the meeting it became is in meetings.meeting",
  'ludy_kernel.org_usage': 'the raw AI and usage metering rows the budget is computed from: machinery, not tenant records',
  'ludy_kernel.org_storage_reservation': 'short-TTL upload byte reservations in flight: runtime machinery, no personal data (#12738)',
  'ludy_kernel.coworker_agent_end': 'the worker hand-off queue of gateway agent ids still to be ended after a purge (#7291): an id and retry state, no personal data, machinery',
  'ludy_kernel.coworker_provision_retry': "the org provisioning sweep's retry state (a try count and the next try time per org, #7659): no personal data, machinery",
  'ludy_kernel.org_coworker_entitlement': 'external coworker provisioning and gateway entitlement state (external_agent_id, external_grant_id): runtime machinery, ended when the org closes (#5681)',
  'ludy_kernel.outbox_archive': 'the list of archived outbox days: machinery',
  'ludy_kernel.outbox_held': 'the ids of events that wait while an app is off (ADR-0053): machinery',
  'ludy_kernel.outbox_event': 'the outbox: machinery, archived by the retention job',
  'ludy_kernel.outbox_pending': 'the outbox delivery queue: machinery',
  'ludy_kernel.refusal_tally': 'refusal counters per window: rate-limit machinery',
  'ludy_kernel.tax_lookup_cache': 'org-scoped ephemeral enterprise tax-code lookup cache (at most 24 hours; never holds household records or business ledger data)',
  'ludy_kernel.usage_deferral': 'a deferred metering retry: machinery',
  // Private to one member: the line's precedent exports counts only (kernel.member_vy_private_count).
  'ludy_kernel.member_vy_memory': "private to its member (ADR-0049): readable by that member alone, no owner, admin or system context reads it; the count is in kernel.member_vy_private_count",
  'ludy_kernel.member_vy_result': "private to its member (ADR-0049): readable by that member alone; the count is in kernel.member_vy_private_count",
};

const TABLE = /(?:crove|ludy)_[a-z0-9_]+\.[a-z0-9_]+(?!\w|\()/g;

// A table named only inside a subquery's WHERE would count as exported here; none does today.
// The tables the export reads rows of: the tables named in each `from`, without the functions (`ludy_notes.private_counts()`),
// which answer counts or filtered rows and are not a table of their own.
// The owner-run tables (OWNER_RUN_EXPORT_TABLES, the hr payroll tables an owner reads live) count as exported too: they are in the owner's copy, by another route.
export function exportedTables(
  tables: Readonly<Record<string, { from: string }>> = EXPORT_TABLES,
  ownerRun: Readonly<Record<string, { from: string }>> = OWNER_RUN_EXPORT_TABLES,
): Set<string> {
  const out = new Set<string>();
  for (const { from } of [...Object.values(tables), ...Object.values(ownerRun)]) for (const m of from.matchAll(TABLE)) out.add(m[0]);
  return out;
}

export function exportCoverageProblems(catalogTables: readonly string[], exported: ReadonlySet<string>, notExported: Readonly<Record<string, string>> = NOT_EXPORTED): string[] {
  const problems: string[] = [];
  const catalog = new Set(catalogTables.filter((t) => COVERED_SCHEMAS.includes(t.slice(0, t.indexOf('.')))));
  for (const table of [...catalog].sort()) {
    if (exported.has(table) || table in notExported) continue;
    problems.push(
      `${table} has org_id, but the owner export does not contain it: add it to EXPORT_TABLES in packages/kernel/src/offboarding.ts (with the columns to omit) ` +
        'and to the export list of docs/runbooks/org-offboarding.md, or, if it must stay out, add it to NOT_EXPORTED in apps/kernel/test/org-export-coverage.ts with the reason',
    );
  }
  const schemas = new Set(catalogTables.map((t) => t.slice(0, t.indexOf('.'))));
  for (const schema of [...schemas].sort()) {
    if (!COVERED_SCHEMAS.includes(schema)) problems.push(`${schema} has tables with org_id, but is not in COVERED_SCHEMAS (apps/kernel/test/org-export-coverage.ts): add it once its tables are in EXPORT_TABLES or on NOT_EXPORTED with a reason`);
  }
  for (const table of Object.keys(notExported).sort()) {
    if (!catalog.has(table)) problems.push(`${table} is on NOT_EXPORTED but is no covered crove_* table with org_id: remove it from NOT_EXPORTED`);
    else if (exported.has(table)) problems.push(`${table} is on NOT_EXPORTED but the export contains it: remove it from NOT_EXPORTED`);
  }
  return problems;
}

// Every name an entry omits is a column of the table it reads: `jsonb - text[]` ignores an unknown key, so a misspelled omit would export the column it meant to keep out. `columns` maps
// each crove_* table to its column names (the DB test reads them from information_schema). An entry that reads a function, not a table, is skipped.
export function omitProblems(
  columns: ReadonlyMap<string, ReadonlySet<string>>,
  tables: Readonly<Record<string, { from: string; omit: readonly string[] }>> = EXPORT_TABLES,
  ownerRun: Readonly<Record<string, { from: string; omit: readonly string[] }>> = OWNER_RUN_EXPORT_TABLES,
): string[] {
  const problems: string[] = [];
  for (const [name, spec] of [...Object.entries(tables), ...Object.entries(ownerRun)]) {
    const table = spec.from.match(new RegExp(TABLE.source))?.[0];
    if (!table || spec.omit.length === 0) continue;
    const have = columns.get(table);
    if (!have) {
      problems.push(`${name} reads ${table}, which has no columns in the catalog`);
      continue;
    }
    for (const column of spec.omit) if (!have.has(column)) problems.push(`${name} omits ${column}, which is no column of ${table}`);
  }
  return problems;
}
