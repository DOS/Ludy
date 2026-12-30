// What each job queue reaches over the network, read from the kernel's source (plan §4.6 `defineJob`, §4.7 "Derived
// risk", §7.7, #1653). job-egress.test.ts feeds these the real sources, and planted ones that must fail. The sources
// are parsed by Vite's parser (an ESTree with TypeScript nodes); names are resolved by lexical scope.
//
// - workSites(): every boss.work() of the worker, with what its handler reaches: everything its code refers to,
//   followed through the worker's own declarations and the kernel's own files (apps/kernel/src), and every WorkerDeps
//   field it uses. The egress guard of @ludy/kernel-runtime reaches a tenant's URL; the readers and writers of
//   @ludy/agent and the invoice reader reach provider:ai; what @ludy/channel exports beyond its pure helpers, the
//   publishers and the mailer reach their provider; fetch() itself and Node's network modules are never allowed.
// - sendSites(): every boss.send() and boss.schedule() of apps/kernel/src, with the queues it may name and, inside the
//   outbox relay, the outbox events that lead to it.
// - emittersOf(): the commands whose handler emits an event, followed through the helpers they call and through the
//   nested commands they run (ctx.run and ctx.tryRun), transitively.
//
// Modules and packages/kernel never reach the network themselves (commands do no network I/O, plan §4.6): the test
// runs reachOf() over each of their files and finds nothing, so following the worker into them finds nothing either.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseAst } from 'vitest/node';

const ROOT = resolve(import.meta.dirname, '../../../..');
const KERNEL_SRC = 'apps/kernel/src';

// An ESTree node.
type N = { type: string; start: number; end: number; [key: string]: any };

// What a handler reaches: an egress target as QUEUE_EGRESS names it, 'publishers' (the channel adapters: the publish
// queue's provider, or provider:channel, and the guard for the hosts a tenant names), or 'raw_network' (fetch() or a
// Node network module, never allowed).
export type Reach = 'tenant_url' | `provider:${string}` | 'publishers' | 'raw_network';

// The egress guard (packages/kernel-runtime/src/egress.ts). guardedStream (#3173) and guardedTlsConnect (Ludy Mail Step 0 #13355 / #13404, ADR-0071, DNS-pinned public-IP TLS guard for IMAP/SMTP) are named
// here before they exist on main/dev, so a job that imports them counts as reaching tenant_url from the day it lands.
const GUARDS: ReadonlySet<string> = new Set(['guardedFetch', 'guardedRequest', 'guardedStream', 'guardedTlsConnect', 'egressFetch']);
// What @ludy/channel exports that reaches no platform: its constants, its errors and these helpers. Anything else
// (publishers, connectors, refreshers, logins, checks, send helpers) reaches one: Telegram or Discord when it names
// them, provider:channel otherwise.
const CHANNEL_PURE: ReadonlySet<string> = new Set([
  'capOptions',
  'discordChatTargetOf',
  'isChannelProvider',
  'isPosPlatform',
  'isPosProviderId',
  'mapErrorToTestState',
  'newOAuthAttempt',
  'normalizeSapoStoreDomain',
  'oauthStateHash',
  'postTypeOf',
  'sandbox',
  'telegramChatTargetOf',
  'validatePosCredentials',
  'withCallSignal',
]);
const channelReach = (name: string): Reach | null =>
  /^[A-Z][A-Z0-9_]*$/.test(name) || name.endsWith('Error') || CHANNEL_PURE.has(name)
    ? null
    : name === 'createPosApiConnector'
      ? 'provider:marketplace'
      : /telegram/i.test(name)
        ? 'provider:telegram'
        : /discord/i.test(name)
          ? 'provider:discord'
          : 'provider:channel';
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'global', 'window', 'self']);
// Node's own network modules: a job reaches the network only through the guard or an adapter.
const NETWORK_MODULES = /^(node:)?(http|https|http2|net|tls|dgram|dns)$|^undici$/;
// What calls the AI endpoint in @ludy/agent: its model and the readers and writers built on it.
const AI_EXPORT = /^chatModel$|^transcribeChunks$|^[A-Z]\w*(Extractor|Reader|Writer)$/;

// Every field of WorkerDeps (a dotted path for a field inside one) and what using it reaches. A field the test does
// not know fails it, so a new network dependency of the worker is classified before it is used. Empty: a service of the
// stack itself (QUEUE_EGRESS in jobs-schema.ts says which).
export const DEPS_REACH: Readonly<Record<string, readonly Reach[]>> = {
  connectionString: [],
  workerDb: [],
  runtime: [],
  store: [],
  // The invoice reader of packages/agent.
  extractor: ['provider:ai'],
  // The speech to text endpoint of packages/agent (#2578, M4b): the recorder's audio goes to the provider the deployment names, in the recorder's own Vy run.
  meetingsTranscribe: ['provider:ai'],
  // Daily Vy meeting brief writer (ADR-0049 amendment, #5073 Step 2b-2): invokes writeBrief over member-scoped facts
  // through the deployment's AI endpoint, bound in kernel.ts via member-vy-ports.ts.
  meetingsBriefWriter: ['provider:ai'],
  // Post-call private Vy meeting summary writer (ADR-0049 2026-12-28 amendment, #13450, Epic #13392; graduated from Step 0 #13461):
  // chains meetings.summary after meetings.transcribe inside member_vy context via member-vy-ports.ts, metered by
  // RunMeter.admit and writing exclusively to the recorder's private member_vy_result row.
  meetingsSummaryWriter: ['provider:ai'],
  // Vy Routines Mode A metered Vietnamese synthesis writer (packages/agent/src/vy-routine.ts, #13366, Step 0 #13385):
  // calls the deployment's AI endpoint under vy.routine_synthesize after deterministic member-scoped domain reads, with
  // deterministic template fallback when AI is off or budget is exhausted. Classified before the field exists (PENDING_DEPS).
  vyRoutineWriter: ['provider:ai'],
  // Dy's words before a customer booking (#6512): the sweep of crm-booking-prep asks the deployment's AI endpoint (InboxReader.meetingBrief) for a short summary written from a contact's deal facts; no customer message, email or phone is in the request. Classified before the field exists (step 0, the PENDING_DEPS pattern).
  bookingBriefReader: ['provider:ai'],
  // Dy's event-driven pre-staged action bundle generator (#9313, graduated from PENDING_DEPS in Step 1): calls packages/agent generator (metered under crm.dy_bundle) for approved triggers when no external sales wake is active.
  dyBundleWriter: ['provider:ai'],
  // Uy's campaign-reply opt-out classifier (#9834, graduated from PENDING_DEPS in Step 1): calls packages/agent classifier (metered under email.reply_opt_out) only after deterministic keyword rules miss and AI is enabled.
  emailReplyOptOutWriter: ['provider:ai'],
  // Dy's recurring retainer renewal check-in drafter (#12304, Wave E2, graduated from Step 0 #12317): calls packages/agent drafter (metered under crm.retainer_renewal_draft) when a renewal cycle opens, with deterministic AI-off fallback; nothing is sent to customers.
  retainerRenewalWriter: ['provider:ai'],
  // The audio extraction of a video-only meeting platform recording (C2a, #3306): the import job streams the video into ludy-media, a service of the stack itself (its network has no route out), which returns
  // mono Opus. The job's call to the platform still goes through guardedStream; this field reaches only ludy-media, so it classifies as nothing. Classified before the field exists (step 0, the PENDING_DEPS pattern).
  meetingsImportExtractor: [],
  // The input cap of ludy-media, a number the import job reads to refuse a recording set before opening any part (#3175, Zoom multi-part join): it reaches nothing. Classified before the field exists (step 0, the PENDING_DEPS pattern).
  meetingsImportMediaInputBytes: [],
  // The reply drafter of packages/agent (CV8, #2310): the model reads a conversation's text and writes a draft.
  conversationWriter: ['provider:ai'],
  // The campaign drafter of packages/agent (ads W1b, #2295): the model reads a Social post and the account's caps and writes
  // a campaign plan, which the system context stores as a draft for a person to read, edit and submit.
  adsCampaignWriter: ['provider:ai'],
  // The AI Creative Asset Studio generator of packages/agent (Wave K2, #13207, graduated from Step 0 #13214): metered image + copy generation with deterministic AI-off fallback.
  adsCreativeWriter: ['provider:ai'],
  // Uy Autopilot metered Vietnamese commentary writer of packages/agent (Wave K4, #13209, graduated from Step 0 #13223): optional numeric-only action explanation through the AI budget meter with deterministic AI-off fallback.
  adsAutopilotNoteWriter: ['provider:ai'],
  // Ludy Flows zero-tool structured AI step runner of packages/agent (#13365, Slice 1a Step 0 #13386): executes ai.classify, ai.extract, ai.summarize, and ai.draft steps through the AI budget meter under 4-level kill switches with deterministic AI-off fallback; nothing is sent externally without human approval.
  flowAiRunner: ['provider:ai'],
  // The provisioning port of packages/agent (#7278, #5673): the sweep that creates an org's default Vy and ends a disabled one calls the agent gateway the operator names in AGENT_GATEWAY_URL
  // (an endpoint outside the deployment, through the adapter's own client, which keeps to that one host); unset, the port is the no-op one and reaches nothing. Classified before the field exists
  // (step 0, the PENDING_DEPS rule below), so the base copy of this suite already knows it when the field lands.
  agentProvisioning: ['provider:agent_gateway'],
  extract: [],
  // Boolean feature flag (AGENT_GATEWAY_VISION_ENABLED, #13114 Slice 3a, graduated from PENDING_DEPS in Slice 3b):
  // passed to internal ludy-extract preparation (no network egress of its own).
  coworkerVision: [],
  inboundDomain: [],
  // Supabase Auth.
  revoker: [],
  instance: [],
  // The build it records in its heartbeat (#1952): an id and a date, reaching nothing.
  build: [],
  refusalTallyRetentionDays: [],
  agentPrograms: [],
  exportSealer: [],
  exportRetentionDays: [],
  evidenceLockDays: [],
  channels: ['publishers', 'provider:channel'],
  'channels.broker': [],
  'channels.publishers': ['publishers'],
  'channels.refreshers': ['provider:channel'],
  // Narrowed external OAuth hub revoker for Social channels drained after disconnect or erase_channel (#9255, #9354): bound to the operator-pinned hub origin over HTTPS with zero redirects.
  'channels.oauthHubRevoker': ['provider:channel'],
  // The bank feed adapters (ADR-0039, #2044): the offline sandbox reaches nothing; a real adapter is classified here,
  // with its provider, before it is added.
  'channels.bankFeeds': [],
  // The bank feed adapters that reach a host (ADR-0039, #2045): a real adapter (Tingee, `bank_tingee`) calls its provider through a host-bound allowlisted fetch, so the field is
  // classified for what it can reach: the providers of @ludy/bank-feed. Only the sync job reaches the field. The sandbox stays in channels.bankFeeds, which reaches nothing.
  'channels.bankFeedHosted': ['provider:bank_feed'],
  // The payment collection adapters that reach a host (Wave 25-1, #12908, Step 0 #12907): a real adapter (Tingee) calls its provider through a host-bound allowlisted fetch, so the field is
  // classified for what it can reach: the providers of @ludy/payment-collection. Only the payment-collection worker job reaches the field. Classified before the field exists (Step 0).
  'channels.paymentCollectionHosted': ['provider:payment_collection'],
  // The payment disbursement sandbox adapter (Wave 26-1, Step 0 #12945, docs/plan/tingee-disbursement.md): offline local sandbox reaches no external host. Classified before the field exists (Step 0).
  'channels.paymentDisbursementSandbox': [],
  // The hosted payment disbursement adapters (Wave 26-1, Step 0 #12945, docs/plan/tingee-disbursement.md): Tingee Chi ho adapter calls open-api.tingee.vn / uat-open-api.tingee.vn through a
  // host-bound allowlisted fetch, reachable only by finance-disbursement-dispatch and finance-disbursement-reconcile. Classified before the field exists (Step 0).
  'channels.paymentDisbursement': ['provider:payment_disbursement'],
  // The ad platform adapters (ADR-0040, #2217, #2218): the offline sandbox reaches nothing, the Meta adapter reaches the
  // Graph API host, and later adapters their own hosts, each bound to them by its allowlisted fetch, so the field is
  // classified for what it can reach: the platforms of @ludy/ad-platform.
  'channels.adPlatforms': ['provider:ad_platform'],
  // The revokers of the ad platforms (ADR-0043 point 4, #2296 W2-1): what the revoke worker may call, as a narrowed view of the writers of
  // @ludy/ad-platform that has `revokeToken` and nothing else (W2-4 adds the one call that pauses an object). Each is bound to its platform's host.
  'channels.adRevokers': ['provider:ad_platform'],
  // The writers of the ad platforms (#2296 W2-3): what the launch job may call to create and change campaigns, the writers of @ludy/ad-platform
  // (the sandbox's reaches nothing, the Meta one the Graph API host, to which its allowlisted fetch binds it). Only the launch job reaches the field.
  'channels.adWriters': ['provider:ad_platform'],
  // The pausers of the ad platforms (#2296 W2-4a): what the pause job may call to pause the objects of a stopped launch, a narrowed view of the writers of
  // @ludy/ad-platform that finds the objects that carry the launch's tag and pauses them, and nothing else (it cannot create, activate or revoke). Each is
  // bound to its platform's host by its allowlisted fetch (the sandbox's reaches nothing). Only the pause job reaches the field.
  'channels.adPausers': ['provider:ad_platform'],
  // The activators of the ad platforms (#2296 W2-4b): what the activation job may call to set the objects of an approved launch to active, one object at a time, a
  // frozen view of @ludy/ad-platform with `activate` and `readStatus` and nothing else (it cannot create, pause or revoke), apart from the writers so the creating view
  // cannot activate. Each is bound to its platform's host by its allowlisted fetch (the sandbox's reaches nothing). Only the activation job reaches the field.
  'channels.adActivators': ['provider:ad_platform'],
  // The managers of the ad platforms (#3835 W4): what the manage job may call to change a live launch's objects, a frozen view of @ludy/ad-platform with a status change (pause,
  // archive and, for an approved resume, the switch-on), the ad set's daily budget and end date, and a read of an object's status, budget and end date, and nothing else (it
  // cannot create, find by a tag or revoke). Each is bound to its platform's host by its allowlisted fetch (the sandbox's reaches nothing). Only the manage job reaches the field.
  // Classified before the field exists (#3835, step one): the base copy of this suite must know it when the field lands.
  'channels.adManagers': ['provider:ad_platform'],
  // The state readers of the ad platforms (#3301): what the account's sync job may call to read the status of the objects of a launch (`GET` of one object, with the review feedback);
  // a frozen view with that one call, never the writer. Each is bound to its platform's host by its allowlisted fetch (the sandbox's reaches nothing). Only the sync job reaches the field.
  // Classified before the field exists (#3301, step 0): the base copy of this suite must know it when the field lands.
  'channels.adStateReaders': ['provider:ad_platform'],
  // The e-invoice provider adapters (ADR-0044, #2502): the offline sandbox reaches nothing, and a real adapter its provider's own hosts, each bound to them by its
  // allowlisted fetch, so the field is classified for what it can reach: the providers of @ludy/einvoice. Only the issue job reaches the field.
  'channels.einvoiceProviders': ['provider:einvoice'],
  // The marketplace providers of modules/finance (#2519): the offline sandbox reaches no host, and a real adapter binds its API and token calls to its platform's allowlisted hosts through hostBoundFetch. Only the poll job reaches the field.
  'channels.marketplaceProviders': ['provider:marketplace'],
  // Optional read-only Vietnamese SME POS connector options (KiotViet, Sapo, Haravan; Wave 40-2, Refs #13957):
  // strictly pinned HTTPS hosts on QUEUES.marketplacePoll, zero writes, optional injected fetchImpl for DB tests.
  // Classified before the field exists (step 0: the base copy of this suite must know it when #13957 lands).
  'channels.posConnectorOptions': ['provider:marketplace'],
  // The marketplace stock write-back writers of modules/finance (#7360, Build 14e-1, step 0; Refs #2525): write-only stock adapters separate from the read-only order readers.
  // The offline sandbox reaches no host, and dormant real writers bind strictly to their platform's allowlisted hosts via hostBoundFetch (zero redirects). Only the stock push job reaches the field.
  // Classified before the field exists (step 0, as for channels.misaAmis and channels.shippingCarriers: the base copy of this suite must know it when the field lands).
  'channels.marketplaceStockWriters': ['provider:marketplace'],
  // The MISA AMIS Kế toán client (@ludy/misa-amis, #3854 S2b, #3885): one client built from the deployment's integrator ClientID over a transport bound to developer.misa.vn by the egress guard
  // (guardedRequest, https and that host only). Only the connection-test job reaches the field (a later slice's push job adds itself). Classified before the field exists (step 0, the base copy of
  // this suite must know it when the field lands).
  'channels.misaAmis': ['provider:misa_amis'],
  // The MISA ASP client (the same adapter on ASP's paths, #4103 S2, #4111): built from the deployment's own ClientID for that product over the same transport, so the same host (developer.misa.vn) and the
  // same guard. Only the connection-test job reaches the field so far (a later slice's push job adds itself). Classified before the field exists (step 0, as for `channels.misaAmis`: the base copy of
  // this suite must know it when the field lands).
  'channels.misaAsp': ['provider:misa_amis'],
  // The outside calendar adapters (#2123, #5521): Google and Microsoft Calendar hosts (provider:channel) plus
  // member-named CalDAV hosts through the egress guard (tenant_url).
  'channels.calendars': ['provider:channel', 'tenant_url'],
  // The meeting platform adapters (meetings integrations C1, #3173): the offline sandbox reaches nothing, and a real adapter (Google Meet, Zoom, Teams: C2 to C4) its platform's own API hosts, each bound to them by its allowlisted
  // fetch; the file itself is downloaded by the import job through guardedStream, so the field is classified for what it can reach: the platforms of @ludy/channel. Only the import job and its sweep reach the field.
  'channels.meetingPlatforms': ['provider:channel'],
  // The GitHub API adapter for modules/projects (@ludy/github, ADR-0060, #5157 Step 0 / #5158 Slice 1 / #5159 Slice 2): bound strictly to https://api.github.com via guardedRequest/egressFetch (maxRedirects: 0, private-IP DNS pinning).
  // Reached only by projects-github-hydrate and projects-github-outbound. Classified before the field exists (step 0, as for channels.misaAmis: the base copy of this suite must know it when the field lands).
  'channels.github': ['provider:github'],
  // The GitLab API adapter for modules/projects (#7030 Step 0 / #7031 Slice 1, Wave 15B): fixed-host https://gitlab.com/api/v4 via guardedRequest (maxRedirects: 0, private-IP DNS pinning).
  // Classified before the field exists (step 0, as for channels.github: the base copy of this suite must know it when the field lands).
  'channels.gitlab': ['provider:gitlab'],
  // The Bitbucket API adapter for modules/projects (#7030 Step 0 / #7031 Slice 1, Wave 15B): fixed-host https://api.bitbucket.org/2.0 via guardedRequest (maxRedirects: 0, private-IP DNS pinning).
  // Classified before the field exists (step 0, as for channels.github: the base copy of this suite must know it when the field lands).
  'channels.bitbucket': ['provider:bitbucket'],
  // The shipping carrier adapters for modules/crm (#6823, GHN first carrier): bound strictly to the carrier's official API hosts (online-gateway.ghn.vn / dev-online-gateway.ghn.vn) via guardedRequest/egressFetch (maxRedirects: 0).
  // Reached only by the CRM shipping worker job(s). Classified before the field exists (step 0, as for channels.misaAmis and channels.github: the base copy of this suite must know it when the field lands).
  'channels.shippingCarriers': ['provider:shipping'],
  // The Ludy Mail provider adapters (@ludy/mail, #13355, Step 0 #13404, ADR-0071): Gmail OAuth/API hosts (provider:gmail), Microsoft Graph OAuth/API hosts (provider:outlook), and tenant-supplied IMAP/SMTP hosts over guardedTlsConnect (tenant_url).
  // Reached only by mail-sync and mail-send worker jobs. Classified before the field exists (step 0, as for channels.calendars and channels.shippingCarriers).
  'channels.mailProviders': ['provider:gmail', 'provider:outlook', 'tenant_url'],
  // The Ludy Mail Phase 2 hosted mailbox provisioning adapter (@ludy/mail MailboxProvisioningAdapter, #13355, Step 0b #13495, ADR-0071):
  // sandbox and external_imap make zero network calls; stalwart calls the operator-configured MAIL_PROVISION_ADMIN_URL with SSRF/HTTPS validation and redirect: 'manual' (mirroring agentProvisioning: ['provider:agent_gateway']).
  // Classified before the field exists (Step 0b, as for channels.mailProviders and channels.shippingCarriers).
  'channels.mailProvisioning': ['provider:mail_provisioning'],
  publicUrl: [],
  // Where the links in mail and chat alerts open the web app (APP_URL, #2261): a string, no egress.
  appUrl: [],
  brand: [],
  mail: ['provider:mail'],
  // Sender domain DNS TXT lookups (#540, Step 1 of 2) and Ludy Mail Phase 2 hosted custom-domain MX/SPF/DKIM/DMARC DNS lookups (#13355, Step 0b #13495):
  // rides deps.mail?.dns (@ludy/mail), resolver queries only (no HTTP); used by emailDomainCheck and mailDomainCheck in worker.ts.
  'mail.dns': ['provider:mail'],
  push: ['tenant_url'],
  'push.brand': [],
  // Mobile native push adapter (#4883): optional open NativePushSender interface passed through KernelAdapters (unset on self-host);
  // only the kernel-native-push job reaches it, with content-free notification payloads (title/kind + deep-link path/id only).
  nativePush: ['provider:native_push'],
  archive: [],
  usageLimits: [],
  // The operator's alert webhook.
  securityAlerts: ['provider:alert'],
  'securityAlerts.thresholds': [],
  aiPrice: [],
  outboxLagPauseSeconds: [],
};

// The WorkerDeps fields DEPS_REACH classifies before the field exists, each with the issue that adds it. This
// directory runs from the base branch on a protected-path PR, so a new field lands in two steps (#1663): its
// classification here first, which passes both the PR's own copy and the base one, then the field in a later PR, whose
// base copy already knows it. Remove the entry once the field is on the base branch.
export const PENDING_DEPS: Readonly<Record<string, string>> = {
  meetingsBriefWriter: '#5073',
};

// What the classification of WorkerDeps gets wrong (#1663), given its top-level fields: a field DEPS_REACH does not
// classify fails (the safety direction: a new dependency is classified before it is used), and so does an entry for a
// field WorkerDeps does not have, unless PENDING_DEPS names it with an issue.
export function depsCoverage(fields: readonly string[], reach: Readonly<Record<string, unknown>>, pending: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  const classified = new Set(Object.keys(reach).map((k) => k.split('.')[0] as string));
  for (const field of fields) if (!classified.has(field)) problems.push(`WorkerDeps field ${field} is not classified in DEPS_REACH`);
  for (const field of classified) {
    if (fields.includes(field)) continue;
    if (!(field in pending)) problems.push(`DEPS_REACH classifies ${field}, which WorkerDeps does not have; to land it first, name it in PENDING_DEPS with the issue that adds it`);
    else if (!/^#\d+$/.test(pending[field] ?? '')) problems.push(`PENDING_DEPS names ${field} without an issue (#<number>)`);
  }
  return problems;
}

interface Site {
  file: string;
  line: number;
}

export interface WorkSite extends Site {
  queues: readonly string[];
  reaches: ReadonlySet<Reach>;
}

export interface SendSite extends Site {
  queues: readonly string[];
  // The outbox events that lead to it, inside the relay; null outside it, or when the test cannot read its condition.
  events: readonly string[] | null;
  // 'the outbox relay', '<queue> handler' inside a boss.work() handler, or the function it is in.
  within: string;
}

export type OtherSendWhy = { command: string } | { commands: readonly [string, ...string[]] } | { reason: string };

// Composite key for a send outside the outbox relay: both the enclosing site (`within`) and the target queue, so a
// second send from the same function to another queue with egress cannot pass under the first entry's reason (#4210).
export const otherSendKey = (within: string, queue: string): string => `${within} -> ${queue}`;

// Distinct `(within, queue)` keys of sends outside the outbox relay whose target queue declares network egress.
export function otherSendKeys(sends: readonly SendSite[], hasEgress: (queue: string) => boolean): string[] {
  const keys = new Set<string>();
  for (const site of sends) {
    if (site.within === 'the outbox relay') continue;
    for (const queue of site.queues) {
      if (hasEgress(queue)) keys.add(otherSendKey(site.within, queue));
    }
  }
  return [...keys].sort();
}

// What the OTHER_SENDS review table gets wrong (#4210): every `(within, queue)` send outside the relay to a queue with
// egress must be listed with a non-empty command list or reason, and no listed key may be absent unless
// OTHER_SENDS_PENDING names it with an issue (#<number>). Returns the failing problem strings and the active reviewed entries.
export function otherSendCoverage(
  found: readonly string[],
  entries: Readonly<Record<string, OtherSendWhy>>,
  pending: Readonly<Record<string, string>>,
): { problems: string[]; reviewed: Readonly<Record<string, OtherSendWhy>> } {
  const problems: string[] = [];
  const foundSet = new Set(found);
  for (const key of found) {
    if (!Object.hasOwn(entries, key)) {
      problems.push(`${key}: sends to a queue with egress outside the outbox relay without a reviewed entry in OTHER_SENDS`);
    }
  }
  for (const [key, why] of Object.entries(entries)) {
    if ('command' in why && why.command.trim().length === 0) {
      problems.push(`${key}: OTHER_SENDS entry has an empty command`);
    } else if ('commands' in why && (why.commands.length === 0 || why.commands.some((c) => c.trim().length === 0))) {
      problems.push(`${key}: OTHER_SENDS entry has an empty commands list`);
    } else if ('reason' in why && why.reason.trim().length === 0) {
      problems.push(`${key}: OTHER_SENDS entry has an empty reason`);
    }
    if (foundSet.has(key)) continue;
    if (!Object.hasOwn(pending, key)) {
      problems.push(`${key}: listed in OTHER_SENDS but not found in the sources; remove it or name it in OTHER_SENDS_PENDING with the issue that adds it`);
    }
  }
  for (const [key, issue] of Object.entries(pending)) {
    if (!Object.hasOwn(entries, key)) {
      problems.push(`${key}: listed in OTHER_SENDS_PENDING without a reviewed entry in OTHER_SENDS`);
    }
    if (!/^#\d+$/.test(issue)) {
      problems.push(`${key}: OTHER_SENDS_PENDING names it without an issue (#<number>)`);
    }
  }
  const reviewed: Record<string, OtherSendWhy> = {};
  for (const [key, why] of Object.entries(entries)) {
    if (foundSet.has(key) || !Object.hasOwn(pending, key)) {
      reviewed[key] = why;
    }
  }
  return { problems, reviewed };
}

interface Source {
  path: string;
  text: string;
  program: N;
}

const parents = new WeakMap<N, N>();
const sourceOf = new WeakMap<N, Source>();
const isNode = (v: unknown): v is N => typeof v === 'object' && v !== null && typeof (v as N).type === 'string';

// The children of a node, every key but its position.
function children(node: N): N[] {
  const out: N[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'start' || key === 'end' || key === 'type') continue;
    if (Array.isArray(value)) for (const v of value) if (isNode(v)) out.push(v);
    if (isNode(value)) out.push(value);
  }
  return out;
}

function each(node: N, fn: (n: N) => void): void {
  fn(node);
  for (const child of children(node)) each(child, fn);
}

// The sources read, by path from the repository root; `overrides` replaces a file's text (planted sources).
// An optional `base` shares immutable parsed ASTs for non-overridden on-disk files so planted-source cases do not re-parse the repo.
export class Sources {
  readonly #files = new Map<string, Source>();
  readonly #base: Sources | undefined;
  readonly overrides: Readonly<Record<string, string>>;
  constructor(overrides: Readonly<Record<string, string>> = {}, base?: Sources) {
    this.overrides = overrides;
    this.#base = base;
  }

  get(path: string): Source {
    let file = this.#files.get(path);
    if (!file) {
      if (this.#base && !Object.hasOwn(this.overrides, path)) {
        return this.#base.get(path);
      }
      const text = Object.hasOwn(this.overrides, path) ? (this.overrides[path] as string) : readFileSync(join(ROOT, path), 'utf8');
      const program = parseAst(text, { lang: 'ts' } as never) as unknown as N;
      file = { path, text, program };
      const link = (node: N) => {
        sourceOf.set(node, file as Source);
        for (const child of children(node)) {
          parents.set(child, node);
          link(child);
        }
      };
      link(program);
      this.#files.set(path, file);
    }
    return file;
  }

  // Every .ts source under the directories, tests aside, planted ones included.
  list(dirs: readonly string[]): string[] {
    const out = new Set<string>();
    const source = (name: string) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts');
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && entry.name !== 'test' && entry.name !== 'dist') walk(path);
        } else if (source(entry.name)) out.add(path);
      }
    };
    for (const dir of dirs) {
      if (existsSync(join(ROOT, dir))) walk(dir);
      for (const path of Object.keys(this.overrides)) if (path.startsWith(`${dir}/`) && source(path)) out.add(path);
      for (let cur = this.#base; cur; cur = cur.#base) {
        for (const path of Object.keys(cur.overrides)) if (path.startsWith(`${dir}/`) && source(path)) out.add(path);
      }
    }
    return [...out].sort();
  }
}

const parentOf = (node: N): N | undefined => parents.get(node);
const fileOf = (node: N): string => sourceOf.get(node)?.path ?? '?';
const textOf = (node: N): string => sourceOf.get(node)?.text.slice(node.start, node.end) ?? '?';
function lineOf(node: N): number {
  const text = sourceOf.get(node)?.text ?? '';
  let line = 1;
  for (let i = 0; i < node.start; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}
const at = (node: N) => `${fileOf(node)}:${lineOf(node)}`;

const isFunction = (n: N) => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

// The identifiers a binding pattern declares, with the node each one maps to.
function patternNames(pattern: N | null, out: N[] = []): N[] {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') out.push(pattern);
  else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out);
  else if (pattern.type === 'RestElement') patternNames(pattern.argument, out);
  else if (pattern.type === 'ArrayPattern') for (const e of pattern.elements) patternNames(e, out);
  else if (pattern.type === 'ObjectPattern') for (const p of pattern.properties) patternNames(p.type === 'RestElement' ? p : p.value, out);
  else if (pattern.type === 'TSParameterProperty') patternNames(pattern.parameter, out);
  return out;
}

// A declaration: a VariableDeclarator, a parameter's identifier, a function or class declaration, or an import
// specifier.
type Declaration = N;
const scopes = new WeakMap<N, Map<string, Declaration>>();

// The declarations a scope introduces, by name.
function scopeDeclarations(scope: N): Map<string, Declaration> {
  const cached = scopes.get(scope);
  if (cached) return cached;
  const out = new Map<string, Declaration>();
  const addVariables = (decl: N) => {
    for (const d of decl.declarations as N[]) for (const id of patternNames(d.id)) out.set(id.name, d);
  };
  const statements: N[] | null =
    scope.type === 'Program' || scope.type === 'BlockStatement' || scope.type === 'StaticBlock' ? scope.body : scope.type === 'SwitchCase' ? scope.consequent : null;
  for (const raw of statements ?? []) {
    const s: N = (raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration') && raw.declaration ? raw.declaration : raw;
    if (s.type === 'VariableDeclaration') addVariables(s);
    else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id) out.set(s.id.name, s);
    else if (s.type === 'ImportDeclaration' && s.importKind !== 'type') {
      for (const spec of s.specifiers as N[]) if (spec.importKind !== 'type') out.set(spec.local.name, spec);
    }
  }
  if (isFunction(scope)) {
    for (const p of scope.params as N[]) for (const id of patternNames(p)) out.set(id.name, id);
    if (scope.type === 'FunctionExpression' && scope.id) out.set(scope.id.name, scope);
  }
  if (scope.type === 'ForStatement' && scope.init?.type === 'VariableDeclaration') addVariables(scope.init);
  if ((scope.type === 'ForOfStatement' || scope.type === 'ForInStatement') && scope.left.type === 'VariableDeclaration') addVariables(scope.left);
  if (scope.type === 'CatchClause' && scope.param) for (const id of patternNames(scope.param)) out.set(id.name, id);
  scopes.set(scope, out);
  return out;
}

// The declaration an identifier refers to, by lexical scope; undefined for a global.
function declarationOf(id: N): Declaration | undefined {
  for (let node = parentOf(id); node; node = parentOf(node)) {
    const found = scopeDeclarations(node).get(id.name);
    if (found) return found;
  }
  return undefined;
}

// Keys that hold types, never values.
const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeArguments', 'implements', 'decorators']);
const VALUE_TS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);

// Calls fn on every identifier of the subtree that refers to a value (not a property name, a declared name, a label
// or a type).
function eachReference(node: N, fn: (id: N) => void): void {
  if (node.type.startsWith('TS') && !VALUE_TS.has(node.type)) return;
  switch (node.type) {
    case 'Identifier':
      fn(node);
      return;
    case 'MemberExpression':
      eachReference(node.object, fn);
      if (node.computed) eachReference(node.property, fn);
      return;
    case 'Property':
    case 'PropertyDefinition':
    case 'MethodDefinition':
      if (node.computed) eachReference(node.key, fn);
      if (node.value) eachReference(node.value, fn);
      return;
    case 'VariableDeclarator':
      if (node.init) eachReference(node.init, fn);
      return;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (node.body) eachReference(node.body, fn);
      return;
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (node.superClass) eachReference(node.superClass, fn);
      eachReference(node.body, fn);
      return;
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      if (node.type === 'LabeledStatement') eachReference(node.body, fn);
      return;
    case 'ExportNamedDeclaration':
      if (node.declaration) eachReference(node.declaration, fn);
      return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (TYPE_KEYS.has(key)) continue;
    if (Array.isArray(value)) for (const v of value) if (isNode(v)) eachReference(v, fn);
    if (isNode(value)) eachReference(value, fn);
  }
}

// The module an import specifier names, as a repository path for a relative one.
function importTarget(spec: N): { module: string; name: string; path: string | null } {
  const decl = parentOf(spec) as N;
  const module = decl.source.value as string;
  const name = spec.type === 'ImportSpecifier' ? (spec.imported.name ?? spec.imported.value) : spec.type === 'ImportDefaultSpecifier' ? 'default' : '*';
  const path = module.startsWith('.') ? relative(ROOT, resolve(ROOT, dirname(fileOf(spec)), module)).replaceAll('\\', '/') : null;
  return { module, name, path };
}
const isImport = (decl: N) => decl.type === 'ImportSpecifier' || decl.type === 'ImportDefaultSpecifier' || decl.type === 'ImportNamespaceSpecifier';

// The top-level declaration a file exports under a name.
const exported = (file: Source, name: string): Declaration | undefined => scopeDeclarations(file.program).get(name);

// A const declarator with an initializer.
const isConst = (decl: N) => decl.type === 'VariableDeclarator' && decl.init && parentOf(decl)?.kind === 'const';

// Values the evaluator may read: package imports by name, and calls whose result is a known set (socialPublishQueue).
export interface Known {
  imports: Readonly<Record<string, unknown>>;
  calls: Readonly<Record<string, readonly string[]>>;
}

// The value of a constant expression: literals, arrays, objects, `as const`, sets, conditionals (both sides, as a
// list), constants of the same file or one it imports, and the known package imports. Throws on anything else.
function evaluate(expr: N, sources: Sources, known: Known): unknown {
  const ev = (e: N): unknown => evaluate(e, sources, known);
  const fail = () => new Error(`cannot evaluate ${textOf(expr)} (${at(expr)})`);
  switch (expr.type) {
    case 'Literal':
      return expr.value;
    case 'TemplateLiteral':
      if (expr.expressions.length > 0) throw fail();
      return expr.quasis[0].value.cooked;
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return ev(expr.expression);
    case 'ArrayExpression':
      return (expr.elements as N[]).flatMap((e) => (e.type === 'SpreadElement' ? (ev(e.argument) as unknown[]) : [ev(e)]));
    case 'ConditionalExpression':
      return [...[ev(expr.consequent)].flat(), ...[ev(expr.alternate)].flat()];
    case 'NewExpression':
      if (expr.callee.type === 'Identifier' && expr.callee.name === 'Set' && expr.arguments[0]) return ev(expr.arguments[0]);
      throw fail();
    case 'ObjectExpression': {
      const out: Record<string, unknown> = {};
      for (const p of expr.properties as N[]) {
        if (p.type !== 'Property') throw fail();
        const key = p.computed ? String(ev(p.key)) : p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
        out[key] = ev(p.value);
      }
      return out;
    }
    case 'MemberExpression': {
      if (expr.computed) throw fail();
      const target = ev(expr.object) as Record<string, unknown>;
      if (target === null || typeof target !== 'object' || !Object.hasOwn(target, expr.property.name)) throw fail();
      return target[expr.property.name];
    }
    case 'CallExpression':
      if (expr.callee.type === 'Identifier' && Object.hasOwn(known.calls, expr.callee.name)) return known.calls[expr.callee.name];
      throw fail();
    case 'Identifier': {
      const decl = declarationOf(expr);
      if (decl && isConst(decl) && decl.id.type === 'Identifier') return ev(decl.init);
      if (decl && isImport(decl)) {
        const target = importTarget(decl);
        if (target.path) {
          const there = exported(sources.get(target.path), target.name);
          if (there && isConst(there)) return ev(there.init);
        } else if (Object.hasOwn(known.imports, target.name)) return known.imports[target.name];
      }
      throw fail();
    }
  }
  throw fail();
}

// The queues a queue expression names.
function queuesOf(expr: N, sources: Sources, known: Known): string[] {
  const list = [evaluate(expr, sources, known)].flat();
  if (list.length === 0 || list.some((q) => typeof q !== 'string')) throw new Error(`not a queue name: ${textOf(expr)} (${at(expr)})`);
  return list as string[];
}

// The startWorker parameter whose fields DEPS_REACH classifies.
const isDepsParam = (decl: Declaration | undefined): boolean =>
  decl !== undefined &&
  decl.type === 'Identifier' &&
  decl.typeAnnotation?.typeAnnotation?.type === 'TSTypeReference' &&
  decl.typeAnnotation.typeAnnotation.typeName?.name === 'WorkerDeps';

// The WorkerDeps path an expression stands for (deps.channels.publishers -> ['channels', 'publishers']), or null.
function depsPath(expr: N): string[] | null {
  if (expr.type === 'ChainExpression' || expr.type === 'TSNonNullExpression' || expr.type === 'ParenthesizedExpression') return depsPath(expr.expression);
  if (expr.type === 'MemberExpression' && !expr.computed) {
    const base = depsPath(expr.object);
    return base ? [...base, expr.property.name] : null;
  }
  if (expr.type === 'Identifier') {
    const decl = declarationOf(expr);
    if (isDepsParam(decl)) return [];
    if (decl?.type === 'VariableDeclarator' && decl.id.type === 'Identifier' && decl.init) return depsPath(decl.init);
  }
  return null;
}

function depsReach(path: readonly string[], node: N): readonly Reach[] {
  if (path.length === 0) throw new Error(`the whole of WorkerDeps is passed on at ${at(node)}: pass the fields it needs`);
  for (let n = path.length; n > 0; n--) {
    const key = path.slice(0, n).join('.');
    if (Object.hasOwn(DEPS_REACH, key)) return DEPS_REACH[key] as readonly Reach[];
  }
  throw new Error(`WorkerDeps field ${path[0]} is not classified in DEPS_REACH (apps/kernel/test/invariant/job-egress.ts)`);
}

// A use that only tests the value (`if (deps.push)`, `!channels`, `social && deps.channels ? ...`) or names it for
// later (`const mail = deps.mail`, followed where the name is used): it reaches nothing by itself.
function tested(node: N, inside = false): boolean {
  const p = parentOf(node);
  if (!p) return false;
  if ((p.type === 'IfStatement' || p.type === 'ConditionalExpression' || p.type === 'WhileStatement') && p.test === node) return true;
  if (p.type === 'UnaryExpression' && p.operator === '!') return true;
  if (p.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(p.operator)) return true;
  // Only a plain alias: `const c = a && deps.channels` hands the value on.
  if (p.type === 'VariableDeclarator' && p.init === node) return !inside;
  if (p.type === 'LogicalExpression' || p.type === 'ParenthesizedExpression' || p.type === 'TSNonNullExpression') return tested(p, inside || p.type === 'LogicalExpression');
  return false;
}

// What a node's code reaches, following what it refers to.
export function reachOf(root: N, sources: Sources): Set<Reach> {
  const out = new Set<Reach>();
  const seen = new Set<N>();
  // A use of WorkerDeps: at `base` for a field destructured from it, else wherever the expression points.
  const useDeps = (id: N, base?: readonly string[]) => {
    // The longest property chain from the use: deps.channels.broker is one use of channels.broker.
    let top = id;
    const chain: string[] = [];
    for (;;) {
      const p = parentOf(top);
      if (p && p.type === 'MemberExpression' && p.object === top && !p.computed) {
        chain.push(p.property.name);
        top = p;
      } else if (p && (p.type === 'ChainExpression' || p.type === 'TSNonNullExpression')) top = p;
      else break;
    }
    if (tested(top)) return;
    for (const r of depsReach(base ? [...base, ...chain] : (depsPath(top) as string[]), id)) out.add(r);
  };
  // The field of WorkerDeps a name destructured from it stands for: `const { sender } = deps.push`.
  const destructured = (decl: N, id: N): string[] | null => {
    if (decl.type !== 'VariableDeclarator' || decl.id.type !== 'ObjectPattern' || !decl.init) return null;
    const base = depsPath(decl.init);
    if (base === null) return null;
    for (const p of decl.id.properties as N[]) {
      const value = p.type === 'Property' ? (p.value.type === 'AssignmentPattern' ? p.value.left : p.value) : null;
      if (value?.type === 'Identifier' && value.name === id.name && !p.computed) return [...base, p.key.name];
    }
    throw new Error(`${at(id)}: destructure WorkerDeps one field at a time, by name`);
  };
  const follow = (node: N) => {
    if (seen.has(node)) return;
    seen.add(node);
    eachReference(node, (id) => {
      const decl = declarationOf(id);
      if (!decl) {
        const p = parentOf(id);
        // fetch itself, or through a global object (globalThis.fetch, window.fetch).
        if (id.name === 'fetch' || (GLOBAL_OBJECTS.has(id.name) && p?.type === 'MemberExpression' && p.object === id && (p.computed ? p.property.value : p.property.name) === 'fetch')) {
          out.add('raw_network');
        }
        return;
      }
      if (isDepsParam(decl) || (decl.type === 'VariableDeclarator' && decl.id.type === 'Identifier' && decl.init && depsPath(decl.init) !== null)) {
        useDeps(id);
        return;
      }
      const field = destructured(decl, id);
      if (field) {
        useDeps(id, field);
        return;
      }
      if (isImport(decl)) {
        const target = importTarget(decl);
        const whole = decl.type === 'ImportNamespaceSpecifier';
        if (NETWORK_MODULES.test(target.module)) out.add('raw_network');
        else if (target.module === '@ludy/kernel-runtime' && (whole || GUARDS.has(target.name))) out.add('tenant_url');
        else if (target.module === '@ludy/channel') {
          const reach = whole ? 'provider:channel' : channelReach(target.name);
          if (reach) out.add(reach);
        } else if (target.module === '@ludy/agent' && (whole || AI_EXPORT.test(target.name))) out.add('provider:ai');
        else if (target.path?.startsWith(`${KERNEL_SRC}/`)) {
          const there = exported(sources.get(target.path), target.name);
          if (!there) throw new Error(`${target.path} exports no ${target.name} (imported at ${at(id)})`);
          follow(there);
        }
        return;
      }
      // A parameter (other than deps) is the caller's to pass; its value was followed where it was made.
      if (decl.type === 'Identifier') return;
      follow(decl);
    });
  };
  follow(root);
  return out;
}

const bossCall = (node: N, method: string): boolean =>
  node.type === 'CallExpression' &&
  node.callee.type === 'MemberExpression' &&
  !node.callee.computed &&
  node.callee.property.name === method &&
  node.callee.object.type === 'Identifier' &&
  node.callee.object.name === 'boss';

// Every boss.work() in the worker, with its queues and what its handler reaches.
export function workSites(sources: Sources, known: Known, file = `${KERNEL_SRC}/worker.ts`): WorkSite[] {
  const out: WorkSite[] = [];
  each(sources.get(file).program, (node) => {
    if (!bossCall(node, 'work')) return;
    const queue = node.arguments[0];
    const handler = node.arguments.at(-1);
    if (!queue || !handler || !isFunction(handler)) throw new Error(`boss.work without a queue and a handler at ${at(node)}`);
    out.push({ file, line: lineOf(node), queues: queuesOf(queue, sources, known), reaches: reachOf(handler, sources) });
  });
  return out;
}

const readable = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

// The outbox events a relay condition admits: row.type === X, X.has(row.type), X.includes(row.type),
// Object.hasOwn(X, row.type), joined by || (any) and && (the side that names events).
function eventsOf(cond: N, sources: Sources, known: Known): string[] | null {
  const isType = (e: N | undefined) => e?.type === 'MemberExpression' && !e.computed && e.property.name === 'type' && e.object.type === 'Identifier' && e.object.name === 'row';
  const list = (e: N): string[] => {
    const v = evaluate(e, sources, known);
    return (Array.isArray(v) ? v : typeof v === 'object' && v !== null ? Object.keys(v) : [v]).map(String);
  };
  if (cond.type === 'ParenthesizedExpression') return eventsOf(cond.expression, sources, known);
  if (cond.type === 'BinaryExpression' && cond.operator === '===') {
    if (isType(cond.left)) return list(cond.right);
    if (isType(cond.right)) return list(cond.left);
    return null;
  }
  if (cond.type === 'LogicalExpression' && (cond.operator === '||' || cond.operator === '&&')) {
    const left = eventsOf(cond.left, sources, known);
    const right = eventsOf(cond.right, sources, known);
    if (cond.operator === '||') return left === null || right === null ? null : [...left, ...right];
    if (left && right) return left.filter((e) => right.includes(e));
    return left ?? right;
  }
  if (cond.type === 'CallExpression' && cond.callee.type === 'MemberExpression' && !cond.callee.computed) {
    const [arg0, arg1] = cond.arguments as N[];
    const method = cond.callee.property.name;
    if ((method === 'has' || method === 'includes') && isType(arg0)) return list(cond.callee.object);
    if (method === 'hasOwn' && arg0 && isType(arg1)) return list(arg0);
  }
  return null;
}

type Route = { events: readonly string[] | null; within: string };

// How a node is reached: from the relay (with the events of the conditions around it), from a boss.work() handler, or
// from a named function. A function of the same file the relay calls is followed into the relay; its other callers
// are named by where they are.
function routesOf(node: N, sources: Sources, known: Known, seen: Set<N> = new Set()): Route[] {
  let events: string[] | null = null;
  let child = node;
  for (let p = parentOf(node); p; child = p, p = parentOf(p)) {
    if (p.type === 'IfStatement' && p.consequent === child) events = events ?? readable(() => eventsOf(p.test, sources, known));
    if (p.type === 'ConditionalExpression' && p.consequent === child) events = events ?? readable(() => eventsOf(p.test, sources, known));
    const call = parentOf(p);
    // The relay: the callback over the rows ludy_kernel.outbox_claim returned.
    if (p.type === 'ArrowFunctionExpression' && call?.type === 'CallExpression' && textOf(call.callee) === 'rows.map') {
      let block: N | undefined = call;
      while (block && block.type !== 'BlockStatement') block = parentOf(block);
      const blockText = block === undefined ? '' : textOf(block);
      if (blockText.includes('crove_kernel.outbox_claim(') || blockText.includes('ludy_kernel.outbox_claim(')) return [{ events, within: 'the outbox relay' }];
    }
    if (bossCall(p, 'work') && p.arguments.at(-1) === child) return [{ events: null, within: `${queuesOf(p.arguments[0], sources, known).join(', ')} handler` }];
    const holder = p.type === 'FunctionDeclaration' && p.id ? p : isFunction(p) && parentOf(p)?.type === 'VariableDeclarator' && parentOf(p)?.id.type === 'Identifier' ? parentOf(p) : null;
    if (!holder) continue;
    const name: string = holder.id.name;
    if (seen.has(holder)) return [];
    seen.add(holder);
    const refs: N[] = [];
    eachReference(sources.get(fileOf(holder)).program, (id) => {
      if (id.name === name && declarationOf(id) === holder) refs.push(id);
    });
    // A caller that is neither the relay nor a handler (a sweep on a timer) is named by this function.
    const routes = refs
      .flatMap((ref) => routesOf(ref, sources, known, seen))
      .map((r) => (r.within === 'the outbox relay' || r.within.endsWith(' handler') ? { events: events ?? r.events, within: r.within } : { events: null, within: name }));
    return routes.length > 0 ? routes : [{ events: null, within: name }];
  }
  return [{ events: null, within: '(top level)' }];
}

// Every boss.send() and boss.schedule() of the kernel's own files, once per way it is reached.
export function sendSites(sources: Sources, known: Known, files = sources.list([KERNEL_SRC])): SendSite[] {
  const out: SendSite[] = [];
  for (const file of files) {
    each(sources.get(file).program, (node) => {
      if (!bossCall(node, 'send') && !bossCall(node, 'schedule')) return;
      const queue = node.arguments[0];
      if (!queue) throw new Error(`boss call without a queue at ${at(node)}`);
      const queues = queuesOf(queue, sources, known);
      for (const route of routesOf(node, sources, known)) {
        out.push({ file, line: lineOf(node), queues, events: route.within === 'the outbox relay' ? route.events : null, within: route.within });
      }
    });
  }
  return out;
}

// Whether a declaration is exported: in its statement, in an export list or as the default.
function isExported(holder: Declaration, sources: Sources): boolean {
  const statement = (holder.type === 'VariableDeclarator' ? parentOf(holder) : holder) as N;
  const up = parentOf(statement)?.type;
  if (up === 'ExportNamedDeclaration' || up === 'ExportDefaultDeclaration') return true;
  const name: string = holder.id.name;
  return (sources.get(fileOf(holder)).program.body as N[]).some(
    (s) =>
      (s.type === 'ExportNamedDeclaration' && !s.declaration && (s.specifiers as N[]).some((spec) => spec.local.name === name)) ||
      (s.type === 'ExportDefaultDeclaration' && s.declaration.type === 'Identifier' && s.declaration.name === name),
  );
}

// Whether the constant an identifier names (in its own file, or the file it is imported from) is written to after its
// declaration: a property assigned or deleted, or Object.assign() or Object.defineProperty() on it.
function written(id: N, sources: Sources): boolean {
  let decl = declarationOf(id);
  if (decl && isImport(decl)) {
    const target = importTarget(decl);
    // A package's constant: the known imports are the test's own values.
    if (!target.path) return false;
    decl = exported(sources.get(target.path), target.name);
  }
  if (!decl) return true;
  const same = (n: N | undefined) => n !== undefined && strip(n).type === 'Identifier' && declarationOf(strip(n)) === decl;
  let found = false;
  each(sources.get(fileOf(decl)).program, (n) => {
    if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && same(n.left.object)) found = true;
    if (n.type === 'UnaryExpression' && n.operator === 'delete' && n.argument.type === 'MemberExpression' && same(n.argument.object)) found = true;
    if (n.type === 'CallExpression' && ['Object.assign', 'Object.defineProperty', 'Object.defineProperties'].includes(textOf(n.callee)) && same(n.arguments[0])) found = true;
  });
  return found;
}

const strip = (e: N): N => (VALUE_TS.has(e.type) || e.type === 'ParenthesizedExpression' ? strip(e.expression) : e);

// The strings an expression may be: a constant (evaluate()), any value of a constant table indexed by something else
// (PROPOSAL_PREPARERS[input.command]), a const alias of one, or a parameter, through every call of its function in its
// file (a factory's `name`, a helper's command name). Throws on anything else.
function valuesOf(expr: N, sources: Sources, known: Known, seen: Set<N> = new Set()): string[] {
  const strings = (v: unknown): string[] => {
    const list = [v].flat();
    if (list.length === 0 || list.some((s) => typeof s !== 'string')) throw new Error(`not a command name: ${textOf(expr)} (${at(expr)})`);
    return list as string[];
  };
  const direct = readable(() => evaluate(expr, sources, known));
  if (direct !== null) return strings(direct);
  const fail = () => new Error(`cannot read ${textOf(expr)} (${at(expr)})`);
  const e = strip(expr);
  if (e.type === 'MemberExpression' && e.computed) {
    const table = readable(() => evaluate(e.object, sources, known));
    if (table === null || typeof table !== 'object') throw fail();
    // Only its initializer is read: a table written to after it is not followed.
    const object = strip(e.object);
    if (object.type !== 'Identifier' || written(object, sources)) throw fail();
    return strings(Object.values(table as Record<string, unknown>).flat());
  }
  if (e.type !== 'Identifier') throw fail();
  const decl = declarationOf(e);
  if (decl && isConst(decl) && decl.id.type === 'Identifier') return valuesOf(decl.init, sources, known, seen);
  // A parameter already on the way here is a recursion the test does not follow.
  if (decl?.type !== 'Identifier' || seen.has(decl)) throw fail();
  const path = new Set(seen).add(decl);
  // A parameter: the argument at its place in every call of the named function that declares it.
  let fn = parentOf(decl);
  while (fn && !isFunction(fn)) fn = parentOf(fn);
  const index = fn ? (fn.params as N[]).findIndex((p) => p === decl || (p.type === 'AssignmentPattern' && p.left === decl)) : -1;
  if (!fn || index < 0) throw fail();
  const holder = fn.type === 'FunctionDeclaration' && fn.id ? fn : parentOf(fn)?.type === 'VariableDeclarator' && parentOf(fn)?.id.type === 'Identifier' ? parentOf(fn) : null;
  if (!holder) throw fail();
  // Called only in its own file: an exported function may be called from anywhere.
  if (isExported(holder, sources)) throw fail();
  const out: string[] = [];
  let calls = 0;
  eachReference(sources.get(fileOf(holder)).program, (id) => {
    if (id.name !== holder.id.name || declarationOf(id) !== holder) return;
    const call = parentOf(id);
    // Handed on as a value, its calls are out of sight.
    if (call?.type !== 'CallExpression' || call.callee !== id) throw fail();
    const args = call.arguments as N[];
    // A spread at or before the place moves the argument out of sight.
    if (args.slice(0, index + 1).some((a) => a.type === 'SpreadElement')) throw fail();
    const param = (fn as N).params[index] as N;
    const given = args[index] ?? (param.type === 'AssignmentPattern' ? param.right : undefined);
    if (!given) throw fail();
    out.push(...valuesOf(given, sources, known, path));
    calls++;
  });
  if (calls === 0) throw fail();
  return out;
}

// The command definition (an object with a name, a risk and a handler) a node is in, with the names it may have, or
// the named function it is in.
function enclosing(node: N, sources: Sources, known: Known): { commands: string[] } | { fn: Declaration; name: string } | null {
  for (let n = parentOf(node); n; n = parentOf(n)) {
    if (n.type === 'ObjectExpression') {
      const props = new Map((n.properties as N[]).filter((p) => p.type === 'Property' && !p.computed && p.key.type === 'Identifier').map((p) => [p.key.name as string, p.value as N]));
      const name = props.get('name');
      if (name && props.has('handler') && props.has('risk')) return { commands: valuesOf(name, sources, known) };
    }
    if (n.type === 'FunctionDeclaration' && n.id) return { fn: n, name: n.id.name };
    const p = parentOf(n);
    if ((n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression') && p?.type === 'VariableDeclarator' && p.id.type === 'Identifier') return { fn: p, name: p.id.name };
    if (n.type === 'MethodDefinition') return null;
  }
  return null;
}

interface Emitters {
  // Event type -> the commands that may emit it, themselves or through the nested commands they run.
  commands: Map<string, Set<string>>;
  // Command -> the nested commands it may run (ctx.run, ctx.tryRun).
  runs: Map<string, Set<string>>;
  // Emit and nested run sites the test cannot tie to a command or read the type or the command of.
  problems: string[];
}

// The commands a nested run whose command is not in its source may run, by '<file>: <its command expression>': the
// caller works them out from the registered definitions (the R0 preparers, the revisers, the proposal commands).
export type DynamicRuns = Readonly<Record<string, readonly string[]>>;

const RUNS: ReadonlySet<string> = new Set(['run', 'tryRun']);
// Calls of a `run` that is not a command context's, by '<file>: <callee>'.
const NOT_RUNS: ReadonlySet<string> = new Set([
  // The stream's admission gate runs the bounded read.
  'apps/kernel/src/stream.ts: gate.run',
  // AsyncLocalStorage.run in the structured logger (#2181).
  'apps/kernel/src/log.ts: store.run',
]);
// Non-call `.run` property reads that are not command contexts, by '<file>: <member>'.
const NOT_RUN_VALUES: ReadonlySet<string> = new Set([
  // HrRunSheet['run'] header object in the payroll coworker read (#2534).
  "apps/kernel/src/payroll-coworker-ai.ts: sheet['run']",
]);

const CONTEXT_TYPE_NAMES: ReadonlySet<string> = new Set(['CommandContext', 'Runtime']);
const WORKER_DEPS_TYPE_NAMES: ReadonlySet<string> = new Set(['WorkerDeps']);
const TYPE_WRAPPERS: ReadonlySet<string> = new Set(['Pick', 'Omit', 'Readonly', 'Partial', 'Required']);

const unwrapCallee = (e: N): N =>
  e.type === 'ChainExpression' || e.type === 'ParenthesizedExpression' || VALUE_TS.has(e.type)
    ? unwrapCallee(e.expression)
    : e.type === 'SequenceExpression' && e.expressions.length > 0
      ? unwrapCallee(e.expressions.at(-1) as N)
      : e;

// Static property name of a MemberExpression or ObjectPattern Property, or null when dynamic.
function staticKeyName(key: N, computed: boolean): string | null {
  if (!computed) {
    if (key.type === 'Identifier') return key.name;
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    return null;
  }
  const k = strip(key);
  if (k.type === 'Literal' && typeof k.value === 'string') return k.value;
  if (k.type === 'TemplateLiteral' && k.expressions.length === 0) return k.quasis[0]?.value?.cooked ?? null;
  return null;
}

const memberName = (n: N): string | null => (n.type === 'MemberExpression' ? staticKeyName(n.property, n.computed) : null);

// A call of .run() or .tryRun(), including computed string-literal forms like ['run'] or [`run`].
const isNestedRun = (node: N): boolean => node.type === 'CallExpression' && RUNS.has(memberName(unwrapCallee(node.callee)) ?? '');

function isCallee(node: N): boolean {
  let cur = node;
  for (let p = parentOf(cur); p; cur = p, p = parentOf(cur)) {
    if (p.type === 'CallExpression' && p.callee === cur) return true;
    if (p.type === 'ParenthesizedExpression' || p.type === 'ChainExpression' || VALUE_TS.has(p.type)) continue;
    return false;
  }
  return false;
}

const typeRefName = (typeName: N | undefined): string | null =>
  typeName?.type === 'Identifier'
    ? typeName.name
    : typeName?.type === 'TSQualifiedName' && typeName.right?.type === 'Identifier'
      ? typeName.right.name
      : null;

function typeReferencesNames(typeNode: N | undefined, names: ReadonlySet<string>): boolean {
  if (!typeNode) return false;
  if (typeNode.type === 'TSTypeAnnotation' || typeNode.type === 'TSParenthesizedType') return typeReferencesNames(typeNode.typeAnnotation, names);
  // CommandContext['trx'] and CommandContext['actor'] are field types, not CommandContext itself.
  if (typeNode.type === 'TSIndexedAccessType') return false;
  if (typeNode.type === 'TSUnionType' || typeNode.type === 'TSIntersectionType') return (typeNode.types as N[]).some((t) => typeReferencesNames(t, names));
  if (typeNode.type === 'TSTypeReference') {
    const name = typeRefName(typeNode.typeName);
    if (name && names.has(name)) return true;
    if (name && TYPE_WRAPPERS.has(name)) return typeReferencesNames(typeNode.typeArguments?.params?.[0], names);
  }
  return false;
}

const typeReferencesContext = (typeNode: N | undefined): boolean => typeReferencesNames(typeNode, CONTEXT_TYPE_NAMES);
const typeReferencesWorkerDeps = (typeNode: N | undefined): boolean => typeReferencesNames(typeNode, WORKER_DEPS_TYPE_NAMES);

function enclosingVariableDeclarator(node: N): N | null {
  for (let cur = node, p = parentOf(cur); p; cur = p, p = parentOf(cur)) {
    if (p.type === 'VariableDeclarator' && p.id === cur) return p;
    if (p.type === 'AssignmentPattern' || p.type === 'RestElement' || p.type === 'Property' || p.type === 'ObjectPattern' || p.type === 'ArrayPattern') continue;
    return null;
  }
  return null;
}

const isCommandDef = (obj: N): boolean => {
  if (obj.type !== 'ObjectExpression') return false;
  const keys = new Set(
    (obj.properties as N[])
      .filter((p) => p.type === 'Property')
      .map((p) => staticKeyName(p.key, p.computed))
      .filter((k): k is string => k !== null),
  );
  return keys.has('name') && keys.has('handler') && keys.has('risk');
};

function topParamOf(node: N): { fn: N; index: number } | null {
  let cur = node;
  let p = parentOf(cur);
  if (p?.type === 'AssignmentPattern' && p.left === cur) {
    cur = p;
    p = parentOf(cur);
  }
  if (!p || !isFunction(p)) return null;
  const index = (p.params as N[]).indexOf(cur);
  return index >= 0 ? { fn: p, index } : null;
}

function functionHolder(fn: N): Declaration | null {
  if (fn.type === 'FunctionDeclaration' && fn.id) return fn;
  const p = parentOf(fn);
  if ((fn.type === 'ArrowFunctionExpression' || fn.type === 'FunctionExpression') && p?.type === 'VariableDeclarator' && p.init === fn && p.id.type === 'Identifier') return p;
  return null;
}

// The commands that emit each of the events, with the emit sites under the directories, and every command that runs
// one of those as a nested command, transitively.
export function emittersOf(events: readonly string[], sources: Sources, known: Known, dirs: readonly string[], dynamic: DynamicRuns = {}): Emitters {
  const files = sources.list(dirs);
  const wanted = new Set(events);
  const commands = new Map<string, Set<string>>(events.map((e) => [e, new Set<string>()]));
  const runs = new Map<string, Set<string>>();
  const usedDynamic = new Set<string>();
  const problems: string[] = [];
  // The strings an emit's type may be: a constant, or a variable assigned only constants (null aside).
  const typesOf = (expr: N): string[] | null => {
    const direct = readable(() => [evaluate(expr, sources, known)].flat().map(String));
    if (direct || expr.type !== 'Identifier') return direct;
    const decl = declarationOf(expr);
    if (decl?.type !== 'VariableDeclarator') return null;
    const values: string[] = [];
    let ok = true;
    const add = (e: N) => {
      if (e.type === 'Literal' && e.value === null) return;
      const v = readable(() => [evaluate(e, sources, known)].flat().map(String));
      if (v) values.push(...v);
      else ok = false;
    };
    if (decl.init) add(decl.init);
    // The block the variable is declared in (past an export), where every assignment to it is.
    let scope = parentOf(decl) as N;
    while (!['Program', 'BlockStatement', 'StaticBlock', 'SwitchCase'].includes(scope.type)) scope = parentOf(scope) as N;
    each(scope, (n) => {
      if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left.type === 'Identifier' && declarationOf(n.left) === decl) add(n.right);
    });
    return ok ? values : null;
  };
  // The commands a node runs in, through the functions that use it.
  const commandsOf = (node: N, depth: number, seen: Set<Declaration>): string[] | string => {
    const found = enclosing(node, sources, known);
    if (!found) return `${at(node)} is in no command and no named function`;
    if ('commands' in found) return found.commands;
    if (seen.has(found.fn)) return [];
    seen.add(found.fn);
    if (depth > 8) return `${at(node)}: too many calls deep`;
    const defined = fileOf(found.fn);
    const uses: N[] = [];
    for (const file of files) {
      const source = sources.get(file);
      if (file !== defined && !source.text.includes(found.name)) continue;
      // The names the function goes by here: its own, and an import of it under another name.
      const local = new Set([found.name]);
      for (const s of source.program.body as N[]) {
        if (s.type !== 'ImportDeclaration') continue;
        for (const spec of s.specifiers as N[]) {
          if (spec.type === 'ImportNamespaceSpecifier' && importTarget(spec).path === defined) {
            return `${at(spec)}: a namespace import of ${defined}, whose ${found.name} emits or runs a command; import it by name`;
          }
          if (spec.type === 'ImportSpecifier' && importTarget(spec).name === found.name) local.add(spec.local.name);
        }
      }
      eachReference(source.program, (id) => {
        if (!local.has(id.name)) return;
        const decl = declarationOf(id);
        if (decl === found.fn) uses.push(id);
        else if (decl && decl.type === 'ImportSpecifier') {
          const target = importTarget(decl);
          if (target.name === found.name && (target.path === null || target.path === defined)) uses.push(id);
        }
      });
    }
    if (uses.length === 0) return `${found.name} (${at(found.fn)}) emits, and nothing in ${dirs.join(', ')} uses it`;
    const out: string[] = [];
    for (const use of uses) {
      const names = commandsOf(use, depth + 1, seen);
      if (typeof names === 'string') return names;
      out.push(...names);
    }
    return out;
  };
  // A nested run: the commands that run it, and the commands it may run.
  const nested = (node: N) => {
    const arg = node.arguments[0] as N | undefined;
    if (!arg) {
      problems.push(`${at(node)}: a nested run without a command`);
      return;
    }
    const callers = commandsOf(node, 0, new Set());
    if (typeof callers === 'string') {
      problems.push(`nested run of ${textOf(arg)}: ${callers}`);
      return;
    }
    const read = readable(() => valuesOf(arg, sources, known));
    for (const caller of callers) {
      // A dynamic run is named for each command it is in, so the same expression in another command (a new caller of
      // its helper included) is not covered until it is named too.
      const key = `${caller}: ${textOf(arg)}`;
      let callees = read;
      if (callees === null && Object.hasOwn(dynamic, key)) {
        usedDynamic.add(key);
        callees = [...(dynamic[key] as readonly string[])];
      }
      if (callees === null) {
        problems.push(`${at(node)}: a nested run whose command the test cannot read (${key}); name the commands it may run in the test's dynamic runs`);
        continue;
      }
      const to = runs.get(caller) ?? new Set<string>();
      for (const callee of callees) to.add(callee);
      runs.set(caller, to);
    }
  };
  const isCommandHandler = (fn: N): boolean => {
    if (!isFunction(fn)) return false;
    const p = parentOf(fn);
    if (p?.type === 'Property' && p.value === fn && staticKeyName(p.key, p.computed) === 'handler') {
      const obj = parentOf(p);
      if (obj && isCommandDef(obj)) return true;
    }
    const holder = functionHolder(fn);
    if (!holder) return false;
    let found = false;
    eachReference(sources.get(fileOf(holder)).program, (id) => {
      if (found || id.name !== holder.id.name || declarationOf(id) !== holder) return;
      const prop = parentOf(id);
      if (prop?.type === 'Property' && prop.value === id && staticKeyName(prop.key, prop.computed) === 'handler') {
        const obj = parentOf(prop);
        if (obj && isCommandDef(obj)) found = true;
      }
    });
    return found;
  };
  const contextNodeCache = new Map<N, boolean>();
  const isWorkerDepsPattern = (pattern: N): boolean => {
    if (typeReferencesWorkerDeps(pattern.typeAnnotation)) return true;
    const p = parentOf(pattern);
    if (p?.type === 'AssignmentPattern' && p.left === pattern && typeReferencesWorkerDeps(p.typeAnnotation)) return true;
    if (p?.type === 'VariableDeclarator' && p.id === pattern && p.init && depsPath(p.init)?.length === 0) return true;
    return false;
  };
  const patternAssignsBinding = (pat: N, varDecl: N, targetName: string, isCtx: boolean, isRuntimeHolder: boolean): boolean => {
    if (pat.type === 'AssignmentPattern') return patternAssignsBinding(pat.left, varDecl, targetName, isCtx, isRuntimeHolder);
    if (pat.type === 'Identifier') return isCtx && declarationOf(pat) === varDecl && pat.name === targetName;
    if (pat.type !== 'ObjectPattern') return false;
    for (const prop of pat.properties as N[]) {
      if (prop.type === 'RestElement') {
        if (isCtx && patternAssignsBinding(prop.argument, varDecl, targetName, true, isRuntimeHolder)) return true;
        continue;
      }
      if (prop.type === 'Property' && isRuntimeHolder && staticKeyName(prop.key, prop.computed) === 'runtime') {
        if (patternAssignsBinding(prop.value, varDecl, targetName, true, true)) return true;
      }
    }
    return false;
  };
  const isBindingContext = (bindingNode: N, state: { seen: Set<N>; cycled: boolean }): boolean => {
    if (contextNodeCache.has(bindingNode)) return contextNodeCache.get(bindingNode) as boolean;
    if (state.seen.has(bindingNode)) {
      state.cycled = true;
      return false;
    }
    state.seen.add(bindingNode);
    try {
      let result = false;
      const directParent = parentOf(bindingNode);
      const effectiveNode = directParent?.type === 'AssignmentPattern' && directParent.left === bindingNode ? directParent : bindingNode;
      const outer = parentOf(effectiveNode);
      if (
        typeReferencesContext(bindingNode.typeAnnotation) ||
        (effectiveNode !== bindingNode && (typeReferencesContext(effectiveNode.typeAnnotation) || isContextExpr(effectiveNode.right, state)))
      ) {
        result = true;
      } else if (outer?.type === 'RestElement' && outer.argument === effectiveNode) {
        const outerPattern = parentOf(outer);
        if (outerPattern?.type === 'ObjectPattern' && isBindingContext(outerPattern, state)) result = true;
      } else if (outer?.type === 'Property' && outer.value === effectiveNode) {
        const outerPattern = parentOf(outer);
        if (
          outerPattern?.type === 'ObjectPattern' &&
          staticKeyName(outer.key, outer.computed) === 'runtime' &&
          (isBindingContext(outerPattern, state) || isWorkerDepsPattern(outerPattern))
        ) {
          result = true;
        }
      } else if (outer?.type === 'VariableDeclarator' && outer.id === effectiveNode) {
        if (outer.init && isContextExpr(outer.init, state)) result = true;
      } else if (outer?.type === 'AssignmentExpression' && outer.left === effectiveNode && ['=', '??=', '||=', '&&='].includes(outer.operator)) {
        if (isContextExpr(outer.right, state)) result = true;
      }

      if (!result && bindingNode.type === 'Identifier') {
        const varDecl = enclosingVariableDeclarator(bindingNode);
        if (varDecl && parentOf(varDecl)?.kind !== 'const') {
          let scope = parentOf(varDecl) as N;
          while (!['Program', 'BlockStatement', 'StaticBlock', 'SwitchCase'].includes(scope.type)) scope = parentOf(scope) as N;
          each(scope, (n) => {
            if (result || n.type !== 'AssignmentExpression') return;
            if (['=', '??=', '||=', '&&='].includes(n.operator) && n.left.type === 'Identifier' && declarationOf(n.left) === varDecl && n.left.name === bindingNode.name) {
              if (isContextExpr(n.right, state)) result = true;
            } else if (n.operator === '=' && n.left.type === 'ObjectPattern') {
              const rhsCtx = isContextExpr(n.right, state);
              const rhsRuntime = rhsCtx || depsPath(n.right)?.length === 0;
              if ((rhsCtx || rhsRuntime) && patternAssignsBinding(n.left, varDecl, bindingNode.name, rhsCtx, rhsRuntime)) result = true;
            }
          });
        }
      }

      if (!result) {
        const owned = topParamOf(bindingNode);
        if (owned) {
          if (owned.index === 0 && isCommandHandler(owned.fn)) {
            result = true;
          } else if (bindingNode.type === 'Identifier' && !bindingNode.typeAnnotation && (bindingNode.name === 'ctx' || bindingNode.name === 'runtime')) {
            result = true;
          } else {
            // Check inline IIFE calls such as ((c) => c[k](...))(ctx).
            let cur = owned.fn;
            for (let p = parentOf(cur); p; cur = p, p = parentOf(cur)) {
              if (p.type === 'ParenthesizedExpression' || VALUE_TS.has(p.type)) continue;
              if (p.type === 'CallExpression' && p.callee === cur) {
                const arg = p.arguments[owned.index] as N | undefined;
                if (arg && isContextExpr(arg, state)) result = true;
              }
              break;
            }
            if (!result) {
              const holder = functionHolder(owned.fn);
              if (holder) {
                const defined = fileOf(holder);
                const searchFiles = isExported(holder, sources) ? files : [defined];
                for (const searchFile of searchFiles) {
                  const source = sources.get(searchFile);
                  if (searchFile !== defined && !source.text.includes(holder.id.name)) continue;
                  eachReference(source.program, (id) => {
                    if (result) return;
                    const target = declarationOf(id);
                    const matches =
                      target === holder ||
                      (target?.type === 'ImportSpecifier' && importTarget(target).name === holder.id.name && (importTarget(target).path === null || importTarget(target).path === defined));
                    if (!matches) return;
                    const call = parentOf(id);
                    const arg = call?.type === 'CallExpression' && call.callee === id ? (call.arguments[owned.index] as N | undefined) : undefined;
                    if (arg && isContextExpr(arg, state)) result = true;
                  });
                  if (result) break;
                }
              }
            }
          }
        }
      }

      if (result || !state.cycled) contextNodeCache.set(bindingNode, result);
      return result;
    } finally {
      state.seen.delete(bindingNode);
    }
  };
  const isContextExpr = (expr: N, outerState?: { seen: Set<N>; cycled: boolean }): boolean => {
    const state = outerState ?? { seen: new Set<N>(), cycled: false };
    const e = unwrapCallee(expr);
    if (e.type === 'AwaitExpression') return isContextExpr(e.argument, state);
    if (e.type === 'AssignmentExpression') {
      if (e.operator === '=' || e.operator === '&&=') return isContextExpr(e.right, state);
      if (e.operator === '||=' || e.operator === '??=') return isContextExpr(e.left, state) || isContextExpr(e.right, state);
    }
    if (e.type === 'ConditionalExpression') return isContextExpr(e.consequent, state) || isContextExpr(e.alternate, state);
    if (e.type === 'LogicalExpression') {
      if (e.operator === '&&') return isContextExpr(e.right, state);
      if (e.operator === '||' || e.operator === '??') return isContextExpr(e.left, state) || isContextExpr(e.right, state);
      return false;
    }
    if (e.type === 'ObjectExpression') return (e.properties as N[]).some((p) => p.type === 'SpreadElement' && isContextExpr(p.argument, state));
    if (e.type === 'CallExpression') {
      const callee = unwrapCallee(e.callee);
      if (
        callee.type === 'MemberExpression' &&
        unwrapCallee(callee.object).type === 'Identifier' &&
        unwrapCallee(callee.object).name === 'Object' &&
        memberName(callee) === 'assign'
      ) {
        return (e.arguments as N[]).some((arg) => (arg.type === 'SpreadElement' ? isContextExpr(arg.argument, state) : isContextExpr(arg, state)));
      }
      return false;
    }
    if (e.type === 'MemberExpression') return memberName(e) === 'runtime';
    if (e.type !== 'Identifier') return false;
    const decl = declarationOf(e);
    if (!decl) return false;
    if (decl.type === 'VariableDeclarator') {
      const bindingNode = decl.id.type === 'Identifier' ? decl.id : patternNames(decl.id).find((id) => id.name === e.name);
      return bindingNode ? isBindingContext(bindingNode, state) : false;
    }
    return isBindingContext(decl, state);
  };
  const isContextPattern = (pattern: N): boolean => isBindingContext(pattern, { seen: new Set<N>(), cycled: false });
  const usedNotRuns = new Set<string>();
  const usedNotRunValues = new Set<string>();
  for (const file of files) {
    each(sources.get(file).program, (node) => {
      if (isNestedRun(node)) {
        const site = `${file}: ${textOf(unwrapCallee(node.callee))}`;
        if (NOT_RUNS.has(site)) usedNotRuns.add(site);
        else nested(node);
        return;
      }
      // A run taken off its context (`const { run } = ctx`, `const { ['run']: r } = ctx`, `const go = ctx['run']`) is called out of sight.
      if (node.type === 'Property' && parentOf(node)?.type === 'ObjectPattern') {
        const pattern = parentOf(node) as N;
        const key = staticKeyName(node.key, node.computed);
        if (key !== null && RUNS.has(key)) {
          problems.push(`${at(node)}: ${key} destructured from its context; call it on the context`);
          return;
        }
        if (node.computed && key === null && isContextPattern(pattern)) {
          problems.push(`${at(node)}: computed destructuring ${textOf(node)} on a command or runtime context`);
          return;
        }
      }
      if (node.type === 'MemberExpression' && node.computed && staticKeyName(node.property, true) === null && isContextExpr(node.object)) {
        problems.push(`${at(node)}: computed member access ${textOf(node)} on a command or runtime context`);
        return;
      }
      if (node.type === 'CallExpression') {
        const reflectCallee = unwrapCallee(node.callee);
        if (
          reflectCallee.type === 'MemberExpression' &&
          unwrapCallee(reflectCallee.object).type === 'Identifier' &&
          unwrapCallee(reflectCallee.object).name === 'Reflect' &&
          memberName(reflectCallee) === 'get' &&
          node.arguments.length >= 2 &&
          isContextExpr(node.arguments[0] as N)
        ) {
          const keyArg = node.arguments[1] as N;
          const staticKey = staticKeyName(keyArg, true);
          if (staticKey === null || RUNS.has(staticKey) || staticKey === 'emit') {
            problems.push(`${at(node)}: Reflect.get on a command or runtime context`);
            return;
          }
        }
      }
      const member = memberName(node);
      if (member && RUNS.has(member) && !isCallee(node)) {
        const site = `${file}: ${textOf(node)}`;
        if (NOT_RUN_VALUES.has(site)) usedNotRunValues.add(site);
        else problems.push(`${at(node)}: ${textOf(node)} is taken as a value; call it on the context`);
        return;
      }
      if (node.type !== 'CallExpression' || memberName(unwrapCallee(node.callee)) !== 'emit' || node.arguments.length < 2) return;
      const type = node.arguments[0] as N;
      const types = typesOf(type);
      if (types === null) {
        problems.push(`${at(node)}: an emit whose type the test cannot read (${textOf(type)})`);
        return;
      }
      const hit = types.filter((t) => wanted.has(t));
      if (hit.length === 0) return;
      const names = commandsOf(node, 0, new Set());
      if (typeof names === 'string') {
        problems.push(`emit of ${hit.join(', ')}: ${names}`);
        return;
      }
      for (const t of hit) for (const c of names) commands.get(t)?.add(c);
    });
  }
  for (const key of Object.keys(dynamic)) if (!usedDynamic.has(key)) problems.push(`the dynamic run ${key} is no longer in the sources`);
  // An entry under the scanned directories that matched nothing, its file moved or deleted included.
  const scanned = (file: string) => dirs.some((dir) => file.startsWith(`${dir}/`));
  for (const site of NOT_RUNS) if (scanned(site.slice(0, site.indexOf(': '))) && !usedNotRuns.has(site)) problems.push(`${site} is no longer in the sources (NOT_RUNS)`);
  for (const site of NOT_RUN_VALUES) if (scanned(site.slice(0, site.indexOf(': '))) && !usedNotRunValues.has(site)) problems.push(`${site} is no longer in the sources (NOT_RUN_VALUES)`);
  // A command that runs an emitter, or a command that runs one, emits what it emits.
  for (const by of commands.values()) {
    for (let grown = true; grown; ) {
      grown = false;
      for (const [caller, callees] of runs) {
        if (by.has(caller)) continue;
        if ([...callees].some((c) => by.has(c))) {
          by.add(caller);
          grown = true;
        }
      }
    }
  }
  return { commands, runs, problems };
}
