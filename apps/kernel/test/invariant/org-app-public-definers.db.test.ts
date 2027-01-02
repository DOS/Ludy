// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #5852, ADR-0053): catalog coverage and gate enforcement for SECURITY DEFINER functions executable by ludy_app.
// Every SECURITY DEFINER function in ludy_* schemas executable by ludy_app must appear either in CHECKED (enforcing real ludy_kernel.org_app_on
// outside comments/dead branches plus ADR-0053 billing entitlement checks in TypeScript) or in EXEMPT with a concrete justification.
// Any new unregistered SECURITY DEFINER executable by ludy_app fails CI. Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { bioGo, bioView } from '../../src/bio-page.ts';
import { publicPageAllowed } from '../../src/public-page-gate.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SRC_DIR = new URL('../../src/', import.meta.url);
const SHIPPED = ['kernel', 'social'] as const;
const suite = ADMIN ? describe : describe.skip;

type EntitlementMode = 'public_page_gate' | 'edge_entitlement' | 'worker_gate' | 'sql_helper' | 'legacy_overload';

interface CheckedDefiner {
  readonly fn: string;
  readonly app: string;
  readonly mode: 'direct' | 'delegate';
  readonly delegate?: string;
  readonly entitlement: EntitlementMode;
  readonly callerFile?: string;
  readonly supersededBy?: string;
  readonly secdef: boolean;
  readonly appExecutable: boolean;
}

interface PendingEntry {
  readonly reason: string;
  readonly expires: string;
}

// Two-step escape hatches (docs/security/invariant-suite.md): pre-register an upcoming definer here in step 1
// so `Invariant suite (from base)` stays green while step 2 lands its migration/caller, then promote in step 3.
// Every entry must cite an issue (#NNN) in `reason` and carry a YYYY-MM-DD `expires` date (expired entries fail CI).
// #9888 (Wave 5B-1): ludy_finance.balance_confirmation_public_view and balance_confirmation_public_respond graduated to CHECKED.
// #9930 (Wave 34B Slice 100): ludy_sign.api_key_send_envelope and public_embed_frame_ancestors graduated to CHECKED.
// #9894 (Slice 1): ludy_social.listening_webhook_lookup and listening_webhook_ingest graduated to CHECKED.
// #10095 (Stage 38B S38B-2): all 7 ludy_hr.public_kiosk_* definers graduated to CHECKED below.
// #10250 (Projects Wave 32B Slice 1, graduated from Step 0 #10264): ludy_projects.portal_document_request_preflight and portal_document_request_record_upload graduated to CHECKED below.
// #10247 (Wave 35B Slice 102): ludy_sign.public_request_otp(text,text,text) graduated to CHECKED below.
// #10368 (External Email API v1 Slice 1, graduated from Step 0 #10378): ludy_email.api_v1_{resolve_send_context,send,message_get} graduated to CHECKED below.
// #10401 (Projects Wave 33B Slice 1, graduated from Step 0 #10407): ludy_projects.portal_change_order_decide graduated to CHECKED below.
// #10369 (External Email API v1 Slice 2, graduated from Step 0 #10459): ludy_email.api_v1_{contact_upsert,subscription_record,audience_members_mutate,sequence_enroll} graduated to CHECKED and ludy_email.mcp_api_v1_messages graduated to EXEMPT below.
// #10619 (Wave 34D Slice 1, graduated from Step 0 #10622): ludy_notes.notebook_share_{link_view,link_open,otp_request,otp_verify} graduated to CHECKED and ludy_notes.personal_erase_notebook_share_machinery graduated to EXEMPT below.
// #10764 (External Email API v1.2, graduated from Step 0 #10766): ludy_email.api_v1_{templates_list,template_get,domains_list} graduated to CHECKED below.
// #10803 (Projects Wave 35A Slice 1, graduated from Step 0 #10807): ludy_projects.portal_csat_submit graduated to CHECKED below.
// #10875 (Email Huong 2 Slice 2, graduated from Step 0 #10885): ludy_email.api_v1_resolve_send_context(text,text,uuid,text) graduated to CHECKED and ludy_email.api_guard_resume(timestamp with time zone) graduated to EXEMPT below.
// #11031 (Projects Wave 36A Slice 1, graduated from Step 0 #10977): ludy_projects.work_order_public_{view,preflight_attachment,record_attachment,submit} graduated to CHECKED below.
// #11080 (Projects Wave 36A follow-up, graduated from Step 0 #11199): ludy_projects.work_order_public_delete_attachment graduated to CHECKED below.
const PENDING_CHECKED: ReadonlyArray<CheckedDefiner & PendingEntry> = [
  // #11285 (eSign Wave 37C Slice 105): ludy_sign.public_record_page_engagement(text,integer,integer) graduated to CHECKED below.
  // #11757 (Messenger Pillar 2, graduated from Step 0 #11777): ludy_messenger.incoming_webhook_{resolve,post} graduated to CHECKED below.
  // #11819 (External Email API v1.3, graduated from Step 0 #11821): 5 ludy_email.api_v1_* definers graduated to CHECKED below.
  // #11829 (Projects Wave 37C Slice 1, graduated from Step 0b #11836): ludy_projects.portal_defect_{submit,photo_preflight,photo_commit} graduated to CHECKED below.
  // #11871 Step 0 -> Step 1 (eSign Wave 38B Slice 108): ludy_sign.public_submit_change_request(text,integer,text,text) graduated to CHECKED below.
  // #11935 (CRM public quote decline and revision request, graduated from Step 0 #11943): ludy_crm.quote_link_decline graduated to CHECKED below.
  // #11940 (Wave C5b per-org BYO email provider accounts, graduated from Step 0 #11996): ludy_email.provider_account_webhook_lookup and provider_event_enqueue graduated to CHECKED below.
  // #12078 (Projects Wave 38A Slice 1, graduated from Step 0 #12051): ludy_projects.portal_proof_{file,pin_create,decide} graduated to CHECKED below.
  // #12123 (Wave D3 campaign landing pages, graduated from Step 0 #12131): ludy_social.landing_page_{view,file,submit} graduated to CHECKED below.
  // #12328 (Projects Wave 39B Slice 1, graduated from Step 0 #12301): ludy_projects.portal_site_log_photo_meta graduated to CHECKED below.
  // #12307 (Wave E5, graduated from Step 0 #12324): all 5 ludy_kernel.web_chat_* public definers graduated to CHECKED below.
  // #12303 (Wave E1, graduated from Step 0 #12323): ludy_crm.sales_order_link_view(text) and sales_order_link_logo(text) graduated to CHECKED below.
  // #12389 (Wave F3, graduated from Step 0 #12399): ludy_crm.customer_portal_link_view(text) and customer_portal_link_logo(text) graduated to CHECKED below.
  // #12504 (Wave G1, graduated from Step 0 #12533): ludy_social.landing_page_checkout(text,jsonb,text) and landing_page_promo_preview(text,jsonb) graduated to CHECKED below.
  // #12508 (Wave G4, graduated from Step 0 #12532): ludy_crm.feedback_link_view, feedback_link_submit, and customer_portal_feedback_submit graduated to CHECKED below.
  // #12628 (Wave H2, graduated from Step 0 #12646): ludy_crm.group_session_public_{register,status,cancel} graduated to CHECKED below.
  // #12630 (Wave H4, graduated from Step 0 #12636): ludy_social.campaign_qr_resolve(text,boolean,boolean) graduated to CHECKED below.
  // #12631 (Wave H5, graduated from Step 0 #12635): ludy_crm.order_return_claim_submit and customer_portal_return_claim_submit graduated to CHECKED below.
  // #12849 (Wave I5, graduated from Step 0 #12884): ludy_social.landing_page_restock_waitlist_join(text,jsonb) graduated to CHECKED below.
  // #12629 (Wave H3, graduated from Step 0 #12638): ludy_crm.gift_card_link_view graduated to CHECKED below.
  // #12908 (Wave 25-1, graduated from Step 0b #12942): ludy_finance.payment_collection_hook_lookup and payment_collection_hook_put_notice graduated to CHECKED below.
  // #12946 (Wave 26-1, graduated from Step 0 #12945): ludy_finance.disbursement_hook_lookup and disbursement_hook_put_notice graduated to CHECKED below.
  // #13145 (Projects Wave 45B Slice 1, graduated from Step 0 #13133): ludy_projects.portal_rfi_submittal_decide graduated to CHECKED below.
  // #13136 (eSign Wave 55C Step 0): read-only quote-to-sign bridge definer and its internal helper; Step 1 graduates into CHECKED below.
  {
    fn: 'ludy_sign.public_quote_sign_bridge(uuid,uuid)',
    app: 'sign',
    mode: 'direct',
    entitlement: 'sql_helper',
    secdef: true,
    appExecutable: false,
    reason: '#13136 (eSign Wave 55C Step 0: internal quote-to-sign bridge helper, revoked from ludy_app; Step 1 graduates to CHECKED)',
    expires: '2027-07-31',
  },
  {
    fn: 'ludy_sign.public_quote_sign_bridge_for_token(uuid,text)',
    app: 'sign',
    mode: 'delegate',
    delegate: 'ludy_sign.public_quote_sign_bridge(uuid,uuid)',
    entitlement: 'public_page_gate',
    callerFile: 'quote-link.ts',
    secdef: true,
    appExecutable: true,
    reason: '#13136 (eSign Wave 55C Step 0: read-only quote-to-sign bridge token wrapper for accepted quotes, ZERO bearer tokens; Step 1 graduates to CHECKED)',
    expires: '2027-07-31',
  },
  // #13306 (Help Center Slice 1, graduated from Step 0 #13309): ludy_crm.help_center_public_list, help_center_public_article, and help_article_public_vote graduated to CHECKED below.
  // #13308 (Help Center Slice 3, graduated from Step 0 #13342): ludy_crm.help_center_public_embed_origins and help_center_public_inquiry_submit graduated to CHECKED below.
  // #13453 (Social external REST API v1, graduated from Step 0 #13462): all 8 ludy_social.api_key_* edge definers graduated to CHECKED below.
  // #13812 (graduated from Step 0 #13839): ludy_kernel.web_chat_attachment_get(text,text,uuid) graduated to CHECKED above.
  // #13954 (graduated from Step 0 #13985): ludy_sign.public_countersigner_meta(text) graduated to CHECKED below.
];
// Meeting bot RTMS wiring (#7112, design note docs/plan/meetings-bot-rtms-wiring.md): the three definers of the doorbell-to-bot-session path were registered here before the migration that creates them. Slice 3 promotes the ring (CHECKED, worker_gate) and the end (EXEMPT); the launch claim stays pending until the launch route has a caller. All are orgless
// intake or claim definers for the API login: the org, meeting and recorder come only from the matched bot_session row (never from the webhook body), they store no meeting content, and the billing entitlement is
// enforced where the grant is redeemed (exchangeBotGrant calls entitledTo before a session token is issued). Ring and launch claim check org_app_on, an active tenant and an active recorder in SQL; the end does
// not gate on org_app_on on purpose (a stream that ended must end its capture even when the app was switched off meanwhile, a keeping duty). They write org rows, so the promotion target is CHECKED (which
// verifies the org_app_on claim in the SQL body) for ring and launch claim; the date is the longest this may stay pending.
const BOT_RTMS_PENDING: PendingEntry = { reason: '#7112 (meeting bot RTMS wiring, launch route not built yet)', expires: '2027-01-31' };
const PENDING_EXEMPT: ReadonlyArray<readonly [fn: string, exemption: string, pending: PendingEntry]> = [
  // #10094 (Stage 38B S38B-1): all 8 ludy_hr sealed rotating QR & kiosk PIN definers graduated to EXEMPT below.
  // #10370 (External Email API v1.1 Slice 3): all 8 ludy_email.webhook_* sealed definers graduated to EXEMPT below.
  // #11135 (Stage 39D S39D-1, Step 0 #11143 -> S39D-1): ludy_hr.manager_headcount_budget_slots(uuid,integer) graduated to EXEMPT below.
  // #11552 (Step 0 #11563 -> Step 1): ludy_sign.ca_connection_update_session_cas(uuid,text,text,text,text,text) graduated to EXEMPT below.
  // #11757 (Messenger Pillar 2, graduated from Step 0 #11777): all 12 ludy_messenger.*_webhook_* sealed definers graduated to EXEMPT below.
  [
    'ludy_hr.is_file_attached_to_other_employee(uuid)',
    'sealed-context read-only boolean helper checking whether the caller\'s own un-erased hr_evidence file is attached (currently or via previous_file_ids) to another or erased employee certificate/document row; derives org/user/actor/kind from sealed context, blocks mcp_*/member_vy, fails closed (TRUE) on NULL, and grants direct EXECUTE solely to ludy_tenant (#14515 Option B)',
    { reason: '#14515 (Option B PR 2 HR vault self-upload isolation helper)', expires: '2027-02-28' },
  ],
  [
    'ludy_meetings.bot_rtms_launch_claim(text)',
    'orgless launch claim for the bot agent (claims one bound, unlaunched session and replaces its grant hash in one statement; only a waiting, unexpired session; org_app_on, active tenant and recorder checked in SQL; reached only through the launch route behind the deployment secret, which waits for the owner decision on ADR-0052)',
    BOT_RTMS_PENDING,
  ],
  [
    'ludy_meetings.action_item_dismiss(uuid,uuid)',
    'sealed-context definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting checked under the row lock); only reachable after Runtime enforces MODULE_OFF and entitlement via meetings.action_item.dismiss; marks a published suggested action item dismissed without deleting rows and returns boolean, never text (#9022)',
    { reason: '#9022 (non-destructive action item dismiss definer, Step 1 PR pending)', expires: '2027-01-31' },
  ],
  // #13453 (Social external REST API v1, graduated from Step 0 #13462): ludy_social.api_key_{list,insert,revoke} graduated to EXEMPT below.
  [
    'ludy_messenger.caller_org_role()',
    'sealed-context RLS helper reading the authenticated caller role from tenant_member using ctx_org_id and ctx_user_id only; never bypasses MODULE_OFF (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.can_access_channel(uuid,uuid)',
    'non-recursive sealed-context RLS helper checking ctx_org_id, ctx_actor_type, and caller channel membership via ctx_user_id; returns boolean only (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.can_bootstrap_channel_creator(uuid,uuid)',
    'transaction-scoped sealed-context RLS helper allowing a brand-new private/DM channel creator to insert their initial owner membership in the creating transaction only (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.can_manage_channel_members(uuid,uuid)',
    'non-recursive sealed-context RLS helper checking ctx_org_id, ctx_user_id, and channel ownership/public-channel role for membership writes; returns boolean only (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.is_channel_member(uuid,uuid)',
    'non-recursive sealed-context RLS helper checking whether ctx_user_id belongs to a channel in ctx_org_id; never accepts an arbitrary user id (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.is_channel_owner(uuid,uuid)',
    'non-recursive sealed-context RLS helper checking whether ctx_user_id owns a channel in ctx_org_id; never accepts an arbitrary user id (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core RLS helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_messenger.reopen_dm_channel(uuid)',
    'sealed-context definer re-attaching missing channel_member rows for an existing 1:1 DM between ctx_user_id and a verified tenant_member peer in ctx_org_id; reachable only after Runtime MODULE_OFF check in messenger.dm.open (#9580)',
    { reason: '#9580 (Phase 2A Ludy Messenger core DM reopen helper, Step 1 PR #9585 pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_kernel.welcome_mail_pending(uuid)',
    'kernel core platform definer checking whether an active user account still has welcome_mail_sent_at IS NULL; refuses member_briefing/agent with AGENT_FORBIDDEN and enforces self-only in sealed contexts or ludy_app org-less me.get (#10383)',
    { reason: '#10383 (one-time Ludy welcome email pending check, Step 1 PR pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_kernel.claim_welcome_mail(uuid)',
    'kernel core platform definer atomically stamping welcome_mail_sent_at once per user inside sealed user context (kernel.onboarding.welcome.enqueue); refuses member_briefing/agent with AGENT_FORBIDDEN and cross-user/unsealed calls with WELCOME_MAIL_SELF_ONLY (#10383)',
    { reason: '#10383 (one-time Ludy welcome email atomic claim, Step 1 PR pending)', expires: '2027-06-30' },
  ],
  [
    'ludy_finance.configure_global_books(uuid,text,integer)',
    "sealed-context definer (requires ctx_org_id, ctx_user_id owner/admin role, ludy_kernel.org_app_on(ctx_org_id, 'finance'), active global tenant, period_lock FOR UPDATE, and zero posted journal entries or pending posting proposals); configures international books regime and optional fiscal year-end before first posting (#11393)",
    { reason: '#11393 (International Accounting Standards Slice 1 configure_global_books definer, Step 1 PR pending)', expires: '2027-06-30' },
  ],
  // #12482 Step 0 -> #12483 (Wave 43-CA Step 1): all 6 ludy_sign.member_ca_connection_* author-only definers graduated to EXEMPT below.
  // #11699 (Accounting Partner Connect Slice 1, graduated from Step 0 #11706, ADR-0070): all 9 partner_grant_* and partner_access_audit_record definers graduated to EXEMPT below.
  // #11758 (Pillar 3 External MCP Connectors, graduated from Step 0 #11796): all 3 external_mcp_secret_{put,get,drop} definers graduated to EXEMPT below.
  // #11940 (Wave C5b per-org BYO email provider accounts, graduated from Step 0 #11996): all 3 ludy_email.provider_account_secret_{put,get,drop} definers graduated to EXEMPT below.
  // #12307 (Wave E5, graduated from Step 0 #12324): ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[]) graduated to EXEMPT below.
  // #12946 (Wave 26-1, graduated from Step 0 #12945): ludy_finance.disbursement_hook_{set,status} graduated to EXEMPT below.
  // #12738 (Slice 1C, graduated from Step 0 #12989): ludy_kernel.invite_org_id(uuid,text,boolean) graduated to EXEMPT below.
  // #13111 (Wave J4, graduated from Step 0 #13118 and Step 0b #13158): all 5 ludy_crm.rep_mailbox_* sealed-context definers graduated to EXEMPT below.
  // #12738 (Slice 1E, graduated from Step 0 #13157): ludy_kernel.org_active_storage_bytes() and ludy_sign.org_monthly_sent_envelopes(timestamp with time zone,timestamp with time zone) graduated to EXEMPT below.
  // #13108 (Wave J1, graduated from Step 0 #13117): ludy_ads.conversion_destination_secret_{put,drop} graduated to EXEMPT below.
  // #13257 (Unified Calendar Slice 2, graduated from Step 0b #13288): ludy_hr.managed_interview_event_ids(uuid[]) graduated to EXEMPT below.
  // #13333 (Unified Calendar Slice 3, graduated from Step 0 #13337): ludy_kernel.calendar_teammate_busy(uuid[],timestamp with time zone,timestamp with time zone) graduated to EXEMPT below.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404, ADR-0071): all 4 ludy_mail.* sealed-context definers graduated to EXEMPT below.
  // #13531 (Vy Routines Slice 2, graduated from Step 0 #13535, Refs #13366): all 4 ludy_kernel.{coworker_company_grant_readiness,vy_routine_has_ledger_proposal,vy_routine_run_has_ledger_proposal,vy_routine_run_settle_proposal} sealed-context definers graduated to EXEMPT below.
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495): hosted_dkim_key_put, hosted_dkim_key_drop, and hosted_domain_held_elsewhere graduated to EXEMPT below.
  // #13588 (Vy Workspace v2 Slice 4 Step 1, graduated from Step 0b #13608): personal_data_redact_vy_channels and personal_data_count_vy_channels graduated to EXEMPT below.
  // #13619 (Epic #13392 Slice 3, graduated from Step 0 #13629, ADR-0049): all 7 ludy_meetings sealed-context summary email preview definers graduated to EXEMPT below.
  // #13678 (graduated from Step 0 #13688): ludy_kernel.channel_hub_grant_active_user_ids(uuid[]) graduated to EXEMPT below.
  // #13780 (graduated from #13747 / PR #13760 / Step 0 #13767 / Step 0b #13770): ludy_sign.is_confidential_flow_file(uuid,uuid,text) graduated to EXEMPT below.
  // #13753 (Wave 37-3, graduated from Step 0b #13771): all 4 PDPL-safe read-only HR definers graduated to EXEMPT below.
  // #13812 (graduated from Step 0b #13859): all 3 ludy_kernel.conversation_outbound_* sealed-context definers graduated to EXEMPT below.
  // #14249 (Step 2 follow-up to #13946, graduated from Step 0 #14233 / Step 1 #14239): ludy_mail.mailbox_credential_open_for_reconnect(uuid) graduated to EXEMPT below.
  [
    'ludy_messenger.personal_data_erase(text,text,boolean)',
    'ADR-0053 keeping duty (owner-only sealed-context PDPL erasure definer redacting matching ludy_messenger.message body and clearing matching app_card, and deleting matching message_attachment rows to enqueue durable blob cleanup across the org without weakening normal user RLS policies; requires ctx_org_id, ctx_user_id, human user actor, non-MCP/non-member-Vy/non-briefing context, active non-disabled owner role in active/offboarding tenant, and text_mention_pattern validation; returns aggregate counts only, never private text or IDs; granted solely to ludy_tenant) (#13925)',
    { reason: '#13925 (Step 0 pre-registration for ludy_messenger.personal_data_erase; Step 1 PR adds migration and caller, Step 2 graduates to EXEMPT after promotion to main)', expires: '2027-07-31' },
  ],
  // #14507 (Step 2 follow-up to #14406, graduated from Step 0 #14438 / Step 1 #14444): ludy_notes.file_has_link(uuid) graduated to EXEMPT below.
];

const CHECKED: ReadonlyArray<CheckedDefiner> = [
  { fn: 'ludy_social.review_link_by_token(text,boolean)', app: 'social', mode: 'direct', entitlement: 'sql_helper', secdef: false, appExecutable: false },
  { fn: 'ludy_social.report_link_view(text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'report-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.short_link_hit(text,boolean)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'short-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.bio_page_view(text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'bio-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.bio_page_go(text,text,boolean)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'bio-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.bio_page_file(text,uuid)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'bio-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.bio_page_inquiry_submit(text,text,text,text,text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'bio-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_view(text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_file(text,uuid)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_submit(text,jsonb)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_promo_preview(text,jsonb)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_checkout(text,jsonb,text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.landing_page_restock_waitlist_join(text,jsonb)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'landing-page-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.campaign_qr_resolve(text,boolean,boolean)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'campaign-qr-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.calendar_feed_events(text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'calendar-feed.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.public_page_org(text,text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_link_view(text)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_link_media(text)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_link_file(text,uuid)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_feedback_add(text,text,text,text)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_plan_feedback_add(text,uuid,text,text,text)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_feedback_add_pinned(text,text,text,text,uuid,real,real,integer)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.review_plan_feedback_add_pinned(text,uuid,text,text,text,uuid,real,real,integer)', app: 'social', mode: 'delegate', delegate: 'ludy_social.review_link_by_token(text,boolean)', entitlement: 'public_page_gate', callerFile: 'review-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.listening_webhook_lookup(text)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-listening-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.listening_webhook_ingest(uuid,uuid,text,text,text,text,text,text,text,text,smallint,timestamp with time zone,text,text[])', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-listening-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_feed_events(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'booking-feed.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_event_type(text,text)', app: 'crm', mode: 'direct', entitlement: 'sql_helper', secdef: true, appExecutable: false },
  { fn: 'ludy_crm.booking_manage_find(text,text,text)', app: 'crm', mode: 'direct', entitlement: 'sql_helper', secdef: true, appExecutable: false },
  { fn: 'ludy_crm.quote_link_view(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'quote-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.quote_link_logo(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'quote-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.quote_link_accept(text,smallint[],text,text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'quote-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.quote_link_decline(text,text,text,text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'quote-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.sales_order_link_view(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.sales_order_link_logo(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.customer_portal_link_view(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'customer-portal-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.customer_portal_link_logo(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'customer-portal-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.feedback_link_view(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'feedback-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.feedback_link_submit(text,smallint,text,boolean,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'feedback-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.customer_portal_feedback_submit(text,text,uuid,smallint,text,boolean,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'customer-portal-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.order_return_claim_submit(text,smallint,text,numeric,text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.customer_portal_return_claim_submit(text,uuid,smallint,text,numeric,text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'customer-portal-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.gift_card_link_view(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'gift-card-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.help_center_public_list(text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'help-center-public.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.help_center_public_article(text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'help-center-public.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.help_article_public_vote(text,text,boolean)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'help-center-public.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.help_center_public_embed_origins(text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'help-center-public.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.help_center_public_inquiry_submit(text,text,text,text,text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'help-center-public.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.public_page_org(text,text)', app: 'crm', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_page(text,text,timestamp with time zone,timestamp with time zone)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_request(text,text,timestamp with time zone,text,text,text,text,text,bytea)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_request_deal(text,text,timestamp with time zone,text,text,text,text,text,bytea,uuid)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_request(text,text,timestamp with time zone,text,text,text,text,text,bytea)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_request_zns(text,text,timestamp with time zone,text,text,text,text,text,bytea,uuid,text)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_request_deal(text,text,timestamp with time zone,text,text,text,text,text,bytea,uuid)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_request_signed_deal(text,text,timestamp with time zone,text,text,text,text,text,bytea,uuid,uuid,uuid,uuid,text)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_request_zns(text,text,timestamp with time zone,text,text,text,text,text,bytea,uuid,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_status(text,text,bytea)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_manage_view(text,text,text)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_manage_find(text,text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.booking_manage_request(text,text,text,text,timestamp with time zone)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_manage_find(text,text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.group_session_public_register(text,text,uuid,text,text,text,text,bytea)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.group_session_public_status(text,text,bytea)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_crm.group_session_public_cancel(text,text,bytea)', app: 'crm', mode: 'delegate', delegate: 'ludy_crm.booking_event_type(text,text)', entitlement: 'public_page_gate', callerFile: 'booking-page.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.minutes_link_view(text)', app: 'meetings', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'minutes-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.public_page_org(text,text)', app: 'meetings', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.bot_session_notice_age(text)', app: 'meetings', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'auth-bot.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.bot_grant_peek(text,uuid)', app: 'meetings', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'auth-bot.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.bot_grant_exchange(text,uuid,text)', app: 'meetings', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'auth-bot.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.bot_session_verify(text)', app: 'meetings', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'auth-bot.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_meetings.bot_rtms_ring(text,text,text,text[],text)', app: 'meetings', mode: 'direct', entitlement: 'worker_gate', callerFile: 'zoom-rtms-bot.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_kernel.meeting_platform_ring(text,text)', app: 'meetings', mode: 'direct', entitlement: 'worker_gate', callerFile: 'zoom-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.bank_feed_notice_claim(integer)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'bank-feed-webhook.ts', secdef: true, appExecutable: false },
  { fn: 'ludy_finance.bank_feed_notice_enqueue_capped(text,text[])', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'bank-feed-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.misa_amis_callback_claim(integer)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'misa-amis-callback-relay.ts', secdef: true, appExecutable: false },
  { fn: 'ludy_finance.bank_feed_hook_lookup(text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'bank-feed-hook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.disbursement_hook_lookup(text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'payment-disbursement-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.disbursement_hook_put_notice(uuid,text,text,text,text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'payment-disbursement-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.bank_feed_hook_put_notice(uuid,text,text,text,text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'bank-feed-hook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.payment_collection_hook_lookup(text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'payment-collection-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.payment_collection_hook_put_notice(uuid,text,text,text,text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'payment-collection-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.bank_feed_hook_claim(integer)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'bank-feed-hook.ts', secdef: true, appExecutable: false },
  { fn: 'ludy_finance.marketplace_hook_lookup(text,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'marketplace-push-hook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.marketplace_hook_put_notice(uuid,text,text,text,bytea,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'marketplace-push-hook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.marketplace_app_push_put(text,text,text,text,text,bytea,text)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'marketplace-push-hook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.marketplace_hook_claim(integer)', app: 'finance', mode: 'direct', entitlement: 'worker_gate', callerFile: 'marketplace-push-relay.ts', secdef: true, appExecutable: false },
  { fn: 'ludy_sign.public_token_resolve(text,boolean)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_pdf_source(text)', app: 'sign', mode: 'direct', entitlement: 'legacy_overload', supersededBy: 'ludy_sign.public_pdf_source(text,uuid)', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_pdf_source(text,uuid)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_verify_certificate(text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_record_view(text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_countersigner_meta(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_record_page_engagement(text,integer,integer)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_submit_change_request(text,integer,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_request_otp(text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_request_otp(text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_verify_otp(text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_verify_passcode(text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_submit(text,boolean,text,text,jsonb,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_submit_context(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_submit_evaluated(text,boolean,text,text,jsonb,text,text,text,jsonb)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_decline(text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_delegate(text,text,text,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_resolve(text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_pdf_source(text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_request_otp(text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_verify_otp(text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_start(text,text,text,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_start(text,text,text,text,text,jsonb,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_direct_start(text,text,text,text,text,jsonb,text,text,jsonb)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-direct-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_list(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_resolve(text,uuid,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_pdf_source(text,uuid,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_request_otp(text,uuid,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_verify_otp(text,uuid,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_start(text,uuid,text,text,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_hub_start(text,uuid,text,text,text,text,jsonb,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-public-hub.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_attachment_preflight(text,uuid)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_record_attachment(text,uuid,text,text,integer,text,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_deposit_qr_source(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_deposit_notice_preflight(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_record_deposit_notice(text,text,text,text,integer,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_add_comment(text,integer,integer,text,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_authenticate(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_envelopes_list(text,text,integer)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_envelope_get(text,uuid)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_envelope_file_source(text,uuid,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_templates_list(text,integer)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_create_draft_from_template(text,uuid,text,text,text,timestamp with time zone,boolean,jsonb,jsonb,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.api_key_send_envelope(text,uuid,text,text,text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_authenticate(text)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_channels_list(text)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_channel_sets_list(text)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_media_admit(text,bigint,text,bigint)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_media_record(text,text,text,bigint,text,text,text,integer,integer,integer)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_post_preflight(text,text,text,text,uuid,uuid[],uuid[],uuid)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_post_create(text,text,text,text,text,text,text,text,timestamp with time zone,jsonb,jsonb,uuid)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_social.api_key_post_get(text,uuid)', app: 'social', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'social-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_sign.public_embed_frame_ancestors(text)', app: 'sign', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'sign-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_view(text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_resolve_board(text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_otp_request(text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_otp_verify(text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_claim_resolve(text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_submit_idea(text,text,text,text,text,text,text,text,uuid)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_vote(text,text,uuid,text,text,text,boolean,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_subscribe(text,text,boolean,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_roadmap_unsubscribe(text,text,text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-public-roadmap.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.public_page_org(text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_link_view(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_link_view_v2(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_link_open(text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_link_open_v2(text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_otp_request(text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_otp_verify(text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_feedback_submit(text,uuid,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_deliverable_download(text,uuid,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_document_request_preflight(text,uuid,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_document_request_record_upload(text,uuid,text,text,text,text,bigint,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_change_order_decide(text,uuid,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_rfi_submittal_decide(text,uuid,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_csat_submit(text,text,uuid,smallint,text,text,boolean,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.project_intake_form_view(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-intake-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.project_intake_form_view_v2(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-intake-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.project_intake_form_submit(text,text,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-intake-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.project_intake_form_submit(text,text,text,text,text,text,text,jsonb)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-intake-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.project_calendar_feed_events(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-calendar-feed.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.work_order_public_view(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-work-order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.work_order_public_preflight_attachment(text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-work-order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.work_order_public_record_attachment(text,uuid,text,text,integer,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-work-order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.work_order_public_submit(text,numeric,text,jsonb,jsonb,text,text,uuid[],text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-work-order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.work_order_public_delete_attachment(text,uuid)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-work-order-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.github_webhook_hook_find(text)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-github-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.github_webhook_hook_put(uuid,text,integer,text,text,text,bytea)', app: 'projects', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'projects-github-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_careers_resolve_opening(text,uuid)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-careers-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_careers_list_openings(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-careers-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_careers_submit_application(text,uuid,text,text,text,integer,text[],numeric,text,uuid,timestamp with time zone,text,text,text,integer,text,text,text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-careers-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.public_page_org(text,text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.signup_form_view(text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-signup.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.signup_form_submit(text,text,text,text,text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-signup.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.signup_form_confirm(text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-signup.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.unsubscribe_view(uuid,uuid,uuid,uuid,text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-unsubscribe.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.unsubscribe_apply(uuid,uuid,uuid,uuid,text,text,uuid[],uuid[])', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-unsubscribe.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.campaign_click_resolve(uuid,uuid,uuid,text)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-click.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.campaign_open_record(uuid,uuid,integer)', app: 'email', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'email-open.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_resolve_send_context(text,text,uuid)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_resolve_send_context(text,text,uuid,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_send(text,text,text,text,text,text,jsonb,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_send(text,text,text,text,text,text,jsonb,text,timestamp with time zone,jsonb)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_resolve_batch_context(text,text[],uuid[],text[])', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_send_batch(text,text,text,jsonb)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_message_get(text,uuid)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_message_cancel(text,uuid)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_suppressions_list(text,text,text,integer,integer)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_contact_upsert(text,text,text,text,text,text,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_subscription_record(text,text,text,uuid,text,uuid,text,text,jsonb,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_audience_members_mutate(text,uuid,text,uuid[])', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_sequence_enroll(text,text,text,uuid,uuid,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_templates_list(text,text,text,integer,integer)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_template_get(text,uuid)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.api_v1_domains_list(text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-api-v1.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.provider_account_webhook_lookup(text,text)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-provider-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_email.provider_event_enqueue(uuid,text,jsonb)', app: 'email', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'email-provider-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.public_page_org(text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.todo_feed_events(text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-todo-feed.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.note_share_link_view(text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.note_share_link_open(text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.note_share_otp_request(text,text,text,text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.note_share_otp_verify(text,text,text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.notebook_share_link_view(text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.notebook_share_link_open(text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.notebook_share_otp_request(text,text,text,text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_notes.notebook_share_otp_verify(text,text,text,text)', app: 'notes', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'notes-share-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_interview_booking_resolve(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-interview-booking-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_interview_booking_view(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-interview-booking-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_interview_booking_consume(text,timestamp with time zone,timestamp with time zone)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-interview-booking-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_preboarding_resolve_org(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-preboarding-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_preboarding_view(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-preboarding-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_preboarding_submit(text,jsonb)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-preboarding-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_resolve_device(text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_touch_device(uuid,uuid)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_issue_qr(uuid,uuid)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_pin_lookup(uuid,uuid,text)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_pin_record_failure(uuid,uuid,uuid)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_pin_punch(uuid,uuid,uuid,text,text,timestamp with time zone)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_hr.public_kiosk_offline_enqueue(uuid,uuid,uuid,text,text,timestamp with time zone,boolean)', app: 'hr', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'hr-kiosk-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.public_page_org(text,text)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'public-page-gate.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.document_request_public_view(text)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'document-request-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.document_request_public_preflight(text,uuid)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'document-request-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.document_request_public_record_upload(text,uuid,text,text,integer,text,text,text)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'document-request-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.balance_confirmation_public_view(text)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'balance-confirm-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_finance.balance_confirmation_public_respond(text,text,text,text,numeric)', app: 'finance', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'balance-confirm-link.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_messenger.incoming_webhook_resolve(text)', app: 'messenger', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'messenger-incoming-webhook.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_messenger.incoming_webhook_post(uuid,uuid,uuid,text,text,jsonb,text)', app: 'messenger', mode: 'direct', entitlement: 'edge_entitlement', callerFile: 'messenger-incoming-webhook.ts', secdef: true, appExecutable: true },
  // #11829 (Projects Wave 37C Slice 1, Step 0b #11836): orgless ludy_app definers enforcing ludy_kernel.org_app_on(..., 'projects') + publicPageAllowed in projects-portal.ts.
  { fn: 'ludy_projects.portal_defect_submit(text,text,text,text,text,uuid,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_defect_photo_preflight(text,uuid,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_defect_photo_commit(text,uuid,text,text,text,text,bigint,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  // #12078 (Projects Wave 38A Slice 1, graduated from Step 0 #12051): orgless ludy_app definers enforcing ludy_kernel.org_app_on(..., 'projects') + publicPageAllowed in projects-portal.ts.
  { fn: 'ludy_projects.portal_proof_file(text,uuid,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_proof_pin_create(text,uuid,uuid,integer,numeric,numeric,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_projects.portal_proof_decide(text,uuid,uuid,text,text,text,text,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  // #12328 (Projects Wave 39B Slice 1, graduated from Step 0 #12301): orgless ludy_app definer enforcing ludy_kernel.org_app_on(..., 'projects') + publicPageAllowed in projects-portal.ts.
  { fn: 'ludy_projects.portal_site_log_photo_meta(text,uuid,text)', app: 'projects', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'projects-portal.ts', secdef: true, appExecutable: true },
  // #12307 (Wave E5, graduated from Step 0 #12324): orgless ludy_app definers enforcing ludy_kernel.org_app_on(..., 'social') + publicPageAllowed in web-chat-http.ts.
  { fn: 'ludy_kernel.web_chat_widget_public_config(text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_kernel.web_chat_session_create(text,text,text,text,text,timestamp with time zone)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_kernel.web_chat_message_enqueue(text,text,text,text,text,text,text)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_kernel.web_chat_messages_poll(text,text,bigint)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
  { fn: 'ludy_kernel.web_chat_session_mark_read(text,text,bigint)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
  // #13812 (graduated from Step 0 #13839): capability-gated outbound attachment lookup for web_chat widget.
  { fn: 'ludy_kernel.web_chat_attachment_get(text,text,uuid)', app: 'social', mode: 'direct', entitlement: 'public_page_gate', callerFile: 'web-chat-http.ts', secdef: true, appExecutable: true },
];

// Every SECURITY DEFINER in ludy_* schemas executable by ludy_app that is not a public/webhook org-lookup definer.
// Each entry carries a concrete justification; new functions fail CI until registered in CHECKED or EXEMPT.
const EXEMPT: ReadonlyArray<readonly [string, string]> = [
  ['ludy_ads.account_history_delete(uuid,boolean,date)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.autoboost_committed(uuid,date,date)', 'sealed-context helper summing the ledger commitments of one automated Boost rule (requires ctx_org_id; reached only inside Runtime-gated ads autoboost commands and queries)'],
  ['ludy_ads.autoboost_release_posts(uuid)', 'sealed-context release of one automated Boost rule\'s inert post rows (refused, or launched with a launch a switch-off cancelled): needs ctx_org_id, a user actor who approved the rule in this very transaction (approved_at is not before the transaction start) and the caller\'s legal-entity scope; reached only inside the Runtime-gated ads.autoboost.enable execution'],
  ['ludy_ads.autoboost_release_posts_detail(uuid)', 'sealed-context release of one automated Boost rule\'s inert post rows (refused, or launched with a launch a switch-off cancelled) returning the total count and up to 50 released post ids for audit: needs ctx_org_id, a user actor who approved the rule in this very transaction (approved_at is not before the transaction start) and the caller\'s legal-entity scope; reached only inside the Runtime-gated ads.autoboost.enable execution'],
  ['ludy_ads.autoboost_standing_now(uuid)', 'sealed-context helper answering whether a rule still has its standing approval (requires ctx_org_id; reached only inside Runtime-gated ads autoboost commands and queries)'],
  ['ludy_ads.autoboost_within_cap(uuid,numeric,date,date)', 'sealed-context helper judging one boost against the monthly cap under the org lock (requires ctx_org_id; reached only inside the Runtime-gated ads.autoboost.run_one)'],
  ['ludy_ads.conversion_destination_secret_drop(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_actor_type = user, ctx_agent_id IS NULL, owner/admin role, and active tenant); deletes CredentialBroker-sealed API token envelope for an outbound Ad Conversions API destination (#13108)'],
  ['ludy_ads.conversion_destination_secret_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id, ctx_actor_type = user, ctx_agent_id IS NULL, owner/admin role, active tenant, and destination belonging to ctx_org_id); stores CredentialBroker-sealed API token envelope for outbound Ad Conversions API destinations (#13108)'],
  ['ludy_ads.deletion_request_enqueue(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_enqueue(text,text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_family(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_link(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_link_pair(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_lock(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_replay(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.deletion_request_status(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_ads.launch_commitments(text,date,date)', 'sealed-context helper delegating to ludy_ads.launch_commitments_pick (requires ctx_org_id/ctx_actor_type inside Runtime-gated commands/queries)'],
  ['ludy_ads.launch_commitments_except(text,date,date,uuid)', 'sealed-context helper delegating to ludy_ads.launch_commitments_pick (requires ctx_org_id/ctx_actor_type inside Runtime-gated commands/queries)'],
  ['ludy_ads.launch_commitments_of(text,date,date,uuid)', 'sealed-context helper delegating to ludy_ads.launch_commitments_pick (requires ctx_org_id/ctx_actor_type inside Runtime-gated commands/queries)'],
  ['ludy_ads.launch_request_retry(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_crm.booking_manage_token(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_crm.enrichment_connector_secret_drop(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); only reachable after Runtime enforces MODULE_OFF and CRM entitlement via crm.enrichment.connector.upsert or crm.enrichment.connector.remove to drop sealed BYO connector credentials (#9548)'],
  ['ludy_crm.enrichment_connector_secret_get(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active tenant, and active org member role, limiting non-admin members to enabled connectors); only reachable after Runtime enforces MODULE_OFF and CRM entitlement for BYO lookup/test via crm.enrichment.connector.execution_context (#9548)'],
  ['ludy_crm.enrichment_connector_secret_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); only reachable after Runtime enforces MODULE_OFF and CRM entitlement via crm.enrichment.connector.upsert to seal BYO connector credentials (#9548)'],
  ['ludy_crm.rep_mailbox_credential_drop(uuid)', 'ADR-0053 keeping duty wiping a connection row in definer-only ludy_crm.rep_mailbox_credential; enforces ctx_org_id and either system context or active/offboarding tenant + active non-disabled editor owner in SQL so a rep can always revoke tokens even while CRM is off or offboarding (#13111, graduated from Step 0 #13118)'],
  ['ludy_crm.rep_mailbox_credential_put(uuid,text,bytea)', 'sealed-context definer storing a CredentialBroker-sealed OAuth token envelope in definer-only ludy_crm.rep_mailbox_credential; enforces ctx_org_id and either system context or active tenant + org_app_on(ctx_org_id, crm) + active editor owner in SQL (#13111, graduated from Step 0 #13118)'],
  ['ludy_crm.rep_mailbox_oauth_begin(text,text,text,integer)', 'sealed-context definer storing a single-use short-TTL OAuth CSRF state and PKCE verifier in ludy_kernel.oauth_state; enforces ctx_org_id, ctx_user_id, active tenant, org_app_on(ctx_org_id, crm), and active editor member in SQL (#13111, graduated from Step 0 #13118)'],
  ['ludy_crm.rep_mailbox_oauth_consume(text,text)', 'sealed-context definer atomically consuming a single-use unexpired OAuth CSRF state bound strictly to (ctx_org_id, ctx_user_id, provider); enforces active tenant, org_app_on(ctx_org_id, crm), and active editor member in SQL (#13111, graduated from Step 0 #13118)'],
  ['ludy_crm.rep_mailbox_private_erase(text,text,uuid[],boolean)', 'ADR-0053 keeping duty (owner-only PDPL erasure helper redacting rep_mailbox_message and rep_mailbox_proposal rows across all reps, including private_to_rep rows, returning aggregate redaction counts only; enforces ctx_org_id, active/offboarding tenant, non-MCP/non-member-Vy human user actor, and active non-disabled owner role in SQL) (#13111, graduated from Step 0b #13158)'],
  ['ludy_email.chat_opt_out_suppress(uuid,uuid)', 'sealed-context definer (requires ctx_org_id and either an active user actor or ctx_mcp_engage_write); validates party and inbound chat message in the sealed org and inserts marketing unsubscribe_all rows into ludy_kernel.mail_suppression without reading or returning suppression rows or PII; only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_email.dkim_key_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_email.domain_held_elsewhere(text)', 'sealed-context definer (requires ctx_org_id and system actor); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_email.mcp_api_v1_messages(integer,text)', 'sealed-context definer answering aggregated 30-day status counts and non-PII status rows strictly for source = email.api_v1 messages inside owner/admin company MCP read contexts (#10369, graduated from Step 0 #10459; caller in modules/email/src/mcp.ts behind Runtime MODULE_OFF + entitlement; SQL re-enforces ctx_verified, agent actor, mcp_company kind, org_app_on email, active owner/admin grantor, and ludy.read scope; excludes HR/eSign/Finance/campaign mail and returns zero recipient PII, subject, or payload)'],
  ['ludy_email.opt_in_token_put(uuid,uuid,text,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_email.personal_data_erase_opt_in_tokens(uuid[])', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_email.personal_data_erase_unsubscribe_revocations(uuid[])', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_email.provider_account_secret_drop(uuid)', 'sealed-context owner-only definer (requires ctx_org_id, ctx_user_id, ctx_agent_id() IS NULL, active tenant, and owner role); deletes sealed secret rows in ctx_org_id (#11940)'],
  ['ludy_email.provider_account_secret_get(uuid)', 'sealed-context owner-only definer (requires ctx_org_id, ctx_user_id, ctx_agent_id() IS NULL, active tenant, and owner role); returns sealed (purpose, key_id, envelope) rows only inside ctx_org_id for email.provider.test and secret preservation on metadata update (#11940)'],
  ['ludy_email.provider_account_secret_put(uuid,text,bytea)', 'sealed-context owner-only definer (requires ctx_org_id, ctx_user_id, ctx_agent_id() IS NULL, active tenant, owner role, and matching provider_account in ctx_org_id); stores purpose-separated sealed credential envelopes via Runtime.execute(email.provider.configure) after MODULE_OFF, entitlement, and fresh MFA (#11940)'],
  ['ludy_email.unsubscribe_token_revoke(text,uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id or system actor); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_email.webhook_create(uuid,text,text[],boolean,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_delete(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_deliveries_list(uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_deliveries_list(uuid,integer,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); status-filtered webhook delivery listing returning PII-minimal payload JSON only after Runtime enforces MODULE_OFF and entitlement (#10876)'],
  ['ludy_email.webhook_enqueue_event(text,uuid,text,timestamp with time zone,uuid,uuid)', 'sealed-context definer (requires ctx_org_id and org_app_on email; enforces mail_message.source = email.api_v1 and contact_is_api_managed); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_list()', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_ping(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_replay(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id, owner/admin role, and human user actor); enqueues a fresh queued delivery row for a failed delivery on an enabled endpoint with 10/min and 100/hr per-org caps only after Runtime enforces MODULE_OFF and entitlement (#10876)'],
  ['ludy_email.webhook_rotate_secret(uuid,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_email.webhook_update(uuid,text,text[],boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#10370)'],
  ['ludy_finance.account_number_is_own(text)', 'sealed-context definer (requires ctx_org_id); only reachable inside Runtime-gated finance bank-rule and voucher commands/queries'],
  ['ludy_finance.bank_account_rule_hash(integer,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.bank_feed_hook_set(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.disbursement_hook_set(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id owner role); only reachable after Runtime enforces MODULE_OFF and entitlement via R3 finance.disbursement.hook_set (#12946)'],
  ['ludy_finance.disbursement_hook_status(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (#12946)'],
  ['ludy_finance.bank_feed_hook_status(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.bank_feed_notice_enqueue(text,text[])', 'orgless webhook pending-buffer enqueue (stores no org data; worker claim/sweep gates on org_app_on and runtime.appOn)'],
  ['ludy_finance.bank_party_rule_hash(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.cancel_books_regime(uuid,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.einvoice_submit(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.ledger_effect_recorded(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.lock_period(date)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_finance.lock_period(date,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.marketplace_hook_set(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.marketplace_hook_status(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.misa_amis_callback_enqueue(text,uuid[],integer[],boolean[],text[],text[])', 'orgless webhook pending-buffer enqueue (stores no org data; worker claim/sweep gates on org_app_on and runtime.appOn)'],
  ['ludy_finance.misa_asp_callback_enqueue(text,uuid[],integer[],boolean[],text[],text[])', 'orgless webhook pending-buffer enqueue (stores no org data; worker claim/sweep gates on org_app_on and runtime.appOn)'],
  ['ludy_finance.payment_collection_hook_set(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#12908)'],
  ['ludy_finance.payment_collection_hook_status(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#12908)'],
  ['ludy_finance.period_lock_share(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.personal_data_clear_misa_amis_push_reason(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_finance.personal_data_erase_bank_feed_notice(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_finance.personal_data_erase_marketplace_hook_notice(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_finance.personal_data_erase_payment_collection_notice(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off (#12908)'],
  ['ludy_finance.post_journal_entry(date,text,text,uuid,jsonb)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_finance.post_journal_entry(date,text,text,uuid,jsonb,uuid)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_finance.post_journal_entry(date,text,text,uuid,jsonb,uuid,integer)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_finance.post_journal_entry(date,text,text,uuid,jsonb,uuid,integer,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.revert_books_regime(uuid,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.set_books_regime(uuid,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.supplier_bank_account_erase_tombstone(uuid,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_finance.unlock_period(date)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_finance.unlock_period(date,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.attendance_correction_employee_name(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.can_access_one_on_one_note(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.can_insert_one_on_one_note(uuid,uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.can_manage_okr_objective(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.can_read_okr_objective(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.chat_target_drop(uuid)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_hr.chat_target_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.count_approved_open_slot_claims(uuid,uuid,uuid[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.dept_overlap_leave_count(uuid,uuid,uuid,date,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.employee_scheduled_hours_per_day(uuid,uuid,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.has_linked_employee(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.has_managed_department(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.has_team_visibility(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.hr_stage6b_locked_payroll_months(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.hr_stage6b_payroll_run_locked(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.hr_stage6b_request_employee_name(uuid,text,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_dept_manager(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_dept_manager_of_employee(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_linked_employee(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_location_manager(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_operational_l1_delegate(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_active_self_employee(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_dept_manager(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_okr_objective_erased(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_run_published(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_self_department(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_self_employee(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_self_okr_objective(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.is_sole_owner_org(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.kiosk_pin_anomaly_stats(uuid,uuid,date,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager); only reachable after Runtime enforces MODULE_OFF and HR entitlement; reads aggregate employee_kiosk_pin failure/lockout stats for Ly without exposing pin_salt or pin_hash (#10095)'],
  ['ludy_hr.kiosk_pin_clear(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager, or employee.erase keeping duty); only reachable after Runtime enforces MODULE_OFF and HR entitlement (or runsWhenOff keeping duty); deletes employee_kiosk_pin row (#10094)'],
  ['ludy_hr.kiosk_pin_list_meta(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager); only reachable after Runtime enforces MODULE_OFF and HR entitlement; lists safe employee_kiosk_pin metadata without exposing pin_salt or pin_hash (#10094)'],
  ['ludy_hr.kiosk_pin_unlock(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager); only reachable after Runtime enforces MODULE_OFF and HR entitlement; resets failed_attempts and locked_until on employee_kiosk_pin (#10094)'],
  ['ludy_hr.kiosk_pin_upsert(uuid,uuid,uuid,text,bytea,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin, branch manager, or linked self employee); only reachable after Runtime enforces MODULE_OFF and HR entitlement; upserts salted-scrypt employee_kiosk_pin credentials (#10094)'],
  ['ludy_hr.l1_managed_probation_contract_summary(uuid,uuid,date,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.leave_request_employee_name(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.lock_active_department_l1_actor(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.lock_active_department_manager(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.lock_shift_employee_active(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.manager_headcount_budget_slots(uuid,integer)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, ctx_le_scope, and owner/admin or active L1 department/branch manager scope); only reachable after Runtime enforces MODULE_OFF and entitlement, and returns strictly non-monetary headcount slot columns with zero VND fields (#11135)'],
  ['ludy_hr.mcp_journey_gaps(uuid,uuid,date,text)', 'sealed-context read-only definer returning aggregate integer missing-step counts grouped by milestone and owner role only inside owner/admin company MCP read contexts (enforces ctx_verified org match, actor=agent, max_risk=R0, module=kernel, role owner/admin, live non-revoked unexpired company agent_grant + active non-disabled owner/admin grantor, le_scope, j.is_sensitive = false, exit pre-disclosure gate j.journey_kind <> exit OR e.ended_on IS NOT NULL, and e.erased_at IS NULL); reachable only after Runtime enforces MODULE_OFF and HR entitlement; zero names, UUIDs, aliases, salaries, or exact dates (#13753, graduated from Step 0b #13771)'],
  ['ludy_hr.mcp_lifecycle_alerts(uuid,uuid,date,integer)', 'sealed-context read-only definer returning ephemeral masked aliases (E1..En), alert kinds, and day buckets only inside owner/admin company MCP read contexts (enforces ctx_verified org match, actor=agent, max_risk=R0, module=kernel, role owner/admin, live non-revoked unexpired company agent_grant + active non-disabled owner/admin grantor, le_scope, and e.erased_at IS NULL); reachable only after Runtime enforces MODULE_OFF and HR entitlement; zero names, UUIDs, salaries, or exact dates (#13753, graduated from Step 0b #13771)'],
  ['ludy_hr.mcp_pending_approvals_counts(uuid,uuid)', 'sealed-context read-only definer returning integer pending approval counts only inside owner/admin company MCP read contexts (enforces ctx_verified org match, actor=agent, max_risk=R0, module=kernel, role owner/admin, live non-revoked unexpired company agent_grant + active non-disabled owner/admin grantor, le_scope, and e.erased_at IS NULL on profile-change and employment-letter requests); reachable only after Runtime enforces MODULE_OFF and HR entitlement; zero names, UUIDs, salaries, contact PII, or exact dates (#13753, graduated from Step 0b #13771)'],
  ['ludy_hr.okr_department_owner_allowed(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.okr_employee_in_department(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.okr_employee_is_erased(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.okr_employee_legal_entity_id(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.okr_visible_employees(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.one_on_one_visible_employees(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.overtime_request_employee_name(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.overtime_self_initial_status(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.payroll_run_totals(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.public_careers_cv_referenced(uuid,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_hr.pulse_survey_aggregate(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.resolve_self_shift_swap_target(uuid,uuid,uuid,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.rotating_qr_get_or_create(uuid,uuid,uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager); only reachable after Runtime enforces MODULE_OFF and HR entitlement; reads or creates active branch_qr_secret and returns rotating lqr1.* tokens without exposing hmac_key (#10094)'],
  ['ludy_hr.rotating_qr_rotate(uuid,uuid,uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin or active branch manager); only reachable after Runtime enforces MODULE_OFF and HR entitlement; rotates branch_qr_secret hmac_key without exposing secret bytes (#10094)'],
  ['ludy_hr.self_hire_date(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.self_payroll_dependents(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.self_pulse_surveys(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.self_workplace_geofence_prompts(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.shift_swap_assignment_labels(uuid,uuid,uuid[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.shift_swap_employees_active(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.shift_unavailable_employee_dates(uuid,uuid,date,date)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.shift_visible_employees(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.submit_pulse_response(uuid,uuid,smallint,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.team_approved_absences(uuid,date,date,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.team_celebrations_upcoming(uuid,date,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.team_directory_list(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.team_org_chart_departments(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.two_level_request_initial_status(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.verify_attendance_geofence(uuid,uuid,text,double precision,double precision,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.verify_attendance_qr(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_hr.verify_rotating_attendance_qr(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and HR entitlement; verifies lqr1.* rotating QR token in +/-1 window via pg_catalog-only HMAC without exposing branch_qr_secret (#10094)'],
  ['ludy_hr.vy_routine_hr_pulse_counts(uuid,uuid[],date)', 'sealed-context read-only definer returning aggregate integer HR pulse counts only for Vy Routines hr_operations_pulse (enforces ctx_verified org match, legal_entity_id array scope, and either owner/admin member_vy or system worker context; excludes erased employees on profile-change, employment-letter, lifecycle employment, and journey-item counts, sensitive journey items, and undisclosed exit items); reachable only after TS MODULE_OFF/apps_off check; zero names, UUIDs, salaries, or exact dates (#13753, graduated from Step 0b #13771)'],
  ['ludy_kernel.agent_member_of(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.allocate_number(uuid,text,date,text,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.approval_eligible_now(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.auth_email_release(bigint,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.auth_email_reserve(text,text,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.auth_grants_ready()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_connections_drop_for_member(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_credential_drop(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_credential_put(uuid,text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_google_disconnect_pending(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_oauth_begin(text,text,text,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_oauth_consume(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.calendar_teammate_busy(uuid[],timestamp with time zone,timestamp with time zone)', "sealed-context definer (requires ctx_org_id, ctx_user_id, ctx_actor_type() = 'user', active tenant, active non-disabled caller and requested teammates in tenant_member, <= 5 teammates, <= 42 days, and org_app_on guards on optional HR/Meetings joins); returns only (user_id, starts_at, ends_at, availability) as 'busy' or 'out_of_office' with zero titles, todos, join URLs, attendees, or HR leave details (#13333)"],
  ['ludy_kernel.channel_connector_is_owner(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.channel_hub_grant_active_user_ids(uuid[])', "sealed-context ludy_kernel core tenancy definer (requires ctx_org_id, ctx_actor_type() = 'user', and active non-disabled owner/admin caller) returning the subset of requested user IDs that are still active non-disabled owners or admins in ctx_org_id, matching ludy_kernel.credential_get without exposing user_account to tenant code (kernel is always effective per ADR-0053, #13678, graduated from Step 0 #13688)"],
  ['ludy_kernel.command_input_hash(text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.context_token_valid(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_access_mcp_member(text,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_address_issue()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_address_rotate()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_enqueue(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_enqueue(text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_enqueue(text,text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_family(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_link(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_link_if_open(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_link_pair(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_lock(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_replay(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_deletion_status(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_identity_hash(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_inbound_enqueue(text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_inbound_enqueue_seen(text,bytea,text[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.conversation_outbound_attachment_attach(uuid,uuid,uuid[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; requires ctx_org_id, ctx_actor_type = user, ctx_user_id, and conversation_access(..., true); promotes caller own unexpired unclaimed staging rows, #13812)'],
  ['ludy_kernel.conversation_outbound_staging_delete(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; requires ctx_org_id, ctx_actor_type = user, ctx_user_id, conversation_access(..., true), and uploaded_by = ctx_user_id, #13812)'],
  ['ludy_kernel.conversation_outbound_staging_insert(uuid,uuid,text,text,text,text,text,text,text,integer,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; requires ctx_org_id, ctx_actor_type = user, ctx_user_id, conversation_access(..., true), storage_key prefix match, and advisory-locked pending cap <= 20, #13812)'],
  ['ludy_kernel.create_or_replay_org(uuid,text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.credential_drop(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.credential_put(uuid,text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.ctx_verified()', 'ludy_kernel core platform/auth/context/tenancy definer (verifies sealed context HMAC; kernel is always effective per ADR-0053)'],
  ['ludy_kernel.email_exact_hash(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.emit(text,jsonb,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.engage_proposal_erase(uuid[],uuid[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.engage_proposal_erase_gone()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_mcp_company_context(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_mcp_company_draft_context(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_mcp_company_proposal_context(uuid,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_mcp_member_context(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.enter_user_context(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.external_mcp_secret_drop(uuid)', 'sealed-context ludy_kernel definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); drops CredentialBroker-sealed token envelope for an external Remote MCP server (kernel is always effective per ADR-0053, #11758)'],
  ['ludy_kernel.external_mcp_secret_get(uuid)', 'sealed-context ludy_kernel definer (requires ctx_org_id, active tenant, and active org member role in user context, limiting non-admin members to enabled servers); reads CredentialBroker-sealed token envelope for SSRF-guarded MCP calls (kernel is always effective per ADR-0053, #11758)'],
  ['ludy_kernel.external_mcp_secret_put(uuid,text,bytea)', 'sealed-context ludy_kernel definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); stores CredentialBroker-sealed bearer/OAuth token envelope for an org external Remote MCP server (kernel is always effective per ADR-0053, #11758)'],
  ['ludy_kernel.external_org_list_for_user(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; ADR-0068 list externally synced orgs for user and issuer)'],
  ['ludy_kernel.external_org_lookup(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; ADR-0068 immutable external org lookup)'],
  ['ludy_kernel.external_org_provision_or_link(uuid,text,text,text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; ADR-0068 atomic external org provision-or-link)'],
  ['ludy_kernel.exchange_extension_auth_code(bytea,text,bytea,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.extension_token_account_email(bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.extension_token_check(uuid,uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.file_original_restore(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.global_kill_switch_on(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.idempotency_scrub_deleted_roadmap_signals(text[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.idempotency_scrub_personal_data_comms(text[],text[],text[],text[],text[],text[],text[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(text[],text[],text[],boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.idempotency_scrub_personal_data_triage(text[],text[],text[],text[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.idempotency_scrub_supplier_bank_last4(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.identity_resolve(text,text,text,text,uuid,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.identity_resolve(text,text,text,text,uuid,boolean,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.identity_upsert(text,text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.inbound_drop_count()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.inbound_enqueue(text,text,bigint,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.inbound_rotate()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_accept(uuid,text,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_mail_gate(text,integer,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_mail_lock(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_mail_precheck(text,integer,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_org_id(uuid,text,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053); read-only invite org lookup for pre-lock billing seat ceiling resolution (#12738)'],
  ['ludy_kernel.org_active_storage_bytes()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053); sealed-context STABLE read-only sum of active tenant blob bytes via ctx_org_id() for RLS-independent commercial storage quota checks (#12738)'],
  ['ludy_sign.org_monthly_sent_envelopes(timestamp with time zone,timestamp with time zone)', 'sealed-context STABLE read-only count of monthly sent and preparing direct-link eSign envelopes via ctx_org_id() only; never returns rows or PII and only runs inside Runtime-entitled sign.* commands for RLS-independent commercial eSign quota checks (#12738)'],
  ['ludy_kernel.invite_peek(uuid,text,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.invite_role_key(uuid,text,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.issue_extension_auth_code(bytea,text,text,text[],text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.jobs_schema_version()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.list_extension_tokens()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.list_extension_tokens_for_org()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mail_address_hash(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mail_bounce_token(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mail_event_enqueue(text,jsonb)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_call_audit(uuid,uuid,text,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_drafts_charge(uuid,uuid,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_email_latest_decisions()', 'sealed-context definer answering the latest review decision of the asking MCP grant\'s own AI Email campaign drafts (#6590; no parameter, org, grant and grantor from ctx_verified, an MCP context only, empty otherwise)'],
  ['ludy_kernel.mcp_entry_refusal_audit(uuid,uuid,uuid,text,text,integer,integer,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_account_email(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_approve(text,text,text,text[],text,timestamp with time zone)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_check(uuid,uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_coworkers()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_for_oauth(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_kind(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_kinds()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_list()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_revoke(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_set_coworker(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_standing(uuid,uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_grant_verify(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.partner_grant_account_email(uuid)', 'ludy_kernel core OAuth partner grant definer reading the consenting user email for AUTH_ALLOWED_EMAILS checks without mutating last_used_at (kernel is always effective per ADR-0053, #11699)'],
  ['ludy_kernel.partner_grant_approve(text,text,text,text[],text,timestamp with time zone)', 'sealed-context ludy_kernel OAuth partner grant definer (requires ctx_org_id, ctx_user_id active owner/admin role, valid partner scopes) recording a legal-entity-scoped partner_grant and revoking any prior grant for the same org and client (#11699)'],
  ['ludy_kernel.partner_grant_check(uuid,uuid,uuid)', 'ludy_kernel core OAuth partner grant transaction re-check definer verifying partner_grant_standing(grant_id, org_id, user_id) inside each request transaction and raising PARTNER_GRANT_INVALID on revocation, expiry, or role demotion (#11699)'],
  ['ludy_kernel.partner_grant_for_oauth(text)', 'ludy_kernel core OAuth authorization server definer resolving live partner_grant standing by oauth_grant_id for token minting and refresh refusal on revoke, expiry, or actor demotion (#11699)'],
  ['ludy_kernel.partner_grant_list()', 'sealed-context ludy_kernel OAuth partner grant definer (requires ctx_org_id, ctx_user_id owner/admin role) listing active and recently revoked or expired partner grants of the org in context without exposing tokens (#11699)'],
  ['ludy_kernel.partner_grant_revoke(uuid)', 'sealed-context ludy_kernel OAuth partner grant definer (requires ctx_org_id, ctx_user_id owner/admin or consenting user) marking revoked_at and revoked_by and atomically destroying associated oauth_record refresh tokens and codes (#11699)'],
  ['ludy_kernel.partner_grant_standing(uuid,uuid,uuid)', 'ludy_kernel core OAuth partner grant standing predicate checking active tenant, non-revoked unexpired partner_grant, and live owner/admin membership of consented_by (#11699)'],
  ['ludy_kernel.partner_grant_verify(uuid,text)', 'ludy_kernel core OAuth partner grant edge verification definer checking partner_grant_standing for (grant_id, client_id) and throttling last_used_at updates (#11699)'],
  ['ludy_finance.partner_access_audit_record(uuid,uuid,text,text,text,text,integer,text)', 'sealed partner access audit definer appending one immutable row into ludy_finance.partner_access_audit after verifying (org_id, grant_id) ownership in ludy_kernel.partner_grant; stores structured endpoint, scope, status, and opaque request_ref only (#11699)'],
  ['ludy_kernel.mcp_member_grant_approve(text,text,text,text[],text,timestamp with time zone)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_member_grants_for_user(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_member_grants_get()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_member_grants_set(boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_pairing_issue(bytea,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_pairing_issue_coworker(bytea,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_pairing_redeem(bytea,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_rate_limit_take(text,text,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_rows_charge(uuid,uuid,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_switch_check(uuid,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_clear(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_gate(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_get(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_member_ctx()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_put(uuid,text,jsonb,text,text,smallint,smallint,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_rotate(uuid,jsonb,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.mcp_wake_test(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.meeting_export_rows()', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_link_export_rows()', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_credential_drop(uuid)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_user_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_credential_put(uuid,text,bytea)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_user_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_oauth_begin(text,text,text,integer)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_user_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_oauth_consume(text,text)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_user_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_begin(uuid,uuid,text)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_claim(uuid,uuid)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_claim_failed(uuid,text)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_dismiss(uuid)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_imported(uuid)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_user_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_platform_recording_pick(uuid,text)', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id) inside runtime-gated commands/queries'],
  ['ludy_kernel.meeting_private_counts()', 'kernel-hosted meeting helper guarded by sealed context (ctx_org_id, ctx_actor) inside runtime-gated commands/queries'],
  ['ludy_kernel.member_permission_set(uuid,text,boolean)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.member_profiles(uuid[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.member_vy_private_counts()', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.member_vy_runs_cancel(uuid[],uuid,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.my_orgs(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.native_push_claim_token(uuid,uuid,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.native_push_session_active(uuid,uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.number_series_policy_schedule(uuid,text,text,date)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.number_series_policy_set(uuid,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_consume(text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_destroy(text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_find(text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_find_by_uid(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_revoke_by_grant(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_record_upsert(text,bytea,jsonb,text,text,timestamp with time zone)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_state_consume(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.oauth_state_create(text,text,text,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.org_app_on(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.party_link_for_tax_code(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.personal_data_erase_conversation_attachments(uuid[],text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053; sealed owner-only PDPL erasure for conversation_attachment, #9833)'],
  ['ludy_kernel.personal_data_redact_activity(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.proposal_approve(uuid,integer,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.proposal_execution_recorded(uuid,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.refusal_tally_note(text,text,boolean,integer,integer,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.revoke_extension_token(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.revoke_extension_token_as_admin(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.role_assignment_grant(uuid,text,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.role_assignment_revoke(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.security_event_note(text,text,text,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_check(uuid,uuid,boolean,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_check(uuid,uuid,boolean,uuid,text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_list(uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_revoke(uuid,uuid,text,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_revoke_orgless(uuid,uuid,uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.session_revoked_orgs(uuid,uuid)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.signup_invite_token_valid(text,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.signup_invite_valid(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.stream_ticket_issue(text,uuid,uuid,uuid,text,bigint,timestamp with time zone,integer,integer)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.stream_ticket_redeem(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.subject_key_by_ref(text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.subject_key_ensure(uuid,text,text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.subject_key_shred(text[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.subject_key_wrapped(uuid[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.task_reroute(uuid[])', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.telegram_inbound_enqueue(text,bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.verify_extension_token(bytea,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.void_number(uuid,text)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.void_undelivered_extension_token(bytea)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_kernel.worker_build_lag(timestamp with time zone)', 'ludy_kernel core platform/auth/context/tenancy definer (kernel is always effective per ADR-0053)'],
  ['ludy_meetings.bot_rtms_end(text,text,text)', 'orgless webhook doorbell for the end of a Zoom RTMS stream (ends the bot session and capture bound to that stream key; no org_app_on gate on purpose, so an ended stream always ends its capture even when the app was switched off meanwhile, a keeping duty; writes only the end state; returns a count; reached only from the signed webhook, zoom-rtms-bot.ts)'],
  ['ludy_meetings.action_item_accept(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.action_item_publish_accepted(uuid)', 'sealed-context definer (requires ctx_org_id and a user actor and refuses unless the context is the meeting\'s recorder, checked again under the row lock); only reachable after the Runtime has run the recorder-only meetings.result.publish; moves the accepted draft action items of that meeting to published (the table\'s update policy covers suggested items only, so the tenant role cannot) and returns their ids, never text; a tainted item is refused (#7522)'],
  ['ludy_meetings.action_item_redact_lock(uuid,uuid[])', 'sealed-context definer (requires ctx_org_id and a user actor and refuses unless the context is the meeting\'s recorder, checked again under the row lock); only reachable after the Runtime has run the recorder-only redaction command; locks accepted draft items and returns ids and stamps, no text'],
  ['ludy_meetings.action_item_redact_write(uuid,uuid[],timestamp with time zone[],jsonb)', 'sealed-context definer (requires ctx_org_id and a user actor and refuses unless the context is the meeting\'s recorder, checked again under the row lock); only reachable after the Runtime has run the recorder-only redaction command; takes spans and stamps, never text, and writes only the fixed redaction mark into accepted draft items'],
  ['ludy_meetings.bot_capture_restart(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting); reachable only after the Runtime has run the recorder-only meetings.bot.start; removes a bot capture that went silent before any piece was stored and ends its sessions (#6081)'],
  ['ludy_meetings.bot_session_confirm_notice(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting) setting notice_confirmed_at on bot_session once from meetings.bot.confirm_notice (#6083)'],
  ['ludy_meetings.bot_session_end(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting) ending an open bot_session and clearing its token hash on meetings.bot.stop (#6083)'],
  ['ludy_meetings.bot_session_open(uuid,text,integer)', 'sealed-context definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting); reachable only after the Runtime has run the recorder-only meetings.bot.start, which refuses without the consent record, takes the capture first and keeps the feature behind its env flag'],
  ['ludy_meetings.bot_session_status(uuid)', 'sealed-context read-only definer (requires ctx_org_id, ctx_user_id and the recorder of the meeting) returning non-secret bot_session state and capture/chunk counts for meetings.bot.status (#6083)'],
  ['ludy_meetings.bot_session_use(uuid,uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id and bot_session.token_hash IS NOT NULL); reachable only after the Runtime has run meetings.bot.chunk for an actor with the bot facet; locks the session row, checks org_app_on(s.org_id, meetings), re-reads its standing and renews the capture heartbeat; no row for every refusal alike (#6081)'],
  ['ludy_meetings.capture_beat(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.capture_detach(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.capture_open(uuid,text,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.capture_session_match_keys(text[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.chat_post_enqueue(uuid,jsonb)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.chat_target_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.draft_review(uuid,uuid,uuid[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.erase_drop_private_results(uuid[],uuid[])', 'sealed-context definer (requires ctx_org_id and an owner of the org); reachable only after the Runtime has run the owner-only erasure command (#5950)'],
  ['ludy_meetings.erase_void_minutes_envelopes(uuid[])', 'sealed-context definer (requires ctx_org_id and an owner of the org); reachable only after the Runtime has run the owner-only erasure command, which hands it the meetings it rewrote; it voids the unsigned minutes envelopes of those meetings and keeps the signed ones'],
  ['ludy_meetings.glossary_for_recorder(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hook_clear()', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_meetings.hook_enqueue_publish(uuid,uuid,uuid,jsonb)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hook_for_publish(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hook_get()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hook_put(text,jsonb,text,text[],boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_mail.can_manage_shared_mailbox(uuid,uuid)', 'non-recursive sealed-context RLS helper checking ctx_org_id, ctx_user_id owner/admin role, and shared mailbox scope without triggering reciprocal mailbox_account RLS recursion during mailbox_member writes; returns boolean only (#13414, graduated from Step 0 #13404)'],
  ['ludy_mail.can_read_mailbox(uuid,uuid)', 'non-recursive sealed-context RLS helper checking ctx_org_id, ctx_actor_type, private owner_user_id = ctx_user_id, and shared mailbox_member membership via ctx_user_id; returns boolean only (#13414, graduated from Step 0 #13404)'],
  ['ludy_mail.hosted_dkim_key_drop(uuid)', 'ADR-0053 keeping duty wiping a hosted domain row in definer-only ludy_mail.hosted_dkim_key; enforces ctx_org_id and either system context or active/offboarding tenant + active owner/admin in SQL so sealed DKIM keys can always be dropped (#13551, graduated from Step 0b #13495)'],
  ['ludy_mail.hosted_dkim_key_put(uuid,text,text,bytea)', 'sealed-context definer storing a CredentialBroker-sealed 2048-bit RSA DKIM private key envelope in definer-only ludy_mail.hosted_dkim_key; enforces ctx_org_id, active tenant, org_app_on(ctx_org_id, mail), and owner/admin or system actor in SQL (#13551, graduated from Step 0b #13495)'],
  ['ludy_mail.hosted_domain_held_elsewhere(text)', 'sealed-context boolean definer checking in system context whether another org holds a verified or failing ludy_mail.hosted_domain row for the given domain without revealing the holder; reachable only after Runtime enforces MODULE_OFF and entitlement (#13551, graduated from Step 0b #13495)'],
  ['ludy_mail.mailbox_credential_drop(uuid)', 'ADR-0053 keeping duty wiping a mailbox row in definer-only ludy_mail.mailbox_credential; enforces ctx_org_id and either system context or active/offboarding tenant + active authorized mailbox owner/admin in SQL so credentials can always be revoked while Mail is off or offboarding (#13414, graduated from Step 0 #13404)'],
  ['ludy_mail.mailbox_credential_open_for_reconnect(uuid)', "sealed-context definer returning only (key_id, envelope) for an existing non-disconnected imap_smtp mailbox so mailboxConnectImap can preserve the sealed username when omitted without exposing credentials; EXECUTE granted exclusively to ludy_app and enforces ctx_org_id, human user context (ctx_actor_type() = 'user', ctx_user_id() IS NOT NULL, ctx_agent_id() IS NULL, ctx_verified()->>'kind' IS NULL), active tenant, org_app_on(ctx_org_id, mail), and active private owner or org owner/admin (shared) in SQL (#13946, graduated #14249 from Step 0 #14233 / Step 1 #14239)"],
  ['ludy_mail.mailbox_credential_put(uuid,text,bytea,timestamp with time zone)', 'sealed-context definer storing a CredentialBroker-sealed OAuth or IMAP/SMTP credential envelope in definer-only ludy_mail.mailbox_credential; enforces ctx_org_id, active tenant, org_app_on(ctx_org_id, mail), and active authorized mailbox owner/admin in SQL (#13414, graduated from Step 0 #13404)'],
  ['ludy_meetings.hook_rotate(jsonb,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hook_test()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.hooks_drop_all()', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_meetings.is_agent_meeting_reader(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_briefing_meeting_reader(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_briefing_morning_mail(uuid,uuid)', 'sealed-context boolean RLS helper restricting calendar_agenda member_briefing reads strictly to live meetings.morning mails (so meetings.summary_ready mail renders read zero calendar_agenda rows); returns boolean only (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.is_briefing_summary_preview_reader(uuid,uuid,uuid,uuid,boolean,uuid)', 'sealed-context boolean RLS helper for ludy_meetings.summary_mail_preview inside member_briefing (verifies ludy_worker, active org/member, live meetings.summary_ready mail_message bound to meeting/run/recipient, and recorder or opted-in internal meeting_reader membership); returns boolean only (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.is_briefing_vy_lines_enabled(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_mcp_member_meeting_reader(uuid,uuid)', 'sealed-context boolean definer for the member catalog (asks ctx_org_id and ctx_mcp_member_id, recorder or attendee of the meeting only); only a read policy of the member catalog reaches it, after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_meetings.is_meeting_reader(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_meeting_recorder(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_org_minutes_meeting(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.is_own_meeting_media_file(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.live_chunk_discard(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.media_key_read(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.media_key_seal(uuid,uuid,text,text,bytea)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.media_key_shred(uuid,uuid,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_meetings.meeting_brief_draft_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.meeting_brief_draft_erase(text,text,uuid[],boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.meeting_copies_clear(uuid)', 'sealed-context definer (requires ctx_org_id and a user actor who is the recorder of the meeting or an owner or admin of the org, or the system actor, and refuses any other context; takes a meeting id only and writes only rows of the context org whose source is that meeting: it clears the roadmap signal quote, the triage item title and description, the unedited deal-update task description (#6245), and the client-portal update draft title and body ([đã xóa], #7196) copied from it, and answers a count, never text); reachable only from the meeting delete trigger path, the recorder-only redaction command and the system-only text retention shred and archive replay (#6037); the draft retention shred has its own worker-only definer (#7594), which no app role can execute and so is not listed here'],
  ['ludy_meetings.meeting_owner_delete(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.meeting_owner_list_page(uuid,integer,timestamp with time zone,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.member_private_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.member_vy_media_files()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.morning_brief_lines_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.morning_brief_lines_erase(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.morning_brief_lines_erase_for(text,text,uuid[],boolean,uuid[])', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_meetings.org_busy_reasons(uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.org_minutes_version_sha256(uuid,uuid)', 'sealed-context STABLE read-only zero-text bytea SHA-256 scalar definer (requires ctx_org_id, ctx_actor_type = agent, whole-org scope *, grantor, org_app_on meetings, visibility org, published stage, unexpired text_retention_date); returns only a 32-byte digest of published minutes, never meeting text or PII; reachable only from Runtime-gated meetings.mcp.visible_ids which acquires lockDyBundleMeeting (#9313)'],
  ['ludy_meetings.personal_erase(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_meetings.personal_matches(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.personal_note_counts(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.personal_note_erase(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.personal_notice_items(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.personal_row_ids(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.procedure_notes_erase(uuid)', 'sealed-context definer (requires ctx_org_id and a user actor and refuses unless the context is the meeting\'s recorder); only reachable after Runtime enforces MODULE_OFF and entitlement, called only by the recorder\'s meetings.transcript.redact to erase the notes made from the transcript it redacts'],
  ['ludy_meetings.procedure_notes_own_count(uuid)', 'sealed-context definer (requires ctx_org_id and a user actor and refuses unless the context is the meeting\'s recorder); counts the recorder\'s own notes and to-dos made from the meeting, no text; only reachable after Runtime enforces MODULE_OFF and entitlement, called only by the recorder\'s meetings.transcript.redact before the delete (#7693)'],
  ['ludy_meetings.redact_drop_private_results(uuid)', 'sealed-context definer (requires ctx_org_id and the recorder of the meeting); reachable only after the Runtime has run the recorder-only redaction command (#6038)'],
  ['ludy_meetings.search_segment_ids(text,integer,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_meetings.summary_mail_preview_clear(uuid)', 'ADR-0053 keeping duty clearing ludy_meetings.summary_mail_preview rows for ctx_org_id on redaction, draft purge, or delete (requires ctx_org_id and system actor or meeting recorder); returns integer count only (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.summary_mail_preview_counts()', 'sealed-context PDPL personal-data finder count definer for ludy_meetings.summary_mail_preview (requires ctx_org_id, ctx_user_id, owner/admin); returns per-member counts only, never text (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.summary_mail_preview_erase(text,text)', 'ADR-0053 keeping duty erasing matching ludy_meetings.summary_mail_preview rows on owner PDPL erasure (requires ctx_org_id, ctx_user_id, owner); returns integer count only (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.summary_mail_preview_erase_for(text,text,uuid[],boolean,uuid[])', 'ADR-0053 keeping duty erasing scoped ludy_meetings.summary_mail_preview rows on owner PDPL erasure (requires ctx_org_id, ctx_user_id, owner); returns integer count only (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.summary_mail_preview_upsert(uuid,uuid,uuid,uuid,text,boolean,text,jsonb,jsonb,timestamp with time zone)', 'sealed-context definer writing bounded 36h post-meeting summary preview rows for active org/meetings app and active non-viewer meeting recorder (refuses member_briefing/member_vy/agent; requires worker system actor or recorder user actor); returns boolean (#13619, graduated from Step 0 #13629)'],
  ['ludy_meetings.transcript_publish(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.file_has_link(uuid)', 'ADR-0053 sealed-context keeping-duty boolean definer (requires ctx_org_id, ctx_actor_type = user, ctx_user_id, tenant_member row, and target caller-owned un-erased user_avatar row in ludy_kernel.file; fails closed on NULL); EXECUTE granted to ludy_tenant only, returns only EXISTS on ludy_notes.link (no note/todo IDs, titles, bodies, or authors) so avatar reclaim preserves legacy note/todo links including private ones even when notes app is off (#14406, graduated #14507 from Step 0 #14438 / Step 1 #14444)'],
  ['ludy_notes.personal_erase_note_share_machinery(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_notes.personal_erase_notebook_share_machinery(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_notes.private_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_erase(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_notes.private_failed_attachment_count()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_matches(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_notebook_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_notice_items(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_notice_key(text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_pending_attachment_count()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.private_template_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_notes.todo_counts()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.actor_bypasses_private_projects()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.github_outbound_enqueue_for_task(uuid,text,text,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.github_sync_delivery_list(uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.github_webhook_hook_set(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.github_webhook_hook_status(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.github_webhook_pending_enqueue(text,text,text,bigint,bytea)', 'orgless webhook pending-buffer enqueue (stores no org data; worker claim/sweep gates on org_app_on and runtime.appOn)'],
  ['ludy_projects.has_project_acceptance_envelope(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.personal_data_erase_comms_scheduled(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_projects.personal_data_erase_github_notice(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_projects.personal_erase_portal_machinery(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_projects.personal_erase_roadmap_machinery(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_projects.project_acceptance_org_only(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.project_row_visible(uuid,uuid,text,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.project_visible(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.roadmap_announcement_recipient_count(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.roadmap_subscriber_unsub_sealed(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_projects.task_visible(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.active_member_roles_for_users(uuid,uuid[])', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active non-agent org member); only reachable inside Runtime-gated eSign approval commands and triggers'],
  ['ludy_sign.api_key_insert(uuid,text,text,text,text[],timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.api_key_list()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.api_key_revoke(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_social.api_key_insert(uuid,text,text,text,text[],uuid[],timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (#13453)'],
  ['ludy_social.api_key_list()', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty) (#13453)'],
  ['ludy_social.api_key_revoke(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty) (#13453)'],
  ['ludy_sign.ca_connection_disable(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.ca_connection_list()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.ca_connection_lookup_id(text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.ca_connection_record_test(uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.ca_connection_update_session_cas(uuid,text,text,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id and owner/admin role); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.ca_connection_upsert(uuid,text,text,text,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_access_meeting_minutes_envelope(uuid,uuid,uuid)', 'ludy_tenant RLS/policy or sealed-query helper; executes only within Runtime-gated queries/commands that enforce MODULE_OFF and entitlement'],
  ['ludy_sign.can_access_meeting_minutes_envelope_row(uuid,uuid,uuid,text,boolean,uuid[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_attach_confidential_source_file(uuid,uuid,text,uuid,timestamp with time zone,boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_attach_envelope_document_file(uuid,uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_attach_template_source(uuid,uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_create_meeting_minutes_envelope(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.can_read_sign_file(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.check_meeting_minutes_source(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.check_project_acceptance_source(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.freeze_envelope_deposit_snapshot(uuid,uuid,text,uuid,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.is_confidential_flow_file(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id matching p_org_id, fails closed returning true on NULL or mismatched org context); returns boolean only for whether a file or storage_key belongs to an hr_contract, meeting_minutes, or private retained envelope (no metadata leaked), only reachable from sign.flow.propose_draft and sign.envelope_draft.create_approved after Runtime enforces MODULE_OFF and entitlement (#13747)'],
  ['ludy_sign.is_exportable_envelope(uuid,text,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.is_exportable_envelope_id(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.is_exportable_sign_file(uuid,uuid,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.is_meeting_minutes_reader_for_user(uuid,uuid,uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active non-agent org member and caller reader gate); only reachable inside Runtime-gated eSign approval commands and triggers'],
  ['ludy_sign.meeting_minutes_revision(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.member_ca_connection_disable(uuid)', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.member_ca_connection_list()', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.member_ca_connection_lookup_id(text)', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.member_ca_connection_record_test(uuid,text)', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.member_ca_connection_update_session_cas(uuid,text,text,text,text,text)', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.member_ca_connection_upsert(uuid,text,text,text,text,text,text)', 'sealed-context author-only definer (requires ctx_org_id/ctx_user_id and enforces owner_user_id = ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement'],
  ['ludy_sign.mint_in_person_signing_token(uuid,uuid,text,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.mint_signing_token(uuid,uuid,text,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.personal_data_erase_kyc_check(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_sign.personal_data_erase_kyc_check_summary(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_sign.personal_erase_otp(text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_sign.personal_erase_unsealed_signers(text,text)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_sign.preserve_draft_field_text_defaults(uuid,jsonb)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.public_mail_token_issue(uuid,uuid,uuid,timestamp with time zone,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.public_otp_issue(uuid,timestamp with time zone,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.revoke_envelope_tokens(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.search_vault_page_ids(text,text,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_direct_link_enabled(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_direct_link_revoke_for_template(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_direct_link_rotate(uuid,text,boolean)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_sign.template_direct_link_rotate_v2(uuid,text,boolean,integer,timestamp with time zone,boolean)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_sign.template_direct_link_rotate_v3(uuid,text,boolean,integer,timestamp with time zone,boolean,boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_direct_link_set(uuid,boolean,boolean,text)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_sign.template_direct_link_set_v2(uuid,boolean,boolean,text,integer,timestamp with time zone,boolean)', 'ludy_tenant helper delegating to sealed-context overload; executes only inside Runtime-gated commands/queries'],
  ['ludy_sign.template_direct_link_set_v3(uuid,boolean,boolean,text,integer,timestamp with time zone,boolean,boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_direct_link_state(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_inherit_inspect(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.template_inherit_inspect_document(uuid,uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_create(uuid,text,text[],boolean,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_delete(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_deliveries_list(uuid,integer)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_enqueue_event(uuid,text,text,timestamp with time zone,uuid,text,timestamp with time zone,timestamp with time zone,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_list()', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_ping(uuid)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_rotate_secret(uuid,text,text,text)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_sign.webhook_update(uuid,text,text[],boolean)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_social.chat_alert_target_drop(uuid)', 'ADR-0053 keeping duty (erasure, retention, credential/hook cleanup) that must remain callable when the app is off'],
  ['ludy_social.chat_alert_target_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_social.listening_source_secret_drop(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); only reachable after Runtime enforces MODULE_OFF and Social entitlement via social.listening.source.update or delete to drop sealed BYO listening webhook signing secrets (#9894)'],
  ['ludy_social.listening_source_secret_put(uuid,text,bytea)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, active tenant, and owner/admin role); only reachable after Runtime enforces MODULE_OFF and Social entitlement via social.listening.source.create or rotate_secret to seal BYO listening webhook signing secrets (#9894)'],
  ['ludy_social.review_plan_posts_add(uuid,uuid[])', 'sealed-context definer (requires ctx_org_id/ctx_user_id); only reachable after Runtime enforces MODULE_OFF and entitlement (or runsWhenOff keeping duty)'],
  ['ludy_kernel.api_key_authenticate(text,text)', 'ludy_kernel core unified org API key authenticator (parameterized by p_module, so module-specific enforcement is verified by pgTAP and by each CHECKED module definer plus edge entitledTo checks, #10368)'],
  ['ludy_kernel.api_key_insert(uuid,text,text,text,text[],timestamp with time zone)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, owner/admin role, and user actor); reachable only through authenticated org API key creation command (#10368)'],
  ['ludy_kernel.api_key_list()', 'sealed-context definer (requires ctx_org_id, ctx_user_id, owner/admin role, and user actor); returns metadata without key_sha256 only through authenticated org API key list query (#10368)'],
  ['ludy_kernel.api_key_revoke(uuid)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, owner/admin role, and user actor); revokes key in ctx_org_id only through authenticated org API key revoke command (#10368)'],
  ['ludy_kernel.api_key_rotate(uuid,uuid,text,text,text,timestamp with time zone)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, owner/admin role, and human user actor with ctx_agent_id IS NULL); atomically mints a replacement org API key inheriting scopes and applies immediate or 24h/72h grace expiry to the source key only through authenticated kernel.api_key.rotate command (#10876)'],
  ['ludy_kernel.web_chat_sessions_erase_for_conversations(uuid[])', 'sealed-context PDPL erasure helper deleting MACHINERY ludy_kernel.web_chat_session rows linked to erased conversations of ctx_org_id only; requires system context or active owner/admin user context and refuses agent/member/viewer/unsealed calls (#12307)'],
  ['ludy_email.api_daily_usage_today()', 'sealed-context definer (requires ctx_org_id and ctx_user_id); returns integer count of today API sends only after Runtime enforces MODULE_OFF and entitlement (#10368)'],
  ['ludy_email.api_guard_resume(timestamp with time zone)', 'sealed-context definer (requires ctx_org_id, ctx_user_id, owner/admin role, and human user actor with ctx_agent_id IS NULL); clears api_guard_paused_at and resets api_guard_resumed_at only after Runtime enforces MODULE_OFF and entitlement via email.api_guard.resume (#10875)'],
  ['ludy_messenger.incoming_webhook_list(uuid)', 'sealed-context owner/admin definer listing channel-scoped incoming webhook metadata (never returning token hashes) after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.incoming_webhook_create(uuid,uuid,text,text,text,text,text)', 'sealed-context owner/admin definer creating a channel-scoped incoming webhook storing SHA-256 hook key and token hashes only after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.incoming_webhook_rotate(uuid,text,text)', 'sealed-context owner/admin definer rotating an incoming webhook token hash with 24h dual-token grace after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.incoming_webhook_revoke(uuid)', 'sealed-context owner/admin definer revoking an incoming webhook and clearing grace-window hashes after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_list(uuid)', 'sealed-context owner/admin definer listing outgoing webhook metadata (never returning sealed envelopes) after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_create(uuid,uuid,text,text,text[],boolean,text,text,text)', 'sealed-context owner/admin definer creating an outgoing webhook with CredentialBroker-sealed HMAC secret envelope after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_update(uuid,text,text,text[],boolean)', 'sealed-context owner/admin definer updating an outgoing webhook endpoint URL, event list, or enabled flag after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_rotate(uuid,text,text,text)', 'sealed-context owner/admin definer rotating an outgoing webhook sealed HMAC secret with 24h grace window after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_delete(uuid)', 'sealed-context owner/admin definer deleting an outgoing webhook endpoint after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_ping(uuid)', 'sealed-context owner/admin definer enqueueing a rate-limited ping delivery for an outgoing webhook after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_deliveries_list(uuid,integer,text)', 'sealed-context owner/admin definer listing outgoing webhook delivery metadata after Runtime enforces MODULE_OFF and RBAC (#11757)'],
  ['ludy_messenger.outgoing_webhook_enqueue_event(text,uuid,uuid,text,text,boolean,timestamp with time zone)', 'sealed-context definer enforcing ctx_org_id, ctx_actor_type, and channel access to enqueue safe metadata-only outgoing webhook deliveries after Runtime enforces MODULE_OFF (#11757)'],
  ['ludy_hr.managed_interview_event_ids(uuid[])', "sealed-context definer (requires ctx_org_id, ctx_user_id, ctx_actor_type() = 'user', ludy_kernel.org_app_on(ctx_org_id, 'hr'), and caller-owned calendar_event join e.user_id = ctx_user_id); returns only caller-owned HR-managed interview calendar event IDs for unified-calendar edit gating (#13257)"],
  // Vy Routines Slice 2 (#13531, graduated from Step 0 #13535, Refs #13366): readiness helper, read-only chief_accountant RLS helpers, and unified proposal settlement definer.
  ['ludy_kernel.coworker_company_grant_readiness()', 'sealed-context kernel readiness definer (requires ctx_org_id and ctx_actor_type IN (user, system)); returns only active standing company agent_grant UUIDs and boolean wake_bound status with zero URLs, secrets, or PII; never bypasses MODULE_OFF (#13531)'],
  ['ludy_kernel.vy_routine_has_ledger_proposal(uuid,uuid)', 'non-recursive sealed-context RLS boolean helper checking p_org_id = ctx_org_id() and whether an org-scoped non-private vy_routine has a linked ledger proposal for chief_accountant read-only visibility; returns boolean only (#13531)'],
  ['ludy_kernel.vy_routine_run_has_ledger_proposal(uuid,uuid)', 'non-recursive sealed-context RLS boolean helper checking p_org_id = ctx_org_id() and whether an org-scoped non-private vy_routine_run has a linked ledger proposal for chief_accountant read-only visibility; returns boolean only (#13531)'],
  ['ludy_kernel.vy_routine_run_settle_proposal(uuid,text,text,uuid)', 'sealed-context settlement definer (requires ctx_org_id, ctx_actor_type IN (user, system) bound to p_actor_type/p_actor_id, system-only expiry, and matching terminal proposal status/decided_by); appends human_decision/completed vy_activity_step and settles waiting_approval runs once zero pending proposals remain without widening user write RLS on vy_routine tables (#13531)'],
  // Vy Workspace v2 Slice 4 (#13588, graduated from Step 0b #13608, Refs #13271): owner-only PDPL cross-member channel redaction and count definers.
  ['ludy_kernel.personal_data_redact_vy_channels(text,text)', 'ludy_kernel owner-only sealed-context PDPL erasure definer (requires ctx_org_id, ctx_user_id, ctx_actor_type() = user, ctx_verified role = owner, text_mention_pattern validation, and >=10-digit guard) redacting matching member_vy_channel.name rows across the org in place (clamped to 1..80 chars) and returning only the integer row count without exposing private channel text or IDs (#13588)'],
  ['ludy_kernel.personal_data_count_vy_channels(text,text)', 'ludy_kernel owner-only sealed-context PDPL count definer (requires ctx_org_id, ctx_user_id, ctx_actor_type() = user, ctx_verified role = owner, and text_mention_pattern validation) returning only the integer count of other members matching member_vy_channel.name rows for owner-only disclosure without exposing private channel text or IDs (#13588)'],
];
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Extracts the function body between AS $tag$ ... $tag$ from pg_get_functiondef output (supports same-line or newline closing tag),
// or returns a raw pg_proc.prosrc body unchanged.
function extractSqlBody(pgDefOrBody: string): string {
  const match = /\bAS\s+(\$[A-Za-z0-9_]*\$)\r?\n([\s\S]*?)(?:\r?\n)?\1\s*$/.exec(pgDefOrBody);
  if (match && typeof match[2] === 'string') return match[2];
  return pgDefOrBody;
}

// Strips SQL line comments (--), nested block comments (/* ... */), single-quoted literals, and dollar-quoted
// string literals ($tag$...$tag$) except exact module identifiers matching `allowedApp`.
function stripSqlCommentsAndNonAppLiterals(sql: string, allowedApp?: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : '';
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
      continue;
    }
    if (ch === '\'') {
      let lit = '';
      i++;
      while (i < n) {
        if (sql[i] === '\'') {
          if (sql[i + 1] === '\'') {
            lit += '\'';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        lit += sql[i];
        i++;
      }
      out += allowedApp !== undefined && lit === allowedApp ? `'${allowedApp}'` : `''`;
      continue;
    }
    if (ch === '$') {
      const tagMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close !== -1) {
          const lit = sql.slice(i + tag.length, close);
          i = close + tag.length;
          out += allowedApp !== undefined && lit === allowedApp ? `'${allowedApp}'` : `''`;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

const REGEX_PRECEDING_KEYWORDS = new Set(['return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'await', 'yield', 'new', 'else', 'do']);

// Strips TypeScript // and /* */ comments while preserving single, double, backtick string literals and RegExp literals.
function stripTsComments(source: string): string {
  let out = '';
  let i = 0;
  let lastSig = '';
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = i + 1 < n ? source[i + 1] : '';
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i]!;
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += source[i + 1]!;
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      lastSig = quote;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '/') {
      const trimmed = out.trimEnd();
      const kwMatch = /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
      const startsRegex =
        lastSig === '' ||
        '([,{;:+-*%&|^~?!<>='.includes(lastSig) ||
        (kwMatch !== null && REGEX_PRECEDING_KEYWORDS.has(kwMatch[1]!));
      if (startsRegex) {
        out += ch;
        i++;
        let inClass = false;
        while (i < n) {
          const rc = source[i]!;
          out += rc;
          if (rc === '\\' && i + 1 < n) {
            out += source[i + 1]!;
            i += 2;
            continue;
          }
          if (rc === '[' && !inClass) inClass = true;
          else if (rc === ']' && inClass) inClass = false;
          else if (rc === '/' && !inClass) {
            i++;
            break;
          } else if (rc === '\n') {
            i++;
            break;
          }
          i++;
        }
        lastSig = '/';
        continue;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return out;
}

const DEAD_BRANCH_WRAPPER_RE = /\b(?:IF|ELSIF|WHEN)\s+(?:false|NOT\s+true|1\s*=\s*0|0\s*=\s*1)\b[\s\S]{0,400}?\b(?:ludy_kernel\.org_app_on|crove_kernel\.org_app_on)\s*\(/i;
const DEAD_BOOLEAN_SHORT_CIRCUIT_RE = /\b(?:false\s+AND|1\s*=\s*0\s+AND|0\s*=\s*1\s+AND|true\s+OR|1\s*=\s*1\s+OR)\s*(?:NOT\s+)?(?:ludy_kernel\.org_app_on|crove_kernel\.org_app_on)\s*\(/i;
const DEAD_BOOLEAN_TRAILING_RE = /\b(?:ludy_kernel\.org_app_on|crove_kernel\.org_app_on)\s*\([^)]*\)\s*(?:AND\s+false|OR\s+true|OR\s+1\s*=\s*1|AND\s+1\s*=\s*0|AND\s+0\s*=\s*1)\b/i;

function hasActiveOrgAppOnInSegment(stripped: string, app: string): boolean {
  if (DEAD_BRANCH_WRAPPER_RE.test(stripped)) return false;
  if (DEAD_BOOLEAN_SHORT_CIRCUIT_RE.test(stripped)) return false;
  if (DEAD_BOOLEAN_TRAILING_RE.test(stripped)) return false;

  // Preserve the invariant that org_app_on receives an explicit `<alias>.org_id` expression (never e.g. `.id` or `NULL`).
  const callRe = new RegExp(
    `\\b(?:ludy_kernel|crove_kernel)\\.org_app_on\\(\\s*([a-z_][a-z0-9_]*\\.org_id)\\s*,\\s*'${escapeRegex(app)}'\\s*\\)(?:\\s+AS\\s+([a-z_][a-z0-9_]*))?`,
    'gi',
  );
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(stripped)) !== null) {
    const alias = match[2];
    if (alias) {
      // Selected into a column alias (e.g. api_key_*): verify the alias is tested in an active IF/ELSIF/WHERE/AND/OR within one statement.
      const after = stripped.slice(match.index + match[0].length, match.index + match[0].length + 1200);
      const aliasChecked = new RegExp(`\\b(?:IF|ELSIF|WHERE|AND|OR)\\b[^;]{0,600}?\\b(?:NOT\\s+)?(?:[a-z_][a-z0-9_]*\\.)?${escapeRegex(alias)}\\b`, 'i');
      if (aliasChecked.test(after)) return true;
      continue;
    }
    const lastSemi = stripped.lastIndexOf(';', match.index);
    const stmtPrefix = stripped.slice(Math.max(lastSemi + 1, match.index - 120), match.index);
    if (/\b(?:WHERE|AND|OR|ON|IF|ELSIF|NOT|WHEN)\b/i.test(stmtPrefix) && !/\bEND\s+IF\s*$/i.test(stmtPrefix.trimEnd())) {
      return true;
    }
  }
  return false;
}

function hasRealOrgAppOnCheck(pgDefOrBody: string, app: string, options?: { perKindBranch?: boolean }): boolean {
  const body = extractSqlBody(pgDefOrBody);
  const stripped = stripSqlCommentsAndNonAppLiterals(body, app);
  if (options?.perKindBranch) {
    const branchParts = stripped
      .split(/(?=\b(?:IF|ELSIF)\s+p_kind\s*=)/i)
      .filter((part) => /^(?:IF|ELSIF)\s+p_kind\s*=/i.test(part));
    return branchParts.length > 0 && branchParts.every((part) => hasActiveOrgAppOnInSegment(part.split(/\bELSE\b/i)[0]!, app));
  }
  return hasActiveOrgAppOnInSegment(stripped, app);
}

function hasRealDelegateCall(pgDef: string, delegateSig: string): boolean {
  const fnQualified = delegateSig.slice(0, delegateSig.indexOf('('));
  const dot = fnQualified.indexOf('.');
  const schema = fnQualified.slice(0, dot);
  const name = fnQualified.slice(dot + 1);
  const schemaPattern = schema.startsWith('ludy_')
    ? `(?:${escapeRegex(schema)}|crove_${escapeRegex(schema.slice('ludy_'.length))})`
    : escapeRegex(schema);
  const callPattern = `${schemaPattern}\\.${escapeRegex(name)}`;
  const body = extractSqlBody(pgDef);
  const stripped = stripSqlCommentsAndNonAppLiterals(body);
  const deadWrapper = new RegExp(`\\b(?:IF|ELSIF|WHEN)\\s+(?:false|NOT\\s+true|1\\s*=\\s*0|0\\s*=\\s*1)\\b[\\s\\S]{0,400}?${callPattern}\\s*\\(`, 'i');
  const deadShortCircuit = new RegExp(`\\b(?:false\\s+AND|1\\s*=\\s*0\\s+AND|0\\s*=\\s*1\\s+AND|true\\s+OR|1\\s*=\\s*1\\s+OR)\\s*(?:NOT\\s+)?${callPattern}\\s*\\(`, 'i');
  if (deadWrapper.test(stripped) || deadShortCircuit.test(stripped)) {
    return false;
  }
  return new RegExp(`\\b${callPattern}\\s*\\(`, 'i').test(stripped);
}

interface TsFunctionBlock {
  readonly name: string;
  readonly exported: boolean;
  readonly body: string;
}

// Splits comment-stripped TS source into top-level function blocks excluding the function declaration name so a function
// name never matches itself as its own entitlement gate.
function extractTopLevelFunctionBlocks(strippedSrc: string): TsFunctionBlock[] {
  const headers = [...strippedSrc.matchAll(/^(export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm)];
  return headers.map((h, idx) => {
    const bodyStart = (h.index ?? 0) + h[0].length;
    const end = idx + 1 < headers.length ? (headers[idx + 1]!.index ?? strippedSrc.length) : strippedSrc.length;
    return { name: h[2]!, exported: Boolean(h[1]), body: strippedSrc.slice(bodyStart, end) };
  });
}

// Counts top-level comma-separated SQL arguments in every call matching `schema.name(...)` in a stripped TS block.
function callArities(body: string, schema: string, name: string): number[] {
  const callRe = new RegExp(`\\b${escapeRegex(schema)}\\.${escapeRegex(name)}\\s*\\(`, 'g');
  const arities: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(body)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    let braceDepth = 0;
    let commas = 0;
    let hasContent = false;
    while (i < body.length && depth > 0) {
      const ch = body[i]!;
      if (ch === '\'' || ch === '"' || ch === '`') {
        const q = ch;
        hasContent = true;
        i++;
        while (i < body.length) {
          if (body[i] === '\\' && i + 1 < body.length) {
            i += 2;
            continue;
          }
          if (body[i] === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
      else if (ch === '(') {
        depth++;
        hasContent = true;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      } else if (ch === ',' && depth === 1 && braceDepth === 0) {
        commas++;
      } else if (!/\s/.test(ch)) {
        hasContent = true;
      }
      i++;
    }
    arities.push(hasContent ? commas + 1 : 0);
  }
  return arities;
}

function readStrippedSrc(file: string, cache: Map<string, string>): string {
  const existing = cache.get(file);
  if (existing !== undefined) return existing;
  const raw = readFileSync(new URL(file, SRC_DIR), 'utf8');
  const stripped = stripTsComments(raw);
  cache.set(file, stripped);
  return stripped;
}

function assertValidPending(kind: string, fn: string, pending: PendingEntry): void {
  expect(pending.reason, `${kind} ${fn} reason must cite a GitHub issue (#NNN)`).toMatch(/#\d+/);
  expect(pending.expires, `${kind} ${fn} expires must be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const today = new Date().toISOString().slice(0, 10);
  expect(today <= pending.expires, `${kind} ${fn} expired on ${pending.expires}; promote to CHECKED/EXEMPT or remove`).toBe(true);
}

async function resolveCanonicalSignature(client: pg.Client, fn: string, appRole: string): Promise<{ sig: string | null; exec: boolean | null }> {
  const { rows } = await client.query<{ sig: string | null; exec: boolean | null }>(
    `SELECT oid::text AS sig,
            CASE WHEN oid IS NOT NULL THEN pg_catalog.has_function_privilege($2, oid, 'EXECUTE') ELSE NULL END AS exec
     FROM (SELECT pg_catalog.to_regprocedure($1) AS oid) q`,
    [fn, appRole],
  );
  return rows[0] ?? { sig: null, exec: null };
}

suite('the public definers carry the app check and catalog coverage (ADR-0053, #5852)', () => {
  const dbName = `ludy_test_public_definers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool | undefined;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appConn = new URL(adminUrl);
    appConn.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appConn.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appConn.toString(), max: 4 }, dbIds);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('covers every SECURITY DEFINER function in ludy_* executable by ludy_app in CHECKED or EXEMPT with concrete justifications', async () => {
    const appRole = dbIds ? dbIds.role('app') : 'ludy_app';
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      const catalog = await client.query<{ sig: string }>(
        `SELECT p.oid::pg_catalog.regprocedure::text AS sig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname LIKE 'ludy\\_%'
           AND p.prokind IN ('f', 'p')
           AND p.prosecdef = true
           AND NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_depend d
             WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
               AND d.objid = p.oid
               AND d.deptype = 'e'
           )
           AND pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE')
         ORDER BY sig`,
        [appRole],
      );
      const discovered = new Set(catalog.rows.map((r) => r.sig));

      const checkedCanonical = new Set<string>();
      const pendingKeys = new Set<string>();

      for (const entry of CHECKED) {
        const { sig, exec } = await resolveCanonicalSignature(client, entry.fn, appRole);
        expect(sig, `stale CHECKED entry: ${entry.fn}`).toBeTruthy();
        expect(checkedCanonical.has(sig!), `duplicate CHECKED entry: ${entry.fn} (${sig})`).toBe(false);
        checkedCanonical.add(sig!);
        expect(exec, `${entry.fn} EXECUTE privilege for ${appRole} must match appExecutable=${entry.appExecutable}`).toBe(entry.appExecutable);
        expect(discovered.has(sig!), `${entry.fn} catalog presence mismatch (secdef=${entry.secdef}, appExecutable=${entry.appExecutable})`).toBe(
          entry.secdef && entry.appExecutable,
        );
      }

      for (const entry of PENDING_CHECKED) {
        assertValidPending('PENDING_CHECKED', entry.fn, entry);
        const { sig, exec } = await resolveCanonicalSignature(client, entry.fn, appRole);
        const key = sig ?? entry.fn;
        expect(checkedCanonical.has(key), `PENDING_CHECKED already in CHECKED: ${entry.fn}`).toBe(false);
        expect(pendingKeys.has(key), `duplicate PENDING_CHECKED entry: ${entry.fn}`).toBe(false);
        pendingKeys.add(key);
        if (sig !== null) {
          expect(exec, `${entry.fn} EXECUTE privilege for ${appRole} must match appExecutable=${entry.appExecutable}`).toBe(entry.appExecutable);
          expect(discovered.has(sig), `${entry.fn} catalog presence mismatch`).toBe(entry.secdef && entry.appExecutable);
          checkedCanonical.add(sig);
        }
      }

      const exemptCanonical = new Set<string>();
      for (const [fn, reason] of EXEMPT) {
        expect(reason.trim().length, `empty EXEMPT justification for ${fn}`).toBeGreaterThanOrEqual(15);
        const { sig } = await resolveCanonicalSignature(client, fn, appRole);
        expect(sig, `stale EXEMPT entry (missing in DB): ${fn}`).toBeTruthy();
        expect(exemptCanonical.has(sig!), `duplicate EXEMPT entry: ${fn} (${sig})`).toBe(false);
        expect(checkedCanonical.has(sig!), `entry in both CHECKED and EXEMPT: ${fn} (${sig})`).toBe(false);
        expect(pendingKeys.has(sig!), `entry in both PENDING and EXEMPT: ${fn} (${sig})`).toBe(false);
        exemptCanonical.add(sig!);
        expect(discovered.has(sig!), `stale EXEMPT entry (no longer SECURITY DEFINER executable by ${appRole}): ${fn}`).toBe(true);
      }

      for (const [fn, exemption, pending] of PENDING_EXEMPT) {
        expect(exemption.trim().length, `empty PENDING_EXEMPT justification for ${fn}`).toBeGreaterThanOrEqual(15);
        assertValidPending('PENDING_EXEMPT', fn, pending);
        const { sig } = await resolveCanonicalSignature(client, fn, appRole);
        const key = sig ?? fn;
        expect(checkedCanonical.has(key), `PENDING_EXEMPT already in CHECKED: ${fn}`).toBe(false);
        expect(exemptCanonical.has(key), `PENDING_EXEMPT already in EXEMPT: ${fn}`).toBe(false);
        expect(pendingKeys.has(key), `duplicate PENDING entry: ${fn}`).toBe(false);
        pendingKeys.add(key);
        if (sig !== null) {
          expect(discovered.has(sig), `stale PENDING_EXEMPT entry (no longer SECURITY DEFINER executable by ${appRole}): ${fn}`).toBe(true);
          exemptCanonical.add(sig);
        }
      }

      const unregistered = [...discovered].filter((sig) => !checkedCanonical.has(sig) && !exemptCanonical.has(sig));
      expect(unregistered, 'unregistered SECURITY DEFINER functions executable by ludy_app must be added to CHECKED or EXEMPT').toEqual([]);
    } finally {
      await client.end();
    }
  });

  it('verifies every CHECKED definer enforces a real org_app_on check (not fooled by comments or dead branches)', async () => {
    const appRole = dbIds ? dbIds.role('app') : 'ludy_app';
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      const activeEntries: Array<{ entry: CheckedDefiner; canonicalSig: string }> = [];
      for (const entry of CHECKED) {
        const { sig } = await resolveCanonicalSignature(client, entry.fn, appRole);
        expect(sig, entry.fn).toBeTruthy();
        activeEntries.push({ entry, canonicalSig: sig! });
      }
      for (const entry of PENDING_CHECKED) {
        const { sig } = await resolveCanonicalSignature(client, entry.fn, appRole);
        if (sig !== null) activeEntries.push({ entry, canonicalSig: sig });
      }

      const checkedBySig = new Map(activeEntries.map((item) => [item.canonicalSig, item.entry]));
      const canonicalByInput = new Map(activeEntries.map((item) => [item.entry.fn, item.canonicalSig]));

      for (const { entry, canonicalSig } of activeEntries) {
        const { rows } = await client.query<{ body: string; secdef: boolean }>(
          'SELECT prosrc AS body, prosecdef AS secdef FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure',
          [canonicalSig],
        );
        expect(rows[0], entry.fn).toBeTruthy();
        expect(rows[0]!.secdef, `${entry.fn} prosecdef`).toBe(entry.secdef);
        if (entry.mode === 'direct') {
          const perKindBranch = entry.fn.includes('.public_page_org(');
          expect(hasRealOrgAppOnCheck(rows[0]!.body, entry.app, { perKindBranch }), `${entry.fn} must carry an active ludy_kernel.org_app_on(*.org_id, '${entry.app}') check`).toBe(true);
        } else {
          expect(entry.delegate, `${entry.fn} delegate missing`).toBeTruthy();
          const delegateSig = canonicalByInput.get(entry.delegate!) ?? (await resolveCanonicalSignature(client, entry.delegate!, appRole)).sig;
          const delegateEntry = delegateSig ? checkedBySig.get(delegateSig) : undefined;
          expect(delegateEntry, `${entry.fn} delegate ${entry.delegate} must be in CHECKED`).toBeTruthy();
          expect(delegateEntry!.app, `${entry.fn} delegate app mismatch`).toBe(entry.app);
          expect(hasRealDelegateCall(rows[0]!.body, entry.delegate!), `${entry.fn} must actively invoke ${entry.delegate}`).toBe(true);

          // Verify delegate chain is acyclic and terminates at a direct org_app_on check.
          const visited = new Set<string>([canonicalSig]);
          let cur: CheckedDefiner | undefined = delegateEntry;
          let curSig: string | null = delegateSig;
          while (cur && cur.mode === 'delegate') {
            expect(curSig && !visited.has(curSig), `delegate cycle involving ${entry.fn} -> ${cur.fn}`).toBe(true);
            visited.add(curSig!);
            expect(cur.delegate, `${cur.fn} delegate missing`).toBeTruthy();
            curSig = canonicalByInput.get(cur.delegate!) ?? null;
            cur = curSig ? checkedBySig.get(curSig) : undefined;
          }
          expect(cur?.mode, `${entry.fn} delegate chain must terminate at mode: 'direct'`).toBe('direct');
        }
      }

      // Self-test the SQL parser against same-line $$ endings, comment/string/dollar-quote/cross-statement/non-org_id/branch/dead-branch bypasses.
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF ludy_kernel.org_app_on(t.org_id, 'social') THEN RETURN 'ok'; END IF; END $function$", 'social')).toBe(true);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\n-- ludy_kernel.org_app_on(t.org_id, 'social')\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\n/* ludy_kernel.org_app_on(t.org_id, 'social') */\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nDECLARE x text := 'ludy_kernel.org_app_on(t.org_id, ''social'')';\nBEGIN\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nDECLARE x text := $q$ludy_kernel.org_app_on(t.org_id, 'social')$q$;\nBEGIN\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF false THEN PERFORM ludy_kernel.org_app_on(t.org_id, 'social'); END IF;\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF true OR ludy_kernel.org_app_on(t.org_id, 'social') THEN RETURN NULL; END IF;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF ludy_kernel.org_app_on(NULL, 'social') THEN RETURN NULL; END IF;\nEND\n$function$", 'social')).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF ludy_kernel.org_app_on(l.id, 'social') THEN RETURN NULL; END IF;\nEND\n$function$", 'social')).toBe(false);
      expect(
        hasRealOrgAppOnCheck(
          "AS $function$\nBEGIN\nIF p_kind = 'bio' THEN SELECT t.org_id FROM t WHERE ludy_kernel.org_app_on(t.org_id, 'social'); ELSIF p_kind = 'report_link' THEN SELECT t.org_id FROM t; END IF;\nEND\n$function$",
          'social',
          { perKindBranch: true },
        ),
      ).toBe(false);
      expect(hasRealOrgAppOnCheck("AS $function$\nBEGIN\nIF true THEN NULL; END IF; PERFORM ludy_kernel.org_app_on(t.org_id, 'social');\nRETURN NULL;\nEND\n$function$", 'social')).toBe(false);
      expect(
        hasRealOrgAppOnCheck(
          "AS $function$\nBEGIN\nSELECT ludy_kernel.org_app_on(t.org_id, 'social') AS app_on;\nIF true THEN NULL; END IF;\nRETURN app_on;\nEND\n$function$",
          'social',
        ),
      ).toBe(false);
      expect(hasRealDelegateCall("AS $function$\nBEGIN\nIF 0 = 1 THEN PERFORM ludy_social.public_page_org('bio', 's'); END IF;\nRETURN NULL;\nEND\n$function$", 'ludy_social.public_page_org(text,text)')).toBe(false);
      expect(hasRealDelegateCall("AS $function$\nBEGIN\nIF true OR ludy_social.public_page_org('bio', 's') IS NOT NULL THEN RETURN NULL; END IF;\nEND\n$function$", 'ludy_social.public_page_org(text,text)')).toBe(false);
    } finally {
      await client.end();
    }
  });

  it('proves org_app_on, public definers, and publicPageAllowed enforce apps_off and billing entitlements live in PostgreSQL', async () => {
    const db = createDb(appPool!);
    const makeRuntime = (entitlements: () => Promise<readonly string[]>) =>
      new Runtime(db, { manifests: TEST_MANIFESTS, entitlements }).register({
        commands: [...buildKernelCommands({ shippedModules: SHIPPED }), ...socialCommands],
        queries: [...kernelQueries({ inboundDomain: null, apps: { shipped: SHIPPED, deployment: SHIPPED, entitlements } }), ...socialQueries],
      });
    const rt = makeRuntime(async () => ['social']);
    // Runtime caches entitlements per org for ENTITLEMENT_TTL_MS (60s), so use a distinct Runtime for the unentitled port.
    const rtNoEnt = makeRuntime(async () => []);

    const ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@pubdef.test`,
      name: 'Pub Definer Owner',
    });
    const actor = { type: 'user' as const, userId: ownerId, aal: 'aal1' as const };
    const { orgId } = await createOrg(rt, actor, 'Public Definer Gate Test');

    const slug = `gate-${randomUUID().slice(0, 10)}`;
    await rt.execute(
      'social.bio.save',
      {
        slug,
        title: 'Gate Bio',
        about: 'Testing SQL and entitlement gates',
        buttons: [{ label: 'Site', url: 'https://example.com' }],
        showPosts: false,
        published: true,
      },
      { actor, orgId, idempotencyKey: randomUUID() },
    );

    const checkAppOn = async (app: string, targetOrg = orgId) => {
      const { rows } = await appPool!.query<{ on: boolean }>('SELECT ludy_kernel.org_app_on($1::uuid, $2::text) AS on', [targetOrg, app]);
      return rows[0]?.on ?? false;
    };

    expect(await checkAppOn('social')).toBe(true);
    expect(await checkAppOn('kernel')).toBe(true);
    expect(await checkAppOn('social', '00000000-0000-0000-0000-000000000000')).toBe(false);

    const orgLookupOn = await appPool!.query<{ org_id: string | null }>("SELECT ludy_social.public_page_org('bio', $1) AS org_id", [slug]);
    expect(orgLookupOn.rows[0]?.org_id).toBe(orgId);
    expect(await publicPageAllowed(rt, { module: 'social', kind: 'bio' }, slug)).toBe(true);
    expect(await bioView(rt, slug)).toMatchObject({ title: 'Gate Bio' });
    expect(await bioGo(rt, slug, 'button:0', 'Mozilla/5.0')).toBe('https://example.com');

    // Switch social off through the audited one-write-path command; SQL definers and TS gate must both return null/false.
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: false }, { actor, orgId, idempotencyKey: randomUUID() });
    expect(await checkAppOn('social')).toBe(false);
    expect(await checkAppOn('crm')).toBe(true);
    expect(await checkAppOn('kernel')).toBe(true);

    const rawViewOff = await appPool!.query<{ page: unknown }>('SELECT ludy_social.bio_page_view($1) AS page', [slug]);
    const rawGoOff = await appPool!.query<{ url: string | null }>('SELECT ludy_social.bio_page_go($1, $2, true) AS url', [slug, 'button:0']);
    expect(rawViewOff.rows[0]?.page).toBeNull();
    expect(rawGoOff.rows[0]?.url).toBeNull();
    expect(await publicPageAllowed(rt, { module: 'social', kind: 'bio' }, slug)).toBe(false);
    expect(await bioView(rt, slug)).toBeNull();
    expect(await bioGo(rt, slug, 'button:0', 'Mozilla/5.0')).toBeNull();

    // Turn social back on, then test a Runtime whose billing entitlement port returns []:
    // org_app_on is true, yet publicPageAllowed/bioView/bioGo still refuse.
    await rt.execute('kernel.org.set_app', { module: 'social', enabled: true }, { actor, orgId, idempotencyKey: randomUUID() });
    expect(await checkAppOn('social')).toBe(true);
    const orgLookupNoEnt = await appPool!.query<{ org_id: string | null }>("SELECT ludy_social.public_page_org('bio', $1) AS org_id", [slug]);
    expect(orgLookupNoEnt.rows[0]?.org_id).toBe(orgId);
    expect(await publicPageAllowed(rtNoEnt, { module: 'social', kind: 'bio' }, slug)).toBe(false);
    expect(await bioView(rtNoEnt, slug)).toBeNull();
    expect(await bioGo(rtNoEnt, slug, 'button:0', 'Mozilla/5.0')).toBeNull();

    // Verify blocked calls recorded zero extra clicks and entitled Runtime serves the bio page again.
    const bioAfter = await rt.query<{ clicks: Record<string, number> }>('social.bio.get', {}, { actor, orgId });
    expect(bioAfter.clicks['button:0']).toBe(1);
    expect(await bioView(rt, slug)).toMatchObject({ title: 'Gate Bio' });
  });

  it('verifies every CHECKED definer enforces the ADR-0053 billing entitlement gate in its TypeScript caller', async () => {
    const appRole = dbIds ? dbIds.role('app') : 'ludy_app';
    const activeEntries: CheckedDefiner[] = [...CHECKED];
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      for (const entry of PENDING_CHECKED) {
        const { sig } = await resolveCanonicalSignature(client, entry.fn, appRole);
        if (sig !== null) {
          activeEntries.push(entry);
        }
      }
    } finally {
      await client.end();
    }

    const srcCache = new Map<string, string>();
    const gateSrc = readStrippedSrc('public-page-gate.ts', srcCache);
    expect(gateSrc).toMatch(/runtime\.appEntitled\s*\(\s*orgId\s*,\s*spec\.module\s*\)/);

    const workerSrc = readStrippedSrc('worker.ts', srcCache);
    const bankFeedSyncBlocks = extractTopLevelFunctionBlocks(readStrippedSrc('bank-feed-sync.ts', srcCache));
    const runBankFeedSyncBlock = bankFeedSyncBlocks.find((b) => b.name === 'runBankFeedSync');
    const marketplacePollBlocks = extractTopLevelFunctionBlocks(readStrippedSrc('marketplace-poll-job.ts', srcCache));
    const runMarketplacePollBlock = marketplacePollBlocks.find((b) => b.name === 'runMarketplacePoll');
    const meetingsImportSrc = readStrippedSrc('meetings-import-sweep.ts', srcCache);
    const checkedByFn = new Map(activeEntries.map((c) => [c.fn, c]));

    for (const entry of activeEntries) {
      const qualName = entry.fn.slice(0, entry.fn.indexOf('('));
      const dotIdx = qualName.indexOf('.');
      const schemaName = qualName.slice(0, dotIdx);
      const bareName = qualName.slice(dotIdx + 1);
      const argSpec = entry.fn.slice(entry.fn.indexOf('(') + 1, entry.fn.lastIndexOf(')')).trim();
      const expectedArity = argSpec === '' ? 0 : argSpec.split(',').length;

      if (entry.entitlement === 'sql_helper') {
        const callers = activeEntries.filter((c) => c.delegate === entry.fn);
        expect(callers.length, `${entry.fn} sql_helper must have CHECKED callers`).toBeGreaterThan(0);
        for (const caller of callers) {
          expect(caller.entitlement, `${caller.fn} must have edge/public entitlement gate`).not.toBe('sql_helper');
        }
        continue;
      }

      if (entry.entitlement === 'legacy_overload') {
        expect(entry.supersededBy, `${entry.fn} legacy_overload must name supersededBy`).toBeTruthy();
        const activeReplacement = checkedByFn.get(entry.supersededBy!);
        expect(activeReplacement, `${entry.fn} replacement ${entry.supersededBy} must be in CHECKED`).toBeTruthy();
        expect(activeReplacement!.app, `${entry.fn} replacement app mismatch`).toBe(entry.app);
        expect(activeReplacement!.entitlement).not.toBe('legacy_overload');
        continue;
      }

      expect(entry.callerFile, `${entry.fn} missing callerFile`).toBeTruthy();
      const src = readStrippedSrc(entry.callerFile!, srcCache);
      const qualCallRe =
        entry.fn === 'ludy_messenger.incoming_webhook_post(uuid,uuid,uuid,text,text,jsonb,text)'
          ? /(?:\bludy_messenger\.incoming_webhook_post\s*\(|\bruntime\.execute\s*(?:<[^>]+>\s*)?\(\s*'messenger\.incoming_webhook\.post'\s*,)/
          : new RegExp(`\\b${escapeRegex(schemaName)}\\.${escapeRegex(bareName)}\\s*\\(`);
      const fnBlocks = extractTopLevelFunctionBlocks(src).filter((b) => qualCallRe.test(b.body));
      expect(fnBlocks.length, `${entry.callerFile} must invoke ${qualName} inside a top-level function`).toBeGreaterThan(0);

      // When multiple CHECKED overloads share schema.name in the same file, ensure calls match this entry's arity.
      const siblingOverloads = activeEntries.filter((c) => c.fn.startsWith(`${qualName}(`) && c.entitlement !== 'legacy_overload');
      if (siblingOverloads.length > 1) {
        const matchingArities = fnBlocks.flatMap((b) => callArities(b.body, schemaName, bareName));
        expect(matchingArities, `${entry.callerFile} must call ${entry.fn} with ${expectedArity} args`).toContain(expectedArity);
      }

      if (entry.entitlement === 'public_page_gate') {
        if (entry.fn === 'ludy_sign.public_quote_sign_bridge_for_token(uuid,text)') {
          for (const block of fnBlocks) {
            expect(
              block.body,
              `${entry.callerFile}:${block.name} must gate ${qualName} via publicPageAllowed/publicPageAllowedOrg for crm quote_link`,
            ).toMatch(/publicPageAllowed(?:Org)?\s*\([^)]*module:\s*'crm'[^)]*kind:\s*'quote_link'/);
            expect(
              block.body,
              `${entry.callerFile}:${block.name} must enforce runtime.appEntitled(..., 'sign') for ${qualName}`,
            ).toMatch(/runtime\.appEntitled\s*\([^,]+,\s*'sign'\s*\)/);
          }
          continue;
        }
        const gateRe =
          entry.callerFile === 'public-page-gate.ts'
            ? /runtime\.appEntitled\s*\(\s*orgId\s*,\s*spec\.module\s*\)/
            : new RegExp(`publicPageAllowed\\s*\\([^)]*module:\\s*'${escapeRegex(entry.app)}'`);
        for (const block of fnBlocks) {
          expect(block.body, `${entry.callerFile}:${block.name} must gate ${qualName} via publicPageAllowed for ${entry.app}`).toMatch(gateRe);
        }
        continue;
      }

      if (entry.entitlement === 'edge_entitlement') {
        const entitledRe = new RegExp(`entitledTo\\s*\\([^,]+,\\s*'${escapeRegex(entry.app)}'\\s*[,)]`);
        const appOnRe = new RegExp(`runtime\\.appOn\\s*\\([^,]+,\\s*'${escapeRegex(entry.app)}'\\s*[,)]`);
        expect(src, `${entry.callerFile} must enforce entitledTo(..., '${entry.app}')`).toMatch(entitledRe);

        let blockGateRe: RegExp;
        if (entry.callerFile === 'sign-api-v1.ts') {
          blockGateRe = bareName === 'api_key_authenticate' ? entitledRe : /\bauthenticateApiKey\s*\(/;
        } else if (entry.callerFile === 'social-api-v1.ts') {
          const authBlock = extractTopLevelFunctionBlocks(src).find((b) => b.name === 'authenticateApiKey');
          expect(authBlock, 'social-api-v1.ts must define top-level authenticateApiKey').toBeTruthy();
          expect(authBlock!.body, `social-api-v1.ts:authenticateApiKey must enforce entitledTo(..., '${entry.app}')`).toMatch(entitledRe);
          expect(authBlock!.body, 'social-api-v1.ts:authenticateApiKey must call ludy_social.api_key_authenticate').toMatch(
            /\bludy_social\.api_key_authenticate\s*\(/,
          );
          blockGateRe = bareName === 'api_key_authenticate' ? entitledRe : /\bauthenticateApiKey\s*\(/;
        } else if (entry.callerFile === 'email-api-v1.ts') {
          const authBlock = extractTopLevelFunctionBlocks(src).find((b) => b.name === 'authenticateEmailApiKey');
          expect(authBlock, 'email-api-v1.ts must define top-level authenticateEmailApiKey').toBeTruthy();
          expect(authBlock!.body, `email-api-v1.ts:authenticateEmailApiKey must enforce entitledTo(..., '${entry.app}')`).toMatch(entitledRe);
          expect(authBlock!.body, 'email-api-v1.ts:authenticateEmailApiKey must call ludy_kernel.api_key_authenticate').toMatch(
            /\bludy_kernel\.api_key_authenticate\s*\(/,
          );
          blockGateRe = /\bauthenticateEmailApiKey\s*\(/;
        } else if (entry.callerFile === 'projects-public-roadmap.ts') {
          blockGateRe = /\b(?:isProjectsEntitled|resolvePublicRoadmapBoard)\s*\(/;
        } else if (entry.callerFile === 'hr-careers-http.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = /\bisHrAllowedForOrg\s*\(/;
        } else if (entry.callerFile === 'hr-interview-booking-http.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = bareName === 'public_interview_booking_resolve' ? /\bisHrAllowedForOrg\s*\(/ : /\bresolveBookingOrg\s*\(/;
        } else if (entry.callerFile === 'hr-preboarding-http.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = bareName === 'public_preboarding_resolve_org' ? /\bisHrAllowedForOrg\s*\(/ : /\bresolvePreboardingOrg\s*\(/;
        } else if (entry.callerFile === 'hr-kiosk-http.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = bareName === 'public_kiosk_resolve_device' ? /\bisHrAllowedForOrg\s*\(/ : /\bresolveKioskDevice\s*\(/;
        } else if (entry.callerFile === 'projects-github-webhook.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = appOnRe;
        } else if (entry.callerFile === 'social-listening-webhook.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = appOnRe;
        } else if (entry.callerFile === 'messenger-incoming-webhook.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = appOnRe;
        } else if (entry.callerFile === 'email-provider-webhook.ts') {
          expect(src).toMatch(appOnRe);
          blockGateRe = appOnRe;
        } else if (entry.callerFile === 'sign-link.ts') {
          blockGateRe = /\b(?:isEntitled|resolvePublicToken)\s*\(/;
        } else if (entry.callerFile === 'sign-direct-link.ts') {
          blockGateRe = /\b(?:isEntitled|resolvePublicDirectLink)\s*\(/;
        } else if (entry.callerFile === 'sign-public-hub.ts') {
          blockGateRe = /\b(?:isEntitled|resolvePublicHubTemplate)\s*\(/;
        } else if (entry.callerFile === 'auth-bot.ts') {
          blockGateRe = entitledRe;
        } else {
          expect.unreachable(`unhandled edge_entitlement callerFile: ${entry.callerFile}`);
        }

        for (const block of fnBlocks) {
          expect(block.body, `${entry.callerFile}:${block.name} must invoke entitlement gate for ${qualName}`).toMatch(blockGateRe);
          if (
            entry.callerFile === 'projects-github-webhook.ts' ||
            entry.callerFile === 'social-listening-webhook.ts' ||
            entry.callerFile === 'messenger-incoming-webhook.ts' ||
            entry.callerFile === 'email-provider-webhook.ts'
          ) {
            expect(block.body, `${entry.callerFile}:${block.name} must enforce entitledTo for ${qualName}`).toMatch(entitledRe);
          }
        }
        continue;
      }

      // worker_gate: intake/claim definers that buffer/claim hints; worker enforces runtime.appOn or runtime.execute
      if (entry.fn === 'ludy_kernel.meeting_platform_ring(text,text)') {
        expect(meetingsImportSrc).toMatch(/runtime\.appOn\s*\([^,]+,\s*'meetings'/);
      } else if (entry.fn === 'ludy_meetings.bot_rtms_ring(text,text,text,text[],text)') {
        // The ring knows no org before it matches a session, so its billing entitlement is enforced where the bound session's grant is redeemed: no session token is issued without it.
        expect(readStrippedSrc('auth-bot.ts', srcCache)).toMatch(/entitledTo\s*\([^,]+,\s*'meetings'\s*[,)]/);
      } else if (entry.fn === 'ludy_finance.misa_amis_callback_claim(integer)') {
        expect(src).toMatch(/runtime\.execute\s*(?:<[^>]+>\s*)?\(\s*'finance\.misa_amis\.push_record'/);
      } else if (bareName.startsWith('bank_feed_')) {
        expect(workerSrc).toMatch(/\brunBankFeedSync\s*\(/);
        expect(runBankFeedSyncBlock?.body, 'runBankFeedSync must enforce finance runtime gate').toMatch(/runtime\.(?:execute|query)\s*(?:<[^>]+>\s*)?\(\s*'finance\.bank_feed\./);
      } else if (bareName.startsWith('marketplace_')) {
        expect(workerSrc).toMatch(/\brunMarketplacePoll\s*\(/);
        expect(runMarketplacePollBlock?.body, 'runMarketplacePoll must enforce finance runtime gate').toMatch(
          /runtime\.(?:execute|query)\s*(?:<[^>]+>\s*)?\(\s*'finance\.marketplace_connection\./,
        );
      } else if (bareName.startsWith('payment_collection_')) {
        expect(workerSrc).toMatch(/\brelayPaymentCollectionHookBatches\s*\(/);
        const paymentCollectionWorkerSrc = readStrippedSrc('payment-collection-worker.ts', srcCache);
        expect(paymentCollectionWorkerSrc, 'payment-collection-worker.ts must enforce finance runtime gate').toMatch(
          /runtime\.execute\s*(?:<[^>]+>\s*)?\(\s*'finance\.payment_collection\.record_webhook_payment'/,
        );
      } else if (bareName.startsWith('disbursement_hook_')) {
        expect(workerSrc).toMatch(/runtime\.execute\s*(?:<[^>]+>\s*)?\(\s*'finance\.disbursement\.reconcile_status'/);
      } else {
        expect.unreachable(`unhandled worker_gate definer: ${entry.fn}`);
      }
    }
  });
});
