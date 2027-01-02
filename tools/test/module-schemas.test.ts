// No cross-module SQL (plan §5.4): a module's code names only its own schema (crove_<id>) and the kernel's
// (crove_kernel), never another module's, so modules stay independent and a deployment may leave any of them out
// (ADR-0031). Modules reach each other through ctx.query and events, never through each other's tables. Schemas are
// found wherever a module's source names one: Kysely table names (`selectFrom('crove_social.post')`), raw SQL and
// strings alike. A module's tests are held to the same rule. Migrations are checked by the G2 lint
// (tools/ci/migration-lint.mjs).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MODULES = join(ROOT, 'modules');
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);
// A Crove or Ludy schema named as a qualifier: (crove|ludy)_<name> followed by a dot.
const SCHEMA = /\b(?:crove|ludy)_([a-z][a-z0-9_]*)\./g;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(path));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|sql)$/.test(entry.name)) out.push(path);
  }
  return out;
}

// The schemas a text names that a module `id` may not.
function foreignSchemas(id: string, text: string): string[] {
  const allowed = new Set([id, 'kernel']);
  return [...new Set([...text.matchAll(SCHEMA)].map((m) => m[1] as string))].filter((schema) => !allowed.has(schema));
}

describe('no cross-module SQL (plan §5.4)', () => {
  it('finds another module\'s schema in queries and strings, and lets the own and the kernel schema pass', () => {
    expect(foreignSchemas('social', "ctx.trx.selectFrom('crove_finance.journal_entry')")).toEqual(['finance']);
    expect(foreignSchemas('finance', 'SELECT 1 FROM crove_social.post p JOIN crove_crm.booking b ON true')).toEqual(['social', 'crm']);
    expect(foreignSchemas('crm', 'sql`SELECT crove_jobs.send()`')).toEqual(['jobs']);
    expect(foreignSchemas('social', "selectFrom('crove_social.post').innerJoin('crove_kernel.tenant as t')")).toEqual([]);
    expect(foreignSchemas('finance', 'the crove_finance schema, crove_kernel_tenant')).toEqual([]);
  });

  it('keeps every module to its own schema and crove_kernel', () => {
    const ids = readdirSync(MODULES).filter((name) => existsSync(join(MODULES, name, 'package.json')));
    expect(ids.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const id of ids) {
      for (const file of sources(join(MODULES, id))) {
        readFileSync(file, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            const foreign = foreignSchemas(id, line);
            if (foreign.length > 0) offenders.push(`${relative(ROOT, file).replaceAll('\\', '/')}:${i + 1}: ${foreign.map((s) => `crove_${s}`).join(', ')}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });
});

// The reverse direction (#1471): the kernel names a module's schema only where a reason is written down, because a
// deployment may leave any module out (ADR-0031). Migrations still apply to every schema, so a module's tables and
// functions always exist; what a reason must show is that the code is right with the module off: it runs only when the
// module is installed (Runtime.installed), or it is meant to reach the module's data whatever is installed.
// The kernel, its command runtime and its database package. Other packages (agent, channel, kernel-contract, l10n-vn)
// mention module tables in comments at most, and the module packages, e2e, tools and tests are the other direction or
// no part of a deployment.
const KERNEL_DIRS = ['packages/kernel/src', 'packages/kernel-runtime/src', 'apps/kernel/src', 'packages/db/src'];
// The kernel source files that name a module's schema, with the modules they name and why.
const KERNEL_MODULE_REFERENCES: Record<string, { modules: readonly string[]; why: string }> = {
  'packages/db/src/generated/database.ts': { modules: ['ads', 'analytics', 'crm', 'email', 'finance', 'hr', 'mail', 'meetings', 'messenger', 'notes', 'projects', 'sign', 'social'], why: 'Kysely types of every table crove_tenant reads, generated (pnpm db:types); types only, no SQL' },
  'packages/db/src/schema.ts': { modules: ['ads', 'analytics', 'crm', 'email', 'finance', 'hr', 'mail', 'meetings', 'messenger', 'notes', 'projects', 'sign', 'social'], why: 'refinements of the generated table types (CHECK unions, trigger-set columns); types only, no SQL' },
  'apps/kernel/src/order-link.ts': {
    modules: ['crm'],
    why: 'the public Sales Order tracking and VietQR payment page routes (/api/order/view and /api/order/logo, #12303) call ludy_crm.sales_order_link_view and ludy_crm.sales_order_link_logo after publicPageAllowed, mounted only when crm is installed (http.ts)',
  },
  'apps/kernel/src/customer-portal-link.ts': {
    modules: ['crm'],
    why: 'the public Unified Customer Self-Service Hub routes (/api/customer-portal/view and /api/customer-portal/logo, #12389) call ludy_crm.customer_portal_link_view and ludy_crm.customer_portal_link_logo after publicPageAllowedOrg / publicPageAllowed, mounted only when crm is installed (http.ts)',
  },
  'apps/kernel/src/gift-card-link.ts': {
    modules: ['crm'],
    why: 'the public Digital Gift Card and Store Credit balance viewer route (/api/gift-card/view, #12629) calls ludy_crm.gift_card_link_view after publicPageAllowedOrg / publicPageAllowed, mounted only when crm is installed (http.ts)',
  },
  'apps/kernel/src/rep-mailbox-sync.ts': {
    modules: ['crm'],
    why: 'the sales rep mailbox sync, disconnect revocation, and sweep worker (#13111, Wave J4) calls ludy_crm.rep_mailbox_* worker-only definers only when crm is installed (worker.ts)',
  },
  'apps/kernel/src/auth-bot.ts': {
    modules: ['meetings'],
    why: "the meeting bot's two credentials on the HTTP edge (#6081, ADR-0052): ludy_meetings.bot_grant_exchange and ludy_meetings.bot_session_verify turn the SHA-256 of a capture grant or a session token into its session for the API login, with no member context. Both routes answer 404 unless the Meetings module is installed (runtime.installed) and the deployment's bot switch is on, so the code never runs with meetings off",
  },
  'apps/kernel/src/zoom-rtms-bot.ts': {
    modules: ['meetings'],
    why: "the Zoom RTMS doorbell's two calls into the meeting bot session (#7112, ADR-0052): ludy_meetings.bot_rtms_ring binds a verified stream notice to the one waiting bot session Ludy asked Zoom to stream, and ludy_meetings.bot_rtms_end ends the session of a stopped stream; both are definers for the API login with no org in the context, called from the signed webhook only when the deployment's Zoom RTMS switch is on, and the ring checks org_app_on in SQL itself (the org, meeting and recorder come from the matched row, never from the notice)",
  },
  'packages/kernel/src/agents.ts': {
    modules: ['notes', 'projects'],
    why: 'kernel.notes_share.otp_cleanup, kernel.projects_roadmap.otp_cleanup, and kernel.projects_portal.otp_cleanup prune expired/invalidated OTP challenges older than 24 hours through ludy_notes.cleanup_note_share_otp_org (#8344, ADR-0062), crove_projects.cleanup_roadmap_otp_org (#4399, ADR-0053, ADR-0057), and ludy_projects.cleanup_portal_otp_org (#5894, ADR-0062) whether or not notes or projects is switched on',
  },
  'packages/kernel/src/automation-flows.ts': {
    modules: ['ads', 'crm', 'email', 'finance', 'hr', 'messenger', 'projects', 'sign', 'social'],
    why: 'Ludy Flows (#13408, Refs #13365) hydrates authoritative trigger fields across modules, verifies live actor/entity/channel/confidentiality visibility, and prepares R2/R3 approval proposals only after checking ctx.installed and org_app_on module enablement for the trigger/action module (ADR-0031, fail-closed when a module is uninstalled or disabled)',
  },
  'packages/kernel/src/calendar-connections.ts': {
    modules: ['notes'],
    why: "when a member opts a connection into real-title to-do write-back, the worker calls ludy_notes.todo_writeback_titles (ludy_worker-only definer) inside calendarWriteBackPlan, writtenCopyCuts, and calendarBusyAdd only when notes is installed and active (org_app_on) (#6753)",
  },
  'packages/kernel/src/conversation-erase.ts': {
    modules: ['crm'],
    why: "scrubRemovedInboundBundles (#9313) scrubs and dismisses derived deal_inbound rows in ludy_crm.dy_action_bundle whenever an inbound message is removed on platform, erased, or purged (ADR-0031, migrations create the table; zero CRM rows is a fast no-op when CRM is off)",
  },
  'packages/kernel/src/conversations.ts': {
    modules: ['crm', 'email', 'social'],
    why: "kernel.conversation.get checks ctx.installed('crm') and ctx.appEnabled('crm') before reading open deal title, earliest verified upcoming booking, and active customer portal link presence from ludy_crm.deal, ludy_crm.pipeline_stage, ludy_crm.booking, ludy_crm.event_type, and ludy_crm.customer_portal_link for savedReplyContext merge fields (#9086, #12389), returning nulls/omitting portal link flags when CRM is absent or disabled; campaign reply attribution/display (#9834) reads campaign names from ludy_email.campaign under caller RLS only for verified email campaign replies; and loadConversationPostContext (#13677) checks ctx.installed('social') before reading original post excerpt and permalink from ludy_social.post_variant, ludy_social.post, and ludy_social.external_post strictly scoped by org_id, channel_connection_id, and external_post_id for comment_thread detail and draft_source",
  },
  'packages/kernel/src/engage-view.ts': {
    modules: ['ads', 'crm', 'email', 'sign', 'social'],
    why: "the Inbox card of an Engage proposal (E4 #3863) says what the proposal is about, read as the approver: a booking and its event type (crm), a quote and its customer (crm), a post and its variants (social), an Email campaign with its audience and topic (email, #6441), a live ad launch with its draft and account (ads), and non-confidential eSign draft template/envelope titles (sign, #13686). The kernel cannot import a module and the card shows the thing to be changed, so it reads those rows by plain SQL, only for the commands of the twin list, in the approver's own context (RLS applies) and only for an owner or an admin",
  },
  'packages/kernel/src/zns-consent.ts': {
    modules: ['crm'],
    why: 'shared proven-consent resolver (#8178, #8197) used by kernel.mcp.parties, engage-view.ts, and CRM order ZNS commands reads ludy_crm.party_zns_consent under caller RLS; migrations always create the table and zero rows fail closed (unproven) when CRM is off',
  },
  'packages/kernel/src/whatsapp-consent.ts': {
    modules: ['crm'],
    why: 'shared proven-consent resolver (#9795) used by engage-view.ts and CRM WhatsApp outbound template commands reads ludy_crm.party_whatsapp_consent under caller RLS; migrations always create the table and zero rows fail closed (unproven) when CRM is off',
  },
  'packages/kernel/src/referral-counts.ts': {
    modules: ['crm'],
    why: 'shared batched referral counter (#8184) used by kernel.mcp.parties, kernel.mcp.party_timeline, and CRM contacts reads ludy_crm.deal and ludy_crm.pipeline_stage under caller RLS; migrations always create the tables and zero rows yield { customers: 0, won: 0 } when CRM is off',
  },
  'packages/kernel/src/recurring-template-editors.ts': {
    modules: ['finance'],
    why: 'shared separation-of-duties helper (#13776) used by kernel.inbox.get, notifications, proposal reminders, and finance.voucher.record reads ludy_finance.recurring_expense_generation and ludy_finance.recurring_expense_template under caller RLS; migrations always create the tables and zero rows apply no extra co-author restriction when finance is off',
  },
  'packages/kernel/src/files.ts': {
    modules: ['hr'],
    why: "assertCanUploadHrSelfDocument checks ludy_kernel.org_app_on(org_id, 'hr') before reading ludy_hr.payroll_employee to verify an active linked employee for hr_self_document uploads (#14515 Option B), and ingestFileRow calls ludy_hr.is_file_attached_to_other_employee(uuid) on duplicate member hr_self_document uploads to fail closed against other-employee hr_evidence files",
  },
  'packages/kernel/src/mail.ts': {
    modules: ['email'],
    why: 'kernel.mail.queue.begin checks ludy_email.subscription when ctx.installed(\'email\') is true and the queued marketing mail carries contactPointId and topicId, suppressing pre-queued Batch 2 messages immediately after one-click or preference topic opt-out (#543), and provides kernel-owned subscribed-marketing-email and sequence contact_point helpers so CRM lifecycle reminders (#12846) never name ludy_email.* directly',
  },
  'packages/kernel/src/mcp-conversations.ts': {
    modules: ['crm'],
    why: "kernel.mcp.conversation_context checks ctx.installed('crm') and ctx.appEnabled('crm') before reading up to 5 open deals in ludy_crm.deal and ludy_crm.pipeline_stage for the thread's party (#9313), returning empty openDeals when CRM is absent or disabled",
  },
  'packages/kernel/src/mcp.ts': {
    modules: ['crm'],
    why: "kernel.mcp.parties checks ctx.installed('crm') and ctx.appEnabled('crm') before batch-reading ludy_crm.party_profile tags, lifecycle_stage, target_owner_user_id, and archived_at under caller RLS (#11198), returning defaults when CRM is absent or disabled",
  },
  'packages/kernel/src/mcp-wake.ts': {
    modules: ['meetings'],
    why: "kernel.mcp.wake.minutes_targets asks the worker-only definer ludy_meetings.minutes_wake_open one boolean (#4536) when the wake job for a published minutes event runs: the meeting still exists, is still org-visible and its text period is open, so a meeting narrowed, deleted or shredded after the publish sends no id to the grants (the job runs only after meetings checked it is installed and on, apps_off)",
  },
  'packages/kernel/src/meeting-platform.ts': {
    modules: ['meetings'],
    why: 'kernel.meeting_platform.recordings checks crove_meetings.meeting for a single overlapping visible meeting (#4123 Step 3) only when meetings is installed (ctx.installed) and enabled (apps_off), in the caller transaction under meeting_read RLS',
  },
  'packages/kernel/src/member-vy.ts': {
    modules: ['meetings', 'notes'],
    why: "the recorder's own Vy reads the recorder's own recording through the audited kernel.member_vy.meeting_audio.open, which calls the definer crove_meetings.audio_for_member_vy (#2578): a run exists only after meetings.transcript.start (a meetings command, registered only when meetings is installed), and the definer refuses anything but that run's own meeting; and kernel.member_vy.run.start (#4725) gates note-bound runs behind ctx.installed('notes') and ctx.appEnabled('notes') before checking existence and deleted_at on ludy_notes.note under RLS and the per-org note_vy advisory lock",
  },
  'packages/kernel/src/notifications.ts': {
    modules: ['meetings', 'messenger', 'projects'],
    why: "kernel.notification.desktop_feed filters meeting-scoped desktop notifications (meetings.summary_ready, meetings.tracker_alert) only when ctx.installed('meetings') and !offApps.has('meetings') via ludy_meetings.meeting and ludy_meetings.is_meeting_reader in the member's own context, checking text_retention_date so revoked readers, demoted members, or deleted/expired meetings are not surfaced (#4886); kernel.notification.dispatch handles messenger.message.mentioned (#13387) only when ctx.installed('messenger') and !offApps.includes('messenger') to verify the non-archived channel, non-deleted message, and unmuted channel-member recipients via ludy_messenger.channel, ludy_messenger.message, and ludy_messenger.channel_member; and kernel.notification.dispatch handles projects.comms.message.posted (#7717) and projects.work_order.submitted (#11125) only when ctx.installed('projects') to check project visibility, pending work-order submission state, manager recipients, and muted read cursors via ludy_projects.project, ludy_projects.project_member, ludy_projects.project_comms_read, ludy_projects.project_work_order, and ludy_projects.project_work_order_submission",
  },
  'packages/kernel/src/offboarding.ts': {
    modules: ['ads', 'analytics', 'crm', 'email', 'finance', 'hr', 'mail', 'meetings', 'notes', 'projects', 'sign', 'social'],
    why: 'the org export lists every table of every schema (its manifest needs a part per table): a module left out exports its old rows or none, and its data stays, as ADR-0031 says; hr is read only by the owner-run people export (#2676)',
  },
  'packages/kernel/src/parties.ts': {
    modules: ['crm', 'finance'],
    why: "a party's kind changes only while nothing points at it (#2438): the check reads the books and the deals, bookings and rules that name the party, whatever is installed now, because an earlier install of finance or crm left rows that still read its kind (PARTY_KIND_HOLDERS; a database test lists every foreign key to party)",
  },
  'packages/kernel/src/personal-data.ts': {
    modules: ['ads', 'crm', 'email', 'finance', 'hr', 'mail', 'meetings', 'notes', 'projects', 'sign', 'social'],
    why: 'the personal-data registry, find and erase: an erasure reaches data an earlier install of the module left, whatever is installed now; private notes and to-dos are counted through crove_notes.private_matches (#1678); the payroll people (#2530) are registered here and their sealed columns listed; the meeting columns (#2579) are registered, and erased by deleting the meeting; project names and descriptions (#2591) are redacted in place; unsealed crove_sign.signer rows are deleted on erasure via crove_sign.personal_erase_unsealed_signers (#3427), eSign OTP emails via crove_sign.personal_erase_otp (#3323), and matching crove_sign.kyc_check findings via crove_sign.personal_data_erase_kyc_check (#4443); email opt-in tokens are revoked via ludy_email.personal_data_erase_opt_in_tokens and active subscriptions closed via append-only ludy_email.consent_event/subscription while keeping a non-liftable erasure hash in mail_suppression (#542); org ad-draft style optional brand_tagline (#2474) is cleared on erasure; Ludy Mail message, thread, and attachment personal-data columns (#13487) are registered and redacted under caller RLS while keeping other users private mailboxes isolated per ADR-0071',
  },
  'packages/kernel/src/proposal-resubmit.ts': {
    modules: ['finance'],
    why: 'kernel.proposal.resubmit checks and appends ludy_finance.recurring_expense_generation under the shared recurring_expense_generation advisory lock for expired finance.voucher.record proposals (#8255) whatever is installed now (finance.voucher.prepare itself runs only when finance is installed), preventing duplicate vouchers across resubmit and finance.recurring_expense.generate_drafts',
  },
  'packages/kernel/src/push.ts': {
    modules: ['meetings'],
    why: 'kernel.push.targets calls the worker-only definer ludy_meetings.can_read_meeting_for_push (#4589) for meeting-scoped push kinds (meetings.summary_ready, meetings.tracker_alert) so revoked readers, demoted members, or deleted/expired meetings are not pushed; the definer also returns false when meetings is off (org_app_on)',
  },
  'packages/kernel/src/queries.ts': {
    modules: ['finance', 'hr', 'sign'],
    why: 'kernel.file.get checks crove_sign.can_read_sign_file for sign_document, sign_sealed, sign_certificate, sign_attachment and sign_deposit_qr rows (#3553, #3818, #4723) whatever is installed now, so a confidential HR contract PDF, certificate, signer attachment or org deposit QR stored by an earlier install of sign stays restricted to its allowed roles even when sign is off; checks ludy_hr.employee_certificate RLS for hr_evidence rows (#13235) whatever is installed now so HR certificate/training/skill evidence stays restricted to HR managers in scope and the linked employee even when hr is off; and kernel.inbox.get checks ludy_finance.recurring_expense_generation for expired finance.voucher.record proposals (#8255) whatever is installed now so superseded recurring voucher drafts never advertise canResubmit',
  },
  'packages/kernel/src/user-avatar.ts': {
    modules: ['notes'],
    why: 'kernel.member.avatar.set and kernel.member.avatar.clear call ludy_notes.file_has_link(uuid) (boolean-only keeping-duty definer checking ludy_notes.link) after locking the caller-owned user_avatar row FOR UPDATE, whether or not notes is enabled, so legacy note/to-do links including private ones are never cascade-deleted via link_file_fk on avatar reclaim (#14406, ADR-0031, ADR-0053)',
  },
  'apps/kernel/src/mail-worker.ts': {
    modules: ['mail'],
    why: 'Ludy Mail incremental sync, crash-safe outbound send, and member-removal credential revocation worker (#13487): queries worker-only definer ludy_mail.mailboxes_due_for_sync during the 5-minute sweep, worked and scheduled only when mail is installed (worker.ts)',
  },
  'apps/kernel/src/mail-inline-reclassify.ts': {
    modules: ['mail'],
    why: 'background backfill reclassifying pre-#13671 inline raster attachments whose Content-ID is unused in sanitized HTML (#14231): queries worker-only definer ludy_mail.inline_images_reclassify_due during the 10-minute sweep, worked and scheduled only when mail is installed (worker.ts)',
  },
  'packages/kernel/src/vy-channels.ts': {
    modules: ['projects'],
    why: "Vy Workspace v2 Slice 4 (#13588) checks ctx.installed('projects') and ctx.appEnabled('projects') (with offAppsOf fallback) before reading ludy_projects.project and ludy_projects.project_task under caller RLS to validate scopeProjectId and resolve channel-scoped project tasks/proposals, failing closed when projects is uninstalled, unentitled, or disabled",
  },
  'packages/kernel/src/vy-routines.ts': {
    modules: ['finance', 'hr', 'projects', 'sign'],
    why: 'kernel.vy.routine.domain_read_system enforces private-project task visibility (ludy_projects.project, project_task, project_member, ADR-0056) during AI-off deterministic fallback for non-owner/admin routine owners whatever is installed now, so tasks linked to private projects left by an earlier install of projects stay hidden from non-members even when projects is off; Wave 37-2 (#13752) reads aggregate zero-PII ludy_finance cash-risk and core month-close metrics under caller org_id + legal_entity_id scope and apps_off gating; hr_operations_pulse (#13753) delegates strictly counts-only PDPL-safe reads to ludy_hr.vy_routine_hr_pulse_counts only when hr is enabled (apps_off check) and only for owner/admin member_vy or system contexts; and sign_ops_pulse (#13755, #13797) reads non-confidential aggregate counts from ludy_sign.envelope, envelope_obligation, envelope_post_seal_state, envelope_installment, and signer when sign is enabled (strictly excluding hr_contract, meeting_minutes, retained_org_visible = false, and entity-scoped reads)',
  },
  'apps/kernel/src/meta-deletion.ts': { modules: ['ads'], why: "Meta's one data deletion callback fans a verified request out to the Ads side (crove_ads.deletion_request) as well as to the conversations (CV6, #2305): the Ads definers are called only for a secret the deployment holds for the Ads app" },
  'apps/kernel/src/minutes-link.ts': { modules: ['meetings'], why: "the public read of published minutes by link (#4822): POST /api/minutes/view has no org and no member, so it calls the one definer ludy_meetings.minutes_link_view with the token and returns its page; it reads no table and takes no org from the caller" },
  'apps/kernel/src/ads-conversions.ts': { modules: ['ads'], why: 'the outbound Ad Conversions API worker, minute sweep, and delivery job (#13108, Wave J1): calls worker-only ludy_ads.conversion_event_sweep_due and ludy_ads.conversion_destination_secret_worker_get, worked and scheduled only when ads is installed (worker.ts)' },
  'apps/kernel/src/ads-creative-worker.ts': { modules: ['ads'], why: 'the AI Creative Asset Studio worker and stale-request sweep (#13207, Wave K2): calls worker-only ludy_ads.creative_request_sweep, worked and scheduled only when ads is installed (worker.ts)' },
  'apps/kernel/src/ads-deletion.ts': { modules: ['ads'], why: "Meta's data deletion callback of the Ads connection: its signed request, the status page, and the worker's erasure of the accounts a request names, only when ads is installed (http.ts, worker.ts)" },
  'apps/kernel/src/ads-revoke.ts': { modules: ['ads'], why: "the revoke at the platform of a closed ads connection's token (#2296, W2-1): the sweep's worker-only definers (crove_ads.token_revoke_due, token_seal_get, token_revoke_expire, write_orphans), worked and scheduled only when ads is installed (worker.ts)" },
  'apps/kernel/src/ads-state-prune.ts': { modules: ['ads'], why: 'the nightly retention sweep of old ads object state-read rows in external_call (#3385, #3419): calls ludy_ads.state_read_prune_due (worker login only), run only when ads is installed (worker.ts)' },
  'apps/kernel/src/ads-worker.ts': { modules: ['ads'], why: "the AI coworker's campaign draft job and the worker's sweep of requests nobody answered (crove_ads.campaign_request_sweep, the worker login's definer), worked and scheduled only when ads is installed (worker.ts)" },
  'apps/kernel/src/ads-sync.ts': { modules: ['ads'], why: 'the ad account sync, its hourly sweep and the prune of old runs, worked and scheduled only when ads is installed (worker.ts)' },
  'apps/kernel/src/bank-feed-hook.ts': { modules: ['finance'], why: "the per-connection bank feed webhook (Tingee): the route's lookup and put, and the worker's claim and verification, go through finance definers, mounted and worked only when finance is installed (http.ts, worker.ts)" },
  'apps/kernel/src/payment-disbursement-webhook.ts': { modules: ['finance'], why: "the per-connection supplier batch payout webhook (Tingee, #12946): the route's lookup and notice park go through finance definers, mounted only when finance is installed (http.ts)" },
  'apps/kernel/src/payment-collection-webhook.ts': { modules: ['finance'], why: "the per-connection Tingee live payment collection webhook (#12908): the route's hookKey lookup and notice park, and the worker's claim, rejection, and sweep, go through finance definers, mounted and worked only when finance is installed (http.ts, worker.ts)" },
  'apps/kernel/src/bank-feed-webhook.ts': { modules: ['finance'], why: 'the bank feed notice route queues the account ids through a finance definer, mounted only when finance is installed (http.ts)' },
  'apps/kernel/src/bank-feed-sync.ts': { modules: ['finance'], why: 'the bank feed sync and its daily sweep, worked and scheduled only when finance is installed (worker.ts)' },
  'apps/kernel/src/bio-page.ts': { modules: ['social'], why: 'public bio page routes, registered only when social is installed (http.ts)' },
  'apps/kernel/src/booking-feed.ts': { modules: ['crm'], why: 'the booking calendar feed, served only when crm is installed (http.ts)' },
  'apps/kernel/src/booking-page.ts': { modules: ['crm'], why: 'public booking routes, registered only when crm is installed (http.ts)' },
  'apps/kernel/src/calendar-feed.ts': { modules: ['social'], why: 'the post calendar feed, served only when social is installed (http.ts)' },
  'apps/kernel/src/calendar-layers.ts': {
    modules: ['crm', 'hr', 'meetings', 'notes', 'social'],
    why: 'Unified Calendar Slice 1 (#13243) composition-root CalendarLayerProvider registry: keeps packages/kernel free of module imports; each provider is registered only when its module is installed (kernel.ts) and gated by ctx.appEnabled(module) before querying',
  },
  'apps/kernel/src/crm-worker.ts': { modules: ['crm', 'meetings'], why: 'CRM worker sweeps run only when crm is installed (worker.ts); upcoming org-visible CRM-linked meeting discovery calls ludy_meetings.pre_meeting_brief_orgs strictly guarded on runtime.installed(\'meetings\') (#9751)' },
  'apps/kernel/src/credential-reseal.ts': { modules: ['ads', 'crm', 'email', 'hr', 'mail', 'meetings', 'sign', 'social'], why: 'the DKIM keys of sender domains are resealed only when email is installed, and counted whatever is installed; outbound Ad Conversions API destination tokens (ludy_ads.conversion_destination_secret, #13108) are resealed only when ads is installed and counted whatever is installed; CRM BYO enrichment connector keys (#9548) are resealed only when crm is installed and counted whatever is installed; the chat alert targets and BYO social listening webhook signing secrets (#9894) are resealed only when social is installed and counted whatever is installed; HR chat notification targets (ludy_hr.chat_channel_target, #7126) are resealed even when hr is turned off (runsWhenOff) via worker definers; Ludy Mail mailbox credentials (ludy_mail.mailbox_credential, #13414) and hosted custom-domain DKIM keys (ludy_mail.hosted_dkim_key, #13551) are resealed via worker definers even when mail is turned off (runsWhenOff) and counted whatever is installed; eSign CA connections (ludy_sign.ca_connection and ludy_sign.member_ca_connection, #12565) are resealed only when sign is installed and counted whatever is installed; media keys are resealed only when meetings is installed; the channel credentials are kernel work' },
  'apps/kernel/src/marketplace-push-hook.ts': { modules: ['finance'], why: "the route's half of a marketplace push (#4346, #4315): the lookup of a hook by its key's hash and the put of the raw push, both crove_finance definers of the API login, run only when finance is installed (http.ts)" },
  'apps/kernel/src/marketplace-push-relay.ts': { modules: ['finance'], why: "the worker's relay of a marketplace's signed push (#4327, #4315): the worker-only crove_finance definers that claim and delete the waiting pushes, count a refused one and sweep the old ones, run only when finance is installed (worker.ts)" },
  'apps/kernel/src/bank-statement-retention.ts': { modules: ['finance'], why: "the nightly deletion of the staged rows of a decided bank statement (#2195): the worker-only ludy_finance definers, run only when finance is installed (worker.ts)" },
  'apps/kernel/src/marketplace-retention.ts': { modules: ['finance'], why: "the nightly deletion of the original file and the per-order amounts of a decided marketplace report (#2516, ADR-0045 point 8): the worker-only crove_finance definers, run only when finance is installed (worker.ts)" },
  'apps/kernel/src/meeting-hook-sweep.ts': { modules: ['meetings'], why: "the minute sweep of a member's minutes webhook (A6, #3164): the worker-only crove_meetings definer that lists the deliveries waiting, only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meetings-series-nudge.ts': { modules: ['meetings'], why: "the 5 minute sweep of the series nudge (#3542): the worker-only crove_meetings definer that lists the nudges due, worked and scheduled only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meeting-chat-sweep.ts': { modules: ['meetings'], why: "the minute sweep of the minutes posted to Slack and Teams (B4, #3168): the worker-only crove_meetings definer that lists the posts waiting, only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meetings-weekly.ts': { modules: ['meetings'], why: "the 5 minute sweep of the opt-in weekly notice of the week's meetings (#4967): the worker-only ludy_meetings definer that lists the members due, worked and scheduled only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meetings-brief-daily.ts': { modules: ['meetings'], why: "the 5 minute sweep and nightly expiry purge for daily member-Vy morning briefing prep lines (#5073): the worker-only ludy_meetings definers run only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meetings-morning.ts': { modules: ['meetings'], why: "the 5 minute sweep of the opt-in morning notice of the day's meetings (#3955): the worker-only crove_meetings definer that lists the members due, worked and scheduled only when meetings is installed (worker.ts)" },
  'apps/kernel/src/meetings-retention.ts': { modules: ['meetings'], why: "the nightly shred of meeting audio, video and text and the sweep of their objects, the shred references and their replay (#2579): the worker-only crove_meetings definers, worked, timed and replayed only when meetings is installed (worker.ts, kernel.ts)" },
  'apps/kernel/src/feeds.ts': { modules: ['social'], why: 'the RSS feed sweep, timed only when social is installed (worker.ts)' },
  'apps/kernel/src/social-listening-worker.ts': { modules: ['social'], why: 'the social listening RSS and owned-mention monitor sweep (#9894 Slice 2), calling worker-only ludy_social.listening_sources_due and timed only when social is installed (worker.ts)' },
  'apps/kernel/src/hr-careers-http.ts': {
    modules: ['hr'],
    why: 'the orgless opt-in public careers portal opening list and application routes (ludy_hr.public_careers_* definers, #5383), registered only when hr is installed (http.ts)',
  },
  'apps/kernel/src/hr-chat-job.ts': {
    modules: ['messenger'],
    why: "the HR chat delivery worker matches the channel kind literal 'ludy_messenger' (#9728); it issues no direct SQL on ludy_messenger and dispatches only via runtime.execute('messenger.message.system_post') after checking runtime.installed('messenger') and runtime.appOn(orgId, 'messenger')",
  },
  'apps/kernel/src/hr-chat-save.ts': {
    modules: ['messenger'],
    why: "the HR chat setup helper matches the channel kind literal 'ludy_messenger' (#9728); it issues no direct SQL on ludy_messenger and checks channel visibility strictly via runtime.query('messenger.channel.get') after checking runtime.installed('messenger') and runtime.appOn(orgId, 'messenger')",
  },
  'apps/kernel/src/hr-chat-sweep.ts': {
    modules: ['hr'],
    why: 'the HR chat notification delivery sweep (#7126): calls ludy_hr.chat_delivery_open as the worker login and verifies runtime.appOn(orgId, "hr") before dispatching deliveries, run only when hr is installed (worker.ts)',
  },
  'apps/kernel/src/hr-interview-booking-http.ts': {
    modules: ['hr'],
    why: 'the orgless 1-time candidate interview slot picker view and confirm routes (ludy_hr.public_interview_booking_* definers, #6012), mounted only when hr is installed (http.ts)',
  },
  'apps/kernel/src/hr-kiosk-http.ts': {
    modules: ['hr'],
    why: 'the Stage 38B S38B-2 paired shared-device kiosk HTTP edge routes (ludy_hr.public_kiosk_* definers, #10095), mounted only when hr is installed (http.ts)',
  },
  'apps/kernel/src/hr-notification-sweep.ts': {
    modules: ['hr'],
    why: 'the Stage 37 S37-1 native HR attendance reminder sweep (#9727): paginates worker-only ludy_hr.notification_reminders_due_orgs and runs hr.notification.reminders_sweep only when hr is installed (worker.ts)',
  },
  'apps/kernel/src/hr-preboarding-http.ts': {
    modules: ['hr'],
    why: 'the orgless 1-time candidate pre-boarding portal view, submit, and OCR routes (ludy_hr.public_preboarding_* definers with org_app_on and entitlement gate, #7795), mounted only when hr is installed (http.ts)',
  },
  'apps/kernel/src/misa-amis-callback.ts': { modules: ['finance'], why: "MISA AMIS's callback hands the signed results to a finance machinery table through one orgless definer (crove_finance.misa_amis_callback_enqueue), mounted only when finance is installed (http.ts)" },
  'apps/kernel/src/misa-amis-callback-relay.ts': { modules: ['finance'], why: 'the worker relay takes the callback results with crove_finance.misa_amis_callback_claim (worker login only) and records them through finance.misa_amis.push_record' },
  'apps/kernel/src/missing-invoice-mail.ts': { modules: ['finance'], why: 'the missing invoice reminders, timed only when finance is installed (worker.ts)' },
  'apps/kernel/src/email-api-v1.ts': { modules: ['email'], why: 'external transactional Email API v1 routes (/api/v1/email/send and /api/v1/email/messages/:id, #10368): authenticates org API keys via ludy_kernel.api_key_authenticate, verifies email entitlement and org_app_on, and invokes ludy_email.api_v1_* definers only when email is installed (http.ts)' },
  'apps/kernel/src/email-campaigns.ts': { modules: ['email'], why: 'marketing campaign worker sweep (#544): claims due scheduled/sending campaigns through ludy_email.campaigns_due_claim and dispatches daily-cap-resumable campaigns when email is installed (worker.ts)' },
  'apps/kernel/src/email-sequences.ts': { modules: ['email'], why: 'drip email automation sequence worker sweep (#8770): claims due active enrollments through worker-only ludy_email.sequence_enrollments_due_claim and dispatches steps when email is installed (worker.ts)' },
  'apps/kernel/src/email-journeys.ts': { modules: ['email'], why: 'multi-branch customer journey worker sweep (#13110): claims due active/waiting enrollments through worker-only ludy_email.journey_enrollments_due_claim and dispatches steps when email is installed (worker.ts)' },
  'apps/kernel/src/email-click.ts': { modules: ['email'], why: 'public email campaign click-count and safe-redirect route (ludy_email.campaign_click_resolve definer, #545), registered only when email is installed (http.ts)' },
  'apps/kernel/src/email-open.ts': { modules: ['email'], why: 'public email opt-in campaign open-count pixel route (ludy_email.campaign_open_record definer, #9082), registered only when email is installed (http.ts)' },
  'apps/kernel/src/email-provider-webhook.ts': { modules: ['email'], why: 'public per-org BYO email provider webhook intake route calling ludy_email.provider_account_webhook_lookup and ludy_email.provider_event_enqueue (#11940), registered only when email is installed (http.ts)' },
  'apps/kernel/src/email-domain-check.ts': { modules: ['email'], why: 'the sender domain check sweep (email plan 3.4, #540): claims the due domains through ludy_email.domain_checks_claim and records each result, worked and scheduled only when email is installed (worker.ts)' },
  'apps/kernel/src/mail-domain-check.ts': { modules: ['mail'], why: 'the Ludy Mail hosted custom-domain DNS verification sweep (#13551, ADR-0071): defers inactive/off rows and claims due hosted domains through ludy_mail.hosted_domain_checks_claim, worked and scheduled only when mail is installed (worker.ts)' },
  'apps/kernel/src/mail-hosted-revoke.ts': { modules: ['mail'], why: 'durable worker-side Stalwart principal revocation on 7-day hosted domain claim release, member offboarding, and org offboarding (#13566, ADR-0071): reads hosted mailbox targets through ludy_worker-only definers ludy_mail.hosted_mailboxes_for_revoke and ludy_mail.hosted_domain_external_aliases, worked only when mail is installed (worker.ts)' },
  'apps/kernel/src/org-purge.ts': { modules: ['mail'], why: 'operator org-purge command (#1024, #13566): snapshots non-disconnected hosted company mailboxes from ludy_mail.mailbox_account and ludy_mail.hosted_domain before ludy_kernel.org_purge deletes them so upstream Stalwart principals are durably revoked before committing the purge, regardless of which modules are currently toggled on (zero rows is a fast no-op)' },
  'apps/kernel/src/email-signup.ts': { modules: ['email'], why: 'public email hosted signup and double opt-in confirmation routes (ludy_email.signup_form_* definers, #542), registered only when email is installed (http.ts)' },
  'apps/kernel/src/email-unsubscribe.ts': { modules: ['email'], why: 'public email one-click unsubscribe (RFC 8058) and topic preference routes (ludy_email.unsubscribe_view and unsubscribe_apply definers, #543), registered only when email is installed (http.ts)' },
  'apps/kernel/src/inbound.ts': { modules: ['email'], why: 'worker-side mailto:unsubscribe+<token>@INBOUND_DOMAIN handler calls worker-only ludy_email.unsubscribe_token_resolve_mail only when runtime.installed(\'email\') is true (#543)' },
  'apps/kernel/src/mail-queue.ts': { modules: ['email'], why: 'worker outbound mail queue (#544): opens per-org DKIM keys through worker-only ludy_email.dkim_key_get when sending email campaigns via SMTP with an org sender domain' },
  'apps/kernel/src/notes-share-link.ts': { modules: ['notes'], why: 'the orgless public read-only shared org note link view and optional email OTP request/verify routes (ludy_notes.note_share_link_view, note_share_link_open, note_share_otp_request, note_share_otp_verify definers, #8344, ADR-0062), registered only when notes is installed (http.ts)' },
  'apps/kernel/src/notes-todo-feed.ts': { modules: ['notes'], why: 'public personal to-do ICS calendar feed resolver (ludy_notes.todo_feed_events definer, #6752), mounted on GET /cal/:file only when notes is installed (http.ts)' },
  'apps/kernel/src/notes-worker.ts': { modules: ['notes'], why: 'the notes jobs, worked and scheduled only when notes is installed (worker.ts)' },
  'apps/kernel/src/projects-attachments-worker.ts': {
    modules: ['projects'],
    why: 'claims and sweeps deleted project task attachment keys queued by trigger via worker-only ludy_projects.task_attachment_blob_claim and task_attachment_blob_done definers (#6340, ADR-0064), worked only when projects is installed (worker.ts)',
  },
  'apps/kernel/src/projects-automations-worker.ts': {
    modules: ['meetings', 'projects'],
    why: 'projects automation overdue sweep calling ludy_projects.automation_overdue_due (#6621, ADR-0066), and the meeting action item overdue sweep calling the worker-only ludy_meetings.automation_overdue_orgs and automation_overdue_action_items with ludy_projects.automation_meeting_rules (ids only, #7090), worked and scheduled only when projects is installed, the meeting sweep only when meetings is too (worker.ts)',
  },
  'apps/kernel/src/projects-calendar-feed.ts': {
    modules: ['projects'],
    why: 'public per-project member ICS calendar feed resolver (ludy_projects.project_calendar_feed_events definer, #9409), mounted on GET /cal/:file only when projects is installed (http.ts)',
  },
  'apps/kernel/src/projects-comms-worker.ts': {
    modules: ['projects'],
    why: 'the minute sweep of scheduled project comms messages calling worker-only ludy_projects.comms_scheduled_due_orgs (#8340), worked and scheduled only when projects is installed (worker.ts)',
  },
  'apps/kernel/src/projects-intake-link.ts': { modules: ['projects'], why: 'the orgless shareable project intake form view and tainted triage submission routes (ludy_projects.project_intake_form_view, project_intake_form_submit definers, #8342), registered only when projects is installed (http.ts)' },
  'apps/kernel/src/projects-playbook-worker.ts': { modules: ['projects'], why: 'the opt-in recurring SOP playbook sweep calling worker-only ludy_projects.sop_playbooks_due (#10200), worked and scheduled only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-portal.ts': { modules: ['projects'], why: 'the orgless client portal view, OTP request/verify, tainted feedback submission, and curated deliverable download routes (ludy_projects.portal_link_view, portal_link_open, portal_otp_request, portal_otp_verify, portal_feedback_submit, portal_deliverable_download definers, #5893, #5894, #8342, ADR-0062), registered only when projects is installed (http.ts)' },
  'apps/kernel/src/projects-portal-worker.ts': { modules: ['projects'], why: 'the nightly client portal OTP retention sweep (ludy_projects.cleanup_portal_otp_due_orgs, #5894, ADR-0062), worked and scheduled only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-portal-notify-worker.ts': { modules: ['projects'], why: 'the client portal overdue reminder and stale ZNS sweeps calling worker-only ludy_projects.portal_reminder_due_orgs and portal_zns_stale_orgs (#11180, Wave 36B Slice 1), worked only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-public-roadmap.ts': { modules: ['projects'], why: 'the orgless public roadmap board view, OTP request/verify, idea submission, vote toggle, and unsubscribe routes (crove_projects.public_roadmap_* definers, #4399), registered only when projects is installed (http.ts)' },
  'apps/kernel/src/projects-github-webhook.ts': { modules: ['projects'], why: 'public GitHub webhook intake routes calling ludy_projects.github_webhook_* definers (#5158), registered only when projects is installed (http.ts)' },
  'apps/kernel/src/projects-github-worker.ts': { modules: ['projects'], why: 'projects-github-webhook intake drain/sweep, projects-github-hydrate, projects-github-sweep, and projects-github-outbound calling ludy_projects.github_* definers (#5158, #5159), worked only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-recurring-worker.ts': { modules: ['projects'], why: 'the recurring project task sweep (crove_projects.recurring_tasks_due), worked and scheduled only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-retainer-worker.ts': { modules: ['projects'], why: 'the opt-in retainer cycle rollover sweep calling worker-only ludy_projects.retainer_cycles_due (#9792), worked and scheduled only when projects is installed (worker.ts)' },
  'apps/kernel/src/finance-recurring-sales-worker.ts': { modules: ['finance'], why: 'the daily 07:00 VN recurring sales invoice draft sweep calling worker-only ludy_finance.recurring_sales_invoices_due (#10100), worked and scheduled only when finance is installed (worker.ts)' },
  'apps/kernel/src/projects-roadmap-worker.ts': { modules: ['projects'], why: 'the nightly public roadmap OTP retention sweep (crove_projects.cleanup_roadmap_otp_due_orgs, #4399), worked and scheduled only when projects is installed (worker.ts)' },
  'apps/kernel/src/projects-work-order-link.ts': { modules: ['projects'], why: 'the orgless external subcontractor work-order magic-link view, attachment upload, and tainted submission routes (ludy_projects.work_order_public_* definers behind publicPageAllowed, #11031), registered only when projects is installed (http.ts)' },
  'apps/kernel/src/sign-hook.ts': { modules: ['sign'], why: 'the minute sweep of queued eSign outbound webhooks (#4440): the worker-only ludy_sign.webhook_open definer lists queued deliveries, worked and scheduled only when sign is installed (worker.ts)' },
  'apps/kernel/src/email-hook.ts': { modules: ['email'], why: 'the minute sweep of queued External Email API v1.1 outbound webhooks (#10370): the worker-only ludy_email.webhook_open definer lists queued deliveries, worked and scheduled only when email is installed (worker.ts)' },
  'apps/kernel/src/messenger-attachments-http.ts': { modules: ['messenger'], why: 'authenticated channel-scoped Messenger attachment upload/delete/download HTTP edge (#13802 Slice 2): runs messenger.attachment.* commands and queries only when messenger is installed (http.ts)' },
  'apps/kernel/src/messenger-attachments-worker.ts': { modules: ['messenger'], why: 'worker blob cleanup queue drain (ludy_messenger.message_attachment_blob_claim/done) and abandoned draft sweep (ludy_messenger.message_attachment_sweep_drafts) for Messenger attachments (#13802 Slice 2, worker.ts)' },
  'apps/kernel/src/messenger-hook.ts': { modules: ['messenger'], why: 'the minute sweep of queued Messenger outbound webhooks (#11757): the worker-only ludy_messenger.outgoing_webhook_open definer lists queued deliveries, worked and scheduled only when messenger is installed (worker.ts)' },
  'apps/kernel/src/messenger-incoming-webhook.ts': { modules: ['messenger'], why: 'public channel-scoped Messenger incoming webhook ingress route (POST /api/messenger/webhooks/:hookKey, #11757): resolves hashed hookKey via ludy_messenger.incoming_webhook_resolve and posts via ludy_messenger.incoming_webhook_post, mounted only when messenger is installed (http.ts)' },
  'apps/kernel/src/sign-anchor.ts': { modules: ['sign'], why: 'the post-seal hash anchoring sweep (ADR-0069, #9230): the worker-only ludy_sign.anchor_sweep_candidates definer lists eligible sealed envelopes, worked and scheduled only when sign is installed and a non-none provider is configured (worker.ts)' },
  'apps/kernel/src/sign-bulk-worker.ts': { modules: ['sign'], why: 'eSign bulk-send fan-out worker and stale batch cleanup sweep, worked and scheduled only when sign is installed (worker.ts)' },
  'apps/kernel/src/sign-worker.ts': { modules: ['sign'], why: 'the eSign PDF inspect/seal workers and sweeps, worked and scheduled only when sign is installed (worker.ts)' },
  'apps/kernel/src/document-request-link.ts': {
    modules: ['finance'],
    why: 'orgless public Finance document-request upload link routes (#9725, Wave 4B Step 2-1): calls ludy_finance.document_request_public_view, document_request_public_preflight, and document_request_public_record_upload behind publicPageAllowed, registered only when finance is installed (http.ts)',
  },
  'apps/kernel/src/balance-confirm-link.ts': {
    modules: ['finance'],
    why: 'orgless public Finance online balance-confirmation link routes (#9888, Wave 5B-1): calls ludy_finance.balance_confirmation_public_view and balance_confirmation_public_respond behind publicPageAllowed, registered only when finance is installed (http.ts)',
  },
  'apps/kernel/src/partner-api-v1.ts': {
    modules: ['finance'],
    why: "Accounting Partner Connect /partner/v1/* HTTP edge (#11760, ADR-0070): verifies OAuth 2.1 partner access tokens, enforces org_app_on(org_id, 'finance') and finance entitlement, and records every authenticated partner request through ludy_finance.partner_access_audit_record only when finance is installed (http.ts)",
  },
  'apps/kernel/src/period-balance.ts': { modules: ['finance'], why: 'the period balance reconciliation, worked and scheduled only when finance is installed (worker.ts)' },
  'apps/kernel/src/public-page-gate.ts': {
    modules: ['crm', 'email', 'finance', 'meetings', 'notes', 'projects', 'social'],
    why: 'orgless public-page entitlement gate (#3393, #4903, #5893, #542, #543, #545, #6752, #8344, #9082, #9409, #9725, ADR-0053): calls ludy_social.public_page_org only from social public routes (mounted only when social is installed), ludy_crm.public_page_org only from crm public routes (mounted only when crm is installed), ludy_email.public_page_org only from email signup, unsubscribe, click, and open-pixel routes (mounted only when email is installed), ludy_finance.public_page_org only from finance public document-request upload link routes behind POST /api/finance/document-request/* (mounted only when finance is installed), ludy_notes.public_page_org only from personal to-do ICS feed behind GET /cal/:file and public note share link routes behind POST /api/notes/share/* (mounted only when notes is installed), ludy_projects.public_page_org only from projects portal/intake/calendar-feed routes (mounted only when projects is installed), and ludy_meetings.public_page_org only from apps/kernel/src/minutes-link.ts behind POST /api/minutes/view (mounted only when meetings is installed)',
  },
  'apps/kernel/src/campaign-qr-link.ts': {
    modules: ['social'],
    why: 'orgless public offline-to-online campaign QR redirect route /q/:code (#12630, Wave H4): calls ludy_social.campaign_qr_resolve behind publicPageAllowed and publicPageAllowedOrg, registered only when social is installed (http.ts)',
  },
  'apps/kernel/src/landing-page-http.ts': {
    modules: ['social'],
    why: 'orgless public campaign landing page /p/:slug view, hero image, and lead submit routes (#12123): calls ludy_social.landing_page_view, landing_page_file, and landing_page_submit behind publicPageAllowed, registered only when social is installed (http.ts)',
  },
  'apps/kernel/src/feedback-link.ts': {
    modules: ['crm'],
    why: 'orgless public CSAT feedback collector view and submit routes (#12508, Wave G4): calls ludy_crm.feedback_link_view and feedback_link_submit behind publicPageAllowed, registered only when crm is installed (http.ts)',
  },
  'apps/kernel/src/help-center-public.ts': {
    modules: ['crm'],
    why: 'orgless public Customer Support Help Center portal list, article, and vote routes (#13306, Slice 1): calls ludy_crm.help_center_public_list, help_center_public_article, and help_article_public_vote behind publicPageAllowed, registered only when crm is installed (http.ts)',
  },
  'apps/kernel/src/quote-link.ts': {
    modules: ['crm', 'sign'],
    why: 'the public quote page route (the definer crove_crm.quote_link_view, plus read-only ludy_sign.public_quote_sign_bridge_for_token gated on runtime.installed("sign") and appEntitled(orgId, "sign") for accepted quotes, #13136), registered only when crm is installed (http.ts)',
  },
  'apps/kernel/src/report-link.ts': { modules: ['social'], why: 'public report link routes, registered only when social is installed (http.ts)' },
  'apps/kernel/src/retention.ts': { modules: ['messenger'], why: 'nightly orphan blob sweep for messenger/ keys checking worker-only ludy_messenger.message_attachment_referenced_keys (#13802 Slice 2, worker.ts)' },
  'apps/kernel/src/review-link.ts': { modules: ['social'], why: 'public review link routes, registered only when social is installed (http.ts)' },
  'apps/kernel/src/short-link.ts': { modules: ['social'], why: 'the short link route, registered only when social is installed (http.ts)' },
  'apps/kernel/src/social-listening-webhook.ts': { modules: ['social'], why: 'public BYO social listening webhook intake route calling ludy_social.listening_webhook_lookup and ludy_social.listening_webhook_ingest definers (#9894), registered only when social is installed (http.ts)' },
  'apps/kernel/src/sign-api-v1.ts': { modules: ['sign'], why: 'the orgless scoped /api/v1/sign/* external REST resolvers (crove_sign.api_key_* definers, #4441), registered only when sign is installed (http.ts)' },
  'apps/kernel/src/social-api-v1.ts': { modules: ['social'], why: 'the orgless scoped /api/v1/social/* external REST resolvers (ludy_social.api_key_* definers, #13453), registered only when social is installed (http.ts)' },
  'apps/kernel/src/sign-direct-link.ts': { modules: ['sign'], why: 'the orgless public direct eSign link ceremony resolvers (crove_sign.public_direct_* definers), registered only when sign is installed (http.ts)' },
  'apps/kernel/src/sign-link.ts': { modules: ['sign'], why: 'the orgless public eSign link and verification resolvers (crove_sign.public_* definers), registered only when sign is installed (http.ts)' },
  'apps/kernel/src/sign-public-hub.ts': { modules: ['sign'], why: 'the orgless public self-service eSign template hub resolvers (crove_sign.public_hub_* definers), registered only when sign is installed (http.ts)' },
  'apps/kernel/src/sign-vault-backfill.ts': { modules: ['sign'], why: 'nightly backfill sweep queueing and indexing ludy_sign.envelope_page_text for unindexed active/sealed envelopes (#6023), worked and scheduled only when sign is installed (worker.ts)' },
  'apps/kernel/src/worker.ts': {
    modules: ['ads', 'email', 'finance', 'social'],
    why: 'the publishing sweep claims social posts and the nightly retention sweep purges expired social listening items (ludy_social.listening_items_purge_expired, #9894) only when social is installed; the BYO email provider webhook relay and retention sweep drain and purge ludy_email.provider_event_* definers (#11940) only when email is installed; the Tingee supplier disbursement reconcile worker claims webhook notices, sweeps stale submitting batches, and polls in-flight items through worker-only ludy_finance.disbursement_* definers (#12946) only when finance is installed; the agent sweep, a schedule with no egress, also wipes the sealed copies of closed ads tokens past their age through a worker-only definer (crove_ads.token_revoke_expire), whether or not ads is installed: the hold is a trigger of the database, so a copy can exist with the module switched off and must not outlive its seven days (#2296)',
  },
};

// A Crove or Ludy schema named whole, in quotes: withSchema('ludy_finance'), a list of schemas, "crove_finance"."x".
const QUOTED_SCHEMA = /['"`](?:crove|ludy)_([a-z][a-z0-9_]*)['"`]/g;

// The modules a text names by schema (crove_<module>. or a quoted 'crove_<module>'), among `modules`.
function moduleSchemas(modules: ReadonlySet<string>, text: string): string[] {
  const named = [...text.matchAll(SCHEMA), ...text.matchAll(QUOTED_SCHEMA)].map((m) => m[1] as string);
  return [...new Set(named)].filter((schema) => modules.has(schema)).sort();
}

describe('kernel code names a module schema only for a written reason (#1471)', () => {
  const modules = new Set(readdirSync(MODULES).filter((name) => existsSync(join(MODULES, name, 'package.json'))));

  it('finds a module schema but not the kernel, jobs or meta schemas', () => {
    expect(moduleSchemas(new Set(['finance', 'social']), "selectFrom('crove_finance.journal_entry') JOIN crove_kernel.tenant, crove_jobs.job, crove_social.post")).toEqual(['finance', 'social']);
    expect(moduleSchemas(new Set(['finance']), 'crove_kernel.audit_event crove_meta.schema_migrations')).toEqual([]);
    // A schema named whole in quotes counts too (review).
    expect(moduleSchemas(new Set(['finance', 'crm']), `withSchema('crove_finance') "crove_crm"."booking"`)).toEqual(['crm', 'finance']);
    expect(moduleSchemas(new Set(['finance']), 'the finance module, crove_finance_x')).toEqual([]);
  });

  it('lists every kernel file that names a module schema, with the modules it names and why, and nothing more', () => {
    expect(modules.size).toBeGreaterThan(0);
    const found: Record<string, string[]> = {};
    for (const dir of KERNEL_DIRS) {
      for (const file of sources(join(ROOT, dir))) {
        const named = moduleSchemas(modules, readFileSync(file, 'utf8'));
        if (named.length > 0) found[relative(ROOT, file).replaceAll('\\', '/')] = named;
      }
    }
    const listed = Object.fromEntries(Object.entries(KERNEL_MODULE_REFERENCES).map(([file, entry]) => [file, [...entry.modules].sort()]));
    // A new file, a new module in a listed file, or a listed file that no longer names it: write down why, or drop it.
    expect(found).toEqual(listed);
    for (const [file, entry] of Object.entries(KERNEL_MODULE_REFERENCES)) expect(entry.why.length, file).toBeGreaterThan(20);
  });
});
