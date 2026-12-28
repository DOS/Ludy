// The pg-boss schema (`ludy_jobs`) is committed SQL like every other schema (plan principle 4, External-tenant
// gate T6). `pnpm db:vendor:pgboss` renders pg-boss's own plans into a migration; no code path runs pg-boss with
// `migrate: true`. The worker starts pg-boss with `migrate: false`, which refuses any other schema version, and
// /readyz compares the database's version with the one the pinned pg-boss expects.
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getConstructionPlans, getMigrationPlans } from 'pg-boss';
import { CHANNEL_PROVIDERS } from '@ludy/channel';

export const JOB_SCHEMA = 'ludy_jobs';

// Created by the migration that vendors the schema. A new queue, or a new policy, needs a new migration; a new queue
// names QUEUES.deadLetter as its dead letter queue there ('{"policy":"standard","deadLetter":"kernel-job.dlq"}', #1720).
export const QUEUES = {
  extract: 'finance-file-extract',
  inbound: 'kernel-inbound-email',
  signOut: 'kernel-session-signout',
  orgExport: 'kernel-org-export',
  retention: 'kernel-retention-purge',
  agentDispatch: 'kernel-agent-dispatch',
  agentWake: 'kernel-agent-wake',
  agentSweep: 'kernel-agent-sweep',
  // Created by the agent proposals migration (20261019180000).
  agentProposal: 'kernel-agent-proposal',
  // Created by the portal invoice list migration (20261020060000).
  portalList: 'finance-portal-list',
  // Created by the MISA catalog async sync migration (20270612230000, #13538).
  misaCatalogSync: 'finance-misa-catalog-sync',
  // Created by the mail events migration (20261021100000).
  mailEvent: 'kernel-mail-event',
  // Created by the Social link preview migration (20261021150000).
  socialLinkPreview: 'social-link-preview',
  // Created by the Social channel option migration (20261029060000).
  socialChannelOption: 'social-channel-option',
  // Created by the channel real avatar migration (20270526100000): refreshes page/profile avatars for connected channels (#9013).
  socialChannelAvatar: 'social-channel-avatar',
  // Created by the Social notifications migration (20261021140000).
  socialNotify: 'social-notify',
  // Created by the Social remove migration (20261023141000).
  socialRemove: 'social-remove',
  // Created by the Social edit published migration (20261029175000).
  socialEdit: 'social-edit',
  // Created by the Social push subscription migration (20261029215000).
  socialPush: 'social-push',
  // Created by the generic push subscription migration (20270317160000): the push job of a kernel notification (#3736).
  kernelPush: 'kernel-push',
  // Created by the native push migration (20270329020000): mobile native push job of a kernel notification (#4883).
  nativePush: 'kernel-native-push',
  // Created by the team chat alert migration (20261023143000).
  socialChatAlert: 'social-chat-alert',
  // Created by the WORM archive migration (20261023230000).
  archiveWrite: 'kernel-archive-write',
  archiveVerify: 'kernel-archive-verify',
  // Created by the kernel notifications migration (20261025030000).
  notify: 'kernel-notify',
  // Created by the fiscal year archive migration (20261025230000).
  yearArchive: 'finance-year-archive',
  // Created by the crm bookings migration (20261031020000).
  crmBooking: 'crm-booking',
  // Created by the crm booking manage migration (20261031250000).
  crmBookingRemind: 'crm-booking-remind',
  // Created by the booking deposits migration (20270607090000, #12388): every 5 minutes releases expired pending deposit holds.
  crmBookingDepositExpire: 'crm-booking-deposit-expire',
  // Created by the Zalo ZNS booking reminders migration (20270508190000): sends one fixed Zalo-approved ZNS booking reminder or order notice template (#6829, #8178).
  crmBookingZnsRemind: 'crm-booking-zns-remind',
  // Created by the Zalo ZNS order notices migration (20270517060000): zero-egress evaluator that runs crm.order.zns_auto_queue (R2 external) from R1 order/shipment events (#8178).
  crmOrderZnsAuto: 'crm-order-zns-auto',
  // Created by the stale queued ZNS migration (20270522000000): settles Zalo ZNS booking reminders and order notices that stayed queued past their timeout as unknown (#8201, #8428).
  crmZnsStale: 'crm-zns-stale',
  // Created by the WhatsApp outbound templates migration (20270601180000, #9795): sends one fixed approved WhatsApp Business template message and sweeps stale queued sends.
  crmWhatsAppTemplateSend: 'crm-whatsapp-template-send',
  crmWhatsAppTemplateStale: 'crm-whatsapp-template-stale',
  // Created by the shipping migrations (20270509030000, 20270516040000, 20270525040000, 20270606200000): quotes shipping fees, creates/cancels shipments, tests carrier connections, polls tracking status, and settles stale quoting/queued shipments (#6823, #8176, #8428, #12305).
  crmOrderShipmentQuote: 'crm-order-shipment-quote',
  crmOrderShipmentCreate: 'crm-order-shipment-create',
  crmOrderShipmentCancel: 'crm-order-shipment-cancel',
  crmShippingCarrierTest: 'crm-shipping-carrier-test',
  crmOrderShipmentTrack: 'crm-order-shipment-track',
  crmOrderShipmentStale: 'crm-order-shipment-stale',
  // Created by the live calendar check migration (20261113090000): a visitor's booking request or manage ask, decided after the
  // slot is checked live at the hosts' connected calendars (#2139).
  crmBookingLive: 'crm-booking-live',
  // Created by the booking Meet migration (crove_crm_booking_meet): the delayed job that settles a booking whose Google Meet is still pending (C7, #1375).
  crmBookingMeet: 'crm-booking-meet',
  // Created by the contact import expiry migration (20261116100000): the daily sweep of staged import rows past 7 days.
  crmImportExpire: 'crm-import-expire',
  // Created by the stale-deal next step migration (20261120110000): the daily rule that raises a next step for a stale open deal (#2381).
  crmDealStale: 'crm-deal-stale',
  // Created by the booking prep migration (20270426100000): the sweep every 15 minutes that prepares Dy's brief before a customer booking (#6512).
  crmBookingPrep: 'crm-booking-prep',
  // Created by the Dy action bundle migration (#9313): zero-egress deterministic event evaluator and AI bundle generator.
  crmDyBundleEval: 'crm-dy-bundle-eval',
  crmDyBundleGenerate: 'crm-dy-bundle-generate',
  // Created by the 2-way sales rep mailbox sync migration (20270610110000, #13111): Gmail/Microsoft 365 delta sync & reply delivery, and metered Dy next-step/commitment extraction.
  crmRepMailboxSync: 'crm-rep-mailbox-sync',
  crmRepMailboxExtract: 'crm-rep-mailbox-extract',
  // Created by the batch company enrichment migration (20270530130000, #9546).
  crmEnrichmentBatchSweep: 'crm-enrichment-batch-sweep',
  crmEnrichmentBatchScan: 'crm-enrichment-batch-scan',
  // Created by the CRM recurring retainers migration (20270606210000, #12304): daily auto-renewal sweep opening renewal deals and Dy renewal quote/check-in proposals.
  crmRetainerRenewal: 'crm-retainer-renewal',
  // Created by the period balance migration (20261101160000).
  periodBalanceVerify: 'finance-period-balance-verify',
  // Created by the recurring sales invoices migration (20270602070000, #10100): daily 07:00 VN sweep creating unissued draft sales e-invoices.
  financeRecurringSales: 'finance-recurring-sales',
  // Created by the notes core migration (20261103130000).
  notesMemberPurge: 'notes-member-purge',
  notesTrash: 'notes-trash',
  // Created by the notes reminders migration (20261103210000).
  notesRemind: 'notes-reminders',
  // Created by the notes attachments migration (20270126190000): extracts text from PDF/DOCX/UTF-8 note attachments in crove-extract (#3561).
  notesAttachmentExtract: 'notes-attachment-extract',
  // Created by the notes to-do ICS feed migration (20270507140000): immediately revokes a member's to-do ICS feed on removal or viewer downgrade (#6752).
  notesTodoFeedRevoke: 'notes-todo-feed-revoke',
  // Created by the member Vy sweeps migration (20261212100000): the daily expiry of results and purge of a former member's Vy data (#2822).
  memberVySweep: 'kernel-member-vy-sweep',
  // Created by the coworker provisioning migration (20270513000000): the sweep, every 5 minutes, that makes an org's default Vy at the agent gateway and ends a disabled one (#7278).
  coworkerProvisionSweep: 'kernel-coworker-provision-sweep',
  // Created by the kernel member Vy stale-run sweep migration (20270410140000): the sweep, every 5 minutes, that closes expired member-Vy runs (#2906, #5817, #5822).
  memberVyRunsSweep: 'kernel-member-vy-runs-sweep',
  // Created by the wake-up delivery migration (20261224000000): one delivery of an MCP grant's wake-up webhook, and the sweep that hands deliveries over (ADR-0051 decision 4, #3024).
  mcpWake: 'kernel-mcp-wake',
  mcpWakeSweep: 'kernel-mcp-wake-sweep',
  // Created by the member minutes webhook migration (20270101060000): one delivery of a member's minutes webhook, and the sweep that hands deliveries over (meetings integrations A6, #3164).
  meetingHook: 'kernel-meeting-hook',
  meetingHookSweep: 'kernel-meeting-hook-sweep',
  // Created by the series nudge migration (20270107120000): the sweep, every 5 minutes, of the nudges about open items before the next meeting of a series (#3542).
  meetingsSeriesNudge: 'meetings-series-nudge',
  // Created by the morning notice migration (20270120110000): the sweep, every 5 minutes, of the opt-in notices of the day's meetings (a count and a link, never a title; #3955).
  meetingsMorning: 'meetings-morning',
  // Created by the weekly notice migration (20270327100000): the sweep, every 5 minutes, of the opt-in Monday notices of the week's meetings (counts and a link, never a title; #4967).
  meetingsWeekly: 'meetings-weekly',
  // Created by the daily morning brief migration (20270331050000): the sweep, every 5 minutes, of member-Vy daily prep lines for members opted into morning brief lines (#5073).
  meetingsBriefDaily: 'meetings-brief-daily',
  // Meeting platform recordings (meetings integrations C1, #3173): one download of a recording the member chose to import, and the sweep that hands them over, lists suggestions and expires.
  meetingsImport: 'kernel-meeting-import',
  meetingsImportSweep: 'kernel-meeting-import-sweep',
  // Created by the meetings transcription migration (20261202000000): one run of the recorder's Vy transcribing a meeting (#2578, M4b).
  // Created by the minutes channels migration (20270101090000): one post of approved minutes to a Slack or Teams channel, and the sweep that hands posts over (meetings integrations B4, #3168).
  meetingChat: 'kernel-meeting-chat',
  meetingChatSweep: 'kernel-meeting-chat-sweep',
  meetingsTranscribe: 'meetings-transcribe',
  meetingsLiveNotes: 'meetings-live-notes',
  // Created by the transcript extract queue migration (20270514010000): the worker-side crove-extract read of a .docx transcript a member uploaded (#7688, gate T12).
  meetingsTranscriptExtract: 'meetings-transcript-extract',
  // Created by the closing dossier queue migration (20270613010100): dedicated interactive queue for Closing Dossier PDF rendering (#13539).
  closingDossierPdf: 'finance-closing-dossier-pdf',
  // Created by the bank feed sync migration (20261108100000): a bank feed connection's sync (ADR-0039, #2044).
  bankFeedSync: 'finance-bank-feed-sync',
  // Created by the supplier disbursement migration (20270609100000): isolated Tingee Chi ho dispatch and status reconciliation (Wave 26-1, #12946).
  financeDisbursementDispatch: 'finance-disbursement-dispatch',
  financeDisbursementReconcile: 'finance-disbursement-reconcile',
  // Created by the Tingee live payment collection migration (20270608160000, #12908): worker-only Tingee link/VA create & close dispatch (ADR-0025).
  paymentCollectionDispatch: 'finance-payment-collection-dispatch',
  // Created by the e-invoice job migration (crove_finance_einvoice_job): one draft's issue, status question or evidence step (#2502).
  einvoiceIssue: 'finance-einvoice-issue',
  // Created by the marketplace poll migration (crove_finance_marketplace_poll): one marketplace connection's pull of orders (#2519).
  marketplacePoll: 'finance-marketplace-poll',
  // Created by the marketplace stock write-back migration (20270511080000): dedicated egress-allowlisted stock write-back queue (#7360, Build 14e-1).
  marketplaceStockPush: 'finance-marketplace-stock-push',
  // Created by the MISA AMIS test queue migration (20270119130000): one MISA AMIS connection's test, a token and the company's information (#3885, S2b of #3854).
  misaAmisTest: 'finance-misa-amis-test',
  misaAmisMatch: 'finance-misa-amis-match',
  // Created by the MISA item lookup migration (20270405180000): one connection's browse of the item catalogue (#4153), and its delayed expiry (one per request, which empties the list when its time is up).
  misaAmisItemLookup: 'finance-misa-amis-item-lookup',
  misaAmisItemLookupExpire: 'finance-misa-amis-item-lookup-expire',
  // Created by the marketplace column check migration (20270125200000): one unrecognised order report's check of a column mapping through the extract sandbox (#4036, slice 1c of #3850).
  marketplaceColumns: 'finance-marketplace-column-check',
  misaAmisPush: 'finance-misa-amis-push',
  // Created by the ads core migration (20261115120000): an ad account's sync (ADR-0040, #2217).
  adsSync: 'ads-sync',
  // Created by the automatic Boost queue migration (20270512140000): one stately job per org, dispatched by the hourly ads sweep (#6832).
  adsAutoboost: 'ads-autoboost',
  // Created by the Uy Autopilot migration (20270611010000): one stately job per org, dispatched by the hourly ads sweep (#13209, Wave K4).
  adsAutopilot: 'ads-autopilot',
  // Created by the email core migration (20270412070000): the sweep of the sender domain checks, no data (email plan 3.4, #540).
  emailDomainCheck: 'email-domain-check',
  // Created by the Ludy Mail hosted domains migration (20270612210000, #13551): periodic MX/SPF/DKIM/DMARC DNS verification sweep.
  mailDomainCheck: 'mail-domain-check',
  // Created by the campaign replies migration (20270601220000): two-stage Uy opt-out classifier on campaign replies (#9834).
  emailCampaignReplyEval: 'email-campaign-reply-eval',
  emailCampaignReplyAi: 'email-campaign-reply-ai',
  // Created by the conversations migration (20261118120000): a reply or a hide of the conversation core, ids only in its data (#2303).
  conversationsReply: 'kernel-conversation-reply',
  // Created by the conversation drafts migration (20261119200000): Vy's draft of a reply to a customer's message, ids only in its data (#2310).
  conversationsDraft: 'kernel-conversation-draft',
  // Created by the conversation FAQ auto-replies migration (20270606210000): Uy/Dy weekly repeated-question FAQ mining sweep (#12306, Wave E4).
  conversationFaqMine: 'kernel-conversation-faq-mine',
  // Created by the comment anti-sniping & keyword comment-to-DM migration (20270609210000): Dy weekly uncaptured comment rule suggestion sweep (#12845, Wave I1).
  conversationCommentMine: 'kernel-conversation-comment-mine',
  // Created by the Zalo OA follower broadcast migration (20270517220000): sends one approved Zalo OA follower broadcast via channels.publishers.zalo_oa (#8182).
  zaloBroadcastSend: 'kernel-zalo-broadcast-send',
  // Created by the campaign request migration (20261121180000): the AI coworker's draft of an ad campaign, ids only in its data (#2295, W1b).
  adsCampaignDraft: 'ads-campaign-draft',
  // Created by the AI Creative Asset Studio migration (20270611010000, #13207): metered image + copy generation with deterministic AI-off fallback.
  adsCreative: 'ads-creative',
  // Created by the token revoke migration (20261122050000): a sweep on a schedule with no data at all, that removes at the platform the permissions of a
  // closed ads connection's token from its sealed copy, the copy being opened by a worker-only definer (#2296, W2-1).
  adsRevoke: 'ads-revoke',
  // Created by the launch writer migration (crove_ads_launch_writer): one approved launch, ids only (the org and the launch), run by the relay's event ads.launch.queued and
  // by the sweep's re-queue; it creates the plan's objects at the platform, every one paused (#2296, W2-3).
  adsLaunch: 'ads-launch',
  // Created by the launch pause migration (crove_ads_launch_pause): one stopped launch, ids only (the org and the launch), run by the relay's event ads.pause.queued and by
  // the sweep's re-queue; it finds what the launch made at the platform by its tag and pauses it, nothing else (#2296, W2-4a).
  adsPause: 'ads-pause',
  // Created by the launch activation migration (crove_ads_launch_activation): one approved launch whose objects are created and paused, ids only (the org and the launch), run by
  // the relay's event ads.activate.queued and by the sweep's re-queue; it switches the launch's own objects on, one call at a time, the campaign last (#2296, W2-4b).
  adsActivate: 'ads-activate',
  // Created by the manage migration (crove_ads_manage): one change of a live launch's objects (a pause, a resume, an archive, a budget or a schedule), ids only (the org and the change),
  // run by the relay's event ads.manage.queued and by the sweep's re-queue; it makes the one platform call the change stands for (#3835, W4).
  adsManage: 'ads-manage',
  // Created by the outbound Ad Conversions API migration (20270610070000, #13108, Wave J1):
  // - adsConversionEnqueue ('none'): turns CRM milestone events into consent-gated, deduplicated conversion_event_log rows.
  // - adsConversionDeliver (['tenant_url'], policy 'stately'): delivers one hashed conversion event to a pinned vendor host (or local stub).
  // - adsConversionSweep ('none'): minute sweep handing due retryable queued conversion rows to ads-conversion-deliver.
  adsConversionEnqueue: 'ads-conversion-enqueue',
  adsConversionDeliver: 'ads-conversion-deliver',
  adsConversionSweep: 'ads-conversion-sweep',
  // Created by the calendar write-back queue migration (20261112090000): a booking's event made to match the member's connected calendar (#2124).
  calendarWriteback: 'kernel-calendar-writeback',
  // Created by the eSign core migration (20270104060000): PDF inspection, sealing, overdue expiration, and OTP/token cleanup (#3323).
  signPdfInspect: 'sign-pdf-inspect',
  signPdfSeal: 'sign-pdf-seal',
  // Created by the eSign CSC seal queue migration (20270604200000): dedicated opt-in BYO CSC Cloud HSM sealing queue (#11801, #11286).
  signPdfSealCsc: 'sign-pdf-seal-csc',
  signCaReconcile: 'sign-ca-reconcile',
  signExpireSweep: 'sign-expire-sweep',
  signCleanup: 'sign-cleanup',
  signBulkDispatch: 'sign-bulk-dispatch',
  // Worker-side sandboxed Vy chat attachment extraction via crove-extract (#13114).
  coworkerAttachmentExtract: 'kernel-coworker-attachment-extract',
  // Worker-side sandboxed PDF/DOCX CV text extraction via crove-extract (#4446 Stage 5D, T12).
  hrCvExtract: 'hr-cv-extract',
  // Created by the eSign webhooks migration (20270316100000): signed HMAC outbound webhook delivery and its minute sweep (#4440).
  signHookDeliver: 'sign-hook-deliver',
  signHookSweep: 'sign-hook-sweep',
  // Created by the External Email API v1.1 webhooks migration (20270603030000): signed HMAC outbound delivery webhook and its minute sweep (#10370).
  emailHookDeliver: 'email-hook-deliver',
  emailHookSweep: 'email-hook-sweep',
  // Created by the Messenger Pillar 2 apps & webhooks migration (20270604180000): signed HMAC outbound webhook delivery and its minute sweep (#11757).
  messengerHookDeliver: 'messenger-hook-deliver',
  messengerHookSweep: 'messenger-hook-sweep',
  // Created by the eSign hash anchor receipt migration (20270526170000): two-stage post-seal Merkle hash anchoring sweep ('none') and submit (['tenant_url']) (ADR-0069, #9230).
  signAnchorSweep: 'sign-anchor-sweep',
  signAnchorSubmit: 'sign-anchor-submit',
  // Created by the eSign Wave 35B messaging migration (20270602110000): opt-in Zalo ZNS (CHANNELS) and BYO SMS webhook (['tenant_url']) delivery with retryLimit: 0 (#10247).
  signZnsDeliver: 'sign-zns-deliver',
  signSmsDeliver: 'sign-sms-deliver',
  // Projects GitHub Integration (#5158/#5159, ADR-0060): webhook claim ('none'), inbound hydrate ('provider:github'), outbound sweep ('none'), outbound PATCH ('provider:github').
  projectsGithubWebhook: 'projects-github-webhook',
  projectsGithubHydrate: 'projects-github-hydrate',
  projectsGithubSweep: 'projects-github-sweep',
  projectsGithubOutbound: 'projects-github-outbound',
  // Projects Automation Engine (#6621, ADR-0066 D-3): dispatch & overdue sweep ('none'), outbound webhook delivery (['tenant_url']).
  projectsAutomationDispatch: 'projects-automation-dispatch',
  projectsAutomationOverdue: 'projects-automation-overdue',
  projectsAutomationWebhook: 'projects-automation-webhook',
  // Projects Client Portal opt-in BYO Zalo ZNS delivery (#11180, Wave 36B Slice 1): CHANNELS egress, retryLimit: 0.
  projectsPortalZnsDeliver: 'projects-portal-zns-deliver',
  // Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071): mailbox incremental sync, crash-safe outbound send, and member-removal revocation.
  // Slice 4b (#13559): background Vy AI triage queue (provider:ai, member_vy gated for private mailboxes).
  mailSync: 'mail-sync',
  mailSend: 'mail-send',
  mailRevoke: 'mail-revoke',
  mailHostedRevoke: 'mail-hosted-revoke',
  mailAiTriage: 'mail-ai-triage',
  // Ludy Flows deterministic event-driven flow dispatch (#13408, Refs #13365): zero-egress execution via kernel.flow.dispatch.
  automationFlowRun: 'kernel-automation-flow-run',
  // Ludy Flows Slice 2 (#13534, Refs #13365): isolated provider:ai worker for metered zero-tool AI steps, bounded schedule sweep, and 90-day retention sweep.
  automationFlowAi: 'automation-flow-ai',
  automationFlowSchedule: 'automation-flow-schedule',
  automationFlowRetention: 'automation-flow-retention',
  // Created by the Vy Routines migration (20270612160000, #13418, Refs #13366): 1-minute sweep for scheduled & manual Vy routine runs and stale-lease recovery.
  vyRoutineSweep: 'vy-routine-sweep',
  // Created by the dead letter migration (20261103150000): every other queue's dead letters (#1720, dead-letter.ts).
  deadLetter: 'kernel-job.dlq',
} as const;
type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

// One publish queue per channel provider (Social plan §3.6), so each provider gets its own concurrency; only providers
// a deployment can publish to are worked. 'stately' with the singleton key <org>:<queue>:<variant> (job-keys.ts): one
// queued and one active job per variant; a job active longer than 300 seconds is retried (its begin then finds the
// variant in flight and waits until it is stale). Created by the Social publish migration (20261019040000).
export const socialPublishQueue = (provider: string) => `social-publish-${provider}`;
export const SOCIAL_PUBLISH_QUEUES: readonly string[] = CHANNEL_PROVIDERS.map(socialPublishQueue);

// Queued mail (Email plan §3.2, #548): system and transactional mail at once, marketing throttled. 'stately' with the
// singleton key <org>:<queue>:<mail> (job-keys.ts), so a sweep never queues a mail twice. Created by the mail queue
// migration (20261022050000).
export const MAIL_QUEUES: readonly string[] = ['kernel-mail-send', 'kernel-mail-bulk'];

// What a queue's jobs reach over the network (plan §4.6 `defineJob`, §7.7, #1653):
// - 'none': only services of the stack itself, which `docker compose up` runs beside the worker: the database, the blob
//   store, crove-extract and Supabase Auth. They are infrastructure the operator configures, holding the deployment's
//   own data, and no tenant can point them elsewhere.
// - 'provider:<x>': a service outside the deployment through its adapter, which keeps to that service's own hosts: the
//   AI endpoint of packages/agent ('provider:ai', where document content leaves the deployment), the channel adapters
//   of @ludy/channel, the mail provider, the chat platforms of team alerts.
// - 'tenant_url': a URL a tenant or a browser supplied, only through the egress guard of @ludy/kernel-runtime
//   (guardedFetch, guardedRequest, egressFetch).
// A queue that reaches several lists each. apps/kernel/test/invariant/job-egress.test.ts checks each declaration against what
// the queue's worker handler reaches, and that a command whose events feed a queue with egress declares an external
// effect (R2, plan §4.7 "Derived risk").
export type EgressTarget = 'tenant_url' | `provider:${string}`;
export type JobEgress = 'none' | readonly [EgressTarget, ...EgressTarget[]];

// The channel adapters reach the platforms; the tenant names the host of a Bluesky PDS, a Mastodon instance or a
// WordPress site, which they reach through the egress guard the kernel hands them (channelPublishers in kernel.ts).
const CHANNELS: JobEgress = ['provider:channel', 'tenant_url'];

// Every queue in QUEUES; a queue without a declaration fails typecheck.
const QUEUE_EGRESS: { readonly [Q in QueueName]: JobEgress } = {
  // The invoice reader sends the document's text or image to the AI endpoint.
  [QUEUES.extract]: ['provider:ai'],
  [QUEUES.inbound]: 'none',
  [QUEUES.signOut]: 'none',
  [QUEUES.orgExport]: 'none',
  [QUEUES.retention]: 'none',
  [QUEUES.agentDispatch]: 'none',
  [QUEUES.agentWake]: 'none',
  [QUEUES.agentSweep]: 'none',
  [QUEUES.agentProposal]: 'none',
  [QUEUES.portalList]: 'none',
  [QUEUES.misaCatalogSync]: 'none',
  [QUEUES.mailEvent]: 'none',
  [QUEUES.socialLinkPreview]: ['tenant_url'],
  [QUEUES.socialChannelOption]: CHANNELS,
  [QUEUES.socialChannelAvatar]: CHANNELS,
  [QUEUES.socialNotify]: 'none',
  [QUEUES.socialRemove]: CHANNELS,
  [QUEUES.socialEdit]: CHANNELS,
  // A browser's push service endpoint, through guardedRequest (web-push.ts).
  [QUEUES.socialPush]: ['tenant_url'],
  [QUEUES.kernelPush]: ['tenant_url'],
  // Mobile native push (#4883): optional open NativePushSender interface (unset on self-host), content-free payloads only.
  [QUEUES.nativePush]: ['provider:native_push'],
  [QUEUES.socialChatAlert]: ['provider:telegram', 'provider:discord'],
  [QUEUES.archiveWrite]: 'none',
  [QUEUES.archiveVerify]: 'none',
  [QUEUES.notify]: 'none',
  [QUEUES.yearArchive]: 'none',
  [QUEUES.crmBooking]: 'none',
  [QUEUES.crmBookingRemind]: 'none',
  // Releases expired pending booking deposit holds in Postgres only (crm.booking.expire_deposits); never touches network or AI (#12388).
  [QUEUES.crmBookingDepositExpire]: 'none',
  // Sends a fixed Zalo-approved ZNS booking reminder or order notice through channels.publishers.zalo_oa (#6829, #8178).
  [QUEUES.crmBookingZnsRemind]: CHANNELS,
  // Sends one fixed approved WhatsApp Business outbound template through channels.conversationAdapters.whatsapp (#9795).
  [QUEUES.crmWhatsAppTemplateSend]: CHANNELS,
  // Evaluates automatic order notice eligibility via crm.order.zns_auto_queue (no direct network reach; #8178).
  [QUEUES.crmOrderZnsAuto]: 'none',
  // Sends an approved Zalo OA follower broadcast through channels.publishers.zalo_oa (#8182).
  [QUEUES.zaloBroadcastSend]: CHANNELS,
  // Multi-carrier shipping fee quote, shipment creation/cancellation, carrier connection test, and tracking poll (#6823, #8176, #12305): reaches only host-allowlisted shipping adapters (GHN, GHTK, Viettel Post).
  [QUEUES.crmOrderShipmentQuote]: ['provider:shipping'],
  [QUEUES.crmOrderShipmentCreate]: ['provider:shipping'],
  [QUEUES.crmOrderShipmentCancel]: ['provider:shipping'],
  [QUEUES.crmShippingCarrierTest]: ['provider:shipping'],
  [QUEUES.crmOrderShipmentTrack]: ['provider:shipping'],
  // The live check reaches the calendar adapters (channels.calendars: provider:channel for OAuth, tenant_url for CalDAV); the decision itself is a command.
  [QUEUES.crmBookingLive]: ['provider:channel', 'tenant_url'],
  // The settle is a command; the Meet itself is made by the calendar write-back job.
  [QUEUES.crmBookingMeet]: 'none',
  [QUEUES.crmImportExpire]: 'none',
  // The sweep only settles rows in the database (crm.booking.zns_stale_settle, covering booking reminders and order notices); it never calls Zalo.
  [QUEUES.crmZnsStale]: 'none',
  // The sweep only settles stale claimed WhatsApp template sends in the database (crm.whatsapp.template_stale_settle); it never calls Meta (#9795).
  [QUEUES.crmWhatsAppTemplateStale]: 'none',
  // The sweep only settles stale quoting/queued GHN shipment rows in the database (crm.order.shipment_stale_settle); it never calls GHN (#8428).
  [QUEUES.crmOrderShipmentStale]: 'none',
  [QUEUES.crmDealStale]: 'none',
  // The sweep asks the AI endpoint (provider:ai) for Dy's words from a contact's deal facts: no customer message, email or phone is in the request.
  [QUEUES.crmBookingPrep]: ['provider:ai'],
  // Zero-cost deterministic gate + wake dispatcher for Dy action bundles (#9313); never calls a model directly.
  [QUEUES.crmDyBundleEval]: 'none',
  // Event-driven Dy bundle generator (#9313): reads verified facts and calls DyBundleWriter (provider:ai) or deterministic fallback.
  [QUEUES.crmDyBundleGenerate]: ['provider:ai'],
  // 2-way sales rep mailbox sync & reply send (#13111): calls host-allowlisted Gmail/Microsoft Graph endpoints through guardedRequest (['tenant_url']); local sandbox makes zero outbound calls.
  [QUEUES.crmRepMailboxSync]: ['tenant_url'],
  // Dy next-step/commitment/stage proposal extractor for synced sales rep emails (#13111): calls DyBundleWriter.extractMailboxNextStep (['provider:ai']) or deterministic AI-off fallback.
  [QUEUES.crmRepMailboxExtract]: ['provider:ai'],
  // Scheduled enrichment sweep & stale recovery read/write Postgres only ('none'); batch scan executes HTTPS website & MST probes via guarded egress.
  [QUEUES.crmEnrichmentBatchSweep]: 'none',
  [QUEUES.crmEnrichmentBatchScan]: ['tenant_url'],
  // Daily CRM recurring retainer renewal sweep (#12304): opens due renewal deals and optionally calls Dy's retainerRenewalWords (provider:ai) with deterministic AI-off fallback.
  [QUEUES.crmRetainerRenewal]: ['provider:ai'],
  [QUEUES.periodBalanceVerify]: 'none',
  // Scans due recurring sales schedules and creates unissued e-invoice drafts in Postgres only; never calls external providers (#10100).
  [QUEUES.financeRecurringSales]: 'none',
  [QUEUES.notesMemberPurge]: 'none',
  [QUEUES.notesTrash]: 'none',
  [QUEUES.notesRemind]: 'none',
  [QUEUES.notesAttachmentExtract]: 'none',
  [QUEUES.notesTodoFeedRevoke]: 'none',
  // The sweep reads the database and runs a command that writes an in-app notice; it reaches nothing.
  [QUEUES.meetingsSeriesNudge]: 'none',
  // The sweep reads the database and runs a command that writes an in-app notice and queues a mail (the mail queues send it); it reaches nothing itself.
  [QUEUES.meetingsMorning]: 'none',
  [QUEUES.meetingsWeekly]: 'none',
  // The sweep prepares checked member-Vy prep lines over calendar events and past meeting facts via the AI brief writer (#5073).
  [QUEUES.meetingsBriefDaily]: ['provider:ai'],
  // The sweep reads the ids of expired running member-Vy runs, of every feature, through a worker-only kernel definer and closes them via kernel.member_vy.run.finish (#2906, #5817, #5822); it reaches nothing.
  [QUEUES.memberVyRunsSweep]: 'none',
  [QUEUES.memberVySweep]: 'none',
  // The sweep reads the database through a worker-only definer and calls the agent gateway the operator names in AGENT_GATEWAY_URL, through the provisioning port of packages/agent (one host, no tenant-supplied URL).
  [QUEUES.coworkerProvisionSweep]: ['provider:agent_gateway'],
  // The one request to the receiver URL an org set, through the egress guard (egressFetch, https only): the delivery's only reach. The sweep reads and writes the database and hands jobs over, nothing else.
  [QUEUES.mcpWake]: ['tenant_url'],
  [QUEUES.mcpWakeSweep]: 'none',
  // The same, for a member's minutes webhook: the one request to the address the member set (through the signing helper of mcp-wake.ts, the egress guard), and a sweep that reaches nothing.
  [QUEUES.meetingHook]: ['tenant_url'],
  [QUEUES.meetingHookSweep]: 'none',
  // The download goes to the platform's own hosts through the guarded stream (guardedStream), and the URL it fetches comes from the platform's answer (the adapter's prepareDownload), not from code: so it is declared as
  // tenant_url as well as provider:channel (the adapter's hosts and CDN suffixes narrow it). The sweep lists recordings through the adapters.
  [QUEUES.meetingsImport]: ['provider:channel', 'tenant_url'],
  [QUEUES.meetingsImportSweep]: ['provider:channel'],
  // The same, for the minutes posted to a Slack or Teams channel: the one request to the webhook address an owner or admin saved, through the egress guard (postMinutes of the channel adapters), and a sweep that reaches nothing.
  [QUEUES.meetingChat]: ['provider:channel', 'tenant_url'],
  [QUEUES.meetingChatSweep]: 'none',
  // The speech to text endpoint (packages/agent transcribeChunks), the only place the recorder's audio leaves the deployment.
  [QUEUES.meetingsTranscribe]: ['provider:ai'],
  [QUEUES.meetingsLiveNotes]: ['provider:ai'],
  // The transcript file read talks only to the internal crove-extract sandbox and the shared BlobStore (#7688), never to an external origin.
  [QUEUES.meetingsTranscriptExtract]: 'none',
  // Closing Dossier PDF rendering talks only to the internal crove-extract sandbox and shared BlobStore (#13539).
  [QUEUES.closingDossierPdf]: 'none',
  // The bank feed adapters: the offline sandbox (channels.bankFeeds) reaches nothing, a real adapter (channels.bankFeedHosted, Tingee #2045) the hosts it declares, each through its own host-bound
  // fetch. What a sync pulls goes through the ordinary bank line path (finance.bank_feed.record_pull), which a person matches and approves.
  [QUEUES.bankFeedSync]: ['provider:bank_feed'],
  // Isolated supplier batch payout ("Chi ho") dispatch and read-only status reconciliation (Wave 26-1, #12946): offline sandbox reaches nothing; live Tingee reaches open-api.tingee.vn / uat-open-api.tingee.vn only.
  [QUEUES.financeDisbursementDispatch]: ['provider:payment_disbursement'],
  [QUEUES.financeDisbursementReconcile]: ['provider:payment_disbursement'],
  // The payment collection hosted adapters (channels.paymentCollectionHosted, Tingee #12908): calls only inbound collection endpoints (create-link, va/create, va/close) through a host-bound allowlisted fetch.
  [QUEUES.paymentCollectionDispatch]: ['provider:payment_collection'],
  // The e-invoice provider adapters (channels.einvoiceProviders, @ludy/einvoice): the offline sandbox reaches nothing, a real adapter (#2503) the hosts it declares, each through its
  // own host-bound fetch. The signed XML then goes through the ordinary intake (kernel.file.ingest), whose extraction job declares its own egress.
  [QUEUES.einvoiceIssue]: ['provider:einvoice'],
  // The marketplace provider adapters (channels.marketplaceProviders, modules/finance marketplace-provider.ts): the offline sandbox reaches nothing, a real adapter the hosts it declares, each
  // through hostBoundFetch (backed by allowlistedFetch). What they list goes through the ordinary intake (kernel.file.ingest), whose extraction job declares its own egress.
  [QUEUES.marketplacePoll]: ['provider:marketplace'],
  // Dedicated write-only stock writers (channels.marketplaceStockWriters, #7360): offline sandbox reaches nothing; dormant real writers bind strictly to allowlisted platform hosts via hostBoundFetch.
  [QUEUES.marketplaceStockPush]: ['provider:marketplace'],
  // The MISA AMIS client (channels.misaAmis, @ludy/misa-amis): its transport is bound to developer.misa.vn by the egress guard (guardedRequest, https and that host only). The test job reads a token and the
  // company's information; a later slice's push job declares itself here too.
  [QUEUES.misaAmisTest]: ['provider:misa_amis'],
  // The column check of an unrecognised order report reads a file from the blob store and calls the extract sandbox (which has no egress of its own); it reaches no provider and no tenant URL (#4036).
  [QUEUES.marketplaceColumns]: 'none',
  [QUEUES.misaAmisMatch]: ['provider:misa_amis'],
  [QUEUES.misaAmisItemLookup]: ['provider:misa_amis'],
  // The expiry reaches no provider: it only empties columns of the connection row.
  [QUEUES.misaAmisItemLookupExpire]: 'none',
  [QUEUES.misaAmisPush]: ['provider:misa_amis'],
  // The ad platform adapters (channels.adPlatforms, @ludy/ad-platform): the offline sandbox reaches nothing, the real ones
  // (Meta from A2, #2218) the host of their platform, each through its own host-bound fetch.
  [QUEUES.adsSync]: ['provider:ad_platform'],
  // Automatic Boost per-org sweep (#6832): reads due rules, Social candidates and waiting posts, and runs ads.autoboost.run_one / kernel.proposal.request_system through the runtime; reaches no external host directly (launches reach the platform via QUEUES.adsLaunch).
  [QUEUES.adsAutoboost]: 'none',
  // Uy Autopilot per-org sweep (#13209, Wave K4): runs deterministic stop-loss / lower-first rebalance via ads.autopilot.run and optionally attaches metered Uy Vietnamese commentary via AdsAutopilotNoteWriter ('provider:ai'); never calls ad platforms directly (changes execute via QUEUES.adsManage).
  [QUEUES.adsAutopilot]: ['provider:ai'],
  // The sender domain check reads TXT records through the DNS reader that rides the mail dependency (deps.mail.dns, @ludy/mail): resolver lookups only, no HTTP.
  [QUEUES.emailDomainCheck]: ['provider:mail'],
  // Hosted custom-domain DNS verification sweep (#13551): MX and TXT resolver lookups only through deps.mail.dns, zero HTTP.
  [QUEUES.mailDomainCheck]: ['provider:mail'],
  // Campaign reply deterministic opt-out evaluator (#9834): reads inbound reply via runtime and stages a proposal or queues AI classification; never calls a model directly.
  [QUEUES.emailCampaignReplyEval]: 'none',
  // Campaign reply AI opt-out classifier (#9834): calls EmailReplyOptOutWriter (provider:ai) via AI budget meter on non-keyword replies.
  [QUEUES.emailCampaignReplyAi]: ['provider:ai'],
  // External Email API v1.1 outbound webhooks (#10370): one signed HTTPS POST per delivery to an owner/admin-configured receiver URL through postSigned (egressFetch), and a sweep that reads and updates the database only.
  [QUEUES.emailHookDeliver]: ['tenant_url'],
  [QUEUES.emailHookSweep]: 'none',
  // Messenger Pillar 2 outbound webhooks (#11757): one signed HTTPS POST per delivery to an owner/admin-configured receiver URL through postSigned (egressFetch), and a sweep that reads and updates the database only.
  [QUEUES.messengerHookDeliver]: ['tenant_url'],
  [QUEUES.messengerHookSweep]: 'none',
  // The platform's reply and hide calls of the conversation core, through the publishers' conversation adapters (the offline sandbox reaches nothing).
  [QUEUES.conversationsReply]: CHANNELS,
  // The model reads a thread's text and writes the draft (packages/agent's ConversationWriter): the AI endpoint, nothing else.
  [QUEUES.conversationsDraft]: ['provider:ai'],
  // Weekly Uy/Dy repeated-question FAQ mining sweep (#12306, Wave E4): deterministic clustering with optional AI refinement via ConversationWriter ('provider:ai'), stores tainted suggestions only.
  [QUEUES.conversationFaqMine]: ['provider:ai'],
  // Weekly Dy uncaptured comment-to-DM rule suggestion sweep (#12845, Wave I1): deterministic clustering with optional AI refinement via ConversationWriter ('provider:ai'), stores tainted suggestions only.
  [QUEUES.conversationCommentMine]: ['provider:ai'],
  // The model reads a member's brief and writes a campaign's creative part (packages/agent's AdsCampaignWriter): the AI endpoint, nothing else.
  [QUEUES.adsCampaignDraft]: ['provider:ai'],
  // AI Creative Asset Studio worker (#13207): reaches the deployment's OpenAI-compatible AI endpoint when mode is ai and AI is configured; deterministic AI-off fallback reaches nothing.
  [QUEUES.adsCreative]: ['provider:ai'],
  // The one revoking call of the ad platform's writer (DELETE /me/permissions), through the narrowed `channels.adRevokers`: nothing else is reachable.
  [QUEUES.adsRevoke]: ['provider:ad_platform'],
  // The calls of a launch of the ad platform's writer (create a campaign, an ad set, a creative and an ad, every one paused; find them by their tag; resolve the
  // names of regions and interests), through the narrowed `channels.adWriters`: nothing that changes a status, revokes or deletes is reachable.
  [QUEUES.adsLaunch]: ['provider:ad_platform'],
  // The pause of what a stopped launch made (find the objects that carry the launch's tag, set them PAUSED), through the narrowed `channels.adPausers`: nothing that
  // creates, activates, archives, verifies or revokes is reachable.
  [QUEUES.adsPause]: ['provider:ad_platform'],
  // The activation of the objects of an approved launch (switch one object on, read its status), through the narrowed `channels.adActivators`: nothing that creates, pauses,
  // archives, verifies or revokes is reachable.
  [QUEUES.adsActivate]: ['provider:ad_platform'],
  // The change of a live launch's objects (a status, the ad set's budget and end time, a read of the object), through the narrowed `channels.adManagers`: nothing that creates, finds by a
  // tag, verifies or revokes is reachable (#3835, W4).
  [QUEUES.adsManage]: ['provider:ad_platform'],
  // Outbound Ad Conversions API feedback loop (#13108, Wave J1): enqueue & minute sweep touch Postgres only ('none');
  // deliver posts hashed conversion events via egressFetch strictly to pinned HTTPS vendor hosts (Meta/Google/TikTok) or local stub (['tenant_url']).
  [QUEUES.adsConversionEnqueue]: 'none',
  [QUEUES.adsConversionDeliver]: ['tenant_url'],
  [QUEUES.adsConversionSweep]: 'none',
  // The calendar adapters (channels.calendars: provider:channel for OAuth, tenant_url for CalDAV): the provider's events are written through them.
  [QUEUES.calendarWriteback]: ['provider:channel', 'tenant_url'],
  // eSign jobs talk only to internal crove-extract/DB or pinned CA adapters in @ludy/sign (#3323, #11286).
  // sign-pdf-seal stays strictly offline ('none': $0 self-signed + local PKCS#12) and delegates CSC-mode envelopes to sign-pdf-seal-csc (#11801).
  [QUEUES.signPdfInspect]: 'none',
  [QUEUES.signPdfSeal]: 'none',
  // Opt-in BYO CSC Cloud HSM PDF sealing (#11801, #11286): calls tenant-configured CSC signHash URL via egressFetch (['tenant_url']).
  [QUEUES.signPdfSealCsc]: ['tenant_url'],
  [QUEUES.signCaReconcile]: 'none',
  [QUEUES.signExpireSweep]: 'none',
  [QUEUES.signCleanup]: 'none',
  [QUEUES.signBulkDispatch]: 'none',
  // Vy chat attachment extraction talks only to the internal crove-extract sandbox and shared BlobStore (#13114).
  [QUEUES.coworkerAttachmentExtract]: 'none',
  // HR CV extraction talks only to the internal crove-extract sandbox and shared BlobStore (#4446).
  [QUEUES.hrCvExtract]: 'none',
  // eSign outbound webhooks (#4440): one signed HTTPS POST per delivery to an owner/admin-configured receiver URL through postSigned (egressFetch), and a sweep that reads and updates the database only.
  [QUEUES.signHookDeliver]: ['tenant_url'],
  [QUEUES.signHookSweep]: 'none',
  // eSign post-seal independent hash anchoring (ADR-0069, #9230): sweep reads Postgres and builds Merkle roots only ('none'); submit posts opaque Merkle roots via egressFetch (['tenant_url']).
  [QUEUES.signAnchorSweep]: 'none',
  [QUEUES.signAnchorSubmit]: ['tenant_url'],
  // eSign opt-in Zalo ZNS (CHANNELS via channels.publishers.zalo_oa.sendZnsTemplate) and BYO SMS HTTP webhook (['tenant_url'] via postSigned) (#10247, Gap A10).
  [QUEUES.signZnsDeliver]: CHANNELS,
  [QUEUES.signSmsDeliver]: ['tenant_url'],
  // Projects GitHub integration (#5158/#5159, ADR-0060): webhook/sweep read/write Postgres only ('none'); hydrate and outbound PATCH call api.github.com via guarded transport ('provider:github').
  [QUEUES.projectsGithubWebhook]: 'none',
  [QUEUES.projectsGithubHydrate]: ['provider:github', 'provider:gitlab', 'provider:bitbucket'],
  [QUEUES.projectsGithubSweep]: 'none',
  [QUEUES.projectsGithubOutbound]: ['provider:github', 'provider:gitlab', 'provider:bitbucket'],
  // Projects Automation (#6621): dispatch & overdue cron read/write Postgres only ('none'); webhook posts HTTPS via egressFetch (['tenant_url']).
  [QUEUES.projectsAutomationDispatch]: 'none',
  [QUEUES.projectsAutomationOverdue]: 'none',
  [QUEUES.projectsAutomationWebhook]: ['tenant_url'],
  // Projects Client Portal opt-in BYO Zalo ZNS delivery (#11180, Wave 36B Slice 1): CHANNELS via channels.publishers.zalo_oa.sendZnsTemplate.
  [QUEUES.projectsPortalZnsDeliver]: CHANNELS,
  // Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071): Gmail/Outlook OAuth APIs and DNS-pinned IMAP/SMTP through channels.mailProviders; mail-revoke touches Postgres only.
  // Slice 4b (#13559): mail-ai-triage calls @ludy/agent metered mail.triage_and_extract ('provider:ai') via vyRoutineWriter.triageMail with deterministic AI-off fallback.
  [QUEUES.mailSync]: ['provider:gmail', 'provider:outlook', 'tenant_url'],
  [QUEUES.mailSend]: ['provider:gmail', 'provider:outlook', 'tenant_url'],
  [QUEUES.mailRevoke]: 'none',
  // Durable hosted-mailbox Stalwart principal revocation/rotation (#13566, Refs #13355, ADR-0071): calls channels.mailProvisioning only.
  [QUEUES.mailHostedRevoke]: ['provider:mail_provisioning'],
  [QUEUES.mailAiTriage]: ['provider:ai'],
  // Ludy Flows deterministic runner (#13408, Refs #13365): runs kernel.flow.dispatch inside Postgres only, zero network egress.
  [QUEUES.automationFlowRun]: 'none',
  // Ludy Flows Slice 2 (#13534, Refs #13365): isolated provider:ai worker for zero-tool metered AI steps; schedule and retention sweeps touch Postgres only.
  [QUEUES.automationFlowAi]: ['provider:ai'],
  [QUEUES.automationFlowSchedule]: 'none',
  [QUEUES.automationFlowRetention]: 'none',
  // Vy Routines 1-minute sweep (#13418, Refs #13366): runs deterministic owner-RLS reads and optional metered AI synthesis via VyRoutineWriter ('provider:ai'); falls back deterministically when AI is off.
  [QUEUES.vyRoutineSweep]: ['provider:ai'],
  [QUEUES.deadLetter]: 'none',
};

// The channel providers whose host the tenant names: their adapters get the egress guard (channelPublishers).
export const TENANT_HOSTED_PROVIDERS: readonly string[] = ['bluesky', 'mastodon', 'wordpress'];

// The egress a queue declares; a queue nobody declared throws.
export function queueEgress(queue: string): JobEgress {
  if (Object.hasOwn(QUEUE_EGRESS, queue)) return QUEUE_EGRESS[queue as QueueName];
  const provider = CHANNEL_PROVIDERS.find((p) => socialPublishQueue(p) === queue);
  if (provider) return TENANT_HOSTED_PROVIDERS.includes(provider) ? [`provider:${provider}`, 'tenant_url'] : [`provider:${provider}`];
  if (MAIL_QUEUES.includes(queue)) return ['provider:mail'];
  throw new Error(`queue ${queue} declares no egress (QUEUE_EGRESS in apps/kernel/src/jobs-schema.ts)`);
}

// The pg-boss policy of each queue that is not 'standard'. kernel-agent-wake is 'stately' with the singleton key
// <org>:<queue>:<agent> (job-keys.ts): at most one queued and one active job per agent, so wake-ups coalesce and an
// agent runs once at a time (ADR-0029 section 5; the database also allows one running ai_run per agent). sign-pdf-inspect
// and sign-pdf-seal are 'exclusive': strictly one queued, retrying, or active job per envelope (#3323).
const QUEUE_POLICIES: Partial<Record<QueueName, 'stately' | 'exclusive'>> = {
  [QUEUES.agentWake]: 'stately',
  [QUEUES.adsSync]: 'stately',
  [QUEUES.adsAutoboost]: 'stately',
  [QUEUES.adsAutopilot]: 'stately',
  [QUEUES.adsConversionDeliver]: 'stately',
  [QUEUES.emailDomainCheck]: 'stately',
  [QUEUES.mailDomainCheck]: 'stately',
  [QUEUES.emailCampaignReplyAi]: 'stately',
  [QUEUES.emailHookDeliver]: 'stately',
  [QUEUES.messengerHookDeliver]: 'stately',
  [QUEUES.mcpWake]: 'stately',
  [QUEUES.crmDyBundleGenerate]: 'stately',
  [QUEUES.crmRepMailboxSync]: 'stately',
  [QUEUES.crmRepMailboxExtract]: 'stately',
  [QUEUES.meetingHook]: 'stately',
  [QUEUES.meetingChat]: 'stately',
  [QUEUES.meetingsImport]: 'stately',
  [QUEUES.signPdfInspect]: 'exclusive',
  [QUEUES.signPdfSeal]: 'exclusive',
  [QUEUES.signPdfSealCsc]: 'exclusive',
  [QUEUES.signCaReconcile]: 'exclusive',
  [QUEUES.signBulkDispatch]: 'exclusive',
  [QUEUES.signHookDeliver]: 'stately',
  [QUEUES.signAnchorSubmit]: 'stately',
  [QUEUES.signZnsDeliver]: 'stately',
  [QUEUES.signSmsDeliver]: 'stately',
  [QUEUES.projectsGithubHydrate]: 'stately',
  [QUEUES.projectsGithubOutbound]: 'stately',
  [QUEUES.projectsPortalZnsDeliver]: 'stately',
  [QUEUES.crmEnrichmentBatchScan]: 'stately',
};

// The dead letter queue's own options, as 20261103150000_crove_jobs_dead_letter.sql created it: a few retries, in case
// the database or the command is briefly unavailable.
const DEAD_LETTER_OPTIONS = { policy: 'standard', retryLimit: 5, retryDelay: 30, retryBackoff: true } as const;

// What `boss.createQueue(name, options)` sends to ludy_jobs.create_queue: the queue's policy, and every queue but the
// dead letter queue sends its dead letters there (#1720, #1780).
export function queueOptions(queue: string): string {
  if (queue === QUEUES.deadLetter) return JSON.stringify(DEAD_LETTER_OPTIONS);
  return JSON.stringify({ policy: QUEUE_POLICIES[queue as QueueName] ?? 'standard', deadLetter: QUEUES.deadLetter });
}

// First line of every vendored migration.
const MARKER = /^-- pg-boss schema version: (\d+)$/m;
const PIN = 'SET search_path = pg_catalog, pg_temp';

let expected: number | null = null;

// The schema version the installed pg-boss release expects (its package.json `pgboss.schema`).
export function pgBossSchemaVersion(): number {
  if (expected !== null) return expected;
  const path = createRequire(import.meta.url).resolve('pg-boss/package.json');
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as { pgboss?: { schema?: number } };
  const version = pkg.pgboss?.schema;
  if (!Number.isInteger(version)) throw new Error('pg-boss package.json has no pgboss.schema');
  expected = version as number;
  return expected;
}

// The highest pg-boss schema version any committed migration vendors, or null if none does.
export async function vendoredSchemaVersion(migrationsDir: string): Promise<number | null> {
  let highest: number | null = null;
  for (const name of (await readdir(migrationsDir)).filter((n) => n.endsWith('.sql'))) {
    const match = MARKER.exec(await readFile(join(migrationsDir, name), 'utf8'));
    if (match?.[1]) highest = Math.max(highest ?? 0, Number(match[1]));
  }
  return highest;
}

// pg-boss plans run as their own transaction under an advisory lock; the migration runner already applies each
// file in one transaction under its lock, so the wrapper goes. Every function pins search_path (AGENTS.md).
export function adaptPlans(plans: string): string {
  let body = plans
    .replace(/^\s*BEGIN;\s*$/m, '')
    .replace(/^\s*SET LOCAL (?:lock_timeout|idle_in_transaction_session_timeout) = \d+;\s*$/gm, '')
    .replace(/^\s*SELECT pg_advisory_xact_lock\(.*\);\s*$/m, '')
    .replace(/^\s*COMMIT;\s*$/m, '');
  if (/^\s*(?:BEGIN|COMMIT|ROLLBACK);/m.test(body)) throw new Error('pg-boss plans contain more than one transaction');
  const functions = body.match(/CREATE (?:OR REPLACE )?FUNCTION /g)?.length ?? 0;
  let pinned = 0;
  body = body.replace(/(\n\s*LANGUAGE (?:sql|plpgsql)\b[^;\n]*);/g, (_, head: string) => {
    pinned += 1;
    return `${head} ${PIN};`;
  });
  if (pinned !== functions) throw new Error(`pinned search_path on ${pinned} of ${functions} pg-boss functions`);
  if (body.includes('$pgboss$')) throw new Error('pg-boss plans contain the $pgboss$ quote tag');
  return body.trim();
}

const GRANTS = `-- The worker (pg-boss and the outbox relay) uses ludy_jobs; nobody else may.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA ${JOB_SCHEMA} FROM PUBLIC;
GRANT USAGE ON SCHEMA ${JOB_SCHEMA} TO ludy_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${JOB_SCHEMA} TO ludy_worker;
-- The version row decides whether a vendored upgrade runs, so only migrations write it. pg-boss started with
-- migrate: false only stamps its maintenance columns.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${JOB_SCHEMA}.version FROM ludy_worker;
GRANT UPDATE (cron_on, bam_on, flow_on, reindex_on, monitor_backoff_on) ON ${JOB_SCHEMA}.version TO ludy_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${JOB_SCHEMA} TO ludy_worker;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${JOB_SCHEMA} TO ludy_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA ${JOB_SCHEMA} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ludy_worker;`;

// Renders the migration that brings ludy_jobs to `target`: pg-boss's construction plans on a fresh database
// (`from` null), else its migration plans from `from`. Re-applying it is a no-op; any other version stops it.
export function renderJobsMigration(target: number, from: number | null, queues: readonly string[]): string {
  const plans = from === null ? getConstructionPlans(JOB_SCHEMA) : getMigrationPlans(JOB_SCHEMA, from);
  // The schema holds exactly one version row; anything else stops the migration.
  const versions = `(SELECT array_agg(version) FROM ${JOB_SCHEMA}.version)`;
  const held = `(SELECT string_agg(version::text, ', ') FROM ${JOB_SCHEMA}.version)`;
  const found =
    from === null
      ? `IF ${versions} = ARRAY[${target}] THEN
      RETURN;
    END IF;
    RAISE EXCEPTION '${JOB_SCHEMA} holds pg-boss schema version %, this migration installs ${target}', ${held};`
      : `IF ${versions} = ARRAY[${target}] THEN
      RETURN;
    END IF;
    IF ${versions} IS DISTINCT FROM ARRAY[${from}] THEN
      RAISE EXCEPTION '${JOB_SCHEMA} holds pg-boss schema version %, this migration upgrades ${from} to ${target}', ${held};
    END IF;
    -- pg-boss's upgrade plans put queue.table_name into SQL as is, and the worker may write that column.
    IF EXISTS (SELECT 1 FROM ${JOB_SCHEMA}.queue WHERE table_name !~ '^(job_common|j[0-9a-f]{56})$') THEN
      RAISE EXCEPTION '${JOB_SCHEMA}.queue holds a table name pg-boss does not create';
    END IF;`;
  const missing = from === null ? `\n  ELSE\n    EXECUTE $pgboss$\n${adaptPlans(plans)}\n$pgboss$;` : '';
  const upgrade = from === null ? '' : `\n  EXECUTE $pgboss$\n${adaptPlans(plans)}\n$pgboss$;`;
  // One create_queue statement per set of options, so each queue gets the policy the worker expects. The dead letter
  // queue comes first: the others name it, and queue.dead_letter references a queue that exists.
  const byOptions = new Map<string, string[]>();
  const ordered = [...queues].sort((a, b) => Number(b === QUEUES.deadLetter) - Number(a === QUEUES.deadLetter));
  for (const queue of ordered) byOptions.set(queueOptions(queue), [...(byOptions.get(queueOptions(queue)) ?? []), `'${queue.replaceAll("'", "''")}'`]);
  const createQueues = [...byOptions]
    .map(([options, names]) => `SELECT ${JOB_SCHEMA}.create_queue(q, '${options}'::jsonb) FROM unnest(ARRAY[${names.join(', ')}]) AS q;`)
    .join('\n');
  return `-- pg-boss schema version: ${target}
-- Generated by \`pnpm db:vendor:pgboss\` from pg-boss ${from === null ? 'getConstructionPlans' : `getMigrationPlans (from ${from})`}('${JOB_SCHEMA}').
-- Do not edit: upgrade pg-boss, run the script again and commit the new migration it writes.
-- Changes to pg-boss's SQL: no BEGIN, COMMIT or advisory lock (the runner applies this file in one transaction
-- under its own lock), and every function pins search_path. Before #25 the migrate role let pg-boss create the
-- schema at runtime, so an existing database at version ${target} keeps its tables and only gets the pins.
DO $vendor$
BEGIN
  IF to_regclass('${JOB_SCHEMA}.version') IS NOT NULL THEN
    ${found}${missing}
  END IF;${upgrade}
END
$vendor$;

-- A schema pg-boss created at runtime (before #25) has functions without a pinned search_path. The migration role
-- created them then, so it owns them now.
DO $pin$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p
     WHERE p.pronamespace = '${JOB_SCHEMA}'::regnamespace
       AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
  LOOP
    EXECUTE pg_catalog.format('ALTER FUNCTION %s ${PIN}', fn);
  END LOOP;
END
$pin$;
${from === null ? `
-- Queues the worker uses (QUEUES in apps/kernel/src/jobs-schema.ts); create_queue skips existing ones.
${createQueues}

-- /readyz (the API role) compares this with the version its pg-boss expects.
CREATE OR REPLACE FUNCTION ludy_kernel.jobs_schema_version()
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER ${PIN} AS $$
  SELECT max(v.version) FROM ${JOB_SCHEMA}.version v
$$;
REVOKE ALL ON FUNCTION ludy_kernel.jobs_schema_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.jobs_schema_version() TO ludy_app;
` : ''}
${GRANTS}
`;
}
