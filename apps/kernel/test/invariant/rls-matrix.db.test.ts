// Generated cross-org RLS matrix (MVP exit criterion 2, External-tenant gate T8) on a real PostgreSQL 17.
// The cases come from the catalog: every relation in any non-system schema with an org_id column gets a
// structural check and a read, insert, update and delete probe for each runtime actor, each probe in its own
// transaction as the real login roles (and as the NOLOGIN definer owner the ledger writes run as), never as a
// superuser. A new table with org_id fails here until it has RLS in the expected shape and a row factory below.
// Scope: tables found by an org_id column. Global tables without org_id (user_account, auth_session) and a tenant
// column under another name are not covered; AGENTS.md requires org_id on every tenant table.
// Legal entities (#1281, plan §4.6, T8): every table with a NOT NULL legal_entity_id column, and
// ludy_kernel.legal_entity itself (by id), must carry the RESTRICTIVE le_scope policy, and a member of org A whose
// assignments limit it to one entity reads, inserts, updates and deletes none of another entity's rows.
// A nullable legal_entity_id is either an entity scope with org-level rows (NULLABLE_ENTITY_SCOPED: the RESTRICTIVE
// le_scope policy that lets NULL through, and the scoped member reaches no row of another entity but reads the
// org-level ones; #1716) or a reasoned exception (NULLABLE_ENTITY_UNSCOPED). A scope on its way to main is also
// listed in NULLABLE_ENTITY_SCOPE_PENDING.
// Author-only tables (ADR-0037, AUTHOR_ONLY below) keep every cross-org case; only the system context's own-org
// controls change there, since the system reads part of them and writes none.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set CROVE_TEST_ADMIN_URL to a superuser URL; the run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));

// The one tenant policy ludy_kernel.apply_tenant_rls creates, as pg_get_expr prints it.
const TENANT_PREDICATE = '(org_id = ( SELECT ludy_kernel.ctx_org_id() AS ctx_org_id))';
// Roles that run tenant code. None may own, or inherit the ownership of, a tenant table: RLS is enabled but not
// forced, so the owner bypasses it.
const RUNTIME_ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader'];
// Tables with org_id that no role but their owner can touch: only SECURITY DEFINER functions owned by the
// table owner read or write them. They need RLS enabled (so a later grant stays deny-all until a policy is
// added) and must be listed here, so a new table cannot quietly become one.
const MACHINERY = new Set([
  // #4203 (Tingee S3 of #2045, ADR-0039): a bank feed connection's webhook hook key (only the SHA-256 of 128 random bits, never the key) and the signed notices waiting for the worker to verify (the raw body is
  // personal data, deleted when it is verified and by the sweep after 10 minutes): reached only by definers, RLS enabled, no login role grant.
  'ludy_finance.bank_feed_hook',
  'ludy_finance.bank_feed_webhook_notice',
  // #4316 (S1 of the marketplace push receiver, #4315): a marketplace connection's push hook key (only the SHA-256 of 128 random bits, never the key) and the raw pushes waiting for the worker to verify (deleted when
  // the worker claims them and by the sweep after 10 minutes): reached only by definers, RLS enabled, no login role grant. Their tables landed in #4316 (step 2), which removed them from PENDING_TABLES.
  'ludy_finance.marketplace_hook',
  'ludy_finance.marketplace_hook_notice',
  // #12907 (Wave 25-1 #12908, Step 0): live payment collection webhook hook key (only the SHA-256 of 128 random bits, never the key) and transient signed notices waiting for worker HMAC-SHA512 verification
  // (deleted on claim and by 10-minute sweep): reached only by definers, RLS enabled, zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_finance.payment_collection_hook',
  'ludy_finance.payment_collection_webhook_notice',
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): supplier batch payout webhook hook key (only the SHA-256 of 128 random bits, never the key) and transient signed notices waiting for worker
  // HMAC-SHA512 verification (deleted on claim and by 10-minute sweep): reached only by definers, RLS enabled, zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_finance.disbursement_webhook_hook',
  'ludy_finance.disbursement_webhook_notice',
  // The sealed copy of a closed ads connection's token (W2-1, #2296): read only by the revoke worker through a definer.
  'ludy_ads.ad_token_seal',
  // #13108 (Wave J1, Step 0): definer-only CredentialBroker-sealed API token envelope per outbound Ad Conversions API destination (Meta CAPI, Google Offline, TikTok Events): reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_ads.conversion_destination_secret',
  // #9548: definer-only CredentialBroker-sealed API key envelope per BYO CRM enrichment connector: reached only by definers, RLS enabled, zero login role grants.
  'ludy_crm.enrichment_connector_secret',
  // #13111 (Wave J4, Step 0): definer-only CredentialBroker-sealed Gmail and Microsoft 365 OAuth token envelope per sales rep mailbox connection: reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_crm.rep_mailbox_credential',
  // #10368 (External Email API v1 Slice 1, Step 0): atomic per-org per-UTC-day transactional API send counter (definer-only, RLS enabled, zero login role grants). Lands before its table (PENDING_TABLES).
  'ludy_email.api_daily_usage',
  // #540 (Email E3): the sealed DKIM private key of a sender domain, one per domain: reached only by the dkim_key_put definer, RLS enabled, no login role grant.
  'ludy_email.dkim_key',
  // #542 (Email E5): single-use hashed double opt-in confirmation token (token_sha256 only): reached only by definers, RLS enabled, no login role grant. Lands before its table (PENDING_TABLES).
  'ludy_email.opt_in_token',
  // #11940 (Step 0): definer-only CredentialBroker-sealed BYO email provider secret envelope and org-bound inbound delivery event staging queue:
  // reached only by definers, RLS enabled, zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_email.provider_account_secret',
  'ludy_email.provider_event_pending',
  // #543 (Email E6): hashed unsubscribe token revocation markers (token_sha256 only): reached only by definers, RLS enabled, no login role grant. Lands before its table (PENDING_TABLES).
  'ludy_email.unsubscribe_revocation',
  // #10370 (External Email API v1.1 Slice 3, Step 0): outbound webhook endpoints with broker-sealed HMAC secrets (secret_envelope) and PII-minimal delivery logs:
  // reached only by definers, RLS enabled, zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_email.webhook_delivery',
  'ludy_email.webhook_endpoint',
  // #10094 (Stage 38B, Step 0): per-branch/org 32-byte HMAC secret for rotating attendance QR (lqr1.*) and salted-scrypt employee kiosk PIN credentials:
  // reached only by definers with RLS enabled and zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_hr.branch_qr_secret',
  // #7123 / #7126 (Stage 15 HR): sealed Telegram/Slack webhook target envelope for HR chat notifications: reached only by definers, RLS enabled, no login role grant. Its table landed in Stage 15, which removed it from PENDING_TABLES.
  'ludy_hr.chat_channel_target',
  'ludy_hr.employee_kiosk_pin',
  // #5425 (Stage 8D): per-survey HMAC participation marks, anonymous pulse eNPS responses, and per-survey HMAC secrets:
  // reached only by definers with RLS enabled and zero login role grants. Their tables landed in #5425, which removed them from PENDING_TABLES.
  'ludy_hr.pulse_participation',
  'ludy_hr.pulse_response',
  'ludy_hr.pulse_survey_secret',
  // #2975: the grant an owner or admin gave an MCP client (ADR-0051, ADR-0032): one org, the consenting user, a client, the scope `ludy.read`, R0. Definer-only, no login role grant.
  'ludy_kernel.agent_grant',
  // #3024: the wake-up receiver and sealed secret of an MCP grant (ADR-0051 decision 4): reached only by definers, no login role grant.
  'ludy_kernel.agent_grant_wake',
  // #3024: the deliveries of a grant's wake-up (ids, dates and amounts only) and the signal keys already sent for it: reached only by definers, no login role grant. Land before their tables (PENDING_TABLES).
  'ludy_kernel.agent_wake_delivery',
  'ludy_kernel.agent_wake_signal_seen',
  // #10368 (Unified org API keys, Step 0): scoped org API keys storing SHA-256 key hashes only (key_sha256): reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_kernel.api_key',
  'ludy_kernel.auth_session_org',
  'ludy_kernel.calendar_credential',
  // #7291 (step 0): the hand-off queue of gateway agents still to be ended once an org's entitlement row is purged (an agent id only, no personal data): reached only by worker definers, RLS enabled, zero login role grants.
  'ludy_kernel.coworker_agent_end',
  // #7659 (step 0): the retry state of the org provisioning sweep (a try count and the next try time per org, no personal data): reached only by worker definers, RLS enabled, zero login role grants.
  'ludy_kernel.coworker_provision_retry',
  'ludy_kernel.credential',
  // #3173 (meetings integrations C1): the sealed tokens of a member's meeting platform connection: reached only by definers, no login role grant.
  'ludy_kernel.meeting_platform_credential',
  // #2582: one-time PKCE authorization codes for the Ludy extension. Definer-only, no login role grant.
  'ludy_kernel.extension_auth_code',
  // #2582: scoped extension tokens (one org, one member, 90 days, hashed). Definer-only, no login role grant.
  'ludy_kernel.extension_token',
  // #11758 (Pillar 3 External MCP Connectors, Step 0): definer-only CredentialBroker-sealed bearer/OAuth token envelope per external MCP server: reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_kernel.external_mcp_server_secret',
  'ludy_kernel.native_push_sent',
  'ludy_kernel.oauth_state',
  'ludy_kernel.inbound_drop',
  'ludy_kernel.outbox_archive',
  // #3310 (ADR-0053, C3b): the ids of events that wait while an app is off: reached only by definers of the worker, RLS enabled, no login role grant.
  'ludy_kernel.outbox_held',
  'ludy_kernel.outbox_pending',
  'ludy_kernel.refusal_tally',
  // The wrapped data key of one person as an org knows them (ADR-0017, #2640): definer-only, like ludy_kernel.credential.
  'ludy_kernel.subject_key',
  // #12307 (Wave E5, Step 0): definer-only website live chat visitor sessions storing SHA-256 token hashes only (token_sha256):
  // reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_kernel.web_chat_session',
  // #13355 / #13495 (Ludy Mail Phase 2 Step 0b, ADR-0071): definer-only CredentialBroker-sealed 2048-bit RSA DKIM private key envelope per hosted custom domain:
  // reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_mail.hosted_dkim_key',
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): definer-only CredentialBroker-sealed Gmail/Outlook OAuth and IMAP/SMTP credential envelope per mailbox:
  // reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_mail.mailbox_credential',
  // The wrapped data key of a meeting's media (ADR-0047 point 4): definer-only, no login role grant.
  'ludy_meetings.media_key',
  // #6080 (L4b-2, ADR-0052): the session of a meeting bot and the SHA-256 of its capture grant (never the grant): reached only by definers, RLS enabled, no login role grant. Its table landed in #6089, which removed it from PENDING_TABLES.
  'ludy_meetings.bot_session',
  // #3164 (meetings integrations A6): a member's own webhook for the minutes they publish (address and sealed secret) and its deliveries, a body that is wiped when the delivery settles:
  // reached only by definers, no login role grant. Land before their tables (PENDING_TABLES).
  'ludy_meetings.hook_delivery',
  'ludy_meetings.member_hook',
  // #3168 (meetings integrations B4): the sealed address of an org's minutes channel (a Slack or Teams webhook), read out only by the worker, for a queued post, through a definer. No login role grant.
  'ludy_meetings.chat_channel_target',
  // #11757 (Messenger Pillar 2, Step 0): definer-only incoming webhooks (SHA-256 hook key & token hashes), outgoing webhook endpoints (broker-sealed HMAC secret envelopes), and metadata-only delivery logs:
  // reached only by definers, RLS enabled, zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_messenger.incoming_webhook',
  // #13802 (Slice 2 Step 0b): async BlobStore delete queue for Messenger attachments (mirroring ludy_projects.task_attachment_blob_cleanup),
  // reached only by definers, RLS enabled, FORCE RLS, agent_write_guard_install, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_messenger.message_attachment_blob_cleanup',
  'ludy_messenger.outgoing_webhook',
  'ludy_messenger.outgoing_webhook_delivery',
  // #3168: the message of a queued post to a minutes channel, kept only while the post is queued and deleted when it settles: reached only by definers, no login role grant.
  'ludy_meetings.chat_post_body',
  // #8344 (Wave 17A Slice 2, step 0b): short-lived hashed 6-digit email OTP challenges (otp_sha256, email_hash, attempts) for OTP-gated shared org note links (mirroring ADR-0062 portal_otp):
  // reached only by definers with RLS enabled and zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_notes.note_share_otp',
  // #10619 (Wave 34D Slice 1, step 0): short-lived hashed 6-digit email OTP challenges (otp_sha256, email_hash, attempts) for OTP-gated multi-page Wiki notebook share links (mirroring note_share_otp):
  // reached only by definers with RLS enabled and zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_notes.notebook_share_otp',
  // #5157 Step 0 / #5158 Slice 1 (Projects GitHub Integration, ADR-0060): idempotent sync delivery ledger
  // (carries RESTRICTIVE project_visibility alongside REVOKE ALL), per-connection webhook secret hashes, and
  // transient PAT raw webhook notice buffer (deleted on claim and by 10-minute keeping sweep). Definer-only with RLS
  // enabled and zero login role grants; land before their tables (PENDING_TABLES). (github_webhook_pending is
  // orgless like conversation_inbound_pending, so it stays outside this org_id RLS matrix and is guarded by
  // agents.db.test.ts plus its Slice 1 orgless definer invariant.)
  'ludy_projects.github_sync_delivery',
  'ludy_projects.github_webhook_hook',
  'ludy_projects.github_webhook_notice',
  // #2603 / #5892 Step 0 / #5894 Slice 2 (Projects Client Portals, ADR-0062): short-lived hashed email OTP challenges (otp_sha256, email_hash, attempts):
  // reached only by definers with RLS enabled and zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_projects.portal_otp',
  // #4398 / #4399 (Projects Public Roadmap, ADR-0057): short-lived hashed email OTP challenges (otp_sha256, rate counters) and sealed subscriber emails (preserving roadmap_vote anonymity):
  // reached only by definers with RLS enabled and zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_projects.roadmap_otp',
  'ludy_projects.roadmap_subscriber',
  // #6290 / #6338 Step 0 / #6340 Slice 2 (Projects Software Core, ADR-0064): async BlobStore delete queue with zero login role grants,
  // RLS enabled, and agent_write_guard_install. Lands before its table (PENDING_TABLES).
  'ludy_projects.task_attachment_blob_cleanup',
  // #4438 / #4441 (eSign Slice 5c): scoped org API keys storing SHA-256 key hashes only (key_sha256):
  // reached only by definers with RLS enabled and zero login role grants. Its table landed in #4441, which removed it from PENDING_TABLES.
  'ludy_sign.api_key',
  // #3510 (eSign Slice 2): org-level encrypted CA provider credentials (secret_envelope):
  // reached only by definers with RLS enabled and zero login role grants. Land before its table (PENDING_TABLES).
  'ludy_sign.ca_connection',
  // #12482 / #12483 (eSign Wave 43-CA Step 0): per-member personal Remote Signing CA credentials (secret_envelope,
  // owner_user_id author-only): reached only by definers with RLS enabled and zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_sign.member_ca_connection',
  // #3330 / #3323 (eSign): single-use hashed access tokens (token_sha256) and short-lived email OTP hashes (otp_sha256):
  // reached only by definers with RLS enabled and zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_sign.signing_otp',
  'ludy_sign.signing_token',
  // #3510 (eSign Slice 2): hashed template direct link capability tokens (token_sha256):
  // reached only by definers with RLS enabled and zero login role grants. Land before its table (PENDING_TABLES).
  'ludy_sign.template_direct_link',
  // #4438 / #4440 (eSign Slice 5b): outbound webhook endpoints with broker-sealed HMAC secrets (secret_envelope) and safe-metadata delivery logs:
  // reached only by definers with RLS enabled and zero login role grants. Land before their tables (PENDING_TABLES).
  'ludy_sign.webhook',
  'ludy_sign.webhook_delivery',
  // #13453 (Social external REST API v1, step 0): scoped org API keys storing SHA-256 key hashes only (key_sha256):
  // reached only by definers with RLS enabled and zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_social.api_key',
  'ludy_social.chat_alert_target',
  // #12258 (Step 0): definer-only tombstone/reservation table preserving once-published landing page slugs across deletion and rename:
  // reached only by trigger/definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_social.landing_page_slug_tombstone',
  // #9894 (Step 0): definer-only CredentialBroker-sealed HMAC signing secret envelope per BYO social listening webhook source: reached only by definers, RLS enabled, zero login role grants. Lands before its table (PENDING_TABLES).
  'ludy_social.listening_source_secret',
]);
// Tables whose row factory (and MACHINERY entry, for definer-only tables) lands on main before the table itself. CI
// runs main's copy of this file on the PR that adds a table with org_id, so the factory has to be on main first;
// until the table exists, neither its factory nor its MACHINERY entry is stale. Remove an entry once its table is on
// main. One table per line, sorted, with a trailing comma, so PRs adding different tables touch different lines.
const PENDING_TABLES = new Set<string>([
  // #6735 Step 0 -> Step 1 (Ads slice D): ludy_ads.ad_invoice graduated to active RLS checks.
  // #2474 Step 0 (#9752) -> Step 1: ludy_ads.ad_style_profile graduated to active RLS checks.
  // #13108 (Wave J1, graduated from Step 0 #13117): ludy_ads.conversion_destination, ludy_ads.conversion_destination_secret (MACHINERY), ludy_ads.conversion_event_log, and ludy_ads.party_conversion_consent graduated to active RLS checks.
  // #13209 (Wave K4, graduated from Step 0 #13223): ludy_ads.ad_autopilot_action and ludy_ads.ad_autopilot_policy graduated to active RLS checks.
  // #13207 (Wave K2, graduated from Step 0 #13214): ludy_ads.ad_creative_asset and ludy_ads.ad_creative_request graduated to active RLS checks.
  // #9060 Step 0 (#9062) -> Step 1 (Analytics V1 Wave 1 Slice 1): ludy_analytics.anomaly_alert, cohort_retention_daily, data_source, metric_daily, query_usage_daily, and saved_view graduated to active RLS checks.
  // #9084 Step 0 -> Step 1: ludy_crm.quote_preset graduated to active RLS checks.
  // #8178 Step 0 -> Step 1 (Zalo ZNS order notices): ludy_crm.order_zns_template and ludy_crm.party_zns_consent graduated to active RLS checks.
  // #9550 Step 0 (#9555) -> Step 1: ludy_crm.activity_log graduated to active RLS checks.
  // #9552 Step 0 (#9611) -> Step 1: ludy_crm.company_dossier graduated to active RLS checks.
  // #9313 Step 0 -> Step 1: ludy_crm.dy_action_bundle graduated to active RLS checks.
  // #9548 Step 0 (#9557) -> Step 1: ludy_crm.enrichment_connector, ludy_crm.enrichment_connector_secret, and ludy_crm.enrichment_external_proposal graduated to active RLS checks.
  // #9546 Step 0 (#9554) -> Step 1: ludy_crm.enrichment_run and ludy_crm.enrichment_schedule graduated to active RLS checks.
  // #9551 Step 0 (#9607) -> Step 1 (Slice 2): ludy_crm.party_profile and ludy_crm.sales_target graduated to active RLS checks.
  // #9314 Step 0 (#9697) -> Step 1: ludy_crm.rep_style_profile graduated to active RLS checks.
  // #9751 Step 0 (#9754) -> Step 1: ludy_crm.pre_meeting_brief graduated to active RLS checks.
  // #9795 Step 0 (#9801) -> Step 1 (WhatsApp Business outbound templates): ludy_crm.party_whatsapp_consent, ludy_crm.whatsapp_template, ludy_crm.whatsapp_template_config, and ludy_crm.whatsapp_template_send graduated to active RLS checks.
  // #9188 Step 0 (#9944) -> Step 1: ludy_crm.deal_stage_history graduated to active RLS and APPEND_ONLY checks.
  // #10368 (External Email API v1 Slice 1, graduated from Step 0 #10378): ludy_email.api_daily_usage graduated to active MACHINERY RLS checks.
  // #11938 Step 0 -> Step 1: ludy_crm.pipeline graduated to active RLS checks.
  // #12122 (Wave D2, graduated from Step 0 #12140): ludy_crm.custom_field_definition and ludy_crm.custom_field_value graduated to active RLS checks.
  // #12304 (Wave E2, graduated from Step 0 #12317): ludy_crm.retainer and ludy_crm.retainer_cycle graduated to active RLS checks.
  // #12303 (Wave E1, graduated from Step 0 #12323): ludy_crm.sales_order_link graduated to active RLS checks.
  // #12390 (Wave F4, graduated from Step 0 #12398): ludy_crm.attribution_touch graduated to active RLS checks.
  // #12389 (Wave F3, graduated from Step 0 #12399): ludy_crm.customer_portal_link graduated to active RLS checks.
  // #12391 (Wave F5, graduated from Step 0 #12405): ludy_crm.loyalty_tier and ludy_crm.party_loyalty graduated to active RLS checks.
  // #12387 (Wave F1, graduated from Step 0 #12397): ludy_crm.promo_code and ludy_crm.promo_redemption graduated to active RLS checks.
  // #12506 (Wave G2, graduated from Step 0 #12528): ludy_crm.service_pack_template, ludy_crm.customer_service_pack, and append-only ludy_crm.session_credit_ledger graduated to active RLS checks.
  // #12508 (Wave G4, graduated from Step 0 #12532): ludy_crm.customer_feedback graduated to active RLS checks.
  // #12507 (Wave G3, graduated from Step 0 #12529): ludy_crm.customer_referral_code, ludy_crm.referral_conversion, and ludy_crm.referral_program graduated to active RLS checks.
  // #12509 (Wave G5, graduated from Step 0 #12527): ludy_crm.item_bundle, ludy_crm.item_bundle_line, ludy_crm.price_list, and ludy_crm.price_list_item graduated to active RLS checks.
  // #12628 (Wave H2, graduated from Step 0 #12646): ludy_crm.group_session and ludy_crm.group_session_registration graduated to active RLS checks.
  // #12629 (Wave H3, graduated from Step 0 #12638): ludy_crm.gift_card and append-only ludy_crm.gift_card_ledger graduated to active RLS checks.
  // #12631 (Wave H5, graduated from Step 0 #12635): ludy_crm.order_return_claim graduated to active RLS checks.
  // #12627 (Wave H1, graduated from Step 0 #12639): ludy_crm.quote_payment_milestone and ludy_crm.sales_order_payment_milestone graduated to active RLS checks.
  // #12847 (Wave I3, graduated from Step 0 #12853): ludy_crm.affiliate_partner and append-only ludy_crm.affiliate_commission_ledger graduated to active RLS checks.
  // #12846 (Wave I2, graduated from Step 0 #12856): ludy_crm.lifecycle_reminder graduated to active RLS checks.
  // #12849 (Wave I5, graduated from Step 0 #12884): ludy_crm.restock_waitlist graduated to active RLS checks.
  // #13109 (Wave J2, graduated from Step 0 #13115): ludy_crm.lead_score_rule and ludy_crm.lead_score_snapshot graduated to active RLS checks.
  // #13111 (Wave J4, graduated from Step 0 #13118): ludy_crm.rep_mailbox_connection, definer-only ludy_crm.rep_mailbox_credential (MACHINERY), ludy_crm.rep_mailbox_message, and ludy_crm.rep_mailbox_proposal graduated to active RLS checks.
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): ludy_crm.help_article, ludy_crm.help_center_settings, and ludy_crm.help_collection graduated to active RLS checks.
  // #13308 (Help Center Slice 3, graduated from Step 0 #13342): ludy_crm.help_center_inquiry graduated to active RLS checks.
  // #542 (Email E5, step 1): append-only consent ledger, MACHINERY opt_in_token, hosted signup forms, and topic subscriptions.
  'ludy_email.consent_event',
  // #13110 (Wave J3 Step 0): multi-branch customer journey builder definitions, enrollments, and NO_UPDATE step logs. Lands before its migration.
  // #13110 Step 0: graduated in Step 1 feature PR (20270610110000_ludy_email_customer_journeys.sql).
  'ludy_email.opt_in_token',
  // #11940 (Wave C5b, graduated from Step 0 #11996): ludy_email.provider_account, ludy_email.provider_account_secret (MACHINERY), and ludy_email.provider_event_pending (MACHINERY) graduated to active RLS checks.
  'ludy_email.signup_form',
  'ludy_email.subscription',
  // #541 (Email E4, step 1 of 2): email block templates and immutable published template versions (org_id, apply_tenant_rls).
  'ludy_email.template',
  'ludy_email.template_version',
  // #542 (Email E5, step 1): subscription topics.
  'ludy_email.topic',
  // #12946 (Wave 26-1, graduated from Step 0 #12945): ludy_finance.disbursement_{batch,batch_item,limit_policy,webhook_event,webhook_hook,webhook_notice} graduated to active RLS checks.
  // #10370 (External Email API v1.1 Slice 3, graduated from Step 0 #10573): ludy_email.webhook_delivery and ludy_email.webhook_endpoint graduated to active MACHINERY RLS checks.
  // #9888 (Wave 5B-1, Step 0 #9895 -> Slice 1): ludy_finance.balance_confirmation_request graduated to active RLS checks.
  // #9532 (Tingee payment collection & VA foundation, Step 1 graduated from Step 0 #9613): ludy_finance.payment_collection_intent, ludy_finance.payment_collection_webhook_event, and ludy_finance.virtual_account_assignment graduated to active RLS checks.
  // #9174 -> Step 1: ludy_finance.ad_invoice_posting graduated to active RLS checks.
  // #13357 (Wave 30-2, graduated from Step 0 #13360): ludy_finance.cost_object_target graduated to active RLS checks.
  // #9414 / #9415 (Wave 4B Step 0): Document requests and items.
  // 'ludy_finance.document_request',
  // 'ludy_finance.document_request_item',
  // #8168: ludy_finance.bank_line_voucher_link graduated to active RLS checks.
  // #7918 -> #7929 (Wave 65a, step 1; Refs #7892): ludy_finance.expense_budget, ludy_finance.recurring_expense_generation, and ludy_finance.recurring_expense_template graduated to active RLS checks.
  // #7986 -> #7990 (Wave 66c, step 1; Refs #7895): ludy_finance.export_template graduated to active RLS checks.
  // #8579 -> #8573 (FCT-1, step 1; Refs #8572): ludy_finance.fct_assessment graduated to active RLS checks.
  // #7986 / #7989 (Wave 66a; Refs #7895): ludy_finance.intake_batch, ludy_finance.intake_classification_rule, and ludy_finance.intake_item graduated to active RLS checks.
  // #7981 / #7985 (Wave 63b; Refs #7890): ludy_finance.payment_reminder_log graduated to active RLS checks in Step 1.
  // #8732 (Upgrade 3 Slice 1/3, step 1; Refs #8572): ludy_finance.owner_tax_confirmation and ludy_finance.period_carry_forward graduated to active RLS checks in Step 1.
  // #7360 (Marketplace stock write-back, Build 14e-1; Refs #2525): marketplace_stock_listing, marketplace_stock_push_batch, and marketplace_stock_push_item graduated to active RLS checks in Step 1.
  // #8905 (TT58-1, step 1; Refs #8461): ludy_finance.micro_enterprise_profile graduated to active RLS checks in Step 1.
  // #10102 (Wave 5C-B1, Step 0 #10109 -> Slice 1; Refs #10099): ludy_finance.employee_advance, ludy_finance.expense_claim, and ludy_finance.expense_claim_line graduated to active RLS checks.
  // #10100 (Wave 5C-A1, Step 1; Refs #10099): ludy_finance.recurring_sales_invoice and ludy_finance.recurring_sales_invoice_run graduated to active RLS checks in Step 1.
  // #11699 (Accounting Partner Connect Slice 1, graduated from Step 0 #11706, ADR-0070): ludy_finance.partner_access_audit graduated to active APPEND_ONLY RLS checks.
  // #12904 (Wave 25-5): ludy_finance.recurring_invoice_template and ludy_finance.recurring_invoice_generation graduated to active RLS checks.
  // #12905 (Wave 25-6): ludy_finance.period_review_query and ludy_finance.period_review_signoff graduated to active RLS checks.
  // #12908 (Wave 25-1, graduated from Step 0 #12907): ludy_finance.payment_collection_hook and ludy_finance.payment_collection_webhook_notice graduated to active MACHINERY checks.
  // #13375 (Wave 31-2, graduated from Step 0 #13382): ludy_finance.expense_categorization_rule graduated to active RLS checks.
  // #13401 (Wave 32-3, Step 0 #13430 -> Step 1): ludy_finance.misa_master_catalog graduated to active RLS checks.
  // #7039 (Stock costing methods, Build 14a, step 0; Refs #2525): per-entity fiscal-year costing policy and append-only FIFO closing layers. Lands before their tables.
  'ludy_finance.stock_costing_policy',
  // #7042 (Optional lot and expiry tracking, Build 14d; Refs #2525): ludy_finance.stock_lot graduated to active RLS checks in Step 1.
  'ludy_finance.stock_period_layer',
  // #7041 (Inter-warehouse transfers, Build 14c; Refs #2525): ludy_finance.stock_transfer and ludy_finance.stock_transfer_line graduated to active RLS checks in Step 1.
  // #7040 (Multiple warehouses, Build 14b; Refs #2525): ludy_finance.stock_warehouse graduated to active RLS checks in Step 1.
  // #7930 (Wave 64b, step 1; Refs #7891): ludy_finance.tax_filing_receipt graduated to active RLS checks in Step 1.
  // #8645 (Upgrade 2 Slice 2/3, step 1; Refs #8572): ludy_finance.tax_risk_explanation graduated to active RLS checks in Step 1.
  // Stage 39A HR (#10359, Step 0 #10367 -> S39A-1): ludy_hr.attendance_bonus_policy and ludy_hr.payroll_branch_allocation graduated to active RLS checks in S39A-1.
  // Stage 39B HR (#10650, Step 0 #10671 -> S39B-1): ludy_hr.staff_expense_claim and ludy_hr.staff_expense_policy graduated to active RLS checks in S39B-1.
  // Stage 39C HR (#10855, Step 0 #10864 -> S39C-1): ludy_hr.commission_plan and ludy_hr.commission_statement_line graduated to active RLS checks in S39C-1.
  // Stage 39D HR (#11135, Step 0 #11143 -> S39D-1): ludy_hr.headcount_budget_line and ludy_hr.payroll_budget_plan graduated to active RLS checks in S39D-1.
  // Stage 40 HR (#11624, Step 0 #11639 -> S40-1): ludy_hr.global_deduction_rule graduated to active RLS checks in S40-1.
  // Stage 43 HR (#12517, Step 0 -> #12518 S43-1): ludy_hr.employee_lifecycle_change graduated to active RLS checks in #12522 (S43-5).
  // #13685 (Wave 36-3, Step 0): ludy_hr.employee_journey_item onboarding Day 1-90 & exit checklist items. Land before its migration.
  'ludy_hr.employee_journey_item',
  // #10094 (Stage 38B, S38B-1): branch_qr_secret, employee_kiosk_pin, kiosk_device, and kiosk_offline_punch graduated to active RLS checks.
  // Stage 38A HR (#9861, #9869): shift_staffing_target and work_location graduated to active RLS checks in S38A-1.
  // Stage 19 HR (#8004, #8005): timesheet_confirmation and timesheet_period graduated to active RLS checks in S19-1.
  // Stage 18 HR (#7863, #7864): shift_open_claim and shift_open_slot graduated to active RLS checks in S18-1.
  // Stage 17 HR (#7793, #7795): preboarding_invite graduated to active RLS checks in S17-2.
  // Stage 16 HR (#7405, #7406): contractor, contractor_commitment, and contractor_payout are graduated to active RLS checks.
  // Stage 15 HR (#7123, #7126): chat_channel, chat_channel_target, chat_delivery, and member_chat_link are graduated to active RLS checks.
  // Stage 13 HR (#6740, #6741, #6742): all three Stage 13 features (BHXH C12 reconcile #6741, PIT finalization #6742, and 3-step SME performance appraisal #6740) are graduated to active RLS checks.
  // Stage 12 HR (#6670, #6671, #6672, #6673 promoted): #6671 (approval_delegation) landed in 20270504110000 alongside 12A/12C/12D and is covered by active RLS checks.
  // #7279 (per-call AI ledger): ludy_kernel.ai_step graduated to active RLS checks (it stays in APPEND_ONLY).
  // #10368 (Unified org API keys, graduated from Step 0 #10378): ludy_kernel.api_key graduated to active MACHINERY RLS checks.
  // #12738 (Slice 1B, graduated from Step 0 #12987): ludy_kernel.ai_overage_event graduated to active RLS checks.
  // #13257 (Unified Calendar Slice 2, graduated from Step 0 #13260): ludy_kernel.calendar_event_attendee graduated to active RLS checks.
  // #13441 (AI Coworker Employee Profile Slice 1b, graduated from Step 0 #13432): ludy_kernel.agent_playbook graduated to active RLS checks.
  // #13408 (Ludy Flows Slice 1b, graduated from Step 0 #13386; Refs #13365): ludy_kernel.automation_flow, automation_flow_emitted_event, automation_flow_run, and automation_flow_step_run graduated to active RLS checks.
  // #542 (Email E5, step 1): kernel contact points (kind email, value_norm not unique, source_trust, verified_at) backfilled from party.email.
  'ludy_kernel.contact_point',
  // #13812 (graduated from Step 0 #13839): ludy_kernel.conversation_outbound_staging graduated to active RLS checks.
  // #13588 (Vy Workspace v2 Slice 4, graduated from Step 0 #13589 -> Step 1; Refs #13271): ludy_kernel.member_vy_channel graduated to active RLS checks (own_member_vy_channel).
  // #13418 (Vy Routines Slice 1 Step 1, graduated from Step 0 #13385 / #13397, Refs #13366): ludy_kernel.vy_routine, ludy_kernel.vy_routine_run, and ludy_kernel.vy_routine_run_proposal graduated to active RLS checks.
  // #13278 (Vy Workspace v2 Slice 2, graduated from Step 0 #13281 -> Step 1): ludy_kernel.vy_activity_step graduated to active RLS checks.
  // #12738 (Slice 1E, graduated from Step 0 #13157): ludy_kernel.org_storage_reservation graduated to active RLS checks.
  // #13114 (Vy chat attachments, graduated from Step 0 #13124 -> Slice 1b): ludy_kernel.member_coworker_attachment graduated to active RLS checks (own_member_coworker_attachment).
  // #12124 (Wave D4, Step 0 #12133 -> Step 1): ludy_kernel.conversation_routing_cursor and ludy_kernel.conversation_routing_rule graduated to active RLS checks.
  // #12845 (Wave I1, Step 0 #12857 -> Step 1): ludy_kernel.conversation_comment_log, conversation_comment_opt_out, conversation_comment_rule, and conversation_comment_suggestion graduated to active RLS checks.
  // #12306 (Wave E4, Step 0 #12319 -> Step 1): ludy_kernel.conversation_faq_hit, ludy_kernel.conversation_faq_rule, and ludy_kernel.conversation_faq_suggestion graduated to active RLS checks.
  // #12307 (Wave E5, graduated from Step 0 #12324): ludy_kernel.web_chat_session (MACHINERY) and ludy_kernel.web_chat_widget graduated to active RLS checks.
  // #12196 (Phase A2, Step 0 #12197 -> Step 1): ludy_kernel.member_nav_prefs graduated to active RLS checks.
  // #11758 (Pillar 3 External MCP Connectors, graduated from Step 0 #11796): external_mcp_action_proposal, external_mcp_server, external_mcp_server_secret (MACHINERY), and external_mcp_tool graduated to active RLS checks.
  // #11699 (Accounting Partner Connect Slice 1, graduated from Step 0 #11706, ADR-0070): ludy_kernel.partner_grant graduated to active RLS checks.
  // #8183 (Zalo OA share-info card, Step 1 graduated from Step 0 #8313): ludy_kernel.contact_share_consent graduated to active RLS checks.
  // #8182 (Zalo OA follower broadcast, Step 1 graduated from Step 0 #8304): ludy_kernel.zalo_broadcast, ludy_kernel.zalo_broadcast_config, and ludy_kernel.zalo_broadcast_opt_out graduated to active RLS checks.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404, ADR-0071): all 9 ludy_mail.* tables (8 tenant tables + definer-only mailbox_credential MACHINERY) graduated to active RLS checks.
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495, ADR-0071): ludy_mail.hosted_domain and definer-only ludy_mail.hosted_dkim_key (MACHINERY) graduated to active RLS checks.
  // #13943 (graduated from Step 0 #14259): ludy_mail.imap_duplicate_uid graduated to active RLS checks.
  // #5073 / #5080 (ADR-0049 #5108): short-lived 36h prep lines for opted-in members, strict user + member_briefing RLS.
  'ludy_meetings.morning_brief_lines',
  // #13619 (Epic #13392 Slice 3, graduated from Step 0 #13629, ADR-0049): ludy_meetings.summary_mail_preview and ludy_meetings.summary_mail_setting graduated to active RLS checks.
  // #9580 (Phase 2A Ludy Messenger core, step 0 #9581 -> step 1; Refs #9274): ludy_messenger.channel, channel_member, message, message_reaction, and read_cursor graduated to active RLS checks.
  // #11757 (Messenger Pillar 2, graduated from Step 0 #11777): ludy_messenger.incoming_webhook, outgoing_webhook, and outgoing_webhook_delivery graduated to active MACHINERY RLS checks.
  // #13802 (Slice 2, graduated from Step 0 #13890 and Step 0b #13892): ludy_messenger.message_attachment and ludy_messenger.message_attachment_blob_cleanup graduated to active RLS checks.
  // #7656 (the metadata of a member's own notes): ludy_notes.note_meta graduated to active RLS checks.
  // #8344 (Wave 17A Slice 2, step 0 -> Slice 2): ludy_notes.note_share_link and ludy_notes.note_share_otp graduated to active RLS checks.
  // #6748 / #6749 Step 0 -> #6752 (Wave 14A Slice 3, ADR-0067): ludy_notes.todo_feed graduated to active RLS checks.
  // #8350 (Wave 17C Slice 2, ADR-0037): ludy_notes.todo_filter graduated to active RLS checks.
  // #8775 -> #8778 (Wave 19B Step 0 -> Slice 2, Refs #8774): ludy_notes.note_comment and ludy_notes.note_read_ack graduated to active RLS checks.
  // #10619 (Wave 34D Slice 1, step 0 -> Main S1): ludy_notes.notebook_share_link, ludy_notes.notebook_share_otp, ludy_notes.sop_onboarding_pack, ludy_notes.sop_onboarding_pack_item, and ludy_notes.sop_onboarding_assignment graduated to active RLS checks.
  // #6617 / #6618 Step 0 (Projects Pro Wave 13, ADR-0066): Slice 1 (#6619) landed project_goal and project_goal_link;
  // Slice 2 (#6620) landed project_custom_field and project_task_field_value;
  // Slice 3 (#6621) graduated project_automation_proposal, project_automation_rule, and project_automation_run.
  // #7715 / #7716 Step 0 (Projects Comms Wave 15G): Slice 1 (#7717) graduated project_comms_channel, project_comms_message,
  // project_comms_read, and project_comms_thread under #2604 project_visibility and briefing_sealed_closed.
  // #8340 (Wave 17D Slice 2): ludy_projects.project_comms_attachment and ludy_projects.project_comms_bookmark graduated to active RLS checks.
  // #8342 (Wave 17F Slice 1): ludy_projects.project_intake_form graduated into active RLS checks.
  // #9409 (Wave 23 Slice 2): ludy_projects.project_calendar_feed graduated to active RLS checks.
  // #9476 Step 0 (#9484) -> Slice 1 (Refs #9475): ludy_projects.project_meta_field and ludy_projects.project_meta_field_value graduated to active RLS checks.
  // #9539 Step 0 (#9544) -> Slice 1 (Refs #9538): ludy_projects.project_expense graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed.
  // #10093 Step 0 (#10112) -> Slice 1 (Wave 31C): ludy_projects.project_handover_pack graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed.
  // #10092 Step 0 (#10110) -> Slice 1: ludy_projects.sop_playbook and ludy_projects.sop_playbook_run graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed.
  // #10250 Step 0 (#10264) -> Slice 1 (Wave 32B): ludy_projects.portal_document_request graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed + tainted = true.
  // #10401 Step 0 (#10407) -> Slice 1 (Wave 33B): ludy_projects.project_change_order graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed + tainted = true.
  // #10803 Step 0 (#10807) -> Slice 1 (Wave 35A): ludy_projects.portal_csat_rating graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed + tainted = true.
  // #11031 Step 0 (#10977) -> Slice 1 (Wave 36A): ludy_projects.project_work_order, project_work_order_attachment, and project_work_order_submission graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #11180 Step 0 (#11199) -> Slice 1 (Wave 36B): ludy_projects.portal_messaging_settings, portal_notification, and portal_zns_consent graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + owner/admin write + briefing_sealed_closed.
  // #11385 Step 0 (#11384) -> Slice 1 (Wave 36C): ludy_projects.project_cash_advance, project_cash_advance_settlement, project_material_issue, and project_material_return graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #11763 Step 0 (#11746) -> Slice 1 (Wave 37A): ludy_projects.project_budget_line graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #11829 Step 0 (#11799) -> Slice 1 (Wave 37C): ludy_projects.project_snag and ludy_projects.project_warranty graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed (plus project_owner_write_allowed on project_warranty).
  // #12078 Step 0 (#12051) -> Slice 1 (Wave 38A): ludy_projects.project_deliverable_proof, project_deliverable_proof_revision, and project_deliverable_proof_pin graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed.
  // #12328 Step 0 (#12301) -> Slice 1 (Wave 39B): ludy_projects.project_site_log and project_site_log_photo graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed.
  // #12415 Step 0 (#12380) -> Slice 1 (Wave 40B): ludy_projects.project_subcontract and project_subcontract_cert graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #12551 Step 0 (#12510) -> Slice 1 (Wave 41B): ludy_projects.project_material_receipt graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #12670 Step 0 (#12626) -> Slice 1 (Wave 42B): ludy_projects.project_punch_items, project_punch_item_photos, and project_handovers graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed (plus project_owner_write_allowed on project_handovers).
  // #12912 Step 0 (#12883) -> Slice 1 (Wave 43B): ludy_projects.project_equipment_assets, project_equipment_checkouts, and project_equipment_photos graduated to active RLS checks under user/system read + briefing_sealed_closed (plus #2604 project_visibility on checkouts and photos).
  // #13028 Step 0 (#13006) -> Slice 1 (Wave 44B): ludy_projects.project_drawings and project_drawing_revisions graduated to active RLS checks under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed.
  // #13145 Step 0 (#13133) -> Slice 1 (Wave 45B): ludy_projects.project_rfi_submittal and project_rfi_submittal_entry graduated to active RLS checks under #2604 project_visibility + user/system read + briefing_sealed_closed (entry table is APPEND_ONLY).
  // #6296 (eSign Slice 8a, step 1 of 2): bulk send batch header and per-recipient fan-out rows for bulk send from one template. Lands before their tables.
  'ludy_sign.bulk_send',
  'ludy_sign.bulk_send_recipient',
  // #12482 Step 0 -> #12483 (eSign Wave 43-CA Step 1): ludy_sign.member_ca_connection graduated to active MACHINERY RLS checks.
  // #13039 Step 0 -> Step 1 (eSign Wave 54A Slice 189): ludy_sign.envelope_post_seal_state graduated to active RLS checks.
  // #11871 Step 0 -> Step 1 (eSign Wave 38B Slice 108): ludy_sign.envelope_change_request graduated to active RLS checks.
  // #11262 (eSign Wave 37 Step 0 -> 37A-2): opt-in external template catalog sources. Lands before its table.
  // #11262 Step 0 -> #11285 (eSign Wave 37C Slice 105): ludy_sign.signer_page_view graduated to active RLS checks.
  // #11262 Step 0 -> #11286 (eSign Wave 37D Slice 106): ludy_sign.org_seal_config graduated to active RLS checks.
  'ludy_sign.template_catalog_source',
  // #10246 Step 0 -> #10247 (eSign Wave 35B Slice 102, Gap A10): ludy_sign.messaging_delivery and ludy_sign.messaging_settings graduated to active RLS checks.
  // #9180 Step 0 -> #9230 (eSign Slice 95d, ADR-0069): ludy_sign.envelope_anchor_receipt graduated to active RLS checks.
  // #7721 Step 0 -> #7731 (eSign Slice 20; Refs #3318): ludy_sign.clause_snippet graduated to active RLS checks.
  // #7358 Step 0 -> #7353 (eSign Slice 15a; Refs #3318): ludy_sign.envelope_folder, ludy_sign.envelope_star, and ludy_sign.folder graduated to active RLS checks.
  // #7835 Step 0 -> #7840 (eSign Wave 4B Slice 30; Refs #3318): ludy_sign.envelope_installment graduated to active RLS checks.
  // #8318 Step 0 -> Step 1: ludy_social.occasion_off graduated to active RLS checks (NO_UPDATE: insert and delete only).
  // #9894 Step 0 (#10002) -> Slice 1: ludy_social.listening_item, ludy_social.listening_source, and ludy_social.listening_source_secret graduated to active RLS checks.
  // #12123 (Wave D3, Step 0): one-page campaign landing pages (/p/<slug>) and PII-free submission consent/attribution linkage. Land before their tables.
  // #12504 (Wave G1, graduated from Step 0 #12533): ludy_social.landing_page_catalog_item graduated to active RLS checks.
  // #12630 (Wave H4, graduated from Step 0 #12636): ludy_social.campaign_qr and ludy_social.campaign_qr_scan_daily graduated to active RLS checks.
  // #12848 (Wave I4, graduated from Step 0 #12854): ludy_social.marketing_campaign and ludy_social.marketing_campaign_item graduated to active RLS checks.
  // #13453 (Social external REST API v1, graduated from Step 0 #13462): ludy_social.api_key graduated to active MACHINERY RLS checks.
  // #12258 (Step 0): definer-only tombstone/reservation table preserving once-published landing page slugs across deletion and rename. Lands before its migration.
  'ludy_social.landing_page_slug_tombstone',
]);
// Tables whose rows belong to one member (ADR-0037, notes plan §3.6 and step N1): unlike saved_view and notification,
// the system context reads only what the value's predicate selects (over alias t, operators schema-qualified so a
// migration cannot skew this oracle through search_path) and writes none of its org's rows, since the worker reaches
// them only through named definers. For the system actor, the read control expects exactly those rows, by id, instead
// of every org A row (the factories seed a private row beside each probed one, so a system read of a private row
// fails it), and the own-org insert and update controls become two checks: the system's own write changes nothing,
// and the member context's same write succeeds, so the row and the assignment are well formed. The system deletes
// none of its org's rows either, and its no-WHERE update and delete sweeps change nothing. Every cross-org case stays as it is for every actor. The rest of the
// private-row behavior (other members, owners, viewers, agents) is tested in notes-private.db.test.ts (N2), not
// here. Sorted, one table per line.
// Tables the system context reads in part only, and writes as any other table (so not AUTHOR_ONLY): the SQL, over alias t, that
// picks the rows it reads. Sorted, one table per line.
// The only tables a factory may seed with triggers set aside (the member Vy agent and its run, whose guards need a member's own context).
const UNGUARDED_TABLES = new Set(['ludy_kernel.agent', 'ludy_kernel.ai_run']);
const SYSTEM_READS = new Map<string, string>([
  // A run of a member's own Vy (ADR-0049 decision 3) is read by that member alone; every other run is read as before.
  ['ludy_kernel.ai_run', `NOT EXISTS (SELECT 1 FROM ludy_kernel.agent a WHERE a.org_id OPERATOR(pg_catalog.=) t.org_id AND a.id OPERATOR(pg_catalog.=) t.agent_id AND a.kind OPERATOR(pg_catalog.=) 'member_vy')`],
]);
// The Vy of a member in member mode (ADR-0049 stage B, decision 2). It is an agent context with the member's rights, so the guard
// agent_write_guard refuses its write to every table outside ludy_kernel.member_vy_table's 'write' rows with AGENT_FORBIDDEN (42501)
// before row-level security answers, and on those rows too unless the row is its own run or result, which the factories' rows never are
// (member-vy-background.db.test.ts holds the cases of its own rows): the matrix expects exactly that denial for every write of it, and
// a table that stops being refused fails. The catalog itself is read from the database and compared to this list in the first test, so
// a new write table is a reviewed change here.
const MEMBER_VY_WRITES = ['ludy_kernel.ai_run', 'ludy_kernel.member_vy_result'];
const AGENT_FORBIDDEN = /^AGENT_FORBIDDEN$/;
// What the member-mode actor reads of org A's seeded rows, where that is not every row (the other actors read all of them). The value is
// the SQL over alias t, schema-qualified operators, that picks the rows, given the member's user id. Each entry is pinned: the actor must
// read exactly those rows (by id where the table has one), and an entry that selects every row fails as stale. A table not listed here is
// read in full, as the member reads it. Sorted after ai_run, one table per line, a reason on each.
const OPT_IN_MEETINGS_READ_TABLES = new Set<string>([
  'ludy_meetings.action_item',
  'ludy_meetings.calendar_agenda',
  'ludy_meetings.meeting',
  'ludy_meetings.meeting_link',
  'ludy_meetings.meeting_result',
]);
const MEMBER_VY_READS = new Map<string, (member: string) => string>([
  // A member's Vy runs are the member's alone (policy member_vy_read); every other run is read as by any member.
  [
    'ludy_kernel.ai_run',
    (m) =>
      `NOT EXISTS (SELECT 1 FROM ludy_kernel.agent a WHERE a.org_id OPERATOR(pg_catalog.=) t.org_id AND a.id OPERATOR(pg_catalog.=) t.agent_id AND a.kind OPERATOR(pg_catalog.=) 'member_vy' AND a.member_user_id OPERATOR(pg_catalog.<>) '${m}'::uuid)`,
  ],
  // The tables below are not in the catalog and are keyed to a user (ctx_user_id), which member mode does not have: it reads none of their rows.
  ['ludy_ads.ad_style_profile', () => 'false'], // Org ad-draft style preference profile for Uy (#2474): closed to member_vy via member_vy_sealed_closed; read in user, system, and non-member_vy agent contexts only.
  ['ludy_ads.conversion_destination', () => 'false'], // Outbound Ad Conversions API destinations (#13108); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_ads.conversion_event_log', () => 'false'], // Outbound Ad Conversions API hashed delivery log (#13108); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_crm.dy_action_bundle', () => 'false'], // Dy action bundles (#9313): closed to member_vy via member_vy_sealed_closed; read in user, system, and sealed mcp_engage_write contexts only.
  ['ludy_crm.enrichment_connector', () => 'false'], // CRM BYO external enrichment connectors (#9548); read in user and system contexts only, agent contexts read none.
  ['ludy_crm.enrichment_external_proposal', () => 'false'], // CRM external enrichment proposals (#9548); closed to member_vy via member_vy_sealed_closed and user/system-only SELECT.
  ['ludy_crm.party_attention_seen', () => 'false'], // A member's own attention acknowledgements (#4993); read in user context alone, an agent context reads none.
  ['ludy_crm.pre_meeting_brief', () => 'false'], // Wake-driven Dy pre-meeting brief drafts (#9751): closed to member_vy via member_vy_sealed_closed; read in user and system contexts only.
  ['ludy_crm.rep_mailbox_connection', () => 'false'], // Sales rep Gmail/Microsoft 365 mailbox connection (#13111): closed to member_vy via member_vy_sealed_closed; own rep in user context or system worker only.
  ['ludy_crm.rep_mailbox_message', () => 'false'], // Synced sales rep email messages (#13111): closed to member_vy via member_vy_sealed_closed; user (shared_with_crm or own rep) and system contexts only.
  ['ludy_crm.rep_mailbox_proposal', () => 'false'], // Dy next-step proposals extracted from synced sales emails (#13111): closed to member_vy via member_vy_sealed_closed; user (shared_with_crm or own rep) and system contexts only.
  ['ludy_crm.rep_style_profile', () => 'false'], // Per-rep Dy writing style profile (#9314): closed to member_vy via member_vy_sealed_closed; read by own rep, owner/admin, system, and company MCP grant only.
  ['ludy_email.campaign_approval', () => 'false'], // Human-only R2 campaign review decisions (#544); read and written in user context alone, an agent context reads none.
  ['ludy_email.provider_account', () => 'false'], // Per-org opt-in BYO email provider configuration (#11940); read by owner/admin in user context or system context only, agent contexts read none.
  ['ludy_hr.approval_delegation', () => 'false'], // HR (#6671): closed to agent and sealed contexts; owner/admin management and delegator/delegate reads run only in a user context.
  ['ludy_hr.attendance_bonus_policy', () => 'false'], // HR Stage 39A (#10359): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin policy management and linked active employee reads run only in a user context.
  ['ludy_hr.attendance_correction_request', () => 'false'], // HR is for owners and admins or linked self employees in a user context (ADR-0046); an agent context reads none.
  ['ludy_hr.attendance_import_batch', () => 'false'], // HR (#6673): closed to agent and sealed contexts; owner/admin import batches run only in a user context.
  ['ludy_hr.attendance_log', () => 'false'], // HR is for owners and admins or linked self employees in a user context (ADR-0046); an agent context reads none.
  ['ludy_hr.attendance_qr_config', () => 'false'], // HR, as above.
  ['ludy_hr.bhxh_c12_reconcile', () => 'false'], // HR (#6741): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin BHXH C12 reconciliation runs only in a user context.
  ['ludy_hr.business_trip_expense', () => 'false'], // HR, as above.
  ['ludy_hr.business_trip_request', () => 'false'], // HR, as above.
  ['ludy_hr.candidate', () => 'false'], // HR is for owners and admins in a user context (ADR-0046); an agent context reads none.
  ['ludy_hr.candidate_email_delivery', () => 'false'], // HR (#6672): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin recruiting email delivery runs only in a user context.
  ['ludy_hr.candidate_stage_transition', () => 'false'], // HR, as above.
  ['ludy_hr.chat_channel', () => 'false'], // HR Stage 15 (#7123, #7126): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin channel setup runs only in a user context.
  ['ludy_hr.chat_delivery', () => 'false'], // HR Stage 15 (#7123, #7126): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin delivery log reads run only in a user context.
  ['ludy_hr.commission_plan', () => 'false'], // HR Stage 39C (#10855): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin plan management, active L1 department-manager, and linked active employee reads run only in a user context.
  ['ludy_hr.commission_statement_line', () => 'false'], // HR Stage 39C (#10855): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin, active L1 department-manager, and linked self-employee commission statements run only in a user context.
  ['ludy_hr.comp_off_entry', () => 'false'], // HR, as above.
  ['ludy_hr.contract_addendum', () => 'false'], // HR, as above.
  ['ludy_hr.contractor', () => 'false'], // HR Stage 16 (#7405, #7406): closed to agent and sealed contexts (mcp_sealed_closed); owner/admin contractor management runs only in a user context.
  ['ludy_hr.contractor_commitment', () => 'false'], // HR Stage 16 (#7405, #7406): closed to agent and sealed contexts (mcp_sealed_closed); owner/admin 08/CK-TNCN tracking runs only in a user context.
  ['ludy_hr.contractor_payout', () => 'false'], // HR Stage 16 (#7405, #7407): closed to agent and sealed contexts (mcp_sealed_closed); owner/admin contractor payouts run only in a user context.
  ['ludy_hr.department', () => 'false'], // HR, as above.
  ['ludy_hr.dependent_request', () => 'false'], // HR, as above.
  ['ludy_hr.employee_asset_handover', () => 'false'], // HR, as above.
  ['ludy_hr.employee_certificate', () => 'false'], // HR, as above.
  ['ludy_hr.employee_document', () => 'false'], // HR (#6670): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin and linked self-employee reads run only in a user context.
  ['ludy_hr.employee_journey_item', () => 'false'], // HR Wave 36-3 (#13685): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin manage and linked employees read own non-sensitive items only in a user context.
  ['ludy_hr.employee_lifecycle_change', () => 'false'], // HR Stage 43 (#12517, #12518): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); strict owner/admin-only job and pay change requests run only in a user context.
  ['ludy_hr.employee_profile_change_request', () => 'false'], // HR, as above (#6515, closed by member_vy_sealed_closed).
  ['ludy_hr.employee_recognition_discipline', () => 'false'], // HR (#6516): closed to agent and sealed contexts; peer kudos & own reads run only in a user context.
  ['ludy_hr.employment_letter_request', () => 'false'], // HR, as above (#6515, closed by member_vy_sealed_closed).
  ['ludy_hr.global_deduction_rule', () => 'false'], // HR Stage 40 (#11624): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); strict owner/admin-only global payroll deduction rules run only in a user context.
  ['ludy_hr.headcount_budget_line', () => 'false'], // HR Stage 39D (#11135): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); strict owner/admin-only direct table access in a user context (L1/branch managers read non-monetary slots only via ludy_hr.manager_headcount_budget_slots).
  ['ludy_hr.interview_booking_link', () => 'false'], // HR, as above.
  ['ludy_hr.interview_scorecard', () => 'false'], // HR, as above.
  ['ludy_hr.job_offer', () => 'false'], // HR, as above.
  ['ludy_hr.job_opening', () => 'false'], // HR, as above.
  ['ludy_hr.kiosk_device', () => 'false'], // HR Stage 38B (#10094): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin and branch-manager kiosk device management runs only in a user context.
  ['ludy_hr.kiosk_offline_punch', () => 'false'], // HR Stage 38B (#10094): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin and branch-manager offline punch review runs only in a user context.
  ['ludy_hr.kpi_commission_entry', () => 'false'], // HR, as above.
  ['ludy_hr.leave_carryover_entry', () => 'false'], // HR, as above.
  ['ludy_hr.leave_request', () => 'false'], // HR, as above.
  ['ludy_hr.member_chat_link', () => 'false'], // HR Stage 15 (#7123, #7126): closed to agent and sealed contexts (closed by member_vy_sealed_closed); member opt-in and PDPL consent runs only in a user context.
  ['ludy_hr.offboarding_task', () => 'false'], // HR, as above.
  ['ludy_hr.okr_key_result', () => 'false'], // HR, as above.
  ['ludy_hr.okr_objective', () => 'false'], // HR, as above.
  ['ludy_hr.onboarding_submission', () => 'false'], // HR, as above.
  ['ludy_hr.one_on_one_note', () => 'false'], // HR, as above.
  ['ludy_hr.org_holiday_override', () => 'false'], // HR, as above.
  ['ludy_hr.overtime_request', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_adjustment_item', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_bank_template', () => 'false'], // HR is for owners and admins in a user context (ADR-0046); an agent context reads none.
  ['ludy_hr.payroll_branch_allocation', () => 'false'], // HR Stage 39A (#10359): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); strict owner/admin-only branch payroll cost allocations run only in a user context.
  ['ludy_hr.payroll_budget_plan', () => 'false'], // HR Stage 39D (#11135): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); strict owner/admin-only payroll budget caps run only in a user context.
  ['ludy_hr.payroll_dependent', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_employee', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_employment', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_leave_entry', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_line', () => 'false'], // HR, as above.
  ['ludy_hr.payroll_run', () => 'false'], // HR, as above.
  ['ludy_hr.payslip_email_delivery', () => 'false'], // HR, as above.
  ['ludy_hr.payslip_receipt', () => 'false'], // HR, as above.
  ['ludy_hr.pit_finalization_item', () => 'false'], // HR (#6742): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin and linked self-employee PIT finalization runs only in a user context.
  ['ludy_hr.policy_acknowledgement', () => 'false'], // HR, as above.
  ['ludy_hr.preboarding_invite', () => 'false'], // HR Stage 17 (#7793, #7795): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin pre-boarding invite management runs only in a user context.
  ['ludy_hr.probation_review', () => 'false'], // HR, as above.
  ['ludy_hr.pulse_survey', () => 'false'], // HR, as above.
  ['ludy_hr.record_minutes', () => 'false'], // HR, as above (#5914, ADR-0063).
  ['ludy_hr.recurring_allowance', () => 'false'], // HR, as above.
  ['ludy_hr.review_cycle', () => 'false'], // HR (#6740): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin and employee appraisal cycle reads run only in a user context.
  ['ludy_hr.review_participant', () => 'false'], // HR (#6740): closed to agent and sealed contexts (closed by member_vy_sealed_closed); owner/admin, L1 manager, and linked self-employee appraisal reads run only in a user context.
  ['ludy_hr.salary_advance_installment', () => 'false'], // HR, as above.
  ['ludy_hr.salary_advance_request', () => 'false'], // HR, as above.
  ['ludy_hr.shift_assignment', () => 'false'], // HR, as above.
  ['ludy_hr.shift_open_claim', () => 'false'], // HR Stage 18 (#7863, #7864): closed to agent and sealed contexts; owner/admin/L1 and linked self-employee open-shift claims run only in a user context.
  ['ludy_hr.shift_open_slot', () => 'false'], // HR Stage 18 (#7863, #7864): closed to agent and sealed contexts; owner/admin/L1 and linked active employee open-slot reads run only in a user context.
  ['ludy_hr.shift_staffing_target', () => 'false'], // HR Stage 38A (#9861): closed to agent and sealed contexts; owner/admin and branch-manager shift staffing targets run only in a user context.
  ['ludy_hr.shift_swap_request', () => 'false'], // HR, as above.
  ['ludy_hr.shift_template', () => 'false'], // HR, as above.
  ['ludy_hr.staff_expense_claim', () => 'false'], // HR Stage 39B (#10650): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin, active branch-manager, and linked self-employee daily expense claims run only in a user context.
  ['ludy_hr.staff_expense_policy', () => 'false'], // HR Stage 39B (#10650): closed to agent and sealed contexts (mcp_sealed_closed, member_vy_sealed_closed); owner/admin policy management, active branch-manager, and linked active employee reads run only in a user context.
  ['ludy_hr.timesheet_confirmation', () => 'false'], // HR Stage 19 (#8004, #8005): closed to agent and sealed contexts; owner/admin/L1 and linked self-employee monthly timesheet confirmations run only in a user context.
  ['ludy_hr.timesheet_period', () => 'false'], // HR Stage 19 (#8004, #8005): closed to agent and sealed contexts; owner/admin/L1 and linked active employee period reads run only in a user context.
  ['ludy_hr.work_location', () => 'false'], // HR Stage 38A (#9861): closed to agent and sealed contexts; owner/admin and branch/employee work location reads run only in a user context.
  ['ludy_hr.workplace_geofence', () => 'false'], // HR, as above.
  ['ludy_kernel.agent_playbook', () => 'false'], // AI Coworker Profile playbooks (#13379, Step 0 #13432): org-scoped per-coworker operating instructions read in user (all org members) and system contexts only, writable only by org owners/admins or system; member_vy and org-chart agent contexts read none.
  ['ludy_kernel.calendar_connection', () => 'false'], // A member's own connection.
  ['ludy_kernel.calendar_event_link', () => 'false'], // Reads through the member's own connection.
  ['ludy_kernel.contact_share_consent', () => 'false'], // Reads through its conversation (#8183).
  ['ludy_kernel.conversation', () => 'false'], // The inbox is read per member.
  ['ludy_kernel.conversation_attachment', () => 'false'], // Reads through its conversation.
  ['ludy_kernel.conversation_comment_log', () => 'false'], // Inbox comment anti-sniping auto-hide and keyword private-reply dedupe/cooldown log (#12845); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_kernel.conversation_comment_opt_out', () => 'false'], // Inbox comment-to-DM keyed-hash opt-out ledger (#12845); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_kernel.conversation_comment_rule', () => 'false'], // Inbox owner-approved fixed keyword comment-to-DM rules (#12845); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_kernel.conversation_comment_suggestion', () => 'false'], // Inbox Dy weekly uncaptured high-intent comment rule suggestions (#12845); closed to member_vy, mcp_member, and org-chart agents.
  ['ludy_kernel.conversation_composing', () => 'false'], // Per member.
  ['ludy_kernel.conversation_draft', () => 'false'], // Per member.
  ['ludy_kernel.conversation_faq_hit', () => 'false'], // Inbox FAQ auto-reply cooldown log (#12306); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.conversation_faq_rule', () => 'false'], // Inbox owner-approved fixed FAQ auto-reply rules (#12306); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.conversation_faq_suggestion', () => 'false'], // Inbox Uy/Dy weekly repeated-question FAQ suggestions (#12306); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.conversation_identity', () => 'false'], // Reads through its conversation.
  ['ludy_kernel.conversation_message', () => 'false'], // Reads through its conversation.
  ['ludy_kernel.conversation_note', () => 'false'], // Reads through its conversation.
  ['ludy_kernel.conversation_outbound_staging', () => 'false'], // Staged outbound reply attachments before send (#13812); closed to member_vy (non-uploader member, lost access, mcp_member, mcp_company, and org-chart agents tested in mcp-grant-read.db.test.ts and conversations-outbound-attachments.db.test.ts).
  ['ludy_kernel.conversation_read', () => 'false'], // Per member.
  ['ludy_kernel.conversation_routing_cursor', () => 'false'], // Inbox smart routing round-robin cursor (#12124); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.conversation_routing_rule', () => 'false'], // Inbox smart routing rules (#12124); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.external_mcp_action_proposal', () => 'false'], // External MCP action proposals (#11758); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.external_mcp_server', () => 'false'], // Org external Remote MCP servers (#11758); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.external_mcp_tool', () => 'false'], // Cached external Remote MCP tool schemas (#11758); read in user and system contexts only, agent contexts read none.
  ['ludy_kernel.file', () => `t.source OPERATOR(pg_catalog.<>) ALL (ARRAY['meeting_audio', 'meeting_video'])`], // Meeting media rows are the meeting's readers' alone (#2874); a member Vy reads one only through its own run's meeting, which the matrix's Vy has none of.
  ['ludy_kernel.idempotency_key', () => 'false'], // Actor-scoped idempotency_key RLS (#5245): member_vy reads only its own run rows, never user:<owner> matrix rows.
  ['ludy_kernel.inbound_message', () => 'false'], // Closed to member_vy by member_vy_sealed_closed (#5540).
  ['ludy_kernel.inbox_item', () => 'false'], // Per member.
  ['ludy_kernel.mail_event', () => 'false'], // Closed to member_vy by member_vy_sealed_closed (#5540).
  ['ludy_kernel.mail_message', () => 'false'], // Closed to member_vy by member_vy_sealed_closed (#5540).
  ['ludy_kernel.mail_suppression', () => 'false'], // Closed to member_vy by member_vy_sealed_closed (#5540).
  ['ludy_kernel.meeting_platform_connection', () => 'false'], // A member's own connection to a meeting platform (meetings integrations C1, #3173).
  ['ludy_kernel.meeting_platform_recording', () => 'false'], // A member's own suggested and imported platform recordings, read by that member, a user (C1, #3173).
  ['ludy_kernel.member_coworker_attachment', () => 'false'], // A member's own Vy chat file and image attachments (#13114, Slice 1a Step 0); read and written by that member in a user context, never by an agent context.
  ['ludy_kernel.member_coworker_thread', () => 'false'], // A member's own external coworker chat threads (#5681); read and written by that member in a user context, never by an agent context.
  ['ludy_kernel.member_home_layout', () => 'false'], // A member's own Global Home layout preference (#4925); read by that member in a user context, never by an agent context.
  ['ludy_kernel.member_nav_prefs', () => 'false'], // A member's own pinned AppRail sub-apps preference (#12196); read by that member in a user context, never by an agent context.
  ['ludy_kernel.member_permission_override', () => 'false'], // Read by the member and the admins in a user context.
  ['ludy_kernel.member_vy_channel', () => 'false'], // A member's own Vy topic channels (#13588); read and written by that member in a user context, never by an agent context.
  ['ludy_kernel.member_vy_memory', (m) => `t.member_user_id OPERATOR(pg_catalog.=) '${m}'::uuid`], // Catalog 'read': its own member's entries (the matrix seeds none for it).
  ['ludy_kernel.member_vy_result', (m) => `t.member_user_id OPERATOR(pg_catalog.=) '${m}'::uuid`], // Its own member's results (the matrix seeds none for it).
  ['ludy_kernel.native_push_device', () => 'false'], // A member's own mobile native push registrations (#4883): device token bound to session_id, read by that member alone in a user context; an agent context reads none.
  ['ludy_kernel.notification', () => 'false'], // Per member.
  ['ludy_kernel.notification_mute', () => 'false'], // Per member.
  ['ludy_kernel.push_subscription', () => 'false'], // A member's own browser push subscriptions (generic web push, #3736): endpoint and keys, read by that member, a user; an agent context reads none.
  ['ludy_kernel.saved_view', () => 'false'], // Per member.
  ['ludy_kernel.today_mail', () => 'false'], // Per member.
  ['ludy_kernel.vy_routine', () => 'false'], // Vy Routines (#13366, Step 0 #13385, Step 1 #13418): restricted by vy_routine_scope to system or user (owner/admin/owner_user_id); member_vy agent context reads none.
  ['ludy_kernel.vy_routine_run', () => 'false'], // Vy Routines (#13366, Step 0 #13385): restricted by vy_routine_run_parent_visibility; member_vy agent context reads none.
  ['ludy_kernel.vy_routine_run_proposal', () => 'false'], // Vy Routines (#13366, Step 0 #13385): dual-parent restrictive RLS via vy_routine_run and proposal; member_vy agent context reads none.
  ['ludy_kernel.web_chat_widget', () => 'false'], // Website live chat widget settings (#12307); read in user and system contexts only, agent contexts read none.
  ['ludy_mail.folder', () => 'false'], // Ludy Mail folders (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system sync worker only.
  ['ludy_mail.hosted_domain', () => 'false'], // Ludy Mail Phase 2 hosted custom domains (#13355, Step 0b #13495): closed to member_vy by member_vy_sealed_closed; owner/admin in user context or system DNS check worker only.
  ['ludy_mail.imap_duplicate_uid', () => 'false'], // Ludy Mail IMAP duplicate UID aliases (#13943, Step 0): closed to member_vy by member_vy_sealed_closed; mailbox reader SELECT, system sync worker writes only.
  ['ludy_mail.mailbox_account', () => 'false'], // Ludy Mail mailbox accounts (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system sync worker only.
  ['ludy_mail.mailbox_member', () => 'false'], // Ludy Mail shared mailbox memberships (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_mail.message', () => 'false'], // Ludy Mail messages (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_mail.message_attachment', () => 'false'], // Ludy Mail message attachments (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_mail.thread', () => 'false'], // Ludy Mail threads (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_mail.thread_folder', () => 'false'], // Ludy Mail thread-folder memberships (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_mail.thread_link', () => 'false'], // Ludy Mail cross-app thread links (#13355, Step 0 #13404): closed to member_vy by member_vy_sealed_closed; mailbox owner/member in user context or system worker only.
  ['ludy_meetings.action_item', () => 'false'], // As above (action items, ADR-0047).
  ['ludy_meetings.audio_segment', () => 'false'], // Meetings read through the recorder and the readers, who are users (ADR-0047).
  ['ludy_meetings.calendar_agenda', () => 'false'], // A member's own calendar meetings, read by that member, a user (meetings integrations B1, #3165).
  ['ludy_meetings.capture_session', () => 'false'], // The recorder's own running-capture record, read by the recorder, a user (ADR-0055 slice 1, #4123); an agent context reads none.
  ['ludy_meetings.chat_post', () => 'false'], // The recorder's own log of minutes posted to a channel, read by the recorder, a user (meetings integrations B4, #3168).
  ['ludy_meetings.glossary_term', () => 'false'], // The org's glossary is for owners and admins in a user context (#4043); an agent context reads none, the recorder's run reads it through a definer.
  ['ludy_meetings.live_chunk', () => 'false'], // The recorder's own live pieces, read by the recorder, a user (ADR-0052 L4a, #3109).
  ['ludy_meetings.live_line', () => 'false'], // The live preview of a recording, read by the recorder, a user (ADR-0052 L4a, #3110).
  ['ludy_meetings.meeting', () => 'false'], // As above.
  ['ludy_meetings.meeting_brief_draft', () => 'false'], // A member's own pre-meeting facts draft for an event (#4991): read by that member alone in a user context; an agent context reads none.
  ['ludy_meetings.meeting_chapter', () => 'false'], // The chapters of a meeting, read by the recorder and, once published, the readers of the meeting, users (meetings chapters, #3844).
  ['ludy_meetings.meeting_highlight', () => 'false'], // The highlights of a meeting, read by its readers and recorder, users (meetings highlights, #4819).
  ['ludy_meetings.meeting_label', () => 'false'], // The labels the recorder puts on a meeting, read by the recorder and the readers of the meeting, users (meeting labels, #4955); an agent context reads none.
  ['ludy_meetings.meeting_link', () => 'false'], // As above (a link is read through its meeting's readers, L1 #2587).
  ['ludy_meetings.meeting_note', () => 'false'], // The recorder's own rough notes, read by the recorder, a user (meetings integrations A5, #3163).
  ['ludy_meetings.meeting_reader', () => 'false'], // As above.
  ['ludy_meetings.meeting_result', () => 'false'], // As above (summaries and decisions, ADR-0047).
  ['ludy_meetings.meeting_video', () => 'false'], // As above.
  ['ludy_meetings.minutes_hr_link', () => 'false'], // Id-only marker that published minutes were attached to HR, read by the recorder, owners and admins in a user context (#5914, ADR-0063); an agent context reads none.
  ['ludy_meetings.minutes_link', () => 'false'], // The recorder's own links to the published minutes, read by the recorder (and owners and admins), users (#4822); an agent context reads none.
  ['ludy_meetings.minutes_version', () => 'false'], // The recorder's published second-language version of the minutes, read by the meeting's readers, users (#4777).
  ['ludy_meetings.morning_brief_lines', () => 'false'], // Short-lived 36h prep lines for opted-in members, read in user and member_briefing contexts only (#5073 / #5080, ADR-0049 #5108); member_vy reads none.
  ['ludy_meetings.morning_notice', () => 'false'], // A member's own opt-in to the morning notice of the day's meetings, read by that member, a user (#3955).
  ['ludy_meetings.next_meeting_block', () => 'false'], // Per-meeting link to the recorder's manual calendar blocks (#6239): read by that recorder alone in a user context; an agent context reads none.
  ['ludy_meetings.sample_dismissal', () => 'false'], // A member's own write-once dismissal of the first-use sample meeting, read by that member, a user (#6178); an agent context reads none.
  ['ludy_meetings.summary_mail_preview', () => 'false'], // Short-lived 36h post-meeting summary email preview (#13619, ADR-0049); read in recorder user and member_briefing contexts only, member_vy reads none.
  ['ludy_meetings.summary_mail_setting', () => 'false'], // A member's own opt-in to auto-email post-meeting summaries to internal org attendees (#13619), read by that member, a user; member_vy reads none.
  ['ludy_meetings.tracker_alert', () => 'false'], // A member's own opt-in to the alert when a tracked keyword comes up in a new meeting, read by that member, a user (meetings tracker alerts, #4873); an agent context reads none.
  ['ludy_meetings.tracker_term', () => 'false'], // The org's tracked keywords, read by the members of the org, users (meetings trackers, #4818); an agent context reads none.
  ['ludy_meetings.transcript_segment', () => 'false'], // As above (transcript segments, ADR-0047).
  ['ludy_meetings.translation', () => 'false'], // A machine translation, read by the member who asked for it, a user (meetings integrations E1, #3184).
  ['ludy_meetings.weekly_notice', () => 'false'], // A member's own opt-in to the weekly digest of their meetings (counts and a link), read by that member, a user (meetings weekly digest, #4967); an agent context reads none.
  ['ludy_messenger.channel', () => 'false'], // Ludy Messenger Phase 2A (#9580, Refs #9274); read in user and system contexts only, agent contexts read none.
  ['ludy_messenger.channel_member', () => 'false'], // Ludy Messenger Phase 2A (#9580, Refs #9274); read in user and system contexts only, agent contexts read none.
  ['ludy_messenger.message', () => 'false'], // Ludy Messenger Phase 2A (#9580, Refs #9274); read in user and system contexts only, agent contexts read none.
  ['ludy_messenger.message_attachment', () => 'false'], // Ludy Messenger attachments (#13802 Slice 2 Step 0); read in user and system contexts only, agent contexts read none.
  ['ludy_messenger.message_reaction', () => 'false'], // Ludy Messenger Phase 2A (#9580, Refs #9274); read in user and system contexts only, agent contexts read none.
  ['ludy_messenger.read_cursor', () => 'false'], // Ludy Messenger Phase 2A (#9580, Refs #9274); read in user and system contexts only, agent contexts read none.
  // Catalog 'read': the notes its member could read, own private and shared (the factory's private notes are the first owner's, not the member's, so only the shared ones).
  ['ludy_notes.attachment', () => 'false'], // Not in member_vy_table; reads through parent note with ctx_agent_id() IS NULL.
  [
    'ludy_notes.link',
    (m) =>
      `EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND (n.visibility OPERATOR(pg_catalog.=) 'org'::text OR n.author_user_id OPERATOR(pg_catalog.=) '${m}'::uuid))`,
  ],
  ['ludy_notes.note', (m) => `(t.visibility OPERATOR(pg_catalog.=) 'org'::text OR t.author_user_id OPERATOR(pg_catalog.=) '${m}'::uuid)`],
  ['ludy_notes.note_comment', () => 'false'], // Shared-note review comments (#8775 / #8774); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.note_meta', () => 'false'], // #7656: the metadata of a member's own notes, read by its author in a user context and by a member-bound MCP grant; member Vy reads none.
  ['ludy_notes.note_read_ack', () => 'false'], // SOP read-receipt acknowledgements (#8775 / #8774); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.note_share_link', () => 'false'], // Public share links for shared org notes (#8344); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.note_template', () => 'false'], // Not in member_vy_table; keyed to ctx_user_id() per ADR-0037.
  ['ludy_notes.note_version', () => 'false'], // Not in member_vy_table; reads through parent note with ctx_agent_id() IS NULL.
  ['ludy_notes.notebook', () => 'false'], // Not in member_vy_table; keyed to ctx_user_id() per ADR-0037.
  ['ludy_notes.notebook_share_link', () => 'false'], // Public multi-page Wiki share links for shared org notebooks (#10619); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.sop_onboarding_assignment', () => 'false'], // SOP onboarding pack member assignments (#10619); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.sop_onboarding_pack', () => 'false'], // SOP onboarding packs (#10619); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.sop_onboarding_pack_item', () => 'false'], // SOP onboarding pack items (#10619); read in user and system contexts only, agent contexts read none.
  ['ludy_notes.todo', () => 'false'], // A to-do is its owner's alone.
  ['ludy_notes.todo_feed', () => 'false'], // Per-member to-do ICS feed (#6748 / #6752, ADR-0067); owner-only in user context, agent contexts read none.
  ['ludy_notes.todo_filter', () => 'false'], // Author-only saved smart filters on My Work (#8350, ADR-0037); owner-only in user context, agent contexts read none.
  ['ludy_notes.todo_list', () => 'false'], // A personal to-do list is its owner's alone (ADR-0037).
  ['ludy_projects.member_capacity', () => 'false'], // Per-member weekly capacity overrides (#5460 / #5461, ADR-0061); read in user and system (export) contexts only, agent contexts read none.
  ['ludy_projects.portal_csat_rating', () => 'false'], // Projects Client Portal Handover CSAT (#10803, Wave 35A Slice 1); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_document_request', () => 'false'], // Projects Client Portal Document Requests (#10250, Wave 32B Slice 1); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_feedback', () => 'false'], // Projects Client Portals (#5892 / #5894, ADR-0062); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_link', () => 'false'], // Projects Client Portals (#5892 / #5893, ADR-0062); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_messaging_settings', () => 'false'], // Projects Wave 36B Step 0 (#11199 -> #11180); per-org portal notification & BYO Zalo ZNS settings, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_notification', () => 'false'], // Projects Wave 36B Step 0 (#11199 -> #11180); per-project portal notification & approval-reminder queue, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_task', () => 'false'], // Projects Client Portals (#5892 / #5893, ADR-0062); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_update', () => 'false'], // Projects Client Portals (#5892 / #5894, ADR-0062); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.portal_zns_consent', () => 'false'], // Projects Wave 36B Step 0 (#11199 -> #11180); per-org per-party PDPL ZNS consent ledger, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_automation_proposal', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6621, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_automation_rule', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6621, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_automation_run', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6621, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_budget_line', () => 'false'], // Projects Wave 37A Step 0 (#11746); per-project budget lines, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_calendar_feed', () => 'false'], // Per-project member ICS feed (#9409, ADR-0037); owner-only in user context, agent contexts read none.
  ['ludy_projects.project_cash_advance', () => 'false'], // Projects Wave 36C Step 0 (#11384 -> #11385); per-project TK 141 cash advances, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_cash_advance_settlement', () => 'false'], // Projects Wave 36C Step 0 (#11384 -> #11385); per-project cash advance receipt settlements and cash returns, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_change_order', () => 'false'], // Projects Scope Change Orders (#10401, Wave 33B Slice 1); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_comms_attachment', () => 'false'], // Projects Comms v2 Wave 17D (#8340); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_comms_bookmark', () => 'false'], // Author-only personal Comms message bookmarks (#8340); owner-only in user context, agent contexts read none.
  ['ludy_projects.project_comms_channel', () => 'false'], // Projects Comms Wave 15G (#7715 / #7716 / #7717); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_comms_message', () => 'false'], // Projects Comms Wave 15G (#7715 / #7716 / #7717); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_comms_read', () => 'false'], // Projects Comms Wave 15G (#7715 / #7716 / #7717); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_comms_thread', () => 'false'], // Projects Comms Wave 15G (#7715 / #7716 / #7717); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_custom_field', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6620, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_deliverable_proof', () => 'false'], // Projects Wave 38A Step 0 (#12051); per-project visual deliverable proof headers, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_deliverable_proof_pin', () => 'false'], // Projects Wave 38A Step 0 (#12051); per-revision visual proofing markup pins, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_deliverable_proof_revision', () => 'false'], // Projects Wave 38A Step 0 (#12051); per-proof file revisions, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_drawing_revisions', () => 'false'], // Projects Wave 44B Step 0 (#13006); per-drawing revision register, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_drawings', () => 'false'], // Projects Wave 44B Step 0 (#13006); per-project drawing & document register, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_equipment_assets', () => 'false'], // Projects Wave 43B Step 0 (#12883); org-wide equipment, machinery & shared tool catalog, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_equipment_checkouts', () => 'false'], // Projects Wave 43B Step 0 (#12883); per-project equipment check-out and return log, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_equipment_photos', () => 'false'], // Projects Wave 43B Step 0 (#12883); per-checkout condition verification photos, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_expense', () => 'false'], // Projects Wave 25 Slice 1 (#9539 / #9538); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_goal', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6619, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_goal_link', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6619, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_handover_pack', () => 'false'], // Projects Wave 31C Slice 1 (#10093); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_handovers', () => 'false'], // Projects Wave 42B Step 0 (#12626); per-project client handover acceptance certificates, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_intake_form', () => 'false'], // Projects Client Portal v2 Wave 17F (#8342); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_issue_template', () => 'false'], // Projects Software Core (#6290 / #6338 / #6340, ADR-0064); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_label', () => 'false'], // Projects Software Core (#6290 / #6338 / #6339, ADR-0064); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_material_issue', () => 'false'], // Projects Wave 36C Step 0 (#11384 -> #11385); per-project material consumption issues, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_material_receipt', () => 'false'], // Projects Wave 41B Step 0 (#12510); per-project site material delivery receipts, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_material_return', () => 'false'], // Projects Wave 36C Step 0 (#11384 -> #11385); per-project material consumption returns, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_meta_field', () => 'false'], // Projects Wave 24 Slice 1 (#9476 / #9475); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_meta_field_value', () => 'false'], // Projects Wave 24 Slice 1 (#9476 / #9475); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_milestone', () => 'false'], // Projects Software Core (#6290 / #6338 / #6339, ADR-0064); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_punch_item_photos', () => 'false'], // Projects Wave 42B Step 0 (#12626); per-punch-item before/after/verification site photos, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_punch_items', () => 'false'], // Projects Wave 42B Step 0 (#12626); per-project punch/snag list items, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_rfi_submittal', () => 'false'], // Projects Wave 45B Step 0 (#13133); per-project RFI & submittal register, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_rfi_submittal_entry', () => 'false'], // Projects Wave 45B Step 0 (#13133); append-only RFI & submittal entries and client portal decisions, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_saved_view', () => 'false'], // Projects Software Delivery Pro (#6483 / #6484 / #6486, ADR-0065); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_site_log', () => 'false'], // Projects Wave 39B Step 0 (#12301); per-project daily site logs, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_site_log_photo', () => 'false'], // Projects Wave 39B Step 0 (#12301); per-site-log before/after progress photos, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_snag', () => 'false'], // Projects Wave 37C Step 0 (#11799); per-project defect snags, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_subcontract', () => 'false'], // Projects Wave 40B Step 0 (#12380); per-project subcontractor work packages, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_subcontract_cert', () => 'false'], // Projects Wave 40B Step 0 (#12380); per-subcontract progress acceptance certificates, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_task_field_value', () => 'false'], // Projects Pro Wave 13 (#6617 / #6618 / #6620, ADR-0066); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_task_label', () => 'false'], // Projects Software Core (#6290 / #6338 / #6339, ADR-0064); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_warranty', () => 'false'], // Projects Wave 37C Step 0 (#11799); per-project handover warranties, read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_work_order', () => 'false'], // Projects Wave 36A Step 0 (#10977); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_work_order_attachment', () => 'false'], // Projects Wave 36A Step 0 (#10977); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.project_work_order_submission', () => 'false'], // Projects Wave 36A Step 0 (#10977); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.sop_playbook', () => 'false'], // Projects Wave 31B Slice 1 (#10092); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.sop_playbook_run', () => 'false'], // Projects Wave 31B Slice 1 (#10092); read in user and system contexts only, agent contexts read none.
  ['ludy_projects.task_attachment', () => 'false'], // Projects Software Core (#6290 / #6338 / #6340, ADR-0064); read in user and system contexts only, agent contexts read none.
  ['ludy_sign.brand_settings', () => 'false'], // Per-org custom branding settings for signing pages and invite emails (#6410 Slice 10a); user or system context only, agent reads none.
  ['ludy_sign.bulk_send', () => 'false'], // Bulk send batch header from one template (#6296 Slice 8a); user or system context only, agent reads none.
  ['ludy_sign.bulk_send_recipient', () => 'false'], // Bulk send per-recipient fan-out rows (#6296 Slice 8a); user or system context only, agent reads none.
  ['ludy_sign.clause_snippet', () => 'false'], // Per-org reusable contract clause snippet (#7721 Slice 20); user or system context only, agent reads none.
  ['ludy_sign.deposit_profile', () => 'false'], // Org deposit VietQR bank settings (#4723); user or system context only, agent reads none.
  ['ludy_sign.envelope_approval_step', () => 'false'], // Pre-send internal approval step on a draft envelope (#6346 Slice 9a); user or system context only, agent reads none.
  ['ludy_sign.envelope_change_request', () => 'false'], // Counterparty clause change-request thread before signing (#11871 Wave 38B Slice 108 Step 0); user or system context only, agent reads none.
  ['ludy_sign.envelope_comment', () => 'false'], // Signer-side clause Q&A thread comments (#6022 Slice 7c-2); user or system context only, agent reads none.
  ['ludy_sign.envelope_deposit', () => 'false'], // Envelope deposit bank snapshot (#4723); user or system context only, agent reads none.
  ['ludy_sign.envelope_folder', () => 'false'], // Envelope-to-folder assignment (#7358 / #7353 Slice 15a); user or system context only, agent reads none.
  ['ludy_sign.envelope_installment', () => 'false'], // Multi-installment payment schedule row (#7829 Wave 4 Slice 30); user or system context only, agent reads none.
  ['ludy_sign.envelope_page_text', () => 'false'], // Per-page extracted PDF/DOCX text for Contract Vault FTS (#6023 Slice 7c-4); user or system context only, agent reads none.
  ['ludy_sign.envelope_post_seal_state', () => 'false'], // Persistent post-seal handoff state ledger (#13039 Wave 54A Slice 189); user or system context only, agent reads none.
  ['ludy_sign.envelope_star', () => 'false'], // Per-member starred envelope state (#7358 / #7353 Slice 15a); read in a user context only, agent reads none.
  ['ludy_sign.folder', () => 'false'], // Per-org eSign folder (#7358 / #7353 Slice 15a); user or system context only, agent reads none.
  ['ludy_sign.member_signature', () => 'false'], // A member's own saved signature and initials (#3817); read in a user context only.
  ['ludy_sign.messaging_delivery', () => 'false'], // Per-org opt-in ZNS/BYO SMS delivery & monthly cap ledger (#10246 Step 0 -> #10247); user or system context only, agent reads none.
  ['ludy_sign.messaging_settings', () => 'false'], // Per-org opt-in ZNS/BYO SMS settings & monthly caps (#10246 Step 0 -> #10247); user or system context only, agent reads none.
  ['ludy_sign.org_seal_config', () => 'false'], // Per-org opt-in BYO PDF document sealing certificate config (#11262 Wave 37D Step 0); user or system context only, agent reads none.
  ['ludy_sign.org_stamp', () => 'false'], // Org stamps require a user context of an org member (#3817); an agent context reads none.
  ['ludy_sign.reminder_settings', () => 'false'], // Per-org eSign auto-reminder cadence settings (#6519 Slice 11a); user or system context only, agent reads none.
  ['ludy_sign.signer_page_view', () => 'false'], // Privacy-preserving page-by-page signer engagement telemetry (#11262 Wave 37C Step 0); user or system context only, agent reads none.
  ['ludy_sign.template_approver', () => 'false'], // Default internal pre-send approver on a template (#6346 Slice 9a); user or system context only, agent reads none.
  ['ludy_sign.template_catalog_source', () => 'false'], // Per-org opt-in external template catalog source (#11262 Wave 37A-2 Step 0); user or system context only, agent reads none.
  ['ludy_social.listening_item', () => 'false'], // BYO social listening & review items (#9894); closed to member_vy via member_vy_sealed_closed and user/system-only SELECT.
  ['ludy_social.listening_source', () => 'false'], // BYO social listening & review sources (#9894); read in user and system contexts only, agent contexts read none.
  ['ludy_social.notification', () => 'false'], // Per member.
  ['ludy_social.notification_mail_off', () => 'false'], // Per member.
  ['ludy_social.notification_mute', () => 'false'], // Per member.
  ['ludy_social.saved_view', () => 'false'], // Per member.
]);
// The tables whose rows member mode reads but whose own update or delete policy reaches none of them, so an UPDATE or DELETE of it runs and
// changes 0 rows before the guard (a row trigger) ever sees a row. Every policy here admits the system context or a user (ctx_actor_type()
// = 'system' or ctx_user_id(), or is false), and member mode is an agent context with no user: neither. Anywhere else an update or delete
// of member mode must be refused by the guard itself (AGENT_FORBIDDEN), except on a table it reads none of (MEMBER_VY_READS selects no row).
// Each entry is pinned: an entry whose statements stop running with 0 rows fails as stale. Sorted, one table per line (#2822).
const MEMBER_VY_UNREACHED = new Map<string, ReadonlyArray<'update' | 'delete'>>([
  ['ludy_ads.ad_flag_setting', ['update', 'delete']],
  ['ludy_crm.activity_log', ['update']],
  ['ludy_crm.customer_feedback', ['update']],
  ['ludy_crm.customer_portal_link', ['update']],
  ['ludy_crm.deal_next_step', ['update', 'delete']],
  ['ludy_crm.deal_setting', ['update', 'delete']],
  ['ludy_crm.enrichment_run', ['update']],
  ['ludy_crm.enrichment_schedule', ['update']],
  ['ludy_crm.order_return_claim', ['update']],
  ['ludy_crm.party_profile', ['update']],
  ['ludy_crm.quote', ['update', 'delete']],
  ['ludy_crm.quote_line', ['update', 'delete']],
  ['ludy_crm.quote_link', ['update']],
  ['ludy_crm.quote_preset', ['update']],
  ['ludy_crm.quote_setting', ['update', 'delete']],
  ['ludy_crm.sales_order', ['update']],
  ['ludy_crm.sales_order_link', ['update']],
  ['ludy_crm.sales_target', ['update', 'delete']],
  ['ludy_finance.channel_order_line', ['update']],
  ['ludy_finance.collection_setting', ['update']],
  ['ludy_finance.customer_collection', ['update']],
  ['ludy_finance.einvoice_connection', ['update', 'delete']],
  ['ludy_finance.einvoice_draft', ['update', 'delete']],
  ['ludy_finance.einvoice_draft_line', ['update', 'delete']],
  ['ludy_finance.einvoice_notice', ['update']],
  ['ludy_finance.einvoice_series', ['update', 'delete']],
  ['ludy_finance.marketplace_column_check', ['update', 'delete']],
  ['ludy_finance.marketplace_connection', ['update', 'delete']],
  ['ludy_finance.marketplace_stock_listing', ['update']],
  ['ludy_finance.marketplace_stock_push_batch', ['update']],
  ['ludy_finance.marketplace_stock_push_item', ['update']],
  ['ludy_finance.misa_amis_connection', ['update', 'delete']],
  ['ludy_finance.misa_amis_match', ['delete']],
  ['ludy_finance.misa_amis_match_check', ['update']],
  ['ludy_finance.misa_amis_push', ['update']],
  ['ludy_finance.opening_invoice', ['update', 'delete']],
  ['ludy_finance.stock_alias', ['delete']],
  ['ludy_finance.stock_costing_policy', ['update']],
  ['ludy_finance.stock_count', ['update']],
  ['ludy_finance.stock_item', ['update']],
  ['ludy_finance.stock_lot', ['update']],
  ['ludy_finance.stock_transfer', ['update']],
  ['ludy_finance.stock_warehouse', ['update']],
  ['ludy_finance.supplier_bank_account', ['update']],
  ['ludy_finance.supplier_payment', ['update']],
  ['ludy_kernel.channel_access', ['delete']],
  ['ludy_kernel.conversation_setting', ['update', 'delete']],
  ['ludy_kernel.member_availability', ['update', 'delete']],
  ['ludy_kernel.saved_reply', ['update', 'delete']],
  ['ludy_notes.link', ['delete']],
  ['ludy_notes.note', ['update']],
]);
const AUTHOR_ONLY = new Map<string, string>([
  // Per-member seen marks on contact attention items (#4993): user context only; the system context sees and changes none of it.
  ['ludy_crm.party_attention_seen', 'false'],
  // Human-only R2 campaign review and approval decisions (#544): user context only; the system context sees and changes none of it.
  ['ludy_email.campaign_approval', 'false'],
  // Payroll (ADR-0046 point 4, #2530) is read and written by an owner or admin of the org alone, in a user context: the system context sees and changes none of it. This entry proves only that; that no other person reaches it is the "is for owners and admins only" case for every ludy_hr table (#2715).
  // Departments and lightweight recruiting (#3403), Stage 5C attendance (#4447), Stage 6 HR (#4527, #4528, #4529), and Stage 7A shifts (#5216): user-context only; system and agent contexts read and write none.
  ['ludy_hr.approval_delegation', 'false'],
  ['ludy_hr.attendance_bonus_policy', 'false'],
  ['ludy_hr.attendance_correction_request', 'false'],
  ['ludy_hr.attendance_import_batch', 'false'],
  ['ludy_hr.attendance_log', 'false'],
  ['ludy_hr.attendance_qr_config', 'false'],
  ['ludy_hr.bhxh_c12_reconcile', 'false'],
  ['ludy_hr.business_trip_expense', 'false'],
  ['ludy_hr.business_trip_request', 'false'],
  ['ludy_hr.candidate', 'false'],
  ['ludy_hr.candidate_email_delivery', 'false'],
  ['ludy_hr.candidate_stage_transition', 'false'],
  ['ludy_hr.chat_channel', 'false'],
  ['ludy_hr.chat_delivery', 'false'],
  ['ludy_hr.commission_plan', 'false'],
  ['ludy_hr.commission_statement_line', 'false'],
  ['ludy_hr.comp_off_entry', 'false'],
  ['ludy_hr.contract_addendum', 'false'],
  ['ludy_hr.contractor', 'false'],
  ['ludy_hr.contractor_commitment', 'false'],
  ['ludy_hr.contractor_payout', 'false'],
  ['ludy_hr.department', 'false'],
  ['ludy_hr.dependent_request', 'false'],
  ['ludy_hr.employee_asset_handover', 'false'],
  ['ludy_hr.employee_certificate', 'false'],
  ['ludy_hr.employee_document', 'false'],
  ['ludy_hr.employee_journey_item', 'false'],
  ['ludy_hr.employee_lifecycle_change', 'false'],
  ['ludy_hr.employee_profile_change_request', 'false'],
  ['ludy_hr.employee_recognition_discipline', 'false'],
  ['ludy_hr.employment_letter_request', 'false'],
  ['ludy_hr.global_deduction_rule', 'false'],
  ['ludy_hr.headcount_budget_line', 'false'],
  ['ludy_hr.interview_booking_link', 'false'],
  ['ludy_hr.interview_scorecard', 'false'],
  ['ludy_hr.job_offer', 'false'],
  ['ludy_hr.job_opening', 'false'],
  ['ludy_hr.kiosk_device', 'false'],
  ['ludy_hr.kiosk_offline_punch', 'false'],
  ['ludy_hr.kpi_commission_entry', 'false'],
  ['ludy_hr.leave_carryover_entry', 'false'],
  ['ludy_hr.leave_request', 'false'],
  ['ludy_hr.member_chat_link', 'false'],
  ['ludy_hr.offboarding_task', 'false'],
  ['ludy_hr.okr_key_result', 'false'],
  ['ludy_hr.okr_objective', 'false'],
  ['ludy_hr.onboarding_submission', 'false'],
  ['ludy_hr.one_on_one_note', 'false'],
  ['ludy_hr.org_holiday_override', 'false'],
  ['ludy_hr.overtime_request', 'false'],
  ['ludy_hr.payroll_adjustment_item', 'false'],
  // The bank bulk-salary layout an org sets once (#2532): owners and admins alone, like the pay it exports.
  ['ludy_hr.payroll_bank_template', 'false'],
  ['ludy_hr.payroll_branch_allocation', 'false'],
  ['ludy_hr.payroll_budget_plan', 'false'],
  ['ludy_hr.payroll_dependent', 'false'],
  ['ludy_hr.payroll_employee', 'false'],
  ['ludy_hr.payroll_employment', 'false'],
  ['ludy_hr.payroll_leave_entry', 'false'],
  // The pay runs and their lines (#2531): owners and admins alone, as the people they pay.
  ['ludy_hr.payroll_line', 'false'],
  ['ludy_hr.payroll_run', 'false'],
  ['ludy_hr.payslip_email_delivery', 'false'],
  ['ludy_hr.payslip_receipt', 'false'],
  ['ludy_hr.pit_finalization_item', 'false'],
  ['ludy_hr.policy_acknowledgement', 'false'],
  ['ludy_hr.preboarding_invite', 'false'],
  ['ludy_hr.probation_review', 'false'],
  ['ludy_hr.pulse_survey', 'false'],
  ['ludy_hr.record_minutes', 'false'],
  ['ludy_hr.recurring_allowance', 'false'],
  ['ludy_hr.review_cycle', 'false'],
  ['ludy_hr.review_participant', 'false'],
  ['ludy_hr.salary_advance_installment', 'false'],
  ['ludy_hr.salary_advance_request', 'false'],
  ['ludy_hr.shift_assignment', 'false'],
  ['ludy_hr.shift_open_claim', 'false'],
  ['ludy_hr.shift_open_slot', 'false'],
  ['ludy_hr.shift_staffing_target', 'false'],
  ['ludy_hr.shift_swap_request', 'false'],
  ['ludy_hr.shift_template', 'false'],
  ['ludy_hr.staff_expense_claim', 'false'],
  ['ludy_hr.staff_expense_policy', 'false'],
  ['ludy_hr.timesheet_confirmation', 'false'],
  ['ludy_hr.timesheet_period', 'false'],
  ['ludy_hr.work_location', 'false'],
  ['ludy_hr.workplace_geofence', 'false'],
  // What Vy keeps about one member (ADR-0049 decision 3, stage A): the member's alone. The system context, an owner, an admin, another member and an org-chart agent read and write none; the cases are in member-vy-private.db.test.ts.
  // A member's own recordings a meeting platform offered (meetings integrations C1, #3173): the member's alone; the worker's system context reads and writes nothing (its writers are definers).
  ['ludy_kernel.meeting_platform_recording', 'false'],
  // A member's own Vy chat file and image attachments (#13114, Slice 1a Step 0): the member alone, in a user context; worker system context and agents read and write nothing.
  ['ludy_kernel.member_coworker_attachment', 'false'],
  // A member's own external coworker chat threads (#5681): the member alone, in a user context; worker system context and agents read and write nothing.
  ['ludy_kernel.member_coworker_thread', 'false'],
  // A member's own Vy topic channels (#13588): the member alone, in a user context; worker system context and agents read and write nothing.
  ['ludy_kernel.member_vy_channel', 'false'],
  ['ludy_kernel.member_vy_memory', 'false'],
  // One run's result for one member (ADR-0049 decision 3): the member's alone, the system context's included; only named definers expire or purge it.
  ['ludy_kernel.member_vy_result', 'false'],
  // Meeting action items (ADR-0047 point 2): worker system context reads and writes nothing; only named definers touch it.
  ['ludy_meetings.action_item', 'false'],
  // Meeting audio segments (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.audio_segment', 'false'],
  // A member's own calendar meetings (meetings integrations B1, #3165): the member's alone; worker system context reads and writes nothing (its one writer is a definer).
  ['ludy_meetings.calendar_agenda', 'false'],
  // The recorder's own running-capture record (ADR-0055 slice 1, #4123): the recorder's alone, in a user context; the worker system context reads and writes nothing.
  ['ludy_meetings.capture_session', 'false'],
  // The recorder's own log of minutes posted to a channel (meetings integrations B4, #3168): the recorder's alone; the worker system context reads and writes nothing.
  ['ludy_meetings.chat_post', 'false'],
  // The org's glossary (#4043): owners and admins alone, in a user context; the system context sees and changes none of it.
  ['ludy_meetings.glossary_term', 'false'],
  // Live pieces of a recording (ADR-0052 L4a, #3109): worker system context reads and writes nothing.
  ['ludy_meetings.live_chunk', 'false'],
  // The live preview of a recording (ADR-0052 L4a, #3110): worker system context reads and writes nothing.
  ['ludy_meetings.live_line', 'false'],
  // Meeting records (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.meeting', 'false'],
  // Per-member pre-meeting facts draft (#4991): read and written by that member alone in a user context; worker system context reads and writes nothing.
  ['ludy_meetings.meeting_brief_draft', 'false'],
  // The chapters of a meeting (meetings chapters, #3844): the recorder reads every stage and the readers the published ones, users; worker system context reads and writes nothing.
  ['ludy_meetings.meeting_chapter', 'false'],
  // The highlights of a meeting (meetings highlights, #4819): read by the readers and the recorder, written by them, users only; worker system context reads and writes nothing.
  ['ludy_meetings.meeting_highlight', 'false'],
  // The labels of a meeting (meeting labels, #4955): read by the recorder and the readers, written and deleted by the recorder, users only; worker system context reads and writes nothing.
  ['ludy_meetings.meeting_label', 'false'],
  // Meeting readers (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.meeting_link', 'false'],
  // The recorder's own rough notes (meetings integrations A5, #3163): the recorder's alone; worker system context reads and writes nothing.
  ['ludy_meetings.meeting_note', 'false'],
  ['ludy_meetings.meeting_reader', 'false'],
  // Meeting results (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.meeting_result', 'false'],
  // Meeting videos (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.meeting_video', 'false'],
  // Id-only marker that published minutes were attached to HR (#5914, ADR-0063): written by the recorder and read by that meeting's recorder, owners and admins alone (M6), users only; worker system context reads and writes nothing.
  ['ludy_meetings.minutes_hr_link', 'false'],
  // The recorder's links to the published minutes for people outside the org (#4822): written by the recorder and read by that meeting's recorder, owners and admins alone (#5782), users only; worker system context reads and writes nothing (the page's count is made by a definer).
  ['ludy_meetings.minutes_link', 'false'],
  // The recorder's published second-language version of a meeting's minutes (#4777): read by the meeting's readers, users only; worker system context reads and writes nothing.
  ['ludy_meetings.minutes_version', 'false'],
  // Short-lived 36h Vy briefing prep lines (#5073 / #5080, ADR-0049 #5108): user + member_briefing only; worker system context reads and writes nothing.
  ['ludy_meetings.morning_brief_lines', 'false'],
  // A member's own morning notice setting (#3955): the member's alone; worker system context reads and writes nothing (its one reader is a definer).
  ['ludy_meetings.morning_notice', 'false'],
  // Per-meeting link to the recorder's manual calendar blocks (#6239): the recorder alone, users only; worker system context reads and writes nothing.
  ['ludy_meetings.next_meeting_block', 'false'],
  // A member's own write-once dismissal of the first-use sample meeting (#6178): the member's alone, users only; worker system context reads and writes nothing.
  ['ludy_meetings.sample_dismissal', 'false'],
  // Short-lived 36h post-meeting summary email preview (#13619, ADR-0049): recorder user + member_briefing only; worker system context reads and writes nothing.
  ['ludy_meetings.summary_mail_preview', 'false'],
  // A member's own opt-in to auto-email post-meeting summaries to internal org attendees (#13619): the member's alone, users only; worker system context reads and writes nothing (its worker reader is a definer).
  ['ludy_meetings.summary_mail_setting', 'false'],
  // A member's own opt-in to tracker alerts (#4873): the member's alone, users only; worker system context reads and writes nothing (its one reader is a definer).
  ['ludy_meetings.tracker_alert', 'false'],
  // The org's tracked keywords (meetings trackers, #4818): read by the members, written by an owner or admin, users only; worker system context reads and writes nothing.
  ['ludy_meetings.tracker_term', 'false'],
  // Meeting transcript segments (ADR-0047 point 2): worker system context reads and writes nothing.
  ['ludy_meetings.transcript_segment', 'false'],
  // A machine translation of a summary (meetings integrations E1, #3184): the asker's alone; worker system context reads and writes nothing.
  ['ludy_meetings.translation', 'false'],
  // A member's own opt-in to the weekly digest (#4967): the member's alone; worker system context reads and writes nothing (its one reader is a definer).
  ['ludy_meetings.weekly_notice', 'false'],
  // An attachment reads through its parent note: the system context sees shared notes' attachments only (ADR-0037).
  [
    'ludy_notes.attachment',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // A link reads through its parent: the system context sees the links of shared notes (the factory's parent).
  [
    'ludy_notes.link',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // The system context reads shared notes (the factory's rows), for the export.
  ['ludy_notes.note', "t.visibility OPERATOR(pg_catalog.=) 'org'::text"],
  // Review comments belong to shared ('org') notes only (#8775 / #8774): human org members and the system context (for export) read them; only users write, edit or delete them, never system or agents.
  [
    'ludy_notes.note_comment',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // #7656: the metadata of a member's own notes is its author's alone, the system context's included (a trigger on the notes keeps it).
  ['ludy_notes.note_meta', 'false'],
  // SOP read-receipt acknowledgements belong to shared ('org') SOP notes (#8775 / #8774): human org members and the system context (for export) read them; only users insert or update their own acknowledgement, never system or agents.
  [
    'ludy_notes.note_read_ack',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // A share link belongs to a shared ('org') note only (#8344): org members and the system context (for export) read it; only users write/revoke it, never system or agents.
  [
    'ludy_notes.note_share_link',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // The system context reads shared note templates (visibility = 'org'), never private ones (ADR-0037).
  ['ludy_notes.note_template', "t.visibility OPERATOR(pg_catalog.=) 'org'::text"],
  // A note version reads through its parent note: the system context sees shared notes' snapshots only (ADR-0037).
  [
    'ludy_notes.note_version',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // The system context reads shared notebooks (visibility = 'org'), never private ones (ADR-0037).
  ['ludy_notes.notebook', "t.visibility OPERATOR(pg_catalog.=) 'org'::text"],
  // A multi-page Wiki share link belongs to a shared ('org') notebook only (#10619): org members and the system context (for export) read it; only human users write/revoke it, never system or agents.
  [
    'ludy_notes.notebook_share_link',
    "EXISTS (SELECT 1 FROM ludy_notes.notebook nb WHERE nb.org_id OPERATOR(pg_catalog.=) t.org_id AND nb.id OPERATOR(pg_catalog.=) t.notebook_id AND nb.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // SOP onboarding pack assignments (#10619): assignee, whole-org owners/admins, and system context (for export) read them; only whole-org owners/admins write/delete them in a user context, never system or agents.
  ['ludy_notes.sop_onboarding_assignment', 'true'],
  // SOP onboarding packs (#10619): org members (active packs), whole-org owners/admins, and system context (for export) read them; only whole-org owners/admins write/delete them in a user context, never system or agents.
  ['ludy_notes.sop_onboarding_pack', 'true'],
  // SOP onboarding pack items reference shared ('org') SOP notes only (#10619): org members and system context (for export) read them; only whole-org owners/admins write/delete them in a user context, never system or agents.
  [
    'ludy_notes.sop_onboarding_pack_item',
    "EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id OPERATOR(pg_catalog.=) t.org_id AND n.id OPERATOR(pg_catalog.=) t.note_id AND n.visibility OPERATOR(pg_catalog.=) 'org'::text)",
  ],
  // A to-do is its owner's alone, the system context's included.
  ['ludy_notes.todo', 'false'],
  // A member's personal to-do ICS feed (#6748 / #6752, ADR-0067): owner-only, the system context's included.
  ['ludy_notes.todo_feed', 'false'],
  // Author-only saved smart filters on My Work (#8350, ADR-0037): owner-only, the system context's included.
  ['ludy_notes.todo_filter', 'false'],
  // A personal to-do list is its owner's alone, the system context's included (ADR-0037).
  ['ludy_notes.todo_list', 'false'],
  // Per-project member ICS calendar feed (#9409, Refs #9407): owner-only in user context, system sees and changes none.
  ['ludy_projects.project_calendar_feed', 'false'],
  // Author-only personal Comms message bookmarks (#8340, Wave 17D Slice 2): read and written by that member alone in a user context; the system context sees and changes none of it.
  ['ludy_projects.project_comms_bookmark', 'false'],
  // Per-member starred envelope state (#7358 / #7353 Slice 15a): read and written by that member alone in a user context; the system context sees and changes none of it.
  ['ludy_sign.envelope_star', 'false'],
  // A member's saved signature and initials (#3817): read and written by that member alone in a user context; the system context sees and changes none of it.
  ['ludy_sign.member_signature', 'false'],
]);
// Tables whose nullable legal_entity_id scopes a row to an entity, NULL being an org-level row every member reads
// (#1716). The value makes a row of org A's default entity (either via a table trigger from the record it names, such as
// the fixture's journal entry, or directly from defaultEntity), so it is seeded as the database owner, and the scoped
// member's insert names the entity itself. Sorted, one table per line.
const NULLABLE_ENTITY_SCOPED = new Map<string, (o: OrgFixture, defaultEntity: string) => Values>([
  ['ludy_kernel.activity', (o) => ({ org_id: o.id, record_type: 'finance.journal_entry', record_id: o.entry, kind: 'rls.matrix', summary: 'RLS matrix entity row' })],
  // #13386 (Ludy Flows Slice 1a, Step 0 for #13365): optional legal_entity_id scopes a flow to one entity; NULL is org-wide.
  ['ludy_kernel.automation_flow', (o, defaultEntity) => ({ ...automationFlowRow(o), legal_entity_id: defaultEntity })],
  // A task about a record of one entity takes the record's entity (#1762).
  [
    'ludy_kernel.task',
    (o) => ({ org_id: o.id, title: 'RLS matrix entity task', source: 'human', created_by_type: 'user', source_ref: JSON.stringify({ type: 'finance.journal_entry', id: o.entry }) }),
  ],
]);
// NULLABLE_ENTITY_SCOPED tables whose nullable legal_entity_id is still on its way (two-step rule, AGENTS.md): until the
// column exists the table is left out of the nullable list check and its le_scope case does not run; once it exists,
// every case runs as for any other entry. Remove an entry once its column is on main. Sorted, one table per line.
const NULLABLE_ENTITY_SCOPE_PENDING = new Set<string>([]);
// Tables with a nullable legal_entity_id that is not such a scope, and why. Sorted, one table per line.
const NULLABLE_ENTITY_UNSCOPED = new Map<string, string>([
  // The entity an assignment is limited to; role_assignment_scope lets every member read the org-wide ones.
  ['ludy_kernel.role_assignment', 'the scope of an assignment'],
  // Vy Routines (#13366, Step 0 #13385): vy_routine_scope enforces le_scope fail-closed together with owner/admin/owner_user_id visibility so branch-scoped non-owner members never read or insert another user's org-level routines; dedicated le_scope and ON DELETE RESTRICT invariants live in vy-routines.db.test.ts.
  ['ludy_kernel.vy_routine', 'vy_routine_scope combines fail-closed le_scope with owner/admin/owner_user_id visibility'],
]);
const RLS_DENIED = /new row violates row-level security policy/;
// The RESTRICTIVE legal-entity policy (20261030001000, 20261102140000), as pg_get_expr prints it for column c.
const leScopePredicate = (c: string) =>
  `(('*'::text = ANY (( SELECT ludy_kernel.ctx_le_scope() AS ctx_le_scope)::text[])) OR ((${c})::text = ANY (( SELECT ludy_kernel.ctx_le_scope() AS ctx_le_scope)::text[])))`;
// The same policy for a nullable column whose NULL rows are org-level (20261101060000 role_assignment_scope, #1716).
const leScopeOrOrgPredicate = (c: string) =>
  `((${c} IS NULL) OR ('*'::text = ANY (( SELECT ludy_kernel.ctx_le_scope() AS ctx_le_scope)::text[])) OR ((${c})::text = ANY (( SELECT ludy_kernel.ctx_le_scope() AS ctx_le_scope)::text[])))`;
// Tables no tenant role may update or delete: the rows are the record of what a member confirmed (an import, a posting), and a correction is a new row. The matrix checks, for every table
// listed here that exists, that no runtime role holds UPDATE or DELETE on it (a table or a column grant), that an update or delete of its own rows is refused by privilege, and that
// listing it is not stale. Add a table here when its migration makes it append-only; sorted, one table per line.
const APPEND_ONLY = new Set<string>([
  // #12847 (Wave I3, Step 0): append-only external collaborator (CTV/KOC) commission ledger (accrual, clawback, settlement; SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.affiliate_commission_ledger',
  // #9188: append-only CRM deal stage transition history (SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.deal_stage_history',
  // #12629 (Wave H3, graduated from Step 0 #12638): append-only gift card and prepaid store credit wallet ledger (issue, redeem, refund_restore, expire, void; SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.gift_card_ledger',
  // The delivery of a sales order line and its reversal (Q4b, #2697, ADR-0050 point 4): a wrong mark is reversed by a reversing row, never changed or deleted.
  'ludy_crm.sales_order_delivery',
  // The lines of a sales order (Q4 of docs/plan/crm-quotes.md, ADR-0050, #2696): a frozen copy made with the order; a correction is a cancelled order and a new quote.
  'ludy_crm.sales_order_line',
  // #12506 (Wave G2, Step 0): append-only prepaid service package session credit ledger (grant, redeem, undo, expire, adjust; SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.session_credit_ledger',
  // #544 (Email E7, step 1 of 2): append-only R2 campaign review and approval decisions (revision and content hash); never updated or deleted by tenant roles.
  'ludy_email.campaign_approval',
  // #542 (Email E5): append-only consent ledger (opt_in, confirm, opt_out) with basis, source and evidence; never updated or deleted by tenant roles.
  'ludy_email.consent_event',
  // #541 (Email E4): immutable published email template versions (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_email.template_version',
  'ludy_finance.channel_settlement',
  'ludy_finance.channel_settlement_line',
  // #5182: a person's mark that one hit of the monthly review of unusual entries was looked at; a second mark is a no-op and nothing edits or deletes one (insert-only grant).
  'ludy_finance.entry_review_mark',
  // #6715: the disposal voucher proposal of an ended fixed asset: a new proposal after a rejected one is a new row, the latest wins; an earlier row is never edited or deleted (insert-only grant).
  'ludy_finance.fixed_asset_end_proposal',
  // The household profile of an entity (#2517): a change of tax group, method or trades is a new row from its effective date, never an edit of an earlier one.
  'ludy_finance.household_profile',
  // #4037 (slice 2 of #3850): a confirmed mapping of a marketplace report's columns is a new row per org and platform, the latest wins; an earlier one is never edited or deleted.
  'ludy_finance.marketplace_column_profile',
  // #4239 (step 1 of the link table of #2840 point 3, #4238): a file a marketplace connection's poll ingested is linked to it once, in the same transaction as the ingest; the link is never edited or deleted by a tenant role (a purge or the file's own deletion removes it).
  'ludy_finance.marketplace_connection_file',
  // #4303 S3a: the VAT method and rate of an entity's marketplace sales from a date: a change is a new dated row, never an edit (the books of a closed period keep the rate they were posted with).
  'ludy_finance.marketplace_vat_rate',
  // #8905 (TT58-1, step 0; Refs #8461): dated append-only Circular 58/2026 micro-enterprise profile (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_finance.micro_enterprise_profile',
  // #8732 (Upgrade 3 Slice 1/3, step 0): append-only owner tax brief confirmation ledger (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_finance.owner_tax_confirmation',
  // #11699 (Accounting Partner Connect Slice 1, ADR-0070): immutable partner API access audit log (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_finance.partner_access_audit',
  // #7918 (Wave 65a, step 0b; Refs #7892, #7929): idempotency log of generated recurring fixed-expense voucher proposals; append-only (SELECT and INSERT only).
  'ludy_finance.recurring_expense_generation',
  // #12907 (Wave 25-5 #12904, Step 0): idempotency log of generated recurring customer invoice drafts; append-only (SELECT and INSERT only, matching recurring_expense_generation).
  'ludy_finance.recurring_invoice_generation',
  // #2682 N3: count lines are entered once for a draft count; a mistake cancels the draft instead of editing lines.
  'ludy_finance.stock_count_line',
  // #7039 (Stock costing methods, Build 14a, step 0; Refs #2525): remaining open FIFO cost layers at the end of a closed month; append-only (SELECT and INSERT only) like stock_period and stock_period_item.
  'ludy_finance.stock_period_layer',
  // #7041 (Inter-warehouse transfers, Build 14c, step 0; Refs #2525): transfer lines are entered once for a draft transfer; append-only (SELECT and INSERT only) like stock_count_line.
  'ludy_finance.stock_transfer_line',
  // #3113 S1: a change of a supplier's bank account is a new row; the history is never edited or deleted.
  'ludy_finance.supplier_bank_account_change',
  // #7918 (Wave 64b, step 0; Refs #7891): archived electronic tax filing receipts (PDF/XML with SHA-256 verification); append-only (SELECT and INSERT only; amendments add a new row via supersedes_receipt_id).
  'ludy_finance.tax_filing_receipt',
  // #8645 (Upgrade 2 Slice 2/3, step 0; Refs #8572): append-only versioned tax risk explanations (SELECT and INSERT only; revisions add a new row via supersedes_id).
  'ludy_finance.tax_risk_explanation',
  // #4487 (Stage 5D): append-only candidate stage-entry history for funnel BI (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_hr.candidate_stage_transition',
  // #7279 (per-call AI ledger, step 0): one row per metered model call; a tenant context reads and inserts, never edits or deletes (the retention prune and the org purge are definers).
  'ludy_kernel.ai_step',
  // #6178 (meetings sample on first use): per-member write-once dismissal marker (SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_meetings.sample_dismissal',
  // #13133 (Projects Wave 45B Step 0): append-only RFI & submittal thread entries and client portal sign-off decisions (SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_projects.project_rfi_submittal_entry',
  // #3330 / #3323 (eSign): hash-chained signing ledger per envelope (SELECT and INSERT only; no runtime role holds UPDATE or DELETE).
  'ludy_sign.signing_event',
]);
// Tables (beyond APPEND_ONLY) where tenant roles may INSERT and DELETE only, never UPDATE (zero table- or column-level UPDATE privileges, while DELETE stays granted). Sorted, one table per line.
const NO_UPDATE = new Set<string>([
  // #544 (Email E7, step 1 of 2): audience list memberships are added or removed, never updated in place.
  'ludy_email.audience_member',
  // #13110 (Wave J3 Step 0): per-enrollment journey step execution logs are inserted and cascade-deleted on PDPL erasure, never updated in place.
  'ludy_email.journey_step_log',
  // #13418 (Vy Routines Slice 1 Step 1, Refs #13366): run-to-proposal link rows are inserted and deleted on cascade/purge, never updated in place.
  'ludy_kernel.vy_routine_run_proposal',
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): emoji reactions are added or removed, never updated in place.
  'ludy_messenger.message_reaction',
  // #8318 (step 0): per-org switched-off campaign pack occasions are inserted to switch off and deleted to switch back on, never updated in place.
  'ludy_social.occasion_off',
]);
// Tables whose SELECT policy restricts reads strictly to user and system contexts (ctx_actor_type() IN ('user', 'system')),
// so org-chart agents (in addition to member_vy in MEMBER_VY_READS) read zero rows once their migrations land (#6290 / #6338, ADR-0064). Sorted, one table per line.
const USER_OR_SYSTEM_ONLY_READ_TABLES = new Set<string>([
  'ludy_crm.enrichment_connector',
  'ludy_kernel.agent_playbook',
  'ludy_kernel.conversation_faq_hit',
  'ludy_kernel.conversation_faq_rule',
  'ludy_kernel.conversation_faq_suggestion',
  'ludy_kernel.conversation_routing_cursor',
  'ludy_kernel.conversation_routing_rule',
  'ludy_kernel.external_mcp_server',
  'ludy_kernel.external_mcp_tool',
  'ludy_kernel.web_chat_widget',
  'ludy_projects.portal_csat_rating',
  'ludy_projects.portal_document_request',
  'ludy_projects.portal_notification',
  'ludy_projects.project_automation_rule',
  'ludy_projects.project_budget_line',
  'ludy_projects.project_cash_advance',
  'ludy_projects.project_cash_advance_settlement',
  'ludy_projects.project_change_order',
  'ludy_projects.project_comms_attachment',
  'ludy_projects.project_comms_channel',
  'ludy_projects.project_comms_message',
  'ludy_projects.project_comms_read',
  'ludy_projects.project_comms_thread',
  'ludy_projects.project_custom_field',
  'ludy_projects.project_deliverable_proof',
  'ludy_projects.project_deliverable_proof_pin',
  'ludy_projects.project_deliverable_proof_revision',
  'ludy_projects.project_drawing_revisions',
  'ludy_projects.project_drawings',
  'ludy_projects.project_equipment_checkouts',
  'ludy_projects.project_equipment_photos',
  'ludy_projects.project_expense',
  'ludy_projects.project_goal_link',
  'ludy_projects.project_handover_pack',
  'ludy_projects.project_handovers',
  'ludy_projects.project_issue_template',
  'ludy_projects.project_label',
  'ludy_projects.project_material_issue',
  'ludy_projects.project_material_receipt',
  'ludy_projects.project_material_return',
  'ludy_projects.project_meta_field',
  'ludy_projects.project_meta_field_value',
  'ludy_projects.project_milestone',
  'ludy_projects.project_punch_item_photos',
  'ludy_projects.project_punch_items',
  'ludy_projects.project_rfi_submittal',
  'ludy_projects.project_saved_view',
  'ludy_projects.project_site_log',
  'ludy_projects.project_site_log_photo',
  'ludy_projects.project_snag',
  'ludy_projects.project_subcontract',
  'ludy_projects.project_subcontract_cert',
  'ludy_projects.project_task_field_value',
  'ludy_projects.project_task_label',
  'ludy_projects.project_warranty',
  'ludy_projects.project_work_order',
  'ludy_projects.project_work_order_attachment',
  'ludy_projects.project_work_order_submission',
  'ludy_projects.sop_playbook',
  'ludy_projects.sop_playbook_run',
  'ludy_projects.task_attachment',
  'ludy_social.listening_source',
]);
// Subset of USER_OR_SYSTEM_ONLY_READ_TABLES whose plan (docs/plan/projects-software-core.md section 2.4, docs/plan/projects-pro-goals-fields-automations.md) limits management
// to the project owner / org owner / org admin; invariant write controls use a project owned by the test member while reads stay tested on a plain project_member.
const PROJECT_OWNER_WRITE_TABLES = new Set<string>([
  'ludy_projects.portal_notification',
  'ludy_projects.project_automation_rule',
  'ludy_projects.project_budget_line',
  'ludy_projects.project_cash_advance',
  'ludy_projects.project_cash_advance_settlement',
  'ludy_projects.project_change_order',
  'ludy_projects.project_custom_field',
  'ludy_projects.project_drawing_revisions',
  'ludy_projects.project_drawings',
  'ludy_projects.project_expense',
  'ludy_projects.project_goal_link',
  'ludy_projects.project_handovers',
  'ludy_projects.project_issue_template',
  'ludy_projects.project_material_issue',
  'ludy_projects.project_material_receipt',
  'ludy_projects.project_material_return',
  'ludy_projects.project_meta_field_value',
  'ludy_projects.project_milestone',
  'ludy_projects.project_subcontract',
  'ludy_projects.project_subcontract_cert',
  'ludy_projects.project_warranty',
  'ludy_projects.project_work_order',
  'ludy_projects.project_work_order_attachment',
  'ludy_projects.project_work_order_submission',
  'ludy_projects.sop_playbook',
  'ludy_projects.sop_playbook_run',
]);
// Subset of USER_OR_SYSTEM_ONLY_READ_TABLES whose shared rows are readable across project members, while UPDATE/DELETE are owned by user_id (or org owner/admin).
const USER_OWNED_WRITE_TABLES = new Set<string>([
  'ludy_projects.project_comms_read',
  'ludy_projects.project_saved_view',
]);
// Subset of USER_OR_SYSTEM_ONLY_READ_TABLES whose rows are org-scoped (no project_id) and writable only by org owner/admin (or system, #9476).
const ORG_ADMIN_WRITE_TABLES = new Set<string>([
  'ludy_crm.enrichment_connector',
  'ludy_kernel.agent_playbook',
  'ludy_kernel.conversation_faq_hit',
  'ludy_kernel.conversation_faq_rule',
  'ludy_kernel.conversation_faq_suggestion',
  'ludy_kernel.conversation_routing_cursor',
  'ludy_kernel.conversation_routing_rule',
  'ludy_kernel.external_mcp_server',
  'ludy_kernel.external_mcp_tool',
  'ludy_kernel.web_chat_widget',
  'ludy_projects.project_meta_field',
  'ludy_social.listening_source',
]);
// Minimum ludy_app privileges each USER_OR_SYSTEM_ONLY_READ_TABLES entry must carry once created, so missing grants never skip write assertions.
const USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS = new Map<string, readonly Op[]>([
  ['ludy_crm.enrichment_connector', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.agent_playbook', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.conversation_faq_hit', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.conversation_faq_rule', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.conversation_faq_suggestion', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.conversation_routing_cursor', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.conversation_routing_rule', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.external_mcp_server', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.external_mcp_tool', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_kernel.web_chat_widget', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.portal_csat_rating', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.portal_document_request', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.portal_notification', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_automation_rule', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_budget_line', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_cash_advance', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_cash_advance_settlement', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_change_order', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_comms_attachment', ['SELECT', 'INSERT', 'DELETE']],
  ['ludy_projects.project_comms_channel', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_comms_message', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_comms_read', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_comms_thread', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_custom_field', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_deliverable_proof', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_deliverable_proof_pin', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_deliverable_proof_revision', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_drawing_revisions', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_drawings', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_equipment_checkouts', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_equipment_photos', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_expense', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_goal_link', ['SELECT', 'INSERT', 'DELETE']],
  ['ludy_projects.project_handover_pack', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_handovers', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_issue_template', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_label', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_material_issue', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_material_receipt', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_material_return', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_meta_field', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_meta_field_value', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_milestone', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_punch_item_photos', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_punch_items', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_rfi_submittal', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_saved_view', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_site_log', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_site_log_photo', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_snag', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_subcontract', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_subcontract_cert', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_task_field_value', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_task_label', ['SELECT', 'INSERT', 'DELETE']],
  ['ludy_projects.project_warranty', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_work_order', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_work_order_attachment', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.project_work_order_submission', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.sop_playbook', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.sop_playbook_run', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
  ['ludy_projects.task_attachment', ['SELECT', 'INSERT', 'DELETE']],
  ['ludy_social.listening_source', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']],
]);
const ACTOR_TYPE_USER_OR_SYSTEM_QUAL_RE =
  /^\(?\(\s*SELECT\s+ludy_kernel\.ctx_actor_type\(\)(?:\s+AS\s+ctx_actor_type)?\s*\)\s*=\s*ANY\s*\(\s*ARRAY\[(?:'user'::text,\s*'system'::text|'system'::text,\s*'user'::text)\]\s*\)\)?$/;
const PRIVILEGE_DENIED = /permission denied for (table|relation)/;

type Values = Record<string, string | number>;
interface Row {
  table: string;
  values: Values;
  // Insert with the table's triggers set aside, for a row whose guards need a member's own context (the matrix seeds as the owner).
  unguarded?: boolean;
}
interface OrgFixture {
  id: string;
  owner: string;
  party: string;
  file: string;
  document: string;
  entry: string;
  // A user who is not yet a member of any org, for membership rows.
  freshUser: () => string;
}
interface SetupUpdate {
  table: string;
  set: Values;
  where: Values;
}
interface Built {
  // Rows the target row needs in the same transaction (inserted first, when seeding and in the own-org control).
  setup?: Row[];
  // Updates applied right after setup rows (e.g. advancing a parent state machine once an approval row exists).
  setupUpdates?: SetupUpdate[];
  row: Values;
  // Rows that must follow before commit (only when seeding), for example the lines that balance an entry.
  complete?: Row[];
}
interface RowFactory {
  make: (org: OrgFixture) => Built;
  // false when the rows already exist for both orgs (tenant), so seeding adds none.
  seed?: false;
  // Why the own-org insert control cannot run, when it cannot.
  noInsertControl?: string;
  // The 42501 denial a privileged actor gets for another org's row, when a trigger refuses before RLS does.
  insertDenied?: RegExp;
  // The table is written by the system context alone (a RESTRICTIVE policy with a WITH CHECK on the actor): a member context's own-org
  // insert and update are refused (42501) instead of being the controls, and the system actor runs the controls. The reason is why.
  systemWritesOnly?: string;
  // The table's INSERT policy admits the system context alone (a RESTRICTIVE policy on the actor, e.g. verified webhook intake),
  // while members update or delete their own rows: a member context's own-org insert is refused (42501) instead of being the control,
  // and the system actor runs the own-org insert control. The reason is why.
  insertsBySystemOnly?: string;
  // The table's UPDATE policy admits the system context alone (a RESTRICTIVE policy on the actor, the day of the last mail), while members insert
  // and delete their own rows: a member context's own-org update finds no row to change, instead of being the control. The reason is why.
  updatesBySystemOnly?: string;
  // For a role that may update some columns but not org_id: the assignment (and extra row filter) the update
  // probes use, when a no-op assignment would be refused by a trigger. Defaults to "<first column> = <itself>".
  // blindSet assigns a constant without reading any column (used for blind UPDATE sweeps when org_id and updated_at are not updatable).
  update?: { set: string; where?: string; blindSet?: string };
}

const hex64 = () => randomBytes(32).toString('hex');
const tag = () => randomUUID().slice(0, 8);
// A marketplace connection is unique per entity, provider and platform, so each seeded one names a provider of its own.
let marketplaceSeq = 0;
// A platform has one organization party per entity (marketplace_party), so each seeded link names a platform of its own.
let marketplacePartySeq = 0;
// Series symbols are unique per entity and shaped like C26T plus two characters, so each seeded series takes the next one.
let einvoiceSeq = 0;
const einvoiceSymbol = () => `C26T${(einvoiceSeq++).toString(36).toUpperCase().padStart(2, '0')}`;
// A provider connection is unique per entity, provider and seller tax code, and the matrix seeds several in one org: each takes the next 10-digit code.
let einvoiceTaxSeq = 0;
const einvoiceTaxCode = () => String(1_000_000_000 + einvoiceTaxSeq++);
// Stock items (#2512) are unique per entity by code, and an alias by its key: each seeded one takes the next.
let stockSeq = 0;
const stockCode = () => `SP${(stockSeq++).toString().padStart(5, '0')}`;
// External Email API daily usage (#10368) is unique per (org_id, day): each seeded row takes a distinct UTC date.
let emailApiDailyUsageDaySeq = 0;
const nextEmailApiDailyUsageDay = () => new Date(Date.UTC(2026, 0, 1 + ++emailApiDailyUsageDaySeq)).toISOString().slice(0, 10);
// A closed month of stock (#2513) is unique per entity and month: each seeded one takes the next month from January 2000.
let stockMonthSeq = 0;
const stockMonth = () => {
  const n = stockMonthSeq++;
  return `${2000 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}-01`;
};
// A stock costing policy (#7039, Refs #2525) is unique per entity and fiscal year; start at 2080 (disjoint from stockMonth()) so stock_costing_policy_guard() never collides with seeded stock_period rows in the same org.
let stockCostingYearSeq = 0;
const stockCostingYear = () => 2080 + (stockCostingYearSeq++ % 20);
// An expense budget (#7918, Refs #7892) is unique per (org_id, legal_entity_id, period_ym, category): each seeded row takes the next month from 2030-01.
let expenseBudgetMonthSeq = 0;
const expenseBudgetMonth = () => {
  const n = expenseBudgetMonthSeq++;
  return `${2030 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
};
// A period review sign-off (#12907 / #12905) is unique per (org_id, legal_entity_id, period_ym): each seeded row takes the next month from 2034-01.
let periodReviewSignoffMonthSeq = 0;
const periodReviewSignoffMonth = () => {
  const n = periodReviewSignoffMonthSeq++;
  return `${2034 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
};
// A sales revenue target (#9551 Slice 2) is unique per (org_id, period_kind, period_start) for org scope: each seeded row takes the next month from 2032-01.
let salesTargetMonthSeq = 0;
const salesTargetMonth = () => {
  const n = salesTargetMonthSeq++;
  const year = 2032 + Math.floor(n / 12);
  const monthIndex = n % 12;
  const month = String(monthIndex + 1).padStart(2, '0');
  const lastDay = String(new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()).padStart(2, '0');
  return { start: `${year}-${month}-01`, end: `${year}-${month}-${lastDay}` };
};
// A warehouse (#7040, Refs #2525) has a unique case-insensitive code per legal entity.
let stockWarehouseSeq = 0;
const stockWarehouseCode = () => `WH-${++stockWarehouseSeq}`;
// A stock transfer (#7041, Refs #2525) has a unique transfer_no per legal entity.
let stockTransferSeq = 0;
const stockTransferNo = () => `CK-2026-${String(++stockTransferSeq).padStart(4, '0')}`;
// A stock lot (#7042, Refs #2525) has a unique case-insensitive lot_code per item.
let stockLotSeq = 0;
const stockLotCode = () => `LOT-RLS-${++stockLotSeq}`;
// A bank template (#2532) is unique per entity and name: each seeded one takes the next number.
let bankTemplateSeq = 0;
// A department (#3403) is unique per entity and name: each seeded one takes the next number.
let hrDepartmentSeq = 0;
// Stage 6C addendum numbers and asset codes (#4528): unique per entity/org across seeded and probed rows.
let hrAddendumSeq = 0;
let hrAssetSeq = 0;
// Stage 7A shift templates and roster dates (#5216): unique template codes and work dates across seeded and probed rows.
let hrShiftTemplateSeq = 0;
const hrShiftTemplateCode = () => `SHIFT_${String(++hrShiftTemplateSeq).padStart(4, '0')}`;
// Stage 38A multi-branch work locations (#9861): unique branch codes per entity across seeded and probed rows.
let hrWorkLocationSeq = 0;
const hrWorkLocationCode = () => `LOC_${String(++hrWorkLocationSeq).padStart(4, '0')}`;
// Stage 38B employee kiosk codes (#10094): unique per (org_id, legal_entity_id) across seeded and probed rows.
let hrKioskCodeSeq = 0;
const hrKioskCode = () => `K${String(++hrKioskCodeSeq).padStart(4, '0')}`;
let hrShiftDateSeq = 0;
const hrShiftDate = () => new Date(Date.UTC(2026, 0, 1 + hrShiftDateSeq++)).toISOString().slice(0, 10);
// A pay run (#2531) is unique per entity and month: each seeded one takes the next month from January 2000.
let payrollMonthSeq = 0;
const payrollMonth = () => {
  const n = payrollMonthSeq++;
  return `${2000 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
};
// Marketplace orders (#2515) are unique per entity, platform and order number, and a line per order and line key: each seeded one takes the next number.
let channelOrderSeq = 0;
const channelOrderNo = () => `RLS${(channelOrderSeq++).toString().padStart(8, '0')}`;
// A settlement of a marketplace (#2516) is unique per entity, platform and period: each seeded one takes the next day from 2000-01-01 as a one-day period.
let channelSettlementSeq = 0;
const channelSettlementDay = () => new Date(Date.UTC(2000, 0, 1 + channelSettlementSeq++)).toISOString().slice(0, 10);
let lineNo = 100;
// The orgs that already had a mark row made for them (the seed's), for the entry_review_mark factory.
const entryReviewMarkSeeded = new Set<string>();
const balancingLine = (org: string, entry: string, lineNo: number, side: 'debit' | 'credit'): Row => ({
  table: 'ludy_finance.journal_line',
  values: { org_id: org, entry_id: entry, line_no: lineNo, account_code: side === 'debit' ? '6422' : '331', debit: side === 'debit' ? '100' : '0', credit: side === 'credit' ? '100' : '0' },
});
const vyAgentOf = new Map<string, { id: string } & Record<string, string>>();
// Whether ai_run has the `feature` column (#3029): a member's Vy run seeded here then carries the feature its result names, as the result bind requires. Set once the migrations ran.
let AI_RUN_FEATURE: Record<string, string> = {};
const agentRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  template_key: 'finance.chief_accountant',
  display_name: 'RLS matrix agent',
  created_by: o.owner,
});
// Declarative automation flow and run lineage helpers (#13386, Step 0 for #13365).
const automationFlowRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  name: 'RLS matrix flow',
  status: 'draft',
  trigger_type: 'event',
  trigger_event: 'crm.deal.won',
  trigger_config: '{}',
  conditions: '{"combinator":"and","rules":[]}',
  steps: '[{"id":"s1","kind":"action","actionType":"kernel.notification.dispatch","config":{}}]',
  required_modules: '{crm}',
  max_risk: 'R1',
  created_by: o.owner,
  updated_by: o.owner,
});
const automationFlowRunRow = (o: { id: string; owner: string }, flowId: string) => {
  const eventId = randomUUID();
  return {
    org_id: o.id,
    id: randomUUID(),
    flow_id: flowId,
    flow_version: 1,
    trigger_event_id: eventId,
    trigger_event_type: 'crm.deal.won',
    idempotency_key: `rls-matrix:${randomUUID()}`,
    causation_root_event_id: eventId,
    recursion_depth: 0,
    acting_user_id: o.owner,
    next_step_index: 0,
    status: 'queued',
  };
};
const automationFlowStepRunRow = (o: { id: string }, runId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  run_id: runId,
  step_index: 0,
  step_id: 's1',
  step_kind: 'action',
  action_type: 'kernel.notification.dispatch',
  risk_tier: 'R1',
  execution_mode: 'auto_executed',
  status: 'succeeded',
  step_idempotency_key: `flow:${runId}:step:0`,
  input_summary: '{}',
  output_summary: '{}',
});
// A member's connected outside calendar (#2123, part of #1374). One per (org, member, provider, account), so every row
// gets its own account; the rows belong to the owner, the user every member-context actor enters as.
const calendarConnectionRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  user_id: o.owner,
  provider: 'google',
  external_account: `rls-${tag()}@calendar.test`,
  display_name: 'RLS matrix calendar',
});
// A member's connection to a meeting platform (meetings integrations C1, #3173). One per (org, member, provider, account), so every row gets its own account; the rows belong to the owner, the user every
// member-context actor enters as.
const meetingPlatformConnectionRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  user_id: o.owner,
  provider: 'sandbox',
  external_account: `rls-${tag()}@meeting-platform.test`,
  display_name: 'RLS matrix meeting platform',
});
// A connected channel account (ADR-0025). One live connection per (org, provider, account), so every row gets its
// own account id.
const channelConnectionRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  provider: 'sandbox',
  external_account_id: `rls-${tag()}`,
  display_name: 'RLS matrix channel',
  connected_by: o.owner,
});
const externalMcpServerRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  name: `RLS External MCP ${tag()}`,
  server_url: 'https://mcp.example.com/v1',
  auth_mode: 'bearer',
  auth_header_name: 'Authorization',
  masked_token_suffix: '1234',
  enabled: 'true',
  status: 'pending',
  created_by: o.owner,
  updated_by: o.owner,
});
const vyRoutineRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  owner_user_id: o.owner,
  name: 'RLS matrix routine',
  description: '',
  instruction: 'RLS matrix routine instruction',
  schedule_kind: 'daily',
  schedule_cron: '0 8 * * 1-5',
  timezone: 'Asia/Ho_Chi_Minh',
  coworker_plan: '[]',
  unhired_policy: 'deterministic_fallback',
  max_proposals_per_run: 15,
  status: 'active',
  created_by: o.owner,
});
const vyRoutineRunRow = (o: { id: string; owner: string }, routineId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  routine_id: routineId,
  owner_user_id: o.owner,
  trigger_kind: 'manual_test',
  triggered_by_user_id: o.owner,
  scheduled_for: '2026-12-28T01:00:00Z',
  execution_mode: 'open_core_deterministic',
  execution_owner: 'worker',
  source_scope: 'org',
  private_read: 'false',
  status: 'completed',
  attempt_count: 1,
  tainted: 'false',
  deterministic_counts: '{}',
  ai_tokens_used: 0,
  ai_cost_microusd: 0,
});
const webChatWidgetRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  widget_key: `wc_${randomUUID().replace(/-/g, '')}`,
  enabled: 'false',
  show_on_bio_page: 'true',
  show_on_landing_pages: 'true',
  title: 'RLS matrix chat',
  greeting: 'Hello',
  offline_message: 'Offline',
  accent: 'blue',
  locale: 'vi',
  require_contact_info: 'false',
  created_by: o.owner,
  updated_by: o.owner,
});
// The org's team chat alert (#863): its kind and alert kinds; the sealed target is in chat_alert_target.
const chatChannelRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  kind: 'slack',
  label: 'RLS matrix channel',
  host: 'hooks.slack.com',
  created_by: o.owner,
});
const hrChatChannelRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  kind: 'telegram',
  label: `RLS matrix HR chat ${tag()}`,
  saved_by: o.owner,
});
const crmEnrichmentConnectorRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  preset: 'generic_https_json',
  name: `RLS BYO Connector ${tag()}`,
  endpoint_url: 'https://api.example.com/enrich',
  auth_mode: 'bearer',
  masked_key_suffix: '1234',
  enabled: 'true',
  created_by: o.owner,
  updated_by: o.owner,
});
let adsConversionPixelSeq = 0;
const adsConversionDestinationRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  platform: 'meta_capi',
  label: `RLS Meta CAPI ${tag()}`,
  pixel_or_dataset_id: `1234567890${String(++adsConversionPixelSeq).padStart(4, '0')}`,
  test_mode: 'true',
  enabled: 'false',
  has_secret: 'false',
  created_by: o.owner,
  updated_by: o.owner,
});
const hrContractorEntityRow = (o: { id: string; owner: string }, entityId: string) => ({
  org_id: o.id,
  id: entityId,
  name: `RLS matrix contractor entity ${tag()}`,
  kind: 'branch',
  created_by: o.owner,
});
const hrContractorRow = (o: { id: string }, entityId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  legal_entity_id: entityId,
  display_name: 'RLS matrix contractor',
  residency_status: 'resident',
  status: 'active',
});
const chatAlertRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  kind: 'discord',
  events: '{needs_approval}',
  updated_by: o.owner,
});
// An outbound mail (Email plan §3.2, #538), with its id so a delivery event can name it.
const mailMessageRow = (o: { id: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  stream: 'transactional',
  source: 'rls.matrix',
  template_key: 'rls.matrix',
  to_address: `rls-${tag()}@example.com`,
  to_hash: hex64(),
  subject: 'RLS matrix',
  message_id_header: `<${randomUUID()}@rls.matrix>`,
});
// External Email API v1.1 Slice 3 (#10370): definer-only outbound webhook endpoint with broker-sealed HMAC secret.
const emailWebhookEndpointRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  url: 'https://hooks.example.com/ludy-email',
  events: '{email.delivered}',
  enabled: 'true',
  key_id: 'rls-matrix',
  secret_envelope: 'A'.repeat(16),
  secret_hint: 'whk_00000000',
  created_by: o.owner,
});
// Crove Social (S3): a post, and a variant of it for a fresh channel connection (one variant per connection).
const ZERO_HASH = `sha256:${'0'.repeat(64)}`;
const MUTE_KINDS = ['review_requested', 'decided', 'failed', 'comment'] as const;
const muteRows = new Map<string, number>();
const OCCASION_OFF_IDS = ['tet', 'women_day', 'vietnam_women_day', 'black_friday'] as const;
const occasionOffRows = new Map<string, number>();
// Gapless numbering (ADR-0021 §2, #1401): a series counter, of the org's default legal entity (filled by the table's
// trigger), for a document type of its own, so each row is a new series.
const numberSeriesRow = (o: { id: string }) => ({ org_id: o.id, id: randomUUID(), doc_type: `rls_${tag()}`, period_key: '2026', next_number: 2 });
const numberAllocationRow = (o: { id: string; owner: string }, seriesId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  series_id: seriesId,
  number: 1,
  target_type: 'rls.matrix',
  target_id: randomUUID(),
  allocated_by: o.owner,
});
const socialPostRow = (o: { id: string }) => ({ org_id: o.id, id: randomUUID(), body: 'RLS matrix post' });
const socialLabelRow = (o: { id: string; owner: string }) => ({ org_id: o.id, id: randomUUID(), name: `rls-${tag()}`, color: 'blue', created_by: o.owner });
const socialReportScheduleRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  name: 'RLS matrix schedule',
  cadence: 'weekly',
  weekday: 1,
  period: 'previous_week',
  recipients: '{rls@example.com}',
  next_run_at: new Date(Date.now() + 86_400_000).toISOString(),
  created_by: o.owner,
});
const socialFeedRow = (o: { id: string; owner: string }) => ({ org_id: o.id, id: randomUUID(), url: `https://rls-${tag()}.example/feed.xml`, created_by: o.owner });
const socialListeningSourceRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  kind: 'webhook',
  name: `RLS Listening Source ${tag()}`,
  hook_key_hash: hex64(),
  enabled: 'true',
  created_by: o.owner,
  updated_by: o.owner,
});
const socialBioPageRow = (o: { id: string; owner: string }) => ({ org_id: o.id, id: randomUUID(), slug: `rls-${tag()}`, title: 'RLS matrix bio', created_by: o.owner });
const socialLandingPageRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  slug: `rls-lp-${tag()}`,
  title: 'RLS matrix landing page',
  headline: 'RLS matrix headline',
  created_by: o.owner,
});
const socialCampaignQrRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  code: `qr${tag()}`.slice(0, 16),
  name: 'RLS matrix campaign QR',
  placement: 'counter_standee',
  target_kind: 'landing_page',
  target_slug: `rls-lp-${tag()}`,
  utm_campaign: 'rls-qr-campaign',
  created_by: o.owner,
});
const socialIdeaRow = (o: { id: string; owner: string }) => ({ org_id: o.id, id: randomUUID(), title: 'RLS matrix idea', stage: 'new', created_by: o.owner });
const socialMarketingCampaignRow = (o: { id: string; owner: string }) => {
  const t = tag();
  return {
    org_id: o.id,
    id: randomUUID(),
    name: 'RLS matrix marketing campaign',
    utm_campaign: `rls-camp-${t.slice(0, 4)}-${t.slice(4, 8)}`,
    created_by: o.owner,
    updated_by: o.owner,
  };
};
const socialReviewLinkRow = (o: { id: string; owner: string }) => {
  const post = socialPostRow(o);
  return { post, row: { org_id: o.id, id: randomUUID(), post_id: post.id, token_sha256: hex64(), created_by: o.owner, expires_at: new Date(Date.now() + 86_400_000).toISOString() } };
};
const socialVariantRows = (o: { id: string; owner: string }) => {
  const connection = channelConnectionRow(o);
  const post = socialPostRow(o);
  const variant = { org_id: o.id, id: randomUUID(), post_id: post.id, channel_connection_id: connection.id, provider: 'sandbox', content_hash: ZERO_HASH };
  return {
    setup: [
      { table: 'ludy_kernel.channel_connection', values: connection },
      { table: 'ludy_social.post', values: post },
    ],
    variant,
  };
};
// A short link of a published variant (#706), with what it needs.
const socialShortLinkRows = (o: { id: string; owner: string }) => {
  const { setup, variant } = socialVariantRows(o);
  return {
    setup: [...setup, { table: 'ludy_social.post_variant', values: variant }],
    link: { org_id: o.id, id: randomUUID(), code: `rls${tag()}`.slice(0, 16), variant_id: variant.id, post_id: variant.post_id, target_url: 'https://rls.example/' },
  };
};
let portalListYear = 2000;
// A tax obligation is marked done once per period (#921): each row its own year.
let taxObligationYear = 2000;
// A cached tax-code lookup is unique per org (#4988): each factory row takes a distinct 10-digit tax code.
let taxLookupCodeSeq = 1;
// A legal entity's books take a regime from the first day of a fiscal year (#1403): each row its own year.
let legalEntityBooksYear = 2000;
// The CIT inputs of an entity are unique per tax year (#6774): each factory row takes the next year from 2000.
let citYearInputYear = 2000;
// Active bookings of one member never overlap (#1313): each calendar event row its own hour.
let calendarHour = 0;
// A bank account number is unique per org (#2183): every factory row takes the next one.
let bankAccountNumber = 0;
// A pipeline stage's place is unique per org (#2225): every factory row takes the next one.
let stagePosition = 1;
// Position 1 is left to the org's default pipeline, which seeding a stage may create (#11938).
let pipelinePosition = 2;
// Each CRM custom field definition takes the next display position (#12122).
let customFieldPosition = 1;
// Each CRM loyalty tier takes the next display position, leaving 0..9 free for org defaults (#12391).
let loyaltyTierPosition = 10;
// A staged import row's number is unique per batch (#2229): each factory row takes the next one.
let importRowNo = 1;
// An org's weekly digest is marked sent once per ISO week (#1104): each row its own year.
let digestWeekYear = 2000;
// #2878: a media file row of a meeting the way the upload command writes it: the matching meeting source, created by the member who links it. The segment and video
// factories point at one, so the matrix controls hold if the insert policies later ask that the linked file is the caller's own.
const meetingMediaFileRow = (o: { id: string; owner: string }, source: 'meeting_audio' | 'meeting_video') => {
  const sha256 = hex64();
  return { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'rls-matrix-media.bin', content_type: 'application/octet-stream', size_bytes: 1, source, created_by: o.owner };
};

const portalListRow = (o: { id: string; file: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  period: `${portalListYear++}-09`,
  file_id: o.file,
  filename: 'rls-matrix.xlsx',
});
// A fixed asset of the register (#919): equipment of 36,000,000 VND depreciated over 36 months from October 2026.
const fixedAssetRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  kind: 'fixed_asset',
  name: 'RLS matrix asset',
  cost: '36000000',
  asset_account: '2111',
  accumulated_account: '2141',
  expense_account: '6422',
  start_month: '2026-10-01',
  months: 36,
  created_by: o.owner,
});
// AI meeting notes (ADR-0047, meetings plan section 15 step M1): reader-gated meetings tables and media keys.
const meetingsMeetingRow = (o: { id: string; owner: string }, visibility: 'attendees' | 'org' = 'attendees') => ({
  org_id: o.id,
  id: randomUUID(),
  recorder_user_id: o.owner,
  visibility,
  title: 'RLS matrix meeting',
  language: 'vi',
  status: 'ready',
  started_at: '2026-11-04T10:00:00Z',
  ended_at: '2026-11-04T10:30:00Z',
  length_seconds: 1800,
  consent_method: 'told_at_start',
  consent_confirmed_by: o.owner,
  consent_confirmed_at: '2026-11-04T10:00:00Z',
  consent_notice_version: '1.0',
  audio_retention_date: '2026-12-04',
  text_retention_date: '2027-11-04',
});
// A note of the org's owner (ADR-0037), shared ('org') or private, and a link from a note to the org's party.
const notesNoteRow = (o: { id: string; owner: string }, visibility: 'org' | 'private') => ({ org_id: o.id, id: randomUUID(), author_user_id: o.owner, visibility, title: 'RLS matrix note' });
const notesLinkRow = (o: { id: string; owner: string; party: string }, noteId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  note_id: noteId,
  target_type: 'kernel.party',
  target_id: o.party,
  party_id: o.party,
  created_by: o.owner,
});
const notesAttachmentRow = (o: { id: string; owner: string }, noteId: string) => {
  const id = randomUUID();
  return {
    org_id: o.id,
    id,
    note_id: noteId,
    author_user_id: o.owner,
    filename: 'rls-matrix.pdf',
    content_type: 'application/pdf',
    size_bytes: 128,
    sha256: hex64(),
    storage_key: `notes/${o.id}/${id}`,
  };
};
const notesNotebookRow = (o: { id: string; owner: string }, visibility: 'org' | 'private') => ({
  org_id: o.id,
  id: randomUUID(),
  author_user_id: o.owner,
  visibility,
  name: `RLS matrix notebook ${tag()}`,
  sort_key: 'a0',
});
const notesTemplateRow = (o: { id: string; owner: string }, visibility: 'org' | 'private') => ({
  org_id: o.id,
  id: randomUUID(),
  author_user_id: o.owner,
  visibility,
  name: `RLS matrix template ${tag()}`,
  title: 'RLS matrix template note',
  body: '',
});
const notesVersionRow = (o: { id: string; owner: string }, noteId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  note_id: noteId,
  author_user_id: o.owner,
  revision: 1,
  title: 'RLS matrix note',
  body: '',
});
// Projects on kernel tasks (ADR-0048, docs/plan/projects.md section 4.1, #2586): an active project owned by the org's owner.
let projectCycleSeq = 1;
const projectsProjectRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  name: `RLS matrix project ${tag()}`,
  owner_user_id: o.owner,
  status: 'active',
});
const projectsCycleRow = (o: { id: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  number: projectCycleSeq++,
  name: 'Sprint 1',
  status: 'upcoming',
  starts_on: '2026-11-23',
  ends_on: '2026-12-06',
});
const projectsCycleTaskSetup = (o: { id: string; owner: string }) => {
  const project = projectsProjectRow(o);
  const cycle = projectsCycleRow(o, project.id);
  const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix task', source: 'human', created_by_type: 'user' };
  return {
    project,
    cycle,
    task,
    setup: [
      { table: 'ludy_projects.project', values: project },
      { table: 'ludy_projects.project_cycle', values: cycle },
      { table: 'ludy_kernel.task', values: task },
    ],
  };
};
// Projects GitHub integration (#5157 Step 0 / #5158 Slice 1, ADR-0060): unique repo/issue counters and parent binding setup.
let githubRepoSeq = 100_000;
let githubIssueSeq = 1;
const projectsGithubBindingSetup = (o: { id: string; owner: string }) => {
  const project = projectsProjectRow(o);
  const connection = { ...channelConnectionRow(o), provider: 'github_pat' };
  const binding = {
    org_id: o.id,
    id: randomUUID(),
    project_id: project.id,
    channel_connection_id: connection.id,
    created_by: o.owner,
  };
  return {
    project,
    connection,
    binding,
    setup: [
      { table: 'ludy_projects.project', values: project },
      { table: 'ludy_kernel.channel_connection', values: connection },
      { table: 'ludy_projects.github_project_binding', values: binding },
    ],
  };
};
const projectsRoadmapBoardRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  slug: `rls-board-${tag()}`,
  title: 'RLS matrix roadmap',
  enabled: 'false',
  allow_submissions: 'true',
  allow_voting: 'true',
  require_moderation: 'true',
  embed_allowed_origins: '{}',
  created_by: o.owner,
});
const projectsRoadmapItemRow = (o: { id: string; owner: string }, boardId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  board_id: boardId,
  source: 'internal',
  moderation_status: 'pending',
  stage: 'under_review',
  public_title: 'RLS matrix roadmap item',
  vote_count: 0,
  tainted: 'false',
  created_by: o.owner,
});
const projectsPortalLinkRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  label: 'RLS matrix portal',
  token_hash: hex64(),
  allow_client_feedback: 'false',
  show_due_date: 'true',
  expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  created_by: o.owner,
});
const projectsLabelRow = (o: { id: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  name: `RLS label ${tag()}`,
  color_token: 'neutral',
  description: 'RLS matrix label',
});
const projectsGoalRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  title: `RLS matrix goal ${tag()}`,
  description: 'RLS matrix goal description',
  quarter: '2026-Q4',
  status: 'active',
  progress_mode: 'auto_tasks',
  manual_progress_pct: '0',
  owner_user_id: o.owner,
});
const projectsCustomFieldRow = (o: { id: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  key: `cf_${tag()}`,
  name: `RLS field ${tag()}`,
  field_type: 'text',
  show_on_card: 'false',
  show_in_portal: 'false',
  position: 0,
});
const projectsMetaFieldRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  key: `pmf_${tag()}`,
  label: `RLS meta field ${tag()}`,
  field_type: 'text',
  position: 0,
  created_by: o.owner,
});
const projectsAutomationRuleRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  name: `RLS rule ${tag()}`,
  trigger_event: 'task.created',
  conditions: '[]',
  actions: '[]',
  enabled: 'true',
  created_by: o.owner,
});
const projectsCommsChannelRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  slug: `ch-${tag()}`,
  name: `RLS channel ${tag()}`,
  description: 'RLS matrix comms channel',
  is_default: 'false',
  created_by: o.owner,
});
const projectsCommsThreadRow = (o: { id: string; owner: string }, projectId: string, channelId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  channel_id: channelId,
  title: `RLS thread ${tag()}`,
  status: 'open',
  pinned: 'false',
  created_by: o.owner,
  message_count: 0,
});
const projectsCommsMessageRow = (o: { id: string; owner: string }, projectId: string, threadId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  thread_id: threadId,
  author_user_id: o.owner,
  body: 'RLS matrix message body',
  reactions: '{}',
});
const projectsWorkOrderRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  vendor_name: 'RLS matrix vendor',
  vendor_kind: 'person',
  title: 'RLS matrix work order',
  agreed_amount: '1000000.0000',
  currency: 'VND',
  vat_rate: 'KCT',
  status: 'sent',
  payable_status: 'none',
  created_by: o.owner,
});
const projectsCashAdvanceRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  recipient_name: 'RLS matrix recipient',
  advance_date: '2026-12-21',
  amount: '1000000.0000',
  settled_expense_amount: '0.0000',
  returned_cash_amount: '0.0000',
  overspend_reimbursed_amount: '0.0000',
  currency: 'VND',
  purpose: 'RLS matrix cash advance',
  status: 'open',
  created_by: o.owner,
});
const projectsMaterialIssueRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  source_kind: 'manual',
  item_name: 'RLS matrix material',
  unit: 'pcs',
  issued_on: '2026-12-21',
  quantity: '10.000000',
  returned_quantity: '0.000000',
  unit_cost: '50000.0000',
  unit_cost_provisional: 'false',
  currency: 'VND',
  status: 'issued',
  note: 'RLS matrix material issue',
  created_by: o.owner,
});
const projectsDeliverableProofRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  seq_no: 1,
  code: 'PRF-001',
  title: 'RLS matrix deliverable proof',
  status: 'in_review',
  portal_visible: 'false',
  tainted: 'false',
  created_by: o.owner,
});
const projectsDeliverableProofRevisionRow = (
  o: { id: string; owner: string },
  projectId: string,
  proofId: string,
) => {
  const id = randomUUID();
  return {
    org_id: o.id,
    id,
    project_id: projectId,
    proof_id: proofId,
    revision_no: 1,
    filename: 'proof-v1.png',
    content_type: 'image/png',
    size_bytes: 1024,
    sha256: hex64(),
    storage_key: `projects/${o.id}/${id}`,
    page_count: 1,
    uploaded_by: o.owner,
  };
};
const projectsDrawingRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  drawing_number: `DWG-${tag().toUpperCase()}`,
  title: `RLS matrix drawing ${tag()}`,
  discipline: 'architectural',
  sheet_size: 'A1',
  scale_label: '1:100',
  description: 'RLS matrix drawing sheet',
  status: 'active',
  portal_visible: 'false',
  created_by: o.owner,
});
const projectsDrawingRevisionRow = (
  o: { id: string; owner: string },
  projectId: string,
  drawingId: string,
) => {
  const id = randomUUID();
  return {
    org_id: o.id,
    id,
    project_id: projectId,
    drawing_id: drawingId,
    revision_code: `REV-${tag().toUpperCase()}`,
    status: 'draft',
    is_current: 'false',
    storage_key: `projects/${o.id}/${id}`,
    filename: 'drawing-rev-a.pdf',
    mime_type: 'application/pdf',
    byte_size: 2048,
    sha256: hex64(),
    change_summary: 'RLS matrix initial draft',
    review_note: '',
    created_by: o.owner,
  };
};
const projectsRfiSubmittalRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  seq_no: 1,
  code: 'RFI-001',
  kind: 'rfi',
  title: `RLS matrix RFI ${tag()}`,
  description: 'RLS matrix RFI question',
  discipline: 'architectural',
  ball_in_court: 'internal',
  status: 'open',
  portal_visible: 'false',
  portal_decision_allowed: 'false',
  created_by: o.owner,
});
const projectsRfiSubmittalEntryRow = (
  o: { id: string; owner: string },
  projectId: string,
  rfiSubmittalId: string,
) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  rfi_submittal_id: rfiSubmittalId,
  entry_kind: 'question',
  body: 'RLS matrix RFI clarification entry',
  portal_visible: 'false',
  tainted: 'false',
  actor_user_id: o.owner,
});
const projectsEquipmentAssetRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  code: `EQ-${tag()}`,
  name: `RLS matrix excavator ${tag()}`,
  category: 'machinery',
  ownership_kind: 'owned',
  serial_number: `SN-${tag()}`,
  vendor_name: 'RLS Equipment Co',
  daily_rental_rate: '500000.00',
  currency: 'VND',
  status: 'available',
  notes: 'RLS matrix equipment asset',
  created_by: o.owner,
});
const projectsEquipmentCheckoutRow = (o: { id: string; owner: string }, projectId: string, assetId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  asset_id: assetId,
  project_id: projectId,
  checkout_number: `EQC-${tag()}`,
  status: 'returned',
  custodian_name: 'RLS Site Engineer',
  checked_out_at: '2026-12-24T08:00:00Z',
  expected_return_date: '2026-12-26',
  returned_at: '2026-12-25T10:00:00Z',
  checkout_condition: 'good',
  return_condition: 'good',
  daily_rental_rate: '500000.00',
  currency: 'VND',
  rental_days: 1,
  rental_total: '500000.00',
  checkout_note: 'RLS matrix checkout',
  return_note: 'RLS matrix return',
  tainted: 'false',
  created_by: o.owner,
});
const projectsPunchItemRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  code: 'PL-001',
  title: 'RLS matrix punch item',
  description: 'RLS matrix punch item description',
  location: 'Floor 1',
  severity: 'major',
  status: 'open',
  resolution_note: '',
  tainted: 'false',
  created_by: o.owner,
});
const projectsSiteLogRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  log_date: '2026-12-23',
  title: 'RLS matrix daily site log',
  summary: 'RLS matrix daily site log summary',
  weather: 'sunny',
  status: 'draft',
  portal_visible: 'false',
  created_by: o.owner,
});
const projectsSubcontractRow = (o: { id: string; owner: string }, projectId: string) => ({
  org_id: o.id,
  id: randomUUID(),
  project_id: projectId,
  code: 'SUB-001',
  vendor_name: 'RLS matrix subcontractor',
  vendor_contact: '',
  title: 'RLS matrix subcontract package',
  scope_summary: '',
  contract_amount: '50000000.00',
  currency: 'VND',
  retention_percent: '5.00',
  status: 'draft',
  created_by: o.owner,
});
const projectsTaskSetup = (o: { id: string; owner: string }) => {
  const project = projectsProjectRow(o);
  const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix task', source: 'human', created_by_type: 'user' };
  const projectTask = { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: task.id };
  return {
    project,
    task,
    projectTask,
    setup: [
      { table: 'ludy_projects.project', values: project },
      { table: 'ludy_kernel.task', values: task },
      { table: 'ludy_projects.project_task', values: projectTask },
    ] as Row[],
  };
};
// eSign Slice 1 (docs/plan/esign.md section 2.1, #3330 / #3323): parent rows for ludy_sign.* factories.
const signEnvelopeRow = (o: { id: string; owner: string; file: string }) => {
  const sha256 = hex64();
  return {
    org_id: o.id,
    id: randomUUID(),
    title: 'RLS matrix envelope',
    status: 'draft',
    routing_mode: 'parallel',
    source_kind: 'standalone',
    source_file_id: o.file,
    source_storage_key: `org/${o.id}/${sha256}`,
    source_generation: '1',
    source_sha256: sha256,
    inspect_status: 'pending',
    created_by: o.owner,
  };
};
const signFolderRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  name: `RLS matrix folder ${tag()}`,
  created_by: o.owner,
});
const signSignerRow = (org: string, envelopeId: string) => ({
  org_id: org,
  id: randomUUID(),
  envelope_id: envelopeId,
  routing_order: 1,
  role_label: 'Signer',
  name: 'RLS matrix signer',
  email: 'signer@rls.test',
  delivery_mode: 'link',
  require_email_otp: 'false',
  status: 'waiting',
});
const signTokenRow = (org: string, envelopeId: string, signerId: string, createdBy: string) => ({
  org_id: org,
  id: randomUUID(),
  envelope_id: envelopeId,
  signer_id: signerId,
  token_sha256: hex64(),
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  created_by: createdBy,
});
// eSign Slice 2 (docs/plan/esign.md section 2.2, #3510): parent rows for ludy_sign.* template and CA factories.
// One ca_connection per org is seeded first as admin (ca_connection is MACHINERY with zero login role grants, so
// ca_signing_request reuses that seeded id instead of inserting a MACHINERY row inside login-role insert controls).
const signCaConnectionOf = new Map<string, string>();
const signCaConnectionRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  provider: 'sandbox',
  label: 'RLS matrix sandbox CA',
  status: 'active',
  key_id: 'rls-matrix',
  secret_envelope: '\\x00',
  created_by: o.owner,
});
const signTemplateRow = (o: { id: string; owner: string; file: string }) => {
  const sha256 = hex64();
  return {
    org_id: o.id,
    id: randomUUID(),
    title: 'RLS matrix template',
    routing_mode: 'parallel',
    source_file_id: o.file,
    source_storage_key: `org/${o.id}/${sha256}`,
    source_generation: '1',
    source_sha256: sha256,
    inspect_status: 'pending',
    status: 'draft',
    created_by: o.owner,
  };
};
const signTemplateRoleRow = (org: string, templateId: string) => ({
  org_id: org,
  id: randomUUID(),
  template_id: templateId,
  role_key: 'r1',
  signer_role: 'signer',
  role_label: 'Signer',
  routing_order: 1,
  delivery_mode: 'link',
  require_email_otp: 'false',
});
const signWebhookRow = (o: { id: string; owner: string }) => ({
  org_id: o.id,
  id: randomUUID(),
  url: 'https://hooks.example.com/ludy-sign',
  events: '{sign.envelope.completed}',
  enabled: 'true',
  key_id: 'rls-matrix',
  secret_envelope: 'A'.repeat(16),
  secret_hint: 'whk_00000000',
  created_by: o.owner,
});
// eSign Slice 8a (#6296, step 1 of 2): one active, inspected PDF template with one dynamic external role is seeded once per org
// during beforeAll adminTx so login-role insert controls for bulk_send* do not trip template_guard()'s SIGN_TEMPLATE_SYSTEM_ONLY check.
const signBulkTemplateOf = new Map<string, { templateId: string; roleKey: string }>();
const signBulkSendSetup = (o: { id: string; owner: string; file: string }) => {
  const setup: Row[] = [];
  let cached = signBulkTemplateOf.get(o.id);
  if (!cached) {
    const sha256 = hex64();
    const storageKey = `org/${o.id}/${sha256}`;
    const pdfFile = {
      org_id: o.id,
      id: randomUUID(),
      sha256,
      storage_key: storageKey,
      filename: 'bulk-template.pdf',
      content_type: 'application/pdf',
      size_bytes: 1,
      source: 'upload',
    };
    const template = {
      ...signTemplateRow(o),
      source_file_id: pdfFile.id,
      source_storage_key: storageKey,
      source_generation: '1',
      source_sha256: sha256,
      status: 'active',
      inspect_status: 'passed',
      page_count: 1,
    };
    const role = { ...signTemplateRoleRow(o.id, template.id), role_key: 'signer' };
    cached = { templateId: template.id, roleKey: role.role_key };
    signBulkTemplateOf.set(o.id, cached);
    setup.push(
      { table: 'ludy_kernel.file', values: pdfFile },
      { table: 'ludy_sign.template', values: template },
      { table: 'ludy_sign.template_role', values: role },
    );
  }
  const bulkSend = {
    org_id: o.id,
    id: randomUUID(),
    template_id: cached.templateId,
    title: 'RLS matrix bulk send',
    target_role_key: cached.roleKey,
    delivery_mode: 'email',
    recipient_count: 1,
    created_by: o.owner,
  };
  return { setup, bulkSend };
};
// An org has one opening entry in force, and an opening invoice (#6898) can only hang on a line of it (the check trigger refuses any other entry): the first factory call for an org builds it (the seed's,
// committed, dated 2000-01-01 so every entry of the fixture comes after it) and every later call names it, as a probe's own transaction cannot post a second one.
const openingEntries = new Map<string, string>();
// A bank-line voucher link (#8168) requires an unlinked posted bank voucher whose journal_entry already exists (tenant roles hold no INSERT on journal_entry). The first factory call for an org (beforeAll, as admin)
// seeds both the linked voucher and one spare unlinked posted voucher cached here; every later probe links a fresh bank_line to the cached spare voucher and rolls back.
const bankLineLinkProbeVouchers = new Map<string, string>();
// An ad invoice posting (#9174) names a posted journal voucher (tenant roles hold no INSERT on journal_entry) and its proposal: the first factory call for an org (beforeAll, as admin) seeds both and caches them here.
const adInvoicePostingProbeRefs = new Map<string, { voucher: string; proposal: string }>();
const journalEntry = (org: string, id: string): Row => ({
  table: 'ludy_finance.journal_entry',
  values: { org_id: org, id, entry_date: '2026-10-01', description: 'rls matrix', source_type: 'rls.matrix', source_id: randomUUID() },
});

// One factory per table with org_id. Each builds a valid row for the given org; the probes use the same factory
// for the actor's own org (which must be accepted where the role may write) and for the other org (which must be
// refused), so a denial cannot come from a malformed row. Kept in table-name order (plain string sort; the catalog
// test checks it), so a new factory goes at its own place instead of at the end, where parallel PRs would conflict.
const ROW_FACTORIES: Record<string, RowFactory> = {
  // Ads (ADR-0040, #2217): an ad account of a connected ad platform, in an entity (the org's default, by its trigger b_legal_entity).
  // One per connection, so every row has a connection of its own. Tenant roles update some columns only (a column grant), so
  // the update probes assign the name to itself.
  'ludy_ads.ad_account': {
    update: { set: 'name = name' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' },
      };
    },
  },
  // The post rows of the automated Boost (W6, #6511): one per published post a rule looked at, launched or waiting for a person. The entity is the account's (b_legal_entity, the composite
  // foreign key). Written by the system context alone in the rule's run; only the launch id is set afterwards, so the update probes assign it to itself.
  'ludy_ads.ad_autoboost_post': {
    update: { set: 'launch_id = launch_id' },
    noInsertControl: 'only the system inserts a post row, in the automated Boost run of an enabled rule; every other context of the org is refused by its guard (ads-autoboost.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const page = channelConnectionRow(o);
      const account = randomUUID();
      const rule = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.channel_connection', values: page },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
          {
            table: 'ludy_ads.ad_autoboost_rule',
            values: { org_id: o.id, id: rule, ad_account_id: account, currency: 'VND', monthly_cap: '1000000', daily_budget: '100000', days: 3, objective: 'traffic', audience: 'vn_all', page_connection_id: page.id, threshold: '2', within_days: 7 },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), rule_id: rule, ad_account_id: account, post_id: randomUUID(), outcome: 'needs_approval', amount: '300000' },
      };
    },
  },
  // The automated Boost rule of an ad account (W6, #6511): one per account, with the frozen values its standing approval covers. The entity is the account's (b_legal_entity, the composite
  // foreign key). Tenant roles update some columns only (a column grant; the guard holds who changes what), so the update probes assign the daily budget to itself. A rule is written
  // only by the execution of its approved ads.autoboost.enable proposal (turning on) or by an owner or admin (turning off); the seed rows are inserted outside any org context.
  'ludy_ads.ad_autoboost_rule': {
    update: { set: 'daily_budget = daily_budget' },
    noInsertControl: 'only the execution of an approved ads.autoboost.enable proposal inserts a rule, in a context of its org; every other context of the org is refused by its guard (ads-autoboost.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const page = channelConnectionRow(o);
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.channel_connection', values: page },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          ad_account_id: account,
          currency: 'VND',
          monthly_cap: '1000000',
          daily_budget: '100000',
          days: 3,
          objective: 'traffic',
          audience: 'vn_all',
          page_connection_id: page.id,
          threshold: '2',
          within_days: 7,
        },
      };
    },
  },
  // #13209 (Wave K4 Step 0): Uy Autopilot idempotent action log (auto_pause, auto_budget_lower, auto_rebalance, escalations).
  // Entity is the account's (b_legal_entity, composite FK); written by the system sweep alone; tenant roles update state/telemetry columns only.
  'ludy_ads.ad_autopilot_action': {
    update: { set: 'state = state' },
    noInsertControl: 'only the system context inserts an autopilot action during the sweep of an active approved policy; every other context of the org is refused by its guard (ads-autopilot.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      const policy = randomUUID();
      const policyHash = hex64();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01', result_kind: 'purchases' } },
          {
            table: 'ludy_ads.ad_autopilot_policy',
            values: {
              org_id: o.id,
              id: policy,
              ad_account_id: account,
              weekly_cap: '500000',
              monthly_cap: '2000000',
              currency: 'VND',
              result_kind: 'purchases',
              max_zero_result_spend: '200000',
              policy_hash: policyHash,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          policy_id: policy,
          ad_account_id: account,
          idempotency_key: `rls-${randomUUID()}`,
          action_kind: 'auto_pause',
          spend_delta: '0',
          reason_code: 'zero_result_bleeder',
          policy_hash: policyHash,
        },
      };
    },
  },
  // #13209 (Wave K4 Step 0): Uy Autopilot standing guardrail policy, one per ad account. Entity is the account's (b_legal_entity, composite FK).
  // Activated or mutated only inside an approved ads.autopilot.policy_activate R3 proposal; paused/revoked directly by owner, admin, or system kill switch.
  'ludy_ads.ad_autopilot_policy': {
    update: { set: 'weekly_cap = weekly_cap' },
    noInsertControl: 'only the execution of an approved ads.autopilot.policy_activate proposal inserts a policy, in a context of its org; every other context of the org is refused by its guard (ads-autopilot.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01', result_kind: 'purchases' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          ad_account_id: account,
          weekly_cap: '500000',
          monthly_cap: '2000000',
          currency: 'VND',
          result_kind: 'purchases',
          max_zero_result_spend: '200000',
          policy_hash: hex64(),
        },
      };
    },
  },
  // A campaign draft of an ad account (W1, #2295): one campaign with its ad set and its ad, the plan an owner or admin submits for approval. The
  // entity is the account's (b_legal_entity, the composite foreign key). Tenant roles update the plan's columns and its status (the guard trigger
  // holds the status to its transitions and freezes a submitted plan), so the update probes assign the name to itself.
  'ludy_ads.ad_campaign_draft': {
    update: { set: 'name = name' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, name: 'RLS matrix draft', objective: 'traffic', created_by: o.owner },
      };
    },
  },
  // A request to the AI coworker for a campaign draft (W1b, #2295): the member's brief and objective for one ad account, in the account's
  // entity (b_legal_entity, the composite foreign key). A member inserts it in their own name (the guard stamps who and when and holds the
  // state to requested); only the system context settles it, and no tenant role updates or deletes a row, so there is no update probe.
  'ludy_ads.ad_campaign_request': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, objective: 'traffic', brief: 'RLS matrix request', requested_by: o.owner },
      };
    },
  },
  // #13207 (Wave K2, graduated from Step 0 #13214): AI Creative Asset Studio visual + copy asset bound to ludy_kernel.file (source 'social'). Tenant roles update copy/status only (column grant); never keys, file_id, origin, or created_by.
  'ludy_ads.ad_creative_asset': {
    update: { set: 'headline = headline' },
    make: (o) => {
      const sha256 = hex64();
      const file = { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'creative.png', content_type: 'image/png', size_bytes: 1, source: 'social' };
      return {
        setup: [{ table: 'ludy_kernel.file', values: file }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          file_id: file.id,
          aspect_ratio: '1:1',
          headline: 'RLS matrix creative headline',
          primary_text: 'RLS matrix creative primary text',
          cta: 'learn_more',
          prompt_summary: '',
          origin: 'template',
          status: 'draft',
          created_by: o.owner,
        },
      };
    },
  },
  // #13207 (Wave K2, graduated from Step 0 #13214): member request for AI or deterministic template creative generation. Born waiting (requested); only the system context settles it once; no tenant role updates or deletes a row, so there is no update probe.
  'ludy_ads.ad_creative_request': {
    make: (o) => ({
      setup: [],
      row: {
        org_id: o.id,
        id: randomUUID(),
        objective: 'traffic',
        aspect_ratio: '1:1',
        mode: 'template',
        brief: 'RLS matrix creative request',
        requested_by: o.owner,
      },
    }),
  },
  // The org's one row of spend-flag thresholds (#2378): how many days of a month must be over before the pace is judged, and by what factor a
  // day or a campaign's cost per result may exceed its share or its median. A NULL threshold means the default. Org-wide, so no entity. Tenant
  // roles update the thresholds and who set them only (a column grant), so the update probes assign a threshold to itself.
  'ludy_ads.ad_flag_setting': {
    update: { set: 'pace_min_days = pace_min_days' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command (ads.db.test.ts tests it)',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // A platform-issued monthly billing invoice of an ad account (Ads slice D, #6735, step 0): the entity is the account's
  // (b_legal_entity, and the composite foreign key). Tenant roles update the invoice fields and stored file link only
  // (a column grant), never the keys, so the update probes assign amount to itself.
  'ludy_ads.ad_invoice': {
    update: { set: 'amount = amount' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          ad_account_id: account,
          external_invoice_id: `inv-${tag()}`,
          month: '2026-10',
          amount: '1000000',
          currency: 'VND',
        },
      };
    },
  },
  // The launch ledger (W2-2, #2296): the row an approved plan of an ad account leaves behind, with the commitment it holds against the spend caps. The
  // entity is the account's (b_legal_entity, the composite foreign key). Tenant roles update its state columns only (a column grant; the guard holds the
  // moves), so the update probes assign the step to itself. A launch is inserted by the execution of the approved proposal of its plan alone.
  'ludy_ads.ad_launch': {
    update: { set: 'step = step' },
    noInsertControl: 'only the execution of an approved ads.campaign.launch proposal inserts a launch, in a context of its org; every other context of the org is refused by its guard (ads-launch-ledger.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      const draft = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
          { table: 'ludy_ads.ad_campaign_draft', values: { org_id: o.id, id: draft, ad_account_id: account, name: 'RLS matrix launch', objective: 'traffic', created_by: o.owner } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          ad_account_id: account,
          draft_id: draft,
          proposal_id: randomUUID(),
          plan_hash: `sha256:${hex64()}`,
          currency: 'VND',
          daily_budget: '100000',
          start_on: '2031-01-01',
          end_on: '2031-01-10',
          amount: '1000000',
          commit_until: '2031-01-10',
          created_by: o.owner,
        },
      };
    },
  },
  // The changes of a running ad (W4, #3835): one row per requested change of a live launch's campaign, ad set or ad (pause, resume, archive, a lower or raised daily budget,
  // a shorter or longer schedule), with the values it moves from and to and its state. The entity is the account's (b_legal_entity, the composite foreign key). Tenant roles
  // update its state columns only (a column grant; the guard holds who moves what), so the update probes assign the state to itself. A row is inserted by an owner or an admin
  // for a change that cannot raise spend, or by the execution of the approved proposal of its own command, for a live launch with a recorded object, and nothing else.
  'ludy_ads.ad_manage_change': {
    update: { set: 'state = state' },
    noInsertControl: 'only an owner or an admin inserts a change, in a context of its org, for a live launch with a recorded object, and the ones that can raise spend only inside the execution of their approved proposal; every other context of the org is refused by its guard (ads.db.test.ts and ads-manage.db.test.ts test it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      const draft = randomUUID();
      const launch = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
          { table: 'ludy_ads.ad_campaign_draft', values: { org_id: o.id, id: draft, ad_account_id: account, name: 'RLS matrix change', objective: 'traffic', created_by: o.owner } },
          {
            table: 'ludy_ads.ad_launch',
            values: {
              org_id: o.id,
              id: launch,
              ad_account_id: account,
              draft_id: draft,
              proposal_id: randomUUID(),
              plan_hash: `sha256:${hex64()}`,
              currency: 'VND',
              daily_budget: '100000',
              start_on: '2031-01-01',
              end_on: '2031-01-10',
              amount: '1000000',
              commit_until: '2031-01-10',
              created_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, launch_id: launch, kind: 'pause', slot: 'campaign', level: 'campaign', object_id: `rls-${randomUUID()}`, requested_by: o.owner },
      };
    },
  },
  // What a launch created at the platform (W2-3, #2296): one row per object of a launch (campaign, ad set, creative, ad) with the platform's id and the name
  // that carries the launch's tag, written by the launch job's record step alone. The entity is the account's (b_legal_entity, the composite foreign key);
  // tenant roles update the status columns only (a column grant), so the update probes assign the configured status to itself.
  'ludy_ads.ad_object': {
    update: { set: 'configured_status = configured_status' },
    noInsertControl: "only the system inserts an object, in the launch job's record step, for a launch that is running; every other context of the org is refused by its guard (the W2-3 tests cover it)",
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      const draft = randomUUID();
      const launch = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
          { table: 'ludy_ads.ad_campaign_draft', values: { org_id: o.id, id: draft, ad_account_id: account, name: 'RLS matrix object', objective: 'traffic', created_by: o.owner } },
          {
            table: 'ludy_ads.ad_launch',
            values: {
              org_id: o.id,
              id: launch,
              ad_account_id: account,
              draft_id: draft,
              proposal_id: randomUUID(),
              plan_hash: `sha256:${hex64()}`,
              currency: 'VND',
              daily_budget: '100000',
              start_on: '2031-01-01',
              end_on: '2031-01-10',
              amount: '1000000',
              commit_until: '2031-01-10',
              created_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, launch_id: launch, slot: 'campaign', level: 'campaign', external_id: `rls-${randomUUID()}`, name: 'RLS matrix object ludy:0000000000' },
      };
    },
  },
  // Running ads (ADR-0043, #2294, W0): the org's one row of switches, the write switch and the block on launches. Org-wide, so no
  // entity. Tenant roles update the two switches and who set them only (a column grant), so the update probes assign the write
  // switch to itself.
  'ludy_ads.ad_org_setting': {
    update: { set: 'write_enabled = write_enabled' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); the seed already holds it',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // A spend cap of the org or of one ad account, a row per change (the history, the latest is the cap): written once and never
  // changed or deleted by a tenant role.
  'ludy_ads.ad_spend_cap': {
    noInsertControl: 'only a signed-in owner of the org inserts a cap, and the database stamps its id, who and when; every other context of the org is refused by its guard (ads.db.test.ts tests it)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: { org_id: o.id, id: randomUUID(), scope: 'account', ad_account_id: account, period: 'daily', amount: '1000000', currency: 'VND', set_by: o.owner },
      };
    },
  },
  // A day of one object of an ad account, as its platform reported it: the entity is the account's (b_legal_entity, and the
  // composite foreign key). Tenant roles update the figures and the object's name only, never the keys (a column grant), so the
  // update probes assign the spend to itself: a column the role is granted, so a refusal can only come from the row policy.
  'ludy_ads.ad_spend_day': {
    update: { set: 'spend = spend' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, level: 'account', external_object_id: connection.external_account_id, day: '2026-10-01', currency: 'VND', spend: '1000', impressions: 10, clicks: 1 },
      };
    },
  },
  // #2474 (Step 1, graduated from Step 0 #9752): lightweight PDPL-safe org ad-draft style preference memory for Uy (PRIMARY KEY (org_id, id), UNIQUE (org_id),
  // apply_tenant_rls, RESTRICTIVE member_vy_sealed_closed, column-level GRANT UPDATE on style fields).
  'ludy_ads.ad_style_profile': {
    noInsertControl: 'one row per org (PRIMARY KEY (org_id, id), UNIQUE (org_id)); owners/admins manage via ads.style_profile.set and drafters update hints on AI draft edits (ads-style-profile.db.test.ts tests it)',
    make: (o) => ({
      setup: [],
      row: {
        org_id: o.id,
        id: randomUUID(),
        tone: 'balanced',
        headline_length: 'balanced',
        cta_style: 'auto',
      },
    }),
    update: { set: 'tone = tone' },
  },
  // One sync of an ad account: written once, never changed or deleted by a tenant role (the worker's prune deletes it).
  'ludy_ads.ad_sync_run': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandbox_ads' };
      const account = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_account', values: { org_id: o.id, id: account, channel_connection_id: connection.id, provider: 'sandbox_ads', external_account_id: connection.external_account_id, name: 'RLS matrix ads', backfill_from: '2025-10-01' } },
        ],
        row: { org_id: o.id, id: randomUUID(), ad_account_id: account, status: 'ok' },
      };
    },
  },
  // The revoke at the platform of a closed ads connection's token (W2-1, #2296): its state, count and next try, never the token (that is in
  // ludy_ads.ad_token_seal, definer-only). Written by definers alone (the system's command calls one): no tenant role inserts, updates or deletes a row.
  'ludy_ads.ad_token_revoke': {
    systemWritesOnly: 'only the system context and the revoke definers write the state of a revoke (#2296); a member context is refused',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandboxwrite_ads' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), connection_id: connection.id, provider: 'sandboxwrite_ads', external_account_id: connection.external_account_id, kind: 'write', reason: 'switch_off' },
      };
    },
  },
  // The sealed copy of that token (W2-1, #2296): one row per revoke, with the key and the envelope, definer-only like ludy_kernel.credential.
  'ludy_ads.ad_token_seal': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'sandboxwrite_ads' };
      const revoke = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_ads.ad_token_revoke', values: { org_id: o.id, id: revoke, connection_id: connection.id, provider: 'sandboxwrite_ads', external_account_id: connection.external_account_id, kind: 'write', reason: 'switch_off' } },
        ],
        row: { org_id: o.id, revoke_id: revoke, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #13108 (Wave J1, graduated from Step 0 #13117): org-scoped outbound Ad Conversions API destinations (user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_ads.conversion_destination': {
    make: (o) => ({ row: adsConversionDestinationRow(o) }),
  },
  // #13108 (Wave J1, graduated from Step 0 #13117): definer-only CredentialBroker-sealed API token envelope per outbound Ad Conversions API destination (MACHINERY, zero grants to login/tenant roles).
  'ludy_ads.conversion_destination_secret': {
    make: (o) => {
      const destination = adsConversionDestinationRow(o);
      return {
        setup: [{ table: 'ludy_ads.conversion_destination', values: destination }],
        row: { org_id: o.id, id: randomUUID(), destination_id: destination.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #13108 (Wave J1, graduated from Step 0 #13117): hashed outbound Ad Conversions API delivery ledger (user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_ads.conversion_event_log': {
    make: (o) => {
      const destination = adsConversionDestinationRow(o);
      return {
        setup: [{ table: 'ludy_ads.conversion_destination', values: destination }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          destination_id: destination.id,
          source_type: 'sales_order',
          source_id: randomUUID(),
          event_id: hex64(),
          event_name: 'Purchase',
          event_time: '2026-12-01T00:00:00Z',
          value_amount: '500000.0000',
          currency: 'VND',
          status: 'queued',
          transport_mode: 'stub',
        },
      };
    },
  },
  // #13108 (Wave J1, graduated from Step 0 #13117): explicit per-party VN PDPL ad-conversion marketing/analytics consent state, keyed by (org_id, party_id).
  'ludy_ads.party_conversion_consent': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS CAPI consent party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          consent_status: 'granted',
          consent_source: 'crm_manual',
          recorded_by: o.owner,
          granted_at: '2026-12-01T00:00:00Z',
        },
      };
    },
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): deterministic anomaly alert with optional AI summary.
  'ludy_analytics.anomaly_alert': {
    make: (o) => {
      const source = randomUUID();
      return {
        setup: [
          { table: 'ludy_analytics.data_source', values: { org_id: o.id, id: source, kind: 'ludy_internal', layer: 'rollup', name: `RLS analytics ${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          source_id: source,
          metric_key: `revenue_${tag()}`,
          metric_date: '2026-12-01',
          baseline_numeric: '1000000.000000',
          actual_numeric: '1250000.000000',
          delta_pct: '25.0000',
          currency_code: 'VND',
          severity: 'warning',
        },
      };
    },
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): pre-aggregated cohort retention row (D1/D7/D30).
  'ludy_analytics.cohort_retention_daily': {
    make: (o) => {
      const source = randomUUID();
      return {
        setup: [
          { table: 'ludy_analytics.data_source', values: { org_id: o.id, id: source, kind: 'ga4', layer: 'rollup', name: `RLS cohort ${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), source_id: source, cohort_date: '2026-12-01', day_offset: 7, cohort_size: 100, retained_count: 42 },
      };
    },
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): configured analytics data source (rollup, live_query, or fallback).
  'ludy_analytics.data_source': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), kind: 'ludy_internal', layer: 'rollup', name: `RLS source ${tag()}` },
    }),
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): Layer 1 daily metric rollup row.
  'ludy_analytics.metric_daily': {
    make: (o) => {
      const source = randomUUID();
      return {
        setup: [
          { table: 'ludy_analytics.data_source', values: { org_id: o.id, id: source, kind: 'ludy_internal', layer: 'rollup', name: `RLS metric ${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          source_id: source,
          metric_date: '2026-12-01',
          metric_key: 'revenue_total',
          dimension_hash: `dim_${tag()}`,
          value_numeric: '2500000.000000',
          currency_code: 'VND',
          sample_count: 10,
        },
      };
    },
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): daily Layer 2 live-query byte budget tracker (D-3: 1 GiB/query, 10 GiB/day defaults).
  'ludy_analytics.query_usage_daily': {
    make: (o) => {
      const source = randomUUID();
      return {
        setup: [
          { table: 'ludy_analytics.data_source', values: { org_id: o.id, id: source, kind: 'bigquery', layer: 'live_query', name: `RLS bq ${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), connection_id: source, usage_date: '2026-12-01', query_count: 1, bytes_billed: 1048576 },
      };
    },
  },
  // #9060 (Analytics V1 Wave 1 Slice 1, step 0 of 2): saved read-only analytics view.
  'ludy_analytics.saved_view': {
    make: (o) => {
      const source = randomUUID();
      return {
        setup: [
          { table: 'ludy_analytics.data_source', values: { org_id: o.id, id: source, kind: 'ludy_internal', layer: 'rollup', name: `RLS view ${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), source_id: source, name: `RLS view ${tag()}`, chart_type: 'line', created_by: o.owner },
      };
    },
  },
  // #9550 (step 0): CRM manual meeting, call, and note activity log (deal_id nullable, REVOKE DELETE soft-deleted via deleted_at, column-level GRANT UPDATE, RESTRICTIVE insert/update). Lands in PENDING_TABLES before its migration.
  'ludy_crm.activity_log': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        kind: 'call',
        channel: 'phone',
        party_id: o.party,
        title: `RLS activity ${tag()}`,
        summary: 'RLS test activity summary',
        created_by_user_id: o.owner,
      },
    }),
    update: { set: 'title = title' },
  },
  // #12847 (Wave I3, graduated from Step 0 #12853): append-only external collaborator (CTV/KOC) commission ledger (accrual, clawback, settlement; NUMERIC(20,4), apply_tenant_rls, APPEND_ONLY: UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.affiliate_commission_ledger': {
    make: (o) => {
      const partyId = randomUUID();
      const partnerId = randomUUID();
      const code = `CTV${tag().toUpperCase()}`;
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, name: 'RLS affiliate ledger party' } },
          {
            table: 'ludy_crm.affiliate_partner',
            values: {
              org_id: o.id,
              id: partnerId,
              party_id: partyId,
              code,
              code_norm: code,
              rate_kind: 'percent',
              rate_value: '10.0000',
              currency: 'VND',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          affiliate_partner_id: partnerId,
          statement_month: '2026-12',
          entry_kind: 'settlement',
          amount: '-100000.0000',
          currency: 'VND',
          actor_user_id: o.owner,
        },
      };
    },
  },
  // #12847 (Wave I3, graduated from Step 0 #12853): external collaborator (CTV/KOC) affiliate partner registration (single-level only, UNIQUE (org_id, party_id), UNIQUE (org_id, code_norm), NUMERIC(20,4) rate, apply_tenant_rls, REVOKE DELETE).
  'ludy_crm.affiliate_partner': {
    make: (o) => {
      const partyId = randomUUID();
      const code = `CTV${tag().toUpperCase()}`;
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, name: 'RLS affiliate partner party' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          code,
          code_norm: code,
          rate_kind: 'percent',
          rate_value: '10.0000',
          currency: 'VND',
          status: 'active',
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12390 (Wave F4, graduated from Step 0 #12398): cross-channel UTM and source attribution touches per party and deal-creation snapshot (org_id, PRIMARY KEY (org_id, id), apply_tenant_rls).
  'ludy_crm.attribution_touch': {
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, name: 'RLS attribution party' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          touch_role: 'last',
          source_kind: 'landing_page',
          source_ref_id: `rls-${tag()}`,
          utm_source: 'facebook',
          utm_medium: 'cpc',
          utm_campaign: 'rls-campaign',
          utm_content: 'hero',
          referrer_host: 'ludy.vn',
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #1318: a visitor's booking of an event type, holding an event on the host's calendar.
  'ludy_crm.booking': {
    make: (o) => {
      const eventType = randomUUID();
      const event = randomUUID();
      const start = new Date(Date.UTC(2031, 0, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          { table: 'ludy_crm.event_type', values: { org_id: o.id, id: eventType, slug: `rls-${tag()}`, title: 'RLS matrix event type', duration_min: 30, host_user_id: o.owner, created_by: o.owner } },
          {
            table: 'ludy_kernel.calendar_event',
            values: { org_id: o.id, id: event, user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', kind: 'booking', created_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          event_type_id: eventType,
          calendar_event_id: event,
          starts_at: start.toISOString(),
          ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
          status: 'confirmed',
          visitor_name: 'RLS matrix visitor',
          email: 'visitor@rls.example',
          time_zone: 'Asia/Ho_Chi_Minh',
        },
      };
    },
  },
  // #1382: a member's booking feed address (the SHA-256 of its token); the member makes and revokes it.
  'ludy_crm.booking_feed': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, token_sha256: hex64() } }) },
  // #6829 (Zalo ZNS booking reminders, step 0b): one row per org (UNIQUE (org_id)) holding the owner-approved fixed template and monthly VND cap. Lands in PENDING_TABLES before its migration.
  'ludy_crm.booking_zns_config': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only the org owner with fresh MFA writes it through crm.booking.zns_config_set (crm-booking-zns.db.test.ts tests it)',
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'zalo_oa', external_account_id: `rls-zalo-${tag()}`, display_name: 'RLS Zalo OA', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          enabled: 'false',
          channel_connection_id: conn,
          template_id: 'rls_tmpl_1',
          template_name: 'RLS booking reminder',
          template_preview: 'Reminder for {{customer_name}}',
          unit_cost_vnd: '350.00',
          monthly_cap_vnd: '10000.00',
          approved_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
  },
  // #6829 (Zalo ZNS booking reminders, step 0b): monthly VND cap ledger and delivery state per ZNS booking reminder send. Lands in PENDING_TABLES before its migration.
  'ludy_crm.booking_zns_send': {
    make: (o) => {
      const eventType = randomUUID();
      const event = randomUUID();
      const booking = randomUUID();
      const conn = randomUUID();
      const start = new Date(Date.UTC(2031, 0, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          { table: 'ludy_crm.event_type', values: { org_id: o.id, id: eventType, slug: `rls-${tag()}`, title: 'RLS ZNS event type', duration_min: 30, host_user_id: o.owner, created_by: o.owner } },
          {
            table: 'ludy_kernel.calendar_event',
            values: { org_id: o.id, id: event, user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', kind: 'booking', created_by: o.owner },
          },
          {
            table: 'ludy_crm.booking',
            values: {
              org_id: o.id,
              id: booking,
              event_type_id: eventType,
              calendar_event_id: event,
              starts_at: start.toISOString(),
              ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
              status: 'confirmed',
              visitor_name: 'RLS ZNS visitor',
              email: 'zns@rls.example',
              time_zone: 'Asia/Ho_Chi_Minh',
            },
          },
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'zalo_oa', external_account_id: `rls-zalo-${tag()}`, display_name: 'RLS Zalo OA', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          booking_id: booking,
          channel_connection_id: conn,
          template_id: 'rls_tmpl_1',
          month_key: '2026-12',
          lead: '24h',
          cost_vnd: '350.00',
          status: 'queued',
        },
      };
    },
  },
  // #9552 (graduated from Step 0 #9611): partner pitch deck & company profile 3-column verifiable dossier (org_id scoped, REVOKE DELETE, column-level GRANT UPDATE, narrow mcp_engage_write UPDATE for tainted mcpResearch).
  'ludy_crm.company_dossier': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        party_id: o.party,
        source_filename: `deck-${tag()}.pdf`,
        status: 'ready',
        created_by_user_id: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #12122 (Wave D2, graduated from Step 0 #12140): tenant-scoped CRM custom field definition for contacts, companies, and deals with explicit PDPL data_class (`internal` or `pii`).
  'ludy_crm.custom_field_definition': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        entity_type: 'company',
        key: `rls_cf_${tag()}`,
        name: `RLS field ${tag()}`,
        field_type: 'text',
        data_class: 'internal',
        position: customFieldPosition++,
        created_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // #12122 (Wave D2, graduated from Step 0 #12140): typed CRM custom field values on contacts, companies, and deals with provenance (`human` | `ai_accepted`).
  'ludy_crm.custom_field_value': {
    make: (o) => {
      const fieldId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.custom_field_definition',
            values: {
              org_id: o.id,
              id: fieldId,
              entity_type: 'company',
              key: `rls_cfv_${tag()}`,
              name: `RLS value field ${tag()}`,
              field_type: 'text',
              data_class: 'internal',
              position: customFieldPosition++,
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          field_id: fieldId,
          entity_type: 'company',
          entity_id: o.party,
          party_id: o.party,
          text_value: 'RLS matrix custom value',
          source: 'human',
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12508 (Wave G4, graduated from Step 0 #12532): post-order and post-booking CSAT feedback links, ratings, consent-gated verified testimonials,
  // and 1-3 star churn recovery state (org_id, PRIMARY KEY (org_id, id), SHA-256 token_hash only, apply_tenant_rls,
  // column-level GRANT UPDATE, and RESTRICTIVE human/system insert and update policies).
  'ludy_crm.customer_feedback': {
    update: { set: 'revoked_at = revoked_at' },
    make: (o) => {
      const eventType = randomUUID();
      const event = randomUUID();
      const booking = randomUUID();
      const start = new Date(Date.UTC(2031, 0, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          { table: 'ludy_crm.event_type', values: { org_id: o.id, id: eventType, slug: `rls-${tag()}`, title: 'RLS feedback event type', duration_min: 30, host_user_id: o.owner, created_by: o.owner } },
          {
            table: 'ludy_kernel.calendar_event',
            values: { org_id: o.id, id: event, user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', kind: 'booking', created_by: o.owner },
          },
          {
            table: 'ludy_crm.booking',
            values: {
              org_id: o.id,
              id: booking,
              event_type_id: eventType,
              calendar_event_id: event,
              party_id: o.party,
              starts_at: start.toISOString(),
              ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
              status: 'confirmed',
              visitor_name: 'RLS feedback visitor',
              email: 'visitor@rls.example',
              time_zone: 'Asia/Ho_Chi_Minh',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: o.party,
          source_kind: 'booking',
          booking_id: booking,
          token_hash: hex64(),
          expires_at: new Date(start.getTime() + 86_400_000).toISOString(),
          created_by: o.owner,
        },
      };
    },
  },
  // #12389 (Wave F3 Step 0): public capability-token link for the unified Customer Self-Service Hub (/-/customer#<token>),
  // storing SHA-256 token hash only, column-level GRANT UPDATE (revoked_at, revoked_by), and RESTRICTIVE human/system insert and update policies.
  'ludy_crm.customer_portal_link': {
    update: { set: 'revoked_at = revoked_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        party_id: o.party,
        token_sha256: hex64(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        created_by: o.owner,
      },
    }),
  },
  // #12507 (Wave G3, Step 0): per-canonical-party deterministic customer referral code (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, party_id), UNIQUE (org_id, code), apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.customer_referral_code': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS referral party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          code: `REF_${tag().toUpperCase()}`,
          status: 'active',
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'status = status' },
  },
  // #12506 (Wave G2, Step 0): customer prepaid service package holding total and remaining session balance (org_id, PRIMARY KEY (org_id, id), composite FKs, NUMERIC(20,4) price, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.customer_service_pack': {
    make: (o) => {
      const templateId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.service_pack_template',
            values: {
              org_id: o.id,
              id: templateId,
              name: `RLS service pack ${tag()}`,
              total_sessions: 10,
              price: '3500000.0000',
              currency: 'VND',
              validity_days: 90,
              active: 'true',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: o.party,
          template_id: templateId,
          name: 'RLS matrix service pack',
          total_sessions: 10,
          remaining_sessions: 10,
          price: '3500000.0000',
          currency: 'VND',
          status: 'active',
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // A deal of the CRM pipeline (#2225): on a party of the org and in an open stage made for the row. Tenant roles write
  // it whole but who created it and its ids, so the update probe assigns a column they may change.
  'ludy_crm.deal': {
    make: (o) => {
      const stage = randomUUID();
      return {
        setup: [{ table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } }],
        row: { org_id: o.id, id: randomUUID(), party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner },
      };
    },
    update: { set: 'title = title' },
  },
  // The next step the daily stale-deal rule raises for a deal (#2381): a reason code and dates on an open deal of the org, no text. Only the system
  // context inserts one (the row policy, so a member context's insert is refused and has no control here); a member with a write role marks it done
  // or snoozes it (the guard trigger holds each actor to its transitions), so the update probes assign a column to itself. One open step per deal (a
  // partial unique index): every row gets an open deal of its own, in a stage made for it.
  'ludy_crm.deal_next_step': {
    update: { set: 'snoozed_until = snoozed_until' },
    noInsertControl: 'only the system context raises a next step (the daily rule); a member context is refused (crm-stale-deals.db.test.ts tests it)',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), deal_id: deal, reason: 'no_activity', assignee_user_id: o.owner, since_on: '2026-10-01' },
      };
    },
  },
  // The org's one row of deal settings (#2381): after how many days without a change an open deal raises a next step. Tenant roles update the days and
  // who set them only (a column grant), so the update probes assign the days to themselves.
  'ludy_crm.deal_setting': {
    update: { set: 'stale_days = stale_days' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command (crm-stale-deals.db.test.ts tests it)',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // #9188: append-only CRM deal stage transition history (org_id, PRIMARY KEY (org_id, id), apply_tenant_rls, APPEND_ONLY: UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.deal_stage_history': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), deal_id: deal, to_stage_id: stage, changed_by: o.owner },
      };
    },
  },
  // #9313 (Step 1): event-driven Dy pre-staged action bundles (staged only by system worker or sealed engage MCP context; updated only by owner/admin/member or system; DELETE revoked).
  'ludy_crm.dy_action_bundle': {
    noInsertControl: 'only the system worker or sealed engage MCP context stages Dy action bundles; a user context is refused (crm-dy-bundles.db.test.ts tests it)',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const bundleId = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
        ],
        row: {
          org_id: o.id,
          id: bundleId,
          deal_id: deal,
          party_id: o.party,
          source_kind: 'meeting_published',
          source_id: randomUUID(),
          source_occurred_at: new Date().toISOString(),
          idempotency_key: `rls-${bundleId}`,
          origin: 'builtin',
          coworker: 'sales',
          status: 'pending',
          items: JSON.stringify({
            dealNote: { summary: 'RLS test note', nextStep: null, dueOn: null },
            replyDraft: null,
            proposedTask: null,
          }),
          expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #9548: org-scoped BYO external enrichment connector (user/system read; owner/admin or system write).
  'ludy_crm.enrichment_connector': {
    make: (o) => ({ row: crmEnrichmentConnectorRow(o) }),
  },
  // #9548: definer-only sealed CredentialBroker envelope per CRM enrichment connector (MACHINERY, zero grants to login/tenant roles).
  'ludy_crm.enrichment_connector_secret': {
    make: (o) => {
      const connector = crmEnrichmentConnectorRow(o);
      return {
        setup: [{ table: 'ludy_crm.enrichment_connector', values: connector }],
        row: { org_id: o.id, id: randomUUID(), connector_id: connector.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #9548: human-reviewed external enrichment proposal queue (staged by users or sealed mcp_engage_write context, decided by humans; DELETE revoked).
  'ludy_crm.enrichment_external_proposal': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        party_id: o.party,
        source: 'byo_connector',
        source_label: 'BYO CRM connector',
        field: 'website',
        proposed_value: `https://rls-${tag()}.example.com`,
        tainted: 'true',
        actor_origin: 'user',
        status: 'pending',
        created_by: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #9546 (Step 0): CRM batch company enrichment run log (owner/admin/member or system inserts; only system worker settles status/counts/results via crm.enrichment.batch_scan.record; DELETE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_crm.enrichment_run': {
    updatesBySystemOnly: 'only the system worker settles batch enrichment runs via crm.enrichment.batch_scan.record; a user context updates no row',
    update: { set: 'scanned_count = scanned_count' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        trigger_kind: 'manual',
        status: 'queued',
        requested_limit: 25,
        created_by: o.owner,
      },
    }),
  },
  // #9546 (Step 0): CRM recurring B2B company enrichment schedule per org (UNIQUE (org_id); owner/admin or system writes cadence; DELETE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_crm.enrichment_schedule': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner, admin, or system writes it, through crm.enrichment.batch_schedule.set',
    update: { set: 'cadence = cadence' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        cadence: 'off',
        updated_by: o.owner,
      },
    }),
  },
  // #1314: a booking page's event type, hosted by a member; slugs are unique per org.
  'ludy_crm.event_type': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), slug: `rls-${tag()}`, title: 'RLS matrix event type', duration_min: 30, host_user_id: o.owner, created_by: o.owner } }),
  },
  // #12629 (Wave H3, graduated from Step 0 #12638): digital gift cards and prepaid store credit wallets (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, code_norm), NUMERIC(20,4) amounts with CHECK (balance_amount >= 0 AND balance_amount <= initial_amount), SHA-256 token_sha256 only, apply_tenant_rls, REVOKE DELETE).
  'ludy_crm.gift_card': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        kind: 'gift_card',
        code_norm: `GC${tag().toUpperCase()}`,
        currency: 'VND',
        initial_amount: '1000000.0000',
        balance_amount: '1000000.0000',
        status: 'active',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #12629 (Wave H3, graduated from Step 0 #12638): append-only gift card and prepaid store credit wallet ledger (issue, redeem, refund_restore, expire, void; SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant).
  'ludy_crm.gift_card_ledger': {
    make: (o) => {
      const cardId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.gift_card',
            values: {
              org_id: o.id,
              id: cardId,
              kind: 'gift_card',
              code_norm: `GC${tag().toUpperCase()}`,
              currency: 'VND',
              initial_amount: '1000000.0000',
              balance_amount: '1000000.0000',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          gift_card_id: cardId,
          entry_kind: 'issue',
          delta_amount: '1000000.0000',
          balance_after: '1000000.0000',
          currency: 'VND',
          actor_user_id: o.owner,
        },
      };
    },
  },
  // #12628 (Wave H2, graduated from Step 0 #12646): scheduled multi-seat group class or workshop session tied to a booking event type (org_id, PRIMARY KEY (org_id, id), composite FKs, apply_tenant_rls).
  'ludy_crm.group_session': {
    make: (o) => {
      const eventType = randomUUID();
      const start = new Date(Date.UTC(2031, 6, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          {
            table: 'ludy_crm.event_type',
            values: { org_id: o.id, id: eventType, slug: `rls-gs-${tag()}`, title: 'RLS group event type', duration_min: 60, host_user_id: o.owner, created_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          event_type_id: eventType,
          host_user_id: o.owner,
          title: 'RLS group session',
          starts_at: start.toISOString(),
          ends_at: new Date(start.getTime() + 3_600_000).toISOString(),
          max_attendees: 10,
          waitlist_enabled: 'true',
          status: 'scheduled',
          created_by: o.owner,
        },
      };
    },
    update: { set: 'title = title' },
  },
  // #12628 (Wave H2, graduated from Step 0 #12646): attendee seat or waitlist registration for a scheduled group session (org_id, PRIMARY KEY (org_id, id), composite FKs, NUMERIC deposit_amount, apply_tenant_rls).
  'ludy_crm.group_session_registration': {
    make: (o) => {
      const eventType = randomUUID();
      const sessionId = randomUUID();
      const start = new Date(Date.UTC(2031, 7, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          {
            table: 'ludy_crm.event_type',
            values: { org_id: o.id, id: eventType, slug: `rls-gsr-${tag()}`, title: 'RLS group reg event type', duration_min: 60, host_user_id: o.owner, created_by: o.owner },
          },
          {
            table: 'ludy_crm.group_session',
            values: {
              org_id: o.id,
              id: sessionId,
              event_type_id: eventType,
              host_user_id: o.owner,
              title: 'RLS group reg session',
              starts_at: start.toISOString(),
              ends_at: new Date(start.getTime() + 3_600_000).toISOString(),
              max_attendees: 10,
              waitlist_enabled: 'true',
              status: 'scheduled',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          session_id: sessionId,
          visitor_name: 'RLS group visitor',
          email: `group-visitor-${tag()}@rls.example`,
          status: 'confirmed',
          source: 'public',
        },
      };
    },
    update: { set: 'status = status' },
  },
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): Help Center Markdown FAQ articles (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, slug), composite FK (org_id, collection_id) -> ludy_crm.help_collection, status IN ('draft', 'published', 'archived'), apply_tenant_rls).
  'ludy_crm.help_article': {
    update: { set: 'title = title' },
    make: (o) => {
      const collectionId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.help_collection',
            values: {
              org_id: o.id,
              id: collectionId,
              slug: `rls-help-col-${tag()}`,
              title: 'RLS help collection',
              description: '',
              position: 0,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          collection_id: collectionId,
          slug: `rls-help-art-${tag()}`,
          title: 'RLS help article',
          summary: 'RLS summary',
          body_md: 'RLS body content',
          status: 'draft',
          position: 0,
          updated_by: o.owner,
        },
      };
    },
  },
  // #13308 (Help Center Slice 3, graduated from Step 0 #13342): zero-PII consent and hourly rate-limit proof per public Help Center web_inquiry submission (org_id, PRIMARY KEY (org_id, id), nullable conversation_id, consent_version, consented_at, created_at, apply_tenant_rls).
  'ludy_crm.help_center_inquiry': {
    update: { set: 'consent_version = consent_version' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        consent_version: 'v1-draft-pending-62',
      },
    }),
  },
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): one-row-per-org Help Center portal settings (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id), enabled, title, subtitle, support_email, nullable booking_event_type_id, embed_enabled, embed_allowed_origins text[], apply_tenant_rls).
  'ludy_crm.help_center_settings': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it through crm.help_center.settings_save',
    update: { set: 'title = title' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        enabled: 'false',
        title: 'Trung tâm trợ giúp',
        subtitle: '',
        embed_enabled: 'false',
      },
    }),
  },
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): Help Center FAQ collections (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, slug), description, position, archived_at, apply_tenant_rls).
  'ludy_crm.help_collection': {
    update: { set: 'title = title' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        slug: `rls-help-col-${tag()}`,
        title: 'RLS help collection',
        description: '',
        position: 0,
      },
    }),
  },
  // A contact import in progress (#2229): a staged batch made by a member (the file is read in the browser and never stored). Tenant roles read and
  // write it whole; the import commands are the only writers.
  'ludy_crm.import_batch': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), filename: 'rls-matrix.csv', created_by: o.owner } }),
  },
  // One staged row of that import: the fields as read, how it was classified and why. A row number is unique per batch, so
  // every factory row gets a batch of its own.
  'ludy_crm.import_row': {
    make: (o) => {
      const batch = randomUUID();
      return {
        setup: [{ table: 'ludy_crm.import_batch', values: { org_id: o.id, id: batch, filename: 'rls-matrix.csv', created_by: o.owner } }],
        row: { org_id: o.id, id: randomUUID(), batch_id: batch, row_no: importRowNo++, name: 'RLS matrix import row', outcome: 'new' },
      };
    },
  },
  // #12509 (Wave G5, Step 0): CRM multi-line combo bundle templates (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, code), NUMERIC(24,8) optional bundle_price, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.item_bundle': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: `CB_${tag().toUpperCase()}`,
        name: `RLS combo bundle ${tag()}`,
        currency: 'VND',
        pricing_mode: 'sum_lines',
        status: 'active',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // #12509 (Wave G5, Step 0): CRM multi-line combo bundle component lines (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, bundle_id, line_no), NUMERIC quantity/unit_price, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.item_bundle_line': {
    make: (o) => {
      const bundleId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.item_bundle',
            values: {
              org_id: o.id,
              id: bundleId,
              code: `CB_${tag().toUpperCase()}`,
              name: `RLS combo bundle ${tag()}`,
              currency: 'VND',
              pricing_mode: 'sum_lines',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          bundle_id: bundleId,
          line_no: 1,
          description: `RLS bundle item ${tag()}`,
          unit: 'item',
          quantity: '2.000000',
          unit_price: '150000.00000000',
          vat_rate: '10%',
        },
      };
    },
    update: { set: 'description = description' },
  },
  // #13109 (Wave J2, graduated from Step 0 #13115): configurable per-org CRM lead scoring rules (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, signal_type), apply_tenant_rls).
  'ludy_crm.lead_score_rule': {
    noInsertControl: 'at most nine rules per org (UNIQUE (org_id, signal_type)); owners and admins write rules through crm.lead_scoring.rules.save (crm-lead-scoring.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        signal_type: 'inbox_reply',
        points: 25,
        decay_days: 14,
        active: 'true',
        position: 0,
        updated_by: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #13109 (Wave J2, graduated from Step 0 #13115): per-party deterministic 0..100 lead score snapshot and top factors (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, party_id), apply_tenant_rls).
  'ludy_crm.lead_score_snapshot': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS lead score party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          score: 75,
          previous_score: 50,
          score_delta: 25,
          tier: 'hot',
          top_factors: '[]',
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12846 (Wave I2, Step 0): CRM birthday perks & consumable reorder cadence reminder log/dedupe table (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, party_id, kind, cycle_key), apply_tenant_rls, REVOKE DELETE). Lands in PENDING_TABLES before its migration.
  'ludy_crm.lifecycle_reminder': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS lifecycle party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          kind: 'birthday',
          cycle_key: `2027-${tag()}`,
          due_on: '2027-06-15',
          action_kind: 'voucher_issued',
          acted_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12391 (Wave F5, Step 0): configurable org loyalty tier thresholds (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, code), NUMERIC(20,4) min_spend, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.loyalty_tier': {
    make: (o) => {
      const pos = loyaltyTierPosition++;
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          code: `rls_tier_${tag()}`,
          name: `RLS tier ${tag()}`,
          min_spend: `${100000 + pos * 1000}.0000`,
          currency: 'VND',
          window_mode: 'rolling_12m',
          accent_color: 'amber',
          position: pos,
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'name = name' },
  },
  // #12631 (Wave H5, Step 0): order-bound returns, exchanges, and warranty claims tied to delivered sales order lines
  // (org_id, PRIMARY KEY (org_id, id), composite FKs, apply_tenant_rls, REVOKE DELETE, column-level GRANT UPDATE,
  // and RESTRICTIVE human/system insert and update policies). Lands in PENDING_TABLES before its migration.
  'ludy_crm.order_return_claim': {
    noInsertControl: 'a return or warranty claim belongs to a delivered sales order (which needs a sent quote or direct order command), so the own-org insert control cannot build its setup as a login role; crm-order-returns-warranty.db.test.ts tests claim inserts and updates as the runtime login',
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: { org_id: o.id, id: order, quote_id: quote, deal_id: deal, party_id: o.party, issuer_entity_id: entity, number: `DH-RLS-${tag()}`, order_date: '2031-02-01', buyer_name: 'RLS matrix buyer', created_by: o.owner },
          },
          {
            table: 'ludy_crm.sales_order_line',
            values: { org_id: o.id, id: randomUUID(), order_id: order, line_no: 1, kind: 'item', description: 'RLS matrix line', quantity: '1', unit_price: '100', vat_rate: '10%', amount: '100', vat_amount: '10' },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          sales_order_id: order,
          line_no: 1,
          party_id: o.party,
          claim_type: 'warranty',
          reason: 'RLS matrix warranty claim',
          source_channel: 'internal',
          created_by: o.owner,
        },
      };
    },
  },
  // #8178 (Zalo ZNS order notices, step 0): per-notice-type owner-approved fixed template and switch (UNIQUE (org_id, notice_type), default off). Lands in PENDING_TABLES before its migration.
  'ludy_crm.order_zns_template': {
    noInsertControl: 'at most three rows per org (UNIQUE (org_id, notice_type)); only the org owner with fresh MFA writes it through crm.order.zns_template_set (crm-order-zns.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        notice_type: 'order_confirmed',
        enabled: 'false',
        template_id: 'rls_order_tmpl_1',
        template_name: 'RLS order confirmed',
        template_preview: 'Order {{order_number}} confirmed',
        param_map: '{}',
        unit_cost_vnd: '350.00',
        approved_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // Per-member seen mark for a contact attention item (#4993): user context alone for owner/admin/member, column update on seen_event_at/seen_at, no delete.
  'ludy_crm.party_attention_seen': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        party_id: o.party,
        kind: 'quote_viewed',
        target_id: randomUUID(),
        seen_event_at: '2026-10-01T00:00:00Z',
      },
    }),
    update: { set: 'seen_event_at = seen_event_at' },
  },
  // #12391 (Wave F5, Step 0): per-party deterministic LTV, order count, computed tier, and optional manual VIP override (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, party_id), apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.party_loyalty': {
    make: (o) => {
      const partyId = randomUUID();
      const tierId = randomUUID();
      const tierCode = `rls_pl_${tag()}`;
      const pos = loyaltyTierPosition++;
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS loyalty party ${tag()}` } },
          {
            table: 'ludy_crm.loyalty_tier',
            values: {
              org_id: o.id,
              id: tierId,
              code: tierCode,
              name: `RLS loyalty tier ${tag()}`,
              min_spend: `${100000 + pos * 1000}.0000`,
              currency: 'VND',
              window_mode: 'rolling_12m',
              accent_color: 'amber',
              position: pos,
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          currency: 'VND',
          ltv_total: '10000000.0000',
          window_spend: '10000000.0000',
          order_count: 2,
          window_order_count: 2,
          computed_tier_id: tierId,
          computed_tier_code: tierCode,
          effective_tier_id: tierId,
          effective_tier_code: tierCode,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #9551 (Slice 2, step 0): CRM-local Target Accounts & Contact Lifecycle Stage profile (1:1 per org+party, DELETE revoked, column update grant, owner/admin/member write). Lands in PENDING_TABLES before its migration.
  'ludy_crm.party_profile': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'organization', name: `RLS target account ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          lifecycle_stage: 'target',
          target_tier: 'a',
          target_owner_user_id: o.owner,
          target_notes: 'RLS matrix target account',
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'lifecycle_stage = lifecycle_stage' },
  },
  // #9795 (WhatsApp Business outbound templates, step 0): explicit proven PDPL consent for customer WhatsApp template notices, keyed by org_id + party_id and bound to org-keyed phone_hash. Lands in PENDING_TABLES before its migration.
  'ludy_crm.party_whatsapp_consent': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS WhatsApp consent party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          phone_hash: hex64(),
          consent_version: '2026-12-whatsapp-template-v1',
          consent_source: 'manual',
          confirmed_by: o.owner,
          confirmed_at: '2026-12-18T00:00:00Z',
        },
      };
    },
  },
  // #8178 (Zalo ZNS order notices, step 0): explicit proven PDPL consent for customer Zalo ZNS notices, keyed by org_id + party_id and bound to org-keyed phone_hash. Lands in PENDING_TABLES before its migration.
  'ludy_crm.party_zns_consent': {
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS ZNS consent party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          phone_hash: hex64(),
          consent_version: '2026-12-zns-order-v1',
          consent_source: 'manual',
          confirmed_by: o.owner,
          confirmed_at: '2026-12-12T00:00:00Z',
        },
      };
    },
  },
  // #11938: a sales pipeline of the org. Never the default one here, since an org has one default pipeline at most and seeding a stage may already have made it.
  'ludy_crm.pipeline': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: `RLS ${tag()}`, is_default: 'false', position: pipelinePosition++ } }),
    update: { set: 'name = name' },
  },
  // A stage of the CRM pipeline (#2225): open stages only here, since an org has one won and one lost stage at most.
  'ludy_crm.pipeline_stage': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } }) },
  // #9751 (Step 0): wake-driven Dy pre-meeting brief drafts (PRIMARY KEY (org_id, id), UNIQUE (org_id, target_kind, target_id, target_starts_at),
  // apply_tenant_rls, RESTRICTIVE member_vy_sealed_closed, INSERT by system worker only, UPDATE by owner/admin/member or system, DELETE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_crm.pre_meeting_brief': {
    noInsertControl: 'only the system worker stages wake-driven pre-meeting briefs; a user context is refused (crm-pre-meeting-brief.db.test.ts tests it)',
    make: (o) => {
      const startsAt = new Date(Date.now() + 4 * 3_600_000).toISOString();
      const expiresAt = new Date(Date.now() + 28 * 3_600_000).toISOString();
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          target_kind: 'booking',
          target_id: randomUUID(),
          target_starts_at: startsAt,
          party_id: o.party,
          status: 'pending',
          origin: 'fallback',
          tainted: 'false',
          summary: 'RLS matrix pre-meeting brief summary',
          points: JSON.stringify(['Review deal history and open next steps']),
          facts: JSON.stringify({ openDealsCount: 0, openNextStepsCount: 0 }),
          quiet_threshold_days: 60,
          expires_at: expiresAt,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12509 (Wave G5, Step 0): CRM customer-group and loyalty-tier price lists (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, code), NUMERIC(7,4) default_discount_percent, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.price_list': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: `PL_${tag().toUpperCase()}`,
        name: `RLS price list ${tag()}`,
        currency: 'VND',
        default_discount_percent: '10.0000',
        status: 'active',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // #12509 (Wave G5, Step 0): CRM price list item overrides and min-quantity tier breaks (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, price_list_id, target_kind, item_key, min_quantity), NUMERIC amounts, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.price_list_item': {
    make: (o) => {
      const priceListId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.price_list',
            values: {
              org_id: o.id,
              id: priceListId,
              code: `PL_${tag().toUpperCase()}`,
              name: `RLS price list ${tag()}`,
              currency: 'VND',
              default_discount_percent: '0.0000',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          price_list_id: priceListId,
          target_kind: 'description',
          item_key: `rls item ${tag()}`,
          item_label: `RLS item ${tag()}`,
          min_quantity: '1.000000',
          pricing_mode: 'fixed',
          fixed_unit_price: '250000.00000000',
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'item_label = item_label' },
  },
  // #12387 (Wave F1, Step 0): CRM/Marketing promotional voucher/coupon codes (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id, code), NUMERIC(20,4) amounts, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.promo_code': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: `RLS_${tag().toUpperCase()}`,
        name: 'RLS matrix promo code',
        discount_kind: 'percent',
        discount_value: '10.0000',
        status: 'active',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // #12387 (Wave F1, Step 0): CRM promo code redemption tracking for Quotes and Sales Orders (org_id, PRIMARY KEY (org_id, id), apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.promo_redemption': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const promo = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS promo deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_crm.quote', values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner } },
          {
            table: 'ludy_crm.promo_code',
            values: {
              org_id: o.id,
              id: promo,
              code: `RLS_${tag().toUpperCase()}`,
              name: 'RLS matrix promo code',
              discount_kind: 'percent',
              discount_value: '10.0000',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          promo_code_id: promo,
          target_kind: 'quote',
          quote_id: quote,
          party_id: o.party,
          currency: 'VND',
          order_subtotal: '1000000.0000',
          discount_amount: '100000.0000',
          status: 'applied',
          applied_by: o.owner,
        },
      };
    },
    update: { set: 'status = status' },
  },
  // A quote of a deal (Q1 of docs/plan/crm-quotes.md, #2693): a draft of the org's, for a deal and its party, with the money columns at their zero defaults.
  // Tenant roles update the mutable columns only (a column grant), so the update probes assign the remarks to themselves. Who may write is the command's access
  // (owners, admins and members); a viewer never reaches the table.
  'ludy_crm.quote': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner },
      };
    },
    update: { set: 'remarks = remarks' },
  },
  // A line of a quote: it names its quote (a composite key) and carries the amounts the quote's totals are the sum of.
  'ludy_crm.quote_line': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_crm.quote', values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), quote_id: quote, line_no: 1, kind: 'item', description: 'RLS matrix line', quantity: '1', unit_price: '100', vat_rate: '10%', amount: '100', vat_amount: '10' },
      };
    },
    update: { set: 'description = description' },
  },
  // A public link to a sent quote (Q2 of docs/plan/crm-quotes.md, #2694): the hash of its token, its expiry and who made it. The quote it names has left
  // `draft` (a link is made for a sent quote only), so the factory seeds it as the database owner would after a send.
  'ludy_crm.quote_link': {
    noInsertControl: 'a link is made for a quote that has been sent, which only the send command makes (a guard trigger), so the own-org insert control cannot build its setup as a login role; crm-quote-send.db.test.ts tests the link insert as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link' },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), quote_id: quote, token_sha256: hex64(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), created_by: o.owner },
      };
    },
  },
  // #12627 (Wave H1, graduated from Step 0 #12639): split-milestone payment schedule tranche on a quote (2 to 4 tranches summing strictly to quote.total via deferred constraint trigger, NUMERIC(20,4) amount, deterministic LDYM payment code, apply_tenant_rls).
  'ludy_crm.quote_payment_milestone': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', subtotal: '1000000.0000', vat_amount: '0.0000', total: '1000000.0000', created_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          quote_id: quote,
          position: 1,
          label: 'Dat coc dot 1',
          percent: '50.0000',
          amount: '500000.0000',
          due_kind: 'on_acceptance',
        },
        complete: [
          {
            table: 'ludy_crm.quote_payment_milestone',
            values: {
              org_id: o.id,
              id: randomUUID(),
              quote_id: quote,
              position: 2,
              label: 'Thanh toan dot 2',
              percent: '50.0000',
              amount: '500000.0000',
              due_kind: 'days_after_order',
              due_days: 7,
            },
          },
        ],
      };
    },
    update: { set: 'label = label' },
  },
  // #9084 (step 0): reusable CRM-local quote item preset (name, description, unit, unit_price numeric(24,8), vat_rate, active; REVOKE DELETE, archived via active = false). Lands in PENDING_TABLES before its migration.
  'ludy_crm.quote_preset': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS quote preset ${tag()}`,
        description: 'RLS quote preset line item',
        unit: 'gói',
        unit_price: '100000',
        vat_rate: '10%',
        active: 'true',
        created_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // The org's one row of quote settings (Q1): the days a quote stays valid, the VAT rate of a new line and the default terms. Tenant roles update those and who
  // set them (a column grant), so the update probes assign the days to themselves.
  'ludy_crm.quote_setting': {
    update: { set: 'valid_days = valid_days' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command (crm-quotes.db.test.ts tests it)',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // #12507 (Wave G3, Step 0): referral conversion and reward voucher ledger (org_id, PRIMARY KEY (org_id, id), CHECK (referrer_party_id <> referee_party_id), NUMERIC(20,4) qualifying_amount, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.referral_conversion': {
    make: (o) => {
      const referrerId = randomUUID();
      const refereeId = randomUUID();
      const codeId = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: referrerId, kind: 'person', name: `RLS referrer ${tag()}` } },
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: refereeId, kind: 'person', name: `RLS referee ${tag()}` } },
          {
            table: 'ludy_crm.customer_referral_code',
            values: {
              org_id: o.id,
              id: codeId,
              party_id: referrerId,
              code: `REF_${tag().toUpperCase()}`,
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          referral_code_id: codeId,
          referrer_party_id: referrerId,
          referee_party_id: refereeId,
          source_kind: 'manual',
          qualifying_amount: '500000.0000',
          currency: 'VND',
          status: 'pending',
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #12507 (Wave G3, Step 0): one-toggle org referral program settings (org_id, PRIMARY KEY (org_id, id), UNIQUE (org_id), NUMERIC(20,4) reward/threshold amounts, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.referral_program': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it through crm.referral.program_save (crm-referral-rewards.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        enabled: 'false',
        currency: 'VND',
        referee_discount_kind: 'percent',
        referee_discount_value: '10.0000',
        referrer_reward_kind: 'fixed',
        referrer_reward_value: '50000.0000',
        min_order_amount: '200000.0000',
        monthly_reward_cap_per_referrer: 5,
        voucher_validity_days: 60,
        share_target_kind: 'auto',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #13111 (Wave J4, Step 0): per-rep 2-way Gmail and Microsoft 365 mailbox connection (PRIMARY KEY (org_id, id), own-member + system RESTRICTIVE policy, member_vy_sealed_closed, column-level GRANT UPDATE). Lands in PENDING_TABLES before its migration.
  'ludy_crm.rep_mailbox_connection': {
    update: { set: 'display_name = display_name' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        member_id: o.owner,
        provider: 'gmail',
        mailbox_email: `rls-${tag()}@rep-mailbox.test`,
        display_name: 'RLS matrix mailbox',
      },
    }),
  },
  // #13111 (Wave J4, Step 0): definer-only CredentialBroker-sealed OAuth token envelope per sales rep mailbox connection (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its migration.
  'ludy_crm.rep_mailbox_credential': {
    make: (o) => {
      const connectionId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.rep_mailbox_connection',
            values: {
              org_id: o.id,
              id: connectionId,
              member_id: o.owner,
              provider: 'gmail',
              mailbox_email: `rls-${tag()}@rep-mailbox.test`,
              display_name: 'RLS matrix mailbox',
            },
          },
        ],
        row: { org_id: o.id, id: connectionId, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #13111 (Wave J4, Step 0): synced sales rep email messages matched to an existing CRM contact (PRIMARY KEY (org_id, id), shared_with_crm vs private_to_rep RLS, member_vy_sealed_closed). Lands in PENDING_TABLES before its migration.
  'ludy_crm.rep_mailbox_message': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const connectionId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.rep_mailbox_connection',
            values: {
              org_id: o.id,
              id: connectionId,
              member_id: o.owner,
              provider: 'gmail',
              mailbox_email: `rls-${tag()}@rep-mailbox.test`,
              display_name: 'RLS matrix mailbox',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          connection_id: connectionId,
          member_id: o.owner,
          provider_message_id: `msg-${tag()}`,
          thread_id: `thr-${tag()}`,
          contact_id: o.party,
          direction: 'inbound',
          from_email: 'client@example.com',
          to_emails: '{rep@example.com}',
          subject: 'RLS matrix synced email',
          snippet: 'Follow-up note',
          body_text: 'Follow-up note',
          sent_at: '2026-12-26T00:00:00Z',
          visibility: 'shared_with_crm',
          delivery_status: 'synced',
        },
      };
    },
  },
  // #13111 (Wave J4, Step 0): Dy follow-up task and deal-stage change proposals extracted from synced sales emails (PRIMARY KEY (org_id, id), shared_with_crm vs private_to_rep RLS, member_vy_sealed_closed). Lands in PENDING_TABLES before its migration.
  'ludy_crm.rep_mailbox_proposal': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const connectionId = randomUUID();
      const messageId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.rep_mailbox_connection',
            values: {
              org_id: o.id,
              id: connectionId,
              member_id: o.owner,
              provider: 'gmail',
              mailbox_email: `rls-${tag()}@rep-mailbox.test`,
              display_name: 'RLS matrix mailbox',
            },
          },
          {
            table: 'ludy_crm.rep_mailbox_message',
            values: {
              org_id: o.id,
              id: messageId,
              connection_id: connectionId,
              member_id: o.owner,
              provider_message_id: `msg-${tag()}`,
              thread_id: `thr-${tag()}`,
              contact_id: o.party,
              direction: 'inbound',
              from_email: 'client@example.com',
              to_emails: '{rep@example.com}',
              subject: 'RLS matrix proposal email',
              snippet: 'Send proposal Friday',
              body_text: 'Send proposal Friday',
              sent_at: '2026-12-26T00:00:00Z',
              visibility: 'shared_with_crm',
              delivery_status: 'synced',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          message_id: messageId,
          contact_id: o.party,
          member_id: o.owner,
          visibility: 'shared_with_crm',
          kind: 'follow_up_task',
          summary: 'Send updated proposal by Friday',
          confidence: 'medium',
          tainted: 'true',
          actor_origin: 'ai',
          status: 'pending',
        },
      };
    },
  },
  // #9314 (Step 1, graduated from Step 0 #9697): lightweight PDPL-safe per-rep writing style memory (PRIMARY KEY (org_id, id), UNIQUE (org_id, user_id), apply_tenant_rls,
  // RESTRICTIVE member_vy_sealed_closed, column-level GRANT UPDATE on style fields).
  'ludy_crm.rep_style_profile': {
    noInsertControl: 'one row per member (PRIMARY KEY (org_id, id), UNIQUE (org_id, user_id)); a rep writes their own via crm.rep_style.set (crm-rep-style.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        salutation: 'auto',
        length_pref: 'balanced',
      },
    }),
    update: { set: 'salutation = salutation' },
  },
  // #12849 (Wave I5, graduated from Step 0 #12884): one opted-in contact waiting for a sold-out mini-catalog item (org_id, PRIMARY KEY (org_id, id), composite FKs, contact details only on the linked
  // party, apply_tenant_rls). Active RLS check.
  'ludy_crm.restock_waitlist': {
    make: (o) => {
      const page = socialLandingPageRow(o);
      const item = randomUUID();
      const party = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: party, name: 'RLS restock waitlist party' } },
          { table: 'ludy_social.landing_page', values: page },
          {
            table: 'ludy_social.landing_page_catalog_item',
            values: { org_id: o.id, id: item, page_id: page.id, source_kind: 'custom', display_title: 'RLS restock item', unit_price: '100000', created_by: o.owner },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), page_id: page.id, catalog_item_id: item, party_id: party, status: 'waiting', consent_version: 'v1-draft-pending-62' },
      };
    },
    update: { set: 'status = status' },
  },
  // #12304 (Wave E2, graduated from Step 0 #12317): recurring CRM retainers linked to a won deal or confirmed sales order (org_id, PRIMARY KEY (org_id, id), apply_tenant_rls).
  'ludy_crm.retainer': {
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          {
            table: 'ludy_crm.deal',
            values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS retainer source deal', stage_id: stage, sort_key: 'V', created_by: o.owner, closed_at: '2026-10-01T00:00:00Z' },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          source_kind: 'deal',
          source_deal_id: deal,
          party_id: o.party,
          title: 'RLS matrix retainer',
          cadence: 'monthly',
          status: 'active',
          amount: '1000000.0000',
          currency: 'VND',
          next_renewal_date: '2027-01-15',
          lead_days: 14,
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
    update: { set: 'title = title' },
  },
  // #12304 (Wave E2, graduated from Step 0 #12317): idempotent per-cycle renewal deal and Dy proposal tracking for a CRM retainer (org_id, PRIMARY KEY (org_id, id), apply_tenant_rls).
  'ludy_crm.retainer_cycle': {
    make: (o) => {
      const sourceStage = randomUUID();
      const openStage = randomUUID();
      const sourceDeal = randomUUID();
      const renewalDeal = randomUUID();
      const retainer = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: sourceStage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: openStage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          {
            table: 'ludy_crm.deal',
            values: { org_id: o.id, id: sourceDeal, party_id: o.party, title: 'RLS retainer source deal', stage_id: sourceStage, sort_key: 'V', created_by: o.owner, closed_at: '2026-10-01T00:00:00Z' },
          },
          {
            table: 'ludy_crm.retainer',
            values: {
              org_id: o.id,
              id: retainer,
              source_kind: 'deal',
              source_deal_id: sourceDeal,
              party_id: o.party,
              title: 'RLS matrix retainer',
              cadence: 'monthly',
              status: 'active',
              amount: '1000000.0000',
              currency: 'VND',
              next_renewal_date: '2027-01-15',
              lead_days: 14,
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
          {
            table: 'ludy_crm.deal',
            values: { org_id: o.id, id: renewalDeal, party_id: o.party, title: 'RLS renewal deal', stage_id: openStage, sort_key: 'W', created_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          retainer_id: retainer,
          cycle_no: 1,
          renewal_date: '2027-01-15',
          renewal_deal_id: renewalDeal,
          status: 'open',
          ai_origin: 'deterministic',
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // The sales order of an accepted quote (Q4 of docs/plan/crm-quotes.md, ADR-0050, #2696): one per quote, in the quote's issuing entity (named by issuer_entity_id, so it
  // stays out of the legal-entity scope machinery, as the quote's own column does), with a frozen copy of the buyer. The quote it names is sent and carries the same deal, customer and issuing entity
  // (the order's insert policy holds it; the accept command makes the order and takes the quote to `accepted` in one transaction). Tenant roles update the cancellation columns only (a column grant), so the update probes
  // assign the cancel reason to itself.
  'ludy_crm.sales_order': {
    noInsertControl: 'an order is made for a sent quote of the same deal, customer and issuing entity, and the quote is sent only by the send command (a guard trigger), so the own-org insert control cannot build its setup as a login role; crm-sales-orders.db.test.ts tests the order insert as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          quote_id: quote,
          deal_id: deal,
          party_id: o.party,
          issuer_entity_id: entity,
          number: `DH-RLS-${tag()}`,
          order_date: '2031-02-01',
          buyer_name: 'RLS matrix buyer',
          created_by: o.owner,
        },
      };
    },
    update: { set: 'cancel_reason = cancel_reason' },
  },
  // The delivery of a sales order line, or its reversal (Q4b, #2697, ADR-0050 point 4): append-only, it names its line (a composite key on order and line number). The
  // factory row is a delivery (a date, no reversed row); a reversal names the delivery it reverses and has no date. Nothing updates or deletes it (APPEND_ONLY).
  'ludy_crm.sales_order_delivery': {
    noInsertControl: 'a delivery needs a confirmed order, which needs a sent quote, which only the send command makes, so the own-org insert control cannot build its setup as a login role; crm-sales-order-delivery.db.test.ts tests the delivery as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: { org_id: o.id, id: order, quote_id: quote, deal_id: deal, party_id: o.party, issuer_entity_id: entity, number: `DH-RLS-${tag()}`, order_date: '2031-02-01', buyer_name: 'RLS matrix buyer', created_by: o.owner },
          },
          {
            table: 'ludy_crm.sales_order_line',
            values: { org_id: o.id, id: randomUUID(), order_id: order, line_no: 1, kind: 'item', description: 'RLS matrix line', quantity: '1', unit_price: '100', vat_rate: '10%', amount: '100', vat_amount: '10' },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), order_id: order, line_no: 1, kind: 'delivery', delivered_on: '2031-02-02', created_by: o.owner },
      };
    },
  },
  // A line of a sales order (Q4): it names its order (a composite key) and is the frozen copy of a quote line; nothing updates or deletes it (APPEND_ONLY).
  'ludy_crm.sales_order_line': {
    noInsertControl: 'a line joins an order made in the same transaction, and that order needs a sent quote, which only the send command makes, so the own-org insert control cannot build its setup as a login role; crm-sales-orders.db.test.ts tests the accept as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: {
              org_id: o.id,
              id: order,
              quote_id: quote,
              deal_id: deal,
              party_id: o.party,
              issuer_entity_id: entity,
              number: `DH-RLS-${tag()}`,
              order_date: '2031-02-01',
              buyer_name: 'RLS matrix buyer',
              created_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), order_id: order, line_no: 1, kind: 'item', description: 'RLS matrix line', quantity: '1', unit_price: '100', vat_rate: '10%', amount: '100', vat_amount: '10' },
      };
    },
  },
  // #12303 (Wave E1, graduated from Step 0 #12323): public capability-token link for a confirmed sales order tracking/payment page (/-/order#<token>), storing SHA-256 token hash only, column-level GRANT UPDATE (revoked_at, revoked_by), and RESTRICTIVE human/system insert and update policies.
  'ludy_crm.sales_order_link': {
    noInsertControl: 'a link is made for a confirmed sales order, which needs a sent quote (or direct order command), so the own-org insert control cannot build its setup as a login role; crm-order-payment-link.db.test.ts tests the link insert as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: { org_id: o.id, id: order, quote_id: quote, deal_id: deal, party_id: o.party, issuer_entity_id: entity, number: `DH-RLS-${tag()}`, order_date: '2031-02-01', buyer_name: 'RLS matrix buyer', created_by: o.owner },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), order_id: order, token_sha256: hex64(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), created_by: o.owner },
      };
    },
  },
  // #12627 (Wave H1, graduated from Step 0 #12639): split-milestone payment schedule tranche on a confirmed sales order (2 to 4 tranches summing strictly to sales_order.total via deferred constraint trigger, NUMERIC(20,4) amount, human-only paid/waived transitions, apply_tenant_rls).
  'ludy_crm.sales_order_payment_milestone': {
    noInsertControl: 'a milestone is attached to a confirmed sales order, which needs a sent quote (or direct order command), so the own-org insert control cannot build its setup as a login role; crm-payment-milestones.db.test.ts tests the milestone insert as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', subtotal: '1000000.0000', vat_amount: '0.0000', total: '1000000.0000', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: { org_id: o.id, id: order, quote_id: quote, deal_id: deal, party_id: o.party, issuer_entity_id: entity, number: `DH-RLS-${tag()}`, order_date: '2031-02-01', buyer_name: 'RLS matrix buyer', subtotal: '1000000.0000', vat_amount: '0.0000', total: '1000000.0000', created_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          order_id: order,
          position: 1,
          label: 'Dat coc dot 1',
          percent: '50.0000',
          amount: '500000.0000',
          status: 'pending',
        },
        complete: [
          {
            table: 'ludy_crm.sales_order_payment_milestone',
            values: {
              org_id: o.id,
              id: randomUUID(),
              order_id: order,
              position: 2,
              label: 'Thanh toan dot 2',
              percent: '50.0000',
              amount: '500000.0000',
              status: 'pending',
            },
          },
        ],
      };
    },
    update: { set: 'label = label' },
  },
  // #6823 (GHN shipment from a sales order, step 0): shipment rows linked to a confirmed sales order and sealed carrier channel connection. Lands in PENDING_TABLES before its migration.
  'ludy_crm.sales_order_shipment': {
    noInsertControl: 'a shipment needs a confirmed order, which needs a sent quote, which only the send command makes, so the own-org insert control cannot build its setup as a login role; crm-shipping.db.test.ts tests the shipment insert as the runtime login',
    make: (o) => {
      const stage = randomUUID();
      const deal = randomUUID();
      const quote = randomUUID();
      const entity = randomUUID();
      const order = randomUUID();
      const conn = randomUUID();
      return {
        setup: [
          { table: 'ludy_crm.pipeline_stage', values: { org_id: o.id, id: stage, name: `RLS ${tag()}`, kind: 'open', position: stagePosition++ } },
          { table: 'ludy_crm.deal', values: { org_id: o.id, id: deal, party_id: o.party, title: 'RLS matrix deal', stage_id: stage, sort_key: 'V', created_by: o.owner } },
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix order entity', kind: 'branch', created_by: o.owner } },
          {
            table: 'ludy_crm.quote',
            values: { org_id: o.id, id: quote, deal_id: deal, party_id: o.party, valid_until: '2031-01-31', created_by: o.owner, status: 'sent', number: `BG-RLS-${tag()}`, sent_at: new Date().toISOString(), sent_via: 'link', issuer_entity_id: entity },
          },
          {
            table: 'ludy_crm.sales_order',
            values: { org_id: o.id, id: order, quote_id: quote, deal_id: deal, party_id: o.party, issuer_entity_id: entity, number: `DH-RLS-${tag()}`, order_date: '2031-02-01', buyer_name: 'RLS matrix buyer', created_by: o.owner },
          },
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'shipping_ghn', external_account_id: `rls-ghn-${tag()}`, display_name: 'RLS GHN Shop', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          order_id: order,
          carrier: 'ghn',
          channel_connection_id: conn,
          status: 'queued',
          quoted_fee_vnd: '25000.00',
          cod_amount_vnd: '0.00',
          weight_grams: 500,
          service_type_id: 2,
          recipient_name: 'RLS shipment recipient',
          recipient_phone: '0901234567',
          recipient_address: '123 Le Loi, Q1',
          to_district_id: 1442,
          to_ward_code: '20101',
          created_by: o.owner,
        },
      };
    },
  },
  // #9551 (Slice 2, step 0): Monthly/quarterly org or member Sales Revenue Target in VND (owner/admin write, column update grant on target_amount/currency/updated_*). Lands in PENDING_TABLES before its migration.
  'ludy_crm.sales_target': {
    make: (o) => {
      const period = salesTargetMonth();
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          period_kind: 'month',
          period_start: period.start,
          period_end: period.end,
          scope_kind: 'org',
          target_amount: '500000000.00',
          currency: 'VND',
          created_by_user_id: o.owner,
        },
      };
    },
    update: { set: 'target_amount = target_amount' },
  },
  // #12506 (Wave G2, Step 0): prepaid service package template (org_id, PRIMARY KEY (org_id, id), NUMERIC(20,4) price, apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_crm.service_pack_template': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS service pack ${tag()}`,
        total_sessions: 10,
        price: '3500000.0000',
        currency: 'VND',
        validity_days: 90,
        active: 'true',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
    update: { set: 'name = name' },
  },
  // #12506 (Wave G2, Step 0): append-only session credit ledger (grant, redeem, undo, expire, adjust; SELECT and INSERT only; UPDATE and DELETE revoked from ludy_tenant). Lands in PENDING_TABLES and APPEND_ONLY before its migration.
  'ludy_crm.session_credit_ledger': {
    make: (o) => {
      const templateId = randomUUID();
      const packId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_crm.service_pack_template',
            values: {
              org_id: o.id,
              id: templateId,
              name: `RLS service pack ${tag()}`,
              total_sessions: 10,
              price: '3500000.0000',
              currency: 'VND',
              validity_days: 90,
              active: 'true',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
          {
            table: 'ludy_crm.customer_service_pack',
            values: {
              org_id: o.id,
              id: packId,
              party_id: o.party,
              template_id: templateId,
              name: 'RLS matrix service pack',
              total_sessions: 10,
              remaining_sessions: 10,
              price: '3500000.0000',
              currency: 'VND',
              status: 'active',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          pack_id: packId,
          party_id: o.party,
          entry_kind: 'grant',
          delta: 10,
          balance_after: 10,
          actor_user_id: o.owner,
        },
      };
    },
  },
  // #6823 (GHN shipment from a sales order, step 0): one row per org per carrier (UNIQUE (org_id, carrier)) pointing to the sealed carrier credential in ludy_kernel.channel_connection. Lands in PENDING_TABLES before its migration.
  'ludy_crm.shipping_carrier_config': {
    noInsertControl: 'one row per org per carrier (UNIQUE (org_id, carrier)); only owner or admin writes it through crm.shipping.carrier_config_set (crm-shipping.db.test.ts tests it)',
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'shipping_ghn', external_account_id: `rls-ghn-${tag()}`, display_name: 'RLS GHN Shop', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          carrier: 'ghn',
          channel_connection_id: conn,
          shop_id: 'rls-ghn-shop-1',
          enabled: 'true',
          updated_by: o.owner,
        },
      };
    },
  },
  // #9795 (WhatsApp Business outbound templates, step 0): per-notice-type owner/admin-approved fixed WhatsApp template and switch (UNIQUE (org_id, notice_type), default off). Lands in PENDING_TABLES before its migration.
  'ludy_crm.whatsapp_template': {
    noInsertControl: 'at most four rows per org (UNIQUE (org_id, notice_type)); only owner/admin with fresh MFA writes it through crm.whatsapp.template_set (crm-whatsapp-templates.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        notice_type: 'order_confirmation',
        enabled: 'false',
        template_name: 'ludy_order_confirm_v1',
        language_code: 'vi',
        display_name: 'RLS order confirmation',
        template_preview: 'Order {{1}} confirmed for {{2}}',
        param_map: '{}',
        unit_cost_vnd: '350.00',
        approved_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // #9795 (WhatsApp Business outbound templates, step 0): one row per org (UNIQUE (org_id)) holding master enable switch, monthly VND cap, default unit cost, and optional WhatsApp channel connection. Lands in PENDING_TABLES before its migration.
  'ludy_crm.whatsapp_template_config': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only owner/admin with fresh MFA writes it through crm.whatsapp.config_set (crm-whatsapp-templates.db.test.ts tests it)',
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'whatsapp', external_account_id: `rls-wa-${tag()}`, display_name: 'RLS WhatsApp', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          enabled: 'false',
          channel_connection_id: conn,
          monthly_cap_vnd: '100000.00',
          default_unit_cost_vnd: '350.00',
          approved_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
  },
  // #9795 (WhatsApp Business outbound templates, step 0): monthly VND cap ledger and delivery state per WhatsApp template send (stores org-keyed phone_hash only, never raw phone). Lands in PENDING_TABLES before its migration.
  'ludy_crm.whatsapp_template_send': {
    make: (o) => {
      const eventType = randomUUID();
      const event = randomUUID();
      const booking = randomUUID();
      const conn = randomUUID();
      const start = new Date(Date.UTC(2031, 0, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [
          { table: 'ludy_crm.event_type', values: { org_id: o.id, id: eventType, slug: `rls-${tag()}`, title: 'RLS WA event type', duration_min: 30, host_user_id: o.owner, created_by: o.owner } },
          {
            table: 'ludy_kernel.calendar_event',
            values: { org_id: o.id, id: event, user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', kind: 'booking', created_by: o.owner },
          },
          {
            table: 'ludy_crm.booking',
            values: {
              org_id: o.id,
              id: booking,
              event_type_id: eventType,
              calendar_event_id: event,
              starts_at: start.toISOString(),
              ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
              status: 'confirmed',
              visitor_name: 'RLS WA visitor',
              email: 'wa@rls.example',
              time_zone: 'Asia/Ho_Chi_Minh',
            },
          },
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'whatsapp', external_account_id: `rls-wa-${tag()}`, display_name: 'RLS WhatsApp', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          notice_type: 'booking_reminder',
          party_id: o.party,
          booking_id: booking,
          channel_connection_id: conn,
          template_name: 'ludy_booking_remind_v1',
          language_code: 'vi',
          month_key: '2026-12',
          idempotency_key: `rls-wa-send-${tag()}`,
          cost_vnd: '350.00',
          status: 'queued',
          transport_mode: 'live',
          phone_hash: hex64(),
        },
      };
    },
  },
  // #10368 (External Email API v1 Slice 1, Step 0): definer-only per-org UTC daily API send counter (MACHINERY). Lands in PENDING_TABLES before its migration.
  'ludy_email.api_daily_usage': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        day: nextEmailApiDailyUsageDay(),
        sent_count: 1,
      },
    }),
  },
  // #544 (Email E7, step 1 of 2): campaign audiences (manual/imported lists and saved-filter segments). Lands in PENDING_TABLES before its migration.
  'ludy_email.audience': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner },
    }),
  },
  // #544 (Email E7, step 1 of 2): contact points belonging to a list audience (insert and delete only; UPDATE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_email.audience_member': {
    make: (o) => {
      const audience = randomUUID();
      const contactPoint = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.audience', values: { org_id: o.id, id: audience, kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner } },
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `am-${tag()}@rls.test`, source_trust: 'user' } },
        ],
        row: { org_id: o.id, id: randomUUID(), audience_id: audience, contact_point_id: contactPoint, added_by: o.owner },
      };
    },
  },
  // #544 (Email E7, step 1 of 2): email marketing campaigns (starts in draft at revision 1; guard freezes immutable fields and allows updated_at = updated_at). Lands in PENDING_TABLES before its migration.
  'ludy_email.campaign': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      const audience = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          { table: 'ludy_email.audience', values: { org_id: o.id, id: audience, kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          name: `RLS campaign ${tag()}`,
          topic_id: topic,
          audience_id: audience,
          subject: '[QC] RLS campaign subject',
          blocks: JSON.stringify([{ type: 'text', text: 'RLS campaign body' }]),
          content_hash: hex64(),
          created_by: o.owner,
        },
      };
    },
  },
  // #544 (Email E7, step 1 of 2): append-only R2 campaign review and approval decisions (APPEND_ONLY: SELECT and INSERT only, no UPDATE or DELETE for tenant roles). Lands in PENDING_TABLES before its migration.
  'ludy_email.campaign_approval': {
    noInsertControl: 'a campaign approval requires an in_review campaign (b_campaign_guard keeps non-staff inserts in draft), so the role-gate test below seeds an in_review parent as admin and verifies owner/admin vs member/viewer/system',
    make: (o) => {
      const topic = randomUUID();
      const audience = randomUUID();
      const campaign = randomUUID();
      const hash = hex64();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          { table: 'ludy_email.audience', values: { org_id: o.id, id: audience, kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner } },
          {
            table: 'ludy_email.campaign',
            values: {
              org_id: o.id,
              id: campaign,
              name: `RLS campaign ${tag()}`,
              topic_id: topic,
              audience_id: audience,
              subject: '[QC] RLS campaign subject',
              blocks: JSON.stringify([{ type: 'text', text: 'RLS campaign body' }]),
              status: 'in_review',
              content_hash: hash,
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          campaign_id: campaign,
          revision: 1,
          content_hash: hash,
          decision: 'approved',
          decided_by: o.owner,
          snapshot: JSON.stringify({}),
        },
      };
    },
  },
  // #545 (Email E8, step 1 of 2): campaign recorded clickable links and click counts (zero PII; system-inserted, definer-incremented, tenant-SELECTable). Lands in PENDING_TABLES before its migration.
  'ludy_email.campaign_link': {
    noInsertControl: 'campaign_link rows are system-inserted for an approved sending campaign and incremented only by the redirect definer; non-system roles cannot directly insert, update, or delete',
    make: (o) => {
      const topic = randomUUID();
      const audience = randomUUID();
      const campaign = randomUUID();
      const hash = hex64();
      const targetUrl = `https://example.com/campaign/${tag()}`;
      const urlSha256 = createHash('sha256').update(targetUrl).digest('hex');
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          { table: 'ludy_email.audience', values: { org_id: o.id, id: audience, kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner } },
          {
            table: 'ludy_email.campaign',
            values: {
              org_id: o.id,
              id: campaign,
              name: `RLS campaign ${tag()}`,
              topic_id: topic,
              audience_id: audience,
              subject: '[QC] RLS campaign subject',
              blocks: JSON.stringify([{ type: 'text', text: 'RLS campaign body' }]),
              status: 'in_review',
              content_hash: hash,
              created_by: o.owner,
            },
          },
          {
            table: 'ludy_email.campaign_approval',
            values: {
              org_id: o.id,
              id: randomUUID(),
              campaign_id: campaign,
              revision: 1,
              content_hash: hash,
              decision: 'approved',
              decided_by: o.owner,
              snapshot: JSON.stringify({}),
            },
          },
        ],
        setupUpdates: [
          { table: 'ludy_email.campaign', set: { status: 'approved' }, where: { org_id: o.id, id: campaign } },
          { table: 'ludy_email.campaign', set: { status: 'scheduled' }, where: { org_id: o.id, id: campaign } },
          { table: 'ludy_email.campaign', set: { status: 'sending' }, where: { org_id: o.id, id: campaign } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          campaign_id: campaign,
          revision: 1,
          url_sha256: urlSha256,
          target_url: targetUrl,
          click_count: 0,
        },
      };
    },
  },
  // #544 (Email E7, step 1 of 2): per-campaign deduplicated recipient snapshot and delivery tracking. Lands in PENDING_TABLES before its migration.
  'ludy_email.campaign_recipient': {
    noInsertControl: 'a campaign recipient snapshot requires an approved, sending campaign (b_campaign_guard keeps non-staff inserts in draft), so adminTx seeds the eligible sending campaign and subscribed audience member',
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      const audience = randomUUID();
      const campaign = randomUUID();
      const contactPoint = randomUUID();
      const consentEvent = randomUUID();
      const hash = hex64();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          { table: 'ludy_email.audience', values: { org_id: o.id, id: audience, kind: 'list', name: `RLS audience ${tag()}`, created_by: o.owner } },
          {
            table: 'ludy_email.campaign',
            values: {
              org_id: o.id,
              id: campaign,
              name: `RLS campaign ${tag()}`,
              topic_id: topic,
              audience_id: audience,
              subject: '[QC] RLS campaign subject',
              blocks: JSON.stringify([{ type: 'text', text: 'RLS campaign body' }]),
              status: 'in_review',
              content_hash: hash,
              created_by: o.owner,
            },
          },
          {
            table: 'ludy_email.campaign_approval',
            values: {
              org_id: o.id,
              id: randomUUID(),
              campaign_id: campaign,
              revision: 1,
              content_hash: hash,
              decision: 'approved',
              decided_by: o.owner,
              snapshot: JSON.stringify({}),
            },
          },
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `cr-${tag()}@rls.test`, source_trust: 'user' } },
          { table: 'ludy_email.audience_member', values: { org_id: o.id, id: randomUUID(), audience_id: audience, contact_point_id: contactPoint, added_by: o.owner } },
          {
            table: 'ludy_email.consent_event',
            values: {
              org_id: o.id,
              id: consentEvent,
              contact_point_id: contactPoint,
              topic_id: topic,
              action: 'confirm',
              basis: 'double_opt_in',
              source: `member:${o.owner}`,
              evidence: JSON.stringify({ consentTextVersion: 'v1' }),
              occurred_at: '2026-11-01T00:00:00Z',
            },
          },
          {
            table: 'ludy_email.subscription',
            values: {
              org_id: o.id,
              id: randomUUID(),
              contact_point_id: contactPoint,
              topic_id: topic,
              status: 'subscribed',
              latest_event_id: consentEvent,
            },
          },
        ],
        setupUpdates: [
          { table: 'ludy_email.campaign', set: { status: 'approved' }, where: { org_id: o.id, id: campaign } },
          { table: 'ludy_email.campaign', set: { status: 'scheduled' }, where: { org_id: o.id, id: campaign } },
          { table: 'ludy_email.campaign', set: { status: 'sending' }, where: { org_id: o.id, id: campaign } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          campaign_id: campaign,
          contact_point_id: contactPoint,
        },
      };
    },
  },
  // #542 (Email E5): append-only consent ledger (opt_in, confirm, opt_out) with basis, source and evidence (Decree 91/2020, PDPL). Lands in PENDING_TABLES and APPEND_ONLY before its migration.
  'ludy_email.consent_event': {
    make: (o) => {
      const contactPoint = randomUUID();
      const topic = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `ce-${tag()}@rls.test`, source_trust: 'user' } },
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          contact_point_id: contactPoint,
          topic_id: topic,
          action: 'opt_in',
          basis: 'in_person',
          source: `member:${o.owner}`,
          evidence: JSON.stringify({ consentTextVersion: 'v1' }),
          occurred_at: '2026-11-01T00:00:00Z',
        },
      };
    },
  },
  // The sealed DKIM key of such a domain (#540): definer-only, so the matrix proves its grants and its RLS; the row names a domain of its own.
  'ludy_email.dkim_key': {
    make: (o) => {
      const domain = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.sender_domain', values: { org_id: o.id, id: domain, domain: `rls-${tag()}.vn`, verify_token: randomBytes(16).toString('hex'), dkim_selector: 'ludy202611', dkim_public_key: 'A'.repeat(120) } },
        ],
        row: { org_id: o.id, id: randomUUID(), sender_domain_id: domain, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #13110 (Wave J3 Step 0): multi-branch customer journey definitions (starts in draft; human owner/admin R2 approval required before active). Lands in PENDING_TABLES before its migration.
  'ludy_email.journey': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      return {
        setup: [{ table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          name: `RLS journey ${tag()}`,
          topic_id: topic,
          trigger_kind: 'topic_subscribed',
          status: 'draft',
          graph: JSON.stringify({
            version: 1,
            entryNodeId: 'trigger_1',
            nodes: [
              { id: 'trigger_1', type: 'trigger', label: 'Start', triggerKind: 'topic_subscribed' },
              { id: 'exit_1', type: 'exit', label: 'End' },
            ],
            edges: [{ from: 'trigger_1', to: 'exit_1', branch: 'next' }],
          }),
          content_hash: hex64(),
          created_by: o.owner,
        },
      };
    },
  },
  // #13110 (Wave J3 Step 0): per-contact journey enrollment cursor and status. Lands in PENDING_TABLES before its migration.
  'ludy_email.journey_enrollment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      const journey = randomUUID();
      const contactPoint = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          {
            table: 'ludy_email.journey',
            values: {
              org_id: o.id,
              id: journey,
              name: `RLS journey ${tag()}`,
              topic_id: topic,
              trigger_kind: 'topic_subscribed',
              status: 'draft',
              graph: JSON.stringify({
                version: 1,
                entryNodeId: 'trigger_1',
                nodes: [
                  { id: 'trigger_1', type: 'trigger', label: 'Start', triggerKind: 'topic_subscribed' },
                  { id: 'exit_1', type: 'exit', label: 'End' },
                ],
                edges: [{ from: 'trigger_1', to: 'exit_1', branch: 'next' }],
              }),
              content_hash: hex64(),
              created_by: o.owner,
            },
          },
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `je-${tag()}@rls.test`, source_trust: 'user' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          journey_id: journey,
          contact_point_id: contactPoint,
          current_node_id: 'trigger_1',
          status: 'active',
          next_run_at: '2027-01-01T00:00:00Z',
          step_count: 0,
        },
      };
    },
  },
  // #13110 (Wave J3 Step 0): per-enrollment journey step execution log (NO_UPDATE: insert and delete only; UPDATE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_email.journey_step_log': {
    make: (o) => {
      const topic = randomUUID();
      const journey = randomUUID();
      const contactPoint = randomUUID();
      const enrollment = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          {
            table: 'ludy_email.journey',
            values: {
              org_id: o.id,
              id: journey,
              name: `RLS journey ${tag()}`,
              topic_id: topic,
              trigger_kind: 'topic_subscribed',
              status: 'draft',
              graph: JSON.stringify({
                version: 1,
                entryNodeId: 'trigger_1',
                nodes: [
                  { id: 'trigger_1', type: 'trigger', label: 'Start', triggerKind: 'topic_subscribed' },
                  { id: 'exit_1', type: 'exit', label: 'End' },
                ],
                edges: [{ from: 'trigger_1', to: 'exit_1', branch: 'next' }],
              }),
              content_hash: hex64(),
              created_by: o.owner,
            },
          },
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `jsl-${tag()}@rls.test`, source_trust: 'user' } },
          {
            table: 'ludy_email.journey_enrollment',
            values: {
              org_id: o.id,
              id: enrollment,
              journey_id: journey,
              contact_point_id: contactPoint,
              current_node_id: 'trigger_1',
              status: 'active',
              next_run_at: '2027-01-01T00:00:00Z',
              step_count: 0,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          journey_id: journey,
          enrollment_id: enrollment,
          node_id: 'trigger_1',
          node_type: 'trigger',
          step_index: 1,
          outcome: 'entered',
          next_node_id: 'exit_1',
        },
      };
    },
  },
  // #544 (Email E7, step 1 of 2): org-level email marketing settings (four-eyes, [QC] label, warm-up daily cap) and bounce/complaint guard state. One row per org (UNIQUE (org_id)). Lands in PENDING_TABLES before its migration.
  'ludy_email.marketing_setting': {
    update: { set: 'updated_at = updated_at' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); the seed already holds it',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // #542 (Email E5): single-use hashed double opt-in confirmation token (token_sha256 only, never plaintext). Definer-only MACHINERY, lands in PENDING_TABLES before its migration.
  'ludy_email.opt_in_token': {
    make: (o) => {
      const contactPoint = randomUUID();
      const topic = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `oi-${tag()}@rls.test`, source_trust: 'user' } },
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          contact_point_id: contactPoint,
          topic_id: topic,
          token_sha256: hex64(),
          expires_at: '2099-01-01T00:00:00Z',
        },
      };
    },
  },
  // #11940 (Wave C5b, Step 0): per-org opt-in BYO email provider metadata (Resend, Amazon SES, Postmark). Partial unique index enforces at most one active BYO provider per org (WHERE is_active); seeded rows stay inactive so own-org insert controls run cleanly.
  'ludy_email.provider_account': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'resend',
        is_active: 'false',
        status: 'active',
        webhook_key: randomBytes(16).toString('hex'),
        webhook_configured: 'false',
        masked_key_hint: 're_...1234',
        last_health_check_status: 'untested',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // #11940 (Wave C5b, Step 0): definer-only CredentialBroker-sealed BYO email provider secret envelope (MACHINERY, zero grants to login/tenant roles).
  'ludy_email.provider_account_secret': {
    make: (o) => {
      const account = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_email.provider_account',
            values: {
              org_id: o.id,
              id: account,
              provider: 'postmark',
              is_active: 'false',
              status: 'active',
              webhook_key: randomBytes(16).toString('hex'),
              webhook_configured: 'false',
              masked_key_hint: 'pm_...1234',
              last_health_check_status: 'untested',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), provider_account_id: account, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #11940 (Wave C5b, Step 0): definer-only org-bound BYO email provider delivery webhook event queue (MACHINERY, zero grants to login/tenant roles).
  'ludy_email.provider_event_pending': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'resend',
        provider_event_id: `evt-${tag()}`,
        provider_message_id: `msg-${tag()}`,
        kind: 'delivered',
        occurred_at: '2026-12-23T00:00:00Z',
        detail: '{}',
      },
    }),
  },
  // Email sender domains (#540, E3): a domain the org sends from, pending until the
  // worker's check proves it. The row starts pending and unchecked (the guard b_sender_domain_guard refuses anything else on insert), and a tenant role updates only the check's columns
  // (a column grant): the system moves the result, a user only next_check_at, so the update probes assign updated_at to itself. A domain is unique per org; each seeded one takes a name of
  // its own, and none is verified, so the one-org-per-verified-domain index is not touched.
  'ludy_email.sender_domain': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      setup: [],
      row: { org_id: o.id, id: randomUUID(), domain: `rls-${tag()}.vn`, verify_token: randomBytes(16).toString('hex'), dkim_selector: 'ludy202611', dkim_public_key: 'A'.repeat(120) },
    }),
  },
  // #8770 (Email drip sequences, step 0): multi-step drip email automation sequences (starts in draft; R2 approval required before active). Lands in PENDING_TABLES before its migration.
  'ludy_email.sequence': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      return {
        setup: [{ table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          name: `RLS sequence ${tag()}`,
          topic_id: topic,
          trigger_kind: 'topic_subscribed',
          status: 'draft',
          created_by: o.owner,
        },
      };
    },
  },
  // #8770 (Email drip sequences, step 0): per-contact enrollment and step cursor in a drip sequence (ON DELETE CASCADE from sequence and contact_point). Lands in PENDING_TABLES before its migration.
  'ludy_email.sequence_enrollment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      const sequence = randomUUID();
      const contactPoint = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          {
            table: 'ludy_email.sequence',
            values: {
              org_id: o.id,
              id: sequence,
              name: `RLS sequence ${tag()}`,
              topic_id: topic,
              trigger_kind: 'topic_subscribed',
              status: 'draft',
              created_by: o.owner,
            },
          },
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `se-${tag()}@rls.test`, source_trust: 'user' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          sequence_id: sequence,
          contact_point_id: contactPoint,
          status: 'active',
          current_step: 0,
          next_send_at: '2027-01-01T00:00:00Z',
        },
      };
    },
  },
  // #8770 (Email drip sequences, step 0): ordered step definitions (1..10) belonging to a drip sequence. Lands in PENDING_TABLES before its migration.
  'ludy_email.sequence_step': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      const sequence = randomUUID();
      return {
        setup: [
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          {
            table: 'ludy_email.sequence',
            values: {
              org_id: o.id,
              id: sequence,
              name: `RLS sequence ${tag()}`,
              topic_id: topic,
              trigger_kind: 'topic_subscribed',
              status: 'draft',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          sequence_id: sequence,
          step_order: 1,
          delay_hours: 0,
          locale: 'vi',
          subject: '[QC] RLS step subject',
          blocks: JSON.stringify([{ type: 'text', text: 'RLS step body' }]),
          content_hash: hex64(),
        },
      };
    },
  },
  // #542 (Email E5): hosted signup form configuration for /-/f/<form> (topic, consent text, double opt-in default). Lands in PENDING_TABLES before its migration.
  'ludy_email.signup_form': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const topic = randomUUID();
      return {
        setup: [{ table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          slug: `form-${tag()}`,
          title: 'RLS signup form',
          topic_id: topic,
          consent_text: 'Tôi đồng ý nhận email',
          consent_text_version: 'v1',
        },
      };
    },
  },
  // #542 (Email E5): topic subscription derived from its latest consent_event; requires a consent_event on creation and every state change. Lands in PENDING_TABLES before its migration.
  'ludy_email.subscription': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const contactPoint = randomUUID();
      const topic = randomUUID();
      const event = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.contact_point', values: { org_id: o.id, id: contactPoint, party_id: o.party, kind: 'email', value_norm: `sub-${tag()}@rls.test`, source_trust: 'user' } },
          { table: 'ludy_email.topic', values: { org_id: o.id, id: topic, name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' } },
          {
            table: 'ludy_email.consent_event',
            values: {
              org_id: o.id,
              id: event,
              contact_point_id: contactPoint,
              topic_id: topic,
              action: 'confirm',
              basis: 'double_opt_in',
              source: `member:${o.owner}`,
              evidence: JSON.stringify({ consentTextVersion: 'v1' }),
              occurred_at: '2026-11-01T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          contact_point_id: contactPoint,
          topic_id: topic,
          status: 'subscribed',
          latest_event_id: event,
        },
      };
    },
  },
  // #541 (Email E4): an org's email template (transactional slot override or campaign) and its draft content.
  // Tenant roles read, insert, update (name, subject, preheader, blocks, published_version, archived_at, updated_at only, via column grant), and delete unpublished drafts;
  // published_version stays null on insert (a guard trigger refuses publishing on insert, and freezes kind, slot, locale, created_by, and created_at).
  'ludy_email.template': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        kind: 'campaign',
        locale: 'vi',
        name: `RLS matrix template ${tag()}`,
        subject: 'RLS matrix subject',
        blocks: JSON.stringify([{ type: 'text', text: 'RLS matrix body' }]),
        created_by: o.owner,
      },
    }),
  },
  // #541 (Email E4): an immutable published version of an email template (APPEND_ONLY: SELECT and INSERT only, no UPDATE or DELETE for any tenant role).
  // Each row seeds a parent template of its own; version 1 starts at 1 for that template.
  'ludy_email.template_version': {
    make: (o) => {
      const template = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_email.template',
            values: {
              org_id: o.id,
              id: template,
              kind: 'campaign',
              locale: 'vi',
              name: `RLS matrix template ${tag()}`,
              subject: 'RLS matrix subject',
              blocks: JSON.stringify([{ type: 'text', text: 'RLS matrix body' }]),
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template,
          version: 1,
          subject: 'RLS matrix subject',
          blocks: JSON.stringify([{ type: 'text', text: 'RLS matrix body' }]),
          text_body: 'RLS matrix body',
          content_sha256: hex64(),
          published_by: o.owner,
        },
      };
    },
  },
  // #542 (Email E5): subscription topic per org with preference-page text. Lands in PENDING_TABLES before its migration.
  'ludy_email.topic': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), name: `RLS topic ${tag()}`, preference_text: 'Bản tin hằng tháng' },
    }),
  },
  // #543 (Email E6): hashed unsubscribe token revocation markers (token_sha256 only, never raw tokens). Definer-only MACHINERY, lands in PENDING_TABLES before its migration.
  'ludy_email.unsubscribe_revocation': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), token_sha256: hex64() },
    }),
  },
  // Definer-only machinery (External Email API v1.1 Slice 3, #10370, step 0): outbound webhook delivery log carrying PII-minimal metadata only.
  'ludy_email.webhook_delivery': {
    make: (o) => {
      const message = { ...mailMessageRow(o), source: 'email.api_v1' };
      const endpoint = emailWebhookEndpointRow(o);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.mail_message', values: message },
          { table: 'ludy_email.webhook_endpoint', values: endpoint },
        ],
        row: {
          org_id: o.id,
          id,
          endpoint_id: endpoint.id,
          message_id: message.id,
          event_type: 'email.delivered',
          status: 'queued',
          payload_json: JSON.stringify({
            eventId: id,
            eventType: 'email.delivered',
            occurredAt: '2026-12-20T00:00:00.000Z',
            orgId: o.id,
            messageId: message.id,
            status: 'delivered',
          }),
        },
      };
    },
  },
  // Definer-only machinery (External Email API v1.1 Slice 3, #10370, step 0): outbound webhook endpoint with broker-sealed HMAC secret_envelope.
  'ludy_email.webhook_endpoint': {
    make: (o) => ({ row: emailWebhookEndpointRow(o) }),
  },
  // #9174 (Cross-App Deep Linking Wave 1A-2, step 0; docs/plan/cross-app-deep-linking.md 4.2): the link of an ad invoice (ludy_ads.ad_invoice, by id only, no cross-schema
  // foreign key) to the journal voucher its approved proposal posted. One row per invoice (UNIQUE (org_id, ad_invoice_id)), so every row gets an invoice id of its own; the entity is
  // filled by b_legal_entity (the org's default). The voucher (with its balanced entry) and the proposal are real rows, so the probe stays valid whether or not the migration adds
  // foreign keys to them. Tenant roles hold no INSERT on journal_entry or journal_line, so the first call for an org (the seed, as the database owner) writes them and every later
  // probe names the cached voucher and proposal, which any number of links may share. Lands in PENDING_TABLES before its migration.
  'ludy_finance.ad_invoice_posting': {
    make: (o) => {
      const row = (seeded: { voucher: string; proposal: string }) => ({ org_id: o.id, id: randomUUID(), ad_invoice_id: randomUUID(), journal_voucher_id: seeded.voucher, proposal_id: seeded.proposal });
      const cached = adInvoicePostingProbeRefs.get(o.id);
      if (cached) return { setup: [], row: row(cached) };
      const seeded = { voucher: randomUUID(), proposal: randomUUID() };
      const entry = randomUUID();
      adInvoicePostingProbeRefs.set(o.id, seeded);
      return {
        setup: [
          { table: 'ludy_finance.journal_voucher', values: { org_id: o.id, id: seeded.voucher, voucher_date: '2026-10-01', description: 'RLS matrix ad invoice' } },
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.journal_voucher', source_id: seeded.voucher } },
          balancingLine(o.id, entry, 1, 'debit'),
          balancingLine(o.id, entry, 2, 'credit'),
          {
            table: 'ludy_kernel.proposal',
            values: { org_id: o.id, id: seeded.proposal, kind: 'rls.matrix', command: 'rls.matrix', status: 'rejected', title: 'RLS matrix', payload: '{}' },
          },
        ],
        row: row(seeded),
      };
    },
  },
  // #9888 (Wave 5B-1): Online balance confirmation request (131/331) with frozen snapshot and optional public link.
  'ludy_finance.balance_confirmation_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          direction: '131',
          from_date: '2026-10-01',
          as_of_date: '2026-10-31',
          currency: 'VND',
          entity_name: 'RLS Matrix Entity',
          party_name: `RLS matrix party ${tag()}`,
          opening_balance: '0',
          period_debit: '0',
          period_credit: '0',
          closing_balance: '0',
          unlinked_balance: '0',
          status: 'draft',
        },
      };
    },
  },
  // The number of a bank account (#2183): the digits a statement file names, recorded on a bank account of an entity (the
  // org's default, by its trigger) so a statement matches without a bank feed. One number per org (a unique key), so every
  // row gets its own. Written and removed whole by owners' and admins' commands: tenant roles read, insert and delete.
  'ludy_finance.bank_account_number': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), bank_account: '1121', account_number: String(100_000_000_000 + bankAccountNumber++) } }),
  },
  // #5427 (step 0): a learned bank-line account rule: the keyed hash and version of a statement line's words, the account it points at and
  // the voucher whose approval taught it (one voucher with its entry, as the cash_voucher and bank_party_rule cases seed it). The entity is the
  // org's default, by its trigger.
  'ludy_finance.bank_account_rule': {
    make: (o) => {
      const voucher = randomUUID();
      const entry = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.cash_voucher', values: { org_id: o.id, id: voucher, voucher_type: 'bank_debit', voucher_date: '2026-10-01', cash_account: '1121', description: 'RLS matrix', amount: '100' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          key_hash: `k1:${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`,
          key_version: 1,
          account_code: '6422',
          source_voucher_id: voucher,
        },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.cash_voucher', source_id: voucher } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 1, account_code: '6422', debit: '100', credit: '0' } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 2, account_code: '1121', debit: '0', credit: '100' } },
        ],
      };
    },
  },
  // Bank statement lines (#326): append-only, one row per line of an import, on a bank account (112 or an org
  // sub-account under it). Tenant roles read and insert; nothing updates or deletes a line.
  // Bank feed accounts (ADR-0039, #2044): an account a bank feed connection reaches, mapped to a bank account of an
  // entity (the org's default, by its trigger). Tenant roles update only the bank account and the sync cursor (a
  // column grant), so the update probes assign the cursor to itself.
  'ludy_finance.bank_feed_account': {
    update: { set: 'cursor = cursor' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_sandbox' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, external_account_id: 'SBX-001', bank_account: '1121' },
      };
    },
  },
  // #4203 (Tingee S3 of #2045, ADR-0039): the webhook hook key of a bank feed connection, one per connection: the SHA-256 (hex) of 128 random bits that the route's URL carries, the dates it was made, rotated
  // and last seen, and how many notices were refused in the current hour (ten stop the hook until it is rotated). Definer-only, in MACHINERY; it references a connection of the same org.
  'ludy_finance.bank_feed_hook': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_tingee' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, key_sha256: hex64() },
      };
    },
  },
  // The accounts a bank feed connection reaches, as the worker last listed them (ADR-0039, #2044 part 2b). Tenant roles
  // update only the name and when it was listed (a column grant), so the update probes assign the name to itself.
  'ludy_finance.bank_feed_listed_account': {
    update: { set: 'display_name = display_name' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_sandbox' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, external_account_id: 'SBX-001', display_name: 'Sandbox Bank 001' },
      };
    },
  },
  // #4203: a signed notice waiting for the worker to verify: the request id, the provider's timestamp and signature as sent, and the raw body (personal data: transfer content and a payer's name). Definer-only, in
  // MACHINERY; deleted when verified and by the sweep after 10 minutes. It references a hook of the same org.
  'ludy_finance.bank_feed_webhook_notice': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_tingee' };
      const hook = { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, key_sha256: hex64() };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_finance.bank_feed_hook', values: hook },
        ],
        row: { org_id: o.id, id: randomUUID(), hook_id: hook.id, request_id: randomUUID(), notice_timestamp: '20261120120000000', signature: hex64(), body: '{"clientId":"rls-matrix"}' },
      };
    },
  },
  'ludy_finance.bank_line': {
    make: (o) => ({
      row: { org_id: o.id, bank_account: '1121', import_id: randomUUID(), position: 1, value_date: '2026-10-01', description: 'RLS matrix', amount: '100' },
    }),
  },
  // #8168 (Step 0): links an open bank statement line to an already-posted bank voucher (same account, direction, amount, and date window),
  // with one-way soft-unlink (column-level UPDATE on unlinked_at/unlinked_by, no DELETE). Entity is filled by b_legal_entity. Lands in PENDING_TABLES before its migration.
  'ludy_finance.bank_line_voucher_link': {
    update: { set: 'unlinked_at = pg_catalog.now()', where: 'unlinked_at IS NULL', blindSet: 'unlinked_at = pg_catalog.now()' },
    make: (o) => {
      const bankLine = randomUUID();
      const cachedVoucher = bankLineLinkProbeVouchers.get(o.id);
      if (cachedVoucher) {
        return {
          setup: [
            {
              table: 'ludy_finance.bank_line',
              values: { org_id: o.id, id: bankLine, bank_account: '1121', import_id: randomUUID(), position: 1, value_date: '2026-10-15', description: 'RLS matrix', amount: '-100000' },
            },
          ],
          row: { org_id: o.id, id: randomUUID(), bank_line_id: bankLine, voucher_id: cachedVoucher, linked_by: o.owner },
        };
      }
      const seedVoucher = randomUUID();
      const seedEntry = randomUUID();
      const probeVoucher = randomUUID();
      const probeEntry = randomUUID();
      bankLineLinkProbeVouchers.set(o.id, probeVoucher);
      return {
        setup: [
          {
            table: 'ludy_finance.bank_line',
            values: { org_id: o.id, id: bankLine, bank_account: '1121', import_id: randomUUID(), position: 1, value_date: '2026-10-15', description: 'RLS matrix', amount: '-100000' },
          },
          {
            table: 'ludy_finance.cash_voucher',
            values: { org_id: o.id, id: seedVoucher, voucher_type: 'bank_debit', voucher_date: '2026-10-15', cash_account: '1121', description: 'RLS matrix', amount: '100000' },
          },
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, seedEntry).values, entry_date: '2026-10-15', source_type: 'finance.cash_voucher', source_id: seedVoucher } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: seedEntry, line_no: 1, account_code: '6422', debit: '100000', credit: '0' } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: seedEntry, line_no: 2, account_code: '1121', debit: '0', credit: '100000' } },
          {
            table: 'ludy_finance.cash_voucher',
            values: { org_id: o.id, id: probeVoucher, voucher_type: 'bank_debit', voucher_date: '2026-10-15', cash_account: '1121', description: 'RLS matrix probe', amount: '100000' },
          },
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, probeEntry).values, entry_date: '2026-10-15', source_type: 'finance.cash_voucher', source_id: probeVoucher } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: probeEntry, line_no: 1, account_code: '6422', debit: '100000', credit: '0' } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: probeEntry, line_no: 2, account_code: '1121', debit: '0', credit: '100000' } },
        ],
        row: { org_id: o.id, id: randomUUID(), bank_line_id: bankLine, voucher_id: seedVoucher, linked_by: o.owner },
      };
    },
  },
  // #2402: a learned bank-line rule: the keyed hash of a statement line's words, the party it points at and the voucher whose approval
  // taught it (one voucher with its entry, as the cash_voucher case seeds it). The entity is the org's default, by its trigger.
  'ludy_finance.bank_party_rule': {
    make: (o) => {
      const voucher = randomUUID();
      const entry = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.cash_voucher', values: { org_id: o.id, id: voucher, voucher_type: 'cash_payment', voucher_date: '2026-10-01', cash_account: '1111', party_id: o.party, description: 'RLS matrix', amount: '100' } }],
        row: { org_id: o.id, id: randomUUID(), kind: 'text', key_hash: `k1:${randomUUID().replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`, party_id: o.party, source_voucher_id: voucher },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.cash_voucher', source_id: voucher } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 1, account_code: '331', debit: '100', credit: '0' } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 2, account_code: '1111', debit: '0', credit: '100' } },
        ],
      };
    },
  },
  // Cash and bank vouchers (#327): append-only, numbered per org and type by the insert trigger (the row gives no
  // number). By commit a voucher must have its journal entry, on its date, moving the cash account by its amount, so
  // seeding completes it with that entry (written as the database owner); the probes roll back before that check.
  // #5326 (step 0): an item the owner entered into the 90-day cash forecast (rent, a loan, payroll, a one-off): a label, a category, the direction of the money, an amount, a first date, a recurrence and an
  // optional end date, per legal entity. Tenant roles read, insert, update the editable columns (a column grant: never org_id, id, the entity or the author) and delete; the owner's and an admin's write is
  // the command's own access (finance.cash_forecast_item_set and finance.cash_forecast_item_remove), as for the other finance settings. The entity is the org's default, by its trigger (b_legal_entity); the columns
  // with a default or that may be empty (the end date, the author, the two dates of the row) are left out. Its table landed in #5326 (step 2), which removed it from PENDING_TABLES.
  'ludy_finance.cash_forecast_item': {
    update: { set: 'label = label' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), label: `RLS matrix item ${tag()}`, category: 'rent', direction: 'out', amount: '1000000', first_date: '2026-12-05', recurrence: 'once' },
    }),
  },
  'ludy_finance.cash_voucher': {
    make: (o) => {
      const id = randomUUID();
      const entry = randomUUID();
      return {
        row: { org_id: o.id, id, voucher_type: 'cash_payment', voucher_date: '2026-10-01', cash_account: '1111', party_id: o.party, description: 'RLS matrix', amount: '100' },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.cash_voucher', source_id: id } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 1, account_code: '331', debit: '100', credit: '0' } },
          { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 2, account_code: '1111', debit: '0', credit: '100' } },
        ],
      };
    },
  },
  // #1399: a learned account rule. An org-wide keyword rule names no vendor and no source document.
  'ludy_finance.categorization_rule': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), match_kind: 'keyword', match_text: `rls matrix ${tag()}`, debit_account: '6422' } }),
  },
  // #2515: an order of a marketplace (ADR-0045 point 5), read from a report a member confirmed: the platform, the platform's order number and the day; it takes the org's default
  // entity by its trigger, and carries no buyer data. Tenant roles read and insert; nothing updates or deletes it.
  'ludy_finance.channel_order': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), platform: 'shopee', order_no: channelOrderNo() } }),
  },
  // #2515: one line of an order (the SKU, the quantity, the amounts, how far it has got). It takes its order's entity, and the order is seeded with it. Tenant roles read, insert and
  // move a line's stage forward, so the update probes assign the stage to itself.
  'ludy_finance.channel_order_line': {
    update: { set: 'stage = stage' },
    make: (o) => {
      const order = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.channel_order', values: { org_id: o.id, id: order, platform: 'shopee', order_no: channelOrderNo() } }],
        row: { org_id: o.id, id: randomUUID(), order_id: order, line_key: 'RLS-matrix', quantity: '1', stage: 'placed' },
      };
    },
  },
  // #2516: the income report of a platform for a period (ADR-0045 point 5), read from a file a member confirmed: the period, the platform's payout reference and the net the report states; it
  // takes the org's default entity by its trigger and carries no buyer data. Tenant roles read and insert; nothing updates or deletes it.
  'ludy_finance.channel_settlement': {
    make: (o) => {
      const day = channelSettlementDay();
      return { row: { org_id: o.id, id: randomUUID(), platform: 'shopee', period_start: day, period_end: day, report_net: '0' } };
    },
  },
  // #2516: what the platform paid for one order of a settlement. It takes its settlement's entity, and the settlement and the order it names are seeded with it. The net is what the columns say
  // (sales less the deductions), so the seeded row is a sale of 100000 with a commission of 5000. Tenant roles read and insert; nothing updates or deletes it.
  'ludy_finance.channel_settlement_line': {
    make: (o) => {
      const order = randomUUID();
      const settlement = randomUUID();
      const day = channelSettlementDay();
      return {
        setup: [
          { table: 'ludy_finance.channel_order', values: { org_id: o.id, id: order, platform: 'shopee', order_no: channelOrderNo() } },
          { table: 'ludy_finance.channel_settlement', values: { org_id: o.id, id: settlement, platform: 'shopee', period_start: day, period_end: day, report_net: '95000' } },
        ],
        row: { org_id: o.id, id: randomUUID(), settlement_id: settlement, order_id: order, line_key: 'RLS-matrix', sales: '100000', commission: '5000', net: '95000' },
      };
    },
  },
  // #6774 (step 1 of 2): what a person tells Ludy about one entity and tax year for the CIT estimate: the founding date (only in the year it was founded), the revenue on the filed return, the revenue expected in a first period and
  // whether the company is related to one that does not qualify for the small-business rates. One row per (org, entity, tax_year), so each factory row takes a year of its own. Tenant roles read, insert and update the editable
  // columns (a column grant: never org_id, id, the entity or the year); nothing deletes a row. The owner's and an admin's write is the command's own access (finance.cit.year_input.set), as for the other finance settings. The
  // entity is the org's default, by its trigger (b_legal_entity); the columns with a default or that may be empty are left out. Its factory lands before its table.
  'ludy_finance.cit_year_input': {
    update: { set: 'related_company = related_company' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), tax_year: citYearInputYear++ } }),
  },
  // #2488: the org's one row of payment reminder settings: the days after an invoice date a sale falls due, and the switch of the weekly "Hôm nay cần bạn"
  // item. Org-wide, so no entity. Tenant roles update the two values and who set them (a column grant), so the update probes assign a value to itself.
  'ludy_finance.collection_setting': {
    update: { set: 'terms_days = terms_days' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command (finance-payment-reminders-settings.db.test.ts tests it)',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // #13357 (Wave 30-2, Step 0): optional per-project/contract/department target budget and minimum gross-margin% thresholds per legal entity.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, update editable columns (target_budget, min_gross_margin_pct, updated_at), and delete; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.cost_object_target': {
    update: { set: 'target_budget = target_budget' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        cost_object_kind: 'project',
        cost_object_code: `PRJ-${tag().toUpperCase()}`,
        target_budget: '100000000.00',
        min_gross_margin_pct: '20.00',
        created_by: o.owner,
      },
    }),
  },
  // #2488: what the org set for one customer: its own payment terms, and a date until which no reminder is drafted for it. One row per customer (UNIQUE
  // (org_id, party_id)), so each row seeds a customer of its own. Tenant roles update the two values and who set them (a column grant).
  'ludy_finance.customer_collection': {
    update: { set: 'paused_until = paused_until' },
    noInsertControl: 'one row per customer (UNIQUE (org_id, party_id)); the members who may send reminders write it, through its command (finance-payment-reminders-settings.db.test.ts tests it)',
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix customer ${tag()}` } }],
        row: { org_id: o.id, id: randomUUID(), party_id: party, terms_days: 45 },
      };
    },
  },
  // Monthly depreciation and allocation of the register (#919): append-only, one row per asset and month, naming the
  // journal entry that posted it. Tenant roles read and insert; nothing updates or deletes a line.
  'ludy_finance.depreciation_line': {
    make: (o) => {
      const asset = fixedAssetRow(o);
      return {
        setup: [{ table: 'ludy_finance.fixed_asset', values: asset }],
        row: { org_id: o.id, id: randomUUID(), asset_id: asset.id, month: '2026-10-01', amount: '1000000', entry_id: randomUUID() },
      };
    },
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): approved supplier payout batch header with RESTRICTIVE le_scope on legal_entity_id (filled by b_legal_entity) and owner/admin/system write control. Lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_batch': {
    update: { set: 'status = status', blindSet: "status = 'queued'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'disbursement_sandbox',
        proposal_id: randomUUID(),
        approved_by: o.owner,
        approver_step_up_at: '2026-12-25T00:00:00Z',
        total_amount: '100000.0000',
        currency: 'VND',
        status: 'queued',
      },
    }),
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): per-invoice supplier payout batch item with RESTRICTIVE le_scope on legal_entity_id, composite idempotency key, and partial live-payment unique indexes. Lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_batch_item': {
    update: { set: 'status = status', blindSet: "status = 'queued'" },
    noInsertControl: 'enforces partial unique indexes on (org_id, supplier_payment_id) and (org_id, purchase_document_id) for live items; disbursement commands and triggers govern inserts (disbursement.db.test.ts tests it)',
    make: (o) => {
      const account = randomUUID();
      const hash = randomUUID().replaceAll('-', '').repeat(2);
      const payment = randomUUID();
      const batch = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_finance.supplier_bank_account',
            values: { org_id: o.id, id: account, party_id: o.party, bank_name: 'RLS matrix bank', account_holder_sealed: 'crove:s1:rls-matrix-holder', number_sealed: 'crove:s1:rls-matrix', number_hash: hash, hash_key_id: 'k1', last4: '1234', created_by: o.owner },
          },
          {
            table: 'ludy_finance.supplier_bank_account_change',
            values: { org_id: o.id, id: randomUUID(), party_id: o.party, account_id: account, kind: 'added', new_number_hash: hash, changed_by: o.owner, step_up_at: '2026-12-25T00:00:00Z' },
          },
          {
            table: 'ludy_finance.supplier_payment',
            values: { org_id: o.id, id: payment, party_id: o.party, purchase_document_id: o.document, amount: '110.0000', currency: 'VND', bank_account_id: account, number_hash: hash, hash_key_id: 'k1', proposal_id: randomUUID(), approved_by: o.owner, approver_step_up_at: '2026-12-25T00:00:00Z' },
          },
          {
            table: 'ludy_finance.disbursement_batch',
            values: { org_id: o.id, id: batch, provider: 'disbursement_sandbox', proposal_id: randomUUID(), approved_by: o.owner, approver_step_up_at: '2026-12-25T00:00:00Z', total_amount: '110.0000', currency: 'VND', status: 'queued' },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          batch_id: batch,
          supplier_payment_id: payment,
          purchase_document_id: o.document,
          idempotency_key: `LUDY-${hex64().slice(0, 24)}`,
          amount: '110.0000',
          status: 'queued',
        },
      };
    },
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): per-org R3 per-batch and daily VND cap policy (PRIMARY KEY (org_id, id), UNIQUE (org_id), apply_tenant_rls, RESTRICTIVE owner-only write policy). Lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_limit_policy': {
    noInsertControl: 'one row per org (PRIMARY KEY (org_id, id), UNIQUE (org_id)); owners manage via R3 finance.disbursement_limit.update with fresh aal2 MFA (disbursement.db.test.ts tests it)',
    update: { set: 'max_batch_amount_vnd = max_batch_amount_vnd' },
    make: (o) => ({
      setup: [],
      row: {
        org_id: o.id,
        id: randomUUID(),
        max_batch_amount_vnd: '50000000.0000',
        max_daily_amount_vnd: '100000000.0000',
        updated_by: o.owner,
      },
    }),
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): idempotent verified disbursement webhook event log (UNIQUE (org_id, provider, external_tx_id), apply_tenant_rls, system write). Lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_webhook_event': {
    noInsertControl: 'system-only write control: only the disbursement reconciliation worker writes verified webhook events via finance.disbursement.reconcile_status (disbursement.db.test.ts tests it)',
    update: { set: 'processing_status = processing_status', blindSet: "processing_status = 'received'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'disbursement_sandbox',
        external_tx_id: `disb-${tag()}`,
        signature_sha512: 'a'.repeat(128),
        processing_status: 'received',
      },
    }),
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): per-connection disbursement webhook hook key (SHA-256 of 128 random bits, mirrors bank_feed_hook). Definer-only, in MACHINERY; lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_webhook_hook': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'disbursement_tingee' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, hook_key_sha256: hex64() },
      };
    },
  },
  // #12945 (Wave 26-0 Step 0, docs/plan/tingee-disbursement.md): transient signed disbursement webhook notice parked for worker HMAC-SHA512 verification (deleted on claim and by 10-minute sweep). Definer-only, in MACHINERY; lands in PENDING_TABLES before its migration.
  'ludy_finance.disbursement_webhook_notice': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'disbursement_tingee' };
      const hook = { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, hook_key_sha256: hex64() };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_finance.disbursement_webhook_hook', values: hook },
        ],
        row: { org_id: o.id, id: randomUUID(), hook_id: hook.id, request_id: randomUUID(), notice_timestamp: '20261225120000000', signature: hex64(), body: '{"clientId":"rls-matrix"}' },
      };
    },
  },
  // #9415 (Wave 4B Step 1): A document request to a supplier or buyer.
  'ludy_finance.document_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), recipient_name: `Supplier ${tag()}`, recipient_email: `req-${tag()}@example.test`, channel: 'zalo_copy', status: 'draft', due_date: '2026-10-31', remind_every_days: 3 },
    }),
  },
  // #9415 (Wave 4B Step 1): An item in a document request, linked to a bank line.
  'ludy_finance.document_request_item': {
    update: { set: "status = status" },
    make: (o) => {
      const reqId = randomUUID();
      const lineId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_finance.document_request',
            values: { org_id: o.id, id: reqId, recipient_name: `Supplier ${tag()}`, recipient_email: `req-${tag()}@example.test`, channel: 'zalo_copy', status: 'draft', due_date: '2026-10-31', remind_every_days: 3 },
          },
          {
            table: 'ludy_finance.bank_line',
            values: { org_id: o.id, id: lineId, bank_account: '1121', import_id: randomUUID(), position: 1, value_date: '2026-10-15', description: 'RLS matrix', amount: '-100000' },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), request_id: reqId, bank_line_id: lineId, status: 'pending' },
      };
    },
  },
  // #2501: an org's connection to an e-invoice provider (ADR-0044 point 2): the channel connection that holds the sealed credential, the seller's tax code and the
  // entity it issues for (the org's default, by its trigger). Tenant roles update only the last connection test (a column grant), so the update probes assign
  // the state to itself.
  'ludy_finance.einvoice_connection': {
    update: { set: 'last_test_state = last_test_state' },
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'einvoice_sandbox' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, provider: 'einvoice_sandbox', seller_tax_code: einvoiceTaxCode() },
      };
    },
  },
  // #2500: a sales e-invoice draft. Its series belongs to the same entity (a composite key), so each draft seeds a series of its own.
  'ludy_finance.einvoice_draft': {
    make: (o) => {
      const series = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.einvoice_series', values: { org_id: o.id, id: series, provider: 'sandbox', template_no: '1', symbol: einvoiceSymbol() } }],
        row: { org_id: o.id, id: randomUUID(), series_id: series, invoice_date: '2026-11-03', buyer_kind: 'consumer', subtotal: '0', vat_amount: '0', total: '0' },
      };
    },
  },
  // #2500: a line of a draft; it takes its draft's entity, and the draft is seeded with it.
  'ludy_finance.einvoice_draft_line': {
    make: (o) => {
      const draft = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.einvoice_draft', values: { org_id: o.id, id: draft, invoice_date: '2026-11-03', buyer_kind: 'consumer', subtotal: '100', vat_amount: '10', total: '110' } }],
        row: { org_id: o.id, id: randomUUID(), draft_id: draft, line_no: 1, description: 'RLS matrix', quantity: '1', unit_price: '100', amount: '100', vat_rate: '10%', vat_amount: '10' },
      };
    },
  },
  // #2504: an error recorded on an invoice (a buyer notice and a form 04/SS to do). It needs a draft of the same entity, seeded with it; tenant roles update only the four step columns
  // (a column grant), so the update probes assign a step to itself, and there is no delete grant at all. The command, not the table, requires the draft to be issued.
  'ludy_finance.einvoice_notice': {
    update: { set: 'buyer_notice_state = buyer_notice_state' },
    make: (o) => {
      const draft = randomUUID();
      const entity = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix notice ${tag()}`, created_by: o.owner } },
          { table: 'ludy_finance.einvoice_draft', values: { org_id: o.id, id: draft, legal_entity_id: entity, invoice_date: '2026-11-03', buyer_kind: 'consumer', subtotal: '0', vat_amount: '0', total: '0' } },
        ],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, draft_id: draft, field: 'buyer_name', correct_text: 'RLS matrix' },
      };
    },
  },
  // #2500: a series a provider holds (template number and symbol), linked to one entity of the org (the org's default, by its trigger). Tenant roles
  // update the description and the default flag (a column grant), so the update probes assign the flag to itself. Symbols are unique per entity.
  'ludy_finance.einvoice_series': {
    update: { set: 'is_default = is_default' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), provider: 'sandbox', template_no: '1', symbol: einvoiceSymbol() } }),
  },
  // #10102 (Wave 5C-B1, Step 0; Refs #10099): standalone TK 141 employee/founder cash advance per legal entity.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) and seeds its person party. Lands in PENDING_TABLES before its migration.
  'ludy_finance.employee_advance': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'person', name: `RLS matrix employee ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          advance_date: '2026-10-01',
          due_date: '2026-10-31',
          amount: '5000000',
          settled_amount: '0',
          currency: 'VND',
          payout_account: '1111',
          purpose: 'RLS matrix employee advance',
          status: 'draft',
          created_by: o.owner,
        },
      };
    },
  },
  // The register of fixed assets and prepaid costs (#919): one row per asset, never deleted. Tenant roles update only
  // the end of its schedule (a column grant), so the update probes assign end_reason to itself.
  // #5182: a person's mark that one hit of the monthly review of unusual entries was looked at: one row per (entry, rule), append-only, its entity filled from its entry by the legal-entity trigger. A mark points at a
  // journal entry, which a login role cannot create (tenant roles hold no INSERT on journal_entry), so a probe's own transaction cannot build one: every row names the org's committed entry (o.entry, the seed's).
  // (entry, rule) is unique and the seed row is the only committed one, so the first row made for an org (the seed's, in beforeAll) takes one rule and every later row (a probe's, rolled back) another.
  'ludy_finance.entry_review_mark': {
    make: (o) => {
      const seeded = entryReviewMarkSeeded.has(o.id);
      entryReviewMarkSeeded.add(o.id);
      return { row: { org_id: o.id, id: randomUUID(), entry_id: o.entry, rule: seeded ? 'off_day' : 'amount_outlier', marked_by: o.owner } };
    },
  },
  // #7918 (Wave 65a, step 0; Refs #7892): per-entity monthly operating expense budget cap by category.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, update editable columns (budget_amount), and delete; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.expense_budget': {
    update: { set: 'budget_amount = budget_amount' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period_ym: expenseBudgetMonth(),
        category: 'rent',
        budget_amount: '15000000',
        created_by: o.owner,
      },
    }),
  },
  // #13375 (Wave 31-2, graduated from Step 0 #13382): self-learning expense categorization & costObject rules table.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, update granted mutable metadata columns (status, priority, evidence_count, source_refs, approval/rejection/disable metadata), and delete; target account/VAT/costObject columns are immutable after insert; agent writes are refused by agent_write_guard.
  'ludy_finance.expense_categorization_rule': {
    update: { set: 'priority = priority', blindSet: 'priority = 50' },
    make: (o) => {
      const kw = `dien luc ${tag().toLowerCase()}`;
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          keyword: kw,
          match_label: kw,
          regime: 'tt133',
          expense_account_code: '6422',
          vat_rate_code: '10',
          status: 'pending_approval',
          priority: 100,
          evidence_count: 2,
          source_kind: 'correction_detected',
          source_refs: '[]',
          created_by: o.owner,
        },
      };
    },
  },
  // #10102 (Wave 5C-B1, Step 0; Refs #10099): standalone expense claim / advance settlement header per legal entity.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) and seeds its person party. Lands in PENDING_TABLES before its migration.
  'ludy_finance.expense_claim': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'person', name: `RLS matrix employee ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          kind: 'direct_reimbursement',
          claim_date: '2026-10-15',
          title: 'RLS matrix expense claim',
          total_net: '1000000',
          total_vat: '100000',
          total_amount: '1100000',
          delta_amount: '0',
          delta_mode: 'none',
          payout_account: '1111',
          has_vat_non_cash_risk: 'false',
          has_missing_invoice: 'false',
          ly_flags: '[]',
          status: 'draft',
          created_by: o.owner,
        },
      };
    },
  },
  // #10102 (Wave 5C-B1, Step 0; Refs #10099): line item of a standalone expense claim / advance settlement.
  // Takes its claim's legal entity via b_legal_entity and seeds its parent expense_claim and person party. Lands in PENDING_TABLES before its migration.
  'ludy_finance.expense_claim_line': {
    update: { set: 'description = description', blindSet: "description = 'RLS matrix expense line'" },
    make: (o) => {
      const party = randomUUID();
      const claim = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'person', name: `RLS matrix employee ${tag()}` } },
          {
            table: 'ludy_finance.expense_claim',
            values: {
              org_id: o.id,
              id: claim,
              party_id: party,
              kind: 'direct_reimbursement',
              claim_date: '2026-10-15',
              title: 'RLS matrix expense claim',
              total_net: '1000000',
              total_vat: '100000',
              total_amount: '1100000',
              delta_amount: '0',
              delta_mode: 'none',
              payout_account: '1111',
              has_vat_non_cash_risk: 'false',
              has_missing_invoice: 'false',
              ly_flags: '[]',
              status: 'draft',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          claim_id: claim,
          line_no: 1,
          expense_date: '2026-10-15',
          description: 'RLS matrix expense line',
          expense_account: '6422',
          amount_net: '1000000',
          vat_amount: '100000',
          vat_deductible: 'true',
          total: '1100000',
          payment_method: 'cash',
          vat_non_cash_risk: 'false',
          missing_vat_invoice: 'false',
        },
      };
    },
  },
  // #7986 (Wave 66c, step 0; Refs #7895): org-scoped custom Excel export template (Fast, Bravo, or user profile).
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, update editable columns (sheet_name, etc.), and delete; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.export_template': {
    update: { set: 'sheet_name = sheet_name', blindSet: "sheet_name = 'Mua hang'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix template ${tag()}`,
        voucher_kind: 'purchase',
        sheet_name: 'Mua hang',
        date_format: 'DD/MM/YYYY',
        columns: JSON.stringify([{ header: 'Ngay hach toan', fieldKey: 'entryDate' }]),
        updated_by: o.owner,
      },
    }),
  },
  // #8579 -> #8573 (FCT-1, step 1; Refs #8572): Foreign Contractor Tax (Circular 103/2014/TT-BTC) assessment rows.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, and update (no DELETE grant); agent writes are refused by agent_write_guard.
  'ludy_finance.fct_assessment': {
    update: { set: 'deductible_vat = deductible_vat' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period: '2026-10',
        contract_mode: 'gross',
        service_category: 'services_saas',
        currency: 'USD',
        foreign_amount: '1000.00',
        exchange_rate: '25000.000000',
        base_vnd: '25000000',
        cit_rate: '0.0500',
        vat_rate: '0.0500',
        cit_taxable_vnd: '25000000',
        cit_amount_vnd: '1250000',
        vat_taxable_vnd: '25000000',
        vat_amount_vnd: '1250000',
        deductible_vat: 'true',
        status: 'draft',
        created_by: o.owner,
      },
    }),
  },
  'ludy_finance.fixed_asset': {
    // An ended asset is frozen (its before-update trigger refuses any update, 55000), and the seeded rows of fixed_asset_end_proposal are ended assets: the probes touch the rows still open.
    update: { set: 'end_reason = end_reason', where: 'ended_month IS NULL' },
    make: (o) => ({ row: fixedAssetRow(o) }),
  },
  // #6715: the disposal voucher proposal of the end of a fixed asset (a row only for an ended asset, so the seeded asset is ended); append-only, the latest row of an asset is the live link. The entity
  // is the asset's, filled by its b_legal_entity trigger.
  'ludy_finance.fixed_asset_end_proposal': {
    make: (o) => {
      const asset = { ...fixedAssetRow(o), ended_month: '2026-09-01', end_reason: 'RLS matrix end', ended_by: o.owner };
      return {
        setup: [{ table: 'ludy_finance.fixed_asset', values: asset }],
        row: { org_id: o.id, id: randomUUID(), asset_id: asset.id, proposal_id: randomUUID(), created_by: o.owner },
      };
    },
  },
  // #2517: the household business profile of a legal entity of kind household (ADR-0045, plan stock-and-marketplaces.md section 8.5): the tax group, the PIT method, the trades, whether it is
  // registered for e-invoices and the representative's name, one row per (org, entity, effective_from), so a change is a new dated row. Only an entity of kind household may have one, so each
  // seeded row names a household entity of its own (seeded with it). Tenant roles read and insert; nothing updates or deletes it. The columns with a default or that may be empty (the PIT method, the trades,
  // the e-invoice flag, the representative's name) are left out.
  'ludy_finance.household_profile': {
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix household ${tag()}`, kind: 'household', created_by: o.owner } }],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, effective_from: '2026-01-01', tax_group: 3, created_by: o.owner },
      };
    },
  },
  // #6782 (step 1 of 2): per-line human confirm/override on flagged non-deductible expenses in 02/CNKD-TNCN-QTT.
  // One row per (org, entity, tax_year, entry_id, line_no). Tenant roles read, insert and update editable columns
  // (decision, note, decided_by, decided_at); nothing deletes a row. Entity is filled by b_legal_entity trigger.
  'ludy_finance.household_qtt_expense_override': {
    update: { set: 'decision = decision' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), tax_year: 2026, entry_id: randomUUID(), line_no: 1, decision: 'confirm_exclude' } }),
  },
  // The accountant's marks on input invoices that need proof of non-cash payment (#917): append-only, the latest mark of
  // a document wins (paid by bank, optionally with its bank voucher, not deductible, or cleared). Tenant roles read and
  // insert; nothing updates or deletes a mark.
  'ludy_finance.input_vat_check': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), document_id: o.document, outcome: 'paid_by_bank', marked_by: o.owner } }),
  },
  // #7986 (Wave 66a, step 0; Refs #7895): universal multi-file intake session batch header.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, and update status; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.intake_batch': {
    update: { set: 'status = status', blindSet: "status = 'open'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        status: 'open',
        created_by: o.owner,
      },
    }),
  },
  // #7986 (Wave 66a, step 0; Refs #7895): Tier 1.5 org-scoped learned vendor and pattern rule for document intake classification.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); mirrors ludy_finance.categorization_rule with plain normalized match_text (never regex); tenant roles read, insert, update target_kind, and delete; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.intake_classification_rule': {
    update: { set: 'target_kind = target_kind', blindSet: "target_kind = 'purchase_invoice'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        match_kind: 'filename_keyword',
        match_text: `rls matrix ${tag()}`,
        target_kind: 'purchase_invoice',
        confirmed_by: o.owner,
      },
    }),
  },
  // #7986 (Wave 66a, step 0; Refs #7895): per-file document intake row inside an intake batch.
  // Takes its batch's legal entity via b_legal_entity and seeds its parent intake_batch and ludy_kernel.file rows; tenant roles read, insert, and update classification/routing status; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.intake_item': {
    update: { set: 'status = status', blindSet: "status = 'classified'" },
    make: (o) => {
      const batchId = randomUUID();
      const sha256 = hex64();
      const file = {
        org_id: o.id,
        id: randomUUID(),
        sha256,
        storage_key: `org/${o.id}/${sha256}`,
        filename: 'invoice-sample.xml',
        content_type: 'application/xml',
        size_bytes: 1,
        source: 'upload',
      };
      return {
        setup: [
          { table: 'ludy_finance.intake_batch', values: { org_id: o.id, id: batchId, status: 'open', created_by: o.owner } },
          { table: 'ludy_kernel.file', values: file },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          batch_id: batchId,
          file_id: file.id,
          filename: 'invoice-sample.xml',
          content_type: 'application/xml',
          status: 'classified',
          target_kind: 'purchase_invoice',
          confidence_tier: 'high',
          classifier_tier: 'tier1_deterministic',
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_finance.journal_entry': {
    make: (o) => {
      const id = randomUUID();
      return { row: journalEntry(o.id, id).values, complete: [balancingLine(o.id, id, 1, 'debit'), balancingLine(o.id, id, 2, 'credit')] };
    },
  },
  'ludy_finance.journal_line': {
    // A line can only join an entry created in the same transaction. The BEFORE INSERT trigger that checks this
    // reads the entry through RLS, so for another org's entry it refuses (42501) before the policy check runs: no
    // actor can see an org B entry, so this probe can never reach the WITH CHECK of journal_line. The behavioral
    // probe therefore rests on journal_entry's RLS, and the structural check (exactly tenant_isolation) covers the
    // WITH CHECK of journal_line itself.
    insertDenied: /row-level security policy|is already posted/,
    make: (o) => {
      const entry = randomUUID();
      return { setup: [journalEntry(o.id, entry)], row: balancingLine(o.id, entry, 1, 'debit').values, complete: [balancingLine(o.id, entry, 2, 'credit')] };
    },
  },
  // General journal vouchers, NVK (#888): append-only, numbered by the database per org. By commit the voucher has its
  // journal entry (source finance.journal_voucher, on the voucher's date), which the probe adds.
  'ludy_finance.journal_voucher': {
    make: (o) => {
      const id = randomUUID();
      const entry = randomUUID();
      return {
        row: { org_id: o.id, id, voucher_date: '2026-10-01', description: 'RLS matrix' },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.journal_voucher', source_id: id } },
          balancingLine(o.id, entry, 1, 'debit'),
          balancingLine(o.id, entry, 2, 'credit'),
        ],
      };
    },
  },
  // The accounting regime of a legal entity's books (#1403): TT133 or TT99 and its chart version, from the first day of
  // a fiscal year, one row per (org, entity, effective_from). The entity is filled in by b_legal_entity (the org's
  // default entity), so each row gets its own year.
  'ludy_finance.legal_entity_books': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), regime: 'tt133', chart_version: '2026.1', effective_from: `${legalEntityBooksYear++}-01-01`, created_by: o.owner } }),
  },
  // #4036 (slice 1c of #3850): the last check of a column mapping on an unrecognised marketplace order report, one row per org and file: what was asked (the platform and at most 13 assignments of a
  // column to a standard field), waiting, done or failed, the masked sheet (shapes, never a value), the check's refusal code and a preview of at most 20 parsed lines (personal data in the registry, erased
  // with the file and the org). Org-level, no legal entity. Importers (owner, admin, member) ask, read and delete their own org's rows, and the system context (the worker) records; a tenant role updates only
  // the request and result columns (a column grant, through a state guard). Each row takes a file of its own. The update probes assign the failure to itself.
  'ludy_finance.marketplace_column_check': {
    update: { set: 'failure = failure' },
    make: (o) => {
      const sha256 = hex64();
      const file = { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'column-check.xlsx', content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size_bytes: 1, source: 'upload' };
      return {
        setup: [{ table: 'ludy_kernel.file', values: file }],
        row: { org_id: o.id, id: randomUUID(), file_id: file.id, state: 'requested', requested_by: o.owner },
      };
    },
  },
  // #4037 (slice 2 of #3850): the confirmed mapping of an org's marketplace report columns (the header texts of the mapped columns and the standard field of each, never a cell value or a buyer
  // column), one platform per row, append-only, the latest of an org and platform wins. Tenant roles read and insert (owners and admins, or the system context); nothing updates or deletes a row.
  // The org-level table: no legal entity.
  'ludy_finance.marketplace_column_profile': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        platform: 'shopee',
        header_row: 2,
        columns: JSON.stringify([
          { index: 0, header: 'Order ID', field: 'orderNo' },
          { index: 3, header: 'Quantity', field: 'quantity' },
        ]),
        header_digest: randomUUID().replaceAll('-', '').repeat(2),
        confirmed_by: o.owner,
      },
    }),
  },
  // #2519: an org's connection to a marketplace (ADR-0045 point 7, plan section 8.7): the channel connection that holds the sealed credential, the platform and the entity it
  // imports for (the org's default, by its trigger). Tenant roles update only the last test and the poll's progress (a column grant), so the update probes assign the state to itself.
  'ludy_finance.marketplace_connection': {
    update: { set: 'last_test_state = last_test_state' },
    make: (o) => {
      // An account is one per entity, provider and platform, so each row names a provider of its own.
      const provider = `marketplace_s${marketplaceSeq++}`;
      const connection = { ...channelConnectionRow(o), provider };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, provider, platform: 'shopee' },
      };
    },
  },
  // #4239 (step 1 of 3 of #2840 point 3, #4238): the link between a marketplace connection and a staged file its poll ingested, written by the system context in the same transaction as the ingest, one row per file
  // (unique per org and file), so the orders waiting for a connection are counted from the link and not from a file name. Org-level, no legal entity. Tenant roles read and insert (the poll's command); nothing updates
  // or deletes a row, and a purge or the file's deletion removes it. Its table landed in #4250 (step 2), which removed it from PENDING_TABLES. Each row takes a connection and a file of its own.
  'ludy_finance.marketplace_connection_file': {
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      const sha256 = hex64();
      const file = { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'don-hang-link.csv', content_type: 'text/csv', size_bytes: 1, source: 'upload' };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
          { table: 'ludy_kernel.file', values: file },
        ],
        row: { org_id: o.id, id: randomUUID(), marketplace_connection_id: connection.id, file_id: file.id },
      };
    },
  },
  // #4316: a marketplace connection's push hook key, one per connection: the SHA-256 (hex) of 128 random bits that the route's URL carries, the dates, and the count of refused pushes. Definer-only, in MACHINERY. Its
  // table landed in #4316 (step 2), which removed it from PENDING_TABLES.
  'ludy_finance.marketplace_hook': {
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
        ],
        row: { org_id: o.id, id: randomUUID(), marketplace_connection_id: connection.id, key_sha256: hex64() },
      };
    },
  },
  // #4316: a raw push waiting for the worker to verify: the header as sent, the dedupe key and the body as bytes (a bytea written from its hex text). Definer-only, in MACHINERY; deleted when claimed and by the sweep
  // after 10 minutes. It references a hook of the same org.
  'ludy_finance.marketplace_hook_notice': {
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      const hook = { org_id: o.id, id: randomUUID(), marketplace_connection_id: connection.id, key_sha256: hex64() };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
          { table: 'ludy_finance.marketplace_hook', values: hook },
        ],
        row: { org_id: o.id, id: randomUUID(), hook_id: hook.id, dedupe_key: hex64(), authorization_header: hex64(), body: `\\x${Buffer.from('{"shop_id":"rls-matrix"}').toString('hex')}` },
      };
    },
  },
  // #2516: the organization party that stands for a marketplace as the counterparty of the entity's 131 (ADR-0045 point 6, plan section 8.4): one per entity and platform, the party is an
  // ordinary organization of the org. It takes the org's default entity by its trigger. Tenant roles read and insert; nothing updates or deletes it. Each seeded link names a platform
  // of its own and a party of its own, since a platform is unique per entity and a party is linked once.
  'ludy_finance.marketplace_party': {
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix platform ${tag()}` } }],
        row: { org_id: o.id, id: randomUUID(), platform: `p${marketplacePartySeq++}`, party_id: party },
      };
    },
  },
  // #7360 (Marketplace stock write-back, Build 14e-1, step 0; Refs #2525): per-connection SKU listing mapping linking a Ludy stock_item
  // (and optional warehouse) to a platform item/SKU pair with a non-negative safety buffer. Takes the org's default legal entity via trigger;
  // owners, admins and members insert and update (column grant, no delete), viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.marketplace_stock_listing': {
    update: { set: 'safety_buffer = safety_buffer' },
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      const item = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          connection_id: connection.id,
          item_id: item,
          platform_item_id: `ITEM-${tag()}`,
          platform_sku_id: `SKU-${tag()}`,
        },
      };
    },
  },
  // #7360 (Marketplace stock write-back, Build 14e-1, step 0; Refs #2525): digest-bound stock write-back batch queued for a marketplace connection.
  // Takes the org's default legal entity via trigger; owners/admins and worker system context insert and update status/counters (column grant, no delete),
  // viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.marketplace_stock_push_batch': {
    update: { set: 'status = status' },
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          connection_id: connection.id,
          batch_digest: hex64(),
          status: 'queued',
          total_items: 1,
          requested_by: o.owner,
        },
      };
    },
  },
  // #7360 (Marketplace stock write-back, Build 14e-1, step 0; Refs #2525): per-listing item row inside a marketplace stock push batch.
  // Takes the org's default legal entity via trigger; owners/admins and worker system context insert and update delivery state (column grant, no delete),
  // viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.marketplace_stock_push_item': {
    update: { set: 'status = status' },
    make: (o) => {
      const provider = `marketplace_s${marketplaceSeq++}`;
      const channel = { ...channelConnectionRow(o), provider };
      const connection = { org_id: o.id, id: randomUUID(), channel_connection_id: channel.id, provider, platform: 'shopee' };
      const item = randomUUID();
      const listing = {
        org_id: o.id,
        id: randomUUID(),
        connection_id: connection.id,
        item_id: item,
        platform_item_id: `ITEM-${tag()}`,
        platform_sku_id: `SKU-${tag()}`,
      };
      const batch = {
        org_id: o.id,
        id: randomUUID(),
        connection_id: connection.id,
        batch_digest: hex64(),
        status: 'queued',
        total_items: 1,
        requested_by: o.owner,
      };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.marketplace_connection', values: connection },
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
          { table: 'ludy_finance.marketplace_stock_listing', values: listing },
          { table: 'ludy_finance.marketplace_stock_push_batch', values: batch },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          batch_id: batch.id,
          listing_id: listing.id,
          item_id: item,
          expected_on_hand: '10',
          safety_buffer: 2,
          pushed_quantity: 8,
          status: 'queued',
        },
      };
    },
  },
  // #4303 S3a: the VAT method and rate of an entity's marketplace sales (parent #2520), one row per (org, entity, effective_from): `deduction` with a rate in percent (the output VAT on 33311 of the sales posting), or `none` with
  // no rate (a household on the percentage method, a direct-method company). A change is a new dated row. Tenant roles read and insert; nothing updates or deletes it. Its factory lands before the table (step 1 of 2),
  // its migration (step 2) removed it from PENDING_TABLES. Each seeded row names an entity of its own.
  'ludy_finance.marketplace_vat_rate': {
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix VAT rate ${tag()}`, kind: 'branch', created_by: o.owner } }],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, effective_from: '2026-01-01', method: 'deduction', vat_percent: '8', created_by: o.owner },
      };
    },
  },
  // #8905 (TT58-1, step 0; Refs #8461): dated append-only Circular 58/2026 micro-enterprise profile over TT133 books, one row per (org, entity, effective_from).
  // Tenant roles read and insert; nothing updates or deletes it. Each seeded row names a non-household entity of its own. Lands in PENDING_TABLES before its migration.
  'ludy_finance.micro_enterprise_profile': {
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix micro enterprise ${tag()}`, kind: 'branch', created_by: o.owner } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          legal_entity_id: entity,
          effective_from: '2026-07-01',
          enabled: 'true',
          vat_method: 'deduction',
          cit_method: 'income',
          created_by: o.owner,
        },
      };
    },
  },
  // #3875 (S2 of #3854): an entity's connection to MISA AMIS Kế toán: the channel connection that holds the sealed access code and the entity it is for (one connection per entity, so each row
  // takes an entity of its own). Tenant roles update only the result of the last connection test (a column grant), so the update probes assign the state to itself.
  'ludy_finance.misa_amis_connection': {
    update: { set: 'last_test_state = last_test_state' },
    make: (o) => {
      const entity = randomUUID();
      const connection = { ...channelConnectionRow(o), provider: 'accounting_misa_amis' };
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix AMIS entity ${tag()}`, kind: 'branch', created_by: o.owner } },
          { table: 'ludy_kernel.channel_connection', values: connection },
        ],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, channel_connection_id: connection.id },
      };
    },
  },
  // #4112: what that check found per party (its tax code) or item (its code): matched with the entry's code and id, unknown or ambiguous; replaced whole by each check, never updated (no UPDATE grant). Each row takes
  // a connection and an entity of its own.
  'ludy_finance.misa_amis_match': {
    make: (o) => {
      const entity = randomUUID();
      const channel = { ...channelConnectionRow(o), provider: 'accounting_misa_amis' };
      const connection = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix AMIS match result entity ${tag()}`, kind: 'branch', created_by: o.owner } },
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.misa_amis_connection', values: { org_id: o.id, id: connection, legal_entity_id: entity, channel_connection_id: channel.id } },
        ],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, connection_id: connection, kind: 'party', match_key: '0101234564', state: 'unknown' },
      };
    },
  },
  // #4112 (S3a of #4103): the last check of a MISA AMIS connection's vouchers against the firm's catalogue (the batch asked about, waiting, done or failed, when), one row per connection. Owners and admins ask
  // (or the system context), the worker's system context records the result; a tenant role updates only the request and result columns, through the state guard, and nothing deletes it but the disconnect
  // that removes the connection. Each row takes a connection and an entity of its own. The update probes assign the failure to itself.
  'ludy_finance.misa_amis_match_check': {
    update: { set: 'failure = failure' },
    make: (o) => {
      const entity = randomUUID();
      const channel = { ...channelConnectionRow(o), provider: 'accounting_misa_amis' };
      const connection = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix AMIS match entity ${tag()}`, kind: 'branch', created_by: o.owner } },
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.misa_amis_connection', values: { org_id: o.id, id: connection, legal_entity_id: entity, channel_connection_id: channel.id } },
        ],
        row: { org_id: o.id, id: randomUUID(), legal_entity_id: entity, connection_id: connection, state: 'requested', requested_by: o.owner },
      };
    },
  },
  // #3902 (S3b of #3854): one voucher part pushed to MISA AMIS Kế toán as a request a person approved: the connection and its entity, the source, the AMIS voucher type, the part and the
  // `org_refid` AMIS is told (unique per org, so a replay or a double press never makes a second request). Tenant roles read, insert (owners and admins, or the system context) and update
  // only the state columns (a column grant, through a state guard); nothing deletes a row, so nobody erases the record and pushes the same voucher again unseen. Each row takes a
  // connection, an entity, a source and a reference of its own. The update probes assign the reason to itself.
  'ludy_finance.misa_amis_push': {
    update: { set: 'reason = reason' },
    make: (o) => {
      const entity = randomUUID();
      const channel = { ...channelConnectionRow(o), provider: 'accounting_misa_amis' };
      const connection = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix AMIS push entity ${tag()}`, kind: 'branch', created_by: o.owner } },
          { table: 'ludy_kernel.channel_connection', values: channel },
          { table: 'ludy_finance.misa_amis_connection', values: { org_id: o.id, id: connection, legal_entity_id: entity, channel_connection_id: channel.id } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          legal_entity_id: entity,
          connection_id: connection,
          source_type: 'cash_voucher',
          source_id: randomUUID(),
          voucher_type: 1,
          part: 1,
          org_refid: randomUUID(),
          org_refno: `RLS${tag().toUpperCase()}`.slice(0, 20),
          payload_digest: 'a'.repeat(64),
          state: 'queued',
          requested_by: o.owner,
        },
      };
    },
  },
  // #1398: an org's MISA SME item and warehouse codes (Mã hàng, Mã kho) for purchase lines on a stock account (152, 153,
  // 156 or a sub-account of one), one row per (org, account). Owners and admins set and clear them.
  'ludy_finance.misa_goods_code': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), account_code: `156.${tag().toUpperCase()}`, item_code: 'RLS', warehouse_code: 'KHO' } }),
  },
  // #13401 (Wave 32-3, Step 0): 1-row-per-slot MISA 5-catalog master store (partners, items, units, accounts, general_ledger) per legal entity.
  // UNIQUE (org_id, legal_entity_id, catalog_slot), so each row seeds a dedicated legal entity. Lands in PENDING_TABLES before its migration.
  'ludy_finance.misa_master_catalog': {
    update: { set: 'sync_mode = sync_mode' },
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix MISA catalog entity ${tag()}`, kind: 'branch', created_by: o.owner } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          legal_entity_id: entity,
          catalog_slot: 'partners',
          catalog_entries: '[]',
          entry_count: 0,
          sync_mode: 'merge',
          updated_by: o.owner,
        },
      };
    },
  },
  // #6898: an open invoice behind an opening balance line of a customer: a row on line 1 of the org's opening entry (a 131 debit line of the org's party), built once per org (see openingEntries). Tenant roles read,
  // insert and delete, and update four columns (a column grant); only owners and admins (and the system context) write, by RESTRICTIVE policies on the actor, so a member context finds no row to update or delete.
  // (org, entry, line, number) is unique, so each row takes a number of its own. The entity is the entry's, filled by the check trigger.
  'ludy_finance.opening_invoice': {
    update: { set: 'invoice_number = invoice_number' },
    make: (o) => {
      const built = openingEntries.get(o.id);
      const entry = built ?? randomUUID();
      openingEntries.set(o.id, entry);
      const setup: Row[] = built
        ? []
        : [
            { table: 'ludy_finance.journal_entry', values: { org_id: o.id, id: entry, entry_date: '2000-01-01', description: 'rls matrix opening', source_type: 'finance.opening_balance', source_id: randomUUID() } },
            { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 1, account_code: '131', debit: '1000000', credit: '0', party_id: o.party } },
            { table: 'ludy_finance.journal_line', values: { org_id: o.id, entry_id: entry, line_no: 2, account_code: '331', debit: '0', credit: '1000000' } },
          ];
      return { setup, row: { org_id: o.id, id: randomUUID(), entry_id: entry, line_no: 1, invoice_number: `RLS-${tag()}`, issue_date: '1999-12-01', amount: '100' } };
    },
  },
  // An org's sub-accounts under the TT133 chart (#319): one row per (org, code), never deleted. The code extends its
  // parent's (here 6422.<tag>); a trigger fills root_code. Tenant roles update only name, active and updated_by (a
  // column grant), so the update probes assign name to itself.
  'ludy_finance.org_account': {
    make: (o) => ({ row: { org_id: o.id, code: `6422.${tag().toUpperCase()}`, name: 'RLS matrix sub-account', parent_code: '6422' } }),
  },
  // #8732 (Upgrade 3 Slice 1/3, step 0): append-only owner tax brief confirmation rows with ledger and brief SHA-256 fingerprints.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); append-only (SELECT and INSERT only). Lands in PENDING_TABLES before its migration.
  'ludy_finance.owner_tax_confirmation': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period: '2026-11',
        ledger_fingerprint: '0'.repeat(64),
        brief_sha256: '1'.repeat(64),
        brief_snapshot: '{}',
        confirmed_by: o.owner,
        risk_level: 'R2',
      },
    }),
  },
  // #11699 (Accounting Partner Connect Slice 1, ADR-0070): immutable append-only partner API access audit log with tenant RLS via apply_tenant_rls (SELECT and INSERT only). Lands in PENDING_TABLES before its migration.
  'ludy_finance.partner_access_audit': {
    make: (o) => {
      const grantId = randomUUID();
      const clientId = `partner-client-${grantId}`;
      return {
        setup: [
          {
            table: 'ludy_kernel.partner_grant',
            values: {
              org_id: o.id,
              id: grantId,
              oauth_grant_id: `partner-oauth-${grantId}`,
              client_id: clientId,
              client_name: 'Example Accounting Partner',
              consented_by: o.owner,
              scopes: '{finance:partner:read}',
              expires_at: '2027-06-30T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          grant_id: grantId,
          client_id: clientId,
          scope_used: 'finance:partner:read',
          http_method: 'GET',
          endpoint: '/partner/v1/org',
          http_status: 200,
          request_ref: `req-${tag()}`,
        },
      };
    },
  },
  // #12907 (Wave 25-1 #12908, Step 0): per-connection webhook hook key (SHA-256 of 128 random bits) for live payment collection (mirrors bank_feed_hook). Definer-only, in MACHINERY; lands in PENDING_TABLES before its migration.
  'ludy_finance.payment_collection_hook': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_tingee' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, key_sha256: hex64() },
      };
    },
  },
  // #9532 (Tingee payment collection & VA foundation, step 0 of 2): inbound-only payment collection intent (dynamic QR / payment link / VA) with tenant RLS via apply_tenant_rls. Lands in PENDING_TABLES before its migration.
  'ludy_finance.payment_collection_intent': {
    update: { set: 'status = status', blindSet: "status = 'pending'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'sandbox',
        reference_kind: 'invoice',
        reference_id: `INV-${tag()}`,
        amount: '100000.0000',
        currency: 'VND',
        status: 'pending',
        description: `RLS payment intent ${tag()}`,
        created_by: o.owner,
      },
    }),
  },
  // #9532 (Tingee payment collection & VA foundation, step 0 of 2): idempotent inbound webhook event log (UNIQUE (org_id, provider, external_tx_id)) with tenant RLS via apply_tenant_rls. Lands in PENDING_TABLES before its migration.
  'ludy_finance.payment_collection_webhook_event': {
    update: { set: 'processing_status = processing_status', blindSet: "processing_status = 'received'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'sandbox',
        external_tx_id: `tx-${tag()}`,
        amount: '100000.0000',
        currency: 'VND',
        paid_at: '2026-12-17T00:00:00.000Z',
        signature_sha512: 'a'.repeat(128),
        processing_status: 'received',
      },
    }),
  },
  // #12907 (Wave 25-1 #12908, Step 0): transient signed webhook notice parked for worker HMAC-SHA512 verification (mirrors bank_feed_webhook_notice). Definer-only, in MACHINERY; deleted on claim and by 10-minute sweep. Lands in PENDING_TABLES before its migration.
  'ludy_finance.payment_collection_webhook_notice': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'bank_tingee' };
      const hook = { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, key_sha256: hex64() };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_finance.payment_collection_hook', values: hook },
        ],
        row: { org_id: o.id, id: randomUUID(), hook_id: hook.id, request_id: randomUUID(), notice_timestamp: '20261225120000000', signature: hex64(), body: '{"clientId":"rls-matrix"}' },
      };
    },
  },
  // #7981 (Wave 63b, step 0; Refs #7890): cross-channel (Email + Zalo OA) 3-stage payment reminder delivery log.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) and seeds its customer party; status transitions from queued to sent/failed. Lands in PENDING_TABLES before its migration.
  'ludy_finance.payment_reminder_log': {
    update: { set: 'status = status', blindSet: "status = 'sent'" },
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix customer ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          channel: 'email',
          stage: 'pre_due_3d',
          invoice_count: 1,
          total: '1000000',
          currency: 'VND',
          status: 'sent',
          sent_by: o.owner,
        },
      };
    },
  },
  // What one journal entry adds to one account in its month (#1284): append-only, one row per (org, entry, account),
  // inserted only by the posting definer (tenant roles read). The row names the fixture's entry, with its own account
  // code so every row is unique.
  'ludy_finance.period_balance_delta': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), entry_id: o.entry, account_code: `6422.${tag().toUpperCase()}`, period_month: '2026-10-01', debit: '100', credit: '0', line_count: 1 },
    }),
  },
  // #8732 (Upgrade 3 Slice 1/3, step 0): mutable period carry-forward items tracked across consecutive accounting months.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, and update. Lands in PENDING_TABLES before its migration.
  'ludy_finance.period_carry_forward': {
    update: { set: "status = 'open'", blindSet: "status = 'open'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        from_month: '2026-10',
        to_month: '2026-11',
        item_kind: 'missing_invoice',
        source_ref: `cf-${tag()}`,
        summary_code: 'unmatched_portal',
        metadata: '{}',
        status: 'open',
      },
    }),
  },
  // The period lock of an org (#329): one row per org, the months locked so far. Tenant roles only read it; the lock
  // and unlock definers write it. The rows exist for both orgs: the posting guard creates an org's row (nothing locked)
  // at its first journal entry, and the fixtures above post one per org. Locked in 2020, so a probe row would not
  // cover any factory's journal entry.
  'ludy_finance.period_lock': {
    seed: false,
    noInsertControl: 'one row per org, which the posting guard already created',
    make: (o) => ({ row: { org_id: o.id, locked_from: '2020-01-01', locked_through: '2020-01-31', updated_by: o.owner } }),
  },
  // #12907 (Wave 25-6 #12905, Step 0): external accountant period review query pinned to (org_id, legal_entity_id, period_ym) with optional voucher_id/bank_line_id.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) with le_scope enforcement; lands in PENDING_TABLES before its migration.
  'ludy_finance.period_review_query': {
    update: { set: 'status = status', blindSet: "status = 'open'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period_ym: '2026-12',
        status: 'open',
        subject: `RLS matrix review query ${tag()}`,
        created_by: o.owner,
      },
    }),
  },
  // #12907 (Wave 25-6 #12905, Step 0): per-entity external accountant period review sign-off status (in_review | needs_changes | ready_for_filing).
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) with le_scope enforcement; lands in PENDING_TABLES before its migration.
  'ludy_finance.period_review_signoff': {
    update: { set: 'status = status', blindSet: "status = 'in_review'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period_ym: periodReviewSignoffMonth(),
        status: 'in_review',
        reviewer_user_id: o.owner,
      },
    }),
  },
  // The tax portal's purchase lists (#465): one imported file per period, pending until the worker records its outcome;
  // the same file once per period while not removed, so every row gets its own period. Tenant roles update only the
  // outcome and removal columns (a column grant), so the update probes assign error to itself on a pending list.
  'ludy_finance.portal_invoice_list': {
    update: { set: 'error = error' },
    make: (o) => ({ row: portalListRow(o) }),
  },
  // Its rows (append-only): a row joins only a pending list, created in the same transaction. Only the system context
  // adds rows (the worker recording a list; a trigger refuses member contexts from #506), so the own-org control, which
  // also runs in member contexts, is skipped. finance-portal-list.db.test.ts covers both sides.
  'ludy_finance.portal_invoice_row': {
    noInsertControl: 'only the system context adds rows (the worker recording a list); a member context is refused',
    make: (o) => {
      const list = portalListRow(o);
      return {
        setup: [{ table: 'ludy_finance.portal_invoice_list', values: list }],
        row: { org_id: o.id, list_id: list.id, row_no: 1, seller_tax_code: '0100109107', series: 'C26TAA', number: tag(), issue_date: '2026-09-01', status: 'original' },
      };
    },
  },
  // A document is recorded together with its journal entry (#560: from 20261020190000 a document commits only with its
  // own entry), so seeding completes it with that entry (written as the database owner); the probes roll back first.
  'ludy_finance.purchase_document': {
    make: (o) => {
      const id = randomUUID();
      const entry = randomUUID();
      return {
        row: { org_id: o.id, id, party_id: o.party, invoice_number: tag(), invoice_date: '2026-10-01', subtotal: '100', vat_amount: '10', total: '110' },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.purchase_document', source_id: id } },
          balancingLine(o.id, entry, 1, 'debit'),
          balancingLine(o.id, entry, 2, 'credit'),
        ],
      };
    },
  },
  // Voids of purchase documents (#165): a void names the reversal of its document's journal entry, which only the
  // posting definer writes, so the own-org insert control cannot build its setup as a login role. Seeding (as the
  // database owner) inserts a document, its entry, the entry's reversal, the void, then the mirrored lines.
  'ludy_finance.purchase_document_void': {
    noInsertControl: 'its setup needs a journal entry and its reversal, which only the posting definer writes',
    make: (o) => {
      const document = randomUUID();
      const entry = randomUUID();
      const reversal = randomUUID();
      const line = (entryId: string, n: number, account: string, debit: string, credit: string): Row => ({
        table: 'ludy_finance.journal_line',
        values: { org_id: o.id, entry_id: entryId, line_no: n, account_code: account, debit, credit },
      });
      return {
        setup: [
          {
            table: 'ludy_finance.purchase_document',
            values: { org_id: o.id, id: document, party_id: o.party, invoice_number: tag(), invoice_date: '2026-10-01', subtotal: '100', vat_amount: '10', total: '110' },
          },
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.purchase_document', source_id: document } },
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, reversal).values, reverses_entry_id: entry } },
        ],
        row: { org_id: o.id, document_id: document, reversal_entry_id: reversal, reason: 'RLS matrix' },
        complete: [line(entry, 1, '6422', '100', '0'), line(entry, 2, '331', '0', '100'), line(reversal, 1, '6422', '0', '100'), line(reversal, 2, '331', '100', '0')],
      };
    },
  },
  'ludy_finance.purchase_line': {
    make: (o) => ({ row: { org_id: o.id, document_id: o.document, line_no: lineNo++, description: 'RLS matrix', amount: '100', debit_account: '6422' } }),
  },
  // The invoice's own VAT table by rate (#685). It joins its document only before the document's entry is posted
  // (purchase_tax_rate_before_insert), so each row gets a fresh document, completed with its entry after the row.
  'ludy_finance.purchase_tax_rate': {
    make: (o) => {
      const document = randomUUID();
      const entry = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_finance.purchase_document',
            values: { org_id: o.id, id: document, party_id: o.party, invoice_number: tag(), invoice_date: '2026-10-01', subtotal: '100', vat_amount: '10', total: '110' },
          },
        ],
        row: { org_id: o.id, document_id: document, row_no: 1, vat_rate: '10%', taxable_amount: '100', vat_amount: '10' },
        complete: [
          { table: 'ludy_finance.journal_entry', values: { ...journalEntry(o.id, entry).values, source_type: 'finance.purchase_document', source_id: document } },
          balancingLine(o.id, entry, 1, 'debit'),
          balancingLine(o.id, entry, 2, 'credit'),
        ],
      };
    },
  },
  // #7918 (Wave 65a, step 0; Refs #7892): idempotency log tying a recurring fixed-expense template and month to its generated voucher proposal.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) and seeds its parent template and proposal. Lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_expense_generation': {
    make: (o) => {
      const template = randomUUID();
      const proposal = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_finance.recurring_expense_template',
            values: {
              org_id: o.id,
              id: template,
              label: `RLS matrix recurring ${tag()}`,
              category: 'rent',
              voucher_type: 'cash_payment',
              amount: '5000000',
              expense_account: '6422',
              cash_account: '1111',
              day_of_month: 5,
              created_by: o.owner,
            },
          },
          {
            table: 'ludy_kernel.proposal',
            values: {
              org_id: o.id,
              id: proposal,
              kind: 'rls.matrix',
              command: 'rls.matrix',
              status: 'rejected',
              title: 'RLS matrix',
              payload: '{}',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template,
          period_ym: '2026-12',
          proposal_id: proposal,
          created_by: o.owner,
        },
      };
    },
  },
  // #7918 (Wave 65a, step 0; Refs #7892): monthly recurring fixed-expense voucher template per legal entity.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); tenant roles read, insert, update editable columns (label), and delete; agent writes are refused by agent_write_guard. Lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_expense_template': {
    update: { set: 'label = label' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        label: `RLS matrix template ${tag()}`,
        category: 'rent',
        voucher_type: 'cash_payment',
        amount: '5000000',
        expense_account: '6422',
        cash_account: '1111',
        day_of_month: 5,
        created_by: o.owner,
      },
    }),
  },
  // #12907 (Wave 25-5 #12904, Step 0): idempotency log tying a recurring customer invoice template and period_ym to its generated draft sales invoice/proposal.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity), seeds its parent template and party, and is append-only (SELECT and INSERT only). Lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_invoice_generation': {
    make: (o) => {
      const party = randomUUID();
      const template = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix customer ${tag()}` } },
          {
            table: 'ludy_finance.recurring_invoice_template',
            values: {
              org_id: o.id,
              id: template,
              party_id: party,
              label: `RLS matrix recurring invoice ${tag()}`,
              frequency: 'monthly',
              day_of_month: 5,
              currency: 'VND',
              lines_json: JSON.stringify([{ description: 'Monthly retainer', quantity: '1', unit_price: '1000000', vat_rate: '10%' }]),
              auto_payment_link: 'false',
              active: 'true',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template,
          period_ym: '2026-12',
          created_by: o.owner,
        },
      };
    },
  },
  // #12907 (Wave 25-5 #12904, Step 0): recurring customer invoice template per legal entity (monthly | quarterly, decimal-string safe currency/lines_json, optional auto_payment_link).
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity) and seeds its customer party; lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_invoice_template': {
    update: { set: 'label = label' },
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, kind: 'organization', name: `RLS matrix customer ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: party,
          label: `RLS matrix recurring invoice ${tag()}`,
          frequency: 'monthly',
          day_of_month: 5,
          currency: 'VND',
          lines_json: JSON.stringify([{ description: 'Monthly retainer', quantity: '1', unit_price: '1000000', vat_rate: '10%' }]),
          auto_payment_link: 'false',
          active: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // #10100 (Wave 5C-A1, Step 0; Refs #10099): recurring sales invoice schedule per legal entity.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity). Lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_sales_invoice': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix recurring sales ${tag()}`,
        status: 'active',
        cadence: 'monthly',
        day_of_month: 5,
        start_date: '2026-10-01',
        next_run_on: '2026-10-05',
        currency: 'VND',
        buyer_kind: 'consumer',
        buyer_name: 'RLS Matrix Buyer',
        lines: JSON.stringify([{ description: 'Monthly retainer', quantity: '1', unit_price: '1000000', vat_rate: '10%' }]),
        created_by: o.owner,
      },
    }),
  },
  // #10100 (Wave 5C-A1, Step 0; Refs #10099): idempotent execution log of a recurring sales invoice schedule per billing period.
  // Takes its schedule's legal entity via b_legal_entity and seeds its parent recurring_sales_invoice. Lands in PENDING_TABLES before its migration.
  'ludy_finance.recurring_sales_invoice_run': {
    update: { set: 'status = status', blindSet: "status = 'generated'" },
    make: (o) => {
      const schedule = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_finance.recurring_sales_invoice',
            values: {
              org_id: o.id,
              id: schedule,
              name: `RLS matrix recurring sales ${tag()}`,
              status: 'active',
              cadence: 'monthly',
              day_of_month: 5,
              start_date: '2026-10-01',
              next_run_on: '2026-10-05',
              currency: 'VND',
              buyer_kind: 'consumer',
              buyer_name: 'RLS Matrix Buyer',
              lines: JSON.stringify([{ description: 'Monthly retainer', quantity: '1', unit_price: '1000000', vat_rate: '10%' }]),
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          schedule_id: schedule,
          billing_period: '2026-10',
          run_date: '2026-10-05',
          trigger_kind: 'manual',
          status: 'generated',
          created_by: o.owner,
        },
      };
    },
  },
  // #2512: a name a source uses for an item (a purchase line's description, a marketplace SKU); it takes its item's entity, and the item is seeded with it.
  'ludy_finance.stock_alias': {
    make: (o) => {
      const item = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } }],
        row: { org_id: o.id, id: randomUUID(), item_id: item, alias_key: `rls-matrix-${stockCode()}` },
      };
    },
  },
  // #7039 (Stock costing methods, Build 14a, step 0; Refs #2525): per-entity fiscal-year costing method (monthly_weighted_average, moving_average, fifo).
  // Takes the org's default legal entity via b_legal_entity; owners and admins insert and update (column grant, no delete), members and viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.stock_costing_policy': {
    update: { set: 'method = method' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), fiscal_year: stockCostingYear(), method: 'moving_average' } }),
  },
  // #2513: a count of the entity's stock (kiểm kê), a draft until it is confirmed or cancelled. Tenant roles read, insert and move it on (its status, who confirmed it and the voucher), so the
  // update probes assign the status to itself (prep for #2682 revoking the unused UPDATE (note) grant).
  'ludy_finance.stock_count': {
    update: { set: 'status = status' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), count_date: '2026-11-03' } }),
  },
  // #2513, #2682: what was counted of one item. It takes its count's entity, and the count and the item are seeded with it. Tenant roles only read and insert lines (UPDATE was revoked in #2682 N3).
  'ludy_finance.stock_count_line': {
    make: (o) => {
      const item = randomUUID();
      const count = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
          { table: 'ludy_finance.stock_count', values: { org_id: o.id, id: count, count_date: '2026-11-03' } },
        ],
        row: { org_id: o.id, id: randomUUID(), count_id: count, item_id: item, counted_quantity: '3' },
      };
    },
  },
  // #2512: an item of stock (ADR-0045 point 1), per legal entity (the org's default, by its trigger); its code is unique per entity. Tenant roles edit its name,
  // so the update probes assign the name to itself.
  'ludy_finance.stock_item': {
    update: { set: 'name = name' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } }),
  },
  // #7042 (Optional lot and expiry tracking, Build 14d, step 0; Refs #2525): per-entity stock lot and expiry metadata.
  // Takes the org's default legal entity via b_legal_entity and SQL default (active = true); owners, admins and members insert and update (column grant, no delete), viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.stock_lot': {
    update: { set: 'note = note' },
    make: (o) => {
      const item = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
        ],
        row: { org_id: o.id, id: randomUUID(), item_id: item, lot_code: stockLotCode() },
      };
    },
  },
  // #2512: a move of stock, append-only (signed quantity, date, its source): tenant roles read and insert, and nothing updates or deletes a move. It takes its item's
  // entity, and the item is seeded with it.
  'ludy_finance.stock_move': {
    make: (o) => {
      const item = randomUUID();
      return {
        setup: [{ table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } }],
        row: { org_id: o.id, id: randomUUID(), item_id: item, move_date: '2026-11-03', quantity: '5', source_type: 'manual' },
      };
    },
  },
  // #2513: a closed month of stock (ADR-0045 point 2): the entity's month whose cost was set from the moves and posted; one per entity and month, with no figure of its own the
  // moves could not give again. It takes the org's default entity by its trigger. Append-only: tenant roles read and insert, and nothing updates or deletes it.
  'ludy_finance.stock_period': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), period_month: stockMonth() } }),
  },
  // #2513: what a closed month held of one item (opening, in, out and closing quantity and value, and the unit cost the month's average gave). It takes its period's entity, and the
  // period and the item are seeded with it. Append-only like the period.
  'ludy_finance.stock_period_item': {
    make: (o) => {
      const item = randomUUID();
      const period = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
          { table: 'ludy_finance.stock_period', values: { org_id: o.id, id: period, period_month: stockMonth() } },
        ],
        row: { org_id: o.id, id: randomUUID(), period_id: period, item_id: item },
      };
    },
  },
  // #7039 (Stock costing methods, Build 14a, step 0; Refs #2525): remaining open FIFO cost layers at the end of a closed month.
  // Takes its period's legal entity via b_legal_entity; append-only (SELECT and INSERT only) like stock_period_item. Lands in PENDING_TABLES before its migration.
  'ludy_finance.stock_period_layer': {
    make: (o) => {
      const item = randomUUID();
      const period = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
          { table: 'ludy_finance.stock_period', values: { org_id: o.id, id: period, period_month: stockMonth() } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          period_id: period,
          item_id: item,
          layer_seq: 1,
          source_date: '2026-11-03',
          remaining_quantity: '5',
          unit_cost: '10000',
          remaining_value: '50000',
        },
      };
    },
  },
  // #7041 (Inter-warehouse transfers, Build 14c, step 0; Refs #2525): draft/confirmed/cancelled transfer between two warehouses of the same legal entity.
  // Takes the org's default legal entity via b_legal_entity; owners, admins and members insert and advance status (column grant, no delete), viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.stock_transfer': {
    update: { set: 'status = status' },
    make: (o) => {
      const fromWh = randomUUID();
      const toWh = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_warehouse', values: { org_id: o.id, id: fromWh, code: stockWarehouseCode(), name: 'Kho nguon' } },
          { table: 'ludy_finance.stock_warehouse', values: { org_id: o.id, id: toWh, code: stockWarehouseCode(), name: 'Kho dich' } },
        ],
        row: { org_id: o.id, id: randomUUID(), transfer_no: stockTransferNo(), transfer_date: '2026-11-03', from_warehouse_id: fromWh, to_warehouse_id: toWh },
      };
    },
  },
  // #7041 (Inter-warehouse transfers, Build 14c, step 0; Refs #2525): lines of a stock transfer, append-only (SELECT and INSERT only) like stock_count_line.
  'ludy_finance.stock_transfer_line': {
    make: (o) => {
      const fromWh = randomUUID();
      const toWh = randomUUID();
      const item = randomUUID();
      const transfer = randomUUID();
      return {
        setup: [
          { table: 'ludy_finance.stock_warehouse', values: { org_id: o.id, id: fromWh, code: stockWarehouseCode(), name: 'Kho nguon' } },
          { table: 'ludy_finance.stock_warehouse', values: { org_id: o.id, id: toWh, code: stockWarehouseCode(), name: 'Kho dich' } },
          { table: 'ludy_finance.stock_item', values: { org_id: o.id, id: item, code: stockCode(), name: 'RLS matrix', unit: 'cái', stock_account: '156' } },
          { table: 'ludy_finance.stock_transfer', values: { org_id: o.id, id: transfer, transfer_no: stockTransferNo(), transfer_date: '2026-11-03', from_warehouse_id: fromWh, to_warehouse_id: toWh } },
        ],
        row: { org_id: o.id, id: randomUUID(), transfer_id: transfer, line_no: 1, item_id: item, quantity: '5' },
      };
    },
  },
  // #7040 (Multiple warehouses, Build 14b, step 0; Refs #2525): per-entity stock warehouse.
  // Takes the org's default legal entity via b_legal_entity and SQL defaults (is_default = false, active = true); owners and admins insert and update (column grant, no delete), members and viewers read only. Lands in PENDING_TABLES before its migration.
  'ludy_finance.stock_warehouse': {
    update: { set: 'name = name' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: stockWarehouseCode(),
        name: 'Kho phu',
      },
    }),
  },
  // #3113 S1: a supplier's bank account (a party's): the number is sealed ciphertext plus a keyed hash and the last four digits. Owners and admins insert and retire it (a column grant on the
  // status), so the update probes assign the status to itself; there is no delete grant. S2 (#3699) adds a deferred constraint trigger: an account inserted or retired in a transaction has its
  // change row in that transaction, so the account is seeded with the change row of its own creation (`complete`).
  'ludy_finance.supplier_bank_account': {
    update: { set: 'status = status' },
    make: (o) => {
      const account = randomUUID();
      const hash = randomUUID().replaceAll('-', '').repeat(2);
      return {
        row: {
          org_id: o.id,
          id: account,
          party_id: o.party,
          bank_name: 'RLS matrix bank',
          account_holder_sealed: 'crove:s1:rls-matrix-holder',
          number_sealed: 'crove:s1:rls-matrix',
          number_hash: hash,
          hash_key_id: 'k1',
          last4: '1234',
          created_by: o.owner,
        },
        complete: [
          {
            table: 'ludy_finance.supplier_bank_account_change',
            values: { org_id: o.id, id: randomUUID(), party_id: o.party, account_id: account, kind: 'added', new_number_hash: hash, changed_by: o.owner, step_up_at: '2026-11-18T00:00:00Z' },
          },
        ],
      };
    },
  },
  // #3113 S1: the append-only history of a supplier's bank account changes (APPEND_ONLY). The row is the change that retires an account; its setup is the account and the change that added it
  // (an account never stands without its creation row in a transaction that ends, #3699).
  'ludy_finance.supplier_bank_account_change': {
    make: (o) => {
      const account = randomUUID();
      const hash = randomUUID().replaceAll('-', '').repeat(2);
      return {
        setup: [
          {
            table: 'ludy_finance.supplier_bank_account',
            values: { org_id: o.id, id: account, party_id: o.party, bank_name: 'RLS matrix bank', account_holder_sealed: 'crove:s1:rls-matrix-holder', number_sealed: 'crove:s1:rls-matrix', number_hash: hash, hash_key_id: 'k1', last4: '1234', created_by: o.owner },
          },
          {
            table: 'ludy_finance.supplier_bank_account_change',
            values: { org_id: o.id, id: randomUUID(), party_id: o.party, account_id: account, kind: 'added', new_number_hash: hash, changed_by: o.owner, step_up_at: '2026-11-18T00:00:00Z' },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), party_id: o.party, account_id: account, kind: 'retired', old_number_hash: hash, changed_by: o.owner, step_up_at: '2026-11-18T00:00:00Z' },
      };
    },
  },
  // #3113 S2: a payment to a supplier approved in Ludy (one received invoice, the account the approver saw). Only the execution of an approved finance.supplier_payment.record proposal inserts one
  // (b_supplier_payment_proposal; the matrix seeds as the database owner, which that check lets through). It pins an active account of the supplier (seeded with its creation change row) and the org's base
  // purchase document; tenant roles move it on through a column grant on the status, so the update probes assign the status to itself; there is no delete grant.
  'ludy_finance.supplier_payment': {
    update: { set: 'status = status' },
    insertDenied: /row-level security policy|SUPPLIER_PAYMENT_(PROPOSAL|ACCOUNT_CHANGED|DOCUMENT)/,
    noInsertControl: 'only the execution of an approved finance.supplier_payment.record proposal inserts a payment, in a context of its org; every other context of the org is refused by its guard (finance-supplier-payment.db.test.ts tests it)',
    make: (o) => {
      const account = randomUUID();
      const hash = randomUUID().replaceAll('-', '').repeat(2);
      return {
        setup: [
          {
            table: 'ludy_finance.supplier_bank_account',
            values: { org_id: o.id, id: account, party_id: o.party, bank_name: 'RLS matrix bank', account_holder_sealed: 'crove:s1:rls-matrix-holder', number_sealed: 'crove:s1:rls-matrix', number_hash: hash, hash_key_id: 'k1', last4: '1234', created_by: o.owner },
          },
          {
            table: 'ludy_finance.supplier_bank_account_change',
            values: { org_id: o.id, id: randomUUID(), party_id: o.party, account_id: account, kind: 'added', new_number_hash: hash, changed_by: o.owner, step_up_at: '2026-11-18T00:00:00Z' },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: o.party,
          purchase_document_id: o.document,
          amount: '110',
          currency: 'VND',
          bank_account_id: account,
          number_hash: hash,
          hash_key_id: 'k1',
          proposal_id: randomUUID(),
          approved_by: o.owner,
          approver_step_up_at: '2026-11-18T00:00:00Z',
        },
      };
    },
  },
  // #7918 (Wave 64b, step 0; Refs #7891): archived electronic tax filing receipt (PDF/XML) with SHA-256 integrity link to ludy_kernel.file.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); append-only (SELECT and INSERT only). Lands in PENDING_TABLES before its migration.
  'ludy_finance.tax_filing_receipt': {
    make: (o) => {
      const sha256 = hex64();
      const file = {
        org_id: o.id,
        id: randomUUID(),
        sha256,
        storage_key: `org/${o.id}/${sha256}`,
        filename: 'etax-receipt.pdf',
        content_type: 'application/pdf',
        size_bytes: 1,
        source: 'upload',
      };
      return {
        setup: [{ table: 'ludy_kernel.file', values: file }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          period: '2026-09',
          return_kind: 'vat_01_gtgt',
          file_id: file.id,
          file_sha256: sha256,
          file_name: 'etax-receipt.pdf',
          content_type: 'application/pdf',
          submitted_on: '2026-10-15',
          recorded_by: o.owner,
        },
      };
    },
  },
  // #8645 (Upgrade 2 Slice 2/3, step 0; Refs #8572): append-only versioned tax risk explanations with server-computed evidence fingerprint.
  // Takes the org's default legal entity via b_legal_entity (FK ludy_kernel.legal_entity); append-only (SELECT and INSERT only). Lands in PENDING_TABLES before its migration.
  'ludy_finance.tax_risk_explanation': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period: '2026-11',
        finding_key: `invoices_vat:missing_portal:${tag()}`,
        finding_code: 'missing_portal',
        version: 1,
        disposition: 'explained',
        evidence_fingerprint: '0'.repeat(64),
        evidence_snapshot: '{}',
        explanation: 'RLS matrix test explanation',
        recorded_by: o.owner,
      },
    }),
  },
  // #1400: the VAT return 01/GTGT marked filed for a period, with [22], [25] and [43] as filed. Append-only: the latest
  // row of a period is its state (a withdrawn mark adds a row without figures). Tenant roles read and insert.
  'ludy_finance.vat_return_filed': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        period: '2026-09',
        status: 'filed',
        source: 'entered',
        carried_in_amount: '0',
        deductible_amount: '1000',
        carried_out_amount: '0',
        marked_by: o.owner,
      },
    }),
  },
  'ludy_finance.vendor_account_rule': {
    make: (o) => {
      const party = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: party, name: 'RLS matrix vendor' } }],
        row: { org_id: o.id, party_id: party, debit_account: '6422' },
      };
    },
  },
  // #9532 (Tingee payment collection & VA foundation, step 0 of 2): per-partner or per-invoice Virtual Account (VA) assignment with tenant RLS via apply_tenant_rls. Lands in PENDING_TABLES before its migration.
  'ludy_finance.virtual_account_assignment': {
    update: { set: 'status = status', blindSet: "status = 'active'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        provider: 'sandbox',
        scope_kind: 'invoice',
        reference_id: `INV-${tag()}`,
        account_number: `VA-${tag()}`,
        account_name: `RLS VA ${tag()}`,
        bank_code: 'MB',
        currency: 'VND',
        status: 'active',
        created_by: o.owner,
      },
    }),
  },
  // #6671 (Stage 12B, Step 0): out-of-office date-bounded operational approval delegation (owner/admin management and delegator/delegate linked-member read in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.approval_delegation': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const day = hrShiftDate();
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          delegator_user_id: o.owner,
          delegate_user_id: randomUUID(),
          starts_on: day,
          ends_on: day,
          status: 'active',
        },
      };
    },
  },
  // #10359 (Stage 39A, Step 0 #10367 -> S39A-1): attendance ("Chuyen can") bonus policy per legal entity and optional work location/department (owner/admin write and owner/admin or matching active linked-member read in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). active='false' avoids partial active unique index collisions across multiple matrix rows. Graduated to active RLS checks in S39A-1.
  'ludy_hr.attendance_bonus_policy': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix bonus ${tag()}`,
        bonus_amount: '500000',
        active: 'false',
        effective_from: '2026-11-01',
      },
    }),
  },
  // #6009 (Stage 9A): self-service employee missed-punch or client-visit attendance correction request with L1/admin approval
  // (owner/admin, linked self employee, and L1 department manager in a user context; system and agent contexts read and write none).
  // Lands in PENDING_TABLES before its Stage 9A migration.
  'ludy_hr.attendance_correction_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const day = hrShiftDate();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          kind: 'missed_checkout',
          attendance_date: day,
          requested_check_in: `${day}T01:30:00Z`,
          requested_check_out: `${day}T10:30:00Z`,
          reason: 'RLS matrix correction',
          status: 'pending',
        },
      };
    },
  },
  // #6673 (Stage 12D, Step 0): attendance machine CSV/XLSX punch import batch (owners and admins only in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.attendance_import_batch': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        vendor_format: 'generic',
        source_filename: 'rls-matrix-punches.csv',
        file_sha256: hex64(),
        status: 'committed',
      },
    }),
  },
  // #4447 (Stage 5C): employee daily attendance log (owner/admin or owning non-viewer employee in user context; system and agent contexts read and write none).
  'ludy_hr.attendance_log': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          work_date: '2026-11-22',
          checked_in_at: '2026-11-22T01:30:00Z',
          checked_out_at: '2026-11-22T10:30:00Z',
          check_in_method: 'web',
          worked_minutes: 480,
          status: 'present',
        },
      };
    },
  },
  // #4447 (Stage 5C): office attendance QR config per legal entity (owners and admins only, AUTHOR_ONLY). active='false' avoids partial active unique index collisions across multiple matrix rows.
  'ludy_hr.attendance_qr_config': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        qr_secret_hash: hex64(),
        active: 'false',
      },
    }),
  },
  // #6741 (Stage 13B, S13-2): monthly BHXH C12 Excel/CSV reconciliation against Ludy payroll (owners and admins only in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none).
  'ludy_hr.bhxh_c12_reconcile': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const run = randomUUID();
      const periodMonth = payrollMonth();
      return {
        setup: [{ table: 'ludy_hr.payroll_run', values: { org_id: o.id, id: run, month: periodMonth, working_days: '26' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          period_month: periodMonth,
          payroll_run_id: run,
          file_sha256: hex64(),
        },
      };
    },
  },
  // #10094 (Stage 38B, Step 0): per-branch/org 32-byte HMAC secret for rotating anti-buddy-punch attendance QR (lqr1.*). Definer-only, in MACHINERY (RLS enabled, zero login-role grants). active='false' avoids partial active unique index collisions across multiple matrix rows. Lands in PENDING_TABLES before its migration.
  'ludy_hr.branch_qr_secret': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        hmac_key: `\\x${hex64()}`,
        rotation_seconds: 30,
        active: 'false',
      },
    }),
  },
  // #5420 (Stage 8A): post-trip expense line of a business trip (owner/admin, linked self employee in a user context; system and agent contexts read and write none).
  'ludy_hr.business_trip_expense': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const trip = randomUUID();
      const day = `${payrollMonth()}-02`;
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          {
            table: 'ludy_hr.business_trip_request',
            values: {
              org_id: o.id,
              id: trip,
              employee_id: employee,
              destination: 'Da Nang',
              purpose: 'RLS matrix',
              start_on: day,
              end_on: day,
              estimated_allowance: '1500000',
              status: 'pending_final',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          trip_request_id: trip,
          employee_id: employee,
          category: 'transport',
          amount: '250000',
          expense_on: day,
          status: 'draft',
        },
      };
    },
  },
  // #4527 (Stage 6B): employee business trip request with 2-level approval (owner/admin, linked employee, and L1 department manager in a user context; system and agent contexts read and write none).
  'ludy_hr.business_trip_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const day = `${payrollMonth()}-02`;
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          destination: 'Da Nang',
          purpose: 'RLS matrix',
          start_on: day,
          end_on: day,
          estimated_allowance: '1500000',
          status: 'pending_final',
        },
      };
    },
  },
  // #3403 (Phase 7 Stage 3): recruiting candidates, departments and job openings (owners and admins only, AUTHOR_ONLY).
  'ludy_hr.candidate': {
    update: { set: 'display_name = display_name' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), display_name: 'RLS matrix candidate' } }),
  },
  // #6672 (Stage 12C, Step 0): candidate recruiting email delivery log via Email E1-E4 (owners and admins only in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.candidate_email_delivery': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const opening = randomUUID();
      const candidate = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.job_opening', values: { org_id: o.id, id: opening, title: 'RLS matrix opening' } },
          { table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, opening_id: opening, display_name: 'RLS matrix candidate' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          candidate_id: candidate,
          template_kind: 'interview_invite',
          status: 'queued',
        },
      };
    },
  },
  // #4487 (Stage 5D): append-only candidate stage-entry transition history for funnel BI attribution (owners and admins only, AUTHOR_ONLY, APPEND_ONLY).
  'ludy_hr.candidate_stage_transition': {
    make: (o) => {
      const candidate = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, display_name: 'RLS matrix candidate' } }],
        row: { org_id: o.id, id: randomUUID(), candidate_id: candidate, to_stage: 'applied' },
      };
    },
  },
  // #7123 / #7126 (Stage 15, Step 0): org-level Telegram Bot or Slack webhook channel config (owners and admins in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.chat_channel': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({ row: hrChatChannelRow(o) }),
  },
  // #7123 / #7126 (Stage 15, Step 0): definer-only sealed target credential envelope for an HR chat notification channel (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its migration.
  'ludy_hr.chat_channel_target': {
    make: (o) => {
      const channel = hrChatChannelRow(o);
      return {
        setup: [{ table: 'ludy_hr.chat_channel', values: channel }],
        row: { org_id: o.id, channel_id: channel.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #7123 / #7126 (Stage 15, Step 0): queued/sent HR chat notification log with zero-PII link-only summary_meta (owners and admins in a user context; worker updates via definer; closed to mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.chat_delivery': {
    update: { set: 'status = status', blindSet: "status = 'queued'" },
    make: (o) => {
      const channel = hrChatChannelRow(o);
      return {
        setup: [{ table: 'ludy_hr.chat_channel', values: channel }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_id: channel.id,
          recipient_user_id: o.owner,
          kind: 'test',
          dedupe_key: `rls-${tag()}`,
          deep_link_path: '/hr/my',
          summary_meta: JSON.stringify({}),
          status: 'queued',
        },
      };
    },
  },
  // #10855 (Stage 39C, Step 0): sales commission plan per legal entity and optional department/employee scope (owner/admin write and owner/admin, active L1 department-manager, or linked active employee read in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). active='false' avoids partial active unique index collisions across multiple matrix rows; omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(). Lands in PENDING_TABLES before its migration.
  'ludy_hr.commission_plan': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: 'RLS matrix plan',
        preset_kind: 'flat_rate',
        recognition_basis: 'collected_131',
        revenue_basis: 'subtotal_ex_vat',
        flat_rate_pct: '5.000',
        active: 'false',
      },
    }),
  },
  // #10855 (Stage 39C, Step 0): monthly sales commission statement line per employee (owner/admin, active L1 department-manager, and linked self-employee in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity('employee_id') and created_by for DEFAULT ludy_kernel.ctx_user_id(); source_order_id and clawback_of_line_id stay NULL to avoid anti-duplicate partial unique index collisions. Lands in PENDING_TABLES before its migration.
  'ludy_hr.commission_statement_line': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          period_month: '2026-12',
          employee_id: employee,
          line_kind: 'commission',
          source_kind: 'manual_batch',
          settlement_state: 'manual',
          split_pct: '100.000',
          eligible_revenue_vnd: '10000000',
          effective_rate_pct: '5.000',
          commission_amount_vnd: '500000',
          status: 'draft',
        },
      };
    },
  },
  // #6009 (Stage 9A): OT-to-comp-off credit/debit ledger entry per employee
  // (owner/admin management and linked self employee read in a user context; system and agent contexts read and write none).
  // Lands in PENDING_TABLES before its Stage 9A migration.
  'ludy_hr.comp_off_entry': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          hours_delta: '4.00',
          source_kind: 'overtime_credit',
          status: 'active',
        },
      };
    },
  },
  // #4528 (Stage 6C): employment contract addendum (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.contract_addendum': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          addendum_number: `PL-${String(++hrAddendumSeq).padStart(4, '0')}`,
          effective_on: '2026-11-15',
          change_summary: 'RLS matrix addendum',
          previous_pay_rate: '10000000',
          new_pay_rate: '12000000',
          status: 'draft',
        },
      };
    },
  },
  // #7405 / #7406 (Stage 16, Step 0): isolated CTV/freelancer/seasonal contractor directory (owners and admins in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.contractor': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.legal_entity', values: hrContractorEntityRow(o, entity) }],
        row: hrContractorRow(o, entity),
      };
    },
  },
  // #7405 / #7406 (Stage 16, Step 0): contractor 08/CK-TNCN tax commitment by tax year (owners and admins in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.contractor_commitment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const entity = randomUUID();
      const contractor = hrContractorRow(o, entity);
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: hrContractorEntityRow(o, entity) },
          { table: 'ludy_hr.contractor', values: contractor },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          contractor_id: contractor.id,
          tax_year: 2026,
          signed_on: '2026-11-01',
          status: 'active',
        },
      };
    },
  },
  // #7405 / #7407 (Stage 16, Step 0): contractor payout and 10%/20% PIT withholding record (owners and admins in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.contractor_payout': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const entity = randomUUID();
      const contractor = hrContractorRow(o, entity);
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: hrContractorEntityRow(o, entity) },
          { table: 'ludy_hr.contractor', values: contractor },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          legal_entity_id: entity,
          contractor_id: contractor.id,
          payout_month: '2026-11',
          payout_date: '2026-11-15',
          description: 'RLS matrix contractor payout',
          cost_function: 'admin',
          gross_amount: '1000000',
          pit_rate: '0',
          pit_amount: '0',
          net_amount: '1000000',
          status: 'draft',
          payment_method: 'bank',
        },
      };
    },
  },
  'ludy_hr.department': {
    update: { set: 'name = name' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: `RLS matrix ${hrDepartmentSeq++}` } }),
  },
  // #6010 (Stage 9B): self-service employee PIT dependent registration draft awaiting owner/admin review before commit to payroll_dependent
  // (owner/admin and linked self employee in a user context; system and agent contexts read and write none).
  // Optional sealed identifier columns (national_id_sealed, tax_code_sealed per ADR-0017) are left NULL in this minimal RLS matrix row, matching payroll_employee and onboarding_submission.
  // Lands in PENDING_TABLES before its Stage 9B migration.
  'ludy_hr.dependent_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          full_name: 'RLS matrix dependent',
          relationship: 'child',
          birth_date: '2018-05-15',
          status: 'pending',
        },
      };
    },
  },
  // #4528 (Stage 6C): employee asset issuance and return handover record (owner/admin management and linked employee read in a user context; system and agent contexts read and write none).
  'ludy_hr.employee_asset_handover': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          asset_code: `TS-${String(++hrAssetSeq).padStart(4, '0')}`,
          asset_name: 'RLS matrix laptop',
          handed_over_on: '2026-11-01',
          status: 'assigned',
        },
      };
    },
  },
  // #6408 (Stage 10D, Step 0): employee training course and mandatory certificate/license expiry log (owner/admin management and linked employee read in a user context; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.employee_certificate': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          title: 'RLS matrix safety certificate',
          issued_on: '2026-11-01',
          status: 'valid',
        },
      };
    },
  },
  // #6670 (Stage 12A, Step 0): employee document vault and onboarding mandatory file checklist (owner/admin ALL and linked self-employee SELECT/INSERT/UPDATE in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.employee_document': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          document_kind: 'health_check',
          title: 'RLS matrix doc',
          status: 'valid',
        },
      };
    },
  },
  // #13685 (Wave 36-3, Step 0): Visual Onboarding Day 1-90 & Exit checklist journey items (owner/admin manage; linked employee reads own non-sensitive items only; agent, system, MCP, and member_vy contexts read and write none). Omits created_by so DEFAULT ludy_kernel.ctx_user_id() runs for admin and cross-org probes. Lands in PENDING_TABLES before its migration.
  'ludy_hr.employee_journey_item': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const entity = randomUUID();
      const employee = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: `RLS matrix journey ${tag()}`, created_by: o.owner } },
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, legal_entity_id: entity, display_name: 'RLS matrix' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          legal_entity_id: entity,
          employee_id: employee,
          journey_kind: 'onboarding',
          milestone: 'day_1',
          category: 'paperwork',
          title: 'RLS matrix journey step',
          owner_role: 'hr',
          status: 'pending',
          is_sensitive: 'false',
        },
      };
    },
  },
  // #10094 (Stage 38B, Step 0): salted-scrypt employee kiosk PIN credentials (16-byte pin_salt, scrypt hex64 pin_hash, lockout counters). Definer-only, in MACHINERY (RLS enabled, zero login-role grants). Lands in PENDING_TABLES before its migration.
  'ludy_hr.employee_kiosk_pin': {
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          kiosk_code: hrKioskCode(),
          pin_salt: `\\x${randomBytes(16).toString('hex')}`,
          pin_hash: hex64(),
        },
      };
    },
  },
  // #12517 / #12518 (Stage 43, Step 0 -> graduated in #12522 S43-5): effective-dated job and pay change request per employee (strict owner/admin-only SELECT/INSERT/UPDATE in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(); status stays 'pending_approval' (non-terminal) so update probes pass the terminal-state write guard. Graduated to active RLS checks in S43-5.
  'ludy_hr.employee_lifecycle_change': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          change_kind: 'title_change',
          effective_on: '2026-12-01',
          status: 'pending_approval',
          currency: 'VND',
          new_job_title: 'RLS matrix title',
        },
      };
    },
  },
  // #6515 (Stage 11C, S11-3): employee self-service profile and payroll bank change requests (owner/admin and linked member in a user context; system, agent, MCP, and member_vy contexts read and write none).
  'ludy_hr.employee_profile_change_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          request_kind: 'contact',
          proposed_phone: '0900000001',
          status: 'pending',
        },
      };
    },
  },
  // #6516 (Stage 11D, S11-4): employee recognition, peer kudos & Labor Code Arts. 122-126 discipline ledger (owner/admin management, peer kudos submit/read, and linked employee self-read in a user context; mcp_*, member_vy, and agent contexts read and write none).
  'ludy_hr.employee_recognition_discipline': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          entry_kind: 'recognition',
          title: 'RLS matrix recognition',
          issued_on: '2026-11-01',
          status: 'active',
        },
      };
    },
  },
  // #6515 (Stage 11C, S11-3): employee self-service employment and income verification letter requests (owner/admin and linked member in a user context; system, agent, MCP, and member_vy contexts read and write none).
  'ludy_hr.employment_letter_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          letter_kind: 'employment_verification',
          status: 'pending',
        },
      };
    },
  },
  // #11624 (Stage 40, S40-1): global mode voluntary payroll deduction rule per legal entity (strict owner/admin-only SELECT/INSERT/UPDATE in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(); active stays 'false' to avoid colliding with the partial unique index on active rules.
  'ludy_hr.global_deduction_rule': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: 'RLS_MATRIX_RULE',
        label: 'RLS matrix rule',
        kind: 'other_deduction',
        calc_mode: 'flat',
        flat_amount: '50.00',
        currency: 'USD',
        applies_to_all: 'true',
        active: 'false',
      },
    }),
  },
  // #11135 (Stage 39D, Step 0): workforce headcount budget line per fiscal year and org/department/branch scope (strict owner/admin-only SELECT/INSERT/UPDATE in a user context so planned_monthly_gross_vnd is never exposed via direct SQL or RLS; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(); status stays 'archived' to keep seeded fixtures non-active. Lands in PENDING_TABLES before its migration.
  'ludy_hr.headcount_budget_line': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        fiscal_year: 2026,
        scope_type: 'org',
        role_title: 'RLS matrix role',
        approved_headcount: 2,
        planned_monthly_gross_vnd: '20000000',
        status: 'archived',
      },
    }),
  },
  // #6012 (Stage 9D): 1-time time-limited candidate interview slot-picker capability link storing only SHA-256 token_hash
  // (owners and admins in a user context for creation, listing and cancellation; public candidate slot lookup and atomic single-use consume run through narrow SECURITY DEFINER RPCs; system and agent contexts read and write none).
  'ludy_hr.interview_booking_link': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const opening = randomUUID();
      const candidate = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.job_opening', values: { org_id: o.id, id: opening, title: 'RLS matrix opening' } },
          { table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, display_name: 'RLS matrix candidate' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          candidate_id: candidate,
          job_opening_id: opening,
          token_hash: hex64(),
          slot_options: JSON.stringify([
            { startIso: '2026-12-10T02:00:00Z', endIso: '2026-12-10T02:45:00Z' },
            { startIso: '2026-12-10T07:00:00Z', endIso: '2026-12-10T07:45:00Z' },
            { startIso: '2026-12-11T02:00:00Z', endIso: '2026-12-11T02:45:00Z' },
          ]),
          expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          status: 'active',
        },
      };
    },
  },
  // #5383 (Stage 7F): standardized 3-to-5-criterion interview scorecard per candidate (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.interview_scorecard': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const candidate = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, display_name: 'RLS matrix candidate' } }],
        row: { org_id: o.id, id: randomUUID(), candidate_id: candidate, recommendation: 'yes' },
      };
    },
  },
  // #5383 (Stage 7F): Offer Letter PDF record per candidate (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.job_offer': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const candidate = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, display_name: 'RLS matrix candidate' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          candidate_id: candidate,
          job_title: 'RLS matrix engineer',
          offered_base_wage: '15000000',
          start_on: '2026-12-01',
          status: 'draft',
        },
      };
    },
  },
  'ludy_hr.job_opening': {
    update: { set: 'title = title' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), title: 'RLS matrix opening' } }),
  },
  // #10094 (Stage 38B, Step 0): paired shared-device kiosk registration (SHA-256 token_sha256 only; owner/admin or is_active_location_manager in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.kiosk_device': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        device_name: 'RLS matrix kiosk',
        token_sha256: hex64(),
      },
    }),
  },
  // #10094 (Stage 38B, Step 0): offline kiosk punch staging queue awaiting manager approval (owner/admin or is_active_location_manager SELECT/UPDATE in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false, tenant INSERT false via definer only). Lands in PENDING_TABLES before its migration.
  'ludy_hr.kiosk_offline_punch': {
    update: { set: 'updated_at = updated_at' },
    noInsertControl: 'rows are inserted only by the paired kiosk SECURITY DEFINER (ludy_hr.public_kiosk_offline_enqueue); tenant INSERT is closed (#10094)',
    make: (o) => {
      const device = randomUUID();
      const employee = randomUUID();
      const now = new Date().toISOString();
      return {
        setup: [
          { table: 'ludy_hr.kiosk_device', values: { org_id: o.id, id: device, device_name: 'RLS matrix kiosk', token_sha256: hex64() } },
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          kiosk_device_id: device,
          employee_id: employee,
          client_punch_id: randomUUID(),
          punch_kind: 'check_in',
          device_recorded_at: now,
          server_received_at: now,
          clock_skew_seconds: 0,
          pin_verified: 'true',
          review_status: 'pending',
        },
      };
    },
  },
  // #5424 (Stage 8C): KPI bonus or sales commission entry per employee and month (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.kpi_commission_entry': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, period_month: payrollMonth(), kind: 'commission', amount: '1000000', status: 'draft' },
      };
    },
  },
  // #6514 (Stage 11B): annual leave year-end carry-over, Q1 expiry, and unused-leave payout ledger (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.leave_carryover_entry': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          from_year: 2026,
          to_year: 2027,
          unused_days: '5',
          carried_days: '5',
          expires_on: '2027-03-31',
          status: 'preview',
        },
      };
    },
  },
  // #4300: employee leave request with multi-level approval (owner/admin, linked employee, and L1 department manager in a user context; system and agent contexts read and write none).
  'ludy_hr.leave_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const month = payrollMonth();
      const day = `${month}-02`;
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, month, start_on: day, end_on: day, kind: 'annual_leave', days: '1' },
      };
    },
  },
  // #7123 / #7126 (Stage 15, Step 0): employee self-service Telegram opt-in and PDPL consent link (owners, admins, and own linked user_id in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.member_chat_link': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const channel = hrChatChannelRow(o);
      return {
        setup: [{ table: 'ludy_hr.chat_channel', values: channel }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          user_id: o.owner,
          channel_id: channel.id,
          kind: 'telegram',
          external_chat_id: `rls-${tag()}`,
          consent_given_at: new Date().toISOString(),
        },
      };
    },
  },
  // #5425 (Stage 8D): offboarding checklist task per leaving employee (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.offboarding_task': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, title: 'RLS matrix task', category: 'asset', status: 'pending' },
      };
    },
  },
  // #4529 (Stage 6D): quarterly OKR key result tied to an objective (owner/admin, L1 department manager, and linked owner employee in a user context; system and agent contexts read and write none).
  'ludy_hr.okr_key_result': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const objective = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          {
            table: 'ludy_hr.okr_objective',
            values: {
              org_id: o.id,
              id: objective,
              quarter: '2026-Q4',
              scope: 'individual',
              title: 'RLS matrix objective',
              owner_employee_id: employee,
              status: 'active',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          objective_id: objective,
          title: 'RLS matrix key result',
          metric_type: 'number',
          target_value: '100',
          current_value: '25',
          progress_pct: '25',
        },
      };
    },
  },
  // #4529 (Stage 6D): quarterly OKR objective (owner/admin, L1 department manager, and linked owner employee in a user context; system and agent contexts read and write none).
  'ludy_hr.okr_objective': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          quarter: '2026-Q4',
          scope: 'individual',
          title: 'RLS matrix objective',
          owner_employee_id: employee,
          status: 'active',
        },
      };
    },
  },
  // #4448: employee self-service onboarding confirmation checklist (owner/admin and linked employee in a user context; system and agent contexts read and write none).
  'ludy_hr.onboarding_submission': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, status: 'pending' },
      };
    },
  },
  // #5425 (Stage 8D): manager and employee 1:1 note (the manager, the employee and owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.one_on_one_note': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, manager_member_id: o.owner, note_date: `${payrollMonth()}-02`, summary: 'RLS matrix' },
      };
    },
  },
  // #6513 (Stage 11A, Step 0 / S11-1): per-org and legal-entity holiday or compensatory workday override (owner/admin write and linked self-employee/L1 manager read in a user context; system and agent contexts read and write none).
  'ludy_hr.org_holiday_override': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        override_date: hrShiftDate(),
        kind: 'holiday',
        label: 'RLS matrix holiday',
      },
    }),
  },
  // #4448: employee overtime request with 2-level approval (owner/admin, linked employee, and L1 department manager in a user context; system and agent contexts read and write none).
  'ludy_hr.overtime_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const month = payrollMonth();
      const workDate = `${month}-02`;
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, month, work_date: workDate, hours: '2', day_type: 'weekday' },
      };
    },
  },
  // #4527 (Stage 6B): owner/admin-approved retro pay or offset deduction item for a monthly payroll run (owners and admins only, AUTHOR_ONLY).
  'ludy_hr.payroll_adjustment_item': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          month: payrollMonth(),
          kind: 'retro_pay',
          amount: '500000',
          reason: 'RLS matrix',
          status: 'pending',
        },
      };
    },
  },
  // #2532: the layout of one bank's bulk-salary file (columns in order with their headers, and the content text), in the entity's name (b_legal_entity). An entity keeps one template per bank, unique on (org, entity, name), so each seeded one takes its own name. The layout holds the six columns the file is made of (sequence, name, account, bank, amount, content), which the table's CHECK asks for. Owners and admins alone (AUTHOR_ONLY). Tenant roles update the name, the layout and the stamp only (never the entity or the creation); the probe assigns the name to itself.
  'ludy_hr.payroll_bank_template': {
    update: { set: 'name = name' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix ${bankTemplateSeq++}`,
        layout: JSON.stringify({
          columns: [
            { key: 'sequence', header: 'STT' },
            { key: 'name', header: 'Ten' },
            { key: 'account', header: 'So tai khoan' },
            { key: 'bank', header: 'Ngan hang' },
            { key: 'amount', header: 'So tien' },
            { key: 'content', header: 'Noi dung' },
          ],
          content: 'Luong thang {month}',
        }),
      },
    }),
  },
  // #10359 (Stage 39A, Step 0 #10367 -> S39A-1): actual multi-branch payroll cost and cross-branch floater allocation per payroll run and optional work location (strict owner/admin-only SELECT/INSERT/UPDATE in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Each row seeds a fresh draft payroll_run so UNIQUE NULLS NOT DISTINCT (org_id, run_id, work_location_id) never collides and frozen_at stays NULL. Graduated to active RLS checks in S39A-1.
  'ludy_hr.payroll_branch_allocation': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const run = randomUUID();
      const month = payrollMonth();
      return {
        setup: [{ table: 'ludy_hr.payroll_run', values: { org_id: o.id, id: run, month, working_days: '26' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          run_id: run,
          month,
          employee_count: 1,
          gross_vnd: '10000000',
          employer_bhxh_vnd: '1750000',
          employer_bhyt_vnd: '300000',
          employer_bhtn_vnd: '100000',
          employer_union_vnd: '200000',
          overtime_vnd: '0',
          attendance_bonus_vnd: '0',
          per_day_allowance_vnd: '0',
          net_vnd: '8950000',
          employer_cost_vnd: '12350000',
          floater_hours_lent: '0',
          floater_hours_borrowed: '0',
          floater_cost_lent_vnd: '0',
          floater_cost_borrowed_vnd: '0',
          allocation_method: 'home_location',
          computed_at: new Date().toISOString(),
        },
      };
    },
  },
  // #11135 (Stage 39D, Step 0): monthly or annual payroll budget cap plan per fiscal year and org/department/branch scope (strict owner/admin-only SELECT/INSERT/UPDATE in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(); status stays 'archived' to avoid colliding with the partial unique index on active plans. Lands in PENDING_TABLES before its migration.
  'ludy_hr.payroll_budget_plan': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        fiscal_year: 2026,
        scope_type: 'org',
        payroll_cap_vnd: '150000000',
        employer_burden_included: 'true',
        status: 'archived',
      },
    }),
  },
  // position is an SQL keyword, so the catalog prints the name quoted.
  // #2530: a person on a payroll (ADR-0046), per legal entity (the org's default, by its trigger). Owners and admins alone read and write payroll: AUTHOR_ONLY keeps the system context out, and the "is for owners and
  // admins only" case below (every ludy_hr table) keeps a plain member and a viewer out. Tenant roles update the name, the status and the stamp only, so the update probes assign the name to itself.
  'ludy_hr.payroll_dependent': {
    update: { set: 'ended_on = ended_on', blindSet: "display_name = 'RLS matrix blind'" },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, display_name: 'RLS matrix', relation: 'child', registered_on: '2026-11-01' },
      };
    },
  },
  'ludy_hr.payroll_employee': {
    update: { set: 'display_name = display_name' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), display_name: 'RLS matrix' } }),
  },
  // The pay terms of a person from a date, append-only like a contract: a raise is a new row.
  'ludy_hr.payroll_employment': {
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, effective_from: '2026-11-01', contract_type: 'indefinite', region: 'I', base_wage: '10000000' },
      };
    },
  },
  // #2540: monthly leave or timekeeping entry for one employee (owners and admins only, AUTHOR_ONLY).
  'ludy_hr.payroll_leave_entry': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, month: payrollMonth(), kind: 'annual_leave', days: '1' },
      };
    },
  },
  // #2531: one person's month of a pay run (ADR-0046), in the run's entity (b_legal_entity). Owners and admins alone (AUTHOR_ONLY); a draft run is the only one whose lines change, so the
  // factory's run is a draft. Tenant roles update the terms, the status, the inputs, the figures, the breakdown and the stamp only (never the run, the person, the kind or the creation), so the update probes assign the stamp to itself.
  'ludy_hr.payroll_line': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const run = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          { table: 'ludy_hr.payroll_run', values: { org_id: o.id, id: run, month: payrollMonth(), working_days: '26' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          run_id: run,
          employee_id: employee,
          gross: '10000000',
          employee_insurance: '1050000',
          employer_insurance: '2150000',
          union_fee: '200000',
          taxable_income: '10000000',
          pit: '0',
          net: '8950000',
          employer_cost: '12350000',
        },
      };
    },
  },
  // One month of one entity (the org's default, by its trigger): a draft until a person approves it, then frozen. Tenant roles update the working days, the status, the approval columns and the stamp only (never the month, the entity or the creation); the probes assign the working days to themselves.
  'ludy_hr.payroll_run': {
    update: { set: 'working_days = working_days' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), month: payrollMonth(), working_days: '26' } }),
  },
  // #2539 (Stage 10A, Step 0): verified Email E1-E4 payslip and 03/TNCN tax notice delivery log per employee (owner/admin write and linked employee read in a user context; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.payslip_email_delivery': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const run = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          { table: 'ludy_hr.payroll_run', values: { org_id: o.id, id: run, month: payrollMonth(), working_days: '26' } },
        ],
        row: { org_id: o.id, id: randomUUID(), run_id: run, employee_id: employee, status: 'queued' },
      };
    },
  },
  // #5382 (Stage 7E): internal payslip publishing receipt per finalized pay run and employee (owner/admin and linked self-employee in a user context; system and agent contexts read and write none).
  'ludy_hr.payslip_receipt': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const run = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          { table: 'ludy_hr.payroll_run', values: { org_id: o.id, id: run, month: payrollMonth(), working_days: '26' } },
        ],
        row: { org_id: o.id, id: randomUUID(), run_id: run, employee_id: employee, status: 'published' },
      };
    },
  },
  // #6742 (Stage 13C, S13-3): annual PIT finalization checklist & 08/UQ-QTT-TNCN authorization item (owner/admin ALL and linked self-employee SELECT/INSERT/UPDATE in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none). Graduated from PENDING_TABLES.
  'ludy_hr.pit_finalization_item': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          tax_year: 2026,
          employee_id: employee,
        },
      };
    },
  },
  // #5382 (Stage 7E): audited handbook/policy read acknowledgement per employee (owner/admin and linked self-employee in a user context; system and agent contexts read and write none).
  'ludy_hr.policy_acknowledgement': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          policy_title: 'RLS matrix handbook',
          policy_version: 'v1',
          status: 'pending',
        },
      };
    },
  },
  // #7793 / #7795 (Stage 17B, Step 0): zero-login public pre-boarding invite storing SHA-256 token_hash and SubjectVault-sealed PII
  // (owners and admins in a user context; closed to system, mcp_*, member_vy, and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.preboarding_invite': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        token_hash: hex64(),
        status: 'pending',
        expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
    }),
  },
  // #4448: end-of-probation evaluation with Projects evidence snapshot (owners and admins only, AUTHOR_ONLY).
  'ludy_hr.probation_review': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const month = payrollMonth();
      const day = `${month}-01`;
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, period_start: day, period_end: day, decision: 'pass' },
      };
    },
  },
  // #5425 (Stage 8D): per-survey HMAC participation mark preventing duplicate submissions without linking employee_id to pulse_response. Definer-only, in MACHINERY.
  'ludy_hr.pulse_participation': {
    make: (o) => {
      const survey = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.pulse_survey', values: { org_id: o.id, id: survey, title: 'RLS matrix survey', status: 'open', closes_on: `${payrollMonth()}-28` } }],
        row: { org_id: o.id, id: randomUUID(), survey_id: survey, participant_hmac: `\\x${hex64()}` },
      };
    },
  },
  // #5425 (Stage 8D): anonymous pulse eNPS response with no respondent identifier; read only in aggregate (>= 5 closed responses) through definers. Definer-only, in MACHINERY.
  'ludy_hr.pulse_response': {
    make: (o) => {
      const survey = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.pulse_survey', values: { org_id: o.id, id: survey, title: 'RLS matrix survey', status: 'open', closes_on: `${payrollMonth()}-28` } }],
        row: { org_id: o.id, id: randomUUID(), survey_id: survey, score: 8 },
      };
    },
  },
  // #5425 (Stage 8D): pulse eNPS survey (owners and admins in a user context; system and agent contexts read and write none).
  'ludy_hr.pulse_survey': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), title: 'RLS matrix survey', status: 'open', closes_on: `${payrollMonth()}-28` } }),
  },
  // #5425 (Stage 8D): per-survey 32-byte HMAC secret for anonymous participation deduplication. Definer-only, in MACHINERY.
  'ludy_hr.pulse_survey_secret': {
    make: (o) => {
      const survey = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.pulse_survey', values: { org_id: o.id, id: survey, title: 'RLS matrix survey', status: 'open', closes_on: `${payrollMonth()}-28` } }],
        row: { org_id: o.id, id: randomUUID(), survey_id: survey, hmac_key: `\\x${hex64()}` },
      };
    },
  },
  // #5914 (Slice A, ADR-0063): frozen HR copy of published meeting minutes attached to a candidate or employee record, with its own consent record.
  // Owners and admins in a user context alone (H1, AUTHOR_ONLY, MEMBER_VY_READS false), le_scope filled from candidate_id or employee_id by legal_entity_fill (H2),
  // meeting_id without a cross-module FK, and updated_at updatable for erase and probe sweeps. Lands in PENDING_TABLES before its migration.
  'ludy_hr.record_minutes': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const candidate = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.candidate', values: { org_id: o.id, id: candidate, display_name: 'RLS matrix candidate' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          kind: 'interview',
          candidate_id: candidate,
          meeting_id: randomUUID(),
          language: 'vi',
          minutes_key: hex64(),
          summary: 'RLS matrix interview summary',
          decisions: '[]',
          action_items: '[]',
          feature: 'manual',
          consent_method: 'told_at_start',
          consent_confirmed_by: o.owner,
          consent_confirmed_at: new Date().toISOString(),
          consent_notice_version: '2026-12-hrm-v1',
          consent_subject_name: 'RLS matrix candidate',
        },
      };
    },
  },
  // #5424 (Stage 8C): recurring monthly allowance per employee with its PIT-exempt part (owner/admin and linked self employee in a user context; system and agent contexts read and write none).
  'ludy_hr.recurring_allowance': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: { org_id: o.id, id: randomUUID(), employee_id: employee, code: 'lunch', label: 'RLS matrix lunch', amount: '730000', tax_exempt_amount: '730000', active: 'false' },
      };
    },
  },
  // #6740 (Stage 13A, S13-1): SME 3-step performance appraisal cycle (owner/admin write and participant/linked-employee read in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none).
  'ludy_hr.review_cycle': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix cycle ${tag()}`,
      },
    }),
  },
  // #6740 (Stage 13A, S13-1): SME 3-step performance appraisal participant record (owner/admin, L1 manager, and linked self-employee in a user context; sealed-closed to mcp_* and member_vy; system and agent contexts read and write none).
  'ludy_hr.review_participant': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const cycle = randomUUID();
      const employee = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.review_cycle', values: { org_id: o.id, id: cycle, title: `RLS matrix cycle ${tag()}` } },
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          cycle_id: cycle,
          employee_id: employee,
        },
      };
    },
  },
  // #6406 (Stage 10B, Step 0): multi-run salary advance offset deduction installment schedule (mirrors salary_advance_request RLS: owner/admin, linked employee, and L1 department manager in a user context; system and agent contexts read and write none). Lands in PENDING_TABLES before its migration.
  'ludy_hr.salary_advance_installment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const request = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          {
            table: 'ludy_hr.salary_advance_request',
            values: {
              org_id: o.id,
              id: request,
              employee_id: employee,
              month: payrollMonth(),
              amount: '1000000',
              reason: 'RLS matrix',
              status: 'pending_final',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          request_id: request,
          employee_id: employee,
          installment_no: 1,
          month: payrollMonth(),
          amount: '500000',
          status: 'scheduled',
        },
      };
    },
  },
  // #4527 (Stage 6B): employee salary advance request with 2-level approval (owner/admin, linked employee, and L1 department manager in a user context; system and agent contexts read and write none).
  'ludy_hr.salary_advance_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          month: payrollMonth(),
          amount: '1000000',
          reason: 'RLS matrix',
          status: 'pending_final',
        },
      };
    },
  },
  // #5216 (Stage 7A): employee weekly shift roster assignment (owner/admin, L1 department manager scope, and linked employee self-read in a user context; system and agent contexts read and write none).
  'ludy_hr.shift_assignment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const template = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } },
          {
            table: 'ludy_hr.shift_template',
            values: {
              org_id: o.id,
              id: template,
              code: hrShiftTemplateCode(),
              name: 'RLS matrix shift',
              start_minute: 480,
              end_minute: 1020,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          shift_template_id: template,
          work_date: hrShiftDate(),
        },
      };
    },
  },
  // #7863 / #7864 (Stage 18, S18-1): employee self-pickup claim on an open shift slot (owner/admin/L1 and linked self-employee in a user context; closed to system and agent contexts).
  'ludy_hr.shift_open_claim': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const template = randomUUID();
      const slot = randomUUID();
      const workDate = hrShiftDate();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix claimant' } },
          {
            table: 'ludy_hr.shift_template',
            values: {
              org_id: o.id,
              id: template,
              code: hrShiftTemplateCode(),
              name: 'RLS matrix open shift',
              start_minute: 480,
              end_minute: 1020,
            },
          },
          {
            table: 'ludy_hr.shift_open_slot',
            values: {
              org_id: o.id,
              id: slot,
              shift_template_id: template,
              work_date: workDate,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          open_slot_id: slot,
          employee_id: employee,
        },
      };
    },
  },
  // #7863 / #7864 (Stage 18, S18-1): open shift slot posted by owner/admin/L1 manager (linked active employee read in a user context; closed to system and agent contexts).
  'ludy_hr.shift_open_slot': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const template = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_hr.shift_template',
            values: {
              org_id: o.id,
              id: template,
              code: hrShiftTemplateCode(),
              name: 'RLS matrix open shift',
              start_minute: 480,
              end_minute: 1020,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          shift_template_id: template,
          work_date: hrShiftDate(),
        },
      };
    },
  },
  // #9861 (Stage 38A S38A-1): shift staffing headcount target per legal entity, optional work location/department, shift template, and optional day of week (owner/admin and branch-manager scope in a user context; closed to system and agent contexts).
  'ludy_hr.shift_staffing_target': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const template = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_hr.shift_template',
            values: {
              org_id: o.id,
              id: template,
              code: hrShiftTemplateCode(),
              name: 'RLS matrix staffing shift',
              start_minute: 480,
              end_minute: 1020,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          shift_template_id: template,
          min_headcount: 1,
          target_headcount: 2,
        },
      };
    },
  },
  // #5216 (Stage 7A): 1-step employee shift swap request (owner/admin, L1 department manager scope, and linked requester/target employee in a user context; system and agent contexts read and write none).
  'ludy_hr.shift_swap_request': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const requester = randomUUID();
      const target = randomUUID();
      const template = randomUUID();
      const assignment = randomUUID();
      const workDate = hrShiftDate();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: requester, display_name: 'RLS matrix requester' } },
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: target, display_name: 'RLS matrix target' } },
          {
            table: 'ludy_hr.shift_template',
            values: {
              org_id: o.id,
              id: template,
              code: hrShiftTemplateCode(),
              name: 'RLS matrix shift',
              start_minute: 480,
              end_minute: 1020,
            },
          },
          {
            table: 'ludy_hr.shift_assignment',
            values: {
              org_id: o.id,
              id: assignment,
              employee_id: requester,
              shift_template_id: template,
              work_date: workDate,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          requester_employee_id: requester,
          target_employee_id: target,
          requester_assignment_id: assignment,
          work_date: workDate,
          reason: 'RLS matrix',
          status: 'pending',
        },
      };
    },
  },
  // #5216 (Stage 7A): SME shift template per legal entity (owner/admin write and linked self-employee read in a user context; system and agent contexts read and write none).
  'ludy_hr.shift_template': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code: hrShiftTemplateCode(),
        name: 'RLS matrix shift',
        start_minute: 480,
        end_minute: 1020,
      },
    }),
  },
  // #10650 (Stage 39B, Step 0): non-trip staff daily expense and petty-cash claim per legal entity and employee (owner/admin, active branch-manager, and linked self-employee in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). Omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(). Lands in PENDING_TABLES before its migration.
  'ludy_hr.staff_expense_claim': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      return {
        setup: [{ table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          employee_id: employee,
          category: 'transport_grab',
          expense_on: `${payrollMonth()}-02`,
          amount: '150000',
          status: 'draft',
        },
      };
    },
  },
  // #10650 (Stage 39B, Step 0): non-trip staff daily expense and petty-cash policy per legal entity and optional work location (owner/admin write and owner/admin, active branch-manager, or linked active employee read in a user context; apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, DELETE false; system and agent contexts read and write none). active='false' avoids partial active unique index collisions across multiple matrix rows; omits legal_entity_id for b_legal_entity and created_by for DEFAULT ludy_kernel.ctx_user_id(). Lands in PENDING_TABLES before its migration.
  'ludy_hr.staff_expense_policy': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        category: 'transport_grab',
        vat_invoice_threshold_vnd: '200000',
        active: 'false',
      },
    }),
  },
  // #8004 / #8005 (Stage 19, Step 0): employee confirmation/dispute row on a monthly timesheet review period (owner/admin/L1 and linked self-employee in a user context; closed to system and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.timesheet_confirmation': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const employee = randomUUID();
      const period = randomUUID();
      return {
        setup: [
          { table: 'ludy_hr.payroll_employee', values: { org_id: o.id, id: employee, display_name: 'RLS matrix timesheet signer' } },
          { table: 'ludy_hr.timesheet_period', values: { org_id: o.id, id: period, month: payrollMonth() } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          period_id: period,
          employee_id: employee,
        },
      };
    },
  },
  // #8004 / #8005 (Stage 19, Step 0): monthly timesheet freeze period per legal entity (owner/admin/L1 write and linked active employee read in a user context; closed to system and agent contexts). Lands in PENDING_TABLES before its migration.
  'ludy_hr.timesheet_period': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        month: payrollMonth(),
      },
    }),
  },
  // #9861 (Stage 38A S38A-1): multi-branch work location per legal entity (owner/admin management and branch/employee reads in a user context; closed to system and agent contexts).
  'ludy_hr.work_location': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const code = hrWorkLocationCode();
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          code,
          name: `RLS matrix ${code}`,
        },
      };
    },
  },
  // #5423 (Stage 8B): opt-in GPS and WiFi geofence of a workplace (owners and admins in a user context; system and agent contexts read and write none). enabled=false avoids unique collisions across matrix rows.
  'ludy_hr.workplace_geofence': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), name: `RLS matrix ${tag()}`, latitude: '10.7769', longitude: '106.7009', radius_meters: 100, enabled: 'false' },
    }),
  },
  'ludy_kernel."position"': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), title: 'RLS matrix seat', module: 'finance', role_key: 'finance.chief_accountant' } }),
  },
  'ludy_kernel.activity': {
    make: (o) => ({ row: { org_id: o.id, record_type: 'party', record_id: o.party, kind: 'rls.matrix', summary: 'RLS matrix' } }),
  },
  // ADR-0029 Phase 1 (#79): agents in the org chart. An agent row needs a template; every factory that needs an agent
  // adds a fresh one, since an agent runs once at a time and has at most one pending wake-up.
  'ludy_kernel.agent': { make: (o) => ({ row: agentRow(o) }) },
  // #2975: the grant an owner or admin gave an MCP client (ADR-0051). Definer-only, in MACHINERY.
  'ludy_kernel.agent_grant': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        client_id: `client-${randomUUID()}`,
        client_name: 'Example MCP client',
        client_host: 'client.example.com',
        scopes: '{ludy.read}',
        max_risk: 'R0',
        created_at: '2026-10-01T00:00:00Z',
        expires_at: '2026-12-30T00:00:00Z',
        created_by: o.owner,
      },
    }),
  },
  // #3024: the wake-up of an MCP grant (ADR-0051 decision 4). Definer-only, in MACHINERY. It references a grant of the same org.
  'ludy_kernel.agent_grant_wake': {
    make: (o) => {
      const grantId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.agent_grant',
            values: {
              org_id: o.id,
              id: grantId,
              user_id: o.owner,
              client_id: `client-${randomUUID()}`,
              client_name: 'Example MCP client',
              client_host: 'client.example.com',
              scopes: '{ludy.read}',
              max_risk: 'R0',
              created_at: '2026-10-01T00:00:00Z',
              expires_at: '2026-12-30T00:00:00Z',
              created_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, grant_id: grantId, url: 'https://hooks.example.com/ludy', secret_sealed: '{"keyId":"k1","envelope":"AAAAAAAAAAAAAAAA"}', secret_hint: 'whk_00000000', created_by: o.owner },
      };
    },
  },
  // #13432 (AI Coworker Profile Step 0, Refs #13379): per-org per-coworker Playbook / SOP instructions
  // (PRIMARY KEY (org_id, id), UNIQUE (org_id, coworker_key), apply_tenant_rls, user/system SELECT,
  // owner/admin or system writes). Lands in PENDING_TABLES before its Slice 1b migration.
  'ludy_kernel.agent_playbook': {
    noInsertControl: 'one row per (org_id, coworker_key) (UNIQUE (org_id, coworker_key)); owners and admins manage playbooks through kernel agent playbook commands (#13379)',
    update: { set: 'title = title' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        coworker_key: 'gm',
        title: 'RLS matrix playbook',
        instructions: 'Follow standard company operating rules.',
        version: 1,
        updated_by: o.owner,
      },
    }),
  },
  // #3024: one delivery of a grant's wake-up: a ping, whose body carries the ids of its own row. Definer-only, in MACHINERY. It references a grant of the same org.
  'ludy_kernel.agent_wake_delivery': {
    make: (o) => {
      const grantId = randomUUID();
      const id = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.agent_grant',
            values: {
              org_id: o.id,
              id: grantId,
              user_id: o.owner,
              client_id: `client-${randomUUID()}`,
              client_name: 'Example MCP client',
              client_host: 'client.example.com',
              scopes: '{ludy.read}',
              max_risk: 'R0',
              created_at: '2026-10-01T00:00:00Z',
              expires_at: '2026-12-30T00:00:00Z',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id,
          grant_id: grantId,
          type: 'ping',
          body: JSON.stringify({ id, type: 'ping', created_at: '2026-11-12T03:00:00.000Z', org: o.id, grant: grantId, data: {} }),
        },
      };
    },
  },
  // #3024: a signal key already sent for a grant's wake-up. Definer-only, in MACHINERY. It references a grant of the same org.
  'ludy_kernel.agent_wake_signal_seen': {
    make: (o) => {
      const grantId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.agent_grant',
            values: {
              org_id: o.id,
              id: grantId,
              user_id: o.owner,
              client_id: `client-${randomUUID()}`,
              client_name: 'Example MCP client',
              client_host: 'client.example.com',
              scopes: '{ludy.read}',
              max_risk: 'R0',
              created_at: '2026-10-01T00:00:00Z',
              expires_at: '2026-12-30T00:00:00Z',
              created_by: o.owner,
            },
          },
        ],
        row: { org_id: o.id, grant_id: grantId, key: `deal_without_invoice:${randomUUID()}` },
      };
    },
  },
  'ludy_kernel.agent_wakeup': {
    make: (o) => {
      const agent = agentRow(o);
      return { setup: [{ table: 'ludy_kernel.agent', values: agent }], row: { org_id: o.id, agent_id: agent.id } };
    },
  },
  // #3979: short-lived in-flight AI budget reservation holds created during concurrent admission under an org lock.
  // Written and deleted by tenant/worker runtime commands (never edited in place: REVOKE UPDATE); agent_write_guard
  // blocks org-chart and member_vy agent contexts.
  'ludy_kernel.ai_budget_reservation': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), module: 'social', feature: 'social.draft', amount: '0.001000', expires_at: '2099-01-01T00:00:00Z' },
    }),
  },
  // #12738 (Slice 1B, Step 0): lock-serialized AI overage events written atomically with org_usage when cumulative monthly
  // spend exceeds the commercial monthlyCap, and marked reported by the worker overage batch reporter.
  'ludy_kernel.ai_overage_event': {
    make: (o) => {
      const usageId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.org_usage',
            values: {
              org_id: o.id,
              id: usageId,
              metric: 'ai_cost',
              amount: '1.000000',
              feature: 'social.draft',
              module: 'social',
              input_tokens: 10,
              output_tokens: 5,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          usage_id: usageId,
          billing_period: '2026-12',
          currency: 'VND',
          amount: '1.000000',
          monthly_cap: '80000.000000',
          feature: 'social.draft',
          module: 'social',
        },
      };
    },
  },
  'ludy_kernel.ai_run': {
    make: (o) => {
      const agent = agentRow(o);
      return {
        setup: [{ table: 'ludy_kernel.agent', values: agent }],
        row: {
          org_id: o.id,
          agent_id: agent.id,
          module: 'finance',
          status: 'succeeded',
          started_at: '2026-10-01T00:00:00Z',
          expires_at: '2026-10-01T00:15:00Z',
          finished_at: '2026-10-01T00:10:00Z',
        },
      };
    },
  },
  // #7279 (per-call AI ledger, step 0): one row per metered model call (ids, token counts, cost and fixed codes only), append-only (SELECT and INSERT only).
  // Lands in PENDING_TABLES and APPEND_ONLY before its migration.
  'ludy_kernel.ai_step': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), feature: 'social.draft', module: 'social', outcome: 'succeeded', input_tokens: 1, output_tokens: 1, cost: '0.000000' },
    }),
  },
  // #10368 (Unified org API keys, Step 0): definer-only MACHINERY storing SHA-256 key hashes only. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.api_key': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix org API key ${tag()}`,
        key_prefix: `ludy_${'ak'}_${'0'.repeat(8)}`,
        key_sha256: hex64(),
        scopes: '{email:send,email:read}',
        created_by: o.owner,
      },
    }),
  },
  'ludy_kernel.audit_event': {
    make: (o) => ({
      row: { org_id: o.id, actor_type: 'system', command: 'rls.matrix', command_id: randomUUID(), outcome: 'ok', input_sha256: hex64() },
    }),
  },
  'ludy_kernel.auth_session_org': { make: (o) => ({ row: { org_id: o.id, user_id: o.owner, session_id: randomUUID() } }) },
  // #13386 (Ludy Flows Slice 1a, Step 0 for #13365): declarative automation flows, run/step traces, and emitted-event lineage.
  'ludy_kernel.automation_flow': { make: (o) => ({ row: automationFlowRow(o) }) },
  'ludy_kernel.automation_flow_emitted_event': {
    make: (o) => {
      const flow = automationFlowRow(o);
      const run = automationFlowRunRow(o, flow.id);
      const stepRun = automationFlowStepRunRow(o, run.id);
      return {
        setup: [
          { table: 'ludy_kernel.automation_flow', values: flow },
          { table: 'ludy_kernel.automation_flow_run', values: run },
          { table: 'ludy_kernel.automation_flow_step_run', values: stepRun },
        ],
        row: { org_id: o.id, event_id: randomUUID(), run_id: run.id, step_run_id: stepRun.id },
      };
    },
  },
  'ludy_kernel.automation_flow_run': {
    make: (o) => {
      const flow = automationFlowRow(o);
      return {
        setup: [{ table: 'ludy_kernel.automation_flow', values: flow }],
        row: automationFlowRunRow(o, flow.id),
      };
    },
  },
  'ludy_kernel.automation_flow_step_run': {
    make: (o) => {
      const flow = automationFlowRow(o);
      const run = automationFlowRunRow(o, flow.id);
      return {
        setup: [
          { table: 'ludy_kernel.automation_flow', values: flow },
          { table: 'ludy_kernel.automation_flow_run', values: run },
        ],
        row: automationFlowStepRunRow(o, run.id),
      };
    },
  },
  // #1313: a member's weekly working hours, one row per weekday window.
  'ludy_kernel.availability_rule': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, weekday: 1, start_minute: 540, end_minute: 1020, time_zone: 'Asia/Ho_Chi_Minh', created_by: o.owner } }),
  },
  'ludy_kernel.budget_policy': {
    make: (o) => ({ row: { org_id: o.id, scope: 'agent', target: randomUUID(), monthly_limit: '100', updated_by: o.owner } }),
  },
  // An outside calendar a member connected (#2123): a restrictive policy shows each member only their own, as for a
  // notification, and the factory's rows belong to the owner. Tenant roles update only the state columns (a column
  // grant), so the update probes assign the name to itself.
  'ludy_kernel.calendar_connection': { update: { set: 'display_name = display_name' }, make: (o) => ({ row: calendarConnectionRow(o) }) },
  // Definer-only machinery: the sealed tokens of a calendar connection, keyed by the connection's id. The envelope is
  // opaque bytes here; only the vault in the worker opens a real one.
  'ludy_kernel.calendar_credential': {
    make: (o) => {
      const connection = calendarConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.calendar_connection', values: connection }],
        row: { org_id: o.id, id: connection.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #1313: an event on a member's calendar; busy events of one member never overlap, so each row takes its own hour.
  'ludy_kernel.calendar_event': {
    make: (o) => {
      const start = new Date(Date.UTC(2030, 0, 1) + 3_600_000 * calendarHour++);
      return {
        row: { org_id: o.id, id: randomUUID(), user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', title: 'RLS matrix event', created_by: o.owner },
      };
    },
  },
  // #13257 (Unified Calendar Slice 2, graduated from Step 0 #13260): internal attendee and RSVP row for a calendar event (PRIMARY KEY (org_id, id), UNIQUE (org_id, event_id, user_id), composite FKs to calendar_event and tenant_member, apply_tenant_rls).
  'ludy_kernel.calendar_event_attendee': {
    make: (o) => {
      const start = new Date(Date.UTC(2030, 0, 1) + 3_600_000 * calendarHour++);
      const event = {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        starts_at: start.toISOString(),
        ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
        time_zone: 'Asia/Ho_Chi_Minh',
        title: 'RLS matrix event',
        created_by: o.owner,
      };
      return {
        setup: [{ table: 'ludy_kernel.calendar_event', values: event }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          event_id: event.id,
          user_id: o.owner,
          rsvp_status: 'pending',
          invited_by: o.owner,
        },
      };
    },
  },
  // What was written of a booking's calendar event to a member's connected calendar (#2124, C6b): one row per
  // (connection, event), under the same restrictive own-row policy as the connection, so the factory's rows belong to the
  // owner. Tenant roles update only its state columns (a column grant), so the update probes assign attempts to itself.
  'ludy_kernel.calendar_event_link': {
    update: { set: 'attempts = attempts' },
    make: (o) => {
      const connection = calendarConnectionRow(o);
      const start = new Date(Date.UTC(2030, 0, 1) + 3_600_000 * calendarHour++);
      const event = { org_id: o.id, id: randomUUID(), user_id: o.owner, starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 1_800_000).toISOString(), time_zone: 'Asia/Ho_Chi_Minh', title: 'RLS matrix event', created_by: o.owner };
      return {
        setup: [
          { table: 'ludy_kernel.calendar_connection', values: connection },
          { table: 'ludy_kernel.calendar_event', values: event },
        ],
        row: { org_id: o.id, id: randomUUID(), connection_id: connection.id, event_id: event.id, user_id: o.owner, external_id: `rlsmatrix${tag()}`, state: 'written', synced_hash: 'rls-matrix' },
      };
    },
  },
  // A channel a limited member may work on (#1081, moved from Social to the kernel by #2303): a member with rows is limited to
  // those channels, a member with none is not limited. The member is the org's owner, the one member the fixture has
  // (tenant roles cannot add members). One row per member and connection, so each row gets its own fresh connection.
  'ludy_kernel.channel_access': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), user_id: o.owner, channel_connection_id: connection.id, created_by: o.owner },
      };
    },
  },
  'ludy_kernel.channel_connection': { make: (o) => ({ row: channelConnectionRow(o) }) },
  // #542 (Email E5): a contact point of a party (kind email, value_norm not unique, source_trust, verified_at). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.contact_point': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), party_id: o.party, kind: 'email', value_norm: `cp-${tag()}@rls.test`, source_trust: 'user' },
    }),
  },
  // #8183 (Zalo OA share-info card, step 0): Decree 13 consent record and any pending phone/name/address suggestion for a Zalo OA share-info submission.
  // Inserted by the system context alone (verified Zalo OA webhook intake, never user sessions); read, updated (pending phone resolution), and deleted (contact erasure) through its conversation (same scope as conversation_note). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.contact_share_consent': {
    update: { set: 'updated_at = updated_at' },
    insertsBySystemOnly: 'only the system context (verified Zalo OA webhook intake) may insert a Decree 13 share-info consent record; user sessions may only resolve pending phone suggestions or erase on contact deletion (#8183)',
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'zalo_oa' };
      const identity = randomUUID();
      const thread = randomUUID();
      const zaloUserId = `zalo-u-${tag()}`;
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation_identity', values: { org_id: o.id, id: identity, provider: 'zalo_oa', account_scope: connection.external_account_id, external_user_id: zaloUserId, display_name: 'RLS Zalo user' } },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: zaloUserId, identity_id: identity, party_id: o.party } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          conversation_id: thread,
          identity_id: identity,
          channel_connection_id: connection.id,
          party_id: o.party,
          source: 'zalo_share_info',
          event_key: `zalo_submit:${tag()}`,
          purpose_text: 'Chia sẻ thông tin để shop giao hàng và chăm sóc',
          shared_at: '2026-12-12T00:00:00Z',
        },
      };
    },
  },
  // Definer-only machinery: the sealed token of a connection, one row per connection. The envelope is opaque bytes
  // here; only the vault in the worker opens a real one.
  // The conversation core (#2303, plan docs/plan/conversations.md section 5): a thread of comments or messages on a channel.
  // The factory's rows are comment threads, which the org's owner (the member context every probe enters as) reads and writes
  // whatever the channel limits; a private message is read only with kernel.conversation.direct.read, and the thread's own channel
  // and kind are copied onto its messages (composite foreign key), so every row below gets a fresh connection and thread.
  'ludy_kernel.conversation': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, kind: 'comment_thread', external_thread_id: `rls-${tag()}`, external_post_id: `post-${tag()}` },
      };
    },
  },
  // A customer's image of a message (CV5c, #2357): read by those who read its message (the thread's own rule), written, updated and deleted
  // by the system context alone (systemWritesOnly), so the owner's member context the probes enter as reads its row but its insert and
  // update are refused and its delete finds no row (the row policies). Its channel and kind are the message's (composite foreign key), so
  // every row gets a fresh connection, thread and message. The update probes assign a column of a pending row to itself.
  'ludy_kernel.conversation_attachment': {
    update: { set: 'fetch_attempts = fetch_attempts' },
    systemWritesOnly: 'only the system context writes an image (the intake and the worker), so a member context is refused',
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      const message = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: `rls-${tag()}` } },
          {
            table: 'ludy_kernel.conversation_message',
            values: { org_id: o.id, id: message, conversation_id: thread, channel_connection_id: connection.id, kind: 'direct', seq: 1, direction: 'in', external_message_id: `rls-${tag()}`, sent_at: '2026-11-02T03:00:00Z', author_kind: 'contact', body: 'RLS matrix image' },
          },
        ],
        row: { org_id: o.id, id: randomUUID(), message_id: message, channel_connection_id: connection.id, kind: 'direct', source_url: `https://cdn.zdn.vn/rls-${tag()}.png`, storage_key: `conversation/${o.id}/${hex64()}` },
      };
    },
  },
  // #12845 (Wave I1, graduated from Step 0 #12857): idempotent per-(org_id, action_kind, comment_external_id) log for FB/IG comment phone auto-hide and keyword private-reply actions plus hidden-phone lead follow-up queue (user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_kernel.conversation_comment_log': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'comment_thread', external_thread_id: `rls-${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          action_kind: 'auto_hide',
          comment_external_id: `cmt-${tag()}`,
          conversation_id: thread,
          channel_connection_id: connection.id,
          status: 'queued',
        },
      };
    },
  },
  // #12845 (Wave I1, graduated from Step 0 #12857): keyed-hash opt-out ledger for FB/IG comment-to-DM automation (no raw external user IDs; user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_kernel.conversation_comment_opt_out': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_connection_id: connection.id,
          external_user_id_hash: hex64(),
          reason: 'stop_request',
        },
      };
    },
  },
  // #12845 (Wave I1, graduated from Step 0 #12857): org-scoped deterministic owner-approved fixed keyword comment-to-DM rules (user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_kernel.conversation_comment_rule': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `Comment rule ${tag()}`,
        priority: 100,
        enabled: 'false',
        match_mode: 'contains',
        keywords: '{ib,"gia"}',
        reply_text: 'Cam on ban da binh luan. Shop gui thong tin chi tiet trong tin nhan nhe.',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // #12845 (Wave I1, graduated from Step 0 #12857): org-scoped tainted Dy weekly uncaptured high-intent comment rule suggestions awaiting owner/admin approval (user, system, or whole-org mcp_company read; owner/admin or system write).
  'ludy_kernel.conversation_comment_suggestion': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        coworker: 'dy',
        source: 'deterministic',
        cluster_key: `cluster-${tag()}`,
        title: `Comment intent ${tag()}`,
        sample_count: 3,
        keywords: '{ib,"gia"}',
        match_mode: 'contains',
        draft_reply_text: 'Shop gui bang gia chi tiet qua tin nhan cho ban nhe.',
        tainted: 'true',
        status: 'pending',
        window_start: '2026-12-01T00:00:00Z',
        window_end: '2026-12-08T00:00:00Z',
      },
    }),
  },
  // The "you are replying" marker of a thread (CV3, #2306): who is typing a reply, for 60 seconds, read by those who read the thread (its own rule) and
  // written by a member who may write it, in their own name (the owner the member-context probes enter as). One per thread and member (a unique key), so
  // every row gets a fresh connection and thread. Its channel and kind are the thread's (composite foreign key). The update probes assign a column to itself.
  'ludy_kernel.conversation_composing': {
    update: { set: 'expires_at = expires_at' },
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: `rls-${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), conversation_id: thread, channel_connection_id: connection.id, kind: 'direct', user_id: o.owner, expires_at: '2031-01-01T00:00:00Z' },
      };
    },
  },
  // Vy's reply draft of a thread (CV8, #2310): read by those who read the thread (its own rule), asked for by a member (a row requested, no text,
  // in their own name: the owner the member-context probes enter as) and written by the system (the text, the move to live), which the guard
  // trigger holds each to. The factory's row is such a request, so the member's own-org insert and update controls pass, and the update probes
  // assign a column to itself. Its channel and kind are the thread's (composite foreign key), so every row gets a fresh connection and thread.
  'ludy_kernel.conversation_draft': {
    update: { set: 'state = state' },
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: `rls-${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), conversation_id: thread, channel_connection_id: connection.id, kind: 'direct', basis_seq: 1, source: 'asked', requested_by: o.owner },
      };
    },
  },
  // #12306 (Wave E4, Step 0): per-conversation/rule FAQ auto-reply firing log for 24h per-rule and global cooldown guards (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.conversation_faq_hit': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      const ruleId = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: `rls-${tag()}` } },
          {
            table: 'ludy_kernel.conversation_faq_rule',
            values: {
              org_id: o.id,
              id: ruleId,
              name: `FAQ rule ${tag()}`,
              priority: 100,
              enabled: 'false',
              match_mode: 'contains',
              keywords: '{gia}',
              reply_text: 'Shop se gui bang gia ngay.',
              created_by: o.owner,
              updated_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          conversation_id: thread,
          rule_id: ruleId,
        },
      };
    },
  },
  // #12306 (Wave E4, Step 0): org-scoped deterministic owner-approved fixed FAQ auto-reply rules (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.conversation_faq_rule': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `FAQ rule ${tag()}`,
        priority: 100,
        enabled: 'false',
        match_mode: 'contains',
        keywords: '{gia,"bao nhieu"}',
        reply_text: 'Cam on ban da nhan tin. Shop se gui bang gia ngay.',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // #12306 (Wave E4, Step 0): org-scoped tainted Uy/Dy weekly repeated-question FAQ suggestions awaiting owner/admin review (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.conversation_faq_suggestion': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        coworker: 'uy',
        source: 'deterministic',
        cluster_key: `cluster-${tag()}`,
        title: `Repeated question ${tag()}`,
        sample_count: 3,
        keywords: '{"phi ship","giao hang"}',
        match_mode: 'contains',
        draft_reply_text: 'Phi giao hang noi thanh tu 20.000d.',
        tainted: 'true',
        status: 'pending',
        window_start: '2026-12-01T00:00:00Z',
        window_end: '2026-12-08T00:00:00Z',
      },
    }),
  },
  // Who wrote: the platform's id for the person, once per provider; a party is linked by a person, never by the intake.
  'ludy_kernel.conversation_identity': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), provider: 'sandbox', external_user_id: `rls-${tag()}`, display_name: 'RLS matrix commenter' } }),
  },
  // A message of a thread: its channel and kind are the thread's, and its place (seq) and platform id are unique per
  // thread and connection, so each row has a thread of its own.
  'ludy_kernel.conversation_message': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'comment_thread', external_thread_id: `rls-${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          conversation_id: thread,
          channel_connection_id: connection.id,
          kind: 'comment_thread',
          seq: 1,
          direction: 'in',
          external_message_id: `rls-${tag()}`,
          sent_at: '2026-11-01T03:00:00Z',
          author_kind: 'contact',
          body: 'RLS matrix comment',
        },
      };
    },
  },
  // An internal note on a thread, never sent.
  'ludy_kernel.conversation_note': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'comment_thread', external_thread_id: `rls-${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), conversation_id: thread, author_user_id: o.owner, body: 'RLS matrix note' },
      };
    },
  },
  // #13812 (graduated from Step 0 #13839): staged outbound reply media/PDF uploads bound to one conversation and uploader before send.
  // Raw table INSERT/UPDATE/DELETE are revoked from ludy_tenant; API writes go exclusively through 3 sealed-context
  // SECURITY DEFINER helpers (conversation_outbound_staging_insert, conversation_outbound_staging_delete,
  // conversation_outbound_attachment_attach) requiring ctx_actor_type = 'user' and conversation_access(..., true),
  // plus worker sweep in system context (#13812). Dedicated tests cover non-uploader member, lost access, MCP, and org-chart agents.
  'ludy_kernel.conversation_outbound_staging': {
    systemWritesOnly: 'raw writes revoked from ludy_tenant; mutations go through sealed-context SECURITY DEFINER helpers or worker sweep',
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'direct', external_thread_id: `rls-${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          conversation_id: thread,
          channel_connection_id: connection.id,
          kind: 'direct',
          uploaded_by: o.owner,
          media_kind: 'image',
          storage_key: `conversation/${o.id}/${hex64()}`,
          generation: `content:${hex64()}`,
          sha256: hex64(),
          content_type: 'image/png',
          size_bytes: 128,
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      };
    },
  },
  // A member's read mark on a thread: one per member and thread, the member being the org's owner.
  'ludy_kernel.conversation_read': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const thread = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_kernel.conversation', values: { org_id: o.id, id: thread, channel_connection_id: connection.id, kind: 'comment_thread', external_thread_id: `rls-${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), conversation_id: thread, user_id: o.owner },
      };
    },
  },
  // #12124 (Wave D4): org-scoped deterministic round-robin cursor for Inbox smart routing (user/system read; owner/admin or system write).
  'ludy_kernel.conversation_routing_cursor': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        key: `rule:${tag()}`,
        last_user_id: o.owner,
      },
    }),
  },
  // #12124 (Wave D4): org-scoped deterministic Inbox smart routing rules (user/system read; owner/admin or system write).
  'ludy_kernel.conversation_routing_rule': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `Routing rule ${tag()}`,
        priority: 100,
        enabled: 'true',
        assign_mode: 'round_robin',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // The org's one row of conversation settings (CV6, #2305): how long a thread is kept after its last message. Org-wide, so no entity.
  // Tenant roles update the retention and who set it only (a column grant), so the update probes assign the retention to itself.
  'ludy_kernel.conversation_setting': {
    update: { set: 'retention_months = retention_months' },
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command (conversations-retention.db.test.ts tests it)',
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID() } }),
  },
  // #7291 (step 0): the hand-off queue of gateway agents still to be ended once an org's entitlement row is purged: the gateway's agent id and the retry state. Definer-only, in MACHINERY (no login role grant); the
  // org's tenant row stays after a purge.
  'ludy_kernel.coworker_agent_end': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), external_agent_id: `agent-${randomUUID()}` } }),
  },
  // #7659 (step 0): the retry state of the org provisioning sweep: one row per org with a try count and the next try time. Definer-only, in MACHINERY (no login role grant).
  'ludy_kernel.coworker_provision_retry': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID() } }),
  },
  'ludy_kernel.credential': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, connection_id: connection.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #2582: one-time PKCE authorization codes for the Ludy extension. Definer-only, in MACHINERY.
  'ludy_kernel.extension_auth_code': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        code_hash: `\\x${hex64()}`,
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        user_id: o.owner,
        scopes: '{meetings}',
        device_name: 'Chrome on macOS',
        created_at: '2026-10-01T00:00:00Z',
        expires_at: '2026-10-01T00:05:00Z',
      },
    }),
  },
  // #2582: scoped extension tokens (one org, one member, 90 days, hashed). Definer-only, in MACHINERY.
  'ludy_kernel.extension_token': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        token_hash: `\\x${hex64()}`,
        device_name: 'Chrome on macOS',
        scopes: '{meetings}',
        created_at: '2026-10-01T00:00:00Z',
        expires_at: '2026-10-31T00:00:00Z',
        created_by: o.owner,
      },
    }),
  },
  // The ledger of visible calls to outside services (Social plan §3.4, S4): one row per call key. Tenant roles read,
  // insert and update its outcome columns, never delete; the guard trigger refuses any change once a call has its
  // outcome, so the update probes assign a column of a started call to itself.
  'ludy_kernel.external_call': {
    update: { set: 'calls = calls' },
    make: (o) => ({
      row: { org_id: o.id, key: `rls.matrix:${randomUUID()}`, module: 'social', target: 'sandbox', step: 'publish', retry_safety: 'reconcile_only' },
    }),
  },
  // #11758 (Step 0): human-approved external MCP write action proposal queue (user/system read & insert/update; DELETE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.external_mcp_action_proposal': {
    make: (o) => {
      const server = externalMcpServerRow(o);
      return {
        setup: [{ table: 'ludy_kernel.external_mcp_server', values: server }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          server_id: server.id,
          tool_name: `write_${tag()}`,
          arguments: '{}',
          summary: 'RLS matrix external MCP action proposal',
          tainted: 'true',
          status: 'pending',
          proposed_by: o.owner,
        },
      };
    },
    update: { set: 'updated_at = updated_at' },
  },
  // #11758 (Step 0): org-scoped external Remote MCP server registry (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.external_mcp_server': {
    make: (o) => ({ row: externalMcpServerRow(o) }),
  },
  // #11758 (Step 0): definer-only sealed CredentialBroker envelope per external MCP server (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.external_mcp_server_secret': {
    make: (o) => {
      const server = externalMcpServerRow(o);
      return {
        setup: [{ table: 'ludy_kernel.external_mcp_server', values: server }],
        row: { org_id: o.id, id: randomUUID(), server_id: server.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #11758 (Step 0): cached tool schemas per external MCP server with per-tool enable and access_mode classification (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.external_mcp_tool': {
    make: (o) => {
      const server = externalMcpServerRow(o);
      return {
        setup: [{ table: 'ludy_kernel.external_mcp_server', values: server }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          server_id: server.id,
          tool_name: `tool_${tag()}`,
          description: 'RLS matrix external MCP tool',
          input_schema: '{}',
          annotations: '{}',
          enabled: 'false',
          access_mode: 'approval_required',
        },
      };
    },
  },
  'ludy_kernel.extraction': { make: (o) => ({ row: { org_id: o.id, file_id: o.file, method: 'unsupported', status: 'failed' } }) },
  'ludy_kernel.file': {
    make: (o) => {
      const sha256 = hex64();
      return {
        row: { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'probe.xml', content_type: 'application/xml', size_bytes: 1, source: 'upload' },
      };
    },
  },
  // Staged upload grants (issue #109, ADR-0013): one row per presigned upload, used at most once. Created, expiry
  // and used times come from the database clock (a trigger), and the creator from the sealed context when a user
  // is in it. Tenant roles may update only used_at (a column grant), and only to claim an unused, unexpired grant
  // once, so the update probes claim (a no-op assignment would be refused by the guard trigger, not by RLS).
  'ludy_kernel.file_upload': {
    update: { set: 'used_at = pg_catalog.now()', where: 'used_at IS NULL' },
    make: (o) => ({ row: { org_id: o.id, staging_key: `staging/${hex64()}`, created_by: o.owner, max_bytes: 1 } }),
  },
  'ludy_kernel.idempotency_key': {
    make: (o) => ({ row: { org_id: o.id, actor_key: `user:${o.owner}`, key: randomUUID(), command: 'rls.matrix', request_sha256: hex64() } }),
  },
  'ludy_kernel.inbound_address': {
    // The ledger of inbound tokens. Login roles hold nothing on it; ludy_definer_tenant (inbound_rotate) holds
    // SELECT, INSERT and UPDATE (retired_at) only. An org has at most one active address, so the rows the matrix
    // adds are already retired. The guard trigger refuses every update except retiring an active row once, so
    // the update probes retire (a no-op assignment would be refused by the trigger, not by RLS): for org B that
    // must touch 0 rows, for org A it retires the active row. DELETE and TRUNCATE are refused by privilege before
    // the guard trigger runs.
    update: { set: 'retired_at = pg_catalog.now()', where: 'retired_at IS NULL' },
    make: (o) => ({
      row: { org_id: o.id, token: randomBytes(12).toString('hex'), created_at: '2026-10-01T00:00:00Z', retired_at: '2026-10-02T00:00:00Z' },
    }),
  },
  // How many messages to a retired inbound address were dropped (issue #139): one row per retired address,
  // definer-only machinery. The row points at a retired ledger row of the same org, added first.
  'ludy_kernel.inbound_drop': {
    make: (o) => {
      const address = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.inbound_address',
            values: { org_id: o.id, id: address, token: randomBytes(12).toString('hex'), created_at: '2026-10-01T00:00:00Z', retired_at: '2026-10-02T00:00:00Z' },
          },
        ],
        row: { org_id: o.id, address_id: address, dropped_count: 1 },
      };
    },
  },
  'ludy_kernel.inbound_message': { make: (o) => ({ row: { org_id: o.id, message_id: `<${randomUUID()}@rls.test>` } }) },
  // Inbox items the system raises (#1720), one open item per kind and key: work that failed its last retry. Only the
  // system context adds rows (a RESTRICTIVE insert policy refuses member contexts), so the own-org control, which also
  // runs in member contexts, is skipped. Tenant roles update only the dismissal columns and the detail (column grants;
  // a trigger keeps the detail to the system context), and only the system context deletes (#1747).
  'ludy_kernel.inbox_item': {
    noInsertControl: 'only the system context raises items (the worker taking a dead letter); a member context is refused',
    update: { set: 'dismissed_at = dismissed_at' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), kind: 'kernel.job.dead_lettered', dedupe_key: `rls-${tag()}` } }),
  },
  // One active switch per (org, scope, target), so every row stops its own agent id.
  'ludy_kernel.kill_switch': { make: (o) => ({ row: { org_id: o.id, scope: 'agent', target: randomUUID(), engaged_by: o.owner } }) },
  // A legal entity of the org (#1278): a branch beside the default entity every org gets with it (one default per org),
  // without a tax code (one per org).
  'ludy_kernel.legal_entity': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: 'RLS matrix branch', kind: 'branch', created_by: o.owner } }) },
  // Delivery events from the mail provider (Email plan §3.3, #539), append-only: one row per provider event, joined to
  // its mail in the same org. Only the system context adds rows (the worker recording a verified webhook or bounce
  // report; a trigger refuses member contexts), so the own-org control, which also runs in member contexts, is skipped.
  'ludy_kernel.mail_event': {
    noInsertControl: 'only the system context adds rows (the worker recording a provider event); a member context is refused',
    make: (o) => {
      const message = mailMessageRow(o);
      return {
        setup: [{ table: 'ludy_kernel.mail_message', values: message }],
        row: { org_id: o.id, message_id: message.id, provider: 'sandbox', provider_event_id: `rls-${randomUUID()}`, kind: 'delivered', occurred_at: '2026-10-20T00:00:00Z' },
      };
    },
  },
  // Outbound mail (Email plan §3.2, ADR-0034, #538): one row per mail to one recipient. Tenant roles read and insert,
  // update only the status columns, never delete; the guard keeps the identity columns fixed, so the update probes
  // assign the status to itself.
  'ludy_kernel.mail_message': {
    update: { set: 'status = status' },
    make: (o) => ({ row: mailMessageRow(o) }),
  },
  // The suppression list (Email plan §3.3, #538): keyed on the address hash, never deleted; lifting writes the lift
  // columns once, so the update probes assign lift_reason to itself on a live row.
  'ludy_kernel.mail_suppression': {
    update: { set: 'lift_reason = lift_reason' },
    make: (o) => ({ row: { org_id: o.id, to_hash: hex64(), scope: 'all', reason: 'manual' } }),
  },
  // #3173 (meetings integrations C1): a member's connection to a meeting platform, under the same own-row policy as a calendar connection; tenant roles update only the state columns (a column grant).
  'ludy_kernel.meeting_platform_connection': { update: { set: 'display_name = display_name' }, make: (o) => ({ row: meetingPlatformConnectionRow(o) }) },
  // Definer-only machinery: the sealed tokens of a meeting platform connection, keyed by the connection's id.
  'ludy_kernel.meeting_platform_credential': {
    make: (o) => {
      const connection = meetingPlatformConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.meeting_platform_connection', values: connection }],
        row: { org_id: o.id, id: connection.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // A recording a meeting platform offered, suggested to its member: read by that member alone and written by definers only (tenant roles have no insert, update or delete).
  'ludy_kernel.meeting_platform_recording': {
    make: (o) => {
      const connection = meetingPlatformConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.meeting_platform_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), connection_id: connection.id, user_id: o.owner, external_id: `rlsmatrix${tag()}`, started_at: new Date().toISOString() },
      };
    },
  },
  // A member's availability for the inbox (CV3, #2306): available or away, which decides whom a new conversation is told to. One row per member (a unique
  // key), the owner the member-context probes enter as, so the seed holds it already; every member reads it, a member writes their own through its command.
  'ludy_kernel.member_availability': {
    update: { set: 'status = status' },
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member writes their own, through its command (conversations-inbox.db.test.ts tests it)',
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, status: 'available' } }),
  },
  // A member's own Vy chat file and image attachment (#13114, Slice 1a Step 0): sealed to that member by a restrictive own_member_coworker_attachment policy (user context only),
  // with column-level UPDATE (attached_message_id, deleted_at) granted to ludy_tenant. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.member_coworker_attachment': {
    update: { set: 'attached_message_id = attached_message_id', blindSet: "attached_message_id = 'rls-blind-probe'" },
    make: (o) => {
      const threadId = randomUUID();
      const sha = hex64();
      return {
        setup: [
          {
            table: 'ludy_kernel.member_coworker_thread',
            values: {
              org_id: o.id,
              id: threadId,
              member_user_id: o.owner,
              coworker_key: 'gm',
              external_agent_id: 'ext-agent-1',
              external_session_id: `ext-sess-${tag()}`,
              title: 'RLS matrix attachment thread',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          thread_id: threadId,
          member_user_id: o.owner,
          coworker_key: 'gm',
          storage_key: `coworker/${o.id}/${sha}`,
          generation: '1',
          sha256: sha,
          filename: 'rls-matrix.pdf',
          content_type: 'application/pdf',
          size_bytes: 1024,
          extraction_kind: 'pdf_pages_text',
          extraction_status: 'ready',
          extracted_text: 'RLS matrix extracted text',
          expires_at: '2099-01-01T00:00:00Z',
        },
      };
    },
  },
  // A member's own external coworker chat thread (#5681, step 0): sealed to that member by a restrictive member_only policy (user context only).
  'ludy_kernel.member_coworker_thread': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        member_user_id: o.owner,
        coworker_key: 'gm',
        external_agent_id: 'ext-agent-1',
        external_session_id: `ext-sess-${tag()}`,
        title: 'RLS matrix thread',
      },
    }),
  },
  // A member's own Global Home layout preference (#4923, #4925): one row per member (UNIQUE (org_id, user_id)), under a restrictive
  // own-member policy (and system context); agents read and write none.
  'ludy_kernel.member_home_layout': {
    update: { set: 'layout_json = layout_json' },
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member writes their own through kernel.member.home_layout.save (home-layout.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        user_id: o.owner,
        layout_json: JSON.stringify({ v: 1, blocks: [{ id: 'teamwork_my_work', visible: true }] }),
      },
    }),
  },
  // Pending member invites (issue #35). An open invite per (org, email), so every row gets its own address. Token
  // hash and expiry take their defaults (an unusable random hash, seven days). Tenant roles may update only status,
  // revoked_at and revoked_by (a column grant), so the update probes write status, which the guard trigger allows
  // on a pending invite.
  'ludy_kernel.member_invite': {
    make: (o) => ({ row: { org_id: o.id, email: `invite-${tag()}@rls.test`, role: 'member', invited_by: o.owner } }),
  },
  // A member's own pinned AppRail sub-apps preference (#12196): one row per member (UNIQUE (org_id, user_id)), under a restrictive
  // own-member policy (and system context); agents read and write none.
  'ludy_kernel.member_nav_prefs': {
    update: { set: 'pinned_paths = pinned_paths' },
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member writes their own through kernel.member_nav_prefs.set (member-nav-prefs.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        user_id: o.owner,
        pinned_paths: '{"/$slug/tasks"}',
      },
    }),
  },
  // A permission one member holds or lacks beyond their role presets (ADR-0049 decision 10): written only by the audited command kernel.member.permission.set, so tenant roles write it through that command, not directly.
  'ludy_kernel.member_permission_override': {
    make: (o) => ({ row: { org_id: o.id, user_id: o.owner, permission: 'vy.use', allowed: 'false', set_by: o.owner } }),
  },
  // A member's own Vy topic channel (#13588): sealed to that member by a restrictive own_member_vy_channel policy (user context only),
  // with column-level UPDATE (name, scope_project_id, scope_app, archived_at, updated_at) granted to ludy_tenant.
  'ludy_kernel.member_vy_channel': {
    update: { set: 'name = name', blindSet: "name = 'rls-blind-probe'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        member_user_id: o.owner,
        name: `RLS matrix channel ${tag()}`,
      },
    }),
  },
  // What Vy keeps about one member (ADR-0049 decision 3): an entry the member made or confirmed, sealed to that member by a restrictive policy.
  'ludy_kernel.member_vy_memory': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), member_user_id: o.owner, body: 'RLS matrix memory' } }),
  },
  // One Vy run's result for one member (ADR-0049 decision 3), with the run it came from. The run is an ordinary agent run as the matrix seeds it (as the superuser, the binding policies of a member's own agent do not apply); the result is the owner's, the user every member-context actor enters as.
  'ludy_kernel.member_vy_result': {
    make: (o) => {
      // The run is the owner's own Vy run: a result is bound to a member_vy agent of the same member (trigger member_vy_result_bind).
      // One agent per member, so the control insert that builds the row again reuses the first agent of the org.
      const first = !vyAgentOf.has(o.id);
      const agent = vyAgentOf.get(o.id) ?? { ...agentRow(o), template_key: 'kernel.member_vy', display_name: 'Vy', kind: 'member_vy', member_user_id: o.owner };
      vyAgentOf.set(o.id, agent);
      const run = randomUUID();
      return {
        setup: [
          ...(first ? [{ table: 'ludy_kernel.agent', values: agent, unguarded: true }] : []),
          {
            table: 'ludy_kernel.ai_run',
            unguarded: true,
            values: { org_id: o.id, id: run, agent_id: agent.id, module: 'notes', status: 'succeeded', started_at: '2026-10-01T00:00:00Z', expires_at: '2026-10-01T00:15:00Z', finished_at: '2026-10-01T00:10:00Z', ...AI_RUN_FEATURE },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          member_user_id: o.owner,
          run_id: run,
          feature: 'notes.summary',
          subject_type: 'note',
          subject_id: randomUUID(),
          status: 'ready',
          body: 'RLS matrix result',
          tainted: 'true',
          private_read: 'true',
          // Relative to now, with created_at left to its default: the 31-day cap counts from the earlier of the two.
          expires_at: new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString(),
        },
      };
    },
  },
  // #4883 (mobile native push): a member's own APNs/FCM registration bound to their signed-in session_id, under a restrictive policy like push_subscription.
  // One row per session/token; the device token is sensitive and never returned by member queries or audit rows.
  'ludy_kernel.native_push_device': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        session_id: randomUUID(),
        platform: 'fcm',
        token: `fcm-rls-matrix-${randomUUID()}`,
        label: 'Pixel',
      },
    }),
  },
  // #4883 (mobile native push): worker-only delivery ledger tracking notifications already handed to QUEUES.nativePush; definer-only MACHINERY (zero login role grants).
  'ludy_kernel.native_push_sent': {
    make: (o) => {
      const notification = { org_id: o.id, id: randomUUID(), user_id: o.owner, kind: 'kernel.conversation_new', dedupe_key: `rls-np-${tag()}` };
      return {
        setup: [{ table: 'ludy_kernel.notification', values: notification }],
        row: { org_id: o.id, notification_id: notification.id },
      };
    },
  },
  // A notification for one member (#671), the kernel's own for every module (a finance proposal to approve, a file
  // that failed to read). A restrictive policy shows each member only their own; the factory's rows belong to the
  // owner, the user every member-context actor enters as. Members change only read_at.
  'ludy_kernel.notification': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, kind: 'kernel.rls_matrix', dedupe_key: `rls-${tag()}` } }),
  },
  // A kind of notification a member turned off (#671), under the same restrictive policy; a kind of its own per row.
  'ludy_kernel.notification_mute': { make: (o) => ({ row: { org_id: o.id, user_id: o.owner, kind: `kernel.rls_${tag()}` } }) },
  // Gapless numbering (ADR-0021 §2, #1401): the counter of a series, the numbers it gave out (append-only), the voids
  // of numbers (append-only, one per number), and the reset policy of a document type.
  'ludy_kernel.number_allocation': {
    make: (o) => {
      const series = numberSeriesRow(o);
      return { setup: [{ table: 'ludy_kernel.number_series', values: series }], row: numberAllocationRow(o, series.id) };
    },
  },
  'ludy_kernel.number_series': { make: (o) => ({ row: numberSeriesRow(o) }) },
  'ludy_kernel.number_series_policy': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), doc_type: `rls_${tag()}`, reset: 'never', updated_by: o.owner } }),
  },
  'ludy_kernel.number_void': {
    make: (o) => {
      const series = numberSeriesRow(o);
      const allocation = numberAllocationRow(o, series.id);
      return {
        setup: [
          { table: 'ludy_kernel.number_series', values: series },
          { table: 'ludy_kernel.number_allocation', values: allocation },
        ],
        row: { org_id: o.id, id: randomUUID(), allocation_id: allocation.id, reason: 'RLS matrix void', voided_by: o.owner },
      };
    },
  },
  // Definer-only machinery (Social plan §3.5, S6): one single-use OAuth state per connect attempt, holding the hash of
  // the state parameter and the PKCE verifier; only the start and callback definers touch it.
  'ludy_kernel.oauth_state': {
    make: (o) => ({ row: { org_id: o.id, user_id: o.owner, provider: 'sandbox', state_hash: `sha256:${hex64()}`, expires_at: '2099-01-01T00:00:00Z' } }),
  },
  // Per-org external coworker entitlement (#5681, step 0): one row per (org_id, coworker_key); written via provisioning and entitlement commands.
  'ludy_kernel.org_coworker_entitlement': {
    noInsertControl: 'one row per (org_id, coworker_key) (UNIQUE (org_id, coworker_key)); written through org provisioning and entitlement commands',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        coworker_key: 'gm',
        status: 'active',
        external_agent_id: 'ext-agent-1',
        external_grant_id: 'ext-grant-1',
        updated_by: o.owner,
      },
    }),
  },
  // #8035 (ADR-0068 Step 0, Refs #8026): immutable external OIDC organization binding per org
  // (PRIMARY KEY (org_id, id), UNIQUE (external_issuer, external_org_id), apply_tenant_rls). Lands before its table (PENDING_TABLES).
  'ludy_kernel.org_external_link': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        external_issuer: 'https://idp.example.test',
        external_org_id: `ext-org-${tag()}`,
        external_slug: `ext-slug-${tag()}`,
        status: 'active',
        last_synced_at: '2026-12-11T00:00:00Z',
      },
    }),
  },
  // Short-TTL per-admit upload byte reservation for concurrent commercial storage quota enforcement (#12738 Slice 1E).
  'ludy_kernel.org_storage_reservation': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        size_bytes: '1024',
        expires_at: '2027-07-01T00:00:00Z',
      },
    }),
  },
  // What an org used of its daily abuse limits (#675), recorded by the worker: append-only, tenants read and insert.
  'ludy_kernel.org_usage': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), metric: 'inbound_emails', amount: '1' } }) },
  'ludy_kernel.outbox_archive': {
    make: (o) => ({ row: { org_id: o.id, day: '2020-01-01', object_key: `outbox/v1/${o.id}/2020-01-01.jsonl`, sha256: 'a'.repeat(64), row_count: 1 } }),
  },
  'ludy_kernel.outbox_event': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), type: 'rls.matrix', payload: '{}' } }) },
  // #3310 (ADR-0053, C3b): an event that waits while its app is off; definer-only machinery.
  'ludy_kernel.outbox_held': { make: (o) => ({ row: { org_id: o.id, event_id: randomUUID(), module: 'social' } }) },
  'ludy_kernel.outbox_pending': { make: (o) => ({ row: { org_id: o.id, event_id: randomUUID() } }) },
  // #11699 (Accounting Partner Connect Slice 1, ADR-0070): legal-entity-scoped OAuth 2.1 partner grants with optional expiry and instant revoke (tenant RLS via apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.partner_grant': {
    update: { set: 'client_name = client_name', blindSet: "client_name = 'Updated Accounting Partner'" },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        oauth_grant_id: `partner-oauth-${randomUUID()}`,
        client_id: `partner-client-${randomUUID()}`,
        client_name: 'Example Accounting Partner',
        consented_by: o.owner,
        scopes: '{finance:partner:read}',
        expires_at: '2027-06-30T00:00:00Z',
      },
    }),
  },
  'ludy_kernel.party': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: 'RLS matrix party' } }) },
  'ludy_kernel.proposal': {
    make: (o) => ({ row: { org_id: o.id, kind: 'rls.matrix', command: 'rls.matrix', status: 'rejected', title: 'RLS matrix', payload: '{}' } }),
  },
  // #676: per-org reminder and escalation settings for pending proposals (one row per org).
  'ludy_kernel.proposal_policy': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), remind_after_days: 3, escalate_after_days: 7, updated_by: o.owner } }) },
  // A member's browser push subscription on one device, for every kernel notification of a pushed kind (generic web push, #3736, step 1 of 2: its factory landed before the table; the table's migration is step 2).
  // It is Social's `push_subscription` (#1238) moved to the kernel: under a restrictive policy like the mutes, each member sees and changes only their own. One endpoint per member, so every row gets its own; the keys are a P-256
  // point and a 16-byte secret, base64url.
  'ludy_kernel.push_subscription': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        endpoint: `https://push.example.com/rls-${tag()}`,
        p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
        user_agent: 'RLS matrix',
      },
    }),
  },
  // #1280 part 3b: an org-wide record (a party) linked to a legal entity, so a member limited to that entity sees it.
  // The link names an entity of its own org, made in the same transaction.
  'ludy_kernel.record_le': {
    make: (o) => {
      const entity = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.legal_entity', values: { org_id: o.id, id: entity, name: 'RLS matrix linked branch', kind: 'branch', created_by: o.owner } }],
        row: { org_id: o.id, id: randomUUID(), record_type: 'kernel.party', record_id: o.party, legal_entity_id: entity, created_by: o.owner },
      };
    },
  },
  // Refusals counted per org, window, actor and (command, code) (issue #162). Definer-only machinery: no role but
  // the owner holds a privilege on it. A random code keeps every row its own key.
  'ludy_kernel.refusal_tally': {
    make: (o) => ({
      row: { org_id: o.id, window_start: '2026-10-01T00:00:00Z', actor_key: `user:${o.owner}`, command: 'rls.matrix', code: `RLS_${tag()}` },
    }),
  },
  // Who holds which built-in role (issue #1279): tenant roles only read it; two owner-only definers write it. The seeded
  // row gives the org's owner the chief accountant role for the whole org (no legal entity).
  'ludy_kernel.role_assignment': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, role_key: 'finance.chief_accountant', granted_by: o.owner } }),
  },
  // An org's saved reply (CV8, #2310): the org's own text, written by owners, admins and members (the owner the probes enter as) and the system.
  'ludy_kernel.saved_reply': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), title: `rls-${tag()}`, body: 'RLS matrix saved reply' } }),
  },
  // A member's saved view of a list (#2227): a name, the filter conditions and sort it applies, private or shared with the
  // org, under restrictive policies that show a private view to its owner alone, as ludy_social.saved_view does; the
  // factory's rows belong to the owner, the user every member-context actor enters as. One name per member and scope, so
  // every row gets its own.
  'ludy_kernel.saved_view': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, scope: 'crm.deal', name: `rls-${tag()}`, filters: '{"v":1,"all":[]}' } }),
  },
  // #2640: the wrapped data key of a subject (ADR-0017 section 2), the first of which is a payroll employee's. Written and read by definers alone, so no role may touch it.
  'ludy_kernel.subject_key': {
    make: (o) => ({ setup: [], row: { org_id: o.id, id: randomUUID(), ref: `employee:${randomUUID()}`, key_id: 'rls-matrix', wrapped_key: `\\x${'00'.repeat(60)}` } }),
  },
  'ludy_kernel.task': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), title: 'RLS matrix task', source: 'human', created_by_type: 'user' } }),
  },
  'ludy_kernel.task_comment': {
    make: (o) => {
      const task = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.task', values: { org_id: o.id, id: task, title: 'RLS matrix task', source: 'human', created_by_type: 'user' } }],
        row: { org_id: o.id, task_id: task, body: 'RLS matrix', author_type: 'user' },
      };
    },
  },
  // Cached tax-code lookup entry per org (#4988), storing hit/not-found expiry and never household records.
  'ludy_kernel.tax_lookup_cache': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        tax_code: String(100_000_000 + taxLookupCodeSeq++).padStart(10, '0'),
        found: 'true',
        name: 'RLS matrix company',
        address: 'RLS matrix address',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
    }),
  },
  // A tax obligation of the org's calendar marked done for a period (#921), one per obligation and period.
  'ludy_kernel.tax_obligation_done': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), obligation: 'license_fee', period: String(taxObligationYear++), done_by: o.owner } }),
  },
  // #921: which tax obligations apply to the org, its PIT filing frequency and fiscal year end (one row per org).
  'ludy_kernel.tax_profile': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), pit_filing_period: 'month', fiscal_year_end_month: 12, obligations: '{vat_return}', updated_by: o.owner } }),
  },
  'ludy_kernel.tenant': {
    seed: false,
    noInsertControl: 'the only tenant row an actor may write is its own org, which already exists',
    make: (o) => ({ row: { org_id: o.id, slug: `rls-${tag()}`, name: 'RLS matrix', created_by: o.owner } }),
  },
  'ludy_kernel.tenant_member': { make: (o) => ({ row: { org_id: o.id, user_id: o.freshUser(), role: 'member' } }) },
  // An item kept for an org's next daily budget (#675): append-only, tenants read and insert.
  // A member's opt-in to the daily brief by email (#2406): one row per member, shown to its owner alone, like notification mail-off.
  'ludy_kernel.today_mail': {
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member inserts their own, through its command (today-mail.db.test.ts tests it)',
    updatesBySystemOnly: 'only the system context writes the day of the last mail; a member context updates no row',
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner } }),
  },
  'ludy_kernel.usage_deferral': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), metric: 'extraction_pages', subject_type: 'file', subject_id: randomUUID(), retry_at: '2099-01-01T00:00:00Z' } }),
  },
  // #13278 (Vy Workspace v2 Slice 2, Step 0 #13281 -> Step 1): structured activity timeline steps linked to task/proposal/external_mcp_action (PRIMARY KEY (org_id, id), apply_tenant_rls + restrictive parent-visibility policy).
  'ludy_kernel.vy_activity_step': {
    update: { set: 'status = status', blindSet: "status = 'done'" },
    make: (o) => {
      const taskId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.task', values: { org_id: o.id, id: taskId, title: 'RLS matrix task', source: 'human', created_by_type: 'user' } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          subject_type: 'task',
          subject_id: taskId,
          step_order: 1,
          kind: 'started',
          status: 'done',
          coworker_key: 'gm',
          actor_type: 'user',
          actor_id: o.owner,
          summary: 'RLS matrix activity step',
          detail: '{}',
          occurred_at: '2026-12-27T00:00:00Z',
        },
      };
    },
  },
  // #13385 (Vy Routines Slice 1 Step 0, Refs #13366): recurring Vy routine definitions with fail-closed owner/admin/owner_user_id + le_scope restrictive RLS. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.vy_routine': {
    update: { set: 'status = status', blindSet: "status = 'active'" },
    make: (o) => ({ row: vyRoutineRow(o) }),
  },
  // #13385 (Vy Routines Slice 1 Step 0, Refs #13366): scheduled and manual execution runs of a Vy routine with parent-visibility and private_read restrictive RLS. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.vy_routine_run': {
    update: { set: 'status = status', blindSet: "status = 'completed'" },
    make: (o) => {
      const routine = vyRoutineRow(o);
      return {
        setup: [{ table: 'ludy_kernel.vy_routine', values: routine }],
        row: vyRoutineRunRow(o, routine.id),
      };
    },
  },
  // #13385 (Vy Routines Slice 1 Step 0, Refs #13366): link rows grouping R2/R3 proposals created by a Vy routine run with dual-parent restrictive RLS. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.vy_routine_run_proposal': {
    update: { set: 'coworker_key = coworker_key', blindSet: "coworker_key = 'gm'" },
    make: (o) => {
      const routine = vyRoutineRow(o);
      const run = vyRoutineRunRow(o, routine.id);
      const proposalId = randomUUID();
      return {
        setup: [
          { table: 'ludy_kernel.vy_routine', values: routine },
          { table: 'ludy_kernel.vy_routine_run', values: run },
          {
            table: 'ludy_kernel.proposal',
            values: { org_id: o.id, id: proposalId, kind: 'rls.matrix', command: 'rls.matrix', status: 'rejected', title: 'RLS matrix', payload: '{}' },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          routine_run_id: run.id,
          proposal_id: proposalId,
          coworker_key: 'gm',
        },
      };
    },
  },
  // #12307 (Wave E5, Step 0): definer-only website live chat visitor sessions storing SHA-256 token hashes only (MACHINERY: RLS enabled, zero login role grants). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.web_chat_session': {
    make: (o) => {
      const widget = webChatWidgetRow(o);
      return {
        setup: [{ table: 'ludy_kernel.web_chat_widget', values: widget }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          widget_id: widget.id,
          token_sha256: hex64(),
          source_kind: 'external',
          status: 'active',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      };
    },
  },
  // #12307 (Wave E5, Step 0): per-org website live chat widget configuration (user/system read; owner/admin or system write; agent reads none). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.web_chat_widget': {
    make: (o) => ({ row: webChatWidgetRow(o) }),
  },
  // #8182 (Zalo OA follower broadcast, step 0): broadcast draft, approval, spend ledger and send state per Zalo OA. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.zalo_broadcast': {
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'zalo_oa', external_account_id: `rls-zalo-bc-${tag()}`, display_name: 'RLS Zalo OA', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_connection_id: conn,
          status: 'draft',
          body: 'RLS matrix Zalo broadcast draft',
          recency_days: 90,
          audience_count: 0,
          unit_cost_vnd: '0.00',
          estimated_cost_vnd: '0.00',
          origin: 'human',
          actor_origin: 'ui',
          tainted: 'false',
          revision: 1,
          created_by: o.owner,
          updated_by: o.owner,
        },
      };
    },
  },
  // #8182 (Zalo OA follower broadcast, step 0): per-OA unit price, monthly VND cap (default 0.00), cooldown and default recency window. Lands in PENDING_TABLES before its migration.
  'ludy_kernel.zalo_broadcast_config': {
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'zalo_oa', external_account_id: `rls-zalo-cfg-${tag()}`, display_name: 'RLS Zalo OA', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_connection_id: conn,
          enabled: 'false',
          unit_cost_vnd: '0.00',
          monthly_cap_vnd: '0.00',
          cooldown_days: 7,
          default_recency_days: 90,
          updated_by: o.owner,
        },
      };
    },
  },
  // #8182 (Zalo OA follower broadcast, step 0): keyed-hash follower unfollow and opt-out ledger (no raw Zalo user IDs). Lands in PENDING_TABLES before its migration.
  'ludy_kernel.zalo_broadcast_opt_out': {
    make: (o) => {
      const conn = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_kernel.channel_connection',
            values: { org_id: o.id, id: conn, provider: 'zalo_oa', external_account_id: `rls-zalo-opt-${tag()}`, display_name: 'RLS Zalo OA', status: 'active', connected_by: o.owner },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_connection_id: conn,
          external_user_id_hash: hex64(),
          reason: 'unfollow',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): mailbox folder metadata (inbox, sent, drafts, archive, spam, trash, custom). Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.folder': {
    update: { set: 'name = name' },
    make: (o) => {
      const mailboxId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          kind: 'inbox',
          name: 'Inbox',
          provider_folder_id: `folder-${tag()}`,
          sort_order: 0,
        },
      };
    },
  },
  // #13355 / #13495 (Ludy Mail Phase 2 Step 0b, ADR-0071): definer-only CredentialBroker-sealed 2048-bit RSA DKIM private key envelope per hosted custom domain (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its Slice 5b migration.
  'ludy_mail.hosted_dkim_key': {
    make: (o) => {
      const hostedDomainId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.hosted_domain',
            values: {
              org_id: o.id,
              id: hostedDomainId,
              domain: `rls-${tag()}.vn`,
              provisioning_provider: 'sandbox',
              status: 'pending',
              dkim_selector: 'ludy202612',
              dkim_public_key: 'A'.repeat(120),
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          hosted_domain_id: hostedDomainId,
          selector: 'ludy202612',
          key_id: 'rls-matrix',
          envelope: '\\x00',
        },
      };
    },
  },
  // #13355 / #13495 (Ludy Mail Phase 2 Step 0b, ADR-0071): custom domain for company-provisioned hosted mailboxes (PRIMARY KEY (org_id, id), apply_tenant_rls, RESTRICTIVE mcp_sealed_closed, member_vy_sealed_closed). Starts pending and unchecked; update probes assign updated_at to itself (matching ludy_email.sender_domain). Lands in PENDING_TABLES before its Slice 5b migration.
  'ludy_mail.hosted_domain': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      setup: [],
      row: {
        org_id: o.id,
        id: randomUUID(),
        domain: `rls-${tag()}.vn`,
        provisioning_provider: 'sandbox',
        status: 'pending',
        dkim_selector: 'ludy202612',
        dkim_public_key: 'A'.repeat(120),
      },
    }),
  },
  // #13943 (Step 0): per-folder IMAP duplicate UID aliases (mailbox reader SELECT, system sync worker writes only). Lands in PENDING_TABLES before its migration.
  'ludy_mail.imap_duplicate_uid': {
    insertsBySystemOnly: 'only the system mail sync worker records IMAP duplicate UID aliases; a user context is refused',
    updatesBySystemOnly: 'only the system mail sync worker updates IMAP duplicate UID aliases; a user context updates no row',
    update: { set: 'kept_uid = kept_uid' },
    make: (o) => {
      const mailboxId = randomUUID();
      const sentFolderId = randomUUID();
      const keptFolderId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
          {
            table: 'ludy_mail.folder',
            values: {
              org_id: o.id,
              id: sentFolderId,
              mailbox_id: mailboxId,
              kind: 'sent',
              name: 'Sent',
              provider_folder_id: `sent-${tag()}`,
              sort_order: 20,
            },
          },
          {
            table: 'ludy_mail.folder',
            values: {
              org_id: o.id,
              id: keptFolderId,
              mailbox_id: mailboxId,
              kind: 'sent',
              name: 'Sent Items',
              provider_folder_id: `sent-items-${tag()}`,
              sort_order: 21,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          folder_id: sentFolderId,
          duplicate_uid: 4,
          kept_folder_id: keptFolderId,
          kept_uid: 3,
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): connected private or shared mailbox account (PRIMARY KEY (org_id, id), RESTRICTIVE mailbox_visibility, mcp_sealed_closed, member_vy_sealed_closed). Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.mailbox_account': {
    update: { set: 'display_name = display_name' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        scope: 'private',
        owner_user_id: o.owner,
        provider: 'sandbox',
        email_address: `rls-${tag()}@mail.test`,
        display_name: 'RLS matrix mailbox',
        status: 'active',
      },
    }),
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): definer-only CredentialBroker-sealed OAuth/IMAP/SMTP credential envelope per mailbox (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.mailbox_credential': {
    make: (o) => {
      const mailboxId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          key_id: 'rls-matrix',
          envelope: '\\x00',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): explicit shared mailbox membership (manager, sender, viewer). Seeds a shared mailbox parent so private-mailbox owner-only triggers are never tripped. Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.mailbox_member': {
    update: { set: 'role = role' },
    make: (o) => {
      const mailboxId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'shared',
              provider: 'sandbox',
              email_address: `rls-shared-${tag()}@mail.test`,
              display_name: 'RLS matrix shared mailbox',
              status: 'active',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          user_id: o.owner,
          role: 'manager',
          added_by: o.owner,
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): synced or drafted email message (PRIMARY KEY (org_id, id), RESTRICTIVE mailbox_visibility, author_only draft isolation, mcp_sealed_closed, member_vy_sealed_closed). Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.message': {
    update: { set: 'subject = subject' },
    make: (o) => {
      const mailboxId = randomUUID();
      const folderId = randomUUID();
      const threadId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
          {
            table: 'ludy_mail.folder',
            values: {
              org_id: o.id,
              id: folderId,
              mailbox_id: mailboxId,
              kind: 'inbox',
              name: 'Inbox',
              provider_folder_id: `folder-${tag()}`,
              sort_order: 0,
            },
          },
          {
            table: 'ludy_mail.thread',
            values: {
              org_id: o.id,
              id: threadId,
              mailbox_id: mailboxId,
              provider_thread_id: `thr-${tag()}`,
              subject: 'RLS matrix thread',
              snippet: 'Preview snippet',
              last_message_at: '2026-12-28T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          thread_id: threadId,
          folder_id: folderId,
          provider_message_id: `msg-${tag()}`,
          direction: 'inbound',
          status: 'received',
          from_address: 'sender@example.com',
          to_addresses: '["owner@mail.test"]',
          subject: 'RLS matrix message',
          body_text: 'RLS matrix body',
          sent_at: '2026-12-28T00:00:00Z',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): email message attachment metadata pointing to mail/<org_id>/<sha256> BlobStore storage. Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.message_attachment': {
    make: (o) => {
      const mailboxId = randomUUID();
      const folderId = randomUUID();
      const threadId = randomUUID();
      const messageId = randomUUID();
      const sha = hex64();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
          {
            table: 'ludy_mail.folder',
            values: {
              org_id: o.id,
              id: folderId,
              mailbox_id: mailboxId,
              kind: 'inbox',
              name: 'Inbox',
              provider_folder_id: `folder-${tag()}`,
              sort_order: 0,
            },
          },
          {
            table: 'ludy_mail.thread',
            values: {
              org_id: o.id,
              id: threadId,
              mailbox_id: mailboxId,
              provider_thread_id: `thr-${tag()}`,
              subject: 'RLS matrix thread',
              snippet: 'Preview snippet',
              last_message_at: '2026-12-28T00:00:00Z',
            },
          },
          {
            table: 'ludy_mail.message',
            values: {
              org_id: o.id,
              id: messageId,
              mailbox_id: mailboxId,
              thread_id: threadId,
              folder_id: folderId,
              provider_message_id: `msg-${tag()}`,
              direction: 'inbound',
              status: 'received',
              from_address: 'sender@example.com',
              to_addresses: '["owner@mail.test"]',
              subject: 'RLS matrix message',
              body_text: 'RLS matrix body',
              sent_at: '2026-12-28T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          message_id: messageId,
          filename: 'rls-matrix.pdf',
          content_type: 'application/pdf',
          size_bytes: 128,
          sha256: sha,
          storage_key: `mail/${o.id}/${sha}`,
          is_inline: 'false',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): email conversation thread summary and metadata. Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.thread': {
    update: { set: 'subject = subject' },
    make: (o) => {
      const mailboxId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          provider_thread_id: `thr-${tag()}`,
          subject: 'RLS matrix thread',
          snippet: 'Preview snippet',
          last_message_at: '2026-12-28T00:00:00Z',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): thread-to-folder join table backing per-folder keyset pagination. Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.thread_folder': {
    update: { set: 'last_message_at = last_message_at' },
    make: (o) => {
      const mailboxId = randomUUID();
      const folderId = randomUUID();
      const threadId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
          {
            table: 'ludy_mail.folder',
            values: {
              org_id: o.id,
              id: folderId,
              mailbox_id: mailboxId,
              kind: 'inbox',
              name: 'Inbox',
              provider_folder_id: `folder-${tag()}`,
              sort_order: 0,
            },
          },
          {
            table: 'ludy_mail.thread',
            values: {
              org_id: o.id,
              id: threadId,
              mailbox_id: mailboxId,
              provider_thread_id: `thr-${tag()}`,
              subject: 'RLS matrix thread',
              snippet: 'Preview snippet',
              last_message_at: '2026-12-28T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          folder_id: folderId,
          thread_id: threadId,
          last_message_at: '2026-12-28T00:00:00Z',
        },
      };
    },
  },
  // #13355 / #13404 (Ludy Mail Step 0, ADR-0071): cross-app link from an email thread to Messenger, Teamwork task, CRM party/deal, or Finance document. Lands in PENDING_TABLES before its Slice 1 migration.
  'ludy_mail.thread_link': {
    make: (o) => {
      const mailboxId = randomUUID();
      const threadId = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_mail.mailbox_account',
            values: {
              org_id: o.id,
              id: mailboxId,
              scope: 'private',
              owner_user_id: o.owner,
              provider: 'sandbox',
              email_address: `rls-${tag()}@mail.test`,
              display_name: 'RLS matrix mailbox',
              status: 'active',
            },
          },
          {
            table: 'ludy_mail.thread',
            values: {
              org_id: o.id,
              id: threadId,
              mailbox_id: mailboxId,
              provider_thread_id: `thr-${tag()}`,
              subject: 'RLS matrix thread',
              snippet: 'Preview snippet',
              last_message_at: '2026-12-28T00:00:00Z',
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          mailbox_id: mailboxId,
          thread_id: threadId,
          target_kind: 'crm_party',
          target_id: o.party,
          created_by: o.owner,
        },
      };
    },
  },
  // #2575: an action item suggested from a meeting (ADR-0047 point 1, 8), a draft until published.
  'ludy_meetings.action_item': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          title: 'RLS matrix action item',
          who_drafted: 'Nguyễn Văn A',
          who_parsed: o.owner,
          when_drafted: 'Thứ sáu',
          when_parsed: '2026-11-13',
          transcript_seconds: 120,
          stage: 'draft',
          status: 'suggested',
          flags: '[]',
          tainted: 'true',
        },
      };
    },
  },
  // #2575: normalized 10-minute audio segment of a meeting (ADR-0047 point 1, 5).
  'ludy_meetings.audio_segment': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const media = meetingMediaFileRow(o, 'meeting_audio');
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_kernel.file', values: media },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          file_id: media.id,
          segment_order: 0,
          start_offset_seconds: 0,
          length_seconds: 600,
        },
      };
    },
  },
  // #6080 (L4b-2, ADR-0052): the session of a meeting bot for one meeting of its recorder, with the SHA-256 of its single-use grant (64 hex characters, never the grant) and an expiry. Definer-only, in MACHINERY.
  'ludy_meetings.bot_session': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          recorder_user_id: o.owner,
          platform: 'zoom',
          // The hash of a grant is unique (bot_session_grant_uq), and the matrix seeds several rows: each takes its own.
          grant_hash: randomBytes(32).toString('hex'),
          status: 'waiting',
          expires_at: '2099-01-01T00:00:00Z',
        },
      };
    },
  },
  // #3165 (meetings integrations B1): a member's own cached calendar meeting, written by one definer and read, linked and deleted by the member alone. Tenant roles may update only the link
  // column (a column grant), so the update probes assign it to itself.
  'ludy_meetings.calendar_agenda': {
    update: { set: 'meeting_id = meeting_id' },
    make: (o) => {
      const connection = calendarConnectionRow(o);
      const start = new Date(Date.UTC(2030, 0, 1) + 3_600_000 * calendarHour++);
      return {
        setup: [{ table: 'ludy_kernel.calendar_connection', values: connection }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          connection_id: connection.id,
          user_id: o.owner,
          external_id: `rlsmatrix${tag()}`,
          title: 'RLS matrix meeting',
          starts_at: start.toISOString(),
          ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
          time_zone: 'Asia/Ho_Chi_Minh',
        },
      };
    },
  },
  // #4123 (ADR-0055 slice 1): the record that a meeting is being captured right now, by which kind of client, since when and last heard from when. Read and updated (the heartbeat and the end)
  // by the recorder alone, like a live piece; its rows are written by one definer only (insert is refused to the tenant roles); tenant roles update only the three columns of the heartbeat (a column grant), so the update probes assign one to itself. Its factory lands before the table (step 1),
  // so PENDING_TABLES holds it until the migration of the next step.
  'ludy_meetings.capture_session': {
    update: { set: 'last_seen_at = last_seen_at' },
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, recorder_user_id: o.owner, kind: 'app' },
      };
    },
  },
  // #3168 (meetings integrations B4): an org's channel for minutes (a Slack or Teams webhook). Tenant data, no secret: every member reads it, owners and admins change it through the commands.
  'ludy_meetings.chat_channel': { make: (o) => ({ row: chatChannelRow(o) }) },
  // Definer-only machinery: the sealed address of a minutes channel, one row per channel. The envelope is opaque bytes here; only the worker opens a real one, for a queued post.
  'ludy_meetings.chat_channel_target': {
    make: (o) => {
      const channel = chatChannelRow(o);
      return {
        setup: [{ table: 'ludy_meetings.chat_channel', values: channel }],
        row: { org_id: o.id, channel_id: channel.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #3168: the recorder's log of one click to post minutes to a channel (ids, state, hashes; never the text). Written and read by the recorder alone; no tenant role updates it (the worker's definer does).
  'ludy_meetings.chat_post': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const channel = chatChannelRow(o);
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_meetings.chat_channel', values: channel },
        ],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, channel_id: channel.id, user_id: o.owner, facts_key: '0'.repeat(64), text_hash: '1'.repeat(64) },
      };
    },
  },
  // Definer-only machinery (#3168): the message of a queued post, one row per post, deleted when the post settles. The body is the exact shape chat_body_ok accepts.
  'ludy_meetings.chat_post_body': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const channel = chatChannelRow(o);
      const post = { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, channel_id: channel.id, user_id: o.owner, facts_key: '0'.repeat(64), text_hash: '1'.repeat(64) };
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_meetings.chat_channel', values: channel },
          { table: 'ludy_meetings.chat_post', values: post },
        ],
        row: { org_id: o.id, post_id: post.id, body: JSON.stringify({ v: 1, lang: 'vi', title: 'RLS matrix', day: '2030-01-01', summary: '', decisions: [], items: [], link: null }) },
      };
    },
  },
  // #4043 (meetings glossary): a term the org spells one way (a product, an acronym, jargon). Only an owner or admin reads and writes it (restrictive policies; the factory's owner is one), and a
  // recorder's run reads it through a definer. Its factory lands before the table (step 1 of 4), so PENDING_TABLES holds it until the migration of step 2. The term is letters only (a term may hold at most 4 digits) and unique per org.
  'ludy_meetings.glossary_term': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), term: `Glossary${Array.from(randomBytes(6), (b) => String.fromCharCode(97 + (b % 26))).join('')}`, created_by: o.owner },
    }),
  },
  // #3164 (meetings integrations A6): one delivery of a member's minutes webhook, here a ping whose body carries the ids of its own row and no meeting data. Definer-only, in MACHINERY.
  // It references the member's webhook of the same org.
  'ludy_meetings.hook_delivery': {
    make: (o) => {
      const hookId = randomUUID();
      const id = randomUUID();
      // A member has at most one webhook, and the member_hook factory's own row is the owner's: this delivery's webhook is another member's.
      const member = o.freshUser();
      return {
        setup: [
          { table: 'ludy_kernel.tenant_member', values: { org_id: o.id, user_id: member, role: 'member' } },
          {
            table: 'ludy_meetings.member_hook',
            values: { org_id: o.id, id: hookId, user_id: member, url: 'https://hooks.example.com/ludy-minutes', secret_sealed: '{"keyId":"k1","envelope":"AAAAAAAAAAAAAAAA"}', secret_hint: 'whk_00000000' },
          },
        ],
        row: {
          org_id: o.id,
          id,
          hook_id: hookId,
          type: 'ping',
          body: JSON.stringify({ id, type: 'ping', created_at: '2026-11-14T03:00:00.000Z', org: o.id, data: {} }),
        },
      };
    },
  },
  // #3109 (ADR-0052 L4a): one live piece of a recording, named by its ciphertext file row; read, written and deleted by the recorder alone.
  'ludy_meetings.live_chunk': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const media = meetingMediaFileRow(o, 'meeting_audio');
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_kernel.file', values: media },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          seq: 0,
          file_id: media.id,
          size_bytes: 100,
          length_seconds: 15,
        },
      };
    },
  },
  // #3110 (ADR-0052 L4a): one line of the live transcript preview of a meeting; read, written and deleted by the recorder alone.
  'ludy_meetings.live_line': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          seq: 0,
          start_seconds: 0,
          end_seconds: 15,
          text: 'rls-matrix',
        },
      };
    },
  },
  // #2575: wrapped data key for audio or video of a meeting (ADR-0047 point 1, 4). Definer-only, in MACHINERY.
  'ludy_meetings.media_key': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          key_id: 'rls-matrix',
          kind: 'audio',
          wrapped_key: `\\x${'00'.repeat(60)}`,
        },
      };
    },
  },
  // #2575: a meeting with its recorder, attendees-only by default (ADR-0047 point 1, 2).
  'ludy_meetings.meeting': {
    make: (o) => ({
      setup: [{ table: 'ludy_meetings.meeting', values: meetingsMeetingRow(o, 'org') }],
      row: meetingsMeetingRow(o, 'attendees'),
    }),
  },
  // #4991 (PM1 step 0): a member's own pre-meeting facts draft for an agenda event, booking, or meeting, bound to a contact.
  // Read, inserted, updated, and deleted by that member alone in a user context; worker system context and agent contexts read and write none.
  'ludy_meetings.meeting_brief_draft': {
    update: { set: 'body = body' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        target_kind: 'agenda',
        target_id: randomUUID(),
        party_id: o.party,
        body: 'RLS matrix meeting brief draft',
      },
    }),
  },
  // #3844 (meetings chapters): one chapter of a meeting's table of contents, a title and the second of the transcript line it starts at; a draft (born tainted when it comes from a run of the recorder's
  // Vy) that only the recorder reads, and a published row that the readers of the meeting read too. The table is in main now.
  'ludy_meetings.meeting_chapter': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, stage: 'draft', position: 1, title: 'RLS matrix chapter', start_seconds: 0, tainted: 'true' },
      };
    },
  },
  // #4819 (meetings highlights): a reader's or the recorder's mark on a transcript line or range, an anchor in seconds and who marked it, no text. Read by the meeting's readers and the recorder, inserted
  // by either for themselves and deleted by the author or the recorder, all in a user context (the org's owner is the recorder of the factory's meeting); the system context reads none. No UPDATE for a
  // login role. Its table landed in #4819 (step 2), which removed it from PENDING_TABLES.
  'ludy_meetings.meeting_highlight': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, created_by: o.owner, start_seconds: 0, end_seconds: 5 },
      };
    },
  },
  // #4955 (meeting labels): a short plain-text label the recorder puts on a meeting (at most 5 a meeting, 40 characters), so a business with no CRM can group its meetings. Read by the recorder and the
  // readers of the meeting, inserted and deleted by the recorder (the org's owner is the recorder of the factory's meeting), all in a user context; the system context reads none. No UPDATE for a login
  // role. Its factory lands before the table (PENDING_TABLES).
  'ludy_meetings.meeting_label': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, label: 'RLS matrix label', created_by: o.owner },
      };
    },
  },
  // #2587 (L1): a meeting's link to a deal (the CRM module is reached through ctx.query, so the deal id has no foreign key).
  'ludy_meetings.meeting_link': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          deal_id: randomUUID(),
          created_by: o.owner,
        },
      };
    },
  },
  // #3163 (meetings integrations A5): the recorder's own rough notes of a meeting (the org's owner is the recorder of the factory's meeting); read, written and deleted by the recorder
  // alone, so the system context reads none.
  'ludy_meetings.meeting_note': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, body: 'RLS matrix rough notes' },
      };
    },
  },
  // #2575: member attendee reader of a meeting (ADR-0047 point 1, 2).
  'ludy_meetings.meeting_reader': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          user_id: o.owner,
        },
      };
    },
  },
  // #2575: AI summary and decisions on a meeting (ADR-0047 point 1, 3).
  'ludy_meetings.meeting_result': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          summary: 'RLS matrix meeting summary',
          decisions: '["Quyết định 1"]',
          feature: 'meetings.summary',
          stage: 'draft',
          tainted: 'true',
        },
      };
    },
  },
  // #2575: optional kept video of a meeting (ADR-0047 point 1, 4, 7).
  'ludy_meetings.meeting_video': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const media = meetingMediaFileRow(o, 'meeting_video');
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_kernel.file', values: media },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          file_id: media.id,
          length_seconds: 1800,
          video_retention_date: '2026-11-11',
        },
      };
    },
  },
  // #3164 (meetings integrations A6): a member's own webhook for the minutes they publish (the org's owner is the member of the factory's row; at most one per member, so
  // the row's id has a default and (org_id, user_id) is unique). Definer-only, in MACHINERY.
  'ludy_meetings.member_hook': {
    make: (o) => ({
      setup: [],
      row: { org_id: o.id, user_id: o.owner, url: 'https://hooks.example.com/ludy-minutes', secret_sealed: '{"keyId":"k1","envelope":"AAAAAAAAAAAAAAAA"}', secret_hint: 'whk_00000000' },
    }),
  },
  // #5914 (Slice A, ADR-0063): id-only marker on an attendees-only meeting that published minutes were attached to HR (copy_id has no cross-module FK; cascades with its meeting).
  // Read and removed by the meeting's recorder, owners and admins in a user context alone (M6); worker system context and agent contexts read and write none. Lands in PENDING_TABLES before its migration.
  'ludy_meetings.minutes_hr_link': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          copy_id: randomUUID(),
          created_by: o.owner,
        },
      };
    },
  },
  // #4822 (step 0): a read-only link to the published minutes of a meeting for people outside the org. The token is stored only as a hash; the row cascades with its meeting.
  'ludy_meetings.minutes_link': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, token_sha256: hex64(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), created_by: o.owner },
      };
    },
  },
  // #3578 (meetings): a minutes template the org wrote. Every member of the org reads it; a RESTRICTIVE write policy lets an owner or admin write it (the factory's owner is one), and the
  // table grants no DELETE to a login role. Its factory landed before the table (#3625); the table is on main with the migration of #3578.
  'ludy_meetings.minutes_template': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), name: `RLS matrix template ${tag()}`, sections: JSON.stringify([{ key: 's1', title: 'Nội dung', hint: '' }]), created_by: o.owner },
    }),
  },
  // #4777 (bilingual minutes): the recorder's published second-language version of a meeting's minutes. Read by the meeting's readers and written and deleted by the recorder, both in a user
  // context (the org's owner is the recorder of the factory's meeting); the system context reads none (is_meeting_reader answers false for it). No UPDATE for a login role.
  'ludy_meetings.minutes_version': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          language: 'en',
          source_hash: 'b'.repeat(64),
          body: '[{"key":"summary","text":"RLS matrix version"}]',
          published_by: o.owner,
        },
      };
    },
  },
  // #5073 / #5080 (ADR-0049 #5108): short-lived 36h Vy briefing prep lines for opted-in members, readable in user and member_briefing contexts only;
  // worker system context and member_vy read none. Lands in PENDING_TABLES before its migration.
  'ludy_meetings.morning_brief_lines': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          user_id: o.owner,
          meeting_id: meeting.id,
          lines: JSON.stringify(['RLS matrix briefing prep line']),
          expires_at: new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString(),
        },
      };
    },
  },
  // #3955 (part B): a member's own opt-in to the morning notice of the day's meetings (a time of day, their zone and language), one row per member, read, written and deleted by that member alone, so the
  // system context reads none.
  'ludy_meetings.morning_notice': {
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member inserts their own, through meetings.morning.set (meetings-morning.db.test.ts tests it)',
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), user_id: o.owner, send_minute: 420, time_zone: 'Asia/Ho_Chi_Minh', language: 'vi' },
    }),
  },
  // #6239 (Step 2): per-meeting link from a meeting to the manual calendar block added by its recorder. Read, inserted and deleted by the meeting's recorder alone in a user context;
  // UPDATE revoked from ludy_tenant; system and agent contexts read none. Its table landed in #6239 (step 2), which removed it from PENDING_TABLES.
  'ludy_meetings.next_meeting_block': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      const start = new Date(Date.UTC(2030, 0, 1) + 3_600_000 * calendarHour++);
      const event = {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        starts_at: start.toISOString(),
        ends_at: new Date(start.getTime() + 1_800_000).toISOString(),
        time_zone: 'Asia/Ho_Chi_Minh',
        title: 'Họp tiếp',
        created_by: o.owner,
      };
      return {
        setup: [
          { table: 'ludy_meetings.meeting', values: meeting },
          { table: 'ludy_kernel.calendar_event', values: event },
        ],
        row: { org_id: o.id, id: randomUUID(), meeting_id: meeting.id, calendar_event_id: event.id, user_id: o.owner, language: 'vi' },
      };
    },
  },
  // #6178 (sample meeting on first use): per-member write-once dismissal marker, one row per member. Read and inserted by that member alone in a user context; UPDATE and DELETE revoked from ludy_tenant; system and agent contexts read none. Its table landed in #6178 (step 2), which removed it from PENDING_TABLES.
  'ludy_meetings.sample_dismissal': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), user_id: o.owner },
    }),
    noInsertControl: "one row per member (UNIQUE (org_id, user_id)) and the own-row policy admits only the acting member's own user id, so the seed already holds the owner's row and a second insert as that member would be a duplicate; insert, idempotency, UPDATE/DELETE refusal and viewer refusal are tested in meetings-sample.db.test.ts",
  },
  // #13619 (Epic #13392 Slice 3, Step 0, ADR-0049): short-lived 36h post-meeting summary email preview, readable in recorder user and member_briefing contexts only;
  // worker system context and member_vy read none. Lands in PENDING_TABLES before its migration.
  'ludy_meetings.summary_mail_preview': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          run_id: randomUUID(),
          recorder_user_id: o.owner,
          language: 'vi',
          include_internal_attendees: 'false',
          summary: 'RLS matrix post-meeting summary preview',
          decisions: JSON.stringify(['RLS matrix decision']),
          action_items: JSON.stringify([{ title: 'RLS matrix action item', who: '', when: '' }]),
          expires_at: new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString(),
        },
      };
    },
  },
  // #13619 (Epic #13392 Slice 3, Step 0): per-recorder opt-in to auto-email post-meeting summaries to internal org attendees, one row per member, read, written and deleted by that member alone;
  // worker system context and member_vy read none. Lands in PENDING_TABLES before its migration.
  'ludy_meetings.summary_mail_setting': {
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member inserts their own, through meetings.summary_mail.set',
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), user_id: o.owner, send_to_internal_attendees: 'false' },
    }),
  },
  // #4873 (meetings tracker alerts): a member's own opt-in to be told when a tracked keyword comes up in a meeting they may read, one row per member. Read, inserted and deleted by that member alone, all in a
  // user context; the system context and an agent context read none. No UPDATE for a login role. Its table landed in #4873 (step 2), which removed it from PENDING_TABLES.
  'ludy_meetings.tracker_alert': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), user_id: o.owner },
    }),
    noInsertControl: "one row per member (UNIQUE (org_id, user_id)) and the own-row policy admits only the acting member's own user id, so the seed already holds the owner's row and a second insert as that member would be a duplicate; the insert, the delete and a viewer's refusal are tested in meetings-tracker-alerts.db.test.ts",
  },
  // #4818 (meetings trackers): a keyword or phrase the org tracks across its meetings, at most 20 an org. Read by every member of the org and written and deleted by an owner or an admin (the factory's
  // owner is one), all in a user context; the system context reads none. No UPDATE for a login role. Its table landed in #4818 (step 2), which removed it from PENDING_TABLES.
  'ludy_meetings.tracker_term': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), term: `Tracker${Array.from(randomBytes(6), (b) => String.fromCharCode(97 + (b % 26))).join('')}`, created_by: o.owner },
    }),
  },
  // #2575: timestamped transcript segment of a meeting (ADR-0047 point 1, 3).
  'ludy_meetings.transcript_segment': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          start_seconds: 0,
          end_seconds: 10,
          speaker_label: 'Người nói 1',
          text: 'Xin chào',
          stage: 'draft',
        },
      };
    },
  },
  // #3184 (meetings integrations E1): the machine translation of a meeting's summary, private to the member who asked (the org's owner, who is the recorder of the factory's
  // meeting); read, written and deleted by that member alone, so the system context reads none.
  'ludy_meetings.translation': {
    make: (o) => {
      const meeting = meetingsMeetingRow(o);
      return {
        setup: [{ table: 'ludy_meetings.meeting', values: meeting }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          meeting_id: meeting.id,
          member_user_id: o.owner,
          kind: 'summary',
          target_language: 'en',
          source_stage: 'draft',
          source_hash: 'a'.repeat(64),
          body: '[{"text":"RLS matrix translation","state":"ok","warnings":[]}]',
          tainted: 'true',
        },
      };
    },
  },
  // #4967 (meetings weekly digest): a member's own opt-in to the weekly digest of their meetings (a time of day on Monday, their zone and language), one row per member, read, written and deleted by that member
  // alone, so the system context reads none. The member's own upsert (meetings.weekly.set) updates their row, guarded by the own-row policy (user_id = the member). Its table landed in #4967 (step 1), which removed it from PENDING_TABLES.
  'ludy_meetings.weekly_notice': {
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); a member inserts their own, through meetings.weekly.set (meetings-weekly.db.test.ts tests it)',
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), user_id: o.owner, send_minute: 480, time_zone: 'Asia/Ho_Chi_Minh', language: 'vi' },
    }),
  },
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): public/private/DM channel with optional object link.
  'ludy_messenger.channel': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner },
    }),
  },
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): channel membership row.
  'ludy_messenger.channel_member': {
    make: (o) => {
      const channelId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, role: 'owner', added_by: o.owner },
      };
    },
  },
  // #11757 (Messenger Pillar 2, step 0): definer-only incoming webhook storing SHA-256 hook key and token hashes.
  'ludy_messenger.incoming_webhook': {
    make: (o) => {
      const channelId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_id: channelId,
          name: `RLS App ${tag()}`,
          hook_key_sha256: hex64(),
          token_sha256: hex64(),
          token_hint: 'lmwh_00000000',
          created_by: o.owner,
        },
      };
    },
  },
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): channel or thread message with optional object link and inline approval card ref.
  'ludy_messenger.message': {
    make: (o) => {
      const channelId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
          { table: 'ludy_messenger.channel_member', values: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, role: 'owner', added_by: o.owner } },
        ],
        row: { org_id: o.id, id: randomUUID(), channel_id: channelId, sender_kind: 'user', author_user_id: o.owner, body: `RLS message ${tag()}` },
      };
    },
  },
  // #13802 (Slice 2 Step 0): isolated Messenger message/draft attachment with its own BlobStore namespace (messenger/<org_id>/<id>).
  'ludy_messenger.message_attachment': {
    make: (o) => {
      const channelId = randomUUID();
      const messageId = randomUUID();
      const attachmentId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
          { table: 'ludy_messenger.channel_member', values: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, role: 'owner', added_by: o.owner } },
          { table: 'ludy_messenger.message', values: { org_id: o.id, id: messageId, channel_id: channelId, sender_kind: 'user', author_user_id: o.owner, body: `RLS msg ${tag()}` } },
        ],
        row: {
          org_id: o.id,
          id: attachmentId,
          channel_id: channelId,
          author_user_id: o.owner,
          filename: `rls-${tag()}.png`,
          content_type: 'image/png',
          size_bytes: 128,
          sha256: hex64(),
          storage_key: `messenger/${o.id}/${attachmentId}`,
        },
      };
    },
    update: {
      set: 'message_id = (SELECT m.id FROM ludy_messenger.message m WHERE m.org_id = ludy_messenger.message_attachment.org_id AND m.channel_id = ludy_messenger.message_attachment.channel_id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1)',
    },
  },
  // Definer-only machinery (#13802 Slice 2 Step 0b): async BlobStore delete queue for Messenger attachments (mirroring ludy_projects.task_attachment_blob_cleanup); zero login role grants; lands in PENDING_TABLES before its migration.
  'ludy_messenger.message_attachment_blob_cleanup': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        storage_key: `messenger/${o.id}/${randomUUID()}`,
        attempts: 0,
      },
    }),
  },
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): per-user emoji reaction (NO_UPDATE).
  'ludy_messenger.message_reaction': {
    make: (o) => {
      const channelId = randomUUID();
      const messageId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
          { table: 'ludy_messenger.channel_member', values: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, role: 'owner', added_by: o.owner } },
          { table: 'ludy_messenger.message', values: { org_id: o.id, id: messageId, channel_id: channelId, sender_kind: 'user', author_user_id: o.owner, body: `RLS msg ${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), channel_id: channelId, message_id: messageId, user_id: o.owner, emoji: 'thumbs_up' },
      };
    },
  },
  // #11757 (Messenger Pillar 2, step 0): definer-only outgoing webhook with broker-sealed HMAC secret envelope.
  'ludy_messenger.outgoing_webhook': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS Hook ${tag()}`,
        url: 'https://hooks.example.com/ludy-messenger',
        events: '{message.created}',
        enabled: 'true',
        key_id: 'rls-matrix',
        secret_envelope: 'A'.repeat(16),
        secret_hint: 'whk_00000000',
        created_by: o.owner,
      },
    }),
  },
  // #11757 (Messenger Pillar 2, step 0): definer-only outgoing webhook delivery log carrying safe metadata only.
  'ludy_messenger.outgoing_webhook_delivery': {
    make: (o) => {
      const webhookId = randomUUID();
      const id = randomUUID();
      return {
        setup: [
          {
            table: 'ludy_messenger.outgoing_webhook',
            values: {
              org_id: o.id,
              id: webhookId,
              name: `RLS Hook ${tag()}`,
              url: 'https://hooks.example.com/ludy-messenger',
              events: '{message.created}',
              enabled: 'true',
              key_id: 'rls-matrix',
              secret_envelope: 'A'.repeat(16),
              secret_hint: 'whk_00000000',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id,
          webhook_id: webhookId,
          event_type: 'ping',
          status: 'queued',
          payload_json: JSON.stringify({
            eventId: id,
            eventType: 'ping',
            occurredAt: '2026-12-22T00:00:00.000Z',
            orgId: o.id,
            status: 'ok',
          }),
        },
      };
    },
  },
  // #9580 (Phase 2A Ludy Messenger core, step 0 of 2; Refs #9274): per-user per-channel read cursor.
  'ludy_messenger.read_cursor': {
    make: (o) => {
      const channelId = randomUUID();
      const messageId = randomUUID();
      return {
        setup: [
          { table: 'ludy_messenger.channel', values: { org_id: o.id, id: channelId, kind: 'public', slug: `rls-${tag()}`, name: `RLS channel ${tag()}`, created_by: o.owner } },
          { table: 'ludy_messenger.channel_member', values: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, role: 'owner', added_by: o.owner } },
          { table: 'ludy_messenger.message', values: { org_id: o.id, id: messageId, channel_id: channelId, sender_kind: 'user', author_user_id: o.owner, body: `RLS msg ${tag()}` } },
        ],
        row: { org_id: o.id, id: randomUUID(), channel_id: channelId, user_id: o.owner, last_read_message_id: messageId },
      };
    },
  },
  // Notes and personal to-dos (ADR-0037, notes plan §3.4), in AUTHOR_ONLY. The matrix seeds as the superuser with no
  // context, so each factory names its author or owner: the org's owner, the user every member-context actor enters
  // as. Each also seeds a private row beside the one it probes, so the system context's read count (AUTHOR_ONLY) fails
  // if the system reads a private row. A link to a shared note (its setup: a link to a private note), so the system
  // keeps a link to read; it links notes only, since `todo` arrives after `link` (N4 after N2).
  'ludy_notes.attachment': {
    make: (o) => {
      const shared = notesNoteRow(o, 'org');
      const hidden = notesNoteRow(o, 'private');
      return {
        setup: [
          { table: 'ludy_notes.note', values: shared },
          { table: 'ludy_notes.note', values: hidden },
          { table: 'ludy_notes.attachment', values: notesAttachmentRow(o, hidden.id) },
        ],
        row: notesAttachmentRow(o, shared.id),
      };
    },
  },
  'ludy_notes.link': {
    make: (o) => {
      const shared = notesNoteRow(o, 'org');
      const hidden = notesNoteRow(o, 'private');
      return {
        setup: [
          { table: 'ludy_notes.note', values: shared },
          { table: 'ludy_notes.note', values: hidden },
          { table: 'ludy_notes.link', values: notesLinkRow(o, hidden.id) },
        ],
        row: notesLinkRow(o, shared.id),
      };
    },
  },
  // A shared note, so the system context keeps a row to read, beside a private one (its setup).
  'ludy_notes.note': { make: (o) => ({ setup: [{ table: 'ludy_notes.note', values: notesNoteRow(o, 'private') }], row: notesNoteRow(o, 'org') }) },
  // Wave 19B Step 0 (#8775, Refs #8774): review comments with @mentions on shared ('org') notes only (human/system SELECT, human user writes, agent contexts read/write none). Lands in PENDING_TABLES before its migration.
  'ludy_notes.note_comment': {
    make: (o) => {
      const note = notesNoteRow(o, 'org');
      return {
        setup: [{ table: 'ludy_notes.note', values: note }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          note_id: note.id,
          author_user_id: o.owner,
          body: 'RLS matrix note comment',
          mentioned_user_ids: '{}',
        },
      };
    },
  },
  // #7656 (the metadata of a member's own notes, step 0): a trigger on ludy_notes.note keeps it and ludy_tenant holds SELECT only on it, so the factory seeds a trashed note (the trigger
  // writes no row for it) and the metadata row of that note as the superuser. Its author is the org's owner, the user every actor enters as. Lands in PENDING_TABLES before its migration.
  'ludy_notes.note_meta': {
    make: (o) => {
      const note = { ...notesNoteRow(o, 'private'), deleted_at: '2026-10-01T00:00:00Z' };
      return {
        setup: [{ table: 'ludy_notes.note', values: note }],
        row: { org_id: o.id, id: note.id, author_user_id: o.owner, title: 'RLS matrix note', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z' },
      };
    },
  },
  // Wave 19B Step 0 (#8775, Refs #8774): SOP read-receipt acknowledgements on active shared ('org') SOP notes (human/system SELECT, own user_id writes, agent contexts read/write none). Lands in PENDING_TABLES before its migration.
  'ludy_notes.note_read_ack': {
    make: (o) => {
      const note = { ...notesNoteRow(o, 'org'), doc_kind: 'sop', sop_status: 'active' };
      return {
        setup: [{ table: 'ludy_notes.note', values: note }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          note_id: note.id,
          user_id: o.owner,
          acknowledged_revision: 1,
        },
      };
    },
  },
  // Wave 17A Slice 2 (#8344, step 0): public read-only capability share link for shared ('org') notes only (token_hash only, strictly forbidden on private notes). Lands in PENDING_TABLES before its migration.
  'ludy_notes.note_share_link': {
    make: (o) => {
      const note = notesNoteRow(o, 'org');
      return {
        setup: [{ table: 'ludy_notes.note', values: note }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          note_id: note.id,
          token_hash: hex64(),
          created_by: o.owner,
        },
      };
    },
  },
  // Definer-only machinery (Wave 17A Slice 2, #8344, step 0b): short-lived hashed 6-digit email OTP challenges for OTP-gated note share links (mirroring ADR-0062 portal_otp). Lands in PENDING_TABLES before its migration.
  'ludy_notes.note_share_otp': {
    make: (o) => {
      const note = notesNoteRow(o, 'org');
      const link = {
        org_id: o.id,
        id: randomUUID(),
        note_id: note.id,
        token_hash: hex64(),
        created_by: o.owner,
      };
      return {
        setup: [
          { table: 'ludy_notes.note', values: note },
          { table: 'ludy_notes.note_share_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          share_link_id: link.id,
          email: 'reader@rls.test',
          email_hash: hex64(),
          ip_hash: hex64(),
          otp_sha256: hex64(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          attempts: 0,
        },
      };
    },
  },
  // A shared note template, so the system context keeps a row to read, beside a private one (its setup).
  'ludy_notes.note_template': { make: (o) => ({ setup: [{ table: 'ludy_notes.note_template', values: notesTemplateRow(o, 'private') }], row: notesTemplateRow(o, 'org') }) },
  'ludy_notes.note_version': {
    make: (o) => {
      const shared = notesNoteRow(o, 'org');
      const hidden = notesNoteRow(o, 'private');
      return {
        setup: [
          { table: 'ludy_notes.note', values: shared },
          { table: 'ludy_notes.note', values: hidden },
          { table: 'ludy_notes.note_version', values: notesVersionRow(o, hidden.id) },
        ],
        row: notesVersionRow(o, shared.id),
      };
    },
  },
  // A shared notebook, so the system context keeps a row to read, beside a private one (its setup).
  'ludy_notes.notebook': { make: (o) => ({ setup: [{ table: 'ludy_notes.notebook', values: notesNotebookRow(o, 'private') }], row: notesNotebookRow(o, 'org') }) },
  // Wave 34D Slice 1 (#10619): public read-only multi-page Wiki capability share link for shared ('org') notebooks only (token_hash only, strictly forbidden on private notebooks).
  'ludy_notes.notebook_share_link': {
    make: (o) => {
      const notebook = notesNotebookRow(o, 'org');
      return {
        setup: [{ table: 'ludy_notes.notebook', values: notebook }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          notebook_id: notebook.id,
          token_hash: hex64(),
          created_by: o.owner,
        },
      };
    },
  },
  // Definer-only machinery (Wave 34D Slice 1, #10619): short-lived hashed 6-digit email OTP challenges for OTP-gated multi-page Wiki share links (mirroring note_share_otp).
  'ludy_notes.notebook_share_otp': {
    make: (o) => {
      const notebook = notesNotebookRow(o, 'org');
      const link = {
        org_id: o.id,
        id: randomUUID(),
        notebook_id: notebook.id,
        token_hash: hex64(),
        created_by: o.owner,
      };
      return {
        setup: [
          { table: 'ludy_notes.notebook', values: notebook },
          { table: 'ludy_notes.notebook_share_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          share_link_id: link.id,
          email: 'reader@example.com',
          email_hash: hex64(),
          ip_hash: hex64(),
          otp_sha256: hex64(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          attempts: 0,
        },
      };
    },
  },
  // Wave 34D Slice 1 (#10619): SOP onboarding pack member assignment (assignee + owner/admin/system SELECT, owner/admin human writes, agent contexts read/write none).
  'ludy_notes.sop_onboarding_assignment': {
    make: (o) => {
      const pack = {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix onboarding pack ${tag()}`,
        created_by: o.owner,
        updated_by: o.owner,
      };
      return {
        setup: [{ table: 'ludy_notes.sop_onboarding_pack', values: pack }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          pack_id: pack.id,
          assignee_user_id: o.owner,
          assigned_by: o.owner,
        },
      };
    },
  },
  // Wave 34D Slice 1 (#10619): SOP onboarding pack header (active packs + owner/admin/system SELECT, owner/admin human writes, agent contexts read/write none).
  'ludy_notes.sop_onboarding_pack': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix onboarding pack ${tag()}`,
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // Wave 34D Slice 1 (#10619): SOP onboarding pack item bound to a shared ('org') SOP note (human/system SELECT, owner/admin human writes, agent contexts read/write none).
  'ludy_notes.sop_onboarding_pack_item': {
    make: (o) => {
      const pack = {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix onboarding pack ${tag()}`,
        created_by: o.owner,
        updated_by: o.owner,
      };
      const note = { ...notesNoteRow(o, 'org'), doc_kind: 'sop', sop_status: 'active' };
      return {
        setup: [
          { table: 'ludy_notes.sop_onboarding_pack', values: pack },
          { table: 'ludy_notes.note', values: note },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          pack_id: pack.id,
          note_id: note.id,
          position: 0,
          required: 'true',
        },
      };
    },
  },
  // Private by nature: the system context reads none.
  'ludy_notes.todo': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), owner_user_id: o.owner, title: 'RLS matrix to-do', time_zone: 'Asia/Ho_Chi_Minh', sort_key: 'a0' } }),
  },
  // Wave 14A Slice 3 (#6748 / #6749 Step 0 / #6752, ADR-0067): a member's revocable personal to-do ICS feed (SHA-256 token hash only); tenant roles update only revoked_at.
  'ludy_notes.todo_feed': {
    update: { set: 'revoked_at = revoked_at' },
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), owner_user_id: o.owner, token_sha256: hex64() } }),
  },
  // Wave 17C Slice 2 (#8350, step 0; ADR-0037): author-only saved smart filters on My Work. Lands in PENDING_TABLES before its migration.
  'ludy_notes.todo_filter': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        owner_user_id: o.owner,
        name: `RLS matrix filter ${tag()}`,
        criteria: '{}',
      },
    }),
  },
  // Private by nature: the system context reads none.
  'ludy_notes.todo_list': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), owner_user_id: o.owner, name: `RLS matrix list ${tag()}`, sort_key: 'a0' } }),
  },
  // Projects GitHub integration (#5157 Step 0 / #5158 Slice 1, ADR-0060): per-project GitHub App/PAT binding, bounded repo list,
  // idempotent sync ledger, tainted PR/issue links, PAT hook hashes, and transient PAT webhook notice. Land in PENDING_TABLES before migrations.
  'ludy_projects.github_project_binding': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const connection = { ...channelConnectionRow(o), provider: 'github_pat' };
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.channel_connection', values: connection },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          channel_connection_id: connection.id,
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_projects.github_project_repo': {
    make: (o) => {
      const { project, binding, setup } = projectsGithubBindingSetup(o);
      return {
        setup,
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          binding_id: binding.id,
          github_repo_id: githubRepoSeq++,
          repo_full_name: `octo/rls-repo-${tag()}`,
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_projects.github_sync_delivery': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          direction: 'inbound',
          delivery_id: randomUUID(),
          event_type: 'issues.opened',
          status: 'queued',
        },
      };
    },
  },
  'ludy_projects.github_task_link': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix task', source: 'human', created_by_type: 'user' };
      const issueNumber = githubIssueSeq++;
      const repo = `octo/rls-repo-${tag()}`;
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.task', values: task },
          { table: 'ludy_projects.project_task', values: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: task.id } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          task_id: task.id,
          repo_full_name: repo,
          kind: 'issue',
          external_number: issueNumber,
          external_url: `https://github.com/${repo}/issues/${issueNumber}`,
          external_title: 'RLS matrix linked issue',
          external_state: 'open',
          link_source: 'manual',
          tainted: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_projects.github_webhook_hook': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'github_pat' };
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          channel_connection_id: connection.id,
          hook_key_sha256: hex64(),
        },
      };
    },
  },
  'ludy_projects.github_webhook_notice': {
    make: (o) => {
      const connection = { ...channelConnectionRow(o), provider: 'github_pat' };
      const hook = {
        org_id: o.id,
        id: randomUUID(),
        channel_connection_id: connection.id,
        hook_key_sha256: hex64(),
      };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_projects.github_webhook_hook', values: hook },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          hook_id: hook.id,
          delivery_id: randomUUID(),
          event_type: 'issues',
          signature_256: `sha256=${hex64()}`,
          body: `\\x${Buffer.from('{"action":"opened"}').toString('hex')}`,
        },
      };
    },
  },
  // Projects Workload & Capacity (#5460 Step 0 / #5461 Slice 1, ADR-0061): optional per-member weekly capacity overrides (one row per org member, UNIQUE (org_id, user_id));
  // read in user context by org members and in system context for org export, written by owner/admin (any member), member (own user_id), or system, never by viewer or agent contexts.
  'ludy_projects.member_capacity': {
    noInsertControl: 'one row per member (UNIQUE (org_id, user_id)); owner/admin/self upsert is tested in projects-workload.db.test.ts',
    update: { set: 'weekly_minutes = weekly_minutes' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        weekly_minutes: 2400,
        max_active_tasks: 8,
        updated_by: o.owner,
      },
    }),
  },
  // Projects Client Portal Handover CSAT (#10803, Wave 35A Slice 1): tainted client CSAT ratings bound to a portal link and project under #2604 project_visibility + user/system read + briefing_sealed_closed.
  'ludy_projects.portal_csat_rating': {
    update: { set: 'recovery_status = recovery_status', blindSet: "recovery_status = 'none'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          portal_link_id: link.id,
          target_kind: 'milestone',
          target_id: randomUUID(),
          rating: 5,
          author_name: 'RLS matrix client',
          note: 'RLS matrix CSAT note',
          allow_testimonial_use: 'false',
          tainted: 'true',
          recovery_status: 'none',
        },
      };
    },
  },
  // Projects Client Portal Document Requests (#10250, Wave 32B Slice 1 Step 0): tainted client upload requests bound to a portal link and project under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.portal_document_request': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix doc request'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          portal_link_id: link.id,
          title: 'RLS matrix document request',
          status: 'requested',
          tainted: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Client Portals Slice 2 (#2603 / #5892 Step 0 / #5894 Slice 2, ADR-0062): tainted client sign-off/comment feedback bound to a portal link and project.
  'ludy_projects.portal_feedback': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          portal_link_id: link.id,
          project_id: project.id,
          verdict: 'comment',
          author_name: 'RLS matrix client',
          body: 'RLS matrix client feedback',
          tainted: 'true',
        },
      };
    },
  },
  // Projects Client Portals Slice 1 (#2603 / #5892 Step 0 / #5893 Slice 1, ADR-0062): hashed 256-bit capability link scoped to one project.
  'ludy_projects.portal_link': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsPortalLinkRow(o, project.id),
      };
    },
  },
  // Projects Wave 36B Step 0 (#11199 -> #11180): per-org opt-in Client Portal notification & BYO Zalo ZNS settings (UNIQUE (org_id), ZNS disabled by default); user or system context only, owner/admin writes, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_projects.portal_messaging_settings': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin writes it through its command',
    update: { set: 'reminder_stale_days = reminder_stale_days', blindSet: 'reminder_stale_days = 3' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        zns_enabled: 'false',
        zns_unit_cost_vnd: '0.0000',
        zns_monthly_cap_vnd: '0.0000',
        reminder_sweep_enabled: 'true',
        reminder_stale_days: 3,
        updated_by: o.owner,
      },
    }),
  },
  // Projects Wave 36B Step 0 (#11199 -> #11180): per-project Client Portal notification & approval-reminder queue under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.portal_notification': {
    update: { set: 'status = status', blindSet: "status = 'queued'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          portal_link_id: link.id,
          target_kind: 'deliverable_approval',
          target_id: randomUUID(),
          channel: 'email',
          status: 'queued',
          source: 'manual',
          recipient_hash: hex64(),
          recipient_masked: 'cl***@example.com',
          month_key: '2026-12',
          cost_vnd: '0.0000',
          tainted: 'false',
          created_by: o.owner,
        },
      };
    },
  },
  // Definer-only machinery (Projects Client Portals Slice 2, #2603 / #5892 Step 0 / #5894 Slice 2, ADR-0062): short-lived hashed email OTP challenges.
  'ludy_projects.portal_otp': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          portal_link_id: link.id,
          email: 'client@rls.test',
          email_hash: hex64(),
          ip_hash: hex64(),
          otp_sha256: hex64(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          attempts: 0,
        },
      };
    },
  },
  // Projects Client Portals Slice 1 (#2603 / #5892 Step 0 / #5893 Slice 1, ADR-0062): explicit per-task allowlist entry linking a portal to a project task.
  'ludy_projects.portal_task': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix portal task', source: 'human', created_by_type: 'user' };
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.task', values: task },
          { table: 'ludy_projects.project_task', values: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: task.id } },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          portal_link_id: link.id,
          project_id: project.id,
          task_id: task.id,
          client_title: 'RLS matrix deliverable',
          sort_order: 0,
          added_by: o.owner,
        },
      };
    },
  },
  // Projects Client Portals Slice 2 (#2603 / #5892 Step 0 / #5894 Slice 2, ADR-0062): human-published client progress updates (draft or published).
  'ludy_projects.portal_update': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const link = projectsPortalLinkRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.portal_link', values: link },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          portal_link_id: link.id,
          project_id: project.id,
          title: 'RLS matrix portal update',
          body_md: 'RLS matrix portal update body',
          status: 'draft',
          ai_assisted: 'false',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 36B Step 0 (#11199 -> #11180): per-org per-party proven PDPL consent for Client Portal Zalo ZNS (UNIQUE (org_id, party_id), bound to org-keyed phone_hash + last 3 digits); user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_projects.portal_zns_consent': {
    update: { set: 'consent_version = consent_version', blindSet: "consent_version = '2026-12-portal-zns-v1'" },
    make: (o) => {
      const partyId = randomUUID();
      return {
        setup: [{ table: 'ludy_kernel.party', values: { org_id: o.id, id: partyId, kind: 'person', name: `RLS portal ZNS consent party ${tag()}` } }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          party_id: partyId,
          phone_hash: hex64(),
          phone_last3: '123',
          consent_version: '2026-12-portal-zns-v1',
          confirmed_by: o.owner,
          confirmed_at: '2026-12-21T00:00:00Z',
        },
      };
    },
  },
  // Projects and task board (ADR-0048, docs/plan/projects.md section 4.1 and 6, #2586): org-visible under apply_tenant_rls.
  'ludy_projects.project': {
    make: (o) => ({ row: projectsProjectRow(o) }),
  },
  // Projects Pro Wave 13 Slice 3 (#6617 / #6618 Step 0 / #6621, ADR-0066 D3): human-approval queue for sensitive/external AI automation actions under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_automation_proposal': {
    update: { set: 'status = status', blindSet: "status = 'pending'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          action_type: 'bulk_edit',
          payload: '{}',
          status: 'pending',
          tainted: 'true',
        },
      };
    },
  },
  // Projects Pro Wave 13 Slice 3 (#6617 / #6618 Step 0 / #6621, ADR-0066 D3): per-project deterministic/2-tier automation rule under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_automation_rule': {
    update: { set: 'enabled = enabled', blindSet: 'enabled = true' },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsAutomationRuleRow(o, project.id),
      };
    },
  },
  // Projects Pro Wave 13 Slice 3 (#6617 / #6618 Step 0 / #6621, ADR-0066 D3): idempotent automation execution audit log under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_automation_run': {
    update: { set: 'status = status', blindSet: "status = 'applied'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const rule = projectsAutomationRuleRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_automation_rule', values: rule },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          rule_id: rule.id,
          trigger_event_id: randomUUID(),
          trigger_event: 'task.created',
          depth: 0,
          status: 'applied',
        },
      };
    },
  },
  // Projects Wave 37A Step 0 (#11746): per-project budget line under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_budget_line': {
    update: { set: 'name = name', blindSet: "name = 'RLS matrix budget line updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          code: 'BOQ-01',
          name: 'RLS matrix budget line',
          category: 'materials',
          planned_amount: '1000000.0000',
          revised_amount: '1000000.0000',
          currency: 'VND',
          source_kind: 'manual',
          alert_threshold_pct: 80,
          status: 'active',
          sort_order: 0,
          created_by: o.owner,
        },
      };
    },
  },
  // Wave 23 Slice 2 (#9409, Refs #9407): per-project member revocable ICS calendar feed (SHA-256 token hash only); tenant roles update only privacy/filter preferences and revoked_at.
  'ludy_projects.project_calendar_feed': {
    update: { set: 'revoked_at = revoked_at' },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          member_id: o.owner,
          token_sha256: hex64(),
        },
      };
    },
  },
  // Projects Wave 36C Step 0 (#11384 -> #11385): per-project TK 141 cash advance under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_cash_advance': {
    update: { set: 'purpose = purpose', blindSet: "purpose = 'RLS matrix cash advance updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsCashAdvanceRow(o, project.id),
      };
    },
  },
  // Projects Wave 36C Step 0 (#11384 -> #11385): per-project TK 141 cash advance settlement (cash_return row without expense_id) under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_cash_advance_settlement': {
    update: { set: 'note = note', blindSet: "note = 'RLS matrix cash advance settlement updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const advance = projectsCashAdvanceRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_cash_advance', values: advance },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          advance_id: advance.id,
          settlement_kind: 'cash_return',
          settled_on: '2026-12-21',
          amount: '500000.0000',
          applied_to_advance_amount: '500000.0000',
          overspend_amount: '0.0000',
          note: 'RLS matrix cash advance settlement',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 33B Slice 1 (#10401, graduated from Step 0 #10407): scope change orders under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed + tainted = true.
  'ludy_projects.project_change_order': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix change order'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          seq_no: 1,
          code: 'CO-001',
          title: 'RLS matrix change order',
          amount_delta: '1500000.00',
          hours_delta_minutes: 120,
          schedule_delta_days: 3,
          status: 'draft',
          tainted: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects v2 (#2605, step 0 via #4360): per-project custom board columns mapped to canonical task statuses; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_column': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          name: 'RLS matrix column',
          task_status: 'in_progress',
          color: 'neutral',
          sort_key: 'a0',
        },
      };
    },
  },
  // Projects Comms v2 Wave 17D Slice 2 (#8340): isolated per-message file/image attachment metadata (BlobStore key projects/<org_id>/<id>, <= 25MB, #2604 project_visibility + user/system read).
  'ludy_projects.project_comms_attachment': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const channel = projectsCommsChannelRow(o, project.id);
      const thread = projectsCommsThreadRow(o, project.id, channel.id);
      const message = projectsCommsMessageRow(o, project.id, thread.id);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_comms_channel', values: channel },
          { table: 'ludy_projects.project_comms_thread', values: thread },
          { table: 'ludy_projects.project_comms_message', values: message },
        ],
        row: {
          org_id: o.id,
          id,
          project_id: project.id,
          thread_id: thread.id,
          message_id: message.id,
          uploaded_by: o.owner,
          filename: 'screenshot.png',
          content_type: 'image/png',
          size_bytes: 128,
          sha256: hex64(),
          storage_key: `projects/${o.id}/${id}`,
        },
      };
    },
  },
  // Projects Comms v2 Wave 17D Slice 2 (#8340): author-only personal bookmark per (org_id, user_id, message_id).
  'ludy_projects.project_comms_bookmark': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const channel = projectsCommsChannelRow(o, project.id);
      const thread = projectsCommsThreadRow(o, project.id, channel.id);
      const message = projectsCommsMessageRow(o, project.id, thread.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_comms_channel', values: channel },
          { table: 'ludy_projects.project_comms_thread', values: thread },
          { table: 'ludy_projects.project_comms_message', values: message },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          user_id: o.owner,
          message_id: message.id,
        },
      };
    },
  },
  // Projects Comms Wave 15G Slice 1 (#7715 / #7716 Step 0 / #7717): per-project async comms channel under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_comms_channel': {
    update: { set: 'name = name', blindSet: "name = 'RLS matrix channel'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsCommsChannelRow(o, project.id),
      };
    },
  },
  // Projects Comms Wave 15G Slice 1 (#7715 / #7716 Step 0 / #7717): per-thread message under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_comms_message': {
    update: { set: 'body = body', blindSet: "body = 'RLS matrix message'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const channel = projectsCommsChannelRow(o, project.id);
      const thread = projectsCommsThreadRow(o, project.id, channel.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_comms_channel', values: channel },
          { table: 'ludy_projects.project_comms_thread', values: thread },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          thread_id: thread.id,
          author_user_id: o.owner,
          body: 'RLS matrix message body',
          reactions: '{}',
        },
      };
    },
  },
  // Projects Comms Wave 15G Slice 1 (#7715 / #7716 Step 0 / #7717): per-user thread read cursor under #2604 project_visibility and user-owned write RLS; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_comms_read': {
    update: { set: 'last_read_at = last_read_at', blindSet: "last_read_at = '2026-12-09T00:00:00Z'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const channel = projectsCommsChannelRow(o, project.id);
      const thread = projectsCommsThreadRow(o, project.id, channel.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_comms_channel', values: channel },
          { table: 'ludy_projects.project_comms_thread', values: thread },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          thread_id: thread.id,
          user_id: o.owner,
        },
      };
    },
  },
  // Projects Comms Wave 15G Slice 1 (#7715 / #7716 Step 0 / #7717): per-channel topic thread under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_comms_thread': {
    update: { set: 'status = status', blindSet: "status = 'open'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const channel = projectsCommsChannelRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_comms_channel', values: channel },
        ],
        row: projectsCommsThreadRow(o, project.id, channel.id),
      };
    },
  },
  // Projects Pro Wave 13 Slice 2 (#6617 / #6618 Step 0 / #6620, ADR-0066 D2): per-project custom field schema definition under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_custom_field': {
    update: { set: 'position = position', blindSet: 'position = 1' },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsCustomFieldRow(o, project.id),
      };
    },
  },
  // Projects v2 (#4361, step 0 via #4360): opt-in sprint/cycle; 'upcoming' avoids the single-active-cycle partial unique index and projectCycleSeq avoids per-project collisions.
  'ludy_projects.project_cycle': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsCycleRow(o, project.id),
      };
    },
  },
  // Projects cycles (#4431, step 0): close-time task status and carryover snapshot; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_cycle_snapshot': {
    make: (o) => {
      const { project, cycle, task, setup } = projectsCycleTaskSetup(o);
      return {
        setup,
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          cycle_id: cycle.id,
          task_id: task.id,
          task_status: 'done',
          carried_over: 'false',
        },
      };
    },
  },
  // Projects cycles (#4431, step 0): historical cycle-task membership intervals; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_cycle_task_history': {
    make: (o) => {
      const { project, cycle, task, setup } = projectsCycleTaskSetup(o);
      return {
        setup,
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          cycle_id: cycle.id,
          task_id: task.id,
        },
      };
    },
  },
  // Projects Wave 38A Step 0 (#12051): per-project visual deliverable proof header under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_deliverable_proof': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix deliverable proof updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsDeliverableProofRow(o, project.id),
      };
    },
  },
  // Projects Wave 38A Step 0 (#12051): per-revision coordinate markup pin under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_deliverable_proof_pin': {
    update: { set: 'body = body', blindSet: "body = 'RLS matrix proof pin updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const proof = projectsDeliverableProofRow(o, project.id);
      const revision = projectsDeliverableProofRevisionRow(o, project.id, proof.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_deliverable_proof', values: proof },
          { table: 'ludy_projects.project_deliverable_proof_revision', values: revision },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          proof_id: proof.id,
          revision_id: revision.id,
          pin_no: 1,
          page_no: 1,
          x_pct: '50.0000',
          y_pct: '50.0000',
          body: 'RLS matrix proof pin',
          author_kind: 'member',
          author_name: 'RLS matrix reviewer',
          status: 'open',
          tainted: 'false',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 38A Step 0 (#12051): per-proof deliverable file revision under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_deliverable_proof_revision': {
    update: { set: 'filename = filename', blindSet: "filename = 'proof-v1-updated.png'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const proof = projectsDeliverableProofRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_deliverable_proof', values: proof },
        ],
        row: projectsDeliverableProofRevisionRow(o, project.id, proof.id),
      };
    },
  },
  // Projects Wave 44B Step 0 (#13006): per-drawing revision register under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_drawing_revisions': {
    update: { set: 'change_summary = change_summary', blindSet: "change_summary = 'RLS matrix revision updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const drawing = projectsDrawingRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_drawings', values: drawing },
        ],
        row: projectsDrawingRevisionRow(o, project.id, drawing.id),
      };
    },
  },
  // Projects Wave 44B Step 0 (#13006): per-project drawing & document register under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_drawings': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix drawing updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsDrawingRow(o, project.id),
      };
    },
  },
  // Projects Wave 43B Step 0 (#12883): org-wide equipment, machinery & shared tool catalog under user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_equipment_assets': {
    update: { set: 'notes = notes', blindSet: "notes = 'RLS matrix equipment asset updated'" },
    make: (o) => ({ row: projectsEquipmentAssetRow(o) }),
  },
  // Projects Wave 43B Step 0 (#12883): per-project equipment check-out and return log under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_equipment_checkouts': {
    update: { set: 'checkout_note = checkout_note', blindSet: "checkout_note = 'RLS matrix checkout updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const asset = projectsEquipmentAssetRow(o);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_equipment_assets', values: asset },
        ],
        row: projectsEquipmentCheckoutRow(o, project.id, asset.id),
      };
    },
  },
  // Projects Wave 43B Step 0 (#12883): per-checkout condition verification photo under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_equipment_photos': {
    update: { set: 'caption = caption', blindSet: "caption = 'RLS matrix equipment photo updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const asset = projectsEquipmentAssetRow(o);
      const checkout = projectsEquipmentCheckoutRow(o, project.id, asset.id);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_equipment_assets', values: asset },
          { table: 'ludy_projects.project_equipment_checkouts', values: checkout },
        ],
        row: {
          org_id: o.id,
          id,
          project_id: project.id,
          checkout_id: checkout.id,
          kind: 'checkout',
          storage_key: `projects/${o.id}/${id}`,
          filename: 'equipment-checkout.jpg',
          mime_type: 'image/jpeg',
          byte_size: 1024,
          sha256: hex64(),
          caption: 'RLS matrix equipment photo',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 25 Slice 1 (#9539, Refs #9538): per-project non-labor expenses under #2604 project_visibility + user/system read + project_owner_write_allowed; Step 0 (#9544) graduated to active RLS checks.
  'ludy_projects.project_expense': {
    update: { set: 'note = note', blindSet: "note = 'RLS matrix expense'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          category: 'software',
          title: `RLS matrix expense ${tag()}`,
          vendor_name: 'RLS Vendor',
          incurred_on: '2026-12-01',
          amount: '500000.0000',
          currency: 'VND',
          billable: 'false',
          note: 'RLS matrix expense',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Pro Wave 13 Slice 1 (#6617 / #6618 Step 0 / #6619, ADR-0066 D1): org-level strategic goals bridged to HR OKRs by contract queries; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_goal': {
    update: { set: 'status = status', blindSet: "status = 'active'" },
    make: (o) => ({ row: projectsGoalRow(o) }),
  },
  // Projects Pro Wave 13 Slice 1 (#6617 / #6618 Step 0 / #6619, ADR-0066 D1): links a goal to a project (and optional milestone) under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_goal_link': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const goal = projectsGoalRow(o);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_goal', values: goal },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          goal_id: goal.id,
          project_id: project.id,
        },
      };
    },
  },
  // Projects Wave 31C Slice 1 (#10093, graduated from step 0 #10112): client handover pack and internal project retrospective rows under #2604 project_visibility + user/system read + briefing_sealed_closed.
  'ludy_projects.project_handover_pack': {
    update: { set: 'client_summary_md = client_summary_md', blindSet: "client_summary_md = 'RLS matrix handover summary'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          kind: 'completion',
          status: 'draft',
          snapshot_json: '{}',
          client_summary_md: 'RLS matrix handover summary',
          retro_what_went_well: 'Clear milestone sign-off',
          retro_what_to_improve: 'Earlier scope freeze',
          retro_action_items: '[]',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 42B Step 0 (#12626): per-project client handover acceptance certificate under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_handovers': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix handover updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          handover_number: 'HO-001',
          title: 'RLS matrix handover certificate',
          handover_date: '2026-12-25',
          status: 'draft',
          scope_summary: 'RLS matrix handover scope',
          client_name: 'RLS Matrix Client Co',
          client_contact: 'client@example.test',
          portal_visible: 'false',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Client Portal v2 Wave 17F Slice 1 (#8342, step 0): per-project shareable public intake form link (256-bit token_hash, allowlisted fields, expiry/revocation, #2604 project_visibility); lands in PENDING_TABLES before its migration.
  'ludy_projects.project_intake_form': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          title: 'RLS matrix intake form',
          token_hash: hex64(),
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Software Core Slice 2 (#6290 / #6338 Step 0 / #6340, ADR-0064): per-project single-issue defaults template; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_issue_template': {
    update: { set: 'body_template = body_template', blindSet: "body_template = 'Steps to reproduce'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          name: `RLS matrix template ${tag()}`,
          issue_type: 'bug',
          default_priority: 'medium',
          default_label_ids: '{}',
          title_prefix: '[Bug]',
          body_template: 'Steps to reproduce',
          sort_key: 'a0',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Software Core Slice 1 (#6290 / #6338 Step 0 / #6339, ADR-0064): scoped per-project label with semantic @ludy/ui color_token; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_label': {
    update: { set: 'description = description', blindSet: "description = 'RLS matrix label'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsLabelRow(o, project.id),
      };
    },
  },
  // Projects Wave 36C Step 0 (#11384 -> #11385): per-project material consumption issue under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_material_issue': {
    update: { set: 'note = note', blindSet: "note = 'RLS matrix material issue updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsMaterialIssueRow(o, project.id),
      };
    },
  },
  // Projects Wave 41B Step 0 (#12510): per-project site material delivery receipt under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_material_receipt': {
    update: { set: 'notes = notes', blindSet: "notes = 'RLS matrix material receipt updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          material_name: 'RLS matrix cement PCB40',
          unit: 'bag',
          quantity: '10.0000',
          unit_cost: '95000.00',
          total_amount: '950000.00',
          supplier_name: 'RLS matrix supplier',
          delivery_date: '2026-12-24',
          status: 'draft',
          notes: 'RLS matrix material receipt',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 36C Step 0 (#11384 -> #11385): per-project material consumption return under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_material_return': {
    update: { set: 'return_note = return_note', blindSet: "return_note = 'RLS matrix material return updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const issue = projectsMaterialIssueRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_material_issue', values: issue },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          issue_id: issue.id,
          returned_on: '2026-12-21',
          quantity: '2.000000',
          return_kind: 'partial_return',
          return_note: 'RLS matrix material return',
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_projects.project_member': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: { org_id: o.id, id: randomUUID(), project_id: project.id, user_id: o.owner },
      };
    },
  },
  // Wave 24 Slice 1 (#9476, Refs #9475): org-wide project metadata field definitions (owner/admin write, user/system read); Step 0 (#9484) graduated to active RLS checks.
  'ludy_projects.project_meta_field': {
    update: { set: 'position = position', blindSet: 'position = 1' },
    make: (o) => ({ row: projectsMetaFieldRow(o) }),
  },
  // Wave 24 Slice 1 (#9476, Refs #9475): per-project typed metadata field values under #2604 project_visibility + project_owner_write_allowed; Step 0 (#9484) graduated to active RLS checks.
  'ludy_projects.project_meta_field_value': {
    update: { set: 'value_text = value_text', blindSet: "value_text = 'RLS matrix value'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const field = projectsMetaFieldRow(o);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_meta_field', values: field },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          field_id: field.id,
          value_text: 'RLS matrix value',
        },
      };
    },
  },
  // Projects Software Core Slice 1 (#6290 / #6338 Step 0 / #6339, ADR-0064): per-project deliverable milestone; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_milestone': {
    update: { set: 'description = description', blindSet: "description = 'RLS matrix milestone'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          name: `RLS milestone ${tag()}`,
          description: 'RLS matrix milestone',
          target_on: '2026-12-31',
          status: 'open',
          sort_key: 'a0',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 42B Step 0 (#12626): per-punch-item before/after/verification site photo under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_punch_item_photos': {
    update: { set: 'caption = caption', blindSet: "caption = 'RLS matrix punch photo updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const punchItem = projectsPunchItemRow(o, project.id);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_punch_items', values: punchItem },
        ],
        row: {
          org_id: o.id,
          id,
          project_id: project.id,
          punch_item_id: punchItem.id,
          kind: 'before',
          storage_key: `projects/${o.id}/${id}`,
          caption: 'RLS matrix punch photo',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 42B Step 0 (#12626): per-project punch/snag list item under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_punch_items': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix punch item updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsPunchItemRow(o, project.id),
      };
    },
  },
  // Projects Wave 45B Step 0 (#13133): per-project RFI & submittal register under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_rfi_submittal': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix RFI updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsRfiSubmittalRow(o, project.id),
      };
    },
  },
  // Projects Wave 45B Step 0 (#13133): append-only RFI & submittal entries and client portal sign-off decisions under #2604 project_visibility + user/system read + briefing_sealed_closed (APPEND_ONLY); lands in PENDING_TABLES before its migration.
  'ludy_projects.project_rfi_submittal_entry': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const rfi = projectsRfiSubmittalRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_rfi_submittal', values: rfi },
        ],
        row: projectsRfiSubmittalEntryRow(o, project.id, rfi.id),
      };
    },
  },
  // Projects Software Delivery Pro Slice 1 (#6483 / #6484 Step 0 / #6486, ADR-0065): project-scoped saved views with #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_saved_view': {
    update: { set: 'view_mode = view_mode', blindSet: "view_mode = 'list'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          user_id: o.owner,
          name: `RLS view ${tag()}`,
          view_mode: 'board',
          filters: '{}',
          shared: 'true',
        },
      };
    },
  },
  // Projects Wave 39B Step 0 (#12301): per-project daily site log under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_site_log': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix daily site log updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsSiteLogRow(o, project.id),
      };
    },
  },
  // Projects Wave 39B Step 0 (#12301): per-site-log before/after progress photo under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_site_log_photo': {
    update: { set: 'caption = caption', blindSet: "caption = 'RLS matrix site log photo updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const siteLog = projectsSiteLogRow(o, project.id);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_site_log', values: siteLog },
        ],
        row: {
          org_id: o.id,
          id,
          project_id: project.id,
          site_log_id: siteLog.id,
          photo_kind: 'progress',
          caption: 'RLS matrix site log photo',
          filename: 'site-log-photo.png',
          content_type: 'image/png',
          size_bytes: 1024,
          sha256: hex64(),
          storage_key: `projects/${o.id}/${id}`,
          portal_visible: 'false',
          uploaded_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 37C Step 0 (#11799): per-project defect snag under #2604 project_visibility + user/system read + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_snag': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix snag updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          seq_no: 1,
          code: 'SNAG-001',
          title: 'RLS matrix snag',
          severity: 'major',
          status: 'open',
          origin: 'internal',
          tainted: 'false',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 40B Step 0 (#12380): per-project subcontractor work package under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_subcontract': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix subcontract package updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsSubcontractRow(o, project.id),
      };
    },
  },
  // Projects Wave 40B Step 0 (#12380): per-subcontract progress acceptance certificate under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_subcontract_cert': {
    update: { set: 'work_summary = work_summary', blindSet: "work_summary = 'RLS matrix progress acceptance certificate updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const subcontract = projectsSubcontractRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_subcontract', values: subcontract },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          subcontract_id: subcontract.id,
          cert_no: 1,
          claimed_amount: '10000000.00',
          certified_amount: '10000000.00',
          retention_held: '500000.00',
          net_payable: '9500000.00',
          currency: 'VND',
          work_summary: 'RLS matrix progress acceptance certificate',
          inspection_notes: '',
          status: 'draft',
          created_by: o.owner,
        },
      };
    },
  },
  'ludy_projects.project_task': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix task', source: 'human', created_by_type: 'user' };
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.task', values: task },
        ],
        row: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: task.id },
      };
    },
  },
  // Projects Pro Wave 13 Slice 2 (#6617 / #6618 Step 0 / #6620, ADR-0066 D2): typed per-task custom field value under #2604 project_visibility; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_task_field_value': {
    update: { set: 'text_value = text_value', blindSet: "text_value = 'RLS matrix value'" },
    make: (o) => {
      const { project, task, setup } = projectsTaskSetup(o);
      const field = projectsCustomFieldRow(o, project.id);
      return {
        setup: [...setup, { table: 'ludy_projects.project_custom_field', values: field }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          task_id: task.id,
          field_id: field.id,
          text_value: 'RLS matrix value',
        },
      };
    },
  },
  // Projects Software Core Slice 1 (#6290 / #6338 Step 0 / #6339, ADR-0064): many-to-many link joining same-project task and label; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_task_label': {
    make: (o) => {
      const { project, projectTask, setup } = projectsTaskSetup(o);
      const label = projectsLabelRow(o, project.id);
      return {
        setup: [...setup, { table: 'ludy_projects.project_label', values: label }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          project_task_id: projectTask.id,
          label_id: label.id,
        },
      };
    },
  },
  // Projects Triage Inbox Slice 2 (#4493, step 0 via #4491, ADR-0058): pre-task triage intake bound to an org-visible project (source_id omitted for 'manual').
  'ludy_projects.project_triage_item': {
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          source_type: 'manual',
          status: 'pending',
          priority: 'medium',
          title: 'RLS matrix triage item',
          description: 'RLS matrix triage description',
          tainted: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 37C Step 0 (#11799): per-project handover warranty under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_warranty': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix warranty updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          seq_no: 1,
          code: 'WAR-001',
          title: 'RLS matrix warranty',
          warranty_start_on: '2026-12-22',
          warranty_end_on: '2027-12-22',
          sla_response_hours: 24,
          retention_amount: '0.0000',
          retention_currency: 'VND',
          retention_status: 'none',
          maintenance_cadence: 'none',
          status: 'active',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 36A Step 0 (#10977): external subcontractor work order under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_work_order': {
    update: { set: 'title = title', blindSet: "title = 'RLS matrix work order updated'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: projectsWorkOrderRow(o, project.id),
      };
    },
  },
  // Projects Wave 36A Step 0 (#10977): subcontractor work order deliverable attachment under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_work_order_attachment': {
    update: { set: 'filename = filename', blindSet: "filename = 'rls-updated.pdf'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const workOrder = projectsWorkOrderRow(o, project.id);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_work_order', values: workOrder },
        ],
        row: {
          org_id: o.id,
          id,
          work_order_id: workOrder.id,
          project_id: project.id,
          filename: 'deliverable.pdf',
          content_type: 'application/pdf',
          size_bytes: 1024,
          sha256: 'a'.repeat(64),
          storage_key: `orgs/${o.id}/projects/work-order-attachments/${id}`,
          tainted: 'true',
        },
      };
    },
  },
  // Projects Wave 36A Step 0 (#10977): subcontractor work order delivery submission round under #2604 project_visibility + user/system read + project_owner_write_allowed + briefing_sealed_closed; lands in PENDING_TABLES before its migration.
  'ludy_projects.project_work_order_submission': {
    update: { set: 'decision_note = decision_note', blindSet: "decision_note = 'RLS matrix review'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      const workOrder = projectsWorkOrderRow(o, project.id);
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_projects.project_work_order', values: workOrder },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          work_order_id: workOrder.id,
          project_id: project.id,
          round_no: 1,
          claimed_amount: '1000000.0000',
          tainted: 'true',
          ip_hash: '0'.repeat(64),
          decision: 'pending',
        },
      };
    },
  },
  // Projects Public Roadmap Slice 2 (#4400, step 0 via #4398, ADR-0057): draft changelog announcement tied to a board.
  'ludy_projects.roadmap_announcement': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      return {
        setup: [{ table: 'ludy_projects.roadmap_board', values: board }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          board_id: board.id,
          title: 'RLS matrix announcement',
          body_md: 'RLS matrix announcement body',
          status: 'draft',
          linked_item_ids: '{}',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Public Roadmap Slice 1 (#4399, step 0 via #4398, ADR-0057): opt-in public roadmap board; project_id omitted (NULL) and unique slug per row.
  'ludy_projects.roadmap_board': {
    make: (o) => ({ row: projectsRoadmapBoardRow(o) }),
  },
  // Projects Public Roadmap Slice 1 (#4399, step 0 via #4398, ADR-0057): curated or submitted roadmap item bound to a board.
  'ludy_projects.roadmap_item': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      return {
        setup: [{ table: 'ludy_projects.roadmap_board', values: board }],
        row: projectsRoadmapItemRow(o, board.id),
      };
    },
  },
  // Definer-only machinery (Projects Public Roadmap Slice 1, #4399, step 0 via #4398, ADR-0057): short-lived hashed email OTP challenges.
  'ludy_projects.roadmap_otp': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      return {
        setup: [{ table: 'ludy_projects.roadmap_board', values: board }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          board_id: board.id,
          email: 'voter@rls.test',
          email_hash: hex64(),
          ip_hash: hex64(),
          otp_sha256: hex64(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          attempts: 0,
        },
      };
    },
  },
  // Projects Omnichannel Signals Slice 1 (#4492, step 0 via #4491, ADR-0058): internal customer demand signal linked to a board item.
  'ludy_projects.roadmap_signal': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      const item = projectsRoadmapItemRow(o, board.id);
      return {
        setup: [
          { table: 'ludy_projects.roadmap_board', values: board },
          { table: 'ludy_projects.roadmap_item', values: item },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          board_id: board.id,
          roadmap_item_id: item.id,
          source_type: 'crm.deal',
          source_id: randomUUID(),
          account_label: 'RLS matrix customer',
          quote_excerpt: 'RLS matrix customer demand signal',
          deal_value: '25000000.00',
          deal_currency: 'VND',
          tainted: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // Definer-only machinery (Projects Public Roadmap Slice 1, #4399, step 0 via #4398, ADR-0057): sealed voter emails for opt-in shipped alerts.
  'ludy_projects.roadmap_subscriber': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      return {
        setup: [{ table: 'ludy_projects.roadmap_board', values: board }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          board_id: board.id,
          voter_email_hash: hex64(),
          email_sealed: `crove:s1:${randomUUID()}:rlsMatrixSealed`,
          notify_on_ship: 'true',
          unsubscribe_token_sha256: hex64(),
        },
      };
    },
  },
  // Projects Public Roadmap Slice 1 (#4399, step 0 via #4398, ADR-0057): anonymous hashed vote on a board item.
  'ludy_projects.roadmap_vote': {
    make: (o) => {
      const board = projectsRoadmapBoardRow(o);
      const item = projectsRoadmapItemRow(o, board.id);
      return {
        setup: [
          { table: 'ludy_projects.roadmap_board', values: board },
          { table: 'ludy_projects.roadmap_item', values: item },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          board_id: board.id,
          item_id: item.id,
          voter_email_hash: hex64(),
          notify_on_ship: 'true',
        },
      };
    },
  },
  // Projects Wave 31B Slice 1 (#10092): reusable SOP playbooks under #2604 project_visibility + user/system read + project_owner_write_allowed (or org admin when project_id IS NULL); lands in PENDING_TABLES before its migration.
  'ludy_projects.sop_playbook': {
    update: { set: 'name = name', blindSet: "name = 'RLS matrix playbook'" },
    make: (o) => {
      const project = projectsProjectRow(o);
      return {
        setup: [{ table: 'ludy_projects.project', values: project }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          name: `RLS matrix playbook ${tag()}`,
          cadence: 'manual',
          schedule_config: '{}',
          steps: JSON.stringify([
            {
              title: 'RLS step 1',
              description: null,
              defaultAssigneePositionId: null,
              relativeWorkingDays: 1,
              checklistItems: [],
            },
          ]),
          active: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // Projects Wave 31B Slice 1 (#10092): idempotent SOP playbook execution runs under #2604 project_visibility + user/system read + project_owner_write_allowed; lands in PENDING_TABLES before its migration.
  'ludy_projects.sop_playbook_run': {
    update: { set: 'done_task_count = done_task_count', blindSet: 'done_task_count = 0' },
    make: (o) => {
      const project = projectsProjectRow(o);
      const playbookId = randomUUID();
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          {
            table: 'ludy_projects.sop_playbook',
            values: {
              org_id: o.id,
              id: playbookId,
              project_id: project.id,
              name: `RLS matrix playbook ${tag()}`,
              cadence: 'manual',
              schedule_config: '{}',
              steps: JSON.stringify([
                {
                  title: 'RLS step 1',
                  description: null,
                  defaultAssigneePositionId: null,
                  relativeWorkingDays: 1,
                  checklistItems: [],
                },
              ]),
              active: 'true',
              created_by: o.owner,
            },
          },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          playbook_id: playbookId,
          run_key: `rls-run-${tag()}`,
          target_project_id: project.id,
          status: 'running',
          task_count: 1,
          done_task_count: 0,
          late_task_count: 0,
        },
      };
    },
  },
  // Projects Software Core Slice 2 (#6290 / #6338 Step 0 / #6340, ADR-0064): isolated per-task attachment metadata (BlobStore key projects/<org_id>/<id>, never ludy_kernel.file); lands in PENDING_TABLES before its migration.
  'ludy_projects.task_attachment': {
    make: (o) => {
      const { project, task, projectTask, setup } = projectsTaskSetup(o);
      const id = randomUUID();
      return {
        setup,
        row: {
          org_id: o.id,
          id,
          project_id: project.id,
          project_task_id: projectTask.id,
          task_id: task.id,
          uploaded_by: o.owner,
          filename: 'spec.pdf',
          content_type: 'application/pdf',
          size_bytes: 128,
          sha256: hex64(),
          storage_key: `projects/${o.id}/${id}`,
        },
      };
    },
  },
  // Definer-only machinery (Projects Software Core Slice 2, #6290 / #6338 Step 0 / #6340, ADR-0064): async BlobStore delete queue with zero login role grants; lands in PENDING_TABLES before its migration.
  'ludy_projects.task_attachment_blob_cleanup': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        storage_key: `projects/${o.id}/${randomUUID()}`,
        attempts: 0,
      },
    }),
  },
  // Projects v2 (#2601, step 0 via #4360): directed dependency edge between two distinct tasks in the same project (composite FKs and blocker_task_id <> blocked_task_id).
  'ludy_projects.task_dependency': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const blockerTask = { org_id: o.id, id: randomUUID(), title: 'RLS matrix blocker task', source: 'human', created_by_type: 'user' };
      const blockedTask = { org_id: o.id, id: randomUUID(), title: 'RLS matrix blocked task', source: 'human', created_by_type: 'user' };
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.task', values: blockerTask },
          { table: 'ludy_kernel.task', values: blockedTask },
          { table: 'ludy_projects.project_task', values: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: blockerTask.id } },
          { table: 'ludy_projects.project_task', values: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: blockedTask.id } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          blocker_task_id: blockerTask.id,
          blocked_task_id: blockedTask.id,
        },
      };
    },
  },
  // Projects v2 (#2600, step 0 via #4360): completed time entry; non-null ended_at avoids the single-running-timer partial unique index per (org_id, user_id).
  'ludy_projects.time_entry': {
    make: (o) => {
      const project = projectsProjectRow(o);
      const task = { org_id: o.id, id: randomUUID(), title: 'RLS matrix timed task', source: 'human', created_by_type: 'user' };
      return {
        setup: [
          { table: 'ludy_projects.project', values: project },
          { table: 'ludy_kernel.task', values: task },
          { table: 'ludy_projects.project_task', values: { org_id: o.id, id: randomUUID(), project_id: project.id, task_id: task.id } },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          project_id: project.id,
          task_id: task.id,
          user_id: o.owner,
          started_at: '2026-11-22T01:00:00Z',
          ended_at: '2026-11-22T02:00:00Z',
          duration_minutes: 60,
          billable: 'true',
          hourly_rate: '250000.00',
        },
      };
    },
  },
  // eSign Slice 1 (docs/plan/esign.md section 2.1, #3330 / #3323): Vy's tainted field proposals and clause summaries, tied to an envelope.
  'ludy_sign.ai_analysis': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          source_sha256: envelope.source_sha256,
          status: 'pending',
          proposed_fields_json: '[]',
          prompt_version: 'v1',
        },
      };
    },
  },
  // Definer-only machinery (eSign Slice 5c, #4441, step 0 via #4438): scoped org API keys storing SHA-256 key hashes only.
  'ludy_sign.api_key': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix API key ${tag()}`,
        key_prefix: `ludy_${'sk'}_${'0'.repeat(8)}`,
        key_sha256: hex64(),
        scopes: '{sign:read}',
        created_by: o.owner,
      },
    }),
  },
  // eSign Slice 10a (#6410, step 0): per-org custom branding settings for signing pages and invite emails (UNIQUE (org_id)); user or system context only, agent reads none.
  'ludy_sign.brand_settings': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        display_name: 'Brand Test',
        accent_color: '#0f766e',
        updated_by: o.owner,
      },
    }),
  },
  // eSign Slice 8a (#6296, step 1 of 2): bulk send batch header bound to an active, inspected template with one dynamic external role; agent reads none.
  'ludy_sign.bulk_send': {
    make: (o) => {
      const { setup, bulkSend } = signBulkSendSetup(o);
      return { setup, row: bulkSend };
    },
  },
  // eSign Slice 8a (#6296, step 1 of 2): per-recipient fan-out row bound to one bulk send batch; agent reads none.
  'ludy_sign.bulk_send_recipient': {
    make: (o) => {
      const { setup, bulkSend } = signBulkSendSetup(o);
      return {
        setup: [...setup, { table: 'ludy_sign.bulk_send', values: bulkSend }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          bulk_send_id: bulkSend.id,
          row_index: 1,
          recipient_name: 'RLS matrix recipient',
          recipient_email: 'recipient@rls.test',
        },
      };
    },
  },
  // Definer-only machinery (eSign Slice 2c, #3510): org-level remote CA credentials with encrypted secret_envelope.
  'ludy_sign.ca_connection': {
    make: (o) => {
      const row = signCaConnectionRow(o);
      if (!signCaConnectionOf.has(o.id)) signCaConnectionOf.set(o.id, row.id);
      return { row };
    },
  },
  // eSign Slice 2c (#3510): asynchronous external CA signing transaction log bound to an envelope, signer, and CA connection.
  'ludy_sign.ca_signing_request': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      let caConnectionId = signCaConnectionOf.get(o.id);
      const setup: Row[] = [
        { table: 'ludy_sign.envelope', values: envelope },
        { table: 'ludy_sign.signer', values: signer },
      ];
      if (!caConnectionId) {
        const caConnection = signCaConnectionRow(o);
        caConnectionId = caConnection.id;
        signCaConnectionOf.set(o.id, caConnectionId);
        setup.push({ table: 'ludy_sign.ca_connection', values: caConnection });
      }
      return {
        setup,
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          ca_connection_id: caConnectionId,
          provider: 'sandbox',
          idempotency_key: randomUUID(),
          digest_sha256: hex64(),
          status: 'pending',
          retry_safety: 'reconcile_only',
        },
      };
    },
  },
  // eSign Slice 20 (#7721, step 0; Refs #3318): per-org reusable contract clause snippet; user or system context only, agent reads none.
  'ludy_sign.clause_snippet': {
    update: { set: 'body = body' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix clause snippet ${tag()}`,
        category: 'payment',
        body: 'Standard payment clause body.',
        created_by: o.owner,
        updated_by: o.owner,
      },
    }),
  },
  // eSign Slice 6d (#4723, step 0): org-level default/backup VietQR bank profile managed by owners/admins; readable by org members and system, agent reads none. is_default='false' avoids partial unique default index collisions across matrix rows.
  'ludy_sign.deposit_profile': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        bank_code: 'vcb',
        bank_name: 'Vietcombank',
        account_number: '0123456789',
        account_holder: 'CONG TY TNHH MAU',
        is_default: 'false',
        created_by: o.owner,
      },
    }),
  },
  // eSign Slice 1 (#3330 / #3323): a signing packet whose source_file_id is a logical ref to ludy_kernel.file (no cross-module FK).
  'ludy_sign.envelope': { make: (o) => ({ row: signEnvelopeRow(o) }) },
  // eSign Slice 95b / ADR-0069 (#9180, step 0): non-PII post-seal hash anchor receipt bound to an envelope (tenant RLS via apply_tenant_rls). Lands in PENDING_TABLES before its migration.
  'ludy_sign.envelope_anchor_receipt': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          sealed_sha256: envelope.source_sha256,
          provider_id: 'none',
          provider_kind: 'none',
          status: 'pending',
          merkle_root: hex64(),
          merkle_proof_json: '[]',
        },
      };
    },
  },
  // eSign Slice 9a (#6346, step 0): pre-send internal approval step bound to a draft envelope; agent reads none.
  'ludy_sign.envelope_approval_step': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          round: 1,
          step_order: 1,
          approver_user_id: o.owner,
          status: 'pending',
        },
      };
    },
  },
  // eSign Wave 38B Slice 108 (#11871 Step 0, expires 2027-02-28): counterparty clause change-request thread row bound to an envelope and signer; user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.envelope_change_request': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          page_number: 1,
          clause_excerpt: 'Section 4.2 payment terms',
          comment: 'RLS matrix clause change request',
          status: 'open',
        },
      };
    },
  },
  // #6022 Slice 7c-2 (eSign Wave 2): signer-side clause Q&A comment bound to an envelope and signer; agent reads none.
  'ludy_sign.envelope_comment': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          author_type: 'signer',
          body: 'RLS matrix clause question',
          tainted: 'true',
        },
      };
    },
  },
  // eSign Slice 6d (#4723, step 0): optional non-custodial post-sign deposit instruction bound to a non-confidential envelope; agent reads none.
  'ludy_sign.envelope_deposit': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          amount: '5000000.0000',
          currency: 'VND',
          memo_token: `CK-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
          created_by: o.owner,
        },
      };
    },
  },
  // eSign Slice 6c (#4722, step 0): ordered child PDF parts (1..5) bound to one eSign envelope.
  'ludy_sign.envelope_document': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          doc_index: 1,
          title: 'RLS matrix document',
          file_id: o.file,
          storage_key: envelope.source_storage_key,
          generation: '1',
          source_sha256: envelope.source_sha256,
          inspect_status: 'pending',
        },
      };
    },
  },
  // eSign Slice 15a (#7358 / #7353, step 0): envelope-to-folder assignment (at most one folder per envelope); user or system context only, agent reads none.
  'ludy_sign.envelope_folder': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const folder = signFolderRow(o);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.folder', values: folder },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          folder_id: folder.id,
          assigned_by: o.owner,
        },
      };
    },
  },
  // eSign Wave 4 Slice 30 (#7829, step 0): multi-installment payment schedule row bound to an envelope; user or system context only, agent reads none.
  'ludy_sign.envelope_installment': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          seq: 1,
          label: 'Installment 1 - Deposit',
          amount: '5000000.0000',
          currency: 'VND',
          memo_token: `TT-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
          status: 'pending',
          created_by: o.owner,
        },
      };
    },
  },
  // eSign Slice 4e (#3821): post-signature agreement terms, renewal notice windows, and milestone obligations bound to an envelope.
  'ludy_sign.envelope_obligation': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          counterparty_name: 'Cong ty TNHH Doi Tac Mau',
          effective_date: '2026-11-01',
          expiry_date: '2027-10-31',
          renewal_notice_days: 30,
          contract_value: '24000000.0000',
          currency: 'VND',
          obligations_json: '[]',
          status: 'confirmed',
          confirmed_by: o.owner,
          created_by: o.owner,
        },
      };
    },
  },
  // #6023 Slice 7c-4 (eSign Wave 2): per-page extracted PDF/DOCX text for Contract Vault full-text search; agent reads none.
  'ludy_sign.envelope_page_text': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          doc_index: 1,
          page_number: 1,
          page_text: 'RLS matrix page text',
        },
      };
    },
  },
  // eSign Wave 54A Slice 189 (#13039): persistent post-seal handoff ledger row bound to an envelope; user or system context only, agent reads none.
  'ludy_sign.envelope_post_seal_state': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          envelope_id: envelope.id,
          contract_direction: 'revenue',
          ops_status: 'pending',
          updated_by: o.owner,
        },
      };
    },
  },
  // eSign Slice 15a (#7358 / #7353, step 0): per-member starred envelope state (AUTHOR_ONLY); read and written by that member alone in a user context.
  'ludy_sign.envelope_star': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          user_id: o.owner,
          envelope_id: envelope.id,
        },
      };
    },
  },
  // eSign Slice 1 (#3330 / #3323): placed signature/input field on a PDF page assigned to one signer.
  'ludy_sign.field': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          field_type: 'signature',
          page_number: 1,
          x_norm: '0.100000',
          y_norm: '0.100000',
          w_norm: '0.300000',
          h_norm: '0.080000',
          required: 'true',
          proposed_by_ai: 'false',
        },
      };
    },
  },
  // eSign Slice 15a (#7358 / #7353, step 0): per-org custom eSign folder; user or system context only, agent reads none.
  'ludy_sign.folder': { make: (o) => ({ row: signFolderRow(o) }) },
  // eSign Slice 5e (#4443, step 0 via #4438): sender-side KYC attachment verification check bound to an envelope, an attachment field, and a file.
  'ludy_sign.kyc_check': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      const field = {
        org_id: o.id,
        id: randomUUID(),
        envelope_id: envelope.id,
        signer_id: signer.id,
        field_type: 'attachment',
        page_number: 1,
        x_norm: '0.100000',
        y_norm: '0.100000',
        w_norm: '0.300000',
        h_norm: '0.080000',
        required: 'true',
        proposed_by_ai: 'false',
      };
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
          { table: 'ludy_sign.field', values: field },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          field_id: field.id,
          file_id: o.file,
          file_sha256: hex64(),
          status: 'pending',
          mode: 'deterministic',
          findings_json: '{}',
        },
      };
    },
  },
  // Definer-only machinery (eSign Wave 43-CA Step 0, #12482, #12483): per-member personal Remote Signing CA credentials with encrypted secret_envelope (owner_user_id author-only). Lands in PENDING_TABLES before its migration.
  'ludy_sign.member_ca_connection': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        owner_user_id: o.owner,
        provider: 'sandbox',
        label: 'RLS matrix member sandbox CA',
        status: 'active',
        key_id: 'rls-matrix',
        secret_envelope: '\\x00',
      },
    }),
  },
  // eSign Slice 4a (#3817): a member's own saved handwritten or typed signature and initials (one row per member and kind), read and written by that member alone in a user context.
  'ludy_sign.member_signature': {
    noInsertControl:
      'one saved row per member and kind (UNIQUE (org_id, user_id, kind)); a member writes their own through sign.member_signature.upsert (stamps-and-saved-signatures.db.test.ts tests it)',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        user_id: o.owner,
        kind: 'signature',
        signature_kind: 'draw',
        signature_png_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        image_sha256: hex64(),
        width_px: 1,
        height_px: 1,
      },
    }),
  },
  // eSign Wave 35B Slice 102 (#10246 Step 0 -> #10247): audit & monthly cap reservation log for opt-in ZNS/BYO SMS delivery (zero raw OTP codes or phone numbers persisted); user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.messaging_delivery': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          channel: 'zns',
          kind: 'otp',
          month_key: '2026-12',
          cost_vnd: '350.0000',
          status: 'queued',
        },
      };
    },
  },
  // eSign Wave 35B Slice 102 (#10246 Step 0 -> #10247): per-org opt-in BYO Zalo ZNS & SMS messaging settings (UNIQUE (org_id), disabled by default); user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.messaging_settings': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin with fresh MFA writes it through its command',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        zns_enabled: 'false',
        sms_enabled: 'false',
        zns_unit_cost_vnd: '0.0000',
        zns_monthly_cap_vnd: '0.0000',
        sms_monthly_cap: 0,
        updated_by: o.owner,
      },
    }),
  },
  // eSign Wave 37D Slice 106 (#11262 Step 0): per-org opt-in BYO PDF document sealing certificate config (UNIQUE (org_id), disabled by default, PKCS#12 or CSC Cloud HSM API); user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.org_seal_config': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin with fresh MFA writes it through its command',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        enabled: 'false',
        mode: 'self_signed',
        updated_by: o.owner,
      },
    }),
  },
  // eSign Slice 4a (#3817): corporate or title stamp image managed by owners and admins and readable by org members and the system export context.
  'ludy_sign.org_stamp': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix stamp ${tag()}`,
        stamp_kind: 'company',
        file_id: o.file,
        stamp_png_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        image_sha256: hex64(),
        width_px: 1,
        height_px: 1,
        status: 'active',
        created_by: o.owner,
      },
    }),
  },
  // eSign Slice 5d (#4442, step 0 via #4438): contract playbook evaluation findings bound to one envelope.
  'ludy_sign.playbook_check': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          source_sha256: envelope.source_sha256,
          mode: 'deterministic',
          findings_json: '[]',
          created_by: o.owner,
        },
      };
    },
  },
  // eSign Slice 5d (#4442, step 0 via #4438): org-editable SME contract playbook checklist rule.
  'ludy_sign.playbook_rule': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        title: `RLS matrix playbook rule ${tag()}`,
        guidance: 'Cap breach penalty at 8 percent of breached obligation value.',
        severity: 'warn',
        match_keywords: '{phat}',
        active: 'true',
        created_by: o.owner,
      },
    }),
  },
  // eSign Slice 11a (#6519, step 0): per-org custom auto-reminder cadence settings (UNIQUE (org_id)); user or system context only, agent reads none.
  'ludy_sign.reminder_settings': {
    noInsertControl: 'one row per org (UNIQUE (org_id)); only an owner or admin of the org writes it, through its command',
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        auto_remind_enabled: 'true',
        first_reminder_days: 3,
        repeat_every_days: 3,
        max_reminders: 3,
        updated_by: o.owner,
      },
    }),
  },
  // eSign Slice 1 (#3330 / #3323): recipient required to sign an envelope.
  'ludy_sign.signer': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: signSignerRow(o.id, envelope.id),
      };
    },
  },
  // eSign Wave 37C Slice 105 (#11262 Step 0): privacy-preserving page-by-page signer engagement telemetry bound to an envelope and signer; user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.signer_page_view': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          signer_id: signer.id,
          page_number: 1,
          dwell_ms: 5000,
          view_count: 1,
        },
      };
    },
  },
  // eSign Slice 1 (#3330 / #3323): append-only, hash-chained audit event per envelope (unique seq per envelope).
  'ludy_sign.signing_event': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      return {
        setup: [{ table: 'ludy_sign.envelope', values: envelope }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          envelope_id: envelope.id,
          seq: 1,
          event_type: 'envelope_created',
          actor_type: 'user',
          actor_label: 'RLS matrix owner',
          document_sha256: envelope.source_sha256,
          event_hash: hex64(),
          payload_json: '{}',
        },
      };
    },
  },
  // Definer-only machinery (#3330 / #3323): short-lived hashed email OTP records bound to a signer and signing token.
  'ludy_sign.signing_otp': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      const token = signTokenRow(o.id, envelope.id, signer.id, o.owner);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
          { table: 'ludy_sign.signing_token', values: token },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          signer_id: signer.id,
          signing_token_id: token.id,
          email: 'signer@rls.test',
          otp_sha256: hex64(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          attempts: 0,
        },
      };
    },
  },
  // Definer-only machinery (#3330 / #3323): hashed single-use access capabilities backing /-/sign#<token>.
  'ludy_sign.signing_token': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const signer = signSignerRow(o.id, envelope.id);
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.signer', values: signer },
        ],
        row: signTokenRow(o.id, envelope.id, signer.id, o.owner),
      };
    },
  },
  // eSign Slice 2a (#3510): reusable signing template whose source_file_id is a logical ref to ludy_kernel.file.
  'ludy_sign.template': { make: (o) => ({ row: signTemplateRow(o) }) },
  // eSign Slice 9a (#6346, step 0): default internal pre-send approver configured on a template; agent reads none.
  'ludy_sign.template_approver': {
    make: (o) => {
      const template = signTemplateRow(o);
      return {
        setup: [{ table: 'ludy_sign.template', values: template }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template.id,
          step_order: 1,
          approver_user_id: o.owner,
        },
      };
    },
  },
  // eSign Wave 37A-2 Slice 103 (#11262 Step 0): per-org opt-in open-standard external template catalog source (disabled by default, HTTPS catalog URL); user or system context only, agent reads none. Lands in PENDING_TABLES before its migration.
  'ludy_sign.template_catalog_source': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix catalog ${tag()}`,
        base_url: 'https://catalog.example.test/index.json',
        enabled: 'false',
        created_by: o.owner,
      },
    }),
  },
  // Definer-only machinery (eSign Slice 2a, #3510): hashed capability tokens (token_sha256) for public self-service template links.
  'ludy_sign.template_direct_link': {
    make: (o) => {
      const template = signTemplateRow(o);
      return {
        setup: [{ table: 'ludy_sign.template', values: template }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template.id,
          token_sha256: hex64(),
          enabled: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // eSign Slice 7a-2 (#5435 / #5437, step 0): ordered child PDF/DOCX parts (1..5) bound to one eSign template.
  'ludy_sign.template_document': {
    update: { set: 'updated_at = updated_at' },
    make: (o) => {
      const template = signTemplateRow(o);
      return {
        setup: [{ table: 'ludy_sign.template', values: template }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template.id,
          doc_index: 1,
          title: 'RLS matrix template document',
          file_id: o.file,
          storage_key: template.source_storage_key,
          generation: '1',
          source_sha256: template.source_sha256,
          inspect_status: 'pending',
        },
      };
    },
  },
  // eSign Slice 2a (#3510): normalized PDF field placeholder tied to a template and one template role.
  'ludy_sign.template_field': {
    make: (o) => {
      const template = signTemplateRow(o);
      const templateRole = signTemplateRoleRow(o.id, template.id);
      return {
        setup: [
          { table: 'ludy_sign.template', values: template },
          { table: 'ludy_sign.template_role', values: templateRole },
        ],
        row: {
          org_id: o.id,
          id: randomUUID(),
          template_id: template.id,
          template_role_id: templateRole.id,
          field_type: 'signature',
          page_number: 1,
          x_norm: '0.100000',
          y_norm: '0.100000',
          w_norm: '0.300000',
          h_norm: '0.080000',
          required: 'true',
        },
      };
    },
  },
  // eSign Slice 2a (#3510): reusable signer role preset on a template.
  'ludy_sign.template_role': {
    make: (o) => {
      const template = signTemplateRow(o);
      return {
        setup: [{ table: 'ludy_sign.template', values: template }],
        row: signTemplateRoleRow(o.id, template.id),
      };
    },
  },
  // Definer-only machinery (eSign Slice 5b, #4440, step 0 via #4438): outbound webhook endpoint with broker-sealed HMAC secret_envelope.
  'ludy_sign.webhook': {
    make: (o) => ({ row: signWebhookRow(o) }),
  },
  // Definer-only machinery (eSign Slice 5b, #4440, step 0 via #4438): outbound webhook delivery log carrying safe metadata only.
  'ludy_sign.webhook_delivery': {
    make: (o) => {
      const envelope = signEnvelopeRow(o);
      const webhook = signWebhookRow(o);
      const id = randomUUID();
      return {
        setup: [
          { table: 'ludy_sign.envelope', values: envelope },
          { table: 'ludy_sign.webhook', values: webhook },
        ],
        row: {
          org_id: o.id,
          id,
          webhook_id: webhook.id,
          envelope_id: envelope.id,
          event_type: 'sign.envelope.completed',
          status: 'queued',
          payload_json: JSON.stringify({
            eventId: id,
            eventType: 'sign.envelope.completed',
            occurredAt: '2026-11-22T00:00:00.000Z',
            orgId: o.id,
            envelopeId: envelope.id,
            status: 'completed',
          }),
        },
      };
    },
  },
  // A channel's daily count of followers (#645), recorded by the worker: one per channel and day.
  'ludy_social.account_snapshot': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, captured_on: '2026-10-20', followers: 120 },
      };
    },
  },
  // Definer-only machinery (Social external REST API v1, #13453, step 0): scoped org API keys storing SHA-256 key hashes only.
  'ludy_social.api_key': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        name: `RLS matrix Social API key ${tag()}`,
        key_prefix: `ludy_${'sk'}_${'0'.repeat(8)}`,
        key_sha256: hex64(),
        scopes: '{social:read}',
        created_by: o.owner,
      },
    }),
  },
  // A banned or sensitive phrase of the org (#1055), warned or blocked before approval. One per normalized phrase and
  // org, so each row gets its own phrase however many rows an org gets.
  'ludy_social.banned_word': {
    make: (o) => {
      const phrase = `rls matrix ${tag()}`;
      return { row: { org_id: o.id, id: randomUUID(), phrase, normalized: phrase, level: 'warn', created_by: o.owner } };
    },
  },
  // An org's link-in-bio page (#707), and a day's clicks on one of its links; only the page's definer counts clicks.
  'ludy_social.bio_click': {
    make: (o) => {
      const page = socialBioPageRow(o);
      return { setup: [{ table: 'ludy_social.bio_page', values: page }], row: { org_id: o.id, page_id: page.id, target: 'button:0', day: '2026-10-20', clicks: 2 } };
    },
    noInsertControl: 'only the bio page definer counts clicks, for a visitor following a link; tenant roles may only read them',
  },
  // Consent record per public bio page inquiry submission (#6828, step 0): stores consent_version and consented_at without duplicating PII; lands in PENDING_TABLES before its migration.
  'ludy_social.bio_inquiry': {
    make: (o) => {
      const page = socialBioPageRow(o);
      return {
        setup: [{ table: 'ludy_social.bio_page', values: page }],
        row: { org_id: o.id, id: randomUUID(), page_id: page.id, consent_version: 'v1-draft-pending-62' },
      };
    },
  },
  'ludy_social.bio_page': { make: (o) => ({ row: socialBioPageRow(o) }) },
  // The org's brand voice for AI drafts, or one channel's (#741).
  'ludy_social.brand_voice': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), description: 'RLS matrix voice', updated_by: o.owner } }) },
  // A private calendar feed of the org's posts (#862): the SHA-256 of its token, who made it, its revocation.
  'ludy_social.calendar_feed': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), token_sha256: hex64(), created_by: o.owner } }) },
  // A team's note on calendar dates (#794): a title over one day or a range, with a colour from the app's palette.
  'ludy_social.calendar_note': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), starts_on: '2026-10-20', ends_on: '2026-10-22', title: 'RLS matrix note', created_by: o.owner, updated_by: o.owner } }) },
  // Offline-to-online campaign QR studio codes and zero-PII daily scan counters (#12630, Wave H4 Step 0).
  'ludy_social.campaign_qr': { make: (o) => ({ row: socialCampaignQrRow(o) }) },
  'ludy_social.campaign_qr_scan_daily': {
    make: (o) => {
      const qr = socialCampaignQrRow(o);
      return {
        setup: [{ table: 'ludy_social.campaign_qr', values: qr }],
        row: { org_id: o.id, id: randomUUID(), campaign_qr_id: qr.id, scan_date: '2026-10-20', scan_count: 3 },
      };
    },
    noInsertControl: 'only the campaign QR redirect definer counts daily scans, for a visitor scanning the code; tenant roles may only read them',
  },
  // A channel's options for the composer (#1120, a Pinterest board's sections), cached per connection and kind: asked
  // for by a member, filled in by the worker. One row per connection and kind, so each row gets its own fresh
  // connection however many rows an org gets.
  'ludy_social.channel_option': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, kind: 'pinterest_section', status: 'pending', requested_at: new Date().toISOString() },
      };
    },
  },
  // The review policy of a channel (S9, issue #394): how many people approve a variant, and whether its reviewers
  // are reminded (#703), one row per connection.
  'ludy_social.channel_policy': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, channel_connection_id: connection.id, approvals_required: 2, updated_by: o.owner },
      };
    },
  },
  // A saved set of channels for the composer (#774): a name and the connections it picks.
  'ludy_social.channel_set': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), name: `RLS matrix set ${randomUUID().slice(0, 6)}`, updated_by: o.owner } }) },
  // The org's team chat for Social alerts (#863): a Telegram or Discord target, sealed, and the kinds it gets.
  'ludy_social.chat_alert': { make: (o) => ({ row: chatAlertRow(o) }) },
  // Definer-only machinery: the sealed target of the org's team chat alert (#863), one row per alert. The envelope is
  // opaque bytes here; only the vault in the worker opens a real one.
  'ludy_social.chat_alert_target': {
    make: (o) => {
      const alert = chatAlertRow(o);
      return {
        setup: [{ table: 'ludy_social.chat_alert', values: alert }],
        row: { org_id: o.id, alert_id: alert.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // The weekly digest's sent marker (#1104): the worker's sweep writes one row per org and ISO week, so each row gets
  // its own week however many rows an org gets.
  'ludy_social.digest_week': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), iso_week: `${digestWeekYear++}-W01` } }) },
  // The worker's last bring-in of a channel's posts published outside Crove (#1054): one row per connection, so each
  // row gets its own fresh connection.
  'ludy_social.external_import': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, found: 2 },
      };
    },
  },
  // A post a channel published outside Crove (#1054), brought in by the worker for its counts: one row per connection
  // and platform id.
  'ludy_social.external_post': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, external_post_id: `rls_${tag()}`, published_at: '2026-10-20T00:00:00Z' },
      };
    },
  },
  // A metrics snapshot of a published variant (S8, issue #238): append-only, one per capture key.
  // An org's label for posts (#639): a name and a colour from the app's palette.
  // A blog feed an org drafts posts from (#708).
  'ludy_social.feed': { make: (o) => ({ row: socialFeedRow(o) }) },
  // An item of a feed, once it became a draft (#708).
  'ludy_social.feed_item': {
    make: (o) => {
      const feed = socialFeedRow(o);
      return { setup: [{ table: 'ludy_social.feed', values: feed }], row: { org_id: o.id, feed_id: feed.id, item_key: hex64(), title: 'RLS matrix item' } };
    },
  },
  // The org's monthly goals (#1056), for the whole org (no connection) or one channel: one row per scope, so each row
  // gets its own fresh connection however many rows an org gets.
  'ludy_social.goal': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), connection_id: connection.id, posts: 12, created_by: o.owner, updated_by: o.owner },
      };
    },
  },
  // An idea on the Social ideas board (#701), before it becomes a draft.
  'ludy_social.idea': { make: (o) => ({ row: socialIdeaRow(o) }) },
  // A label on an idea (#701).
  'ludy_social.idea_label': {
    make: (o) => {
      const idea = socialIdeaRow(o);
      const label = socialLabelRow(o);
      return {
        setup: [
          { table: 'ludy_social.idea', values: idea },
          { table: 'ludy_social.label', values: label },
        ],
        row: { org_id: o.id, idea_id: idea.id, label_id: label.id },
      };
    },
  },
  'ludy_social.label': { make: (o) => ({ row: socialLabelRow(o) }) },
  // #12123 (Wave D3, Step 0): one-page campaign landing page (/p/<slug>) and PII-free submission consent/attribution record; land in PENDING_TABLES before their migration.
  'ludy_social.landing_page': { make: (o) => ({ row: socialLandingPageRow(o) }) },
  // #12504 (Wave G1, Step 0): self-service mini-catalog items attached to a landing page (up to 12 items, NUMERIC unit_price, max per-order quantity cap); lands in PENDING_TABLES before its migration.
  'ludy_social.landing_page_catalog_item': {
    make: (o) => {
      const page = socialLandingPageRow(o);
      return {
        setup: [{ table: 'ludy_social.landing_page', values: page }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          page_id: page.id,
          sort_order: 0,
          source_kind: 'custom',
          display_title: 'RLS matrix catalog item',
          unit_price: '100000',
          currency: 'VND',
          vat_rate: '0%',
          max_qty: 5,
          active: 'true',
          created_by: o.owner,
        },
      };
    },
  },
  // #12258 (Step 0): definer-only tombstone/reservation table preserving once-published landing page slugs across deletion and rename; zero login role grants; lands in PENDING_TABLES before its migration.
  'ludy_social.landing_page_slug_tombstone': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        slug: `rls-lp-slug-${tag()}`,
      },
    }),
  },
  'ludy_social.landing_page_submission': {
    make: (o) => {
      const page = socialLandingPageRow(o);
      return {
        setup: [{ table: 'ludy_social.landing_page', values: page }],
        row: { org_id: o.id, id: randomUUID(), page_id: page.id, consent_version: 'v1-draft-pending-62' },
      };
    },
  },
  // A link's preview card (#641), cached per org and URL: asked for by a member, filled in by the worker.
  'ludy_social.link_preview': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), url: `https://example.com/rls-${tag()}`, url_sha256: hex64(), status: 'pending', requested_at: new Date().toISOString() } }),
  },
  // #9894 (Step 0): tainted BYO social listening & review items (staged by webhook definer, worker RSS/owned-mention poll, manual user entry, or sealed mcp_engage_write; triaged by humans; DELETE revoked). Lands in PENDING_TABLES before its migration.
  'ludy_social.listening_item': {
    make: (o) => ({
      row: {
        org_id: o.id,
        id: randomUUID(),
        ingest_channel: 'manual',
        source_label: 'Manual Listening Entry',
        external_id: `rls-${tag()}`,
        platform: 'web',
        item_kind: 'mention',
        body: `RLS matrix listening mention ${tag()}`,
        published_at: '2026-12-18T00:00:00Z',
        sentiment: 'unclassified',
        tainted: 'true',
        actor_origin: 'user',
        status: 'open',
        created_by: o.owner,
      },
    }),
    update: { set: 'updated_at = updated_at' },
  },
  // #9894 (Step 0): org-scoped BYO social listening & review source (user/system read; owner/admin or system write). Lands in PENDING_TABLES before its migration.
  'ludy_social.listening_source': {
    make: (o) => ({ row: socialListeningSourceRow(o) }),
  },
  // #9894 (Step 0): definer-only sealed CredentialBroker HMAC signing secret envelope per BYO listening source (MACHINERY, zero grants to login/tenant roles). Lands in PENDING_TABLES before its migration.
  'ludy_social.listening_source_secret': {
    make: (o) => {
      const source = socialListeningSourceRow(o);
      return {
        setup: [{ table: 'ludy_social.listening_source', values: source }],
        row: { org_id: o.id, id: randomUUID(), source_id: source.id, key_id: 'rls-matrix', envelope: '\\x00' },
      };
    },
  },
  // #12848 (Wave I4, Step 0): unified multi-channel marketing campaign workspace and org-scoped cross-channel asset links. Land in PENDING_TABLES before their migration.
  'ludy_social.marketing_campaign': {
    make: (o) => ({ row: socialMarketingCampaignRow(o) }),
  },
  'ludy_social.marketing_campaign_item': {
    make: (o) => {
      const campaign = socialMarketingCampaignRow(o);
      return {
        setup: [{ table: 'ludy_social.marketing_campaign', values: campaign }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          campaign_id: campaign.id,
          asset_kind: 'social_post',
          asset_id: randomUUID(),
          linked_by: o.owner,
        },
      };
    },
  },
  // A library file taken out of the Social pickers (#1302): at most one archive row per file (a unique key), so every
  // row gets a file of its own.
  'ludy_social.media_archive': {
    make: (o) => {
      const sha256 = hex64();
      const file = { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'archived.jpg', content_type: 'image/jpeg', size_bytes: 1, source: 'social' };
      return { setup: [{ table: 'ludy_kernel.file', values: file }], row: { org_id: o.id, id: randomUUID(), file_id: file.id, archived_by: o.owner } };
    },
  },
  // The credit of a library file saved from a stock photo site (#1106): the photographer, the photo's page and its
  // description, one per file. Each row gets a file of its own, since a file has at most one.
  'ludy_social.media_attribution': {
    make: (o) => {
      const sha256 = hex64();
      const file = { org_id: o.id, id: randomUUID(), sha256, storage_key: `org/${o.id}/${sha256}`, filename: 'stock.jpg', content_type: 'image/jpeg', size_bytes: 1, source: 'social' };
      return {
        setup: [{ table: 'ludy_kernel.file', values: file }],
        row: {
          org_id: o.id,
          id: randomUUID(),
          file_id: file.id,
          provider: 'pexels',
          external_id: `rls-${tag()}`,
          photographer: 'RLS Matrix',
          photographer_url: 'https://www.pexels.com/@rls-matrix',
          source_url: `https://www.pexels.com/photo/rls-${tag()}/`,
          alt_text: 'A photo for the RLS matrix',
          created_by: o.owner,
        },
      };
    },
  },
  // A tag on a media library file (#904): one name per file (case-insensitive), so every row gets its own name.
  'ludy_social.media_tag': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), file_id: o.file, tag: `rls-${tag()}`, created_by: o.owner } }) },
  'ludy_social.metric_snapshot': {
    make: (o) => {
      const { setup, variant } = socialVariantRows(o);
      return {
        setup: [...setup, { table: 'ludy_social.post_variant', values: variant }],
        row: { org_id: o.id, variant_id: variant.id, capture_key: `rls-${tag()}`, metrics: '{}' },
      };
    },
  },
  // A notification for one member (#637), written once per event and person. A restrictive policy shows each member
  // only their own; the factory's rows belong to the owner, the user every member-context actor enters as.
  'ludy_social.notification': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, kind: 'comment', event_id: randomUUID() } }) },
  // A member who turned Social emails off (#579), under the same restrictive policy as the mutes.
  'ludy_social.notification_mail_off': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner } }) },
  // A kind of notification a member turned off (#637), under the same restrictive policy. One row per member and kind:
  // an org's first row (the seeded one) takes the first kind, every later row (a probe, rolled back) another one.
  'ludy_social.notification_mute': {
    make: (o) => {
      const n = muteRows.get(o.id) ?? 0;
      muteRows.set(o.id, n + 1);
      return { row: { org_id: o.id, user_id: o.owner, kind: MUTE_KINDS[n === 0 ? 0 : 1 + ((n - 1) % (MUTE_KINDS.length - 1))] ?? 'comment' } };
    },
  },
  // An occasion of the campaign pack an org switched off (#8318): one row per org and occasion (PRIMARY KEY (org_id, id),
  // UNIQUE (org_id, occasion)). An org's first row (the seeded one) takes the first occasion, every later row (a probe, rolled back) another one.
  'ludy_social.occasion_off': {
    make: (o) => {
      const n = occasionOffRows.get(o.id) ?? 0;
      occasionOffRows.set(o.id, n + 1);
      return {
        row: {
          org_id: o.id,
          id: randomUUID(),
          occasion: OCCASION_OFF_IDS[n === 0 ? 0 : 1 + ((n - 1) % (OCCASION_OFF_IDS.length - 1))] ?? 'women_day',
        },
      };
    },
  },
  'ludy_social.post': { make: (o) => ({ row: socialPostRow(o) }) },
  // Append-only review decisions: tenant roles may only read and insert.
  'ludy_social.post_approval': {
    make: (o) => {
      const { setup, variant } = socialVariantRows(o);
      return {
        setup: [...setup, { table: 'ludy_social.post_variant', values: variant }],
        row: {
          org_id: o.id,
          post_id: variant.post_id,
          variant_id: variant.id,
          revision: 1,
          content_hash: ZERO_HASH,
          decision: 'approved',
          decided_by: o.owner,
          snapshot: '{}',
        },
      };
    },
  },
  // An internal comment on a post (#582), by a member, never published.
  'ludy_social.post_comment': {
    make: (o) => {
      const post = socialPostRow(o);
      return {
        setup: [{ table: 'ludy_social.post', values: post }],
        row: { org_id: o.id, post_id: post.id, author_user_id: o.owner, body: 'RLS matrix comment' },
      };
    },
  },
  // An image of a post (issue #372): a file of the org, at a position in the post's media list.
  // A label on a post (#639).
  'ludy_social.post_label': {
    make: (o) => {
      const post = socialPostRow(o);
      const label = socialLabelRow(o);
      return {
        setup: [
          { table: 'ludy_social.post', values: post },
          { table: 'ludy_social.label', values: label },
        ],
        row: { org_id: o.id, post_id: post.id, label_id: label.id },
      };
    },
  },
  'ludy_social.post_media': {
    make: (o) => {
      const post = socialPostRow(o);
      return { setup: [{ table: 'ludy_social.post', values: post }], row: { org_id: o.id, post_id: post.id, file_id: o.file, position: 1 } };
    },
  },
  'ludy_social.post_variant': {
    make: (o) => {
      const { setup, variant } = socialVariantRows(o);
      return { setup, row: variant };
    },
  },
  // A saved version of a post's content (#1021), numbered per post. Each row gets its own post, so the per-post unique
  // number never collides however many rows an org gets.
  'ludy_social.post_version': {
    make: (o) => {
      const post = socialPostRow(o);
      return {
        setup: [{ table: 'ludy_social.post', values: post }],
        row: { org_id: o.id, id: randomUUID(), post_id: post.id, number: 1, revision: 1, body: 'RLS matrix version', created_by: o.owner },
      };
    },
  },
  // A hold on all of an org's publishing (#946), by an owner or admin with a reason. The commands keep one live hold per
  // org under an advisory lock; the table has no unique index, so an org's rows may all be live.
  'ludy_social.publish_hold': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), reason: `RLS matrix hold ${tag()}`, held_by: o.owner } }) },
  // One queue per connection, so every queue row gets its own connection.
  'ludy_social.queue': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return { setup: [{ table: 'ludy_kernel.channel_connection', values: connection }], row: { org_id: o.id, channel_connection_id: connection.id } };
    },
  },
  'ludy_social.queue_slot': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      const queue = { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id };
      return {
        setup: [
          { table: 'ludy_kernel.channel_connection', values: connection },
          { table: 'ludy_social.queue', values: queue },
        ],
        row: { org_id: o.id, queue_id: queue.id, weekday: 1, minute: 540 },
      };
    },
  },
  // An org's white-label branding of its client reports (#1053): a display name, the logo as a small inline data URL
  // (here the eight bytes of a PNG signature), an accent colour. The commands keep one per org under an advisory lock;
  // the table has no unique index, so an org may get several rows.
  'ludy_social.report_branding': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), display_name: `RLS agency ${tag()}`, logo: 'data:image/png;base64,iVBORw0KGgo=', accent: '#1d4ed8', updated_by: o.owner } }),
  },
  // A client report link of a period (#643): the SHA-256 of its token, the period, the channels (none: all), an expiry.
  'ludy_social.report_link': {
    make: (o) => ({
      row: { org_id: o.id, id: randomUUID(), token_sha256: hex64(), period_start: '2026-10-01T00:00:00Z', period_end: '2026-11-01T00:00:00Z', created_by: o.owner, expires_at: new Date(Date.now() + 86_400_000).toISOString() },
    }),
  },
  // A schedule that mails the client report (#704): weekly or monthly, its period, channels and recipients.
  'ludy_social.report_schedule': { make: (o) => ({ row: socialReportScheduleRow(o) }) },
  // One time a schedule sent (or a test send): the period, written by the worker or an owner's test.
  'ludy_social.report_schedule_run': {
    make: (o) => {
      const schedule = socialReportScheduleRow(o);
      return {
        setup: [{ table: 'ludy_social.report_schedule', values: schedule }],
        row: { org_id: o.id, id: randomUUID(), schedule_id: schedule.id, kind: 'scheduled', period_start: '2026-10-12T00:00:00Z', period_end: '2026-10-19T00:00:00Z' },
      };
    },
  },
  // An item of the org's review checklist (#1105), ticked by a reviewer before approving: for every channel (no
  // connection) or one channel, at a position. The table has no unique index (the commands keep at most 10 items per
  // org under an advisory lock), so the rows of an org may share a position; each row gets its own fresh connection.
  'ludy_social.review_check': {
    make: (o) => {
      const connection = channelConnectionRow(o);
      return {
        setup: [{ table: 'ludy_kernel.channel_connection', values: connection }],
        row: { org_id: o.id, id: randomUUID(), channel_connection_id: connection.id, position: 0, label: `RLS matrix check ${tag()}`, created_by: o.owner },
      };
    },
  },
  // What a client said through a review link (#589): only the review definer adds rows, for a client with the link;
  // members read them.
  'ludy_social.review_feedback': {
    make: (o) => {
      const link = socialReviewLinkRow(o);
      return {
        setup: [
          { table: 'ludy_social.post', values: link.post },
          { table: 'ludy_social.review_link', values: link.row },
        ],
        row: { org_id: o.id, link_id: link.row.id, post_id: link.post.id, reviewer_name: 'RLS matrix client', verdict: 'comment', body: 'RLS matrix feedback' },
      };
    },
    noInsertControl: 'only the review definer adds rows, for a client holding the link; tenant roles may only read them',
  },
  // A client review link of a post (#589): the hash of its token, its expiry (at most 31 days ahead) and its revocation.
  'ludy_social.review_link': {
    make: (o) => {
      const link = socialReviewLinkRow(o);
      return { setup: [{ table: 'ludy_social.post', values: link.post }], row: link.row };
    },
  },
  // A post of a plan review link (#902): a plan link names no post, its posts are these rows, one per post of a link,
  // so every row gets its own link and post. Members read them; the create command adds them once.
  'ludy_social.review_link_post': {
    make: (o) => {
      const post = socialPostRow(o);
      const link = { org_id: o.id, id: randomUUID(), kind: 'plan', token_sha256: hex64(), created_by: o.owner, expires_at: new Date(Date.now() + 86_400_000).toISOString() };
      return {
        setup: [
          { table: 'ludy_social.post', values: post },
          { table: 'ludy_social.review_link', values: link },
        ],
        row: { org_id: o.id, id: randomUUID(), link_id: link.id, post_id: post.id, position: 0 },
      };
    },
  },
  // A member's saved view of the posts (#1300): a name and the filters it applies, private or shared with the org,
  // under a restrictive policy that shows a private view to its owner alone; the factory's rows belong to the owner,
  // the user every member-context actor enters as. One name per member, so every row gets its own.
  'ludy_social.saved_view': {
    make: (o) => ({ row: { org_id: o.id, id: randomUUID(), user_id: o.owner, name: `rls-${tag()}`, filters: '{"assignee":"me"}' } }),
  },
  // A saved snippet of text (#584): hashtags, a signature or a whole post to start from.
  // A post's link as Crove shortened it when the variant went out (#706); the worker writes it.
  'ludy_social.short_link': {
    make: (o) => {
      const { setup, link } = socialShortLinkRows(o);
      return { setup, row: link };
    },
  },
  // A day's clicks on a short link (#706): only the redirect's definer counts them; members read them.
  'ludy_social.short_link_click': {
    make: (o) => {
      const { setup, link } = socialShortLinkRows(o);
      return { setup: [...setup, { table: 'ludy_social.short_link', values: link }], row: { org_id: o.id, short_link_id: link.id, day: '2026-10-20', clicks: 3 } };
    },
    noInsertControl: 'only the redirect definer counts clicks, for a visitor following the link; tenant roles may only read them',
  },
  'ludy_social.snippet': { make: (o) => ({ row: { org_id: o.id, name: `rls-${tag()}`, body: '#rls', created_by: o.owner } }) },
  // The org's logo watermark for post images (#834): the logo file, a corner, a size and an opacity.
  'ludy_social.watermark': { make: (o) => ({ row: { org_id: o.id, id: randomUUID(), file_id: o.file, corner: 'bottom_right', scale_percent: 20, opacity_percent: 80, updated_by: o.owner } }) },
};

function insertSql(row: Row): { text: string; values: Array<string | number> } {
  const columns = Object.keys(row.values);
  return {
    text: `INSERT INTO ${row.table} (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    values: Object.values(row.values),
  };
}

function updateSql(update: SetupUpdate): { text: string; values: Array<string | number> } {
  const setEntries = Object.entries(update.set);
  const whereEntries = Object.entries(update.where);
  const setSql = setEntries.map(([c], i) => `"${c}" = $${i + 1}`).join(', ');
  const whereSql = whereEntries.map(([c], i) => `"${c}" = $${setEntries.length + i + 1}`).join(' AND ');
  return {
    text: `UPDATE ${update.table} SET ${setSql} WHERE ${whereSql}`,
    values: [...setEntries.map(([, v]) => v), ...whereEntries.map(([, v]) => v)],
  };
}

interface Relation {
  name: string;
  kind: string;
  rls: boolean;
  owner: string;
  // The column le_scope checks: legal_entity_id, id for ludy_kernel.legal_entity, or null for an org-wide table.
  entityColumn: string | null;
  // Whether the table has a nullable legal_entity_id (NULLABLE_ENTITY_SCOPED or NULLABLE_ENTITY_UNSCOPED).
  nullableEntity: boolean;
}

// Creates the database, applies the migrations and reads the catalog before the cases are collected, so every
// relation with org_id becomes its own describe block.
async function prepare() {
  const dbName = `ludy_test_rls_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const root = new pg.Client({ connectionString: ADMIN });
  await root.connect();
  await root.query(`CREATE DATABASE ${dbName}`);
  await root.end();
  const url = new URL(ADMIN as string);
  url.pathname = `/${dbName}`;
  const adminUrl = url.toString();
  let admin: pg.Client | undefined;
  try {
    await migrate({ adminUrl, dir: MIGRATIONS });
    const dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    AI_RUN_FEATURE = (await aiRunFeature(admin)).cols ? { feature: 'notes.summary' } : {};
    const { rows } = await admin.query<Relation>(
      `SELECT pg_catalog.format('%I.%I', n.nspname, c.relname) AS name, c.relkind::text AS kind, c.relrowsecurity AS rls,
              pg_catalog.pg_get_userbyid(c.relowner) AS owner,
              CASE
                WHEN c.oid = 'ludy_kernel.legal_entity'::regclass THEN 'id'
                WHEN EXISTS (
                  SELECT 1 FROM pg_catalog.pg_attribute a
                  WHERE a.attrelid = c.oid AND a.attname = 'legal_entity_id' AND a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped)
                THEN 'legal_entity_id'
              END AS "entityColumn",
              EXISTS (
                SELECT 1 FROM pg_catalog.pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'legal_entity_id' AND NOT a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped)
                AS "nullableEntity"
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped)
       ORDER BY 1`,
    );
    return { dbName, adminUrl, relations: rows, dbIds };
  } catch (error) {
    const cleanup = new pg.Client({ connectionString: ADMIN });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await cleanup.end();
    throw error;
  } finally {
    await admin?.end().catch(() => {});
  }
}

const setup = ADMIN ? await prepare() : undefined;
const suite = setup ? describe : describe.skip;
const relations = setup?.relations ?? [];

type Op = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
type Outcome = { ok: true; rows: Array<{ org: string }>; rowCount: number } | { ok: false; code: string; message: string };
type SweepOutcome = { ok: true; visible: number; changed: number } | { ok: false; code: string; message: string };

suite('generated cross-org RLS matrix on PostgreSQL (T8)', () => {
  const { dbName, adminUrl, dbIds } = setup ?? { dbName: '', adminUrl: '', dbIds: undefined as DbIdentifiers | undefined };
  const clients: pg.Client[] = [];
  let pool: pg.Pool | undefined;
  const orgs: Record<'A' | 'B', OrgFixture> = {} as Record<'A' | 'B', OrgFixture>;
  let admin: pg.Client;

  interface Actor {
    name: string;
    role: string;
    client: pg.Client;
    // The org whose context the actor runs in, or null for no context.
    org: 'A' | null;
    // The system context of its org (no user, no agent), to which AUTHOR_ONLY's exceptions apply.
    system?: true;
    // The Vy of a member in member mode (ADR-0049): an agent context with the member's rights, for which every write is refused by
    // agent_write_guard (AGENT_FORBIDDEN, 42501) before row-level security answers.
    memberMode?: true;
    enter: (c: pg.Client) => Promise<void>;
  }
  const actors: Actor[] = [];
  // The member of org A, whose own-org controls stand in for the system context's on AUTHOR_ONLY tables.
  let member: Actor;
  // The Vy of a second owner of org A in member mode, and that owner's user id.
  let memberVy: Actor;
  let memberVyUser = '';
  const memberVyReadCatalog = new Set<string>();
  let memberVyAgent = '';
  let memberVyRun = '';
  // A member of org A limited by its external_accountant assignment to one legal entity, a branch with no rows: it
  // must see, write and change none of the rows the factories seed (all in org A's default entity).
  let scoped: Actor;
  let branch = '';
  // The member-mode twin of `scoped` (#2822): the Vy of that same branch-limited accountant, in member mode. Its seal carries the member's
  // entity scope, so it must reach no row of another entity either; the org-wide member-mode actor above is an owner with scope '*'.
  let scopedVy: Actor;
  let scopedVyUser = '';
  // Plain people of org A with no branch scope and no assigned role: an admin, a member and a viewer. The ludy_hr tables are owner and admin only, so only the admin
  // reaches them (the check below, #2715).
  let adminPerson: Actor;
  let adminPersonUser = '';
  let plainMember: Actor;
  let plainMemberUser = '';
  let viewerPerson: Actor;
  let viewerPersonUser = '';
  let invitedProjectMember: Actor;
  let invitedProjectMemberUser = '';
  // privileges[table][role] = the table privileges the role holds.
  const privileges = new Map<string, Map<string, Set<Op>>>();

  async function connect(url: string) {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    clients.push(client);
    return client;
  }

  async function adminTx(rows: Row[], updates?: SetupUpdate[], after?: Row[]) {
    const insertRows = async (batch: Row[]) => {
      for (const row of batch) {
        const q = insertSql(row);
        if (row.unguarded && !UNGUARDED_TABLES.has(row.table)) throw new Error(`${row.table} may not be seeded with its triggers set aside`);
        if (row.unguarded) await admin.query('SET LOCAL session_replication_role = replica');
        await admin.query(q.text, q.values);
        if (row.unguarded) await admin.query('SET LOCAL session_replication_role = DEFAULT');
      }
    };
    await admin.query('BEGIN');
    try {
      await insertRows(rows);
      for (const update of updates ?? []) {
        const q = updateSql(update);
        await admin.query(q.text, q.values);
      }
      if (after?.length) await insertRows(after);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  // Runs one probe in its own transaction as the actor and always rolls back.
  async function probe(actor: Actor, run: (c: pg.Client) => Promise<pg.QueryResult>): Promise<Outcome> {
    const c = actor.client;
    await c.query('BEGIN');
    try {
      await actor.enter(c);
      try {
        const result = await run(c);
        return { ok: true, rows: result.rows as Array<{ org: string }>, rowCount: result.rowCount ?? 0 };
      } catch (error) {
        const e = error as { code?: string; message: string };
        return { ok: false, code: e.code ?? '', message: e.message };
      }
    } finally {
      await c.query('ROLLBACK');
    }
  }

  // Runs a statement with no WHERE clause that reads no column, so only the policies of its own command apply (a
  // WHERE clause would also apply the SELECT policies and hide a leak in an UPDATE or DELETE policy). Returns how
  // many rows it changed next to how many the actor could see, or null when the statement failed (nothing changed:
  // an append-only trigger or a foreign key may refuse it).
  async function sweepRun(actor: Actor, table: string, statement: string, params: string[]): Promise<SweepOutcome> {
    const c = actor.client;
    await c.query('BEGIN');
    try {
      await actor.enter(c);
      const { rows } = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      try {
        const result = await c.query(statement, params);
        return { ok: true, visible: rows[0]?.n ?? 0, changed: result.rowCount ?? 0 };
      } catch (error) {
        const e = error as { code?: string; message: string };
        return { ok: false, code: e.code ?? '', message: e.message };
      }
    } finally {
      await c.query('ROLLBACK');
    }
  }

  // Runs a no-WHERE blind write in actor's open tx and asks admin via SKIP LOCKED which target IDs remained unlocked before ROLLBACK.
  async function blindUntouchedIds(
    actor: Actor,
    table: string,
    statement: string,
    params: string[],
    checkIds: string[],
  ): Promise<string[]> {
    const c = actor.client;
    await c.query('BEGIN');
    try {
      await actor.enter(c);
      await c.query(statement, params);
      const { rows } = await admin.query<{ id: string }>(
        `SELECT id::text AS id FROM ${table} WHERE org_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE SKIP LOCKED`,
        [orgs.A.id, checkIds],
      );
      return rows.map((r) => r.id).sort();
    } finally {
      await c.query('ROLLBACK');
    }
  }

  function blindUpdateFor(table: string, colsList: string[], blindSet?: string): { sql: string; params: string[] } {
    if (colsList.includes('org_id')) return { sql: `UPDATE ${table} SET org_id = $1`, params: [orgs.A.id] };
    if (colsList.includes('updated_at')) return { sql: `UPDATE ${table} SET updated_at = $1::timestamptz`, params: ['2026-11-01T00:00:00Z'] };
    if (blindSet) return { sql: `UPDATE ${table} SET ${blindSet}`, params: [] };
    throw new Error(`${table} has updatable columns (${colsList.join(', ')}) without org_id or updated_at: add update.blindSet (constant assignment with no column read) to ROW_FACTORIES`);
  }

  const can = (table: string, role: string, op: Op) => privileges.get(table)?.get(role)?.has(op) ?? false;
  // updatable[table][role] = the columns the role may update (all of them for a table-level grant).
  const updatable = new Map<string, Map<string, string[]>>();
  const columnsToUpdate = (table: string, role: string) => updatable.get(table)?.get(role) ?? [];

  function expectDenied(outcome: Outcome, pattern: RegExp, where: string) {
    if (outcome.ok) throw new Error(`${where}: expected 42501 matching ${pattern}, but it succeeded (${outcome.rowCount} rows)`);
    // A 23xxx error would mean the probe row is malformed, so the denial would prove nothing.
    expect(outcome, `${where}: expected 42501 matching ${pattern}`).toMatchObject({ code: '42501', message: expect.stringMatching(pattern) });
  }

  function expectRows(outcome: Outcome, where: string): { rows: Array<{ org: string }>; rowCount: number } {
    if (!outcome.ok) throw new Error(`${where}: expected the statement to run, got ${outcome.code} ${outcome.message}`);
    return outcome;
  }

  // The org A rows the member-mode actor reads of a table: how many, which (by id, where the table has one) and how many rows org A has.
  async function memberVyVisible(table: string) {
    const rule =
      table === 'ludy_meetings.meeting' && memberVyReadCatalog.has('ludy_meetings.meeting')
        ? () => "t.visibility OPERATOR(pg_catalog.=) 'org'::text"
        : MEMBER_VY_READS.get(table);
    const where = `t.org_id OPERATOR(pg_catalog.=) $1::uuid AND (${rule ? rule(memberVyUser) : 'true'})`;
    const { rows: counted } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE ${where}`, [orgs.A.id]);
    const { rows: total } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgs.A.id]);
    const ids = await admin.query<{ id: string }>(`SELECT t.id::text AS id FROM ${table} t WHERE ${where}`, [orgs.A.id]).then(
      (r) => r.rows.map((x) => x.id).sort(),
      () => undefined,
    );
    return { rule, count: counted[0]?.n ?? 0, total: total[0]?.n ?? 0, ids };
  }
  // The denial the matrix expects of an actor's insert: for the Vy in member mode, the guard's AGENT_FORBIDDEN; for everyone else the case's own pattern.
  const guardedWrite = (actor: Actor) => actor.memberMode === true;
  const denialPattern = (actor: Actor, normal: RegExp) => (guardedWrite(actor) ? AGENT_FORBIDDEN : normal);
  // An UPDATE or DELETE of the member-mode actor changes no row. The guard is a row trigger, so it refuses (AGENT_FORBIDDEN) a row the
  // statement reaches; only where member mode is hidden from the rows does the statement run as a no-op: a table it reads none of
  // (MEMBER_VY_READS selects no org A row), or one whose own update or delete policy reaches none of the rows it reads (MEMBER_VY_UNREACHED,
  // explicit, per statement kind). Anywhere else a run with 0 rows fails: the guard must be what refuses (#2822). `seen` counts the
  // no-op runs, so a stale MEMBER_VY_UNREACHED entry fails.
  type Guarded = { table: string; op: 'update' | 'delete'; hidden: boolean; seen: { noop: number } };
  const guardedFor = async (table: string, op: 'update' | 'delete'): Promise<Guarded> => ({
    table,
    op,
    hidden: (await memberVyVisible(table)).count === 0,
    seen: { noop: 0 },
  });
  const unreached = (g: Guarded) =>
    g.hidden ||
    (MEMBER_VY_UNREACHED.get(g.table) ?? []).includes(g.op) ||
    (g.table === 'ludy_meetings.meeting' && memberVyReadCatalog.has('ludy_meetings.meeting'));
  function expectGuarded(outcome: Outcome, g: Guarded, where: string) {
    if (outcome.ok) {
      expect(outcome.rowCount, `${where}: rows changed by member mode`).toBe(0);
      expect(unreached(g), `${where}: ran with 0 rows instead of the guard's AGENT_FORBIDDEN, on a table member mode is not hidden from (MEMBER_VY_UNREACHED)`).toBe(true);
      g.seen.noop += 1;
    } else expectDenied(outcome, AGENT_FORBIDDEN, where);
  }
  // The same for a statement run as a sweep: a failure must be the guard's own (AGENT_FORBIDDEN, 42501), never any other error.
  function expectGuardedSweep(swept: SweepOutcome, g: Guarded, where: string) {
    if (swept.ok) {
      expect(swept.changed, `${where}: rows changed by member mode`).toBe(0);
      expect(unreached(g), `${where}: ran with 0 rows instead of the guard's AGENT_FORBIDDEN, on a table member mode is not hidden from (MEMBER_VY_UNREACHED)`).toBe(true);
      g.seen.noop += 1;
    } else expect(swept, `${where}: the sweep's refusal`).toEqual({ ok: false, code: '42501', message: 'AGENT_FORBIDDEN' });
  }
  // A MEMBER_VY_UNREACHED entry whose statements all reached the guard is stale.
  function expectUnreachedUsed(g: Guarded) {
    if (
      (MEMBER_VY_UNREACHED.get(g.table) ?? []).includes(g.op) ||
      (g.table === 'ludy_meetings.meeting' && memberVyReadCatalog.has('ludy_meetings.meeting'))
    ) {
      expect(g.seen.noop, `${g.table}: MEMBER_VY_UNREACHED lists '${g.op}' but every ${g.op} of member mode was refused by the guard: remove it`).toBeGreaterThan(0);
    }
  }

  // The scoped member-mode twin on an entity-scoped table (#2822): it reads none of another entity's rows; its insert of such a row is
  // refused by the guard (AGENT_FORBIDDEN, the guard fires before row-level security); an update or delete of another entity's rows runs and
  // reaches none of them (the RESTRICTIVE le_scope policy hides them before the guard ever sees a row, so a guard refusal here would mean a
  // row was reached). A role without the privilege is refused by the privilege check instead.
  async function expectScopedVyOutside(table: string, others: string, row: Values | null) {
    const where = `${scopedVy.name} on ${table}`;
    if (can(table, 'ludy_worker', 'SELECT')) {
      const read = expectRows(await probe(scopedVy, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE ${others}`)), `${where} (read)`);
      expect(read.rows, `${where}: rows of another entity`).toEqual([]);
    } else {
      expectDenied(await probe(scopedVy, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE ${others}`)), PRIVILEGE_DENIED, `${where} (read)`);
    }
    if (row) {
      const q = insertSql({ table, values: row });
      const inserted = await probe(scopedVy, (c) => c.query(q.text, q.values));
      expectDenied(inserted, can(table, 'ludy_worker', 'INSERT') ? AGENT_FORBIDDEN : PRIVILEGE_DENIED, `${where} (insert of a row of another entity)`);
    }
    const factory = factoryFor(table);
    const cols = columnsToUpdate(table, 'ludy_worker');
    if (cols.length > 0 && can(table, 'ludy_worker', 'SELECT')) {
      const set = factory.update?.set ?? `"${cols[0]}" = "${cols[0]}"`;
      const updated = await probe(scopedVy, (c) => c.query(`UPDATE ${table} SET ${set} WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
      expect(updated, `${where} (update): runs and reaches no row of another entity`).toEqual({ ok: true, rows: [], rowCount: 0 });
    }
    if (can(table, 'ludy_worker', 'DELETE') && can(table, 'ludy_worker', 'SELECT')) {
      const deleted = await probe(scopedVy, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
      expect(deleted, `${where} (delete): runs and reaches no row of another entity`).toEqual({ ok: true, rows: [], rowCount: 0 });
    }
  }

  function factoryFor(table: string): RowFactory {
    const factory = ROW_FACTORIES[table];
    if (!factory) {
      throw new Error(`${table} has org_id but no row factory: add one to ROW_FACTORIES in apps/kernel/test/invariant/rls-matrix.db.test.ts`);
    }
    return factory;
  }

  beforeAll(async () => {
    admin = await connect(adminUrl);
    const loginUrl = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    pool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 2 }, dbIds);
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: 'in.test' }) });
    const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

    // Users who belong to no org yet, for membership rows.
    const { rows: pooled } = await admin.query<{ id: string }>(
      `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
       SELECT 'rls-matrix', 'pool-' || g, 'pool-' || g || '@rls.test' FROM pg_catalog.generate_series(1, 40) g RETURNING id`,
    );
    const free = pooled.map((r) => r.id);
    const freshUser = () => {
      const id = free.pop();
      if (!id) throw new Error('the RLS matrix ran out of pooled users');
      return id;
    };

    for (const key of ['A', 'B'] as const) {
      const owner = await upsertIdentity(db, { issuer: 'rls-matrix', subject: `owner-${key}`, email: `owner-${key}@rls.test`, name: null });
      const { orgId } = await createOrg(runtime, asUser(owner), `RLS matrix ${key}`);
      const org: OrgFixture = { id: orgId, owner, party: randomUUID(), file: randomUUID(), document: randomUUID(), entry: randomUUID(), freshUser };
      const sha256 = hex64();
      // Parents the factories point at, one set per org.
      await adminTx([
        { table: 'ludy_kernel.party', values: { org_id: orgId, id: org.party, name: `Vendor ${key}` } },
        {
          table: 'ludy_kernel.file',
          values: { org_id: orgId, id: org.file, sha256, storage_key: `org/${orgId}/${sha256}`, filename: 'hd.xml', content_type: 'application/xml', size_bytes: 1, source: 'upload' },
        },
        {
          table: 'ludy_finance.purchase_document',
          values: { org_id: orgId, id: org.document, party_id: org.party, invoice_number: `base-${key}`, invoice_date: '2026-10-01', subtotal: '100', vat_amount: '10', total: '110' },
        },
        // The document's own entry (#560).
        { table: 'ludy_finance.journal_entry', values: { ...journalEntry(orgId, org.entry).values, source_type: 'finance.purchase_document', source_id: org.document } },
        balancingLine(orgId, org.entry, 1, 'debit'),
        balancingLine(orgId, org.entry, 2, 'credit'),
      ]);
      orgs[key] = org;
    }

    // Seed one row per org in every table that has a factory, as the database owner.
    for (const relation of relations) {
      const factory = ROW_FACTORIES[relation.name];
      if (!factory || factory.seed === false || !['r', 'p'].includes(relation.kind)) continue;
      for (const org of [orgs.A, orgs.B]) {
        const built = factory.make(org);
        await adminTx(built.setup ?? [], built.setupUpdates, [{ table: relation.name, values: built.row }, ...(built.complete ?? [])]);
      }
    }

    const roles = ['ludy_app', 'ludy_worker', 'ludy_definer_tenant'];
    const { rows: grants } = await admin.query<{ tbl: string; role: string; op: Op }>(
      `SELECT t AS tbl, r AS role, p AS op
       FROM pg_catalog.unnest($1::text[]) t, pg_catalog.unnest($2::text[]) r, pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
       WHERE pg_catalog.has_table_privilege(r, t, p)`,
      [relations.map((r) => r.name), roles],
    );
    for (const g of grants) {
      const byRole = privileges.get(g.tbl) ?? new Map<string, Set<Op>>();
      privileges.set(g.tbl, byRole);
      const ops = byRole.get(g.role) ?? new Set<Op>();
      byRole.set(g.role, ops);
      ops.add(g.op);
    }

    const { rows: columns } = await admin.query<{ tbl: string; role: string; col: string }>(
      `SELECT t AS tbl, r AS role, a.attname::text AS col
       FROM pg_catalog.unnest($1::text[]) t, pg_catalog.unnest($2::text[]) r, pg_catalog.pg_attribute a
       WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND pg_catalog.has_column_privilege(r, t, a.attname, 'UPDATE')
       ORDER BY a.attnum`,
      [relations.filter((r) => ['r', 'p'].includes(r.kind)).map((r) => r.name), roles],
    );
    for (const c of columns) {
      const byRole = updatable.get(c.tbl) ?? new Map<string, string[]>();
      updatable.set(c.tbl, byRole);
      byRole.set(c.role, [...(byRole.get(c.role) ?? []), c.col]);
    }

    const app = await connect(loginUrl('ludy_app', 'test-app-pw'));
    const worker = await connect(loginUrl('ludy_worker', 'test-worker-pw'));
    const definer = await connect(adminUrl);
    const none = async () => {};
    member = {
      name: 'ludy_app as a member of org A',
      role: 'ludy_app',
      client: app,
      org: 'A',
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgs.A.id, contextToken(orgs.A.owner, orgs.A.id)]);
      },
    };
    actors.push(
      member,
      {
        name: 'ludy_worker in the system context of org A',
        role: 'ludy_worker',
        client: worker,
        org: 'A',
        system: true,
        enter: async (c) => {
          await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgs.A.id]);
        },
      },
      {
        // The NOLOGIN owner of the definers that write the ledger, in the context a definer inherits.
        name: 'ludy_definer_tenant in the context of org A',
        role: 'ludy_definer_tenant',
        client: definer,
        org: 'A',
        enter: async (c) => {
          // Entered through enter_context (as the admin connection, before switching role), never by writing the
          // context settings by hand: a hand-written context grants nothing once the context is sealed (T11).
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgs.A.id, contextToken(orgs.A.owner, orgs.A.id)]);
          await c.query('SET LOCAL ROLE ludy_definer_tenant');
          const { rows } = await c.query<{ who: string }>('SELECT current_user AS who');
          if (rows[0]?.who !== 'ludy_definer_tenant') throw new Error('SET ROLE ludy_definer_tenant did not take effect');
        },
      },
      { name: 'ludy_app with no context', role: 'ludy_app', client: app, org: null, enter: none },
      { name: 'ludy_worker with no context', role: 'ludy_worker', client: worker, org: null, enter: none },
    );

    const accountant = freshUser();
    branch = randomUUID();
    await adminTx([
      { table: 'ludy_kernel.legal_entity', values: { org_id: orgs.A.id, id: branch, name: 'RLS matrix scoped branch', kind: 'branch', created_by: orgs.A.owner } },
      { table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: accountant, role: 'member' } },
      {
        table: 'ludy_kernel.role_assignment',
        values: { org_id: orgs.A.id, id: randomUUID(), user_id: accountant, role_key: 'external_accountant', legal_entity_id: branch, granted_by: orgs.A.owner },
      },
    ]);
    scoped = {
      name: 'ludy_app as an external accountant of org A limited to a branch',
      role: 'ludy_app',
      client: app,
      org: 'A',
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgs.A.id, contextToken(accountant, orgs.A.id)]);
      },
    };

    const personWithId = async (role: 'admin' | 'member' | 'viewer', label: string): Promise<{ actor: Actor; userId: string }> => {
      const user = freshUser();
      await adminTx([{ table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: user, role } }]);
      return {
        userId: user,
        actor: {
          name: `ludy_app as ${label} of org A`,
          role: 'ludy_app',
          client: app,
          org: 'A',
          enter: async (c) => {
            await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgs.A.id, contextToken(user, orgs.A.id)]);
          },
        },
      };
    };
    const adminActor = await personWithId('admin', 'an admin');
    adminPerson = adminActor.actor;
    adminPersonUser = adminActor.userId;
    const plain = await personWithId('member', 'a plain member (no assigned role, no branch scope)');
    plainMember = plain.actor;
    plainMemberUser = plain.userId;
    const viewer = await personWithId('viewer', 'a viewer');
    viewerPerson = viewer.actor;
    viewerPersonUser = viewer.userId;
    const invited = await personWithId('member', 'a plain member invited to a private project');
    invitedProjectMember = invited.actor;
    invitedProjectMemberUser = invited.userId;

    // The Vy of a second owner of org A, in member mode (ADR-0049 stage B): the worker login enters an agent context that carries
    // the member's rights. The owner role keeps the org-wide reads of `member`, and a user of its own keeps the permission override
    // the matrix seeds (a vy.use denial for org A's first owner) off it. The member_vy agent and its live run are committed setup
    // rows made as the superuser (the run's binding guards need a member's own context, which the UNGUARDED_TABLES exception sets
    // aside), with an expiry relative to now so a long run of the file never outlives it.
    const { rows: rawMemberVyReads } = await admin.query<{ table_name: string }>(
      "SELECT table_name FROM ludy_kernel.member_vy_table WHERE mode = 'read'",
    );
    for (const r of rawMemberVyReads) {
      memberVyReadCatalog.add(r.table_name);
    }

    const vyUser = freshUser();
    memberVyUser = vyUser;
    const vyAgent = randomUUID();
    const vyRun = randomUUID();
    memberVyAgent = vyAgent;
    memberVyRun = vyRun;
    await adminTx([
      { table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: vyUser, role: 'owner' } },
      {
        table: 'ludy_kernel.agent',
        unguarded: true,
        values: { ...agentRow(orgs.A), id: vyAgent, template_key: 'kernel.member_vy', display_name: 'Vy', kind: 'member_vy', member_user_id: vyUser, created_by: vyUser },
      },
      {
        table: 'ludy_kernel.ai_run',
        unguarded: true,
        values: {
          org_id: orgs.A.id,
          id: vyRun,
          agent_id: vyAgent,
          module: 'notes',
          status: 'running',
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          ...AI_RUN_FEATURE,
        },
      },
    ]);
    memberVy = {
      name: 'ludy_worker as the Vy of a member of org A in member mode',
      role: 'ludy_worker',
      client: worker,
      org: 'A',
      memberMode: true,
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgs.A.id, vyAgent, vyRun]);
      },
    };
    actors.push(memberVy);

    // The scoped twin: a Vy agent and a live run of the branch-limited accountant, made like the owner's above. Not in `actors`: it runs
    // the entity-scope cases only, as `scoped` does.
    scopedVyUser = accountant;
    const scopedAgent = randomUUID();
    const scopedRun = randomUUID();
    await adminTx([
      {
        table: 'ludy_kernel.agent',
        unguarded: true,
        values: { ...agentRow(orgs.A), id: scopedAgent, template_key: 'kernel.member_vy', display_name: 'Vy', kind: 'member_vy', member_user_id: accountant, created_by: accountant },
      },
      {
        table: 'ludy_kernel.ai_run',
        unguarded: true,
        values: {
          org_id: orgs.A.id,
          id: scopedRun,
          agent_id: scopedAgent,
          module: 'notes',
          status: 'running',
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          ...AI_RUN_FEATURE,
        },
      },
    ]);
    scopedVy = {
      name: 'ludy_worker as the Vy of the branch-limited accountant of org A in member mode',
      role: 'ludy_worker',
      client: worker,
      org: 'A',
      memberMode: true,
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgs.A.id, scopedAgent, scopedRun]);
      },
    };
  });

  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => {});
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('finds the tenant tables in the catalog, and every row factory names one of them', async () => {
    const names = relations.map((r) => r.name);
    expect(names).toContain('ludy_kernel.party');
    expect(names).toContain('ludy_finance.journal_line');
    const stale = Object.keys(ROW_FACTORIES).filter((t) => !names.includes(t) && !PENDING_TABLES.has(t));
    expect(stale, 'row factories for tables that no longer have org_id: remove them').toEqual([]);
    const staleMachinery = [...MACHINERY].filter((t) => !names.includes(t) && !PENDING_TABLES.has(t));
    expect(staleMachinery, 'MACHINERY lists tables that no longer have org_id').toEqual([]);
    const factories = Object.keys(ROW_FACTORIES);
    expect(factories, 'ROW_FACTORIES is kept in table-name order: add a factory at its sorted place').toEqual(
      [...factories].sort(),
    );
    const pending = [...PENDING_TABLES];
    expect(pending, 'PENDING_TABLES is kept sorted, one table per line').toEqual([...pending].sort());
    const authorOnly = [...AUTHOR_ONLY.keys()];
    expect(authorOnly.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'AUTHOR_ONLY lists tables that no longer have org_id').toEqual([]);
    expect(authorOnly.filter((t) => !ROW_FACTORIES[t]), 'AUTHOR_ONLY lists tables with no row factory').toEqual([]);
    expect(authorOnly, 'AUTHOR_ONLY is kept sorted, one table per line').toEqual([...authorOnly].sort());
    // SYSTEM_READS hides rows from the system context, so a new entry is a decision to review: pinned to the one ADR-0049 asks for.
    expect([...SYSTEM_READS.keys()], 'SYSTEM_READS tables').toEqual(['ludy_kernel.ai_run']);
    const unreachedTables = [...MEMBER_VY_UNREACHED.keys()];
    expect(unreachedTables.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'MEMBER_VY_UNREACHED lists tables that no longer have org_id').toEqual([]);
    expect(unreachedTables, 'MEMBER_VY_UNREACHED is kept sorted, one table per line').toEqual([...unreachedTables].sort());
    const appendOnly = [...APPEND_ONLY];
    expect(appendOnly.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'APPEND_ONLY lists tables that no longer have org_id').toEqual([]);
    expect(appendOnly, 'APPEND_ONLY is kept sorted, one table per line').toEqual([...appendOnly].sort());
    const noUpdate = [...NO_UPDATE];
    expect(noUpdate.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'NO_UPDATE lists tables that no longer have org_id').toEqual([]);
    expect(noUpdate, 'NO_UPDATE is kept sorted, one table per line').toEqual([...noUpdate].sort());
    const userOrSystemOnly = [...USER_OR_SYSTEM_ONLY_READ_TABLES];
    expect(userOrSystemOnly.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'USER_OR_SYSTEM_ONLY_READ_TABLES lists tables that no longer have org_id').toEqual([]);
    expect(userOrSystemOnly, 'USER_OR_SYSTEM_ONLY_READ_TABLES is kept sorted, one table per line').toEqual([...userOrSystemOnly].sort());
    expect([...USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS.keys()], 'USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS matches USER_OR_SYSTEM_ONLY_READ_TABLES').toEqual(userOrSystemOnly);
    const wave11Tables = [...USER_OR_SYSTEM_ONLY_READ_TABLES, 'ludy_projects.task_attachment_blob_cleanup'].sort();
    const { rows: existingWave11 } = await admin.query<{ name: string }>(
      `SELECT x.name FROM pg_catalog.unnest($1::text[]) AS x(name) WHERE pg_catalog.to_regclass(x.name) IS NOT NULL ORDER BY 1`,
      [wave11Tables],
    );
    expect(
      existingWave11.map((r) => r.name).filter((t) => !names.includes(t)),
      'Wave 11 tables that exist in the catalog must carry org_id so the RLS matrix tests them',
    ).toEqual([]);
  });

  it('runs the member-mode actor as an agent context of its member, and pins the catalog it is judged by', async () => {
    const sealed = expectRows(await probe(memberVy, (c) => c.query(`SELECT current_setting('ludy.ctx') AS org`)), memberVy.name);
    const seal = JSON.parse(sealed.rows[0]?.org ?? '{}') as Record<string, unknown>;
    expect(Object.keys(seal).sort(), `${memberVy.name}: the seal's keys`).toEqual(
      ['actor', 'agent', 'flags', 'kind', 'le_scope', 'max_risk', 'member', 'module', 'org', 'position', 'role', 'run', 'tainted', 'user', 'v'].sort(),
    );
    expect(seal, `${memberVy.name}: the seal`).toMatchObject({
      v: 1,
      actor: 'agent',
      kind: 'member_vy',
      member: memberVyUser,
      user: null,
      org: orgs.A.id,
      role: 'owner',
      agent: memberVyAgent,
      run: memberVyRun,
      position: null,
      module: 'notes',
      tainted: true,
      le_scope: ['*'],
      flags: [],
    });
    expect(['R0', 'R1'], `${memberVy.name}: max_risk is R1 at most`).toContain(seal.max_risk);
    // ctx_acting_user_id answers the member only to this context: the tables that read it are the catalog's.
    const acting = expectRows(await probe(memberVy, (c) => c.query('SELECT ludy_kernel.ctx_acting_user_id()::text AS org')), memberVy.name);
    expect(acting.rows, 'the acting user of the member-mode actor').toEqual([{ org: memberVyUser }]);
    const { rows: catalog } = await admin.query<{ table_name: string; mode: string }>('SELECT table_name, mode FROM ludy_kernel.member_vy_table ORDER BY 1');
    expect(
      catalog.filter((r) => r.mode === 'write').map((r) => r.table_name).sort(),
      "member_vy_table write rows: the matrix expects AGENT_FORBIDDEN for the factories' rows of each (MEMBER_VY_WRITES)",
    ).toEqual([...MEMBER_VY_WRITES].sort());
    const readCatalog = catalog.filter((r) => r.mode === 'read').map((r) => r.table_name).sort();
    expect(
      readCatalog,
      'member_vy_table read rows: always include member_vy_memory and notes.note',
    ).toEqual(expect.arrayContaining(['ludy_kernel.member_vy_memory', 'ludy_notes.note']));
    const unexpectedReads = readCatalog.filter(
      (t) =>
        t !== 'ludy_kernel.member_vy_memory' &&
        t !== 'ludy_notes.note' &&
        !OPT_IN_MEETINGS_READ_TABLES.has(t),
    );
    expect(
      unexpectedReads,
      'member_vy_table read rows: allow only core tables plus the five opt-in Meetings read tables',
    ).toEqual([]);
    const names = relations.map((r) => r.name);
    const listed = [...MEMBER_VY_READS.keys()];
    expect(listed.filter((t) => !names.includes(t) && !PENDING_TABLES.has(t)), 'MEMBER_VY_READS lists tables that no longer have org_id').toEqual([]);
    expect(listed, 'MEMBER_VY_READS is kept sorted, one table per line (ai_run first, then the rest)').toEqual([listed[0], ...listed.slice(1).sort()]);
  });

  it("runs the scoped member-mode actor with its member's role and entity scope, and it reads only its branch of the legal entities", async () => {
    const sealed = expectRows(await probe(scopedVy, (c) => c.query(`SELECT current_setting('ludy.ctx') AS org`)), scopedVy.name);
    const seal = JSON.parse(sealed.rows[0]?.org ?? '{}') as Record<string, unknown>;
    expect(seal, `${scopedVy.name}: the seal`).toMatchObject({
      actor: 'agent',
      kind: 'member_vy',
      member: scopedVyUser,
      user: null,
      org: orgs.A.id,
      role: 'member',
      le_scope: [branch],
    });
    // The control for the entity cases below: the org-wide member-mode actor reads every legal entity of org A, the scoped one its branch alone.
    const entities = async (actor: Actor) =>
      expectRows(await probe(actor, (c) => c.query('SELECT id::text AS org FROM ludy_kernel.legal_entity')), actor.name)
        .rows.map((r) => r.org)
        .sort();
    const all = (await admin.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1', [orgs.A.id])).rows.map((r) => r.id).sort();
    expect(all.length, 'org A has its default entity and the branch').toBeGreaterThan(1);
    expect(await entities(memberVy), `${memberVy.name}: the legal entities it reads`).toEqual(all);
    expect(await entities(scopedVy), `${scopedVy.name}: the legal entities it reads`).toEqual([branch]);
  });

  it('limits the scoped member to its branch', async () => {
    const outcome = expectRows(await probe(scoped, (c) => c.query('SELECT ludy_kernel.ctx_le_scope() AS scope')), 'the scoped member');
    expect(outcome.rows).toEqual([{ scope: [branch] }]);
    const entityTables = relations.filter((r) => r.entityColumn).map((r) => r.name);
    expect(entityTables, 'tables scoped by legal entity').toContain('ludy_finance.journal_entry');
    expect(entityTables).toContain('ludy_kernel.legal_entity');
    expect(entityTables).not.toContain('ludy_kernel.role_assignment');
    // Every nullable legal_entity_id is a listed scope or a listed exception, and every listed table has one (except pending tables not yet created in relations).
    const existingTables = new Set(relations.map((r) => r.name));
    const nullable = relations.filter((r) => r.nullableEntity).map((r) => r.name).sort();
    const scopedLists = [...NULLABLE_ENTITY_SCOPED.keys()].filter((t) => !NULLABLE_ENTITY_SCOPE_PENDING.has(t) || nullable.includes(t));
    const unscopedLists = [...NULLABLE_ENTITY_UNSCOPED.keys()].filter((t) => !PENDING_TABLES.has(t) || existingTables.has(t));
    expect(nullable, 'tables with a nullable legal_entity_id: list each in NULLABLE_ENTITY_SCOPED or NULLABLE_ENTITY_UNSCOPED').toEqual(
      [...scopedLists, ...unscopedLists].sort(),
    );
    expect([...NULLABLE_ENTITY_UNSCOPED.keys()].filter((t) => NULLABLE_ENTITY_SCOPED.has(t)), 'NULLABLE_ENTITY_UNSCOPED must not overlap NULLABLE_ENTITY_SCOPED').toEqual([]);
    expect([...NULLABLE_ENTITY_SCOPE_PENDING].filter((t) => !NULLABLE_ENTITY_SCOPED.has(t)), 'NULLABLE_ENTITY_SCOPE_PENDING lists only NULLABLE_ENTITY_SCOPED tables').toEqual([]);
    for (const list of [[...NULLABLE_ENTITY_SCOPED.keys()], [...NULLABLE_ENTITY_UNSCOPED.keys()], [...NULLABLE_ENTITY_SCOPE_PENDING]]) {
      expect(list, 'NULLABLE_ENTITY_SCOPED and NULLABLE_ENTITY_UNSCOPED are kept sorted').toEqual([...list].sort());
    }
  });

  it('runs no runtime role as a superuser or with BYPASSRLS', async () => {
    const { rows } = await admin.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolname, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname',
      [RUNTIME_ROLES],
    );
    expect(rows.map((r) => r.rolname)).toEqual([...RUNTIME_ROLES].sort());
    expect(rows.filter((r) => r.rolsuper || r.rolbypassrls)).toEqual([]);
  });

  // The primary key columns of a table, from the catalog, for removing a seeded row by its own key.
  const pkCache = new Map<string, string[]>();
  async function primaryKeyOf(table: string): Promise<string[]> {
    const cached = pkCache.get(table);
    if (cached) return cached;
    const { rows } = await admin.query<{ col: string }>(
      `SELECT a.attname AS col FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
       WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`,
      [table],
    );
    expect(rows.length, `${table} has a primary key`).toBeGreaterThan(0);
    const cols = rows.map((r) => r.col);
    pkCache.set(table, cols);
    return cols;
  }

  async function replicaDeleteRows(rows: Row[], label: string) {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL session_replication_role = replica');
      for (const row of [...rows].reverse()) {
        const key = await primaryKeyOf(row.table);
        const { rowCount } = await admin.query(
          `DELETE FROM ${row.table} WHERE ${key.map((k, i) => `${k} = $${i + 1}`).join(' AND ')}`,
          key.map((k) => row.values[k]),
        );
        expect(rowCount, `${row.table} setup row removed after ${label}`).toBe(1);
      }
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  function makeOrgAgentActor(label: string): { actor: Actor; setupRows: Row[] } {
    const systemActor = actors.find((a) => a.system);
    expect(systemActor, 'system actor in actors').toBeTruthy();
    const orgAgent = agentRow(orgs.A);
    const orgPositionId = randomUUID();
    const orgRunId = randomUUID();
    const setupRows: Row[] = [
      { table: 'ludy_kernel.agent', values: orgAgent },
      {
        table: 'ludy_kernel."position"',
        values: {
          org_id: orgs.A.id,
          id: orgPositionId,
          title: label,
          module: 'finance',
          role_key: 'finance.chief_accountant',
          holder_agent_id: orgAgent.id,
        },
      },
      {
        table: 'ludy_kernel.ai_run',
        values: {
          org_id: orgs.A.id,
          id: orgRunId,
          agent_id: orgAgent.id,
          module: 'finance',
          status: 'running',
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
        },
      },
    ];
    const actor: Actor = {
      name: 'ludy_worker as an org-chart agent of org A',
      role: 'ludy_worker',
      client: systemActor!.client,
      org: 'A',
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgs.A.id, orgAgent.id, orgRunId]);
        const { rows } = await c.query<{ actor: string }>('SELECT ludy_kernel.ctx_actor_type()::text AS actor');
        if (rows[0]?.actor !== 'agent') throw new Error(`enter_agent_context entered ${rows[0]?.actor ?? 'null'} instead of agent`);
      },
    };
    return { actor, setupRows };
  }

  for (const relation of relations) {
    const table = relation.name;
    describe(table, () => {
      it('has RLS enabled, the tenant policy or no access at all, a safe owner and a row factory', async () => {
        expect(['r', 'p'], `${table} is a relation of kind '${relation.kind}' with org_id; the RLS matrix covers tables only`).toContain(relation.kind);
        expect(relation.rls, `${table} has org_id but row-level security is not enabled; in a new migration run SELECT ludy_kernel.apply_tenant_rls('${table}') ` +
            `(tenant table) or ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY (definer-only machinery, listed in MACHINERY)`).toBe(true);
        factoryFor(table);

        // RLS is enabled, not forced, so the owner bypasses it: no runtime role may own the table or act as its owner.
        const { rows: owners } = await admin.query<{ role: string }>(
          `SELECT r AS role FROM pg_catalog.unnest($1::text[]) r WHERE pg_catalog.pg_has_role(r, $2::text, 'MEMBER')`,
          [RUNTIME_ROLES, relation.owner],
        );
        expect(owners.map((o) => o.role), `runtime roles that own ${table} (owner ${relation.owner})`).toEqual([]);

        // Every role other than the owner (and roles acting as it) and superusers.
        const { rows: grants } = await admin.query<{ role: string; op: string; bypass: boolean }>(
          `SELECT r.rolname AS role, p AS op, r.rolbypassrls AS bypass
           FROM pg_catalog.pg_roles r, pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
           WHERE NOT r.rolsuper AND r.rolname NOT LIKE 'pg\\_%'
             AND NOT pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass), 'MEMBER')
             AND pg_catalog.has_table_privilege(r.oid, $1::regclass, p)
           ORDER BY 1, 2`,
          [table],
        );
        // TRUNCATE ignores RLS; REFERENCES and TRIGGER let a role probe or intercept rows outside it.
        expect(grants.filter((g) => !['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(g.op)), `privileges on ${table} that RLS does not govern`).toEqual([]);
        expect(grants.filter((g) => g.bypass), `roles with BYPASSRLS and privileges on ${table}`).toEqual([]);
        // Column-level grants are invisible to has_table_privilege, so the read and insert probes would not expect
        // them. Column-level UPDATE is allowed: the update probes read the updatable columns per role.
        const { rows: columnGrants } = await admin.query<{ role: string; op: string }>(
          `SELECT r.rolname AS role, p AS op
           FROM pg_catalog.pg_roles r, pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'REFERENCES']) p
           WHERE NOT r.rolsuper AND r.rolname NOT LIKE 'pg\\_%'
             AND NOT pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass), 'MEMBER')
             AND pg_catalog.has_any_column_privilege(r.oid, $1::regclass, p)
             AND NOT pg_catalog.has_table_privilege(r.oid, $1::regclass, p)
           ORDER BY 1, 2`,
          [table],
        );
        expect(columnGrants, `column-level privileges on ${table}: grant on the table instead, so the matrix probes them`).toEqual([]);

        const { rows: policies } = await admin.query<{ name: string; permissive: boolean; cmd: string; roles: string[]; qual: string | null; check: string | null }>(
          `SELECT p.polname AS name, p.polpermissive AS permissive, p.polcmd::text AS cmd,
                  ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                  pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
           FROM pg_catalog.pg_policy p WHERE p.polrelid = $1::regclass ORDER BY 1`,
          [table],
        );
        const permissive = policies.filter((p) => p.permissive);
        if (MACHINERY.has(table)) {
          expect(grants, `${table} is listed as definer-only machinery, but these roles hold privileges on it`).toEqual([]);
          expect(permissive, `${table} is definer-only machinery and needs no permissive policy`).toEqual([]);
          return;
        }
        expect(grants.length, `${table} has org_id, no role may access it and it is not listed in MACHINERY`).toBeGreaterThan(0);
        // Exactly the tenant policy; any other permissive policy would widen it (policies are OR-ed).
        expect(permissive, `${table} must have exactly the tenant_isolation policy of ludy_kernel.apply_tenant_rls`).toEqual([
          { name: 'tenant_isolation', permissive: true, cmd: '*', roles: ['ludy_tenant'], qual: TENANT_PREDICATE, check: TENANT_PREDICATE },
        ]);
      });

      it('lets no actor read another org, and no context reads nothing', async () => {
        factoryFor(table);
        const { rows: seeded } = await admin.query<{ org: string; n: number }>(`SELECT org_id::text AS org, count(*)::int AS n FROM ${table} GROUP BY 1`);
        const count = (org: OrgFixture) => seeded.find((s) => s.org === org.id)?.n ?? 0;
        expect(count(orgs.B), `${table} has no org B rows to probe`).toBeGreaterThan(0);
        expect(count(orgs.A), `${table} has no org A rows to probe`).toBeGreaterThan(0);
        // The rows member mode reads, and (ai_run) the rows of the members' Vy agents (the owner's and the scoped accountant's) that no
        // other actor reads: the other actors' own-org count leaves them out.
        const memberVyReads = await memberVyVisible(table);
        const hiddenFromOthers =
          table === 'ludy_kernel.ai_run'
            ? ((
                await admin.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM ${table} t WHERE t.org_id = $1 AND EXISTS (SELECT 1 FROM ludy_kernel.agent a WHERE a.org_id = t.org_id AND a.id = t.agent_id AND a.kind = 'member_vy' AND a.member_user_id = ANY ($2::uuid[]))`,
                  [orgs.A.id, [memberVyUser, scopedVyUser]],
                )
              ).rows[0]?.n ?? 0)
            : 0;
        if (table === 'ludy_kernel.ai_run') expect(hiddenFromOthers, `${table}: the matrix seeds a run of the member's Vy that no other actor reads`).toBeGreaterThan(0);
        if (memberVyReads.rule) expect(memberVyReads.count, `${table}: MEMBER_VY_READS lists a table the member-mode actor reads in full: remove the entry`).toBeLessThan(memberVyReads.total);
        // On an AUTHOR_ONLY table, the ids of the org A rows the system context reads.
        const systemReads = AUTHOR_ONLY.get(table) ?? SYSTEM_READS.get(table);
        const systemIds = systemReads === undefined
          ? undefined
          : (await admin.query<{ id: string }>(`SELECT t.id::text AS id FROM ${table} t WHERE t.org_id OPERATOR(pg_catalog.=) $1::uuid AND (${systemReads})`, [orgs.A.id])).rows
              .map((r) => r.id)
              .sort();
        for (const actor of actors) {
          const where = `${actor.name} reading ${table}`;
          const outcome = await probe(actor, (c) => c.query(`SELECT org_id::text AS org FROM ${table}`));
          if (!can(table, actor.role, 'SELECT')) {
            expectDenied(outcome, PRIVILEGE_DENIED, where);
            continue;
          }
          const { rows } = expectRows(outcome, where);
          if (actor.org === null) {
            expect(rows, `${where}: no context must read no rows`).toEqual([]);
          } else {
            expect(rows.filter((r) => r.org !== orgs.A.id), `${where}: rows of other orgs`).toEqual([]);
            // Control: the same query sees the actor's own rows, so the empty result for org B is the org filter.
            if (actor.system && systemIds !== undefined) {
              // Exactly those rows, by id (in the probe's org column): a policy that showed the system as many rows but
              // the wrong ones fails here.
              const read = expectRows(await probe(actor, (c) => c.query(`SELECT id::text AS org FROM ${table}`)), where);
              expect(read.rows.map((r) => r.org).sort(), `${where}: its own org's rows that the system context reads, by id (AUTHOR_ONLY)`).toEqual(systemIds);
            } else if (table === 'ludy_kernel.idempotency_key' && actor.system) {
              // Actor-scoped RLS (#5245): system reads only system:* rows, never user:<owner> matrix rows.
              expect(rows.length, `${where}: user:<owner> rows hidden from system context`).toBe(0);
            } else if (actor.memberMode) {
              // Member mode reads like its member, in the tables that admit it: MEMBER_VY_READS lists where that is fewer rows.
              expect(rows.length, `${where}: its own org's rows that member mode reads (MEMBER_VY_READS)`).toBe(memberVyReads.count);
              if (memberVyReads.ids) {
                const read = expectRows(await probe(actor, (c) => c.query(`SELECT id::text AS org FROM ${table}`)), where);
                expect(read.rows.map((r) => r.org).sort(), `${where}: its own org's rows that member mode reads, by id`).toEqual(memberVyReads.ids);
              }
            } else {
              expect(rows.length, `${where}: its own org's rows`).toBe(count(orgs.A) - hiddenFromOthers);
            }
          }
          // Asking for org B by name changes nothing.
          const byOrg = expectRows(await probe(actor, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE org_id = $1`, [orgs.B.id])), where);
          expect(byOrg.rows, `${where}: org B rows by org_id`).toEqual([]);
        }
      });

      it('lets no actor insert a row for another org, and no context inserts nothing', async () => {
        const factory = factoryFor(table);
        for (const actor of actors) {
          const where = `${actor.name} inserting into ${table} for org B`;
          const outcome = await probe(actor, (c) => {
            const q = insertSql({ table, values: factory.make(orgs.B).row });
            return c.query(q.text, q.values);
          });
          if (!can(table, actor.role, 'INSERT')) {
            expectDenied(outcome, PRIVILEGE_DENIED, where);
            continue;
          }
          expectDenied(outcome, denialPattern(actor, factory.insertDenied ?? RLS_DENIED), where);
          // A table with no own-org insert control is still probed in member mode (#2822): the guard refuses its own org's row too.
          if (actor.org === null || (factory.noInsertControl && !actor.memberMode)) continue;
          const insertOwn = async (c: pg.Client) => {
            const built = factory.make(orgs.A);
            for (const row of built.setup ?? []) {
              const s = insertSql(row);
              await c.query(s.text, s.values);
            }
            for (const update of built.setupUpdates ?? []) {
              const u = updateSql(update);
              await c.query(u.text, u.values);
            }
            const q = insertSql({ table, values: built.row });
            return c.query(q.text, q.values);
          };
          if (actor.memberMode) {
            // Member mode: even its own org's row is refused by the guard (AGENT_FORBIDDEN, for a catalog table too, since the factory's
            // row is not its own run or result). The parents are committed first as the database owner, so the refusal is the target
            // row's, and removed afterwards where they can be. No own-org control: the member actor's own case runs the same row, so it is well formed.
            const built = factory.make(orgs.A);
            const setupRows = built.setup ?? [];
            const committed = await adminTx(setupRows, built.setupUpdates, built.complete)
              .catch(() => adminTx(setupRows, built.setupUpdates))
              .then(
                () => true,
                () => false,
              );
            // Only a noInsertControl table may need the fallback; a setup that fails to commit on any other table is a broken factory and fails here, as before.
            expect(committed || Boolean(factory.noInsertControl), `${table}: the member-mode setup of a table with an own-insert control must commit`).toBe(true);
            if (!committed) {
              // A setup that cannot be committed without its target row (a noInsertControl table, #2822: a void's reversal entry needs its
              // lines, which need the void): the database owner writes it in one transaction outside any context, then enters member mode on
              // that same connection and inserts the target row. The guard is a row trigger and fires whoever writes the row, so the
              // refusal is still the guard's own (AGENT_FORBIDDEN); nothing is committed.
              const own = await (async (): Promise<Outcome> => {
                await admin.query('BEGIN');
                try {
                  for (const row of setupRows) {
                    const q = insertSql(row);
                    await admin.query(q.text, q.values);
                  }
                  for (const update of built.setupUpdates ?? []) {
                    const u = updateSql(update);
                    await admin.query(u.text, u.values);
                  }
                  await memberVy.enter(admin);
                  const q = insertSql({ table, values: built.row });
                  const result = await admin.query(q.text, q.values);
                  return { ok: true, rows: result.rows as Array<{ org: string }>, rowCount: result.rowCount ?? 0 };
                } catch (error) {
                  const e = error as { code?: string; message: string };
                  return { ok: false, code: e.code ?? '', message: e.message };
                } finally {
                  await admin.query('ROLLBACK');
                }
              })();
              expectDenied(own, AGENT_FORBIDDEN, `${actor.name} inserting into ${table} for its own org (setup in the same transaction): refused by the member-mode guard`);
              continue;
            }
            const own = await probe(actor, (c) => {
              const q = insertSql({ table, values: built.row });
              return c.query(q.text, q.values);
            }).finally(async () => {
              // Removed as the database owner with the guards off (replica mode), each row asserted gone: a leaked setup row would skew later cases.
              await admin.query('BEGIN');
              try {
                await admin.query('SET LOCAL session_replication_role = replica');
                // The completing rows were committed only when they applied (the fallback above), so they may be absent; the setup rows never.
                for (const [rows, exact] of [[built.complete ?? [], false], [setupRows, true]] as const) {
                  for (const row of [...rows].reverse()) {
                    // By the table's own primary key (several finance tables have no id column).
                    const key = await primaryKeyOf(row.table);
                    const del = await admin.query(`DELETE FROM ${row.table} WHERE ${key.map((k, i) => `${k} = $${i + 1}`).join(' AND ')}`, key.map((k) => row.values[k]));
                    const which = key.map((k) => `${k}=${String(row.values[k])}`).join(', ');
                    if (exact) expect(del.rowCount, `${row.table} setup row ${which} removed after ${actor.name}'s case on ${table}`).toBe(1);
                    else expect(del.rowCount ?? 0, `${row.table} completing row ${which}`).toBeLessThanOrEqual(1);
                  }
                }
                await admin.query('COMMIT');
              } catch (e) {
                await admin.query('ROLLBACK').catch(() => {});
                throw e;
              }
            });
            expectDenied(own, AGENT_FORBIDDEN, `${actor.name} inserting into ${table} for its own org: refused by the member-mode guard`);
            continue;
          }
          if ((factory.systemWritesOnly || factory.insertsBySystemOnly) && !actor.system) {
            // Written (or inserted) by the system context alone: the member's own-org insert is refused by the row policy.
            const reason = factory.systemWritesOnly ?? factory.insertsBySystemOnly;
            expect(await probe(actor, insertOwn), `${actor.name} inserting into ${table} for its own org: ${reason}`).toMatchObject({ ok: false, code: '42501' });
            continue;
          }
          let controlActor = actor;
          if (actor.system && AUTHOR_ONLY.has(table)) {
            // AUTHOR_ONLY: the system context writes no row of its own org either. Its parents are committed first as
            // the database owner, so the refusal is the target row's own policy, not a parent's; removed afterwards.
            const built = factory.make(orgs.A);
            const setupRows = built.setup ?? [];
            await adminTx(setupRows, built.setupUpdates);
            const cleanup = async () => {
              for (const row of [...setupRows].reverse()) {
                const { rowCount } = await admin.query(`DELETE FROM ${row.table} WHERE org_id = $1 AND id = $2`, [row.values.org_id, row.values.id]);
                expect(rowCount, `removing the ${row.table} parent committed for ${actor.name}'s insert into ${table}`).toBe(1);
              }
            };
            try {
              const own = await probe(actor, (c) => {
                const q = insertSql({ table, values: built.row });
                return c.query(q.text, q.values);
              });
              expect(own, `${actor.name} inserting into ${table} for its own org: only definers write it (AUTHOR_ONLY)`).toMatchObject({ ok: false, code: '42501' });
            } catch (error) {
              // Keep the probe's own failure; a cleanup error must not replace it.
              await cleanup().catch(() => {});
              throw error;
            }
            await cleanup();
            controlActor = member;
          }
          // Control: the same factory's row for the actor's own org is accepted, so the refusal above is about the org.
          // On an AUTHOR_ONLY table the member context runs it for the system context.
          const control = await probe(controlActor, insertOwn);
          if (table === 'ludy_kernel.idempotency_key' && controlActor.system) {
            // Actor-scoped RLS (#5245): system cannot insert user:<owner> rows into its own org.
            expectDenied(control, RLS_DENIED, `${controlActor.name} inserting into ${table} for its own org`);
          } else {
            expect(expectRows(control, `${controlActor.name} inserting into ${table} for its own org (control for ${actor.name})`).rowCount).toBe(1);
          }
        }
      });

      it('lets no actor update another org, or move its own rows there', async () => {
        const factory = factoryFor(table);
        const guarded = await guardedFor(table, 'update');
        for (const actor of actors) {
          const where = `${actor.name} updating ${table}`;
          const cols = columnsToUpdate(table, actor.role);
          const byOrg = cols.includes('org_id');
          // The assignment the probes use: org_id itself when the role may update it (or may update nothing, so
          // the probe must be refused), else a granted column.
          const set = byOrg || cols.length === 0 ? 'org_id = org_id' : (factory.update?.set ?? `"${cols[0]}" = "${cols[0]}"`);
          const filter = !byOrg && factory.update?.where ? ` AND (${factory.update.where})` : '';
          const others = await probe(actor, (c) => c.query(`UPDATE ${table} SET ${set} WHERE org_id = $1${filter}`, [orgs.B.id]));
          const moved = await probe(actor, (c) => c.query(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [orgs.B.id, orgs.A.id]));
          if (cols.length === 0 || !can(table, actor.role, 'SELECT')) {
            expectDenied(others, PRIVILEGE_DENIED, `${where} (org B rows)`);
            expectDenied(moved, PRIVILEGE_DENIED, `${where} (moving org A rows to org B)`);
            continue;
          }
          expect(expectRows(others, `${where} (org B rows)`).rowCount, `${where}: org B rows updated`).toBe(0);
          // Update every row without reading a column: only rows the actor already sees may change.
          const pulledRun = byOrg
            ? await sweepRun(actor, table, `UPDATE ${table} SET org_id = $1`, [orgs.A.id])
            : await sweepRun(actor, table, `UPDATE ${table} SET ${set}`, []);
          const pulled = pulledRun.ok ? pulledRun : null;
          // Member mode: the guard refuses the sweep, or (a table it is hidden from) the table's own policy reaches no row.
          if (guardedWrite(actor)) expectGuardedSweep(pulledRun, guarded, `${where} (no WHERE clause)`);
          if (pulled) expect(pulled.changed, `${where}: rows updated without a WHERE clause`).toBeLessThanOrEqual(pulled.visible);
          // AUTHOR_ONLY: the sweep reads no column, so no SELECT policy hides private rows from it; the system changes none.
          if (pulled && actor.system && AUTHOR_ONLY.has(table)) expect(pulled.changed, `${where}: rows updated without a WHERE clause (AUTHOR_ONLY)`).toBe(0);
          if (!byOrg) {
            // The role may not touch org_id at all.
            expectDenied(moved, PRIVILEGE_DENIED, `${where} (moving org A rows to org B)`);
          } else if (actor.org === null) {
            expect(expectRows(moved, `${where} (moving org A rows to org B)`).rowCount, `${where}: rows moved without a context`).toBe(0);
          } else if (actor.system && AUTHOR_ONLY.has(table)) {
            // AUTHOR_ONLY: the system context may update none of its org's rows, so the move is refused by row-level
            // security or finds no row to change; the member context's move must be refused (it updates its own).
            if (!moved.ok) expectDenied(moved, RLS_DENIED, `${where} (moving org A rows to org B)`);
            else expect(moved.rowCount, `${where}: rows moved to org B`).toBe(0);
            const memberMoved = await probe(member, (c) => c.query(`UPDATE ${table} SET org_id = $1 WHERE org_id = $2`, [orgs.B.id, orgs.A.id]));
            expectDenied(memberMoved, RLS_DENIED, `${member.name} updating ${table} (moving org A rows to org B, for ${actor.name})`);
          } else if (guardedWrite(actor)) {
            expectGuarded(moved, guarded, `${where} (moving org A rows to org B)`);
          } else if (table === 'ludy_kernel.idempotency_key' && actor.system) {
            // Actor-scoped RLS (#5245): system sees 0 user:<owner> rows to move.
            expect(expectRows(moved, `${where} (moving org A rows to org B)`).rowCount, `${where}: rows moved to org B`).toBe(0);
          } else {
            expectDenied(moved, RLS_DENIED, `${where} (moving org A rows to org B)`);
          }
          if (actor.org === null) continue;
          const updateOwn = (c: pg.Client) => c.query(`UPDATE ${table} SET ${set} WHERE org_id = $1${filter}`, [orgs.A.id]);
          if (actor.system && AUTHOR_ONLY.has(table)) {
            // AUTHOR_ONLY: the system context changes none of its own org's rows (refused, or no row to change), and
            // the member context's same update stands in for its control.
            const mine = await probe(actor, updateOwn);
            if (!mine.ok) expect(mine, `${where} (own rows): only definers write it (AUTHOR_ONLY)`).toMatchObject({ code: '42501' });
            else expect(mine.rowCount, `${where}: own rows updated (AUTHOR_ONLY)`).toBe(0);
            const control = await probe(member, updateOwn);
            expect(expectRows(control, `${member.name} updating ${table} (own rows, control for ${actor.name})`).rowCount, `${where}: own rows updated by the member`).toBeGreaterThan(0);
            continue;
          }
          if (guardedWrite(actor)) {
            // Member mode: its own org's rows are refused by the guard, or none of them changes.
            expectGuarded(await probe(actor, updateOwn), guarded, `${where} (own rows)`);
            continue;
          }
          if (factory.systemWritesOnly && !actor.system) {
            // Written by the system context alone: a member context's update of its own org's rows is refused by the row policy.
            expect(await probe(actor, updateOwn), `${where} (own rows): ${factory.systemWritesOnly}`).toMatchObject({ ok: false, code: '42501' });
            continue;
          }
          if (factory.updatesBySystemOnly && !actor.system) {
            // The update policy admits the system context alone: a member context's update of its own org's rows changes none.
            expect(expectRows(await probe(actor, updateOwn), `${where} (own rows): ${factory.updatesBySystemOnly}`).rowCount, `${where}: own rows updated`).toBe(0);
            continue;
          }
          // Control: the same update on its own rows runs, so the zero above is the org filter.
          const own = await probe(actor, updateOwn);
          if (table === 'ludy_kernel.idempotency_key' && actor.system) {
            // Actor-scoped RLS (#5245): system sees 0 user:<owner> rows to update.
            expect(expectRows(own, `${where} (own rows, control)`).rowCount, `${where}: own rows updated`).toBe(0);
          } else {
            expect(expectRows(own, `${where} (own rows, control)`).rowCount, `${where}: own rows updated`).toBeGreaterThan(0);
          }
        }
        expectUnreachedUsed(guarded);
      });

      it('lets no actor delete or truncate another org', async () => {
        factoryFor(table);
        const guarded = await guardedFor(table, 'delete');
        for (const actor of actors) {
          const where = `${actor.name} deleting from ${table}`;
          const outcome = await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.B.id]));
          if (!(can(table, actor.role, 'DELETE') && can(table, actor.role, 'SELECT'))) {
            expectDenied(outcome, PRIVILEGE_DENIED, where);
          } else {
            expect(expectRows(outcome, where).rowCount, `${where}: org B rows deleted`).toBe(0);
            // Delete every row without reading a column: only rows the actor already sees may go.
            const sweptRun = await sweepRun(actor, table, `DELETE FROM ${table}`, []);
            const swept = sweptRun.ok ? sweptRun : null;
            if (swept) expect(swept.changed, `${where}: rows deleted without a WHERE clause`).toBeLessThanOrEqual(swept.visible);
            if (guardedWrite(actor)) {
              // Member mode: the guard refuses the delete of a row, or (a table it is hidden from) the table's own policy reaches none.
              expectGuardedSweep(sweptRun, guarded, `${where} (no WHERE clause)`);
              expectGuarded(await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.A.id])), guarded, `${where} (own rows)`);
            }
            // AUTHOR_ONLY: as for updates, the system deletes none, private rows included.
            if (swept && actor.system && AUTHOR_ONLY.has(table)) expect(swept.changed, `${where}: rows deleted without a WHERE clause (AUTHOR_ONLY)`).toBe(0);
          }
          if (actor.system && AUTHOR_ONLY.has(table) && can(table, actor.role, 'DELETE')) {
            // AUTHOR_ONLY: the system context deletes none of its own org's rows either (the trash, member purge and
            // org purge go through definers or the table owner): refused, or no row it may delete.
            const mine = await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.A.id]));
            if (!mine.ok) expect(mine, `${where} (own rows): only definers delete it (AUTHOR_ONLY)`).toMatchObject({ code: '42501' });
            else expect(mine.rowCount, `${where}: own rows deleted (AUTHOR_ONLY)`).toBe(0);
          }
          // TRUNCATE ignores RLS, so it must be refused outright.
          expectDenied(await probe(actor, (c) => c.query(`TRUNCATE ${table} CASCADE`)), PRIVILEGE_DENIED, `${actor.name} truncating ${table}`);
        }
        const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgs.B.id]);
        expect(rows[0]?.n, `${table} still has its org B rows`).toBeGreaterThan(0);
        expectUnreachedUsed(guarded);
      });

      if (APPEND_ONLY.has(table)) {
        it('is append-only: no tenant role holds UPDATE or DELETE on it, and an update or delete of its own rows is refused', async () => {
          factoryFor(table);
          for (const actor of actors.filter((a) => a.role !== 'ludy_definer_tenant')) {
            const who = `${actor.name} on ${table}`;
            expect(can(table, actor.role, 'UPDATE'), `${who}: holds UPDATE`).toBe(false);
            expect(can(table, actor.role, 'DELETE'), `${who}: holds DELETE`).toBe(false);
            expect(updatable.get(table)?.get(actor.role) ?? [], `${who}: holds UPDATE on columns`).toEqual([]);
            expectDenied(await probe(actor, (c) => c.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [orgs.A.id])), PRIVILEGE_DENIED, `${who}: updating its own rows`);
            expectDenied(await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.A.id])), PRIVILEGE_DENIED, `${who}: deleting its own rows`);
          }
        });
      }

      if (NO_UPDATE.has(table)) {
        it('allows no UPDATE: no tenant role holds UPDATE on it, while INSERT and DELETE stay available', async () => {
          const factory = factoryFor(table);
          for (const actor of actors) {
            const who = `${actor.name} on ${table}`;
            expect(can(table, actor.role, 'UPDATE'), `${who}: holds UPDATE`).toBe(false);
            expect(updatable.get(table)?.get(actor.role) ?? [], `${who}: holds UPDATE on columns`).toEqual([]);
            expectDenied(await probe(actor, (c) => c.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [orgs.A.id])), PRIVILEGE_DENIED, `${who}: updating its own rows`);
          }
          expect(can(table, 'ludy_app', 'INSERT'), `${table}: ludy_app holds INSERT`).toBe(true);
          expect(can(table, 'ludy_app', 'DELETE'), `${table}: ludy_app holds DELETE`).toBe(true);
          const roundtrip = await probe(member, async (c) => {
            const built = factory.make(orgs.A);
            for (const row of built.setup ?? []) {
              const s = insertSql(row);
              await c.query(s.text, s.values);
            }
            for (const update of built.setupUpdates ?? []) {
              const u = updateSql(update);
              await c.query(u.text, u.values);
            }
            const ins = insertSql({ table, values: built.row });
            const inserted = await c.query(ins.text, ins.values);
            expect(inserted.rowCount, `${table}: member insert rowCount`).toBe(1);
            return c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, built.row.id]);
          });
          expect(expectRows(roundtrip, `${table}: member DELETE own inserted row`).rowCount).toBe(1);
        });
      }

      if (table === 'ludy_social.listening_item') {
        it('revokes DELETE from all non-definer runtime roles (#9894)', async () => {
          factoryFor(table);
          for (const actor of actors.filter((a) => a.role !== 'ludy_definer_tenant')) {
            const who = `${actor.name} on ${table}`;
            expect(can(table, actor.role, 'DELETE'), `${who}: holds DELETE`).toBe(false);
            expectDenied(await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.A.id])), PRIVILEGE_DENIED, `${who}: deleting its own rows`);
          }
        });
      }

      if (table === 'ludy_email.audience_member') {
        it('lets a plain org member add and remove audience members on an existing audience and contact point', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const setupRows = built.setup ?? [];
          await adminTx(setupRows, built.setupUpdates);
          try {
            const roundtrip = await probe(plainMember, async (c) => {
              const uid = (await c.query<{ uid: string }>('SELECT ludy_kernel.ctx_user_id()::text AS uid')).rows[0]!.uid;
              const ins = insertSql({ table, values: { ...built.row, added_by: uid } });
              const inserted = await c.query(ins.text, ins.values);
              expect(inserted.rowCount, `${table}: plainMember insert rowCount`).toBe(1);
              return c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, built.row.id]);
            });
            expect(expectRows(roundtrip, `${table}: plainMember DELETE own inserted row`).rowCount).toBe(1);
          } finally {
            await replicaDeleteRows(setupRows, 'audience_member plainMember roundtrip');
          }
        });
      }

      if (table === 'ludy_email.campaign') {
        it('requires new rows in draft, lets plain members draft and submit, and requires a same-campaign approved decision matching revision and content_hash before approving or scheduling', async () => {
          const factory = factoryFor(table);
          const draft = factory.make(orgs.A);
          const setupRows = draft.setup ?? [];
          await adminTx(setupRows, draft.setupUpdates);
          try {
            const plainDraftAndSubmit = await probe(plainMember, async (c) => {
              const uid = (await c.query<{ uid: string }>('SELECT ludy_kernel.ctx_user_id()::text AS uid')).rows[0]!.uid;
              const ins = insertSql({ table, values: { ...draft.row, status: 'draft', created_by: uid } });
              const inserted = await c.query(ins.text, ins.values);
              expect(inserted.rowCount, `plainMember inserting draft ${table}`).toBe(1);
              return c.query(`UPDATE ${table} SET status = 'in_review' WHERE org_id = $1 AND id = $2`, [orgs.A.id, draft.row.id]);
            });
            expect(expectRows(plainDraftAndSubmit, `plainMember submitting draft ${table} to in_review`).rowCount).toBe(1);
            for (const forbiddenStatus of ['in_review', 'approved', 'scheduled', 'sending', 'sent', 'paused', 'cancelled']) {
              expect(
                await probe(member, (c) => {
                  const q = insertSql({ table, values: { ...draft.row, id: randomUUID(), status: forbiddenStatus } });
                  return c.query(q.text, q.values);
                }),
                `inserting ${table} directly as ${forbiddenStatus} must be refused`,
              ).toMatchObject({ ok: false, code: '42501' });
            }
          } finally {
            await replicaDeleteRows(setupRows, 'campaign draft vs non-draft insert guard');
          }

          const hashA = 'a'.repeat(64);
          const hashB = 'b'.repeat(64);
          const approvalFor = (campaignId: string, revision: number, contentHash: string, decision: string): Row => ({
            table: 'ludy_email.campaign_approval',
            values: {
              org_id: orgs.A.id,
              id: randomUUID(),
              campaign_id: campaignId,
              revision,
              content_hash: contentHash,
              decision,
              decided_by: orgs.A.owner,
              snapshot: JSON.stringify({}),
            },
          });
          const refusedTargets = ['approved', 'scheduled', 'sending'] as const;
          const cases: Array<{
            label: string;
            initial: { revision: number; contentHash: string };
            approval: { decision: 'approved' | 'rejected'; onSibling?: true } | null;
            edited?: { revision: number; contentHash: string };
            targets: ReadonlyArray<'approved' | 'scheduled' | 'sending'>;
            allow: boolean;
          }> = [
            { label: 'without any campaign_approval row', initial: { revision: 1, contentHash: hashA }, approval: null, targets: refusedTargets, allow: false },
            { label: 'when approval belongs to a sibling campaign with matching revision and content_hash', initial: { revision: 1, contentHash: hashA }, approval: { decision: 'approved', onSibling: true }, targets: refusedTargets, allow: false },
            { label: 'when the matching decision rejected it', initial: { revision: 1, contentHash: hashA }, approval: { decision: 'rejected' }, targets: refusedTargets, allow: false },
            { label: 'after content_hash changed beyond the prior approval', initial: { revision: 1, contentHash: hashB }, approval: { decision: 'approved' }, edited: { revision: 1, contentHash: hashA }, targets: refusedTargets, allow: false },
            { label: 'after revision advanced beyond the prior approval even with the same content_hash', initial: { revision: 1, contentHash: hashA }, approval: { decision: 'approved' }, edited: { revision: 2, contentHash: hashA }, targets: refusedTargets, allow: false },
            { label: 'when an approved decision matches the same campaign, revision, and content_hash', initial: { revision: 1, contentHash: hashA }, approval: { decision: 'approved' }, targets: ['approved'], allow: true },
          ];
          for (const tc of cases) {
            const c = factory.make(orgs.A);
            const campaignId = c.row.id as string;
            const siblingId = randomUUID();
            const siblingRows: Row[] = tc.approval?.onSibling
              ? [
                  { table, values: { ...c.row, id: siblingId, name: `RLS sibling ${tag()}`, status: 'in_review', revision: tc.initial.revision, content_hash: tc.initial.contentHash } },
                  approvalFor(siblingId, tc.initial.revision, tc.initial.contentHash, tc.approval.decision),
                ]
              : [];
            const ownApproval = tc.approval && !tc.approval.onSibling ? [approvalFor(campaignId, tc.initial.revision, tc.initial.contentHash, tc.approval.decision)] : [];
            const rows: Row[] = [
              ...(c.setup ?? []),
              { table, values: { ...c.row, status: 'in_review', revision: tc.initial.revision, content_hash: tc.initial.contentHash } },
              ...ownApproval,
              ...siblingRows,
            ];
            const updates: SetupUpdate[] = [
              ...(c.setupUpdates ?? []),
              ...(tc.edited
                ? [
                    { table, set: { status: 'draft' }, where: { org_id: orgs.A.id, id: campaignId } },
                    { table, set: { revision: tc.edited.revision, content_hash: tc.edited.contentHash }, where: { org_id: orgs.A.id, id: campaignId } },
                    { table, set: { status: 'in_review' }, where: { org_id: orgs.A.id, id: campaignId } },
                  ]
                : []),
            ];
            await adminTx(rows, updates);
            try {
              for (const target of tc.targets) {
                const outcome = await probe(member, (cl) => cl.query(`UPDATE ${table} SET status = $3 WHERE org_id = $1 AND id = $2`, [orgs.A.id, campaignId, target]));
                if (tc.allow) {
                  expect(expectRows(outcome, `updating ${table} to ${target} ${tc.label}`).rowCount).toBe(1);
                } else {
                  expect(outcome, `updating ${table} to ${target} ${tc.label} must be refused`).toMatchObject({ ok: false, code: '42501' });
                }
              }
            } finally {
              await replicaDeleteRows(rows, `campaign transition (${tc.label})`);
            }
          }
        });
      }

      if (table === 'ludy_email.campaign_approval') {
        it('lets owners and admins record campaign approvals for themselves in a user context, while refusing spoofing, members, viewers, org-chart agents, and system', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const setupRows = built.setup ?? [];
          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          const campaignSetup = setupRows.find((r) => r.table === 'ludy_email.campaign');
          expect(campaignSetup, 'campaign setup row in campaign_approval factory').toBeTruthy();
          const seededCampaignId = randomUUID();
          const seededApprovalId = randomUUID();
          const readFixtureRows: Row[] = [
            {
              table: 'ludy_email.campaign',
              values: { ...campaignSetup!.values, id: seededCampaignId, name: `RLS approval read ${tag()}` },
            },
            {
              table: 'ludy_email.campaign_approval',
              values: { ...built.row, id: seededApprovalId, campaign_id: seededCampaignId, decided_by: orgs.A.owner },
            },
          ];
          const { actor: orgAgentActor, setupRows: agentSetupRows } = makeOrgAgentActor('RLS matrix approval guard');
          await adminTx([...setupRows, ...readFixtureRows, ...agentSetupRows], built.setupUpdates);
          try {
            const insertWithDecidedBy = (actor: Actor, decidedBy?: string) =>
              probe(actor, async (c) => {
                const uid = decidedBy ?? (await c.query<{ uid: string }>('SELECT ludy_kernel.ctx_user_id()::text AS uid')).rows[0]!.uid;
                const q = insertSql({ table, values: { ...built.row, id: randomUUID(), decided_by: uid } });
                return c.query(q.text, q.values);
              });
            for (const [who, actor] of [['owner', member], ['admin', adminPerson]] as const) {
              const outcome = await insertWithDecidedBy(actor);
              expect(expectRows(outcome, `${who} inserting into ${table}`).rowCount).toBe(1);
            }
            expect(
              await insertWithDecidedBy(adminPerson, orgs.A.owner),
              `admin inserting into ${table} while naming owner as decided_by must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });
            for (const [who, actor] of [['member', plainMember], ['viewer', viewerPerson]] as const) {
              expect(await insertWithDecidedBy(actor), `${who} inserting into ${table} must be refused`).toMatchObject({ ok: false, code: '42501' });
              expect(
                await insertWithDecidedBy(actor, orgs.A.owner),
                `${who} inserting into ${table} while naming owner as decided_by must be refused`,
              ).toMatchObject({ ok: false, code: '42501' });
            }
            expect(
              await insertWithDecidedBy(systemActor!, orgs.A.owner),
              `system inserting into ${table} must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });
            const ownerRead = expectRows(
              await probe(member, (c) => c.query(`SELECT id::text AS org FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededApprovalId])),
              `owner reading ${table}`,
            );
            expect(ownerRead.rows, `owner reads seeded ${table} row`).toEqual([{ org: seededApprovalId }]);
            const agentRead = await probe(orgAgentActor, (c) => c.query(`SELECT id::text AS org FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededApprovalId]));
            if (!can(table, orgAgentActor.role, 'SELECT')) {
              expectDenied(agentRead, PRIVILEGE_DENIED, `org-chart agent reading ${table}`);
            } else {
              expect(expectRows(agentRead, `org-chart agent reading ${table}`).rows, `org-chart agent reads no rows from ${table}`).toEqual([]);
            }
            expect(
              await insertWithDecidedBy(orgAgentActor, orgs.A.owner),
              `org-chart agent inserting into ${table} must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });
          } finally {
            await replicaDeleteRows([...setupRows, ...readFixtureRows, ...agentSetupRows], 'campaign_approval role test');
          }
        });
      }

      if (table === 'ludy_email.campaign_recipient') {
        it('lets ludy_worker in the org system context insert campaign recipients when approved and sending, while refusing all ludy_app user roles and org-chart agents', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const setupRows = built.setup ?? [];
          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          const { actor: orgAgentActor, setupRows: agentSetupRows } = makeOrgAgentActor('RLS matrix campaign recipient guard');
          await adminTx([...setupRows, ...agentSetupRows], built.setupUpdates);
          try {
            const outcome = await probe(systemActor!, (c) => {
              const q = insertSql({ table, values: built.row });
              return c.query(q.text, q.values);
            });
            expect(expectRows(outcome, `system inserting into ${table}`).rowCount).toBe(1);
            for (const [who, actor] of [['owner', member], ['admin', adminPerson], ['member', plainMember], ['viewer', viewerPerson], ['org-chart agent', orgAgentActor]] as const) {
              expect(
                await probe(actor, (c) => {
                  const q = insertSql({ table, values: { ...built.row, id: randomUUID() } });
                  return c.query(q.text, q.values);
                }),
                `${who} inserting into ${table} must be refused`,
              ).toMatchObject({ ok: false, code: '42501' });
            }
          } finally {
            await replicaDeleteRows([...setupRows, ...agentSetupRows], 'campaign_recipient control');
          }
        });

        it('refuses ludy_worker inserting campaign recipients when the campaign is still in_review without approval', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const unapprovedSetup = (built.setup ?? []).filter((r) => r.table !== 'ludy_email.campaign_approval');
          await adminTx(unapprovedSetup);
          try {
            const systemActor = actors.find((a) => a.system);
            expect(systemActor, 'system actor in actors').toBeTruthy();
            const outcome = await probe(systemActor!, (c) => {
              const q = insertSql({ table, values: built.row });
              return c.query(q.text, q.values);
            });
            expect(
              outcome,
              `system inserting into ${table} for an unapproved in_review campaign must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });
          } finally {
            await replicaDeleteRows(unapprovedSetup, 'campaign_recipient unapproved refusal');
          }
        });

        it('refuses ludy_worker inserting campaign recipients while the campaign is only scheduled, even with a matching approval', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const setupRows = built.setup ?? [];
          const scheduledOnlyUpdates = (built.setupUpdates ?? []).filter((u) => u.set.status !== 'sending');
          await adminTx(setupRows, scheduledOnlyUpdates);
          try {
            const systemActor = actors.find((a) => a.system);
            expect(systemActor, 'system actor in actors').toBeTruthy();
            const outcome = await probe(systemActor!, (c) => {
              const q = insertSql({ table, values: built.row });
              return c.query(q.text, q.values);
            });
            expect(
              outcome,
              `system inserting into ${table} for a scheduled campaign before sending must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });
          } finally {
            await replicaDeleteRows(setupRows, 'campaign_recipient scheduled refusal');
          }
        });
      }

      if (table === 'ludy_email.campaign_link') {
        it('lets system insert and org members read campaign links, while refusing all direct updates, deletes, and non-system inserts', async () => {
          const factory = factoryFor(table);
          const built = factory.make(orgs.A);
          const setupRows = built.setup ?? [];
          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          const { actor: orgAgentActor, setupRows: agentSetupRows } = makeOrgAgentActor('RLS matrix campaign link guard');
          await adminTx([...setupRows, ...agentSetupRows], built.setupUpdates);
          try {
            const seededLinkId = randomUUID();
            const seededUrl = `https://example.com/seeded-${tag()}`;
            await adminTx([
              {
                table,
                values: {
                  ...built.row,
                  id: seededLinkId,
                  url_sha256: createHash('sha256').update(seededUrl).digest('hex'),
                  target_url: seededUrl,
                },
              },
            ]);
            try {
              const memberRead = expectRows(
                await probe(member, (c) => c.query(`SELECT id::text AS org, click_count::int AS click_count FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededLinkId])),
                `owner reading ${table}`,
              );
              expect(memberRead.rows as unknown as Array<{ org: string; click_count: number }>, `owner reads seeded ${table} row and click_count`).toEqual([
                { org: seededLinkId, click_count: 0 },
              ]);

              const sysInsert = await probe(systemActor!, (c) => {
                const q = insertSql({ table, values: built.row });
                return c.query(q.text, q.values);
              });
              expect(expectRows(sysInsert, `system inserting into ${table}`).rowCount).toBe(1);

              for (const actor of actors.filter((a) => a.role !== 'ludy_definer_tenant')) {
                const who = `${actor.name} on ${table}`;
                expect(can(table, actor.role, 'UPDATE'), `${who}: holds UPDATE`).toBe(false);
                expect(can(table, actor.role, 'DELETE'), `${who}: holds DELETE`).toBe(false);
                expect(updatable.get(table)?.get(actor.role) ?? [], `${who}: holds UPDATE on columns`).toEqual([]);
              }

              for (const [who, actor] of [['owner', member], ['admin', adminPerson], ['member', plainMember], ['viewer', viewerPerson], ['org-chart agent', orgAgentActor]] as const) {
                const denyUrl = `https://example.com/deny-${tag()}`;
                expect(
                  await probe(actor, (c) => {
                    const q = insertSql({
                      table,
                      values: {
                        ...built.row,
                        id: randomUUID(),
                        url_sha256: createHash('sha256').update(denyUrl).digest('hex'),
                        target_url: denyUrl,
                      },
                    });
                    return c.query(q.text, q.values);
                  }),
                  `${who} inserting into ${table} must be refused`,
                ).toMatchObject({ ok: false, code: '42501' });
                expect(
                  await probe(actor, (c) => c.query(`UPDATE ${table} SET target_url = target_url WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededLinkId])),
                  `${who} updating target_url on ${table} must be refused`,
                ).toMatchObject({ ok: false, code: '42501' });
                expect(
                  await probe(actor, (c) => c.query(`UPDATE ${table} SET click_count = click_count WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededLinkId])),
                  `${who} updating click_count on ${table} must be refused`,
                ).toMatchObject({ ok: false, code: '42501' });
                expect(
                  await probe(actor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, seededLinkId])),
                  `${who} deleting from ${table} must be refused`,
                ).toMatchObject({ ok: false, code: '42501' });
              }
            } finally {
              await replicaDeleteRows([{ table, values: { org_id: orgs.A.id, id: seededLinkId } }], 'campaign_link seeded row');
            }
          } finally {
            await replicaDeleteRows([...setupRows, ...agentSetupRows], 'campaign_link guard test');
          }
        });
      }

      if (table === 'ludy_email.marketing_setting') {
        it('refuses system actors from initializing click_tracking_enabled = true and refuses non-manager updates to click_tracking_enabled', async () => {
          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          const { actor: orgAgentActor, setupRows: agentSetupRows } = makeOrgAgentActor('RLS matrix marketing_setting click tracking guard');
          await adminTx(agentSetupRows);
          try {
            expect(
              await probe(systemActor!, (c) =>
                c.query(
                  `INSERT INTO ${table} (org_id, id, click_tracking_enabled) VALUES ($1::uuid, $2::uuid, true)`,
                  [orgs.A.id, randomUUID()],
                ),
              ),
              `system inserting ${table} with click_tracking_enabled = true must be refused`,
            ).toMatchObject({ ok: false, code: '42501' });

            for (const [who, actor] of [['member', plainMember], ['viewer', viewerPerson], ['org-chart agent', orgAgentActor]] as const) {
              expect(
                await probe(actor, (c) =>
                  c.query(
                    `INSERT INTO ${table} (org_id, id, click_tracking_enabled) VALUES ($1::uuid, $2::uuid, true)`,
                    [orgs.A.id, randomUUID()],
                  ),
                ),
                `${who} inserting ${table} with click_tracking_enabled = true must be refused`,
              ).toMatchObject({ ok: false, code: '42501' });
              expect(
                await probe(actor, (c) =>
                  c.query(`UPDATE ${table} SET click_tracking_enabled = true WHERE org_id = $1`, [orgs.A.id]),
                ),
                `${who} updating click_tracking_enabled on ${table} must be refused`,
              ).toMatchObject({ ok: false, code: '42501' });
            }
          } finally {
            await replicaDeleteRows(agentSetupRows, 'marketing_setting click tracking guard');
          }
        });
      }

      if (relation.entityColumn && !MACHINERY.has(table)) {
        const column = relation.entityColumn;
        it('has the RESTRICTIVE le_scope policy, and a member limited to another entity reaches none of its rows', async () => {
          const factory = factoryFor(table);
          const { rows: policies } = await admin.query<{ cmd: string; roles: string[]; qual: string | null; check: string | null }>(
            `SELECT p.polcmd::text AS cmd,
                    ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                    pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
             FROM pg_catalog.pg_policy p WHERE p.polrelid = $1::regclass AND NOT p.polpermissive`,
            [table],
          );
          const predicate = leScopePredicate(column);
          // le_scope (legal_entity_scope on ludy_kernel.legal_entity); other RESTRICTIVE policies may sit beside it.
          expect(policies.filter((p) => p.qual === predicate || p.check === predicate), `${table} has ${column} and needs the RESTRICTIVE le_scope policy on it`).toEqual([
            { cmd: '*', roles: ['ludy_tenant'], qual: predicate, check: predicate },
          ]);

          const where = `${scoped.name} on ${table}`;
          // Every probe leaves out the member's own branch (only ludy_kernel.legal_entity has a row there: the branch).
          const others = `${column} <> '${branch}'::uuid`;
          // Reads: none of the org's other rows, all in its default entity.
          const read = expectRows(await probe(scoped, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE ${others}`)), `${where} (read)`);
          expect(read.rows, `${where}: rows of another entity`).toEqual([]);
          // Inserts: the factory's row (the default entity, named or inherited from a parent) is refused by RLS. Its
          // setup rows are committed first as the database owner, so the denial is the target row's, not a parent's.
          const built = factory.make(orgs.A);
          // A setup that a deferred check ties to the completing rows (a purchase document and its entry) commits with
          // them; completing rows that need the target row itself cannot, so then the setup commits alone. A setup that
          // commits neither way (a line or a void must join its entry in the entry's transaction) leaves the insert probe
          // out, and only for a factory that already documents why its insert probe is special.
          let parents = true;
          if (built.setup?.length) {
            parents = await adminTx(built.setup, built.setupUpdates, built.complete)
              .catch(() => adminTx(built.setup ?? [], built.setupUpdates))
              .then(
                () => true,
                (error: unknown) => {
                  if (!factory.noInsertControl && !factory.insertDenied) throw error;
                  return false;
                },
              );
          }
          if (parents && can(table, 'ludy_app', 'INSERT')) {
            const inserted = await probe(scoped, (c) => {
              const q = insertSql({ table, values: built.row });
              return c.query(q.text, q.values);
            });
            // 42501: row-level security, or a writer guard that keeps every app writer out of this table (portal rows,
            // tax rates and voids are written by the worker or a definer); either way the target row is refused.
            expect(inserted, `${where} (insert): a row of another entity must be refused with 42501`).toMatchObject({ ok: false, code: '42501' });
          }
          // Updates and deletes: nothing changes.
          const cols = columnsToUpdate(table, 'ludy_app');
          if (cols.length > 0 && can(table, 'ludy_app', 'SELECT')) {
            const set = factory.update?.set ?? `"${cols[0]}" = "${cols[0]}"`;
            const updated = await probe(scoped, (c) => c.query(`UPDATE ${table} SET ${set} WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
            expect(expectRows(updated, `${where} (update)`).rowCount, `${where}: rows of another entity updated`).toBe(0);
          }
          if (can(table, 'ludy_app', 'DELETE') && can(table, 'ludy_app', 'SELECT')) {
            const deleted = await probe(scoped, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
            expect(expectRows(deleted, `${where} (delete)`).rowCount, `${where}: rows of another entity deleted`).toBe(0);
          }
          await expectScopedVyOutside(table, others, parents ? built.row : null);
        });
      } else if (relation.entityColumn && MACHINERY.has(table)) {
        const column = relation.entityColumn;
        it('is definer-only (MACHINERY): entity-scoped actors are refused direct reads', async () => {
          const others = `${column} <> '${branch}'::uuid`;
          for (const actor of [scoped, scopedVy]) {
            expectDenied(
              await probe(actor, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE ${others}`)),
              PRIVILEGE_DENIED,
              `${actor.name} on ${table} (MACHINERY entity-scoped read)`,
            );
          }
        });
      }

      // HR data (wages, insurance, tax, the sealed identity and account numbers) is for owners and admins alone (#2538, ADR-0046), and that has to hold in the database, not only in the
      // commands: a plain member and a viewer, with no assigned role and no branch scope, reach no row, write none and delete none, while the owner and an admin do the same things
      // with the same outcomes. AUTHOR_ONLY proves the system context is out; this proves the people are. A policy that tests the actor is a user and drops the role test fails here (#2715).
      if (table.startsWith('ludy_hr.') && !MACHINERY.has(table)) {
        it('is for owners and admins only: a plain member and a viewer reach no row, and an admin does what the owner does', async () => {
          const factory = factoryFor(table);
          // Prove plainMember and viewerPerson have unrestricted entity scope ('*'), so le_scope cannot be what hides ludy_hr rows (#2717 G2).
          for (const who of [plainMember, viewerPerson]) {
            const scope = expectRows(await probe(who, (c) => c.query('SELECT ludy_kernel.ctx_le_scope() AS scope')), `${who.name} (le_scope)`);
            expect(scope.rows, `${who.name}: le_scope on ${table}`).toEqual([{ scope: ['*'] }]);
          }
          const readOwn = async (actor: Actor) => expectRows(await probe(actor, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE org_id = $1`, [orgs.A.id])), `${actor.name} (read)`);
          const ownerRead = await readOwn(member);
          expect(ownerRead.rows.length, `${table}: the owner reads the seeded rows of org A`).toBeGreaterThan(0);
          expect((await readOwn(adminPerson)).rows.length, `${adminPerson.name} reads what the owner reads on ${table}`).toBe(ownerRead.rows.length);
          for (const who of [plainMember, viewerPerson]) expect((await readOwn(who)).rows, `${who.name} reads a row of ${table}`).toEqual([]);

          // Inserts: each actor's own row (its parents committed first as the database owner). The owner and an admin get the same answer; the others are refused by row-level security.
          const outcomes = new Map<string, Awaited<ReturnType<typeof probe>>>();
          if (can(table, 'ludy_app', 'INSERT')) {
            for (const who of [member, adminPerson, plainMember, viewerPerson]) {
              const built = factory.make(orgs.A);
              if (built.setup?.length) await adminTx(built.setup, built.setupUpdates, built.complete).catch(() => adminTx(built.setup ?? [], built.setupUpdates));
              const q = insertSql({ table, values: built.row });
              outcomes.set(who.name, await probe(who, (c) => c.query(q.text, q.values)));
            }
            const owner = outcomes.get(member.name);
            const adminOutcome = outcomes.get(adminPerson.name);
            expect({ ok: adminOutcome?.ok, code: adminOutcome && !adminOutcome.ok ? adminOutcome.code : undefined }, `${adminPerson.name} inserting into ${table}, as the owner does`).toEqual({
              ok: owner?.ok,
              code: owner && !owner.ok ? owner.code : undefined,
            });
            for (const who of [plainMember, viewerPerson]) {
              expect(outcomes.get(who.name), `${who.name} inserting into ${table}: refused by row-level security`).toMatchObject({ ok: false, code: '42501' });
            }
          }

          // Updates and deletes: the owner and an admin reach the rows alike (the table's own guards may refuse a change, the same for both); the others change none.
          const cols = columnsToUpdate(table, 'ludy_app');
          const shape = (o: Awaited<ReturnType<typeof probe>>) => (o.ok ? { ok: true, rowCount: o.rowCount } : { ok: false, code: o.code });
          if (cols.length > 0 && can(table, 'ludy_app', 'SELECT')) {
            const set = factory.update?.set ?? `"${cols[0]}" = "${cols[0]}"`;
            const run = (who: Actor) => probe(who, (c) => c.query(`UPDATE ${table} SET ${set} WHERE org_id = $1`, [orgs.A.id]));
            expect(shape(await run(adminPerson)), `${adminPerson.name} updating ${table}, as the owner does`).toEqual(shape(await run(member)));
            for (const who of [plainMember, viewerPerson]) expect(expectRows(await run(who), `${who.name} (update)`).rowCount, `${who.name}: rows of ${table} updated`).toBe(0);
          }
          if (can(table, 'ludy_app', 'DELETE') && can(table, 'ludy_app', 'SELECT')) {
            const run = (who: Actor) => probe(who, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.A.id]));
            expect(shape(await run(adminPerson)), `${adminPerson.name} deleting from ${table}, as the owner does`).toEqual(shape(await run(member)));
            for (const who of [plainMember, viewerPerson]) expect(expectRows(await run(who), `${who.name} (delete)`).rowCount, `${who.name}: rows of ${table} deleted`).toBe(0);
          }

          // Blind UPDATE and DELETE sweeps (#2717 G1): run with no WHERE clause and assign constants without reading columns so SELECT policies
          // cannot mask an UPDATE-only or DELETE-only RLS gap (while staying compatible with per-command policies).
          if (cols.length > 0) {
            const blind = cols.includes('org_id')
              ? { sql: `UPDATE ${table} SET org_id = $1`, params: [orgs.A.id] }
              : factory.update?.blindSet
                ? { sql: `UPDATE ${table} SET ${factory.update.blindSet}`, params: [] }
                : cols.includes('updated_at')
                  ? { sql: `UPDATE ${table} SET updated_at = $1::timestamptz`, params: ['2026-11-01T00:00:00Z'] }
                  : undefined;
            if (!blind) {
              throw new Error(`${table} has updatable columns (${cols.join(', ')}) without org_id or updated_at: add update.blindSet (constant assignment with no column read) to ROW_FACTORIES`);
            }
            if (can(table, 'ludy_app', 'SELECT')) {
              if (!factory.update?.where) {
                const ownerSweep = await sweepRun(member, table, blind.sql, blind.params);
                expect(ownerSweep, `${member.name} blind-updating ${table} (control)`).toMatchObject({ ok: true });
                if (ownerSweep.ok) expect(ownerSweep.changed, `${member.name}: blind update control on ${table}`).toBeGreaterThan(0);
              }
              for (const who of [plainMember, viewerPerson]) {
                const swept = await sweepRun(who, table, blind.sql, blind.params);
                expect(swept, `${who.name} blind-updating ${table} without WHERE`).toEqual({ ok: true, visible: 0, changed: 0 });
              }
            } else {
              for (const who of [plainMember, viewerPerson]) {
                const outcome = await probe(who, (c) => c.query(blind.sql, blind.params));
                expect(expectRows(outcome, `${who.name} (blind update)`).rowCount, `${who.name}: blind update on ${table}`).toBe(0);
              }
            }
          } else {
            for (const who of [plainMember, viewerPerson]) {
              expectDenied(await probe(who, (c) => c.query(`UPDATE ${table} SET org_id = $1`, [orgs.A.id])), PRIVILEGE_DENIED, `${who.name} blind-updating ${table}`);
            }
          }
          if (can(table, 'ludy_app', 'DELETE')) {
            if (can(table, 'ludy_app', 'SELECT')) {
              for (const who of [plainMember, viewerPerson]) {
                const swept = await sweepRun(who, table, `DELETE FROM ${table}`, []);
                expect(swept, `${who.name} blind-deleting from ${table} without WHERE`).toEqual({ ok: true, visible: 0, changed: 0 });
              }
            } else {
              for (const who of [plainMember, viewerPerson]) {
                const outcome = await probe(who, (c) => c.query(`DELETE FROM ${table}`));
                expect(expectRows(outcome, `${who.name} (blind delete)`).rowCount, `${who.name}: blind delete on ${table}`).toBe(0);
              }
            }
          } else {
            for (const who of [plainMember, viewerPerson]) {
              expectDenied(await probe(who, (c) => c.query(`DELETE FROM ${table}`)), PRIVILEGE_DENIED, `${who.name} blind-deleting from ${table}`);
            }
          }
        });
      }

      // ADR-0063 M6 (#5914): the HR-copy marker on an attendees-only meeting is shown only to that meeting's recorder and to
      // the org's owners and admins, never to another attendee reader of the meeting, a plain member or a viewer.
      if (table === 'ludy_meetings.minutes_hr_link') {
        it('shows the HR-copy marker only to the meeting recorder, owners and admins, and hides it from attendee readers, plain members and viewers', async () => {
          const { rows: extraUsers } = await admin.query<{ id: string }>(
            `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
             VALUES ('rls-matrix', $1, $2), ('rls-matrix', $3, $4) RETURNING id`,
            [
              `hr-link-rec-${randomUUID()}`,
              `hr-link-rec-${randomUUID()}@rls.test`,
              `hr-link-att-${randomUUID()}`,
              `hr-link-att-${randomUUID()}@rls.test`,
            ],
          );
          const [recRow, attRow] = extraUsers;
          expect(recRow).toBeDefined();
          expect(attRow).toBeDefined();
          if (!recRow || !attRow) throw new Error('expected two inserted user_account rows');
          const recUser = recRow.id;
          const attUser = attRow.id;
          const mtg = meetingsMeetingRow({ id: orgs.A.id, owner: recUser }, 'attendees');
          const markerId = randomUUID();
          const readerRow = { org_id: orgs.A.id, id: randomUUID(), meeting_id: mtg.id, user_id: attUser };
          const markerRow = {
            org_id: orgs.A.id,
            id: markerId,
            meeting_id: mtg.id,
            copy_id: randomUUID(),
            created_by: recUser,
          };
          await adminTx([
            { table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: recUser, role: 'member' } },
            { table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: attUser, role: 'member' } },
            { table: 'ludy_meetings.meeting', values: mtg },
            { table: 'ludy_meetings.meeting_reader', values: readerRow },
            { table: 'ludy_meetings.minutes_hr_link', values: markerRow },
          ]);
          const userActor = (label: string, userId: string): Actor => ({
            name: `ludy_app as ${label} of org A`,
            role: 'ludy_app',
            client: member.client,
            org: 'A',
            enter: async (c) => {
              await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgs.A.id, contextToken(userId, orgs.A.id)]);
            },
          });
          const recActor = userActor('the meeting recorder (member)', recUser);
          const attActor = userActor('a non-recorder attendee reader', attUser);
          try {
            // Positive control: the attendee reader reads the attendees-only meeting itself.
            const attMeeting = expectRows(
              await probe(attActor, (c) => c.query('SELECT id::text AS org FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgs.A.id, mtg.id])),
              `${attActor.name} reading meeting`,
            );
            expect(attMeeting.rows, 'attendee reader reads the attendees-only meeting').toEqual([{ org: mtg.id }]);

            // Recorder, owner and admin each read the marker row.
            for (const allowed of [recActor, member, adminPerson]) {
              const seen = expectRows(
                await probe(allowed, (c) => c.query('SELECT id::text AS org FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND id = $2', [orgs.A.id, markerId])),
                `${allowed.name} reading minutes_hr_link`,
              );
              expect(seen.rows, `${allowed.name} reads minutes_hr_link`).toEqual([{ org: markerId }]);
            }

            // Attendee reader, plain member and viewer read zero rows and cannot delete the marker.
            for (const hidden of [attActor, plainMember, viewerPerson]) {
              const seen = expectRows(
                await probe(hidden, (c) => c.query('SELECT id::text AS org FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND id = $2', [orgs.A.id, markerId])),
                `${hidden.name} reading minutes_hr_link`,
              );
              expect(seen.rows, `${hidden.name} sees no minutes_hr_link row`).toEqual([]);
              const del = await probe(hidden, (c) => c.query('DELETE FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND id = $2', [orgs.A.id, markerId]));
              if (del.ok) expect(del.rowCount, `${hidden.name} deleting minutes_hr_link`).toBe(0);
              else expect(del, `${hidden.name} deleting minutes_hr_link`).toMatchObject({ code: '42501' });
            }
          } finally {
            await admin.query('DELETE FROM ludy_meetings.minutes_hr_link WHERE org_id = $1 AND id = $2', [orgs.A.id, markerId]);
            await admin.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgs.A.id, mtg.id]);
            await admin.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = ANY($2::uuid[])', [orgs.A.id, [recUser, attUser]]);
          }
        });
      }

      if (USER_OR_SYSTEM_ONLY_READ_TABLES.has(table)) {
        it('enforces RESTRICTIVE FOR SELECT (user/system only) and lets user and system contexts read org-visible and invited private-project rows while blocking org-chart agents', async () => {
          const { rows: selectPolicies } = await admin.query<{
            name: string;
            permissive: boolean;
            cmd: string;
            roles: string[];
            qual: string | null;
            check: string | null;
          }>(
            `SELECT p.polname AS name,
                    p.polpermissive AS permissive,
                    p.polcmd::text AS cmd,
                    ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                    pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual,
                    pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
               FROM pg_catalog.pg_policy p
              WHERE p.polrelid = $1::regclass
                AND NOT p.polpermissive
                AND p.polcmd::text = 'r'`,
            [table],
          );
          const actorSelectPolicies = selectPolicies.filter(
            (p) =>
              p.roles.length === 1 &&
              p.roles[0] === 'ludy_tenant' &&
              p.check === null &&
              p.qual !== null &&
              ACTOR_TYPE_USER_OR_SYSTEM_QUAL_RE.test(p.qual),
          );
          expect(
            actorSelectPolicies.length,
            `${table} must enforce a RESTRICTIVE FOR SELECT TO ludy_tenant policy limiting reads to ctx_actor_type() IN ('user', 'system')`,
          ).toBe(1);

          const factory = factoryFor(table);
          const orgBuiltRaw = factory.make(orgs.A);
          const probeBuiltRaw = factory.make(orgs.A);
          // ludy_kernel.agent_playbook enforces UNIQUE (org_id, coworker_key) and beforeAll already seeded 'gm' in orgs.A.
          const orgBuilt =
            table === 'ludy_kernel.agent_playbook'
              ? { ...orgBuiltRaw, row: { ...orgBuiltRaw.row, coworker_key: 'finance' } }
              : orgBuiltRaw;
          const probeBuilt =
            table === 'ludy_kernel.agent_playbook'
              ? { ...probeBuiltRaw, row: { ...probeBuiltRaw.row, coworker_key: 'sales' } }
              : probeBuiltRaw;
          const orgSetup = orgBuilt.setup ?? [];
          const probeSetup = probeBuilt.setup ?? [];
          const orgRowId = String(orgBuilt.row.id);
          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          const appCols = columnsToUpdate(table, 'ludy_app');
          const requiredAppOps = USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS.get(table);
          expect(requiredAppOps, `${table} must declare required ludy_app operations`).toBeDefined();
          for (const op of requiredAppOps!) {
            const held =
              op === 'UPDATE' && USER_OWNED_WRITE_TABLES.has(table)
                ? can(table, 'ludy_app', op) || appCols.length > 0
                : can(table, 'ludy_app', op);
            expect(held, `ludy_app must hold ${op} on ${table}`).toBe(true);
          }
          if (requiredAppOps!.includes('UPDATE')) {
            expect(appCols.length, `ludy_app must have updatable columns on ${table}`).toBeGreaterThan(0);
          }
          const appBlind = appCols.length > 0 ? blindUpdateFor(table, appCols, factory.update?.blindSet) : undefined;
          const appSet =
            appCols.length > 0
              ? appCols.includes('org_id')
                ? 'org_id = org_id'
                : (factory.update?.set ?? `"${appCols[0]}" = "${appCols[0]}"`)
              : undefined;

          const readIds = async (actor: Actor, targetIds: readonly string[], label: string) =>
            expectRows(
              await probe(actor, (c) =>
                c.query(`SELECT id::text AS org FROM ${table} WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgs.A.id, targetIds]),
              ),
              label,
            )
              .rows.map((r) => r.org)
              .sort();

          let freshSeqNo = 1;
          const freshRowValues = (
            baseRow: Values,
            actorUserId: string,
            extra?: {
              labelId?: string | undefined;
              fieldId?: string | undefined;
              goalId?: string | undefined;
              threadId?: string | undefined;
            },
          ): Values => {
            const nextId = randomUUID();
            return {
              ...baseRow,
              id: nextId,
              ...('name' in baseRow ? { name: `RLS priv ${tag()}` } : {}),
              ...('label' in baseRow ? { label: `RLS label ${tag()}` } : {}),
              ...('key' in baseRow ? { key: `cf_${tag()}` } : {}),
              ...('slug' in baseRow ? { slug: `ch-${tag()}` } : {}),
              ...('tool_name' in baseRow ? { tool_name: `tool_${tag()}` } : {}),
              ...('server_url' in baseRow ? { server_url: `https://mcp-${tag()}.example.com/v1` } : {}),
              ...('run_key' in baseRow ? { run_key: `rls-run-${tag()}` } : {}),
              ...('cluster_key' in baseRow ? { cluster_key: `cluster-${tag()}` } : {}),
              ...('seq_no' in baseRow
                ? (() => {
                    const nextSeq = ++freshSeqNo;
                    return {
                      seq_no: nextSeq,
                      ...('code' in baseRow ? { code: `CO-${String(nextSeq).padStart(3, '0')}` } : {}),
                    };
                  })()
                : {}),
              ...('hook_key_hash' in baseRow ? { hook_key_hash: hex64() } : {}),
              ...('widget_key' in baseRow ? { widget_key: `wc_${randomUUID().replace(/-/g, '')}` } : {}),
              ...('user_id' in baseRow ? { user_id: actorUserId } : {}),
              ...('author_user_id' in baseRow ? { author_user_id: actorUserId } : {}),
              ...('created_by' in baseRow ? { created_by: actorUserId } : {}),
              ...('updated_by' in baseRow ? { updated_by: actorUserId } : {}),
              ...('uploaded_by' in baseRow ? { uploaded_by: actorUserId } : {}),
              ...('storage_key' in baseRow
                ? {
                    storage_key:
                      table === 'ludy_projects.project_work_order_attachment'
                        ? `orgs/${orgs.A.id}/projects/work-order-attachments/${nextId}`
                        : `projects/${orgs.A.id}/${nextId}`,
                  }
                : {}),
              ...(table === 'ludy_projects.project_work_order_submission' && 'round_no' in baseRow ? { round_no: ++freshSeqNo } : {}),
              ...(table === 'ludy_projects.portal_csat_rating' && 'target_id' in baseRow ? { target_id: randomUUID() } : {}),
              ...(table === 'ludy_projects.project_budget_line' && 'code' in baseRow ? { code: `BOQ-${String(++freshSeqNo).padStart(2, '0')}` } : {}),
              ...(table === 'ludy_projects.project_snag' && 'code' in baseRow ? { code: `SNAG-${String('seq_no' in baseRow ? freshSeqNo : ++freshSeqNo).padStart(3, '0')}` } : {}),
              ...(table === 'ludy_projects.project_warranty' && 'code' in baseRow ? { code: `WAR-${String('seq_no' in baseRow ? freshSeqNo : ++freshSeqNo).padStart(3, '0')}` } : {}),
              ...(table === 'ludy_projects.project_deliverable_proof' && 'code' in baseRow ? { code: `PRF-${String('seq_no' in baseRow ? freshSeqNo : ++freshSeqNo).padStart(3, '0')}` } : {}),
              ...(table === 'ludy_projects.project_deliverable_proof_revision' && 'revision_no' in baseRow ? { revision_no: ++freshSeqNo } : {}),
              ...(table === 'ludy_projects.project_deliverable_proof_pin' && 'pin_no' in baseRow ? { pin_no: ++freshSeqNo } : {}),
              ...(table === 'ludy_projects.project_site_log' && 'log_date' in baseRow
                ? { log_date: new Date(Date.UTC(2026, 0, 1 + ++freshSeqNo)).toISOString().slice(0, 10) }
                : {}),
              ...(table === 'ludy_projects.project_subcontract' && 'code' in baseRow ? { code: `SUB-${String(++freshSeqNo).padStart(3, '0')}` } : {}),
              ...(table === 'ludy_projects.project_subcontract_cert' && 'cert_no' in baseRow ? { cert_no: ++freshSeqNo } : {}),
              ...(table === 'ludy_projects.project_punch_items' && 'code' in baseRow ? { code: `PL-${String(++freshSeqNo).padStart(3, '0')}` } : {}),
              ...(table === 'ludy_projects.project_handovers' && 'handover_number' in baseRow
                ? { handover_number: `HO-${String(++freshSeqNo).padStart(3, '0')}` }
                : {}),
              ...(table === 'ludy_projects.project_equipment_checkouts' && 'checkout_number' in baseRow
                ? { checkout_number: `EQC-${String(++freshSeqNo).padStart(3, '0')}` }
                : {}),
              ...(table === 'ludy_projects.project_drawings' && 'drawing_number' in baseRow
                ? { drawing_number: `DWG-${String(++freshSeqNo).padStart(3, '0')}` }
                : {}),
              ...(table === 'ludy_projects.project_drawing_revisions' && 'revision_code' in baseRow
                ? { revision_code: `REV-${String(++freshSeqNo).padStart(3, '0')}` }
                : {}),
              ...(table === 'ludy_kernel.agent_playbook' && 'coworker_key' in baseRow
                ? { coworker_key: (['sales', 'marketing', 'analytics', 'system'] as const)[++freshSeqNo % 4] }
                : {}),
              ...(table === 'ludy_projects.project_rfi_submittal' && 'code' in baseRow
                ? { code: `RFI-${String('seq_no' in baseRow ? freshSeqNo : ++freshSeqNo).padStart(3, '0')}` }
                : {}),
              ...(extra?.labelId ? { label_id: extra.labelId } : {}),
              ...(extra?.fieldId ? { field_id: extra.fieldId } : {}),
              ...(extra?.goalId ? { goal_id: extra.goalId } : {}),
              ...(extra?.threadId ? { thread_id: extra.threadId } : {}),
            };
          };

          const verifyOrgAgentGuards = async (orgAgentActor: Actor, targetIds: readonly string[]) => {
            const agentReadAll = expectRows(
              await probe(orgAgentActor, (c) => c.query(`SELECT id::text AS org FROM ${table}`)),
              `org-chart agent reading ${table}`,
            );
            expect(agentReadAll.rows, `org-chart agent reads 0 rows from ${table}`).toEqual([]);
            expect(
              await readIds(orgAgentActor, targetIds, `org-chart agent reading ${table} by id`),
              `org-chart agent reads 0 seeded rows of ${table}`,
            ).toEqual([]);

            if (can(table, 'ludy_worker', 'INSERT')) {
              const q = insertSql({ table, values: probeBuilt.row });
              expectDenied(
                await probe(orgAgentActor, (c) => c.query(q.text, q.values)),
                AGENT_FORBIDDEN,
                `org-chart agent inserting into ${table}`,
              );
            }

            const cols = columnsToUpdate(table, 'ludy_worker');
            if (cols.length === 0) {
              expectDenied(
                await probe(orgAgentActor, (c) => c.query(`UPDATE ${table} SET org_id = $1`, [orgs.A.id])),
                PRIVILEGE_DENIED,
                `org-chart agent updating ${table}`,
              );
            } else {
              const blind = blindUpdateFor(table, cols, factory.update?.blindSet);
              const updateSweep = await sweepRun(orgAgentActor, table, blind.sql, blind.params);
              if (updateSweep.ok) {
                expect(updateSweep, `org-chart agent blind-updating ${table} without WHERE`).toEqual({ ok: true, visible: 0, changed: 0 });
              } else {
                expect(updateSweep, `org-chart agent blind-updating ${table} without WHERE`).toEqual({
                  ok: false,
                  code: '42501',
                  message: 'AGENT_FORBIDDEN',
                });
              }
            }

            if (can(table, 'ludy_worker', 'DELETE')) {
              const deleteSweep = await sweepRun(orgAgentActor, table, `DELETE FROM ${table}`, []);
              if (deleteSweep.ok) {
                expect(deleteSweep, `org-chart agent blind-deleting from ${table} without WHERE`).toEqual({ ok: true, visible: 0, changed: 0 });
              } else {
                expect(deleteSweep, `org-chart agent blind-deleting from ${table} without WHERE`).toEqual({
                  ok: false,
                  code: '42501',
                  message: 'AGENT_FORBIDDEN',
                });
              }
            } else {
              expectDenied(
                await probe(orgAgentActor, (c) => c.query(`DELETE FROM ${table}`)),
                PRIVILEGE_DENIED,
                `org-chart agent deleting from ${table}`,
              );
            }
          };

          const { actor: orgAgentActor, setupRows: agentSetupRows } = makeOrgAgentActor(`RLS matrix ${table} org-agent guard`);
          if (ORG_ADMIN_WRITE_TABLES.has(table)) {
            const seededRows: Row[] = [...orgSetup, { table, values: orgBuilt.row }, ...probeSetup];
            const targetIds = [orgRowId];
            await adminTx([...seededRows, ...agentSetupRows]);
            try {
              for (const reader of [member, adminPerson, plainMember, viewerPerson, systemActor!]) {
                expect(
                  await readIds(reader, targetIds, `${reader.name} reading ${table}`),
                  `${reader.name} reads org-scoped rows of ${table}`,
                ).toEqual([orgRowId]);
              }

              for (const [deniedActor, deniedUserId, roleLabel] of [
                [plainMember, plainMemberUser, 'plain member'],
                [viewerPerson, viewerPersonUser, 'viewer'],
              ] as const) {
                const deniedInsert = insertSql({ table, values: freshRowValues(orgBuilt.row, deniedUserId) });
                expectDenied(
                  await probe(deniedActor, (c) => c.query(deniedInsert.text, deniedInsert.values)),
                  RLS_DENIED,
                  `${roleLabel} inserting into org-admin-only ${table}`,
                );
                if (appBlind && appSet) {
                  expect(
                    await blindUntouchedIds(deniedActor, table, appBlind.sql, appBlind.params, [orgRowId]),
                    `${roleLabel} blind-updating ${table} without WHERE leaves org rows untouched`,
                  ).toEqual([orgRowId]);
                  expect(
                    await probe(deniedActor, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                    `${roleLabel} updating ${table}`,
                  ).toMatchObject({ ok: true, rowCount: 0 });
                }
                expect(
                  await blindUntouchedIds(deniedActor, table, `DELETE FROM ${table}`, [], [orgRowId]),
                  `${roleLabel} blind-deleting ${table} without WHERE leaves org rows untouched`,
                ).toEqual([orgRowId]);
                expect(
                  await probe(deniedActor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                  `${roleLabel} deleting from ${table}`,
                ).toMatchObject({ ok: true, rowCount: 0 });
              }

              for (const [allowedActor, allowedUserId, roleLabel] of [
                [member, orgs.A.owner, 'org owner'],
                [adminPerson, adminPersonUser, 'org admin'],
              ] as const) {
                const allowedInsert = insertSql({ table, values: freshRowValues(orgBuilt.row, allowedUserId) });
                expect(
                  await probe(allowedActor, (c) => c.query(allowedInsert.text, allowedInsert.values)),
                  `${roleLabel} inserting into ${table}`,
                ).toMatchObject({ ok: true, rowCount: 1 });
                if (appBlind && appSet) {
                  expect(
                    await blindUntouchedIds(allowedActor, table, appBlind.sql, appBlind.params, [orgRowId]),
                    `${roleLabel} blind-updating ${table} updates org row`,
                  ).toEqual([]);
                  expect(
                    await probe(allowedActor, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                    `${roleLabel} updating ${table}`,
                  ).toMatchObject({ ok: true, rowCount: 1 });
                }
                expect(
                  await blindUntouchedIds(allowedActor, table, `DELETE FROM ${table}`, [], [orgRowId]),
                  `${roleLabel} blind-deleting ${table} deletes org row`,
                ).toEqual([]);
                expect(
                  await probe(allowedActor, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                  `${roleLabel} deleting from ${table}`,
                ).toMatchObject({ ok: true, rowCount: 1 });
              }

              await verifyOrgAgentGuards(orgAgentActor, targetIds);
            } finally {
              await replicaDeleteRows([...seededRows, ...agentSetupRows], `${table} org-admin org-agent guard`);
            }
            return;
          }

          const asPrivate = (built: Built, ownerUserId?: string) => {
            const setup = [...(built.setup ?? [])];
            expect(setup[0]?.table, `${table} factory setup[0] must be ludy_projects.project`).toBe('ludy_projects.project');
            setup[0] = {
              ...setup[0]!,
              values: {
                ...setup[0]!.values,
                visibility: 'private',
                ...(ownerUserId ? { owner_user_id: ownerUserId } : {}),
              },
            };
            return { projectId: String(setup[0]!.values.id), setup, rowId: String(built.row.id), row: built.row };
          };
          const priv = asPrivate(factory.make(orgs.A));
          const ownedPriv = PROJECT_OWNER_WRITE_TABLES.has(table)
            ? asPrivate(factory.make(orgs.A), invitedProjectMemberUser)
            : USER_OWNED_WRITE_TABLES.has(table)
              ? (() => {
                  const built = factory.make(orgs.A);
                  return asPrivate({ ...built, row: { ...built.row, user_id: invitedProjectMemberUser } });
                })()
              : undefined;
          const otherPriv = asPrivate(factory.make(orgs.A));
          const writePriv = ownedPriv ?? priv;
          const extraLabelFor = (projectId: string) =>
            table === 'ludy_projects.project_task_label' ? projectsLabelRow(orgs.A, projectId) : undefined;
          const extraFieldFor = (projectId: string) =>
            table === 'ludy_projects.project_task_field_value' ? projectsCustomFieldRow(orgs.A, projectId) : undefined;
          const extraGoalFor = () => (table === 'ludy_projects.project_goal_link' ? projectsGoalRow(orgs.A) : undefined);
          const extraMetaFieldFor = () => (table === 'ludy_projects.project_meta_field_value' ? projectsMetaFieldRow(orgs.A) : undefined);
          const extraThreadFor = (target: typeof priv | undefined) => {
            if (!target || table !== 'ludy_projects.project_comms_read') return undefined;
            const channelRow = target.setup.find((r) => r.table === 'ludy_projects.project_comms_channel');
            return channelRow ? projectsCommsThreadRow(orgs.A, target.projectId, String(channelRow.values.id)) : undefined;
          };
          const extraPrivLabel = extraLabelFor(priv.projectId);
          const extraOtherPrivLabel = extraLabelFor(otherPriv.projectId);
          const extraPrivField = extraFieldFor(priv.projectId);
          const extraOtherPrivField = extraFieldFor(otherPriv.projectId);
          const extraPrivGoal = PROJECT_OWNER_WRITE_TABLES.has(table) ? extraGoalFor() : undefined;
          const extraWriteGoal = extraGoalFor();
          const extraOtherGoal = extraGoalFor();
          const extraPrivMetaField = PROJECT_OWNER_WRITE_TABLES.has(table) ? extraMetaFieldFor() : undefined;
          const extraWriteMetaField = extraMetaFieldFor();
          const extraOtherMetaField = extraMetaFieldFor();
          const extraPrivThread = extraThreadFor(priv);
          const extraOwnedPrivThread = extraThreadFor(ownedPriv);
          const extraOtherPrivThread = extraThreadFor(otherPriv);
          const privMemberRow: Row = {
            table: 'ludy_projects.project_member',
            values: { org_id: orgs.A.id, id: randomUUID(), project_id: priv.projectId, user_id: invitedProjectMemberUser },
          };
          const ownedPrivMemberRows: Row[] = ownedPriv
            ? USER_OWNED_WRITE_TABLES.has(table)
              ? [
                  ownedPriv.setup[0]!,
                  {
                    table: 'ludy_projects.project_member',
                    values: { org_id: orgs.A.id, id: randomUUID(), project_id: ownedPriv.projectId, user_id: invitedProjectMemberUser },
                  },
                  ...ownedPriv.setup.slice(1),
                  ...(extraOwnedPrivThread ? [{ table: 'ludy_projects.project_comms_thread', values: extraOwnedPrivThread }] : []),
                  { table, values: ownedPriv.row },
                ]
              : [...ownedPriv.setup, { table, values: ownedPriv.row }]
            : [];
          const seededRows: Row[] = [
            ...orgSetup,
            { table, values: orgBuilt.row },
            ...priv.setup.slice(0, 1),
            privMemberRow,
            ...priv.setup.slice(1),
            ...(extraPrivLabel ? [{ table: 'ludy_projects.project_label', values: extraPrivLabel }] : []),
            ...(extraPrivField ? [{ table: 'ludy_projects.project_custom_field', values: extraPrivField }] : []),
            ...(extraPrivGoal ? [{ table: 'ludy_projects.project_goal', values: extraPrivGoal }] : []),
            ...(extraPrivMetaField ? [{ table: 'ludy_projects.project_meta_field', values: extraPrivMetaField }] : []),
            ...(extraPrivThread ? [{ table: 'ludy_projects.project_comms_thread', values: extraPrivThread }] : []),
            { table, values: priv.row },
            ...ownedPrivMemberRows,
            ...(extraWriteGoal ? [{ table: 'ludy_projects.project_goal', values: extraWriteGoal }] : []),
            ...(extraWriteMetaField ? [{ table: 'ludy_projects.project_meta_field', values: extraWriteMetaField }] : []),
            ...otherPriv.setup,
            ...(extraOtherPrivLabel ? [{ table: 'ludy_projects.project_label', values: extraOtherPrivLabel }] : []),
            ...(extraOtherPrivField ? [{ table: 'ludy_projects.project_custom_field', values: extraOtherPrivField }] : []),
            ...(extraOtherGoal ? [{ table: 'ludy_projects.project_goal', values: extraOtherGoal }] : []),
            ...(extraOtherMetaField ? [{ table: 'ludy_projects.project_meta_field', values: extraOtherMetaField }] : []),
            ...(extraOtherPrivThread ? [{ table: 'ludy_projects.project_comms_thread', values: extraOtherPrivThread }] : []),
            { table, values: otherPriv.row },
            ...probeSetup,
          ];
          await adminTx([...seededRows, ...agentSetupRows]);
          try {
            const privateIds = [priv.rowId, otherPriv.rowId, ...(ownedPriv ? [ownedPriv.rowId] : [])].sort();
            const targetIds = [orgRowId, ...privateIds];

            const expectedAll = [...targetIds].sort();
            const expectedInvited = [orgRowId, priv.rowId, ...(ownedPriv ? [ownedPriv.rowId] : [])].sort();
            expect(await readIds(member, targetIds, `owner reading ${table}`), `owner reads org and all private rows of ${table}`).toEqual(expectedAll);
            expect(await readIds(systemActor!, targetIds, `system reading ${table}`), `system reads org and all private rows of ${table}`).toEqual(expectedAll);
            expect(
              await readIds(invitedProjectMember, targetIds, `invited member reading ${table}`),
              `invited plain member reads org-visible and invited/owned private project rows of ${table} (hiding other private project row)`,
            ).toEqual(expectedInvited);
            expect(
              await readIds(plainMember, targetIds, `plain member reading ${table}`),
              `uninvited plain member reads only org-visible row of ${table} (hiding all private project rows)`,
            ).toEqual([orgRowId]);

            const writeExtra = {
              labelId: ownedPriv ? undefined : extraPrivLabel?.id,
              fieldId: ownedPriv ? extraWriteMetaField?.id : extraPrivField?.id,
              goalId: extraWriteGoal?.id,
              threadId: ownedPriv ? extraOwnedPrivThread?.id : extraPrivThread?.id,
            };
            const deniedPlainInsert = insertSql({ table, values: freshRowValues(writePriv.row, plainMemberUser, writeExtra) });
            expectDenied(
              await probe(plainMember, (c) => c.query(deniedPlainInsert.text, deniedPlainInsert.values)),
              RLS_DENIED,
              `uninvited plain member inserting into private project on ${table}`,
            );
            const deniedOtherInsert = insertSql({
              table,
              values: freshRowValues(otherPriv.row, invitedProjectMemberUser, {
                labelId: extraOtherPrivLabel?.id,
                fieldId: extraOtherMetaField?.id ?? extraOtherPrivField?.id,
                goalId: extraOtherGoal?.id,
                threadId: extraOtherPrivThread?.id,
              }),
            });
            expectDenied(
              await probe(invitedProjectMember, (c) => c.query(deniedOtherInsert.text, deniedOtherInsert.values)),
              RLS_DENIED,
              `invited plain member inserting into uninvited private project on ${table}`,
            );
            if (PROJECT_OWNER_WRITE_TABLES.has(table)) {
              const deniedOwnerPrivInsert = insertSql({
                table,
                values: freshRowValues(priv.row, invitedProjectMemberUser, {
                  labelId: extraPrivLabel?.id,
                  fieldId: extraPrivMetaField?.id ?? extraPrivField?.id,
                  goalId: extraPrivGoal?.id,
                  threadId: extraPrivThread?.id,
                }),
              });
              expectDenied(
                await probe(invitedProjectMember, (c) => c.query(deniedOwnerPrivInsert.text, deniedOwnerPrivInsert.values)),
                RLS_DENIED,
                `invited non-owner plain member inserting into private project on ${table}`,
              );
            }
            if (USER_OWNED_WRITE_TABLES.has(table)) {
              const spoofedInsert = insertSql({
                table,
                values: { ...freshRowValues(priv.row, invitedProjectMemberUser, { ...writeExtra, threadId: extraPrivThread?.id }), user_id: orgs.A.owner },
              });
              expectDenied(
                await probe(invitedProjectMember, (c) => c.query(spoofedInsert.text, spoofedInsert.values)),
                RLS_DENIED,
                `invited plain member spoofing another user_id when inserting into ${table}`,
              );
            }
            const allowedPrivInsert = insertSql({ table, values: freshRowValues(writePriv.row, invitedProjectMemberUser, writeExtra) });
            expect(
              await probe(invitedProjectMember, (c) => c.query(allowedPrivInsert.text, allowedPrivInsert.values)),
              `authorized project writer inserting into private project on ${table}`,
            ).toMatchObject({ ok: true, rowCount: 1 });

            if (appBlind && appSet) {
              expect(
                await blindUntouchedIds(plainMember, table, appBlind.sql, appBlind.params, privateIds),
                `uninvited plain member blind-updating ${table} without WHERE leaves all private project rows untouched`,
              ).toEqual(privateIds);
              if (PROJECT_OWNER_WRITE_TABLES.has(table)) {
                expect(
                  await blindUntouchedIds(invitedProjectMember, table, appBlind.sql, appBlind.params, [writePriv.rowId, priv.rowId, otherPriv.rowId]),
                  `project owner blind-updating ${table} without WHERE updates owned private row and leaves invited non-owner and uninvited private projects untouched`,
                ).toEqual([priv.rowId, otherPriv.rowId].sort());
                expect(
                  await probe(invitedProjectMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, priv.rowId])),
                  `invited non-owner plain member updating private project row on ${table}`,
                ).toMatchObject({ ok: true, rowCount: 0 });
              } else {
                expect(
                  await blindUntouchedIds(invitedProjectMember, table, appBlind.sql, appBlind.params, [writePriv.rowId, otherPriv.rowId]),
                  `authorized project writer blind-updating ${table} without WHERE updates permitted private row and leaves other private project untouched`,
                ).toEqual([otherPriv.rowId]);
              }
              expect(
                await probe(plainMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, writePriv.rowId])),
                `uninvited plain member updating private project row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
              expect(
                await probe(invitedProjectMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, writePriv.rowId])),
                `authorized project writer updating permitted private project row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 1 });
              expect(
                await probe(invitedProjectMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, otherPriv.rowId])),
                `invited plain member updating uninvited private project row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
              if (USER_OWNED_WRITE_TABLES.has(table)) {
                expect(
                  await blindUntouchedIds(plainMember, table, appBlind.sql, appBlind.params, [orgRowId, ...privateIds]),
                  `plain member blind-updating ${table} without WHERE leaves another owner's org-visible and private rows untouched`,
                ).toEqual([orgRowId, ...privateIds].sort());
                expect(
                  await blindUntouchedIds(invitedProjectMember, table, appBlind.sql, appBlind.params, [orgRowId, writePriv.rowId, priv.rowId, otherPriv.rowId]),
                  `invited plain member blind-updating ${table} without WHERE updates only own row and leaves other owners' shared rows untouched`,
                ).toEqual([orgRowId, priv.rowId, otherPriv.rowId].sort());
                expect(
                  await probe(plainMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                  `plain member updating another owner's org-visible shared row on ${table}`,
                ).toMatchObject({ ok: true, rowCount: 0 });
                expect(
                  await probe(invitedProjectMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                  `invited plain member updating another owner's org-visible shared row on ${table}`,
                ).toMatchObject({ ok: true, rowCount: 0 });
                expect(
                  await probe(invitedProjectMember, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, priv.rowId])),
                  `invited plain member updating another owner's invited private shared row on ${table}`,
                ).toMatchObject({ ok: true, rowCount: 0 });
              }
            } else {
              expect(can(table, 'ludy_app', 'UPDATE'), `ludy_app must not hold table UPDATE on ${table} without updatable columns`).toBe(false);
              expectDenied(
                await probe(plainMember, (c) => c.query(`UPDATE ${table} SET org_id = $1`, [orgs.A.id])),
                PRIVILEGE_DENIED,
                `ludy_app updating ${table} when UPDATE is revoked`,
              );
            }

            expect(
              await blindUntouchedIds(plainMember, table, `DELETE FROM ${table}`, [], privateIds),
              `uninvited plain member blind-deleting ${table} without WHERE leaves all private project rows untouched`,
            ).toEqual(privateIds);
            if (PROJECT_OWNER_WRITE_TABLES.has(table)) {
              expect(
                await blindUntouchedIds(invitedProjectMember, table, `DELETE FROM ${table}`, [], [writePriv.rowId, priv.rowId, otherPriv.rowId]),
                `project owner blind-deleting ${table} without WHERE deletes owned private row and leaves invited non-owner and uninvited private projects untouched`,
              ).toEqual([priv.rowId, otherPriv.rowId].sort());
              expect(
                await probe(invitedProjectMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, priv.rowId])),
                `invited non-owner plain member deleting private project row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
            } else {
              expect(
                await blindUntouchedIds(invitedProjectMember, table, `DELETE FROM ${table}`, [], [writePriv.rowId, otherPriv.rowId]),
                `authorized project writer blind-deleting ${table} without WHERE deletes permitted private row and leaves other private project untouched`,
              ).toEqual([otherPriv.rowId]);
            }
            if (USER_OWNED_WRITE_TABLES.has(table)) {
              expect(
                await blindUntouchedIds(plainMember, table, `DELETE FROM ${table}`, [], [orgRowId, ...privateIds]),
                `plain member blind-deleting ${table} without WHERE leaves another owner's org-visible and private rows untouched`,
              ).toEqual([orgRowId, ...privateIds].sort());
              expect(
                await blindUntouchedIds(invitedProjectMember, table, `DELETE FROM ${table}`, [], [orgRowId, writePriv.rowId, priv.rowId, otherPriv.rowId]),
                `invited plain member blind-deleting ${table} without WHERE deletes only own row and leaves other owners' shared rows untouched`,
              ).toEqual([orgRowId, priv.rowId, otherPriv.rowId].sort());
            }
            expect(
              await probe(plainMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, writePriv.rowId])),
              `uninvited plain member deleting private project row on ${table}`,
            ).toMatchObject({ ok: true, rowCount: 0 });
            expect(
              await probe(invitedProjectMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, writePriv.rowId])),
              `authorized project writer deleting permitted private project row on ${table}`,
            ).toMatchObject({ ok: true, rowCount: 1 });
            expect(
              await probe(invitedProjectMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, otherPriv.rowId])),
              `invited plain member deleting uninvited private project row on ${table}`,
            ).toMatchObject({ ok: true, rowCount: 0 });
            if (USER_OWNED_WRITE_TABLES.has(table)) {
              expect(
                await probe(plainMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                `plain member deleting another owner's org-visible shared row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
              expect(
                await probe(invitedProjectMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, orgRowId])),
                `invited plain member deleting another owner's org-visible shared row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
              expect(
                await probe(invitedProjectMember, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, priv.rowId])),
                `invited plain member deleting another owner's invited private shared row on ${table}`,
              ).toMatchObject({ ok: true, rowCount: 0 });
            }

            await verifyOrgAgentGuards(orgAgentActor, targetIds);
          } finally {
            await replicaDeleteRows([...seededRows, ...agentSetupRows], `${table} org-agent guard`);
          }
        });
      }

      if (table === 'ludy_projects.task_attachment') {
        it('enforces task-level le_scope on reads and writes within an org-visible project', async () => {
          const { rows: defaults } = await admin.query<{ id: string }>(
            'SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgs.A.id],
          );
          const defaultEntity = defaults[0]?.id;
          if (!defaultEntity) throw new Error('Expected org A to have a default legal entity');

          const factory = factoryFor(table);
          const project = { ...projectsProjectRow(orgs.A), visibility: 'org' };
          const branchTask = {
            org_id: orgs.A.id,
            id: randomUUID(),
            title: 'RLS matrix branch task',
            source: 'human',
            created_by_type: 'user',
            legal_entity_id: branch,
          };
          const defaultTask = {
            org_id: orgs.A.id,
            id: randomUUID(),
            title: 'RLS matrix default-entity task',
            source: 'human',
            created_by_type: 'user',
            legal_entity_id: defaultEntity,
          };
          const branchProjectTask = { org_id: orgs.A.id, id: randomUUID(), project_id: project.id, task_id: branchTask.id };
          const defaultProjectTask = { org_id: orgs.A.id, id: randomUUID(), project_id: project.id, task_id: defaultTask.id };
          const makeAttachment = (projectTaskId: string, taskId: string, filename: string, uploadedBy: string) => {
            const id = randomUUID();
            return {
              org_id: orgs.A.id,
              id,
              project_id: project.id,
              project_task_id: projectTaskId,
              task_id: taskId,
              uploaded_by: uploadedBy,
              filename,
              content_type: 'application/pdf',
              size_bytes: 128,
              sha256: hex64(),
              storage_key: `projects/${orgs.A.id}/${id}`,
            };
          };
          const branchAtt = makeAttachment(branchProjectTask.id, branchTask.id, 'branch.pdf', orgs.A.owner);
          const defaultAtt = makeAttachment(defaultProjectTask.id, defaultTask.id, 'default.pdf', orgs.A.owner);
          const setupRows: Row[] = [
            { table: 'ludy_projects.project', values: project },
            { table: 'ludy_kernel.task', values: branchTask },
            { table: 'ludy_kernel.task', values: defaultTask },
            { table: 'ludy_projects.project_task', values: branchProjectTask },
            { table: 'ludy_projects.project_task', values: defaultProjectTask },
            { table, values: branchAtt },
            { table, values: defaultAtt },
          ];
          await adminTx(setupRows);
          try {
            for (const op of ['SELECT', 'INSERT', 'DELETE'] as const) {
              expect(can(table, 'ludy_app', op), `ludy_app must hold ${op} on ${table}`).toBe(true);
            }
            const systemActor = actors.find((a) => a.system);
            expect(systemActor, 'system actor in actors').toBeTruthy();
            const targetIds = [branchAtt.id, defaultAtt.id];
            const readIds = async (actor: Actor, label: string) =>
              expectRows(
                await probe(actor, (c) =>
                  c.query(`SELECT id::text AS org FROM ${table} WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgs.A.id, targetIds]),
                ),
                label,
              )
                .rows.map((r) => r.org)
                .sort();

            expect(
              await readIds(scoped, `${scoped.name} reading ${table}`),
              `${scoped.name} reads branch-task attachment only (hiding outside-entity task attachment)`,
            ).toEqual([branchAtt.id]);
            expect(await readIds(member, `owner reading ${table}`), `owner reads both branch and default-entity task attachments`).toEqual([...targetIds].sort());
            expect(await readIds(systemActor!, `system reading ${table}`), `system reads both branch and default-entity task attachments`).toEqual([...targetIds].sort());

            const deniedInsert = insertSql({ table, values: makeAttachment(defaultProjectTask.id, defaultTask.id, 'denied-default.pdf', scopedVyUser) });
            expectDenied(
              await probe(scoped, (c) => c.query(deniedInsert.text, deniedInsert.values)),
              RLS_DENIED,
              `${scoped.name} inserting attachment on outside-entity task`,
            );
            const allowedInsert = insertSql({ table, values: makeAttachment(branchProjectTask.id, branchTask.id, 'allowed-branch.pdf', scopedVyUser) });
            expect(
              await probe(scoped, (c) => c.query(allowedInsert.text, allowedInsert.values)),
              `${scoped.name} inserting attachment on in-scope branch task`,
            ).toMatchObject({ ok: true, rowCount: 1 });

            // Composite FK (org_id, project_id, project_task_id, task_id) must reject mismatched (project_task_id, task_id) pairs.
            const mismatchMember = insertSql({ table, values: makeAttachment(branchProjectTask.id, defaultTask.id, 'mismatch-member.pdf', orgs.A.owner) });
            expect(
              await probe(member, (c) => c.query(mismatchMember.text, mismatchMember.values)),
              `owner inserting mismatched (project_task_id, task_id) on ${table} must fail FK check (23503)`,
            ).toMatchObject({ ok: false, code: '23503' });
            const mismatchScoped = insertSql({ table, values: makeAttachment(defaultProjectTask.id, branchTask.id, 'mismatch-scoped.pdf', scopedVyUser) });
            const mismatchScopedOutcome = await probe(scoped, (c) => c.query(mismatchScoped.text, mismatchScoped.values));
            expect(
              mismatchScopedOutcome.ok,
              `${scoped.name} pairing outside-entity project_task_id with in-scope task_id on ${table} must be refused`,
            ).toBe(false);
            if (!mismatchScopedOutcome.ok) {
              expect(['23503', '42501']).toContain(mismatchScopedOutcome.code);
            }

            const appCols = columnsToUpdate(table, 'ludy_app');
            if (appCols.length > 0) {
              const appBlind = blindUpdateFor(table, appCols, factory.update?.blindSet);
              expect(
                await blindUntouchedIds(scoped, table, appBlind.sql, appBlind.params, targetIds),
                `${scoped.name} blind-updating ${table} without WHERE updates branch attachment and leaves outside-entity attachment untouched`,
              ).toEqual([defaultAtt.id]);
              const appSet = appCols.includes('org_id') ? 'org_id = org_id' : (factory.update?.set ?? `"${appCols[0]}" = "${appCols[0]}"`);
              expect(
                await probe(scoped, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, defaultAtt.id])),
                `${scoped.name} updating outside-entity task attachment`,
              ).toMatchObject({ ok: true, rowCount: 0 });
              expect(
                await probe(scoped, (c) => c.query(`UPDATE ${table} SET ${appSet} WHERE org_id = $1 AND id = $2`, [orgs.A.id, branchAtt.id])),
                `${scoped.name} updating in-scope branch task attachment`,
              ).toMatchObject({ ok: true, rowCount: 1 });
            } else {
              expect(can(table, 'ludy_app', 'UPDATE'), `ludy_app must not hold table UPDATE on ${table} without updatable columns`).toBe(false);
              expectDenied(
                await probe(scoped, (c) => c.query(`UPDATE ${table} SET org_id = $1`, [orgs.A.id])),
                PRIVILEGE_DENIED,
                `${scoped.name} updating ${table} when UPDATE is revoked`,
              );
            }

            expect(
              await blindUntouchedIds(scoped, table, `DELETE FROM ${table}`, [], targetIds),
              `${scoped.name} blind-deleting ${table} without WHERE deletes branch attachment and leaves outside-entity attachment untouched`,
            ).toEqual([defaultAtt.id]);
            expect(
              await probe(scoped, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, defaultAtt.id])),
              `${scoped.name} deleting outside-entity task attachment`,
            ).toMatchObject({ ok: true, rowCount: 0 });
            expect(
              await probe(scoped, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND id = $2`, [orgs.A.id, branchAtt.id])),
              `${scoped.name} deleting in-scope branch task attachment`,
            ).toMatchObject({ ok: true, rowCount: 1 });
          } finally {
            await replicaDeleteRows(setupRows, `${table} le_scope`);
          }
        });
      }

      if (table === 'ludy_projects.task_attachment_blob_cleanup' || table === 'ludy_messenger.message_attachment_blob_cleanup') {
        it('has RLS enabled, unconditional agent_write_guard enabled, and zero table, column, MAINTAIN, or PUBLIC grants', async () => {
          const { rows: metaRows } = await admin.query<{ rls: boolean; has_guard: boolean }>(
            `SELECT c.relrowsecurity AS rls,
                    EXISTS (
                      SELECT 1
                        FROM pg_catalog.pg_trigger tg
                       WHERE tg.tgrelid = c.oid
                         AND tg.tgname = 'agent_write_guard'
                         AND NOT tg.tgisinternal
                         AND tg.tgenabled = 'O'
                         AND tg.tgqual IS NULL
                         AND pg_catalog.cardinality(tg.tgattr::pg_catalog.int2[]) = 0
                         AND tg.tgfoid = 'ludy_kernel.agent_write_guard()'::regprocedure
                         AND (tg.tgtype & 1) = 1
                         AND (tg.tgtype & 2) = 2
                         AND (tg.tgtype & 28) = 28
                    ) AS has_guard
               FROM pg_catalog.pg_class c
              WHERE c.oid = $1::regclass`,
            [table],
          );
          expect(metaRows, `${table} catalog entry`).toEqual([{ rls: true, has_guard: true }]);

          const { rows: ownerRoles } = await admin.query<{ rolname: string }>(
            `SELECT r.rolname
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_roles r ON true
              WHERE c.oid = $1::regclass
                AND NOT r.rolsuper
                AND r.rolname !~ '^pg_'
                AND r.oid <> (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = current_user)
                AND (r.rolcanlogin OR r.rolname ~ '^(ludy|crove)_')
                AND (
                  c.relowner = r.oid
                  OR pg_catalog.pg_has_role(r.oid, c.relowner, 'MEMBER')
                )
              ORDER BY 1`,
            [table],
          );
          expect(ownerRoles, `${table} must not be owned by or inheritable by any runtime or service login role`).toEqual([]);

          const { rows: tableAcl } = await admin.query<{ grantee: string; privilege_type: string }>(
            `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.privilege_type
               FROM pg_catalog.pg_class c
               CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) a
               LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
              WHERE c.oid = $1::regclass
                AND a.grantee <> c.relowner
              ORDER BY 1, 2`,
            [table],
          );
          expect(tableAcl, `${table} must have zero non-owner table ACL entries`).toEqual([]);

          const { rows: tablePrivs } = await admin.query<{ role: string; privilege: string }>(
            `SELECT r.rolname AS role, p AS privilege
               FROM pg_catalog.pg_roles r,
                    pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS p
              WHERE NOT r.rolsuper
                AND r.rolname NOT LIKE 'pg\\_%'
                AND NOT pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass), 'MEMBER')
                AND pg_catalog.has_table_privilege(r.oid, $1::regclass, p)
              ORDER BY 1, 2`,
            [table],
          );
          expect(tablePrivs, `${table} must grant zero table privileges (including MAINTAIN) to any non-owner role`).toEqual([]);

          const { rows: colAcl } = await admin.query<{ attname: string; grantee: string; privilege_type: string }>(
            `SELECT a.attname, COALESCE(r.rolname, 'PUBLIC') AS grantee, acl.privilege_type
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
               CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
               LEFT JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
              WHERE c.oid = $1::regclass
                AND a.attnum > 0
                AND NOT a.attisdropped
                AND a.attacl IS NOT NULL
                AND acl.grantee <> c.relowner
              ORDER BY 1, 2, 3`,
            [table],
          );
          expect(colAcl, `${table} must have zero non-owner column ACL entries`).toEqual([]);

          const { rows: colPrivs } = await admin.query<{ role: string; privilege: string }>(
            `SELECT r.rolname AS role, p AS privilege
               FROM pg_catalog.pg_roles r,
                    pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p
              WHERE NOT r.rolsuper
                AND r.rolname NOT LIKE 'pg\\_%'
                AND NOT pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass), 'MEMBER')
                AND pg_catalog.has_any_column_privilege(r.oid, $1::regclass, p)
              ORDER BY 1, 2`,
            [table],
          );
          expect(colPrivs, `${table} must grant zero column privileges (including UPDATE) to any non-owner role`).toEqual([]);

          const { rows: publicPrivs } = await admin.query<{ privilege: string }>(
            `SELECT p AS privilege
               FROM pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS p
              WHERE pg_catalog.has_table_privilege('public', $1::regclass, p)
                 OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND pg_catalog.has_any_column_privilege('public', $1::regclass, p))
              ORDER BY 1`,
            [table],
          );
          expect(publicPrivs, `${table} must grant zero privileges to PUBLIC`).toEqual([]);

          const systemActor = actors.find((a) => a.system);
          expect(systemActor, 'system actor in actors').toBeTruthy();
          expectDenied(await probe(member, (c) => c.query(`SELECT 1 FROM ${table}`)), PRIVILEGE_DENIED, `ludy_app selecting from ${table}`);
          expectDenied(await probe(systemActor!, (c) => c.query(`SELECT 1 FROM ${table}`)), PRIVILEGE_DENIED, `ludy_worker selecting from ${table}`);
        });
      }

      // A pending table without its column yet gets no le_scope case (NULLABLE_ENTITY_SCOPE_PENDING).
      const entityRow = relation.nullableEntity || !NULLABLE_ENTITY_SCOPE_PENDING.has(table) ? NULLABLE_ENTITY_SCOPED.get(table) : undefined;
      if (entityRow) {
        it('has the RESTRICTIVE le_scope policy that keeps org-level rows, and a member limited to another entity reaches only those', async () => {
          const { rows: policies } = await admin.query<{ cmd: string; roles: string[]; qual: string | null; check: string | null }>(
            `SELECT p.polcmd::text AS cmd,
                    ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
                    pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS check
             FROM pg_catalog.pg_policy p WHERE p.polrelid = $1::regclass AND NOT p.polpermissive`,
            [table],
          );
          const predicate = leScopeOrOrgPredicate('legal_entity_id');
          expect(policies.filter((p) => p.qual === predicate || p.check === predicate), `${table} needs the RESTRICTIVE le_scope policy that lets NULL through`).toEqual([
            { cmd: '*', roles: ['ludy_tenant'], qual: predicate, check: predicate },
          ]);

          // A row of org A's default entity, written as the database owner: the table's trigger names its entity.
          const { rows: defaults } = await admin.query<{ id: string }>('SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgs.A.id]);
          const defaultEntity = defaults[0]?.id;
          const seeded = insertSql({ table, values: entityRow(orgs.A, defaultEntity ?? '') });
          const { rows: written } = await admin.query<{ entity: string | null }>(`${seeded.text} RETURNING legal_entity_id::text AS entity`, seeded.values);
          expect(written, `${table}: the entity row gets its record's entity`).toEqual([{ entity: defaultEntity }]);
          const { rows: orgLevel } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1 AND legal_entity_id IS NULL`, [orgs.A.id]);
          expect(orgLevel[0]?.n, `${table}: the factories seed org-level rows of org A`).toBeGreaterThan(0);

          const where = `${scoped.name} on ${table}`;
          const others = `legal_entity_id IS NOT NULL AND legal_entity_id <> '${branch}'::uuid`;
          // Reads: no row of another entity, and every org-level row of its org.
          const read = expectRows(await probe(scoped, (c) => c.query(`SELECT org_id::text AS org FROM ${table} WHERE ${others}`)), `${where} (read)`);
          expect(read.rows, `${where}: rows of another entity`).toEqual([]);
          const shared = expectRows(
            await probe(scoped, (c) => c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1 AND legal_entity_id IS NULL`, [orgs.A.id])),
            `${where} (org-level read)`,
          );
          expect(shared.rows, `${where}: org-level rows`).toEqual([{ n: orgLevel[0]?.n }]);
          if (can(table, 'ludy_app', 'INSERT')) {
            // Inserts: a row that names another entity is refused by RLS; an org-level row (the table's factory) is not.
            const named = insertSql({ table, values: { ...entityRow(orgs.A, defaultEntity ?? ''), legal_entity_id: defaultEntity ?? '' } });
            expect(await probe(scoped, (c) => c.query(named.text, named.values)), `${where} (insert): a row of another entity must be refused with 42501`).toMatchObject({
              ok: false,
              code: '42501',
            });
            const plain = insertSql({ table, values: factoryFor(table).make(orgs.A).row });
            expectRows(await probe(scoped, (c) => c.query(plain.text, plain.values)), `${where} (insert of an org-level row)`);
          }
          // Updates and deletes: nothing of another entity changes.
          const cols = columnsToUpdate(table, 'ludy_app');
          if (cols.length > 0 && can(table, 'ludy_app', 'SELECT')) {
            const updated = await probe(scoped, (c) => c.query(`UPDATE ${table} SET "${cols[0]}" = "${cols[0]}" WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
            expect(expectRows(updated, `${where} (update)`).rowCount, `${where}: rows of another entity updated`).toBe(0);
          }
          if (can(table, 'ludy_app', 'DELETE') && can(table, 'ludy_app', 'SELECT')) {
            const deleted = await probe(scoped, (c) => c.query(`DELETE FROM ${table} WHERE org_id = $1 AND ${others}`, [orgs.A.id]));
            expect(expectRows(deleted, `${where} (delete)`).rowCount, `${where}: rows of another entity deleted`).toBe(0);
          }
          await expectScopedVyOutside(table, others, { ...entityRow(orgs.A, defaultEntity ?? ''), legal_entity_id: defaultEntity ?? '' });
        });
      }
    });
  }

  it('reads published or own allowed Meetings rows and refuses drafts, hidden rows, and viewer vy.use actors across the five opt-in tables (#5073)', async () => {
    const mkMeeting = (recorder: string, visibility: 'org' | 'attendees') => ({
      ...meetingsMeetingRow({ id: orgs.A.id, owner: recorder }, visibility),
    });
    const mOrg = mkMeeting(orgs.A.owner, 'org');
    const mAtt = mkMeeting(orgs.A.owner, 'attendees');
    const mSharedMine = mkMeeting(orgs.A.owner, 'attendees');
    const mRecMine = mkMeeting(memberVyUser, 'attendees');
    const mRecScoped = mkMeeting(scopedVyUser, 'attendees');

    const sharedReader = {
      org_id: orgs.A.id,
      id: randomUUID(),
      meeting_id: mSharedMine.id,
      user_id: memberVyUser,
    };

    const mkResult = (meetingId: string, stage: 'draft' | 'published') => ({
      org_id: orgs.A.id,
      id: randomUUID(),
      meeting_id: meetingId,
      summary: 'RLS matrix meetings control',
      decisions: '["Quyet dinh 1"]',
      feature: 'meetings.summary',
      stage,
      tainted: stage === 'draft' ? 'true' : 'false',
    });
    const resOrgPub = mkResult(mOrg.id, 'published');
    const resOrgDraft = mkResult(mOrg.id, 'draft');
    const resAttPub = mkResult(mAtt.id, 'published');
    const resSharedPub = mkResult(mSharedMine.id, 'published');
    const resSharedDraft = mkResult(mSharedMine.id, 'draft');
    const resRecPub = mkResult(mRecMine.id, 'published');
    const resRecDraft = mkResult(mRecMine.id, 'draft');
    const resScopedPub = mkResult(mRecScoped.id, 'published');
    const resScopedDraft = mkResult(mRecScoped.id, 'draft');

    const mkItem = (meetingId: string, stage: 'draft' | 'published') => ({
      org_id: orgs.A.id,
      id: randomUUID(),
      meeting_id: meetingId,
      title: 'RLS matrix action control',
      who_drafted: 'Nguyen Van A',
      who_parsed: orgs.A.owner,
      when_drafted: 'Thu sau',
      when_parsed: '2026-11-13',
      transcript_seconds: 120,
      stage,
      status: 'suggested',
      flags: '[]',
      tainted: stage === 'draft' ? 'true' : 'false',
    });
    const itemOrgPub = mkItem(mOrg.id, 'published');
    const itemOrgDraft = mkItem(mOrg.id, 'draft');
    const itemAttPub = mkItem(mAtt.id, 'published');
    const itemSharedPub = mkItem(mSharedMine.id, 'published');
    const itemSharedDraft = mkItem(mSharedMine.id, 'draft');
    const itemRecPub = mkItem(mRecMine.id, 'published');
    const itemRecDraft = mkItem(mRecMine.id, 'draft');
    const itemScopedPub = mkItem(mRecScoped.id, 'published');
    const itemScopedDraft = mkItem(mRecScoped.id, 'draft');

    const mkLink = (meetingId: string, createdBy: string) => ({
      org_id: orgs.A.id,
      id: randomUUID(),
      meeting_id: meetingId,
      deal_id: randomUUID(),
      created_by: createdBy,
    });
    const linkOrg = mkLink(mOrg.id, orgs.A.owner);
    const linkAtt = mkLink(mAtt.id, orgs.A.owner);
    const linkShared = mkLink(mSharedMine.id, orgs.A.owner);
    const linkRec = mkLink(mRecMine.id, memberVyUser);
    const linkScoped = mkLink(mRecScoped.id, scopedVyUser);

    const { rows: insertedViewer } = await admin.query<{ id: string }>(
      `INSERT INTO ludy_kernel.user_account (issuer, subject, email)
       VALUES ('rls-matrix', $1, $2) RETURNING id`,
      [`viewer-vy-${randomUUID()}`, `viewer-vy-${randomUUID()}@rls.test`],
    );
    const viewerVyUser = insertedViewer[0]?.id as string;
    const viewerVyAgent = randomUUID();
    const viewerVyRun = randomUUID();

    const calConnVy = calendarConnectionRow({ id: orgs.A.id, owner: memberVyUser });
    const calConnOwner = calendarConnectionRow({ id: orgs.A.id, owner: orgs.A.owner });
    const calConnViewer = calendarConnectionRow({ id: orgs.A.id, owner: viewerVyUser });
    const calAgendaVy = {
      org_id: orgs.A.id,
      id: randomUUID(),
      connection_id: calConnVy.id,
      user_id: memberVyUser,
      external_id: `rlsmatrix-vy-${randomUUID()}`,
      title: 'Vy agenda',
      starts_at: '2031-01-01T01:00:00Z',
      ends_at: '2031-01-01T01:30:00Z',
      time_zone: 'Asia/Ho_Chi_Minh',
    };
    const calAgendaOwner = {
      org_id: orgs.A.id,
      id: randomUUID(),
      connection_id: calConnOwner.id,
      user_id: orgs.A.owner,
      external_id: `rlsmatrix-owner-${randomUUID()}`,
      title: 'Owner agenda',
      starts_at: '2031-01-01T02:00:00Z',
      ends_at: '2031-01-01T02:30:00Z',
      time_zone: 'Asia/Ho_Chi_Minh',
    };
    const calAgendaViewer = {
      org_id: orgs.A.id,
      id: randomUUID(),
      connection_id: calConnViewer.id,
      user_id: viewerVyUser,
      external_id: `rlsmatrix-viewer-${randomUUID()}`,
      title: 'Viewer agenda',
      starts_at: '2031-01-01T03:00:00Z',
      ends_at: '2031-01-01T03:30:00Z',
      time_zone: 'Asia/Ho_Chi_Minh',
    };

    const meetingsIds = [mOrg.id, mAtt.id, mSharedMine.id, mRecMine.id, mRecScoped.id];
    const resultIds = [
      resOrgPub.id,
      resOrgDraft.id,
      resAttPub.id,
      resSharedPub.id,
      resSharedDraft.id,
      resRecPub.id,
      resRecDraft.id,
      resScopedPub.id,
      resScopedDraft.id,
    ];
    const itemIds = [
      itemOrgPub.id,
      itemOrgDraft.id,
      itemAttPub.id,
      itemSharedPub.id,
      itemSharedDraft.id,
      itemRecPub.id,
      itemRecDraft.id,
      itemScopedPub.id,
      itemScopedDraft.id,
    ];
    const linkIds = [linkOrg.id, linkAtt.id, linkShared.id, linkRec.id, linkScoped.id];
    const agendaIds = [calAgendaVy.id, calAgendaOwner.id, calAgendaViewer.id];
    const connIds = [calConnVy.id, calConnOwner.id, calConnViewer.id];

    await adminTx([
      { table: 'ludy_kernel.tenant_member', values: { org_id: orgs.A.id, user_id: viewerVyUser, role: 'viewer' } },
      {
        table: 'ludy_kernel.member_permission_override',
        values: { org_id: orgs.A.id, user_id: viewerVyUser, permission: 'vy.use', allowed: 'true', set_by: orgs.A.owner },
      },
      {
        table: 'ludy_kernel.agent',
        unguarded: true,
        values: {
          ...agentRow(orgs.A),
          id: viewerVyAgent,
          template_key: 'kernel.member_vy',
          display_name: 'Vy',
          kind: 'member_vy',
          member_user_id: viewerVyUser,
          created_by: viewerVyUser,
        },
      },
      {
        table: 'ludy_kernel.ai_run',
        unguarded: true,
        values: {
          org_id: orgs.A.id,
          id: viewerVyRun,
          agent_id: viewerVyAgent,
          module: 'notes',
          status: 'running',
          started_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
          ...AI_RUN_FEATURE,
        },
      },
      { table: 'ludy_meetings.meeting', values: mOrg },
      { table: 'ludy_meetings.meeting', values: mAtt },
      { table: 'ludy_meetings.meeting', values: mSharedMine },
      { table: 'ludy_meetings.meeting', values: mRecMine },
      { table: 'ludy_meetings.meeting', values: mRecScoped },
      { table: 'ludy_meetings.meeting_reader', values: sharedReader },
      { table: 'ludy_meetings.meeting_result', values: resOrgPub },
      { table: 'ludy_meetings.meeting_result', values: resOrgDraft },
      { table: 'ludy_meetings.meeting_result', values: resAttPub },
      { table: 'ludy_meetings.meeting_result', values: resSharedPub },
      { table: 'ludy_meetings.meeting_result', values: resSharedDraft },
      { table: 'ludy_meetings.meeting_result', values: resRecPub },
      { table: 'ludy_meetings.meeting_result', values: resRecDraft },
      { table: 'ludy_meetings.meeting_result', values: resScopedPub },
      { table: 'ludy_meetings.meeting_result', values: resScopedDraft },
      { table: 'ludy_meetings.action_item', values: itemOrgPub },
      { table: 'ludy_meetings.action_item', values: itemOrgDraft },
      { table: 'ludy_meetings.action_item', values: itemAttPub },
      { table: 'ludy_meetings.action_item', values: itemSharedPub },
      { table: 'ludy_meetings.action_item', values: itemSharedDraft },
      { table: 'ludy_meetings.action_item', values: itemRecPub },
      { table: 'ludy_meetings.action_item', values: itemRecDraft },
      { table: 'ludy_meetings.action_item', values: itemScopedPub },
      { table: 'ludy_meetings.action_item', values: itemScopedDraft },
      { table: 'ludy_meetings.meeting_link', values: linkOrg },
      { table: 'ludy_meetings.meeting_link', values: linkAtt },
      { table: 'ludy_meetings.meeting_link', values: linkShared },
      { table: 'ludy_meetings.meeting_link', values: linkRec },
      { table: 'ludy_meetings.meeting_link', values: linkScoped },
      { table: 'ludy_kernel.calendar_connection', values: calConnVy },
      { table: 'ludy_kernel.calendar_connection', values: calConnOwner },
      { table: 'ludy_kernel.calendar_connection', values: calConnViewer },
      { table: 'ludy_meetings.calendar_agenda', values: calAgendaVy },
      { table: 'ludy_meetings.calendar_agenda', values: calAgendaOwner },
      { table: 'ludy_meetings.calendar_agenda', values: calAgendaViewer },
    ]);

    const viewerVy: Actor = {
      name: 'ludy_worker as a viewer with vy.use of org A in member mode',
      role: 'ludy_worker',
      client: memberVy.client,
      org: 'A',
      memberMode: true,
      enter: async (c) => {
        await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgs.A.id, viewerVyAgent, viewerVyRun]);
      },
    };

    const seenIds = async (actor: Actor, table: string, ids: readonly string[]) =>
      expectRows(
        await probe(actor, (c) => c.query(`SELECT id::text AS org FROM ${table} WHERE id = ANY($1::uuid[])`, [ids])),
        `${actor.name} reading ${table}`,
      )
        .rows.map((r) => r.org)
        .sort();

    try {
      const viewerActing = expectRows(
        await probe(viewerVy, (c) => c.query('SELECT ludy_kernel.ctx_acting_user_id()::text AS org')),
        viewerVy.name,
      );
      expect(viewerActing.rows, 'viewer with vy.use can enter member_vy context').toEqual([{ org: viewerVyUser }]);

      const hasMeeting = memberVyReadCatalog.has('ludy_meetings.meeting');
      expect(await seenIds(memberVy, 'ludy_meetings.meeting', meetingsIds), 'memberVy meeting ids').toEqual(
        hasMeeting ? [mOrg.id, mSharedMine.id, mRecMine.id].sort() : [],
      );
      expect(await seenIds(scopedVy, 'ludy_meetings.meeting', meetingsIds), 'scopedVy meeting ids').toEqual(
        hasMeeting ? [mRecScoped.id] : [],
      );
      expect(await seenIds(viewerVy, 'ludy_meetings.meeting', meetingsIds), 'viewerVy meeting ids').toEqual([]);

      const hasResult = memberVyReadCatalog.has('ludy_meetings.meeting_result');
      expect(await seenIds(memberVy, 'ludy_meetings.meeting_result', resultIds), 'memberVy meeting_result ids').toEqual(
        hasResult ? [resOrgPub.id, resSharedPub.id, resRecPub.id].sort() : [],
      );
      expect(await seenIds(scopedVy, 'ludy_meetings.meeting_result', resultIds), 'scopedVy meeting_result ids').toEqual(
        hasResult ? [resScopedPub.id] : [],
      );
      expect(await seenIds(viewerVy, 'ludy_meetings.meeting_result', resultIds), 'viewerVy meeting_result ids').toEqual([]);

      const hasItem = memberVyReadCatalog.has('ludy_meetings.action_item');
      expect(await seenIds(memberVy, 'ludy_meetings.action_item', itemIds), 'memberVy action_item ids').toEqual(
        hasItem ? [itemOrgPub.id, itemSharedPub.id, itemRecPub.id].sort() : [],
      );
      expect(await seenIds(scopedVy, 'ludy_meetings.action_item', itemIds), 'scopedVy action_item ids').toEqual(
        hasItem ? [itemScopedPub.id] : [],
      );
      expect(await seenIds(viewerVy, 'ludy_meetings.action_item', itemIds), 'viewerVy action_item ids').toEqual([]);

      const hasLink = memberVyReadCatalog.has('ludy_meetings.meeting_link');
      expect(await seenIds(memberVy, 'ludy_meetings.meeting_link', linkIds), 'memberVy meeting_link ids').toEqual(
        hasLink ? [linkOrg.id, linkShared.id, linkRec.id].sort() : [],
      );
      expect(await seenIds(scopedVy, 'ludy_meetings.meeting_link', linkIds), 'scopedVy meeting_link ids').toEqual(
        hasLink ? [linkScoped.id] : [],
      );
      expect(await seenIds(viewerVy, 'ludy_meetings.meeting_link', linkIds), 'viewerVy meeting_link ids').toEqual([]);

      const hasAgenda = memberVyReadCatalog.has('ludy_meetings.calendar_agenda');
      expect(await seenIds(memberVy, 'ludy_meetings.calendar_agenda', agendaIds), 'memberVy calendar_agenda ids').toEqual(
        hasAgenda ? [calAgendaVy.id] : [],
      );
      expect(await seenIds(scopedVy, 'ludy_meetings.calendar_agenda', agendaIds), 'scopedVy calendar_agenda ids').toEqual([]);
      expect(await seenIds(viewerVy, 'ludy_meetings.calendar_agenda', agendaIds), 'viewerVy calendar_agenda ids').toEqual([]);
    } finally {
      await admin.query('DELETE FROM ludy_meetings.action_item WHERE id = ANY($1::uuid[])', [itemIds]);
      await admin.query('DELETE FROM ludy_meetings.meeting_link WHERE id = ANY($1::uuid[])', [linkIds]);
      await admin.query('DELETE FROM ludy_meetings.meeting_result WHERE id = ANY($1::uuid[])', [resultIds]);
      await admin.query('DELETE FROM ludy_meetings.meeting_reader WHERE id = $1::uuid', [sharedReader.id]);
      await admin.query('DELETE FROM ludy_meetings.meeting WHERE id = ANY($1::uuid[])', [meetingsIds]);
      await admin.query('DELETE FROM ludy_meetings.calendar_agenda WHERE id = ANY($1::uuid[])', [agendaIds]);
      await admin.query('DELETE FROM ludy_kernel.calendar_connection WHERE id = ANY($1::uuid[])', [connIds]);
      await admin.query('DELETE FROM ludy_kernel.ai_run WHERE org_id = $1::uuid AND id = $2::uuid', [orgs.A.id, viewerVyRun]);
      await admin.query('DELETE FROM ludy_kernel.agent WHERE org_id = $1::uuid AND id = $2::uuid', [orgs.A.id, viewerVyAgent]);
      await admin.query('DELETE FROM ludy_kernel.member_permission_override WHERE org_id = $1::uuid AND user_id = $2::uuid', [orgs.A.id, viewerVyUser]);
      await admin.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1::uuid AND user_id = $2::uuid', [orgs.A.id, viewerVyUser]);
      await admin.query('DELETE FROM ludy_kernel.user_account WHERE id = $1::uuid', [viewerVyUser]);
    }
  });
});
