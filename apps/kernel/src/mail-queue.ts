// The worker's side of queued mail, step E1b of the Email plan (docs/plan/email.md §3.2, issue #548). A sweep finds
// the mail waiting to be sent (ludy_kernel.mail_queued_due) and queues one job per mail: system and transactional
// mail on kernel-mail-send, marketing on kernel-mail-bulk, worked one at a time with a gap so a campaign never holds
// up an invoice. A job runs kernel.mail.queue.begin (the suppression check and the 'started' call, committed), renders
// the mail from its template and merge data, sends it once, and records the outcome with kernel.mail.queue.record.
// Logs carry codes only: never an address, a subject or a provider's message.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { QueuedMailBegin } from '@ludy/kernel';
import {
  emailProviderSecretBinding,
  zEmailProviderOutboundSecretPayload,
  type EmailByoProvider,
  type EmailProviderOutboundSecretPayload,
} from '@ludy/kernel-contract';
import { CredentialError, memberBriefingRuntime, DomainError, type BlobStore, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import {
  createPostmarkProvider,
  createResendProvider,
  createSesProvider,
  type DnsRecordReader,
  type DnsTxtReader,
  type MailAttachment,
  type MailErrorKind,
  type MailProvider,
  type OutboundMail,
  type SendResult,
} from '@ludy/mail';
import { EMAIL_DKIM_PROVIDER, spfCheckedIncludeToken, spfIncludeOf } from '@ludy/mod-email';
import { bounceAddress } from './invite-mail.ts';
import { DEFAULT_BRAND_NAME } from './config.ts';
import {
  campaignClickUrl,
  campaignOpenUrl,
  getConfiguredUnsubscribeKeyRing,
  signCampaignClickToken,
  signCampaignOpenToken,
  signUnsubscribeMailtoToken,
  signUnsubscribeToken,
  unsubscribeMailtoAddress,
  unsubscribeUrl,
  type UnsubscribeKeyRing,
} from './email-unsubscribe-tokens.ts';
import { jobKey } from './job-keys.ts';
import { opsAlert } from './ops-alert.ts';

export const MAIL_SEND_QUEUE = 'kernel-mail-send';
export const MAIL_BULK_QUEUE = 'kernel-mail-bulk';
export const MAIL_SWEEP_MS = 10_000;
// A send still 'started' after this long lost its worker: it is recorded as ambiguous.
export const MAIL_STALE_SECONDS = 600;
// Between two marketing mails.
export const MAIL_BULK_GAP_MS = 200;
const SWEEP_LIMIT = 200;
const SEND_TIMEOUT_MS = 30_000;
// A refusal the provider may not repeat (a rate limit, a busy server) is tried again this many times in the job.
const RETRY_DELAYS_MS = [1_000, 5_000];
const ACTOR = { type: 'system' as const, component: 'kernel.mail' };

export interface MailJob {
  orgId: string;
  messageId: string;
}

// How a template turns a mail's merge data into its content; null when the data is not what the template needs (the
// mail fails with TEMPLATE_DATA). The subject the command stored comes first; a template may build its own. A mail
// whose link must carry a secret (a report link's token) gets it here, at send time, through a command of the mail's
// org (`execute`, as the worker): the secret is then only in the mail, never in the queue.
export interface MailTemplateInput {
  orgId?: string;
  broker?: CredentialBroker;
  messageId: string;
  sourceId?: string | null;
  subject: string | null;
  payload: Readonly<Record<string, unknown>>;
  publicUrl: string;
  // API origin serving kernel-hosted public routes (e.g. /-/f/confirm/:token) when APP_URL is separate from PUBLIC_URL (#6326).
  apiPublicUrl?: string;
  // The org's inbound address when this deployment receives mail (#669), else null. A template whose replies should
  // reach the org's Inbox returns it as replyTo.
  inboundAddress: string | null;
  // The org's conversation address (#2439), when this deployment receives mail and the org has one: the Reply-To of an answer to a customer.
  conversationAddress?: string | null;
  // The product name users see (BRAND_NAME, #1040), for the template's own texts.
  brand: string;
  // Signed E6 one-click unsubscribe URL (/-/u/<token>) when sending marketing mail for a contact point and topic (#543).
  unsubscribeUrl?: string | null;
  // Signed E8 campaign click-count redirect URL (/-/c/<token>) when click tracking is enabled (#545).
  campaignClickUrl?: ((target: { campaignId: string; linkId: string; urlHash: string }) => string | null) | undefined;
  // Signed Email V1 campaign open-count pixel URL (/-/o/<token>) when open tracking is enabled (#9082).
  campaignOpenUrl?: ((target: { campaignId: string; revision: number }) => string | null) | undefined;
  store?: BlobStore;
  execute<T>(command: string, input: unknown): Promise<T>;
  query?<T>(name: string, input: unknown): Promise<T>;
  queryBriefing?<T>(name: string, input: unknown): Promise<T>;
}
export interface MailTemplate {
  render(input: MailTemplateInput): Promise<{
    subject: string;
    text: string;
    html: string;
    replyTo?: string;
    inReplyTo?: string;
    references?: readonly string[];
    fromName?: string;
    fromAddress?: string;
    listId?: string;
    feedbackId?: string;
    senderDomainId?: string | null;
    dkimSelector?: string | null;
    attachments?: readonly MailAttachment[];
  } | null>;
}
export type MailTemplates = Readonly<Record<string, MailTemplate>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MailQueueDeps {
  runtime: Runtime;
  mailer: MailProvider;
  unsubscribeKeyRing?: UnsubscribeKeyRing;
  templates: MailTemplates;
  broker?: CredentialBroker;
  publicUrl: string;
  // API origin serving /-/u/:token and /-/f/confirm/:token when APP_URL is separate from PUBLIC_URL (#543, #6326).
  apiPublicUrl?: string;
  // INBOUND_DOMAIN when mail reaches this deployment (INBOUND_SECRET set): the Return-Path of each mail, and the domain
  // of the org's inbound address a template may name as the Reply-To.
  bounceDomain: string | null;
  // BRAND_NAME (#1040); "Ludy" when not given.
  brand?: string;
  sleep?: (ms: number) => Promise<void>;
  sendTimeoutMs?: number;
  // The worker's connection, to read the operator's mail switch (#886) before a send.
  workerDb?: Db;
  // DNS lookups for sender domain checks (TXT) and hosted mail custom-domain checks (MX + TXT): resolver queries only. Unset: no domain is checked.
  dns?: DnsTxtReader | DnsRecordReader;
  store?: BlobStore;
  // Optional fetch override used in unit/invariant tests for per-org BYO email provider adapters (#11940).
  byoFetch?: typeof fetch;
}

interface Sender {
  send(queue: string, data: MailJob, options: Record<string, unknown>): Promise<unknown>;
}

// Whether the operator holds every org's mail (ludy_kernel.global_kill_switch_on('mail'), #886).
export async function mailHeld(db: Db): Promise<boolean> {
  const { rows } = await sql<{ on: boolean }>`SELECT ludy_kernel.global_kill_switch_on('mail') AS on`.execute(db);
  return rows[0]?.on === true;
}

function openableKeyIdsOf(broker: CredentialBroker | null | undefined): string[] | null {
  if (!broker || broker.id === 'none') return null;
  const ids = (broker as { keyIds?: unknown }).keyIds;
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? (ids as string[]) : null;
}

// One pass: queues the mail that is due and records the sends that lost their worker. Returns how many it queued.
export async function sweepMail(
  boss: Sender,
  workerDb: Db,
  runtime: Runtime,
  mailer: MailProvider,
  broker?: CredentialBroker | null,
): Promise<number> {
  // The operator's mail switch (#886): nothing is queued while it is on; the mail stays queued and goes out after.
  if (await mailHeld(workerDb)) return 0;
  const repeatable = mailer.enabled && (mailer.sendRetrySafety === 'idempotent' || mailer.sendRetrySafety === 'safe');
  const byoBrokerReady = broker === undefined ? true : Boolean(broker && broker.id !== 'none');
  const openableKeyIds = byoBrokerReady ? openableKeyIdsOf(broker) : null;
  if (!byoBrokerReady && runtime.installed('email')) {
    const { rows: activeKeys } = await sql<{ active: string }>`
      SELECT active::text FROM ludy_email.provider_account_secret_key_counts() WHERE active > 0 LIMIT 1`.execute(workerDb);
    if (activeKeys.length > 0) {
      opsAlert('[mail] ALERT BYO email provider credential broker unavailable; skipping BYO email.* rows in sweep');
    }
  }
  // Pass statement-local GUCs via a MATERIALIZED CTE + LATERAL dependency so PostgreSQL evaluates
  // set_config(..., true) inside this single statement's implicit transaction without opening a
  // client transaction handle outside the runtime (write-path invariant #680) or leaking pool state.
  const globalSpfToken = spfCheckedIncludeToken(spfIncludeOf());
  const { rows } = await sql<{ org_id: string; message_id: string; stream: string; state: string; attempts: number }>`
    WITH _cfg AS MATERIALIZED (
      SELECT
        pg_catalog.set_config('ludy.byo_broker_ready', ${byoBrokerReady ? 'true' : 'false'}, true) AS broker_ready,
        pg_catalog.set_config('ludy.byo_openable_keys', ${openableKeyIds !== null ? JSON.stringify(openableKeyIds) : ''}, true) AS openable_keys,
        pg_catalog.set_config('ludy.global_spf_include', ${globalSpfToken}, true) AS spf_include,
        pg_catalog.set_config('ludy.platform_mail_provider', ${mailer.name}, true) AS platform_provider
    )
    SELECT m.org_id, m.message_id, m.stream, m.state, m.attempts
    FROM _cfg
    CROSS JOIN LATERAL ludy_kernel.mail_queued_due(
      CASE WHEN _cfg.broker_ready IS NOT NULL AND _cfg.openable_keys IS NOT NULL AND _cfg.spf_include IS NOT NULL AND _cfg.platform_provider IS NOT NULL THEN ${SWEEP_LIMIT}::int ELSE ${SWEEP_LIMIT}::int END,
      ${MAIL_STALE_SECONDS}::int,
      ${repeatable}::boolean
    ) AS m`.execute(workerDb);
  let queued = 0;
  for (const row of rows) {
    if (row.state === 'stale') {
      await runtime
        .execute('kernel.mail.queue.record', { messageId: row.message_id, attempt: row.attempts, outcome: 'ambiguous', errorCode: 'WORKER_LOST' }, { actor: ACTOR, orgId: row.org_id })
        .catch((error: unknown) => console.error(`[mail] lost send of ${row.message_id.slice(0, 8)} not recorded: ${mailErrorCode(error)}`));
      if (runtime.installed('email')) {
        await runtime
          .execute('email.campaign.mail_settled', { mailMessageId: row.message_id, outcome: 'ambiguous' }, { actor: ACTOR, orgId: row.org_id })
          .catch((error: unknown) => console.error(`[mail] campaign ambiguous ${row.message_id.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
      }
      continue;
    }
    const queue = row.stream === 'marketing' ? MAIL_BULK_QUEUE : MAIL_SEND_QUEUE;
    // One mail that cannot be queued (a lost connection) leaves the others to this pass and itself to the next.
    try {
      await boss.send(queue, { orgId: row.org_id, messageId: row.message_id } satisfies MailJob, { singletonKey: jobKey(row.org_id, queue, row.message_id), retryLimit: 2, retryDelay: 30 });
      queued++;
    } catch (error) {
      console.error(`[mail] ${row.message_id.slice(0, 8)} not queued: ${mailErrorCode(error)}`);
    }
  }
  return queued;
}

export type MailJobOutcome = { action: 'none'; reason: string } | { action: 'suppressed' } | { action: 'recorded'; outcome: 'sent' | 'failed' | 'ambiguous'; code: string | null };

type Sent =
  | { outcome: 'sent'; providerMessageId?: string }
  | { outcome: 'failed'; code: string; kind?: MailErrorKind; suppressionScope?: 'all' | 'marketing' }
  | { outcome: 'ambiguous'; code: string };

interface OrgByoProviderRow {
  account_id: string;
  provider: EmailByoProvider;
  status: string;
  ses_region: string | null;
  ses_configuration_set: string | null;
  ses_sns_topic_arn: string | null;
  postmark_message_stream: string | null;
  postmark_broadcast_stream: string | null;
  key_id: string | null;
  envelope: Buffer | null;
  credential_generation: number;
  account_updated_at: Date;
  default_sender_domain: string | null;
}

type ResolvedOrgMailer =
  | { kind: 'platform'; mailer: MailProvider }
  | { kind: 'byo_paused'; reason: string }
  | { kind: 'byo_unentitled'; accountId: string; credentialGeneration: number; provider: EmailByoProvider }
  | { kind: 'byo_ok'; accountId: string; credentialGeneration: number; mailer: MailProvider; clearSecrets: () => void }
  | { kind: 'byo_failed'; accountId: string; credentialGeneration: number; provider: EmailByoProvider; code: string };

function byoFallbackFrom(defaultSenderDomain: string): string {
  return `no-reply@${defaultSenderDomain.toLowerCase()}`;
}

async function resolveOrgMailer(deps: MailQueueDeps, orgId: string, messageId: string): Promise<ResolvedOrgMailer> {
  if (!deps.workerDb || !deps.runtime.installed('email')) {
    return { kind: 'platform', mailer: deps.mailer };
  }
  const { rows } = await sql<OrgByoProviderRow>`
    SELECT account_id, provider, status, ses_region, ses_configuration_set, ses_sns_topic_arn,
           postmark_message_stream, postmark_broadcast_stream, key_id, envelope,
           credential_generation, account_updated_at, default_sender_domain
    FROM ludy_email.provider_account_worker_for_mail(${orgId}::uuid, ${messageId}::uuid)`.execute(deps.workerDb);
  const row = rows[0];
  if (!row) {
    return { kind: 'platform', mailer: deps.mailer };
  }
  const credentialGeneration = Number(row.credential_generation) || 1;
  // Enforce ADR-0053 billing entitlement before touching BYO secrets; fail the mail explicitly so lapsed orgs
  // neither fall back to platform credentials nor leave queued rows starving mail_queued_due for other tenants.
  if (!(await deps.runtime.appEntitled(orgId, 'email'))) {
    return { kind: 'byo_unentitled', accountId: row.account_id, credentialGeneration, provider: row.provider };
  }
  // Once a BYO account is in auth_error, pause queued email.* messages instead of hammering the vendor API or falling back.
  if (row.status === 'auth_error') {
    return { kind: 'byo_paused', reason: 'BYO_AUTH_PAUSED' };
  }
  // Never substitute the platform From address on a tenant's BYO account; if all verified sender domains were
  // removed or lapsed after connecting BYO, pause outbound BYO dispatch until a verified domain is restored.
  if (!row.default_sender_domain) {
    return { kind: 'byo_paused', reason: 'BYO_SENDER_DOMAIN_REQUIRED' };
  }
  // A missing worker credential broker is a server-side fault, not bad tenant credentials: pause without failing
  // the mail or corrupting provider_account.status to auth_error, and alert ops.
  if (!deps.broker || deps.broker.id === 'none') {
    opsAlert('[mail] ALERT BYO email provider credential broker unavailable; pausing BYO outbound dispatch');
    return { kind: 'byo_paused', reason: 'BYO_BROKER_UNAVAILABLE' };
  }
  if (!row.key_id || !row.envelope) {
    return { kind: 'byo_failed', accountId: row.account_id, credentialGeneration, provider: row.provider, code: 'BYO_SECRET_MISSING' };
  }
  const envelopeCopy = Buffer.from(row.envelope);
  let rawSecretJson: string | null = null;
  let secretPayload: EmailProviderOutboundSecretPayload | null = null;
  try {
    rawSecretJson = deps.broker.open(
      { keyId: row.key_id, envelope: envelopeCopy },
      emailProviderSecretBinding(orgId, row.provider, row.account_id, 'outbound'),
    );
    const parsed = zEmailProviderOutboundSecretPayload.safeParse(JSON.parse(rawSecretJson));
    if (!parsed.success || parsed.data.provider !== row.provider) {
      return { kind: 'byo_failed', accountId: row.account_id, credentialGeneration, provider: row.provider, code: 'BYO_SECRET_UNSEAL_FAILED' };
    }
    secretPayload = parsed.data;
  } catch (error) {
    // Key-rotation skew (worker does not yet hold the sealing key) is a server-side fault, not bad tenant credentials:
    // pause without failing the mail or flipping provider_account.status to auth_error.
    if (error instanceof CredentialError && /unknown key/i.test(error.message)) {
      opsAlert(`[mail] ALERT BYO email provider sealing key ${row.key_id} unknown on worker; pausing BYO dispatch`);
      return { kind: 'byo_paused', reason: 'BYO_KEY_UNKNOWN' };
    }
    return { kind: 'byo_failed', accountId: row.account_id, credentialGeneration, provider: row.provider, code: 'BYO_SECRET_UNSEAL_FAILED' };
  } finally {
    envelopeCopy.fill(0);
    rawSecretJson = null;
  }

  const clearSecrets = () => {
    if (!secretPayload) return;
    if (secretPayload.provider === 'resend') {
      secretPayload.apiKey = '';
    } else if (secretPayload.provider === 'ses') {
      secretPayload.accessKeyId = '';
      secretPayload.secretAccessKey = '';
    } else {
      secretPayload.serverToken = '';
    }
    secretPayload = null;
  };

  try {
    const from = byoFallbackFrom(row.default_sender_domain);
    const senderName = deps.brand ?? DEFAULT_BRAND_NAME;
    const fetchOpt = deps.byoFetch ? { fetch: deps.byoFetch } : {};
    let mailer: MailProvider;
    if (secretPayload.provider === 'resend') {
      mailer = createResendProvider({
        apiKey: secretPayload.apiKey,
        from,
        ...fetchOpt,
      });
    } else if (secretPayload.provider === 'ses') {
      if (!row.ses_region) {
        clearSecrets();
        return { kind: 'byo_failed', accountId: row.account_id, credentialGeneration, provider: row.provider, code: 'BYO_CONFIG_INVALID' };
      }
      mailer = createSesProvider({
        region: row.ses_region,
        accessKeyId: secretPayload.accessKeyId,
        secretAccessKey: secretPayload.secretAccessKey,
        from,
        senderName,
        ...(row.ses_configuration_set ? { configurationSet: row.ses_configuration_set } : {}),
        ...(row.ses_sns_topic_arn ? { snsTopicArn: row.ses_sns_topic_arn } : {}),
        ...fetchOpt,
      });
    } else {
      mailer = createPostmarkProvider({
        serverToken: secretPayload.serverToken,
        from,
        senderName,
        ...(row.postmark_message_stream ? { messageStream: row.postmark_message_stream } : {}),
        broadcastMessageStream: row.postmark_broadcast_stream || 'broadcast',
        ...fetchOpt,
      });
    }
    return { kind: 'byo_ok', accountId: row.account_id, credentialGeneration, mailer, clearSecrets };
  } catch {
    clearSecrets();
    return { kind: 'byo_failed', accountId: row.account_id, credentialGeneration, provider: row.provider, code: 'BYO_CONFIG_INVALID' };
  }
}

// One mail: begin, render, send once (a refusal the provider may lift is asked again a few times), record.
export async function runMailJob(deps: MailQueueDeps, job: MailJob): Promise<MailJobOutcome> {
  const ctx = { actor: ACTOR, orgId: job.orgId };
  // A job queued before the switch went on leaves its mail queued, untouched; the sweep queues it again once released.
  if (deps.workerDb && (await mailHeld(deps.workerDb))) return { action: 'none', reason: 'held' };
  // Defer queued marketing mail briefly while a verified SPF-only domain is awaiting its automatic ~1-minute
  // DNS recheck after connecting, switching, or disconnecting a BYO provider (#12104), so the row stays
  // untouched in `queued` instead of transitioning to `sending` and failing permanently as TEMPLATE_DATA.
  if (deps.runtime.installed('email')) {
    const spfPending = await deps.runtime
      .query<{ pending: boolean }>('email.sender.marketing_spf_pending', { messageId: job.messageId }, ctx)
      .catch(() => null);
    if (spfPending?.pending) {
      return { action: 'none', reason: 'BYO_SPF_RECHECK_PENDING' };
    }
  }
  const resolved = await resolveOrgMailer(deps, job.orgId, job.messageId);
  // Intentional pause-and-resume (mirroring mailHeld and api_guard_paused_at): leave email.* rows queued
  // while BYO is in auth_error, missing a verified domain, or facing broker/key skew rather than falling back
  // to platform credentials or burning recipients; disconnect or configure resumes
  // mail_queued_due at once, but a webhook-only edit keeps an auth_error pause (#12233).
  // Non-email.* templates (e.g. hr.payslip_email) always resolve to 'platform' and are never paused here.
  if (resolved.kind === 'byo_paused') {
    return { action: 'none', reason: resolved.reason };
  }
  const beginProvider = resolved.kind === 'byo_failed' || resolved.kind === 'byo_unentitled' ? resolved.provider : resolved.mailer.name;
  const beginSafety =
    resolved.kind === 'byo_failed' || resolved.kind === 'byo_unentitled'
      ? resolved.provider === 'resend'
        ? 'idempotent'
        : 'never'
      : resolved.mailer.sendRetrySafety;
  const beginAccountId = resolved.kind === 'platform' ? null : resolved.accountId;
  const beginCredentialGeneration = resolved.kind === 'platform' ? null : resolved.credentialGeneration;
  try {
    const begun = await deps.runtime.execute<QueuedMailBegin>(
      'kernel.mail.queue.begin',
      {
        messageId: job.messageId,
        provider: beginProvider,
        safety: beginSafety,
        providerAccountId: beginAccountId,
        providerCredentialGeneration: beginCredentialGeneration,
      },
      ctx,
    );
    if (begun.action !== 'send') {
      if (deps.runtime.installed('email')) {
        if (begun.action === 'suppressed') {
          await deps.runtime
            .execute('email.campaign.mail_settled', { mailMessageId: job.messageId, outcome: 'suppressed' }, ctx)
            .catch((error: unknown) => console.error(`[mail] campaign suppressed ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
        } else if (begun.reason === 'NO_ADDRESS' || begun.reason === 'QUOTA_EXCEEDED') {
          await deps.runtime
            .execute('email.campaign.mail_settled', { mailMessageId: job.messageId, outcome: 'failed' }, ctx)
            .catch((error: unknown) => console.error(`[mail] campaign ${begun.reason.toLowerCase()} ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
        }
      }
      if (deps.runtime.installed('hr') && (begun.action === 'suppressed' || begun.reason === 'QUOTA_EXCEEDED')) {
        const hrOutcome = begun.action === 'suppressed' ? 'suppressed' : 'failed';
        const hrCode = begun.action === 'suppressed' ? 'MAIL_SUPPRESSED' : 'QUOTA_EXCEEDED';
        await deps.runtime
          .execute('hr.payslip.email_settle', { mailId: job.messageId, outcome: hrOutcome, errorCode: hrCode }, ctx)
          .catch((error: unknown) => console.error(`[mail] hr payslip ${hrOutcome} ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
        await deps.runtime
          .execute('hr.recruiting.email_settle', { mailId: job.messageId, outcome: hrOutcome, failureReason: hrCode }, ctx)
          .catch((error: unknown) => console.error(`[mail] hr candidate email ${hrOutcome} ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
      }
      return begun;
    }

    let result: Sent;
    if (resolved.kind === 'byo_unentitled') {
      result = { outcome: 'failed', code: 'EMAIL_UNENTITLED' };
    } else if (resolved.kind === 'byo_failed') {
      result = { outcome: 'failed', code: resolved.code, kind: 'auth' };
      await deps.runtime
        .execute(
          'email.provider.record_auth_failure',
          { accountId: resolved.accountId, code: resolved.code, expectedCredentialGeneration: resolved.credentialGeneration },
          ctx,
        )
        .catch((error: unknown) => console.error(`[mail] byo auth failure ${job.messageId.slice(0, 8)} not recorded: ${mailErrorCode(error)}`));
    } else {
      result = await sendOne(deps, job, begun, resolved.mailer);
      // Pause the org's BYO account only on account-wide credential/auth failures so remaining queued messages
      // are held back without silently falling back to platform credentials. Per-sender domain rejections
      // (`unverified_sender`) fail only that message instead of disabling the org's whole BYO provider,
      // preventing a low-privilege `email:send` key from pausing verified domains via an unverified `fromDomain`.
      // Note: mail_message_guard forbids sending -> queued (tested by mail.db.test.ts), so the single triggering
      // row is recorded honestly as failed while remaining queued rows stay paused on auth failures.
      if (resolved.kind === 'byo_ok' && result.outcome === 'failed' && result.kind === 'auth') {
        await deps.runtime
          .execute(
            'email.provider.record_auth_failure',
            { accountId: resolved.accountId, code: result.code, expectedCredentialGeneration: resolved.credentialGeneration },
            ctx,
          )
          .catch((error: unknown) => console.error(`[mail] byo auth failure ${job.messageId.slice(0, 8)} not recorded: ${mailErrorCode(error)}`));
      }
    }

    await deps.runtime.execute(
      'kernel.mail.queue.record',
      {
        messageId: job.messageId,
        attempt: begun.attempt,
        outcome: result.outcome,
        ...(result.outcome === 'sent' ? (result.providerMessageId ? { providerMessageId: result.providerMessageId } : {}) : { errorCode: result.code }),
        ...(result.outcome === 'failed' && result.kind ? { errorKind: result.kind } : {}),
        ...(result.outcome === 'failed' && result.suppressionScope ? { suppressionScope: result.suppressionScope } : {}),
      },
      ctx,
    );
    if (result.outcome === 'sent' && begun.source === 'finance.einvoice.notice_send' && deps.runtime.installed('finance')) {
      await deps.runtime
        .execute('finance.einvoice.notice_mail_settle', { mailId: job.messageId }, ctx)
        .catch((error: unknown) => console.error(`[mail] einvoice notice ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
    }
    if (begun.source === 'email.campaign' && deps.runtime.installed('email')) {
      await deps.runtime
        .execute('email.campaign.mail_settled', { mailMessageId: job.messageId, outcome: result.outcome }, ctx)
        .catch((error: unknown) => console.error(`[mail] campaign ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
    }
    if (begun.source === 'hr.payslip_email' && deps.runtime.installed('hr')) {
      await deps.runtime
        .execute(
          'hr.payslip.email_settle',
          {
            mailId: job.messageId,
            outcome: result.outcome,
            ...(result.outcome === 'sent'
              ? result.providerMessageId
                ? { providerMessageId: result.providerMessageId }
                : {}
              : { errorCode: result.code }),
          },
          ctx,
        )
        .catch((error: unknown) => console.error(`[mail] hr payslip ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
    }
    if (begun.source === 'hr.candidate_email' && deps.runtime.installed('hr')) {
      await deps.runtime
        .execute(
          'hr.recruiting.email_settle',
          {
            mailId: job.messageId,
            outcome: result.outcome,
            ...(result.outcome === 'sent'
              ? result.providerMessageId
                ? { providerMessageId: result.providerMessageId }
                : {}
              : { failureReason: result.code }),
          },
          ctx,
        )
        .catch((error: unknown) => console.error(`[mail] hr candidate email ${job.messageId.slice(0, 8)} not settled: ${mailErrorCode(error)}`));
    }
    return { action: 'recorded', outcome: result.outcome, code: result.outcome === 'sent' ? null : result.code };
  } finally {
    if (resolved.kind === 'byo_ok') {
      resolved.clearSecrets();
    }
  }
}

async function sendOne(
  deps: MailQueueDeps,
  job: MailJob,
  mail: Extract<QueuedMailBegin, { action: 'send' }>,
  effectiveMailer: MailProvider,
): Promise<Sent> {
  const template = Object.hasOwn(deps.templates, mail.templateKey) ? deps.templates[mail.templateKey] : undefined;
  if (!template) return { outcome: 'failed', code: 'TEMPLATE_UNKNOWN' };
  const briefingUserId =
    mail.templateKey === 'meetings.morning' && mail.source === 'meetings.morning' && typeof mail.sourceId === 'string' && mail.sourceId !== ''
      ? mail.sourceId
      : mail.templateKey === 'meetings.summary_ready' &&
          mail.source === 'meetings.summary_ready' &&
          typeof mail.sourceId === 'string' &&
          mail.sourceId !== '' &&
          typeof mail.payload.recipientUserId === 'string' &&
          UUID_RE.test(mail.payload.recipientUserId)
        ? mail.payload.recipientUserId
        : null;
  // Email E6 RFC 8058 headers apply to ludy_email marketing messages carrying (contactPointId, topicId);
  // projects.roadmap_shipped (#4400) uses its own board-subscriber fragment unsubscribe (public_roadmap_unsubscribe).
  const keyRing = deps.unsubscribeKeyRing ?? getConfiguredUnsubscribeKeyRing();
  const payloadContactPointId =
    mail.stream === 'marketing' && typeof mail.payload.contactPointId === 'string' && UUID_RE.test(mail.payload.contactPointId)
      ? mail.payload.contactPointId
      : null;
  const payloadTopicId =
    mail.stream === 'marketing' && typeof mail.payload.topicId === 'string' && UUID_RE.test(mail.payload.topicId)
      ? mail.payload.topicId
      : null;
  const apiBaseUrl = deps.apiPublicUrl || deps.publicUrl;
  const mintUnsubscribeTargets = (contactPointId: string, topicId: string) => {
    if (!keyRing?.current) return { url: null, list: undefined };
    const urlTok = signUnsubscribeToken({ orgId: job.orgId, contactPointId, topicId, mailId: job.messageId }, keyRing);
    if (!urlTok) return { url: null, list: undefined };
    const url = unsubscribeUrl(urlTok, apiBaseUrl);
    const mailtoTok = deps.bounceDomain ? signUnsubscribeMailtoToken(job.messageId, keyRing) : null;
    const mailto = mailtoTok && deps.bounceDomain ? unsubscribeMailtoAddress(mailtoTok, deps.bounceDomain) : null;
    return { url, list: mailto ? [url, mailto] : [url] };
  };
  if (mail.stream === 'marketing' && payloadContactPointId && payloadTopicId && !keyRing?.current) {
    return { outcome: 'failed', code: 'UNSUBSCRIBE_KEY_MISSING' };
  }
  const payloadUnsub = payloadContactPointId && payloadTopicId ? mintUnsubscribeTargets(payloadContactPointId, payloadTopicId) : { url: null, list: undefined };
  const campaignClickUrlFor =
    mail.stream === 'marketing' && keyRing?.current
      ? (target: { campaignId: string; linkId: string; urlHash: string }) => {
          const clickTok = signCampaignClickToken(
            {
              orgId: job.orgId,
              campaignId: target.campaignId,
              linkId: target.linkId,
              urlHash: target.urlHash,
            },
            keyRing,
          );
          return clickTok ? campaignClickUrl(clickTok, apiBaseUrl) : null;
        }
      : undefined;
  const campaignOpenUrlFor =
    mail.stream === 'marketing' && keyRing?.current
      ? (target: { campaignId: string; revision: number }) => {
          const openTok = signCampaignOpenToken(
            {
              orgId: job.orgId,
              campaignId: target.campaignId,
              revision: target.revision,
            },
            keyRing,
          );
          return openTok ? campaignOpenUrl(openTok, apiBaseUrl) : null;
        }
      : undefined;
  let content: Awaited<ReturnType<MailTemplate['render']>>;
  try {
    content = await template.render({
      orgId: job.orgId,
      ...(deps.broker ? { broker: deps.broker } : {}),
      messageId: job.messageId,
      sourceId: mail.sourceId,
      subject: mail.subject,
      payload: mail.payload,
      publicUrl: deps.publicUrl,
      apiPublicUrl: apiBaseUrl,
      brand: deps.brand ?? DEFAULT_BRAND_NAME,
      inboundAddress: deps.bounceDomain ? `${mail.inboundToken}@${deps.bounceDomain.toLowerCase()}` : null,
      conversationAddress: deps.bounceDomain && mail.conversationToken ? `${mail.conversationToken}@${deps.bounceDomain.toLowerCase()}` : null,
      unsubscribeUrl: payloadUnsub.url,
      ...(campaignClickUrlFor ? { campaignClickUrl: campaignClickUrlFor } : {}),
      ...(campaignOpenUrlFor ? { campaignOpenUrl: campaignOpenUrlFor } : {}),
      ...(deps.store ? { store: deps.store } : {}),
      execute: <T>(command: string, input: unknown) => deps.runtime.execute<T>(command, input, { actor: ACTOR, orgId: job.orgId }),
      query: <T>(name: string, input: unknown) => deps.runtime.query<T>(name, input, { actor: ACTOR, orgId: job.orgId }),
      ...(briefingUserId
        ? {
            queryBriefing: <T>(name: string, input: unknown) =>
              memberBriefingRuntime(deps.runtime, job.orgId, {
                memberUserId: briefingUserId,
                mailId: job.messageId,
              }).query<T>(name, input),
          }
        : {}),
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === 'OPT_IN_SUPERSEDED') {
      return { outcome: 'failed', code: error.code };
    }
    content = null;
  }
  if (!content) return { outcome: 'failed', code: 'TEMPLATE_DATA' };
  const listUnsubscribe = payloadUnsub.list;
  const returnPath = mail.bounceToken ? bounceAddress(mail.bounceToken, deps.bounceDomain) : undefined;
  let dkim: OutboundMail['dkim'];
  // A template outside the `email.*` family (the meeting follow-up) that names its own sender (it returns a senderDomainId or a fromAddress) is only sent from it once a
  // DKIM signature is attached: an unsigned mail from a customer domain is a spoofing risk. On every unsigned path it falls back to the deployment sender. A template
  // that sets only a display name (the sign mails) names no address and is untouched.
  const needsSignatureForOwnFrom = !mail.templateKey.startsWith('email.') && Boolean(content.senderDomainId || content.fromAddress);
  if (effectiveMailer.name === 'smtp' && content.senderDomainId && content.dkimSelector && deps.workerDb && deps.broker && deps.broker.id !== 'none') {
    let sealed: { domain: string; key_id: string; envelope: Buffer } | undefined;
    try {
      const { rows } = await sql<{ domain: string; key_id: string; envelope: Buffer }>`
        SELECT domain, key_id, envelope FROM ludy_email.dkim_key_get(${job.orgId}::uuid, ${content.senderDomainId}::uuid)`.execute(deps.workerDb);
      sealed = rows[0];
    } catch {
      if (!needsSignatureForOwnFrom) return { outcome: 'failed', code: 'DKIM_KEY_OPEN_FAILED' };
      sealed = undefined;
    }
    if (sealed) {
      const envelopeCopy = Buffer.from(sealed.envelope);
      let privateKey: string;
      try {
        privateKey = deps.broker.open(
          { keyId: sealed.key_id, envelope: envelopeCopy },
          { orgId: job.orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: sealed.domain },
        );
      } catch {
        if (!needsSignatureForOwnFrom) return { outcome: 'failed', code: 'DKIM_KEY_OPEN_FAILED' };
        privateKey = '';
      } finally {
        envelopeCopy.fill(0);
      }
      if (privateKey) dkim = { domainName: sealed.domain, keySelector: content.dkimSelector, privateKey };
    }
  }
  const dropFrom = needsSignatureForOwnFrom && !dkim;
  const outbound: OutboundMail = {
    to: mail.to,
    subject: content.subject,
    text: content.text,
    html: content.html,
    messageId: mail.messageIdHeader,
    stream: mail.stream,
    ...(returnPath ? { returnPath } : {}),
    ...(content.replyTo ? { replyTo: content.replyTo } : {}),
    ...(content.inReplyTo ? { inReplyTo: content.inReplyTo } : {}),
    ...(content.references?.length ? { references: content.references } : {}),
    ...(content.fromName && !dropFrom ? { fromName: content.fromName } : {}),
    ...(content.fromAddress && !dropFrom ? { fromAddress: content.fromAddress } : {}),
    ...(content.listId ? { listId: content.listId } : {}),
    ...(content.feedbackId ? { feedbackId: content.feedbackId } : {}),
    ...(dkim ? { dkim } : {}),
    ...(content.attachments?.length ? { attachments: content.attachments } : {}),
    ...(listUnsubscribe ? { listUnsubscribe, listUnsubscribePost: true } : {}),
  };
  try {
    const isSensitiveBriefingMail =
      (mail.templateKey === 'meetings.morning' && !('count' in mail.payload)) ||
      (mail.templateKey === 'meetings.summary_ready' && typeof mail.payload.recipientUserId === 'string');
    if (!effectiveMailer.enabled) {
      // The log provider shows the mail in the logs; nothing leaves the deployment. A reply to a customer, a full morning briefing, or a rich post-meeting summary is not shown: its contents are sensitive.
      if (mail.templateKey !== 'kernel.conversation_reply' && !isSensitiveBriefingMail) {
        await Promise.resolve()
          .then(() => effectiveMailer.send(outbound))
          .catch(() => undefined);
      }
      return { outcome: 'failed', code: 'MAIL_OFF' };
    }
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; ; attempt++) {
      let result: SendResult;
      try {
        result = await withTimeout(effectiveMailer, outbound, deps.sendTimeoutMs ?? SEND_TIMEOUT_MS);
      } catch {
        // A timeout, or a provider that threw: it may have taken the mail.
        return { outcome: 'ambiguous', code: 'SEND_TIMEOUT' };
      }
      if (result.status === 'accepted') return { outcome: 'sent', ...(result.providerMessageId ? { providerMessageId: result.providerMessageId } : {}) };
      if (result.status === 'unknown') return { outcome: 'ambiguous', code: codeOf(result.code) };
      const delay = RETRY_DELAYS_MS[attempt];
      if ((result.error === 'transient' || result.error === 'rate_limited') && delay !== undefined) {
        await sleep(Math.max(delay, Math.min(result.retryAfterMs ?? 0, 30_000)));
        continue;
      }
      return {
        outcome: 'failed',
        code: codeOf(result.code),
        kind: result.error,
        ...(result.suppressionScope ? { suppressionScope: result.suppressionScope } : {}),
      };
    }
  } finally {
    if (dkim) {
      dkim.privateKey = '';
    }
    delete outbound.dkim;
  }
}

// What an error is, for the logs: its code or name, never its message or detail (a database error's detail can quote
// the row, address and all).
export function mailErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && /^[A-Za-z]{1,64}$/.test(name)) return name;
  }
  return 'ERROR';
}

// A provider's code as the row keeps it (A-Z, digits, underscore).
function codeOf(code: string): string {
  const cleaned = code
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^[^A-Z]+/, '')
    .slice(0, 64);
  return cleaned || 'SEND_FAILED';
}

async function withTimeout(mailer: MailProvider, mail: OutboundMail, ms: number): Promise<SendResult> {
  const send = Promise.resolve().then(() => mailer.send(mail));
  send.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  try {
    return await Promise.race([send, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Mail retention: the address and subject 13 months after a mail was written, its merge data 30 days after a final
// status (ludy_kernel.mail_retention_purge), in batches until none is left or the run's budget is spent.
export async function purgeMail(workerDb: Db, batch = 10_000, maxBatches = 100): Promise<Record<string, number>> {
  const cleared: Record<string, number> = {};
  for (let i = 0; i < maxBatches; i++) {
    const { rows } = await sql<{ store: string; deleted: number; more: boolean }>`SELECT store, deleted, more FROM ludy_kernel.mail_retention_purge(${batch}::int)`.execute(workerDb);
    for (const row of rows) cleared[row.store] = (cleared[row.store] ?? 0) + row.deleted;
    const stuck = rows.filter((r) => r.more && r.deleted === 0).map((r) => r.store);
    if (stuck.length > 0) {
      opsAlert(`[retention] ALERT mail purge cleared 0 rows while old ones remain: ${stuck.join(', ')}`);
      break;
    }
    if (!rows.some((r) => r.more)) break;
  }
  return cleared;
}
