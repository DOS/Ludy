// Every job queue declares its network egress, and the declaration is what its worker handler reaches (plan §4.6
// `defineJob`, §7.7, #1653); a command whose events feed a queue with egress declares an external effect, at least R2
// (plan §4.7 "Derived risk"). The sources are parsed and followed by job-egress.ts; planted sources show each check
// failing.
import { beforeAll, describe, expect, it } from 'vitest';
import { CHANNEL_PROVIDERS } from '@ludy/channel';
import { KERNEL_NOTIFYING_EVENTS, kernelCommands } from '@ludy/kernel';
import { deriveRisk, type CommandDef } from '@ludy/kernel-runtime';
import { adsCommands } from '@ludy/mod-ads';
import { crmCommands } from '@ludy/mod-crm';
import { emailCommands } from '@ludy/mod-email';
import { mailCommands } from '@ludy/mod-mail';
import { meetingsCommands } from '@ludy/mod-meetings';
import { messengerCommands } from '@ludy/mod-messenger';
import { projectsCommands } from '@ludy/mod-projects';
import { signCommands, SIGN_NOTIFYING_EVENTS } from '@ludy/mod-sign';
import { FINANCE_NOTIFYING_EVENTS, financeCommands } from '@ludy/mod-finance';
import { CHAT_ALERTING_EVENTS, CHAT_ALERT_TEST_EVENT, NOTIFYING_EVENTS, socialCommands } from '@ludy/mod-social';
import { MAIL_QUEUES, QUEUES, SOCIAL_PUBLISH_QUEUES, TENANT_HOSTED_PROVIDERS, queueEgress, socialPublishQueue, type JobEgress } from '../../src/jobs-schema.ts';
import { orgPurgeCommand } from '../../src/org-purge.ts';
import { numberReseedCommand } from '../../src/restore-report.ts';
import { DEPS_REACH, PENDING_DEPS, Sources, depsCoverage, emittersOf, otherSendCoverage, otherSendKey, otherSendKeys, reachOf, sendSites, workSites, type DynamicRuns, type Known, type OtherSendWhy, type SendSite, type WorkSite } from './job-egress.ts';

const known: Known = {
  imports: { CHAT_ALERTING_EVENTS, CHAT_ALERT_TEST_EVENT, NOTIFYING_EVENTS, KERNEL_NOTIFYING_EVENTS, FINANCE_NOTIFYING_EVENTS, SIGN_NOTIFYING_EVENTS },
  calls: { socialPublishQueue: SOCIAL_PUBLISH_QUEUES },
};
const ALL_QUEUES = [...Object.values(QUEUES), ...SOCIAL_PUBLISH_QUEUES, ...MAIL_QUEUES];
const targets = (egress: JobEgress): readonly string[] => (egress === 'none' ? [] : egress);
const hasEgress = (queue: string) => queueEgress(queue) !== 'none';
const publishProvider = (queue: string) => CHANNEL_PROVIDERS.find((p) => socialPublishQueue(p) === queue) ?? null;

// What is wrong with the worker's queues: an undeclared one, a handler reaching more than its queue declares, or a
// declaration its handler no longer needs.
function workProblems(sites: readonly WorkSite[]): string[] {
  const out: string[] = [];
  for (const site of sites) {
    const at = `${site.file}:${site.line}`;
    if (site.reaches.has('raw_network')) out.push(`${at}: the handler uses fetch() or a Node network module itself; reach the network through the egress guard or a provider adapter`);
    for (const queue of site.queues) {
      let egress: JobEgress;
      try {
        egress = queueEgress(queue);
      } catch (error) {
        out.push(`${at}: ${(error as Error).message}`);
        continue;
      }
      const needs = new Set<string>();
      for (const r of site.reaches) {
        if (r === 'tenant_url' || r.startsWith('provider:')) needs.add(r);
        if (r === 'publishers') {
          // The channel adapters, and the guard for the hosts a tenant names. A publish queue holds one provider's jobs.
          const provider = publishProvider(queue);
          needs.add(provider === null ? 'provider:channel' : `provider:${provider}`);
          if (provider === null || TENANT_HOSTED_PROVIDERS.includes(provider)) needs.add('tenant_url');
        }
      }
      const declared = new Set<string>(targets(egress));
      const shown = egress === 'none' ? 'none' : egress.join(', ');
      for (const n of needs) if (!declared.has(n)) out.push(`${at}: queue ${queue} reaches ${n} but declares egress ${shown}`);
      for (const d of declared) if (!needs.has(d)) out.push(`${at}: queue ${queue} declares ${d} but its handler does not reach it`);
    }
  }
  return out;
}

const RANK = { R0: 0, R1: 1, R2: 2, R3: 3 } as const;
const all = (): Array<CommandDef<unknown, unknown>> => {
  const list: Array<CommandDef<unknown, unknown>> = [];
  for (const defs of [
    kernelCommands,
    [orgPurgeCommand({ store: {} as never }), numberReseedCommand()],
    financeCommands,
    socialCommands,
    crmCommands,
    adsCommands,
    emailCommands,
    mailCommands,
    meetingsCommands,
    messengerCommands,
    projectsCommands,
    signCommands,
  ]) {
    for (const def of defs as ReadonlyArray<CommandDef<unknown, unknown>>) {
      list.push(def);
    }
  }
  return list;
};

// Commands below R2 whose handlers emit an event that feeds a queue with egress, themselves or through a nested
// command they run (ctx.run or ctx.tryRun, followed transitively). None since #1662 and #1698 (coordinator decision):
// each is R2 `external`, a line to the org's own team chat on Telegram or Discord included, since it sends tenant
// content to a third-party provider, and so is a command that runs one of them nested (kernel.inbound.receive and
// social.media.save_stock run kernel.file.ingest, social.post_comment.accept runs social.post.submit). An exemption
// needs a product flow the plans require and a reason in plan §4.7.
const BELOW_R2: Readonly<Record<string, readonly string[]>> = {};

// The commands a nested run may run when its source does not name them, worked out from the registered definitions,
// by '<the command it is in>: <its command expression>'.
const dynamicRuns = (defs: ReadonlyArray<CommandDef<unknown, unknown>>): DynamicRuns => {
  const names = (keep: (c: CommandDef<unknown, unknown>) => boolean) => defs.filter(keep).map((c) => c.name);
  const proposals = names((c) => c.access === 'proposal');
  return {
    // kernel.task.propose refuses a preparer that is not R0 before it runs it.
    'kernel.task.propose: input.preparer': names((c) => c.risk === 'R0'),
    // The approvals run the approved proposal's command.
    'kernel.agent.proposal.approve: proposal.command': proposals,
    'kernel.proposal.approve: proposal.command': proposals,
    // The edit runs the reviser registered for the proposal's command (its `revises`).
    'kernel.proposal.edit: reviser': names((c) => typeof c.revises === 'string'),
  };
};

// The commands of `emitters` that are not external, with the fed queues each event of theirs leads to.
function belowR2(emitters: ReadonlyMap<string, ReadonlySet<string>>, external: (name: string) => boolean, fed: (event: string) => string[]): Record<string, string[]> {
  const below: Record<string, string[]> = {};
  for (const [event, by] of emitters) for (const name of by) if (!external(name)) (below[name] ??= []).push(...fed(event));
  for (const routes of Object.values(below)) routes.sort();
  return below;
}

// Sends to a queue with egress from outside the outbox relay, keyed by send site and target queue (`<within> -> <queue>`),
// and why each needs no command of its own: the command(s) that decide it, which must declare an external effect, or the reason.
const OTHER_SENDS: Readonly<Record<string, OtherSendWhy>> = {
  // The sweep queues the variants that are due; the job runs social.publish.begin before any call.
  ...Object.fromEntries(SOCIAL_PUBLISH_QUEUES.map((q): [string, OtherSendWhy] => [otherSendKey('sweepSocialPublishing', q), { command: 'social.publish.begin' }])),
  // The push of a notification that social.notification.dispatch wrote.
  [otherSendKey(`${QUEUES.socialNotify} handler`, QUEUES.socialPush)]: { command: 'social.notification.dispatch' },
  // Mail a command queued; every command that queues mail declares an external effect (#1563).
  ...Object.fromEntries(MAIL_QUEUES.map((q): [string, OtherSendWhy] => [otherSendKey('sweepMail', q), { command: 'kernel.mail.contact.queue' }])),
  [otherSendKey(`${QUEUES.extract} handler`, QUEUES.extract)]: { reason: 'the same file again, once its org is back under its daily limit' },
  // The hourly sweep queues the ad accounts that are due, each linked by an owner or admin through ads.account.link.
  [otherSendKey(`${QUEUES.adsSync} handler`, QUEUES.adsSync)]: { command: 'ads.account.link' },
  // The minute sweep that checks the sender domains that are due (#540); the domains it reads were added by an owner or admin through email.sender_domain.add.
  [otherSendKey('startWorker', QUEUES.emailDomainCheck)]: { reason: 'it reads TXT records of domains an owner or admin added (email.sender_domain.add) and sends no mail and no tenant request' },
  // The sweep queues the e-invoices whose time to ask has come, each approved by an owner or admin through finance.einvoice.issue (#2502).
  [otherSendKey(`${QUEUES.einvoiceIssue} handler`, QUEUES.einvoiceIssue)]: { command: 'finance.einvoice.issue' },
  // The cron ticks of the sweeps (boss.schedule in startWorker), each keyed by site and queue (#4210):
  // - ads-sync: the sweep it starts reads only linked accounts (ads.account.link).
  [otherSendKey('startWorker', QUEUES.adsSync)]: { command: 'ads.account.link' },
  // - ads-revoke: revokes sealed copies of closed write tokens (ads.account.link_write) and spend-capable read tokens (ads.account.link) after pausing started launches (#2296, W2-1).
  [otherSendKey('startWorker', QUEUES.adsRevoke)]: { commands: ['ads.account.link_write', 'ads.account.link'] },
  // - ads-launch, ads-pause, ads-activate, ads-manage: safety-net sweeps whose jobs re-check stop conditions and caps via their R2 begin commands before calling the platform.
  [otherSendKey('startWorker', QUEUES.adsLaunch)]: { command: 'ads.launch.begin' },
  [otherSendKey('startWorker', QUEUES.adsPause)]: { command: 'ads.pause.begin' },
  [otherSendKey('startWorker', QUEUES.adsActivate)]: { command: 'ads.activate.begin' },
  [otherSendKey('startWorker', QUEUES.adsManage)]: { command: 'ads.manage.begin' },
  // - finance-bank-feed-sync, finance-einvoice-issue, finance-marketplace-poll: scheduled sweeps for connections or approved drafts created by their R2 external/legal commands.
  [otherSendKey('startWorker', QUEUES.bankFeedSync)]: { command: 'kernel.channel.connect' },
  [otherSendKey('startWorker', QUEUES.einvoiceIssue)]: { command: 'finance.einvoice.issue' },
  [otherSendKey('startWorker', QUEUES.marketplacePoll)]: { command: 'finance.marketplace_connection.connect' },
  // - kernel-meeting-import-sweep: lists recordings for meeting platform connections established via kernel.meeting_platform.connect (#3173).
  [otherSendKey('startWorker', QUEUES.meetingsImportSweep)]: { command: 'kernel.meeting_platform.connect' },
  // - meetings-brief-daily: daily sweep for opted-in member-Vy morning brief prep lines (#5073), gated per member by vy.use, meetings.morning.set vyLines opt-in, kill switches, and AI budget meter; meetings.morning.notice (R2 external) sends the briefing.
  [otherSendKey('startWorker', QUEUES.meetingsBriefDaily)]: {
    reason: 'daily cron tick for opted-in member-Vy morning brief prep lines (#5073): gated per member by vy.use, meetings.morning.set vyLines opt-in, kill switches, and AI budget meter; meetings.morning.notice (R2 external) sends the briefing',
  },
  // - crm-booking-prep: the 15-minute cron tick of Dy's brief before a customer booking (#6512). The sweep reads only orgs an owner or admin turned it on for (crm.booking_prep.set_enabled), asks the AI endpoint
  //   for words from a contact's deal facts (no customer message, email or phone), and writes through the system-only crm.booking_prep.store, outside any outbox event; metered by the AI budget, and nothing is sent to anyone.
  [otherSendKey('startWorker', 'crm-booking-prep')]: {
    reason: 'cron tick of the booking brief sweep (#6512): only orgs that turned it on (crm.booking_prep.set_enabled, owner or admin), words from deal facts through the AI budget meter, written by a system-only command, nothing sent to anyone',
  },
  // - crm-retainer-renewal: daily cron tick of the CRM recurring retainer auto-renewal sweep (#12304, Wave E2). Opens at most one renewal deal per cycle idempotently, drafts Dy's renewal quote + polite check-in proposal via the AI budget meter (with 100% deterministic AI-off fallback), and files a pending human-approval proposal via kernel.proposal.request_system; nothing is sent to customers without human approval.
  [otherSendKey('startWorker', 'crm-retainer-renewal')]: {
    reason: 'daily cron tick of the CRM recurring retainer auto-renewal sweep (#12304): opens due renewal deals idempotently for active retainers created by CRM editors, drafts Dy check-in words through the AI budget meter (with AI-off fallback), and files a pending Inbox approval proposal via kernel.proposal.request_system; nothing is sent to customers without human approval',
  },
  // - kernel-coworker-provision-sweep: the 5-minute cron tick that creates or ends the Gm agent of an org at the agent gateway (#7278).
  //   It reads, through a worker-only definer, each org's status, age and gm entitlement row (a new org with no row, or a row an owner or admin disabled through kernel.coworker.entitlement.set), sends the org id and a fixed name
  //   (no customer data), and records the result through the system-only kernel.coworker.provision.record; nothing is sent to anyone and no tenant money moves (the operator's gateway account is billed per agent made, for orgs at most
  //   7 days old, 20 per pass; plan docs/plan/ludy-cloud-dos-claw.md Q4).
  [otherSendKey('startWorker', 'kernel-coworker-provision-sweep')]: {
    reason: 'cron tick of the coworker provisioning sweep (#7278): reads, through a worker-only definer, each org\'s status, age and gm row, sends the org id and a fixed name to the agent gateway, records through a system-only command; nothing is sent to anyone and no tenant money moves (the operator\'s gateway account is billed per agent made, plan Q4)',
  },
  // The sweep queues the marketplace connections of active orgs, each connected by an owner or admin through finance.marketplace_connection.connect (#2519).
  [otherSendKey(`${QUEUES.marketplacePoll} handler`, QUEUES.marketplacePoll)]: { command: 'finance.marketplace_connection.connect' },
  // The sweep (every minute) hands the wake-up deliveries it stored to the delivery queue; each exists only for a receiver an owner or admin set through kernel.mcp.wake.set, which
  // declares the external effect (the webhook of ADR-0051 decision 4, #3024).
  [otherSendKey(`${QUEUES.mcpWakeSweep} handler`, QUEUES.mcpWake)]: { command: 'kernel.mcp.wake.set' },
  // The notify handler hands published-minutes wake-ups to the delivery queue; each exists only for a company grant whose receiver an owner or admin set through kernel.mcp.wake.set, which
  // declares the external effect (ADR-0051 decision 4, #3803, owner approval #3803#issuecomment-7048558859).
  [otherSendKey(`${QUEUES.notify} handler`, QUEUES.mcpWake)]: { command: 'kernel.mcp.wake.set' },
  // The Dy bundle evaluator (#9313, graduated from OTHER_SENDS_PENDING in Step 1) hands real-time deal-inbound wake-ups to the delivery queue for active external sales grants whose receiver an owner or admin set through kernel.mcp.wake.set (R2 external).
  [otherSendKey('crm-dy-bundle-eval handler', QUEUES.mcpWake)]: { command: 'kernel.mcp.wake.set' },
  // The notify handler queues browser push jobs only for PUSH_EVENTS notifications written by their R2 external notice commands (#3736, #4873).
  [otherSendKey(`${QUEUES.notify} handler`, QUEUES.kernelPush)]: { commands: ['meetings.summary.ready_notice', 'meetings.tracker.alert_notice'] },
  // The sweep (every minute) hands the minutes-webhook deliveries to the delivery queue; each exists only for an address a member set through meetings.hook.set, which declares the
  // external effect, while the owner's switch is on (meetings integrations A6, #3164).
  [otherSendKey(`${QUEUES.meetingHookSweep} handler`, QUEUES.meetingHook)]: { command: 'meetings.hook.set' },
  // The sweep (every minute) hands the posts of approved minutes to the delivery queue; each exists only for a channel an owner or admin saved through meetings.chat.channel_save and a click of the
  // meeting's recorder through meetings.chat.post, which declares the external effect (meetings integrations B4, #3168).
  [otherSendKey(`${QUEUES.meetingChatSweep} handler`, QUEUES.meetingChat)]: { command: 'meetings.chat.post' },
  // The sweep (every minute) hands the recordings a member chose to import to the download queue; each exists only for a click on "Nhập" through meetings.import.start, which declares the external effect
  // (meetings integrations C1, #3173). The same sweep lists suggestions and expires staged bytes; it downloads nothing.
  [otherSendKey(`${QUEUES.meetingsImportSweep} handler`, QUEUES.meetingsImport)]: { command: 'meetings.import.start' },
  // The morning notice sweep (every 5 minutes) queues browser push jobs for new morning notices; each notice is written by meetings.morning.notice, which declares the external effect (#4082).
  [otherSendKey(`${QUEUES.meetingsMorning} handler`, QUEUES.kernelPush)]: { command: 'meetings.morning.notice' },
  // The weekly notice sweep (every 5 minutes) queues browser push jobs for new weekly notices; each notice is written by meetings.weekly.notice, which declares the external effect (#4967).
  [otherSendKey(`${QUEUES.meetingsWeekly} handler`, QUEUES.kernelPush)]: { command: 'meetings.weekly.notice' },
  // The sweep (every minute) hands queued eSign outbound webhook deliveries to sign-hook-deliver; each exists only for an endpoint an owner or admin configured through sign.webhook.create,
  // which declares the external effect (eSign Slice 5b, #4438 / #4440).
  [otherSendKey(`${QUEUES.signHookSweep} handler`, QUEUES.signHookDeliver)]: { command: 'sign.webhook.create' },
  // ADR-0069 hash anchoring (#9180 Step 0 -> #9230 Slice 95d): the sweep (QUEUE_EGRESS: 'none') batches one-way sealed_sha256 digests into domain-separated Merkle roots (zero PII; confidential hr_contract and meeting_minutes default opt-out)
  // and enqueues opaque batch jobs to sign-anchor-submit only when SIGN_HASH_ANCHOR_PROVIDER is configured (default 'none' makes zero network calls).
  [otherSendKey(`${QUEUES.signAnchorSweep} handler`, QUEUES.signAnchorSubmit)]: {
    reason: 'ADR-0069 post-seal hash anchoring sweep (#9180, #9230): batches one-way sealed_sha256 digests into domain-separated Merkle roots (zero PII, confidential envelopes default opt-out) and submits only when an anchor provider is configured',
  },
  // The push to MISA AMIS (S3b, #3902): while rows wait for MISA's answer the job queues itself again a little later, for a connection whose vouchers an owner or admin confirmed through
  // finance.misa_amis.push, which declares the external effect; the job's own send is committed to the external_call ledger by finance.misa_amis.push_begin before it is made.
  [otherSendKey(`${QUEUES.misaAmisPush} handler`, QUEUES.misaAmisPush)]: { command: 'finance.misa_amis.push' },
  // The sweep (every ten minutes) hands the unclear manage changes that are due to the same queue, to be settled by a READ of the object (#3898): each exists only for a change an owner or
  // an admin asked for (a pause, a lower or raised budget, a shorter or longer schedule) that ended unclear. The job's first step is ads.manage.begin, which declares the external effect and,
  // for a settle, hands out a read and makes no call and no ledger row; the queue's egress is the ad platform's and nothing else.
  [otherSendKey(`${QUEUES.adsManage} handler`, QUEUES.adsManage)]: { command: 'ads.manage.begin' },
  // The sync of a bank feed connection (ADR-0039, #2045): the daily sweep and a retry queue the connections of active orgs, each connected by an owner or admin through
  // kernel.channel.connect, which declares an external effect.
  [otherSendKey(`${QUEUES.bankFeedSync} handler`, QUEUES.bankFeedSync)]: { command: 'kernel.channel.connect' },
  // The signed-notice loop of the relay (the provider's notice for an account a connection lists, #2045) queues a sync of each connection that lists the account; such a connection
  // exists only through kernel.channel.connect, which declares an external effect. (The relay's own events are checked by the emitter rule: finance.bank_feed.sync_requested.)
  [otherSendKey('relay', QUEUES.bankFeedSync)]: { command: 'kernel.channel.connect' },
  // The signed-push loop of the relay (TikTok Shop, Shopee, Lazada, #4327) queues a poll of each connection verified by its sealed hook secret; such a connection exists only through
  // finance.marketplace_connection.connect, which declares an external effect.
  [otherSendKey('relay', QUEUES.marketplacePoll)]: { command: 'finance.marketplace_connection.connect' },
  // Mobile native push sweep (#4883): claims unread conversation_new and approval_waiting notifications with eligible mobile
  // devices and queues QUEUES.nativePush; each device registration runs through kernel.native_push.register, which declares an external effect.
  [otherSendKey('enqueueNativePushes', QUEUES.nativePush)]: { command: 'kernel.native_push.register' },
  // Projects GitHub integration (#5157 Step 0 -> #5158 Slice 1 / #5159 Slice 2, ADR-0060):
  // - projects-github-webhook processes verified inbound hooks only for repos/projects configured via projects.github.binding.save (R2 external), and may queue hydration on projects-github-hydrate.
  // - projects-github-sweep (egress: 'none') hands queued outbound Done <-> Close/Reopen deliveries to projects-github-outbound, isolated behind opt-in binding enabled through projects.github.binding.save (R2 external) so board drags stay R1 internal.
  [otherSendKey(`${QUEUES.projectsGithubWebhook} handler`, QUEUES.projectsGithubHydrate)]: { command: 'projects.github.binding.save' },
  [otherSendKey(`${QUEUES.projectsGithubSweep} handler`, QUEUES.projectsGithubOutbound)]: { command: 'projects.github.binding.save' },
  // GHN shipment tracking poll (#8176): scheduled bounded pass polling GHN order detail for open shipments created via crm.order.shipment_create (R2 external), through the host-allowlisted shippingCarriers adapter.
  [otherSendKey('startWorker', QUEUES.crmOrderShipmentTrack)]: { command: 'crm.order.shipment_create' },
  // GHN fee quote sweep (#8195; graduated from step 0 #8232): relay pass enqueuing pending 'quoting' rows inserted by crm.mcp.order_shipment_quote (R1 internal) so Dy gets a server-owned GHN fee quote; GHN credentials exist only through kernel.channel.connect (R2 external).
  [otherSendKey('relay', QUEUES.crmOrderShipmentQuote)]: { command: 'kernel.channel.connect' },
  // The sweep (every minute) hands queued External Email API outbound webhook deliveries to email-hook-deliver; each exists only for an endpoint an owner or admin configured through email.webhook.create,
  // which declares the external effect (External Email API v1.1 Slice 3, #10370).
  [otherSendKey(`${QUEUES.emailHookSweep} handler`, QUEUES.emailHookDeliver)]: { command: 'email.webhook.create' },
  // The sweep (every minute) hands queued Messenger outbound webhook deliveries to messenger-hook-deliver; each exists only for an endpoint an owner or admin configured through messenger.outgoing_webhook.create,
  // which declares the external effect (Messenger Pillar 2, #11757, graduated from Step 0 #11777).
  [otherSendKey(`${QUEUES.messengerHookSweep} handler`, QUEUES.messengerHookDeliver)]: { command: 'messenger.outgoing_webhook.create' },
  // Opt-in BYO CSC Cloud HSM PDF sealing (#11801, #11286): sign-pdf-seal (egress: 'none') delegates CSC-mode envelopes to the dedicated sign-pdf-seal-csc (['tenant_url']) queue; each exists only for a CSC endpoint an owner or admin configured through sign.seal_config.upsert (R2 external).
  [otherSendKey(`${QUEUES.signPdfSeal} handler`, QUEUES.signPdfSealCsc)]: { command: 'sign.seal_config.upsert' },
  // Weekly Uy/Dy Inbox repeated-question FAQ mining sweep (#12306, Wave E4): mines recent resolved conversations deterministically (100% AI-off parity), optionally enriches clusters via AI budget meter, and writes only tainted pending suggestions requiring explicit owner/admin approval; nothing is auto-enabled or sent to anyone.
  [otherSendKey('startWorker', QUEUES.conversationFaqMine)]: {
    reason: 'weekly cron tick of Uy/Dy Inbox repeated-question FAQ mining sweep (#12306): mines recent resolved conversations deterministically (100% AI-off parity), optionally enriches clusters via AI budget meter, and writes only tainted pending suggestions requiring explicit owner/admin approval; nothing is auto-enabled or sent to anyone',
  },
  // Weekly Dy uncaptured high-intent comment mining sweep (#12845, Wave I1, graduated from Step 0 #12857): mines recent uncaptured FB/IG comments deterministically (100% AI-off parity), optionally enriches clusters via AI budget meter with phone PII redacted, and writes only tainted pending suggestions requiring explicit owner/admin approval; nothing is auto-enabled or sent to anyone.
  [otherSendKey('startWorker', QUEUES.conversationCommentMine)]: {
    reason: 'weekly cron tick of Dy uncaptured high-intent comment mining sweep (#12845): mines recent uncaptured FB/IG comments deterministically (100% AI-off parity), optionally enriches clusters via AI budget meter with phone PII redacted, and writes only tainted pending suggestions requiring explicit owner/admin approval; nothing is auto-enabled or sent to anyone',
  },
  // Tingee supplier batch payout reconciliation, webhook-claim, and read-only status-poll sweep (Wave 26-1, Step 0 #12945, docs/plan/tingee-disbursement.md): claims/verifies parked disbursement_webhook_notice rows, moves stale submitting items to ambiguous, and polls submitted/ambiguous items via read-only getDisbursementStatus for batches approved by R3 finance.disbursement_batch.approve_dispatch; never re-submits transfers and never auto-posts ledger entries.
  [otherSendKey('startWorker', 'finance-disbursement-reconcile')]: {
    reason: 'scheduled reconciliation, webhook-claim, and read-only status-poll tick for Tingee supplier batch payout (#12945, Wave 26-1): verifies parked disbursement_webhook_notice rows, transitions stale submitting items to ambiguous, and polls submitted/ambiguous items via getDisbursementStatus; never re-submits transfers and never auto-posts ledger entries',
  },
  [otherSendKey('finance-disbursement-reconcile handler', 'finance-disbursement-reconcile')]: {
    reason: 'bounded backoff status-poll re-enqueue for in-flight Tingee supplier batch payout reconciliation (#12945, Wave 26-1): read-only getDisbursementStatus poll for submitted/ambiguous items from R3-approved batches; never re-submits transfers and never auto-posts ledger entries',
  },
  // Wave J1 outbound Ad Conversions API retry sweep (#13108, graduated from Step 0 #13117): the minute sweep (egress: 'none') hands due retryable queued conversion deliveries to ads-conversion-deliver; each exists only for a destination configured by an owner or admin via ads.conversion.destination_save (R2 external) and a consent-verified conversion event.
  [otherSendKey('ads-conversion-sweep handler', 'ads-conversion-deliver')]: { command: 'ads.conversion.destination_save' },
  // Wave K4 Uy Autopilot hourly per-org sweep (#13209, graduated from Step 0 #13223): fans out one stately per-org job from the hourly ads sweep for orgs with active R3-approved autopilot policies; deterministic stop-loss and lower-first rebalance rules run 100% with AI off, optional Uy note is metered via provider:ai, and every ad-platform mutation goes through ad_manage_change guardrails.
  [otherSendKey('enqueueAdsAutopilotOrgs', 'ads-autopilot')]: { command: 'ads.autopilot.policy_activate' },
  // Ludy Flows AI step handoff (#13365, Slice 1a Step 0 #13386, aligned to QUEUES.automationFlowRun = 'kernel-automation-flow-run' in Step 0 #13534): kernel-automation-flow-run (egress: 'none') delegates optional zero-tool structured AI steps (ai.classify, ai.extract, ai.summarize, ai.draft) to automation-flow-ai (['provider:ai']) for owner/admin-enabled flows under 4-level kill switches and the AI budget meter with deterministic AI-off fallback; outputs are always marked tainted and R2/R3 actions never auto-execute without human approval.
  [otherSendKey('kernel-automation-flow-run handler', 'automation-flow-ai')]: {
    reason: 'Ludy Flows AI step handoff (#13365, #13386, #13534): kernel-automation-flow-run delegates zero-tool structured AI steps to automation-flow-ai only for owner/admin-enabled flows under 4-level kill switches and the AI budget meter with deterministic AI-off fallback; outputs stay tainted and R2/R3 actions always enqueue pending human-approval proposals',
  },
  // Vy Routines 1-minute sweep (#13366, Step 0 #13385): claims due routines via kernel.vy.routine.claim_tick and reclaims stale leases via kernel.vy.routine.reclaim_stale, runs deterministic domain reads under owner RLS via enter_member_vy_context (100% AI-off parity), optionally enriches summaries via the AI budget meter (provider:ai), and stages any R2/R3 actions strictly as tainted pending proposals requiring human approval; nothing is auto-executed or sent to third parties.
  [otherSendKey('startWorker', 'vy-routine-sweep')]: {
    reason: '1-minute cron tick of Vy Routines sweep (#13366, Step 0 #13385): claims due routines via kernel.vy.routine.claim_tick and reclaims stale leases via kernel.vy.routine.reclaim_stale, runs deterministic domain reads under owner RLS via enter_member_vy_context (100% AI-off parity), optionally enriches summaries via the AI budget meter (provider:ai), and stages any R2/R3 actions strictly as tainted pending proposals requiring human approval; nothing is auto-executed or sent to third parties',
  },
  // Vy Routines Mode B wake dispatch (#13366, Step 0 #13385): hands zero-PII vy.routine_due wakes to kernel-mcp-wake only for org-wide owner/admin routines in orgs with an active gm company grant whose receiver an owner or admin configured via kernel.mcp.wake.set (R2 external).
  [otherSendKey('vy-routine-sweep handler', QUEUES.mcpWake)]: { command: 'kernel.mcp.wake.set' },
  // Ludy Mail Slice 2b (#13487, graduated from Step 0 #13404, ADR-0071): scheduled cron tick for mailbox incremental sync (mail-sync); syncs only active mailboxes connected via R2 external mail.mailbox.connect or mail.mailbox.connect_shared.
  [otherSendKey('startWorker', QUEUES.mailSync)]: {
    commands: ['mail.mailbox.connect', 'mail.mailbox.connect_shared'],
  },
  // Ludy Mail Phase 2 Step 0b (#13355, #13495, ADR-0071): minute sweep that checks hosted custom domains that are due (mail-domain-check); reads MX/SPF/DKIM/DMARC DNS records via mail.dns only (no HTTP, no mail sent) for domains added by an owner or admin.
  [otherSendKey('startWorker', 'mail-domain-check')]: {
    reason: 'reads MX/SPF/DKIM/DMARC DNS records via mail.dns for hosted custom domains an owner or admin added (Ludy Mail Phase 2 #13355, #13495) and sends no mail and no tenant request',
  },
  // Post-call auto-transcribe bounded deferral on VY_RUN_BUSY (#13488, Refs #13450, #13392):
  // when a recorder already has another active meetings.transcribe run in flight, re-enqueues the same autoStart meeting id
  // with bounded backoff and a max-attempts cap before audio_used_at is stamped or any audio is read or sent to the provider.
  [otherSendKey(`${QUEUES.meetingsTranscribe} handler`, QUEUES.meetingsTranscribe)]: {
    reason: 'bounded delayed re-enqueue for post-call auto-transcribe on VY_RUN_BUSY (#13488, #13450): re-queues the same autoStart meeting with backoff and max-attempts cap before audio_used_at is stamped or any audio is read or sent to the provider',
  },
};

// Reviewed send sites that may be listed before the site exists, so the two steps of an invariant change can land apart (the PENDING_DEPS pattern): each names the issue that adds
// the site. While the site is absent from the code the entry is not required to be found and its command is not required to exist; once the site is found it is reviewed like
// any other. Remove the entry here once the site is on the base branch.
// Graduated [otherSendKey('crm-dy-bundle-eval handler', QUEUES.mcpWake)] into OTHER_SENDS in #9313 Step 1, email-hook-sweep -> email-hook-deliver in #10370 Step 1, messenger-hook-sweep -> messenger-hook-deliver in #11757 Step 1, startWorker -> kernel-conversation-faq-mine in #12306 Step 1, startWorker -> kernel-conversation-comment-mine in #12845 Step 1 (Step 0 #12857), ads-conversion-sweep handler -> ads-conversion-deliver in #13108 Step 1 (Step 0 #13117), enqueueAdsAutopilotOrgs -> ads-autopilot in #13209 Step 1 (Step 0 #13223), startWorker -> vy-routine-sweep plus vy-routine-sweep handler -> kernel-mcp-wake in #13418 Step 1 (Step 0 #13385 / #13397), and kernel-automation-flow-run handler -> automation-flow-ai in #13534 (Step 0 #13537).
const OTHER_SENDS_PENDING: Readonly<Record<string, string>> = {
  // #13487 (Slice 2b), #13551 (Slice 5b, graduated from Step 0b #13495), and #13534 (Ludy Flows Slice 2, graduated from Step 0 #13537): all graduated to OTHER_SENDS above.
  [otherSendKey(`${QUEUES.meetingsTranscribe} handler`, QUEUES.meetingsTranscribe)]: '#13488',
};

// Events that feed a queue with egress and that no command emits: a definer writes them for a request without one.
const NO_COMMAND: Readonly<Record<string, string>> = {
  // A client's answer on a review link (ludy_social review link definers, run by the public link's route).
  'social.review.answered': 'the review link definers',
  // A visitor's booking request and a visitor's ask from a manage link (ludy_crm.booking_request and booking_manage_request,
  // run by the public booking page's route): the worker decides them after checking the slot at the hosts' connected calendars (#2139).
  'crm.booking.requested': 'the booking request definer',
  'crm.booking.manage_requested': 'the booking manage request definer',
};

// Events that no command writes and that feed, or are about to feed, a queue with egress, listed for a limited time so the
// two steps of an invariant change can land apart (the PENDING_TABLES pattern of the RLS matrix). A fed entry here counts
// like one in NO_COMMAND, with its reason shown; an entry may also be listed before its feed lands. It fails the test after
// its expiry date (a fixed date written here, not computed: the entry is then moved to NO_COMMAND or removed), if any
// command emits its event, or if it is also in NO_COMMAND. Each entry names its reason with the issue.
interface PendingEntry {
  reason: string;
  // yyyy-mm-dd; the test fails on any later day.
  expires: string;
}
const NO_COMMAND_PENDING: Readonly<Record<string, PendingEntry>> = {
  // None now: #2139 moved its two booking request events to NO_COMMAND.
};

// What is wrong with the pending entries: an expired one, a malformed one, one listed twice, one a command emits.
function pendingProblems(
  pending: Readonly<Record<string, PendingEntry>>,
  noCommand: Readonly<Record<string, string>>,
  emitters: ReadonlyMap<string, ReadonlySet<string>>,
  today: string,
): string[] {
  const out: string[] = [];
  for (const [event, { reason, expires }] of Object.entries(pending)) {
    if (!/#\d+/.test(reason)) out.push(`${event}: the reason names no issue (#<number>)`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expires)) out.push(`${event}: the expiry date is not a yyyy-mm-dd date`);
    else if (today > expires) out.push(`${event}: the pending entry expired on ${expires} (${reason}); move it to NO_COMMAND or remove it`);
    if (Object.hasOwn(noCommand, event)) out.push(`${event}: listed in NO_COMMAND and NO_COMMAND_PENDING`);
    const by = [...(emitters.get(event) ?? [])].sort();
    if (by.length > 0) out.push(`${event}: emitted by ${by.join(', ')}; NO_COMMAND_PENDING names events no command writes`);
  }
  return out;
}

// Fed events that no command emits against the lists: each must be in NO_COMMAND or pending, and NO_COMMAND names only fed ones
// (an exact match of what is fed, as before); a pending entry may be fed or not yet.
function noCommandProblems(fedWithoutCommand: readonly string[], noCommand: Readonly<Record<string, string>>, pending: Readonly<Record<string, PendingEntry>>): string[] {
  const out: string[] = [];
  for (const event of fedWithoutCommand) if (!Object.hasOwn(noCommand, event) && !Object.hasOwn(pending, event)) out.push(`${event}: feeds a queue with egress and no command emits it; list it in NO_COMMAND with its reason`);
  for (const event of Object.keys(noCommand)) if (!fedWithoutCommand.includes(event)) out.push(`${event}: listed in NO_COMMAND but no queue with egress is fed by it without a command`);
  return out;
}

describe('job egress (#1653)', () => {
  const sources = new Sources();

  // The sources are parsed on first use and kept in `sources`, so whichever case reads a tree first used to pay for parsing all of it: two cases came to
  // about four seconds on an idle machine and timed out at 5 s under CI load (#4151). The same files are parsed here once, in a hook with its own limit;
  // nothing is read differently and no case checks less.
  beforeAll(() => {
    for (const file of sources.list(['modules', 'packages/kernel/src', 'apps/kernel/src'])) sources.get(file);
  }, 120_000);

  it('declares the egress of every queue, as none, provider:<x> or tenant_url', () => {
    for (const queue of ALL_QUEUES) {
      const egress = queueEgress(queue);
      if (egress === 'none') continue;
      expect(egress.length, queue).toBeGreaterThan(0);
      expect(new Set(egress).size, queue).toBe(egress.length);
      for (const t of egress) expect(t, queue).toMatch(/^(tenant_url|provider:[a-z_]+)$/);
    }
    expect(() => queueEgress('kernel-undeclared')).toThrow(/declares no egress/);
    expect(queueEgress(QUEUES.retention)).toBe('none');
    expect(queueEgress(QUEUES.socialLinkPreview)).toEqual(['tenant_url']);
    expect(queueEgress(socialPublishQueue('x'))).toEqual(['provider:x']);
    expect(queueEgress(socialPublishQueue('mastodon'))).toEqual(['provider:mastodon', 'tenant_url']);
    expect(queueEgress('kernel-mail-send')).toEqual(['provider:mail']);
    expect(queueEgress(QUEUES.signPdfSeal)).toBe('none');
    expect(queueEgress(QUEUES.signPdfSealCsc)).toEqual(['tenant_url']);
    // Ludy Flows queues (#13365, Slice 1a Step 0 #13386, Slice 1b #13408): pin expected egress from base once Slice 1b/2 declares them in jobs-schema.ts.
    expect(queueEgress(QUEUES.automationFlowRun)).toBe('none');
    if (ALL_QUEUES.includes('automation-flow-run')) expect(queueEgress('automation-flow-run')).toBe('none');
    if (ALL_QUEUES.includes('automation-flow-ai')) expect(queueEgress('automation-flow-ai')).toEqual(['provider:ai']);
    if (ALL_QUEUES.includes('automation-flow-schedule')) expect(queueEgress('automation-flow-schedule')).toBe('none');
    if (ALL_QUEUES.includes('automation-flow-retention')) expect(queueEgress('automation-flow-retention')).toBe('none');
    // Ludy Mail Phase 2 hosted-domain DNS check queue (#13355, Step 0b #13495): pin expected egress from base once Slice 5b declares it in jobs-schema.ts.
    if (ALL_QUEUES.includes('mail-domain-check')) expect(queueEgress('mail-domain-check')).toEqual(['provider:mail']);
  });

  it('works only declared queues, works every declared queue, and sends and schedules only declared ones', () => {
    const worked = new Set(workSites(sources, known).flatMap((s) => s.queues));
    expect([...worked].filter((q) => !ALL_QUEUES.includes(q))).toEqual([]);
    expect(ALL_QUEUES.filter((q) => !worked.has(q))).toEqual([]);
    const sent = sendSites(sources, known).flatMap((s) => s.queues.map((q) => [q, s] as const));
    expect(sent.length).toBeGreaterThan(30);
    expect(sent.filter(([q]) => !ALL_QUEUES.includes(q)).map(([q, s]) => `${s.file}:${s.line} ${q}`)).toEqual([]);
  }, 60_000);

  it('declares on each queue what its handler reaches, and nothing more', () => {
    const sites = workSites(sources, known);
    expect(workProblems(sites)).toEqual([]);
    // The analysis sees the reach it should: the guard of link previews, the chat platforms, the mailer, the push
    // sender and the channel adapters.
    const reach = (queue: string) => new Set(sites.filter((s) => s.queues.includes(queue)).flatMap((s) => [...s.reaches]));
    expect(reach(QUEUES.socialLinkPreview)).toEqual(new Set(['tenant_url']));
    expect(reach(QUEUES.socialChatAlert)).toEqual(new Set(['provider:telegram', 'provider:discord']));
    expect(reach('kernel-mail-send')).toEqual(new Set(['provider:mail']));
    expect(reach(QUEUES.socialPush)).toEqual(new Set(['tenant_url']));
    expect(reach(QUEUES.socialRemove)).toEqual(new Set(['publishers']));
    expect(reach(QUEUES.extract)).toEqual(new Set(['provider:ai']));
    expect(reach(QUEUES.agentWake)).toEqual(new Set());
    expect(reach(QUEUES.signPdfSeal)).toEqual(new Set());
    expect(reach(QUEUES.signPdfSealCsc)).toEqual(new Set(['tenant_url']));
  });

  it('fails a planted queue without a declaration, an egress beyond or short of the declaration, and a bare fetch', () => {
    const planted = new Sources(
      {
        'apps/kernel/src/planted-worker.ts': `
        import { guardedFetch } from '@ludy/kernel-runtime';
        import { XRefresher, sendTelegramText } from '@ludy/channel';
        import { request } from 'node:https';
        import { QUEUES } from './jobs-schema.ts';
        import { runLinkPreviewJob } from './link-preview.ts';
        export async function startWorker(deps: WorkerDeps) {
          const boss = new PgBoss({ connectionString: deps.connectionString });
          await boss.work('kernel-undeclared', async () => {});
          await boss.work(QUEUES.retention, async () => {
            await guardedFetch('https://example.test/', { timeoutMs: 1000, maxBytes: 1000 });
          });
          const preview = (id: string) => runLinkPreviewJob({ runtime: deps.runtime }, 'org', id);
          await boss.work(QUEUES.orgExport, async ([job]) => preview(job.id));
          await boss.work(QUEUES.inbound, async () => sendTelegramText({ chatId: '1' }, 'hi'));
          await boss.work(QUEUES.mailEvent, async () => fetch('https://example.test/'));
          const mail = deps.mail;
          await boss.work(QUEUES.notify, async () => run({ ...mail }));
          await boss.work(QUEUES.socialLinkPreview, async () => {});
          await boss.work(QUEUES.portalList, async () => read({ extractor: deps.extractor }));
          const { sender } = deps.push;
          await boss.work(QUEUES.agentDispatch, async () => sender.send('x'));
          await boss.work(QUEUES.signOut, async () => new XRefresher().refresh());
          await boss.work(QUEUES.socialChatAlert, async () => sendTelegramText({ chatId: '1' }, 'hi'));
          await boss.work(QUEUES.yearArchive, async () => request('https://example.test/'));
        }`,
      },
      sources,
    );
    const problems = workProblems(workSites(planted, known, 'apps/kernel/src/planted-worker.ts'));
    const at = (line: number) => `apps/kernel/src/planted-worker.ts:${line}`;
    expect(problems).toEqual([
      `${at(9)}: queue kernel-undeclared declares no egress (QUEUE_EGRESS in apps/kernel/src/jobs-schema.ts)`,
      `${at(10)}: queue ${QUEUES.retention} reaches tenant_url but declares egress none`,
      `${at(14)}: queue ${QUEUES.orgExport} reaches tenant_url but declares egress none`,
      `${at(15)}: queue ${QUEUES.inbound} reaches provider:telegram but declares egress none`,
      `${at(16)}: the handler uses fetch() or a Node network module itself; reach the network through the egress guard or a provider adapter`,
      `${at(18)}: queue ${QUEUES.notify} reaches provider:mail but declares egress none`,
      `${at(19)}: queue ${QUEUES.socialLinkPreview} declares tenant_url but its handler does not reach it`,
      `${at(20)}: queue ${QUEUES.portalList} reaches provider:ai but declares egress none`,
      `${at(22)}: queue ${QUEUES.agentDispatch} reaches tenant_url but declares egress none`,
      `${at(23)}: queue ${QUEUES.signOut} reaches provider:channel but declares egress none`,
      `${at(24)}: queue ${QUEUES.socialChatAlert} declares provider:discord but its handler does not reach it`,
      `${at(25)}: the handler uses fetch() or a Node network module itself; reach the network through the egress guard or a provider adapter`,
    ]);
    // A WorkerDeps field nobody classified stops the analysis.
    const unknownField = new Sources({
      'apps/kernel/src/planted-worker.ts': `
        export async function startWorker(deps: WorkerDeps) {
          await boss.work('kernel-retention-purge', async () => deps.webhooks.post());
        }`,
    });
    expect(() => workSites(unknownField, known, 'apps/kernel/src/planted-worker.ts')).toThrow(/WorkerDeps field webhooks is not classified/);
  });

  it('classifies every field of WorkerDeps', () => {
    const fields: string[] = [];
    for (const node of sources.get('apps/kernel/src/worker.ts').program.body) {
      const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
      if (decl?.type === 'TSInterfaceDeclaration' && decl.id.name === 'WorkerDeps') for (const m of decl.body.body) fields.push(m.key.name);
    }
    expect(fields.length).toBeGreaterThan(20);
    expect(depsCoverage(fields, DEPS_REACH, PENDING_DEPS)).toEqual([]);
  });

  it('lets a new field be classified before it lands, only when named as pending with an issue (#1663)', () => {
    const reach = { mailer: [], 'mailer.from': [], webhooks: ['provider:webhook'] };
    // A field nobody classified fails; so does a classification of a field that is neither there nor pending.
    expect(depsCoverage(['mailer', 'blobs'], reach, {})).toEqual([
      'WorkerDeps field blobs is not classified in DEPS_REACH',
      'DEPS_REACH classifies webhooks, which WorkerDeps does not have; to land it first, name it in PENDING_DEPS with the issue that adds it',
    ]);
    // Named as pending with an issue, the classification lands first; once the field is there, the entry passes too.
    expect(depsCoverage(['mailer'], reach, { webhooks: '#1234' })).toEqual([]);
    expect(depsCoverage(['mailer', 'webhooks'], reach, { webhooks: '#1234' })).toEqual([]);
    expect(depsCoverage(['mailer'], reach, { webhooks: 'soon' })).toEqual(['PENDING_DEPS names webhooks without an issue (#<number>)']);
    // Pending never excuses the other direction: a field must still be classified.
    expect(depsCoverage(['mailer', 'webhooks'], { mailer: [] }, { webhooks: '#1234' })).toEqual(['WorkerDeps field webhooks is not classified in DEPS_REACH']);
  });

  // Walks every source file of the modules and packages/kernel, which takes about 5 s on a slow CI runner; the default 5000 ms timeout made it flaky (#3624).
  it('keeps the network out of the modules and packages/kernel, so the worker reaches it only from apps/kernel', () => {
    const files = sources.list(['modules', 'packages/kernel/src']).filter((f) => f.includes('/src/'));
    expect(files.length).toBeGreaterThan(50);
    const reaching = files.map((f) => [f, [...reachOf(sources.get(f).program, sources)]] as const).filter(([, reach]) => reach.length > 0);
    expect(reaching).toEqual([]);
    // A planted module file that checks a Telegram chat, or calls fetch through globalThis.
    const planted = new Sources({
      'modules/planted/src/a.ts': "import { checkTelegramChat, CHANNEL_PROVIDERS } from '@ludy/channel';\nexport const a = () => checkTelegramChat(CHANNEL_PROVIDERS);",
      'modules/planted/src/b.ts': "export const b = () => globalThis.fetch('https://example.test/');",
      'modules/planted/src/c.ts': "export const c = () => window['fetch']('https://example.test/');",
      'modules/planted/src/d.ts': "import { checkTelegramChat, CHANNEL_PROVIDERS } from '@ludy/channel';\nimport { guardedFetch } from '@ludy/kernel-runtime';\nimport { chatModel } from '@ludy/agent';\nexport const d = () => [checkTelegramChat(CHANNEL_PROVIDERS), guardedFetch, chatModel];",
    });
    expect([...reachOf(planted.get('modules/planted/src/a.ts').program, planted)]).toEqual(['provider:telegram']);
    expect([...reachOf(planted.get('modules/planted/src/b.ts').program, planted)]).toEqual(['raw_network']);
    expect([...reachOf(planted.get('modules/planted/src/c.ts').program, planted)]).toEqual(['raw_network']);
    expect(reachOf(planted.get('modules/planted/src/d.ts').program, planted)).toEqual(new Set(['provider:telegram', 'tenant_url', 'provider:ai']));
  }, 60_000);

  it('hands the egress guard to the adapters of the providers whose host the tenant names, and to no other', () => {
    const kernel = sources.get('apps/kernel/src/kernel.ts').text;
    const body = kernel.slice(kernel.indexOf('export function channelPublishers('), kernel.indexOf('return publishers;', kernel.indexOf('export function channelPublishers(')));
    const guarded = [...body.matchAll(/publishers\.(\w+) = new \w+\(([^;]*)\);/g)].filter((m) => (m[2] ?? '').includes('egressFetch')).map((m) => m[1]);
    expect(guarded.sort()).toEqual([...TENANT_HOSTED_PROVIDERS].sort());
  });

  // Measured (#4151): two walks of the whole source tree, about 2 s each on an idle machine, so 5 s is too close under CI load.
  // A whole-tree scan: 22 s on a CI runner in the recent runs, so the 30 s it had was no margin under load; it has the same 60 s as the first scan above (#3624, #3931).
  it('declares an external effect, at least R2, on every command whose events feed a queue with egress (plan §4.7)', () => {
    const sends = sendSites(sources, known).filter((s) => s.queues.some(hasEgress));
    // Every send of the relay to such a queue names the events that lead to it.
    expect(sends.filter((s) => s.within === 'the outbox relay' && s.events === null).map((s) => `${s.file}:${s.line}`)).toEqual([]);
    const feeds = [...new Set(sends.flatMap((s) => s.events ?? []))].sort();
    expect(feeds).toContain('social.link_preview.requested');
    expect(feeds).toContain('social.variant.remove_requested');

    // Sends outside the relay are the reviewed ones, and what decides each declares an external effect.
    const byName = new Map(all().map((c) => [c.name, c]));
    const external = (name: string) => {
      const def = byName.get(name);
      // register() already holds the declared risk at or above the derived one.
      return def?.sideEffect !== undefined && RANK[deriveRisk(def.sideEffect)] >= RANK.R2;
    };
    const found = otherSendKeys(sends, hasEgress);
    const { problems: otherSendProblems, reviewed } = otherSendCoverage(found, OTHER_SENDS, OTHER_SENDS_PENDING);
    expect(otherSendProblems).toEqual([]);
    expect(found).toEqual(Object.keys(reviewed).sort());
    const commandsOfOtherSend = (why: OtherSendWhy): readonly string[] => ('command' in why ? [why.command] : 'commands' in why ? why.commands : []);
    for (const [site, why] of Object.entries(reviewed)) {
      for (const cmd of commandsOfOtherSend(why)) expect(external(cmd), `${site}: ${cmd}`).toBe(true);
    }

    const { commands, runs, problems } = emittersOf(feeds, sources, known, ['packages/kernel/src', 'modules', 'apps/kernel/src'], dynamicRuns(all()));
    expect(problems).toEqual([]);
    expect(
      noCommandProblems(
        [...commands].filter(([, by]) => by.size === 0).map(([event]) => event),
        NO_COMMAND,
        NO_COMMAND_PENDING,
      ),
    ).toEqual([]);
    // The pending entries: not expired, written by no command, and not also listed above.
    const pendingEmitters = emittersOf(Object.keys(NO_COMMAND_PENDING), sources, known, ['packages/kernel/src', 'modules', 'apps/kernel/src'], dynamicRuns(all()));
    expect(pendingEmitters.problems).toEqual([]);
    expect(pendingProblems(NO_COMMAND_PENDING, NO_COMMAND, pendingEmitters.commands, new Date().toISOString().slice(0, 10))).toEqual([]);
    // A command that runs one of the commands that decide the other sends, at any depth, declares an external effect.
    for (const [site, why] of Object.entries(reviewed)) {
      const initial = commandsOfOtherSend(why);
      if (initial.length === 0) continue;
      const callers = new Set(initial);
      for (let grown = true; grown; ) {
        grown = false;
        for (const [caller, callees] of runs) {
          if (callers.has(caller) || ![...callees].some((c) => callers.has(c))) continue;
          callers.add(caller);
          grown = true;
        }
      }
      expect([...callers].filter((c) => !external(c)), site).toEqual([]);
    }
    // The nested runs are seen: the ones that once reached an R2 emitter from an R1 command (#1698) among them.
    expect(runs.get('kernel.inbound.receive')).toEqual(new Set(['kernel.file.ingest']));
    expect(runs.get('social.media.save_stock')).toEqual(new Set(['kernel.file.ingest']));
    expect(runs.get('social.post_comment.accept')).toContain('social.post.submit');
    for (const name of ['kernel.file.ingest', 'kernel.inbound.receive', 'social.media.save_stock']) expect(commands.get('kernel.file.ingested')?.has(name), name).toBe(true);
    expect(commands.get('social.post.submitted')?.has('social.post_comment.accept')).toBe(true);
    // Each event with the queues it feeds and their egress: 'social.post.submitted -> social-chat-alert (provider:...)'.
    const fed = (event: string) =>
      [...new Set(sends.filter((s) => s.events?.includes(event)).flatMap((s) => s.queues.filter(hasEgress)))]
        .sort()
        .map((q) => `${event} -> ${q} (${targets(queueEgress(q)).join(', ')})`);
    expect(belowR2(commands, external, fed)).toEqual(BELOW_R2);
  }, 60_000);

  it('keys OTHER_SENDS by send site and queue so a planted second send from relay or startWorker fails until listed (#4210)', () => {
    const planted = new Sources(
      {
        'apps/kernel/src/planted-sends.ts': `
        import { QUEUES } from './jobs-schema.ts';
        export async function startWorker(deps: WorkerDeps) {
          const boss = new PgBoss({ connectionString: deps.connectionString });
          const relay = async () => {
            await boss.send(QUEUES.bankFeedSync, { orgId: 'o', connectionId: 'c' });
            await boss.send(QUEUES.extract, { orgId: 'o', fileId: 'f' });
          };
          await relay();
          await boss.schedule(QUEUES.adsSync, '10 * * * *', { sweep: true });
          await boss.send(QUEUES.mcpWake, { orgId: 'o', id: 'w' });
          await boss.schedule(QUEUES.retention, '0 2 * * *', null);
        }`,
      },
      sources,
    );
    const sends: readonly SendSite[] = sendSites(planted, known, ['apps/kernel/src/planted-sends.ts']).filter((s) => s.queues.some(hasEgress));
    const found = otherSendKeys(sends, hasEgress);
    expect(found).toEqual(
      [
        otherSendKey('relay', QUEUES.bankFeedSync),
        otherSendKey('relay', QUEUES.extract),
        otherSendKey('startWorker', QUEUES.adsSync),
        otherSendKey('startWorker', QUEUES.mcpWake),
      ].sort(),
    );

    // Listing only the first queue for relay and startWorker must still fail on the planted second send from each.
    const onlyFirst: Readonly<Record<string, OtherSendWhy>> = {
      [otherSendKey('relay', QUEUES.bankFeedSync)]: { command: 'kernel.channel.connect' },
      [otherSendKey('startWorker', QUEUES.adsSync)]: { command: 'ads.account.link' },
    };
    expect(otherSendCoverage(found, onlyFirst, {}).problems).toEqual([
      `${otherSendKey('relay', QUEUES.extract)}: sends to a queue with egress outside the outbox relay without a reviewed entry in OTHER_SENDS`,
      `${otherSendKey('startWorker', QUEUES.mcpWake)}: sends to a queue with egress outside the outbox relay without a reviewed entry in OTHER_SENDS`,
    ]);

    // Once each (site, queue) pair has its own reviewed entry, coverage passes; unfound or malformed entries fail.
    const complete: Readonly<Record<string, OtherSendWhy>> = {
      ...onlyFirst,
      [otherSendKey('relay', QUEUES.extract)]: { command: 'kernel.file.ingest' },
      [otherSendKey('startWorker', QUEUES.mcpWake)]: { command: 'kernel.mcp.wake.set' },
    };
    expect(otherSendCoverage(found, complete, {}).problems).toEqual([]);
    expect(
      otherSendCoverage(found, { ...complete, [otherSendKey('relay', QUEUES.einvoiceIssue)]: { command: 'finance.einvoice.issue' } }, {}).problems,
    ).toEqual([
      `${otherSendKey('relay', QUEUES.einvoiceIssue)}: listed in OTHER_SENDS but not found in the sources; remove it or name it in OTHER_SENDS_PENDING with the issue that adds it`,
    ]);
    expect(
      otherSendCoverage(
        found,
        { ...complete, [otherSendKey('relay', QUEUES.einvoiceIssue)]: { command: 'finance.einvoice.issue' } },
        { [otherSendKey('relay', QUEUES.einvoiceIssue)]: '#9999' },
      ).problems,
    ).toEqual([]);
    expect(
      otherSendCoverage(found, complete, { [otherSendKey('relay', QUEUES.einvoiceIssue)]: 'soon' }).problems,
    ).toEqual([
      `${otherSendKey('relay', QUEUES.einvoiceIssue)}: listed in OTHER_SENDS_PENDING without a reviewed entry in OTHER_SENDS`,
      `${otherSendKey('relay', QUEUES.einvoiceIssue)}: OTHER_SENDS_PENDING names it without an issue (#<number>)`,
    ]);
    expect(
      otherSendCoverage(
        found,
        {
          ...onlyFirst,
          [otherSendKey('relay', QUEUES.extract)]: { reason: '   ' },
          [otherSendKey('startWorker', QUEUES.mcpWake)]: { commands: [] as unknown as readonly [string, ...string[]] },
        },
        {},
      ).problems,
    ).toEqual([
      `${otherSendKey('relay', QUEUES.extract)}: OTHER_SENDS entry has an empty reason`,
      `${otherSendKey('startWorker', QUEUES.mcpWake)}: OTHER_SENDS entry has an empty commands list`,
    ]);
    expect(
      otherSendCoverage(
        found,
        {
          ...onlyFirst,
          [otherSendKey('relay', QUEUES.extract)]: { command: '   ' },
          [otherSendKey('startWorker', QUEUES.mcpWake)]: { commands: ['finance.einvoice.issue', '   '] },
        },
        {},
      ).problems,
    ).toEqual([
      `${otherSendKey('relay', QUEUES.extract)}: OTHER_SENDS entry has an empty command`,
      `${otherSendKey('startWorker', QUEUES.mcpWake)}: OTHER_SENDS entry has an empty commands list`,
    ]);
  });

  it('fails a pending no-command event that expired, that a command emits, that is listed twice or has no issue or a bad date', () => {
    const pending = {
      'planted.emitted': { reason: 'a definer, #1', expires: '2026-11-14' },
      'planted.both': { reason: 'a definer, #1', expires: '2026-11-14' },
      'planted.late': { reason: 'a definer, #1', expires: '2026-11-14' },
      'planted.noissue': { reason: 'a definer', expires: '2026-11-14' },
      'planted.baddate': { reason: 'a definer, #1', expires: 'in two weeks' },
      'planted.fine': { reason: 'a definer, #1', expires: '2026-11-14' },
    };
    const emitters = new Map<string, ReadonlySet<string>>([
      ['planted.emitted', new Set(['planted.emit', 'planted.other'])],
      ['planted.fine', new Set()],
    ]);
    // On the last day it is still fine; the day after, every entry that has not been moved fails, naming its issue.
    expect(pendingProblems({ 'planted.fine': pending['planted.fine'] }, {}, emitters, '2026-11-14')).toEqual([]);
    expect(pendingProblems({ 'planted.fine': pending['planted.fine'] }, {}, emitters, '2026-11-15')).toEqual([
      'planted.fine: the pending entry expired on 2026-11-14 (a definer, #1); move it to NO_COMMAND or remove it',
    ]);
    expect(pendingProblems(pending, { 'planted.both': 'x' }, emitters, '2026-11-10')).toEqual([
      'planted.emitted: emitted by planted.emit, planted.other; NO_COMMAND_PENDING names events no command writes',
      'planted.both: listed in NO_COMMAND and NO_COMMAND_PENDING',
      'planted.noissue: the reason names no issue (#<number>)',
      'planted.baddate: the expiry date is not a yyyy-mm-dd date',
    ]);
    // The planted emitter is seen in a source the way the real ones are: a command that emits a pending event.
    const planted = new Sources({ 'modules/planted/src/a.ts': "export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx.emit('planted.emitted', {}) });" });
    const seen = emittersOf(['planted.emitted', 'planted.fine'], planted, known, ['modules/planted']);
    expect(seen.problems).toEqual([]);
    expect(pendingProblems({ 'planted.emitted': pending['planted.emitted'] }, {}, seen.commands, '2026-11-10')).toEqual([
      'planted.emitted: emitted by planted.emit; NO_COMMAND_PENDING names events no command writes',
    ]);
  });

  it('counts a fed pending event like one in NO_COMMAND, and keeps NO_COMMAND an exact match of what is fed', () => {
    const pending = { 'planted.pending': { reason: 'a definer, #1', expires: '2026-11-14' } };
    // Fed or not yet fed, a pending entry is fine.
    expect(noCommandProblems(['planted.listed', 'planted.pending'], { 'planted.listed': 'x' }, pending)).toEqual([]);
    expect(noCommandProblems(['planted.listed'], { 'planted.listed': 'x' }, pending)).toEqual([]);
    // A fed event no command emits and nobody lists fails; so does a NO_COMMAND entry nothing feeds.
    expect(noCommandProblems(['planted.listed', 'planted.stray'], { 'planted.listed': 'x' }, pending)).toEqual([
      'planted.stray: feeds a queue with egress and no command emits it; list it in NO_COMMAND with its reason',
    ]);
    expect(noCommandProblems(['planted.pending'], { 'planted.listed': 'x' }, pending)).toEqual([
      'planted.listed: listed in NO_COMMAND but no queue with egress is fed by it without a command',
    ]);
  });

  // Measured (#4151): about 2 s on an idle machine, so the 5 s default is too close under CI load.
  // A whole-tree scan: 6 to 7 s on a CI runner in the recent runs; it has the same 60 s as the first scan above (#3624, #3931).
  it('follows nested runs to the command that runs them, and fails a planted R1 command that runs an emitter (#1698)', () => {
    const planted = new Sources({
      'modules/planted/src/a.ts': `
        const NAMES = { a: 'planted.emit' } as const;
        export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx.emit('planted.fed', {}) });
        export const outer = defineCommand({ sideEffect: 'none', name: 'planted.outer', risk: 'R1', handler: async (ctx) => ctx.run('planted.emit', {}) });
        export const twice = defineCommand({ sideEffect: 'none', name: 'planted.twice', risk: 'R1', handler: async (ctx) => ctx.tryRun('planted.outer', {}, { recover: () => true }) });
        export const table = defineCommand({ sideEffect: 'none', name: 'planted.table', risk: 'R1', handler: async (ctx, input) => ctx.run(NAMES[input.k], {}) });
        function nest(ctx, name) {
          return ctx.run(name, {});
        }
        export const helper = defineCommand({ sideEffect: 'none', name: 'planted.helper', risk: 'R1', handler: async (ctx) => nest(ctx, 'planted.emit') });
        function make(name, inner) {
          return defineCommand({ sideEffect: 'none', name, risk: 'R1', handler: async (ctx) => ctx.run(inner, {}) });
        }
        export const made = make('planted.made', 'planted.emit');
        export const quiet = defineCommand({ sideEffect: 'none', name: 'planted.quiet', risk: 'R1', handler: async (ctx) => ctx.run('planted.other', {}) });
        export const dynamic = defineCommand({ sideEffect: 'none', name: 'planted.dynamic', risk: 'R1', handler: async (ctx, input) => ctx.run(input.name, {}) });
        export const renamed = defineCommand({ sideEffect: 'none', name: 'planted.renamed', risk: 'R1', handler: async (c) => c.run('planted.emit', {}) });
        export const arrow = defineCommand({ sideEffect: 'none', name: 'planted.arrow', risk: 'R1', handler: async (ctx) => { const go = (name) => ctx.tryRun(name, {}, {}); return go('planted.emit'); } });
        export const pulled = defineCommand({ sideEffect: 'none', name: 'planted.pulled', risk: 'R1', handler: async (ctx) => { const { run } = ctx; return run('planted.emit', {}); } });
        export function nestOut(ctx) {
          return ctx.run('planted.emit', {});
        }
        function listed(ctx, name) {
          return ctx.run(name, {});
        }
        export { listed };`,
      'modules/planted/src/b.ts': `
        import { nestOut as n, listed as l } from './a.ts';
        export const aliased = defineCommand({ sideEffect: 'none', name: 'planted.aliased', risk: 'R1', handler: async (ctx) => n(ctx) });
        export const far = defineCommand({ sideEffect: 'none', name: 'planted.far', risk: 'R1', handler: async (ctx) => l(ctx, 'planted.other') });
        function pass(ctx, input) {
          return ctx.run(input.name, {});
        }
        export const one = defineCommand({ sideEffect: 'none', name: 'planted.one', risk: 'R1', handler: async (ctx, input) => pass(ctx, input) });
        export const two = defineCommand({ sideEffect: 'none', name: 'planted.two', risk: 'R1', handler: async (ctx, input) => pass(ctx, input) });`,
    });
    const external = (name: string) => name === 'planted.emit';
    const fed = (event: string) => [`${event} -> planted-queue (provider:planted)`];
    const route = ['planted.fed -> planted-queue (provider:planted)'];
    const reached = ['planted.aliased', 'planted.arrow', 'planted.helper', 'planted.made', 'planted.outer', 'planted.renamed', 'planted.table', 'planted.twice'];
    // What the test cannot read it says, and does not guess: a run whose command it cannot read, a parameter of an
    // exported function (called from anywhere), a run taken off its context.
    const blind = emittersOf(['planted.fed'], planted, known, ['modules/planted']);
    expect(blind.problems).toEqual([
      "modules/planted/src/a.ts:16: a nested run whose command the test cannot read (planted.dynamic: input.name); name the commands it may run in the test's dynamic runs",
      'modules/planted/src/a.ts:19: run destructured from its context; call it on the context',
      "modules/planted/src/a.ts:24: a nested run whose command the test cannot read (planted.far: name); name the commands it may run in the test's dynamic runs",
      "modules/planted/src/b.ts:6: a nested run whose command the test cannot read (planted.one: input.name); name the commands it may run in the test's dynamic runs",
      "modules/planted/src/b.ts:6: a nested run whose command the test cannot read (planted.two: input.name); name the commands it may run in the test's dynamic runs",
    ]);
    expect(belowR2(blind.commands, external, fed)).toEqual(Object.fromEntries(reached.map((name) => [name, route])));
    // Told what a dynamic run may run, it follows it for each command it is named for: the helper's other caller stays
    // a problem. A stale entry is a problem too.
    const told = emittersOf(['planted.fed'], planted, known, ['modules/planted'], {
      'planted.dynamic: input.name': ['planted.twice'],
      'planted.one: input.name': ['planted.emit'],
      'planted.gone: x': ['planted.emit'],
    });
    expect(told.problems).toEqual([blind.problems[1], blind.problems[2], blind.problems[4], 'the dynamic run planted.gone: x is no longer in the sources']);
    expect(Object.keys(belowR2(told.commands, external, fed)).sort()).toEqual([...reached, 'planted.dynamic', 'planted.one'].sort());
    // A call listed as not a command's run that is no longer there, under the scanned directories, is a problem.
    expect(emittersOf([], new Sources({ 'apps/kernel/src/stream.ts': 'export {};' }, sources), known, ['apps/kernel/src']).problems).toEqual([
      'apps/kernel/src/stream.ts: gate.run is no longer in the sources (NOT_RUNS)',
    ]);
  }, 60_000);

  // A whole-tree scan: 34 s on a CI runner in the recent runs (it timed out at 30 s on loaded runners); it has the same 60 s as the first scan above (#3624, #3931).
  it('catches computed string-literal runs, computed destructuring, taken-as-a-value reads, and non-literal computed context accesses (#2181)', () => {
    const planted = new Sources({
      'modules/planted/src/computed.ts': [
        "import type { CommandContext, Runtime } from '@ludy/kernel-runtime';",
        "export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx['emit']('planted.fed', {}) });",
        "export const computedRun = defineCommand({ sideEffect: 'none', name: 'planted.computed_run', risk: 'R1', handler: async (ctx) => ctx['run']('planted.emit', {}) });",
        "export const computedTry = defineCommand({ sideEffect: 'none', name: 'planted.computed_try', risk: 'R1', handler: async (ctx) => ctx[`tryRun`]('planted.computed_run', {}, { recover: () => true }) });",
        "export const computedTemplate = defineCommand({ sideEffect: 'none', name: 'planted.computed_tpl', risk: 'R1', handler: async (ctx) => ctx[`run`]('planted.emit', {}) });",
        "export const unknownReceiver = defineCommand({ sideEffect: 'none', name: 'planted.unknown_recv', risk: 'R1', handler: async () => getRunner()['run']('planted.emit', {}) });",
        "export const takenValue = defineCommand({ sideEffect: 'none', name: 'planted.taken', risk: 'R1', handler: async (ctx) => { const go = ctx['run']; return go('planted.emit', {}); } });",
        "export const destructuredLiteral = defineCommand({ sideEffect: 'none', name: 'planted.destr_lit', risk: 'R1', handler: async (ctx) => { const { ['run']: r, [`tryRun`]: tr } = ctx; return [r, tr]; } });",
        "export const dynamicAccess = defineCommand({ sideEffect: 'none', name: 'planted.dyn_ctx', risk: 'R1', handler: async (ctx) => { const m = 'run'; const alias = ctx; return [ctx[m]('planted.emit', {}), alias[m]('planted.emit', {})]; } });",
        "export const dynamicDestr = defineCommand({ sideEffect: 'none', name: 'planted.dyn_destr', risk: 'R1', handler: async (ctx) => { const m = 'run'; const { [m]: go } = ctx; return go('planted.emit', {}); } });",
        "export const paramDestr = defineCommand({ sideEffect: 'none', name: 'planted.param_destr', risk: 'R1', handler: async ({ [keyName]: go }) => go('planted.emit', {}) });",
        "function typedHelper(c: CommandContext, m: string) { return c[m]('planted.emit', {}); }",
        "export const viaTypedHelper = defineCommand({ sideEffect: 'none', name: 'planted.typed_helper', risk: 'R1', handler: async (ctx) => typedHelper(ctx, 'run') });",
        "function untypedHelper(c, m) { return c[m]('planted.emit', {}); }",
        "export const viaUntypedHelper = defineCommand({ sideEffect: 'none', name: 'planted.untyped_helper', risk: 'R1', handler: async (ctx) => untypedHelper(ctx, 'run') });",
        "export async function workerLike(deps: WorkerDeps, r: Runtime, m: string) { const { runtime } = deps; return [deps.runtime[m]('x', {}), runtime[m]('x', {}), r[m]('x', {})]; }",
        '// Safe non-runtime computed accesses and non-run context reads must not trigger false positives.',
        "const table: Record<string, string> = { a: '1' };",
        "export const safe = defineCommand({ sideEffect: 'none', name: 'planted.safe', risk: 'R1', handler: async (ctx, input: { k: string }) => [ctx['trx'], table[input.k]] });",
      ].join('\n'),
    });
    const external = (name: string) => name === 'planted.emit';
    const fed = (event: string) => [`${event} -> planted-queue (provider:planted)`];
    const route = ['planted.fed -> planted-queue (provider:planted)'];
    const result = emittersOf(['planted.fed'], planted, known, ['modules/planted']);
    const at = (line: number) => `modules/planted/src/computed.ts:${line}`;
    expect(result.problems).toEqual([
      `${at(7)}: ctx['run'] is taken as a value; call it on the context`,
      `${at(8)}: run destructured from its context; call it on the context`,
      `${at(8)}: tryRun destructured from its context; call it on the context`,
      `${at(9)}: computed member access ctx[m] on a command or runtime context`,
      `${at(9)}: computed member access alias[m] on a command or runtime context`,
      `${at(10)}: computed destructuring [m]: go on a command or runtime context`,
      `${at(11)}: computed destructuring [keyName]: go on a command or runtime context`,
      `${at(12)}: computed member access c[m] on a command or runtime context`,
      `${at(14)}: computed member access c[m] on a command or runtime context`,
      `${at(16)}: computed member access deps.runtime[m] on a command or runtime context`,
      `${at(16)}: computed member access runtime[m] on a command or runtime context`,
      `${at(16)}: computed member access r[m] on a command or runtime context`,
    ]);
    expect(belowR2(result.commands, external, fed)).toEqual(
      Object.fromEntries(['planted.computed_run', 'planted.computed_tpl', 'planted.computed_try', 'planted.unknown_recv'].map((name) => [name, route])),
    );
    // Only store.run passes NOT_RUNS now; computed store['run'] and missing calls both fail.
    expect(emittersOf([], new Sources({ 'apps/kernel/src/log.ts': 'store.run({}, () => {});' }, sources), known, ['apps/kernel/src']).problems).toEqual([]);
    expect(emittersOf([], new Sources({ 'apps/kernel/src/log.ts': "store['run']({}, () => {});" }, sources), known, ['apps/kernel/src']).problems).toEqual([
      "nested run of {}: apps/kernel/src/log.ts:1 is in no command and no named function",
      'apps/kernel/src/log.ts: store.run is no longer in the sources (NOT_RUNS)',
    ]);
    expect(emittersOf([], new Sources({ 'apps/kernel/src/log.ts': 'export {};' }, sources), known, ['apps/kernel/src']).problems).toEqual([
      'apps/kernel/src/log.ts: store.run is no longer in the sources (NOT_RUNS)',
    ]);
  }, 60_000);

  it('catches SequenceExpression, ObjectPattern helpers, unknown/qualified params, rest spread, and reassigned aliases (#2181)', () => {
    const planted = new Sources({
      'modules/planted/src/evasion.ts': [
        "import type * as rt from '@ludy/kernel-runtime';",
        "export const seqEmit = defineCommand({ sideEffect: 'none', name: 'planted.seq_emit', risk: 'R1', handler: async (ctx) => (0, ctx['emit'])('planted.fed', {}) });",
        "export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx.emit('planted.fed', {}) });",
        "export const seqRun = defineCommand({ sideEffect: 'none', name: 'planted.seq_run', risk: 'R1', handler: async (ctx) => (0, ctx['run'])('planted.emit', {}) });",
        "export const seqComputed = defineCommand({ sideEffect: 'none', name: 'planted.seq_computed', risk: 'R1', handler: async (ctx) => { const k = 'run'; const { [k]: go } = (0, ctx); return [(0, ctx)[k]('planted.emit', {}), go('planted.emit', {})]; } });",
        "function untypedPatternHelper({ [m]: go }, m) { return go('planted.emit', {}); }",
        "const invokePattern = ({ [k]: go }) => go('planted.emit', {});",
        "function unknownHelper(c: unknown, m: string) { return (c as any)[m]('planted.emit', {}); }",
        "export function qualifiedHelper(c: rt.CommandContext, m: string) { return c[m]('planted.emit', {}); }",
        "export const viaHelpers = defineCommand({ sideEffect: 'none', name: 'planted.helpers', risk: 'R1', handler: async (ctx) => [untypedPatternHelper(ctx, 'run'), invokePattern(ctx), unknownHelper(ctx, 'run')] });",
        "export const restCopy = defineCommand({ sideEffect: 'none', name: 'planted.rest_copy', risk: 'R1', handler: async (ctx) => { const { ...copy } = ctx; const k = 'run'; return (copy as any)[k]('planted.emit', {}); } });",
        "export const reassignedAlias = defineCommand({ sideEffect: 'none', name: 'planted.let_alias', risk: 'R1', handler: async (ctx) => { let alias: unknown; alias = ctx; const k = 'run'; return (alias as any)[k]('planted.emit', {}); } });",
        '// Annotated non-context helper must still pass with zero false positives.',
        'function readMap(rec: Record<string, string>, k: string) { return rec[k]; }',
        "export const safe = defineCommand({ sideEffect: 'none', name: 'planted.safe', risk: 'R1', handler: async () => readMap({ a: '1' }, 'a') });",
      ].join('\n'),
    });
    const external = (name: string) => name === 'planted.emit';
    const fed = (event: string) => [`${event} -> planted-queue (provider:planted)`];
    const route = ['planted.fed -> planted-queue (provider:planted)'];
    const result = emittersOf(['planted.fed'], planted, known, ['modules/planted']);
    const at = (line: number) => `modules/planted/src/evasion.ts:${line}`;
    expect(result.problems).toEqual([
      `${at(4)}: ctx['run'] is taken as a value; call it on the context`,
      `${at(5)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(5)}: computed member access (0, ctx)[k] on a command or runtime context`,
      `${at(6)}: computed destructuring [m]: go on a command or runtime context`,
      `${at(7)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(8)}: computed member access (c as any)[m] on a command or runtime context`,
      `${at(9)}: computed member access c[m] on a command or runtime context`,
      `${at(11)}: computed member access (copy as any)[k] on a command or runtime context`,
      `${at(12)}: computed member access (alias as any)[k] on a command or runtime context`,
    ]);
    expect(belowR2(result.commands, external, fed)).toEqual(Object.fromEntries(['planted.seq_emit', 'planted.seq_run'].map((name) => [name, route])));
  }, 30_000);

  it('handles multi-binding destructuring sibling order, typed destructuring, and logical assignments (#2181)', () => {
    const planted = new Sources({
      'modules/planted/src/siblings.ts': [
        "import type { CommandContext } from '@ludy/kernel-runtime';",
        "export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx.emit('planted.fed', {}) });",
        "function unknownHelper(c: unknown, m: string) { return (c as any)[m]('planted.emit', {}); }",
        "export const siblingRest = defineCommand({ sideEffect: 'none', name: 'planted.sibling_rest', risk: 'R1', handler: async (ctx) => { const { trx, ...copy } = ctx; return [unknownHelper(trx, 'a'), unknownHelper(copy, 'run')]; } });",
        "export const siblingAlias = defineCommand({ sideEffect: 'none', name: 'planted.sibling_alias', risk: 'R1', handler: async (ctx) => { const { trx, ...copy } = ctx; let alias: unknown = trx; alias = copy; const k = 'run'; return (alias as any)[k]('planted.emit', {}); } });",
        "export const logicalAssign = defineCommand({ sideEffect: 'none', name: 'planted.logical_assign', risk: 'R1', handler: async (ctx) => { let alias: unknown; alias ??= ctx; const k = 'run'; return (alias as any)[k]('planted.emit', {}); } });",
        '// Typed destructuring of a non-context property must not false-positive.',
        "export const typedDestrSafe = defineCommand({ sideEffect: 'none', name: 'planted.typed_destr_safe', risk: 'R1', handler: async (ctx) => { const { trx }: CommandContext = ctx; const k = 'x'; return (trx as any)[k]; } });",
        "export const logicalAssignLeft = defineCommand({ sideEffect: 'none', name: 'planted.logical_assign_left', risk: 'R1', handler: async (ctx, input: { o: Record<string, any> }) => { let alias: unknown = ctx; const k = 'run'; return ((alias ??= input.o) as any)[k]('planted.emit', {}); } });",
        "export const reflectSeq = defineCommand({ sideEffect: 'none', name: 'planted.reflect_seq', risk: 'R1', handler: async (ctx) => { const k = 'run'; return (0, Reflect.get)(ctx, k)('planted.emit', {}); } });",
      ].join('\n'),
    });
    const result = emittersOf(['planted.fed'], planted, known, ['modules/planted']);
    const at = (line: number) => `modules/planted/src/siblings.ts:${line}`;
    expect(result.problems).toEqual([
      `${at(3)}: computed member access (c as any)[m] on a command or runtime context`,
      `${at(5)}: computed member access (alias as any)[k] on a command or runtime context`,
      `${at(6)}: computed member access (alias as any)[k] on a command or runtime context`,
      `${at(9)}: computed member access ((alias ??= input.o) as any)[k] on a command or runtime context`,
      `${at(10)}: Reflect.get on a command or runtime context`,
    ]);
  }, 30_000);

  it('catches parameter destructuring, nested patterns, spread/assign copies, wrappers, default/IIFE params, and Reflect.get without false positives (#2181)', () => {
    const planted = new Sources({
      'modules/planted/src/r4.ts': [
        "import type { CommandContext } from '@ludy/kernel-runtime';",
        "export const emitter = defineCommand({ name: 'planted.emit', risk: 'R2', sideEffect: 'external', handler: async (ctx) => ctx.emit('planted.fed', {}) });",
        "function restParam({ ...copy }, m) { return (copy as any)[m]('planted.emit', {}); }",
        "export function typedRestParam({ ...copy }: CommandContext, m: string) { return (copy as any)[m]('planted.emit', {}); }",
        "export function depsRuntimeParam({ runtime }: WorkerDeps, m: string) { return runtime[m]('x', {}); }",
        "export function depsNestedRuntime({ runtime: { [k]: go } }: WorkerDeps, k: string) { return go('x', {}); }",
        "export async function depsNestedVar(deps: WorkerDeps, k: string) { const { runtime: { [k]: go } = deps.runtime } = deps; return go('x', {}); }",
        "export const typedPatternVar = defineCommand({ sideEffect: 'none', name: 'planted.typed_pat', risk: 'R1', handler: async () => { const k = 'run'; const { [k]: go }: CommandContext = getCtx(); return go('planted.emit', {}); } });",
        "export const nestedRestDestructure = defineCommand({ sideEffect: 'none', name: 'planted.nested_rest_pat', risk: 'R1', handler: async (ctx) => { const k = 'run'; const { ...copy } = ctx; const { [k]: go } = copy; return go('planted.emit', {}); } });",
        "export const spreadAndAssign = defineCommand({ sideEffect: 'none', name: 'planted.spread_assign', risk: 'R1', handler: async (ctx) => { const k = 'run'; const a = { ...ctx }; const b = Object.assign({}, ctx); return [(a as any)[k]('planted.emit', {}), ({ ...ctx } as any)[k]('planted.emit', {}), (b as any)[k]('planted.emit', {})]; } });",
        "export const wrappers = defineCommand({ sideEffect: 'none', name: 'planted.wrappers', risk: 'R1', handler: async (ctx, input: { f: boolean; o: Record<string, any> }) => { const k = 'run'; const c1 = input.f ? ctx : input.o; const c2 = input.o || ctx; const c3 = await ctx; return [(c1 as any)[k]('planted.emit', {}), (c2 as any)[k]('planted.emit', {}), (c3 as any)[k]('planted.emit', {})]; } });",
        "export const letDestrAndRestAssign = defineCommand({ sideEffect: 'none', name: 'planted.let_destr', risk: 'R1', handler: async (ctx, input: { o: Record<string, any> }) => { const k = 'run'; let { a } = input.o; a = ctx; let b: unknown; ({ ...b } = ctx); let { trx, ...restCopy } = ctx; trx = restCopy; return [(a as any)[k]('planted.emit', {}), (b as any)[k]('planted.emit', {}), (trx as any)[k]('planted.emit', {})]; } });",
        "export const defIifeReflect = defineCommand({ sideEffect: 'none', name: 'planted.def_iife_reflect', risk: 'R1', handler: async (ctx) => { const k = 'run'; function defParam(c = ctx, m: string) { return (c as any)[m]('planted.emit', {}); } return [restParam(ctx, k), defParam(undefined, k), ((c) => (c as any)[k]('planted.emit', {}))(ctx), Reflect.get(ctx, k)('planted.emit', {})]; } });",
        "// Negative controls: && right-hand non-context, typed non-context destructuring, WorkerDeps non-runtime field, and Reflect.get('trx').",
        'export function safeWorker({ connectionString }: WorkerDeps, k: string) { return (connectionString as any)[k]; }',
        "export const safe = defineCommand({ sideEffect: 'none', name: 'planted.safe', risk: 'R1', handler: async (ctx, input: { k: string; o: Record<string, any> }) => { const guarded = ctx && input.o; const { trx }: CommandContext = ctx; return [guarded[input.k], (trx as any)[input.k], Reflect.get(ctx, 'trx')]; } });",
      ].join('\n'),
    });
    const result = emittersOf(['planted.fed'], planted, known, ['modules/planted']);
    const at = (line: number) => `modules/planted/src/r4.ts:${line}`;
    expect(result.problems).toEqual([
      `${at(3)}: computed member access (copy as any)[m] on a command or runtime context`,
      `${at(4)}: computed member access (copy as any)[m] on a command or runtime context`,
      `${at(5)}: computed member access runtime[m] on a command or runtime context`,
      `${at(6)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(7)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(8)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(9)}: computed destructuring [k]: go on a command or runtime context`,
      `${at(10)}: computed member access (a as any)[k] on a command or runtime context`,
      `${at(10)}: computed member access ({ ...ctx } as any)[k] on a command or runtime context`,
      `${at(10)}: computed member access (b as any)[k] on a command or runtime context`,
      `${at(11)}: computed member access (c1 as any)[k] on a command or runtime context`,
      `${at(11)}: computed member access (c2 as any)[k] on a command or runtime context`,
      `${at(11)}: computed member access (c3 as any)[k] on a command or runtime context`,
      `${at(12)}: computed member access (a as any)[k] on a command or runtime context`,
      `${at(12)}: computed member access (b as any)[k] on a command or runtime context`,
      `${at(12)}: computed member access (trx as any)[k] on a command or runtime context`,
      `${at(13)}: computed member access (c as any)[m] on a command or runtime context`,
      `${at(13)}: computed member access (c as any)[k] on a command or runtime context`,
      `${at(13)}: Reflect.get on a command or runtime context`,
    ]);
  }, 30_000);
});
