// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// Worker handlers for mail-sync (incremental Gmail/Outlook/IMAP/Sandbox sync + disconnect revocation),
// mail-send (crash-safe external_call idempotent outbound send), and mail-revoke (member removal cleanup).
// Zero MIME/HTML parsing in the worker (delegates strictly to crove-extract `mail_mime` outside DB tx).
// Zero raw network calls here (all provider I/O goes through deps.mailProviders).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  MailAiDisabledError,
  buildFallbackMailTriage,
  withAiScope,
  type MailTriageData,
  type MailTriageInput,
  type MailTriageResult,
} from '@ludy/agent';
import type { Db } from '@ludy/db';
import { EXTRACT_LIMIT_RETRIES, type ExtractClient, type ExtractErrorCode } from '@ludy/extract-contract';
import {
  MEMBER_VY_RUN_ERROR_CODES,
  type BillingSnapshotPort,
  type MemberVyRunErrorCode,
} from '@ludy/kernel';
import {
  MAIL_REPLY_TO_MAX,
  zMailAddress,
  zMailSyncAttachmentItem,
  zMailSyncMessageItem,
  type MailAddress,
  type MailAiTriageMetaView,
  type MailAiTriageSourceView,
  type MailMailboxWorkerContextView,
  type MailMessageBeginSendResult,
  type MailSyncApplyInput,
  type MailSyncImapStateView,
  type MailSyncOutlookStateView,
  type MailSyncWritebackMovedMessage,
  type MailSyncWritebackPendingView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  mailKey,
  memberVyRuntime,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
  type SystemActor,
} from '@ludy/kernel-runtime';
import { guardAiMeter, memberVyRunMeter, systemMeter, type AiPrice } from './ai-meter.ts';
import {
  buildOutboundRfc822,
  hasControlChar,
  mailCredentialBinding,
  zWebmailSecret,
  type ImapSyncSession,
  type LudyMailGmailConnector,
  type LudyMailImapSmtpConnector,
  type LudyMailOutlookConnector,
  type LudyMailSandboxConnector,
  type OutboundRfc822Attachment,
  type WebmailImapSmtpConfig,
  type WebmailImapSmtpSecret,
  type WebmailOAuthSecret,
  type WebmailSecret,
  type WebmailSyncBatchResult,
  type WebmailSyncedRawMessage,
  type WebmailWritebackRequest,
  type WebmailWritebackResult,
} from '@ludy/mail';
import { normalizeImapProviderMessageId } from '@ludy/mod-mail';

export interface MailProvidersBundle {
  gmail?: LudyMailGmailConnector;
  outlook?: LudyMailOutlookConnector;
  imapSmtp: LudyMailImapSmtpConnector;
  sandbox: LudyMailSandboxConnector;
}

export interface MailSyncJob {
  sweep?: true;
  orgId?: string;
  mailboxId?: string;
  writebackOnly?: true;
}

export interface MailSendJob {
  orgId: string;
  messageId: string;
}

export interface MailRevokeJob {
  orgId: string;
  userId: string;
}

export interface MailAiTriageJob {
  orgId: string;
  mailboxId: string;
  threadId: string;
}

export type MailAiTriageFn = (input: MailTriageInput) => Promise<MailTriageResult>;

export interface MailAiTriageWorkerDeps {
  runtime: Runtime;
  triageWriter: MailAiTriageFn | null;
  price?: AiPrice | undefined;
  defaultMonthlyBudget?: string | null | undefined;
  billingSnapshot?: BillingSnapshotPort | undefined;
}

export interface MailAiTriageRunOutcome {
  status: 'applied' | 'skipped' | 'deferred';
  mode: 'ai' | 'deterministic' | 'skipped';
  reason?: string | undefined;
  category?: string | undefined;
}

export interface MailSyncWorkerDeps {
  workerDb: Db;
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
  broker: CredentialBroker | null;
  mailProviders: MailProvidersBundle;
  /** Optional override for bounded raw-message RAM budget (defaults to 25 MiB). */
  maxRawBufferBytes?: number;
  /** Optional override for bounded retries on transient extract failures (defaults to EXTRACT_LIMIT_RETRIES). */
  extractTransientRetries?: number;
  /** Optional override for shared per-mailbox IMAP wall-clock budget in ms (defaults to 120,000 ms). */
  imapMailboxSyncBudgetMs?: number;
  /** Optional override for minimum remaining budget in ms required before starting another IMAP folder (defaults to 15,000 ms). */
  imapMinFolderSliceMs?: number;
}

export interface SentCopyScheduleRequest {
  /** Serializes saves per IMAP host so fragile servers do not hit connection caps. */
  hostKey: string;
  messageId: string;
  estimatedBytes: number;
  save: () => Promise<void>;
}

export interface SentCopyScheduler {
  schedule(req: SentCopyScheduleRequest): boolean;
  drain(timeoutMs?: number): Promise<void>;
}

export interface SentCopySchedulerOptions {
  maxConcurrent?: number;
  maxPending?: number;
  maxPendingPerHost?: number;
  maxPendingBytes?: number;
}

const DEFAULT_SENT_COPY_MAX_CONCURRENT = 4;
const DEFAULT_SENT_COPY_MAX_PENDING = 32;
const DEFAULT_SENT_COPY_MAX_PENDING_PER_HOST = 8;
const DEFAULT_SENT_COPY_MAX_PENDING_BYTES = 64 * 1024 * 1024;

/**
 * Runs IMAP Sent-folder copy appends off the mail-send job slot so a slow IMAP server cannot delay
 * sends from other mailboxes (#13943). Serializes per host and bounds total concurrency and queued bytes.
 */
export function createSentCopyScheduler(options: SentCopySchedulerOptions = {}): SentCopyScheduler {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_SENT_COPY_MAX_CONCURRENT));
  const maxPending = Math.max(0, Math.floor(options.maxPending ?? DEFAULT_SENT_COPY_MAX_PENDING));
  const maxPendingPerHost = Math.max(0, Math.floor(options.maxPendingPerHost ?? DEFAULT_SENT_COPY_MAX_PENDING_PER_HOST));
  const maxPendingBytes = Math.max(0, Math.floor(options.maxPendingBytes ?? DEFAULT_SENT_COPY_MAX_PENDING_BYTES));

  let activeTotal = 0;
  let pendingBytes = 0;
  let stopping = false;
  const activeHosts = new Set<string>();
  const pendingByHost = new Map<string, number>();
  const queue: SentCopyScheduleRequest[] = [];
  const inFlight = new Map<Promise<void>, string>();

  const start = (req: SentCopyScheduleRequest): void => {
    activeTotal += 1;
    activeHosts.add(req.hostKey);
    const task = req
      .save()
      .catch(() => undefined)
      .finally(() => {
        activeTotal -= 1;
        activeHosts.delete(req.hostKey);
        inFlight.delete(task);
        pump();
      });
    inFlight.set(task, req.messageId);
  };

  const pump = (): void => {
    if (stopping) return;
    for (let i = 0; i < queue.length && activeTotal < maxConcurrent; ) {
      const candidate = queue[i]!;
      if (activeHosts.has(candidate.hostKey)) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      pendingBytes = Math.max(0, pendingBytes - Math.max(0, candidate.estimatedBytes));
      const hostCount = (pendingByHost.get(candidate.hostKey) ?? 1) - 1;
      if (hostCount <= 0) pendingByHost.delete(candidate.hostKey);
      else pendingByHost.set(candidate.hostKey, hostCount);
      start(candidate);
    }
  };

  return {
    schedule(req: SentCopyScheduleRequest): boolean {
      if (stopping) return false;
      if (!activeHosts.has(req.hostKey) && activeTotal < maxConcurrent) {
        start(req);
        return true;
      }
      const bytes = Math.max(0, req.estimatedBytes);
      const hostPending = pendingByHost.get(req.hostKey) ?? 0;
      if (
        queue.length >= maxPending ||
        hostPending >= maxPendingPerHost ||
        (bytes > 0 && pendingBytes + bytes > maxPendingBytes)
      ) {
        console.warn(
          `[mail-send] Sent folder copy backlog full for ${req.messageId.slice(0, 8)}, saving inline`,
        );
        return false;
      }
      queue.push(req);
      pendingBytes += bytes;
      pendingByHost.set(req.hostKey, hostPending + 1);
      return true;
    },
    async drain(timeoutMs = 5_000): Promise<void> {
      stopping = true;
      if (queue.length > 0) {
        const dropped = queue.splice(0, queue.length);
        pendingBytes = 0;
        pendingByHost.clear();
        for (const req of dropped) {
          console.warn(
            `[mail-send] no copy saved in the IMAP Sent folder for ${req.messageId.slice(0, 8)}: SHUTDOWN`,
          );
        }
      }
      if (inFlight.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(inFlight.keys()),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      for (const messageId of inFlight.values()) {
        console.warn(
          `[mail-send] no copy saved in the IMAP Sent folder for ${messageId.slice(0, 8)}: SHUTDOWN_TIMEOUT`,
        );
      }
    },
  };
}

export interface MailSendWorkerDeps {
  runtime: Runtime;
  store: BlobStore;
  broker: CredentialBroker | null;
  mailProviders: MailProvidersBundle;
  /** Optional override for post-send recordOutcome transient DB retry delays in ms. */
  recordSentRetryDelaysMs?: readonly number[];
  /** Optional sleep hook for deterministic unit testing of post-send retries. */
  sleep?: (ms: number) => Promise<void>;
  /** Optional scheduler to run IMAP saveSentCopy off the mail-send job slot (#13943). */
  scheduleSentCopy?: (req: SentCopyScheduleRequest) => boolean;
}

export interface MailRevokeWorkerDeps {
  runtime: Runtime;
}

const SYSTEM_SYNC_ACTOR: SystemActor = { type: 'system', component: 'mail.sync' };
const SYSTEM_SEND_ACTOR: SystemActor = { type: 'system', component: 'mail.send' };
const SYSTEM_REVOKE_ACTOR: SystemActor = { type: 'system', component: 'mail.revoke' };
const SYSTEM_TRIAGE_ACTOR: SystemActor = { type: 'system', component: 'mail.ai_triage' };

const MAIL_SWEEP_BATCH_LIMIT = 50;
const MAIL_IMAP_MAILBOX_SYNC_BUDGET_MS = 120_000;
const MAIL_IMAP_MIN_FOLDER_SLICE_MS = 15_000;
const MAIL_IMAP_MAX_CUSTOM_FOLDERS_PER_PASS = 10;
const MAIL_MAX_CURSOR_CHARS = 65_536;
const OAUTH_REFRESH_SKEW_MS = 5 * 60 * 1000;
const MAX_HTML_READ_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_READ_BYTES = 25 * 1024 * 1024;
export const MAIL_SYNC_MAX_RAW_BUFFER_BYTES = 25 * 1024 * 1024;
const SYNC_APPLY_MESSAGE_CHUNK_SIZE = 50;
const SYNC_APPLY_BULK_CHUNK_SIZE = 500;
const RECORD_SENT_RETRY_DELAYS_MS: readonly number[] = [150, 450];
const MAX_TRANSIENT_EXTRACT_RETRIES = 3;
const FALLBACK_MAIL_ADDRESS = 'unknown@unknown.invalid';

// Input resource-limit failures (timeout, memory) can come from either transient sandbox load or a hostile email:
// retry boundedly (EXTRACT_LIMIT_RETRIES), then store a contract-valid placeholder so one crafted email cannot
// permanently DoS a mailbox or monopolize the shared parser slot (packages/extract-contract/src/index.ts).
const INPUT_LIMIT_EXTRACT_ERROR_CODES: ReadonlySet<ExtractErrorCode> = new Set([
  'timeout',
  'memory',
]);

// Service/call failures (bad_request from stalled/timed-out request body in apps/extract, busy, internal,
// or thrown ExtractServiceError) are not caused by the email input: retry boundedly and hold cursor
// advancement so incoming mail is never dropped or turned into a placeholder during a transient glitch.
const SERVICE_EXTRACT_ERROR_CODES: ReadonlySet<ExtractErrorCode> = new Set([
  'bad_request',
  'busy',
  'internal',
]);

// Basic local@domain shape with zero whitespace or C0/C1 control chars; length (3..254) is enforced by zMailAddress.
// oxlint-disable-next-line no-control-regex
const MAIL_ADDR_CHAR_RE = /^[^\s@\u0000-\u001f\u007f-\u009f]+@[^\s@\u0000-\u001f\u007f-\u009f]+$/;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const DEFINITE_SEND_FAILURE_CODES = new Set([
  'OAUTH_EXPIRED',
  'MAILBOX_AUTH_FAILED',
  'MAILBOX_CONFIG_INVALID',
  'MAILBOX_SEND_INVALID',
  'MAIL_INVALID_RECIPIENT',
  'MAIL_HEADER_INJECTION',
  'MAIL_TOO_MANY_RECIPIENTS',
  'MAIL_RECIPIENT_REQUIRED',
  'MAIL_ATTACHMENT_TOO_LARGE',
  'MAILBOX_INACTIVE',
  'MAIL_STORAGE_KEY_FORBIDDEN',
]);

function isPermanentAuthError(error: unknown): boolean {
  if (!(error instanceof DomainError)) return false;
  if (error.code === 'OAUTH_EXPIRED') return true;
  if (error.code === 'MAILBOX_AUTH_FAILED') return error.status === 401;
  if (error.code === 'OAUTH_REFRESH_FAILED') {
    return error.status === 400 || error.status === 401 || error.status === 403;
  }
  return false;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Sanitizes an inbound Message-ID / In-Reply-To / References token at ingest:
 * rejects control characters, whitespace, nested angle brackets, and oversized (>512) tokens,
 * while preserving legacy non-`@` tokens (e.g. `<abc123>`) so IMAP exact-header threading stays intact.
 * Outbound replies strictly enforce RFC 5322 `<local@domain>` via sanitizeRfcMessageId / sanitizeThreadingHeader.
 */
function sanitizeInboundMessageIdToken(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  const inner = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
  if (inner.length === 0 || inner.length > 510 || inner.includes('<') || inner.includes('>') || /\s/.test(inner)) {
    return null;
  }
  return `<${inner}>`;
}

function cutSafe(value: string, max: number): string {
  const wellFormed = value.toWellFormed();
  if (wellFormed.length <= max) return wellFormed;
  const code = wellFormed.charCodeAt(max - 1);
  return wellFormed.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function sanitizeMailEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.toWellFormed().trim().toLowerCase();
  if (normalized.length < 3 || normalized.length > 254) return null;
  if (!MAIL_ADDR_CHAR_RE.test(normalized)) return null;
  const atIdx = normalized.indexOf('@');
  const domain = normalized.slice(atIdx + 1);
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  const parsed = zMailAddress.shape.email.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}

function sanitizeDisplayName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = cutSafe(raw.trim(), 200).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeMailAddress(addr: { address: string; name: string | null }): MailAddress | null {
  const email = sanitizeMailEmail(addr.address);
  if (!email) return null;
  const parsed = zMailAddress.safeParse({
    email,
    name: sanitizeDisplayName(addr.name),
  });
  return parsed.success ? parsed.data : null;
}

function sanitizeMailAddressList(list: ReadonlyArray<{ address: string; name: string | null }>): MailAddress[] {
  const out: MailAddress[] = [];
  for (const entry of list) {
    if (out.length >= 100) break;
    const sanitized = sanitizeMailAddress(entry);
    if (sanitized) out.push(sanitized);
  }
  return out;
}

function safeProviderId(raw: string | null | undefined, fallback: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return cutSafe(fallback, 256);
  const wellFormed = raw.toWellFormed();
  if (wellFormed.length <= 256) return wellFormed;
  const digest = sha256Hex(Buffer.from(wellFormed, 'utf8')).slice(0, 32);
  return `${cutSafe(wellFormed, 223)}:${digest}`;
}

function sanitizeFolderIds(rawFolderIds: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawFolderIds ?? []) {
    if (out.length >= 20) break;
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const wellFormed = raw.toWellFormed();
    const bounded =
      wellFormed.length <= 256
        ? wellFormed
        : `${cutSafe(wellFormed, 223)}:${sha256Hex(Buffer.from(wellFormed, 'utf8')).slice(0, 32)}`;
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
  }
  return out.length > 0 ? out : ['INBOX'];
}

function sanitizeLabels(rawLabels: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const label of rawLabels ?? []) {
    if (out.length >= 50) break;
    if (typeof label !== 'string') continue;
    out.push(cutSafe(label, 100));
  }
  return out;
}

function normalizeProviderUid(raw: number | null | undefined): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
}

function normalizeIsoDatetime(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return /^\d{4}-\d{2}-\d{2}T/.test(iso) ? iso : null;
}

function buildPlaceholderSyncMessage(
  rawMsg: WebmailSyncedRawMessage,
  mailboxEmail: string,
  reasonCode: string,
  fallbackSubject?: string | null,
): MailSyncApplyInput['messages'][number] {
  const fallbackMsgId = `msg:${sha256Hex(rawMsg.rawRfc822).slice(0, 32)}`;
  const providerMessageId = safeProviderId(rawMsg.providerMessageId, fallbackMsgId);
  const providerThreadId = safeProviderId(rawMsg.providerThreadId, providerMessageId);
  const direction = rawMsg.direction === 'outbound' ? 'outbound' : 'inbound';
  const fromAddress =
    direction === 'outbound'
      ? (sanitizeMailEmail(mailboxEmail) ?? FALLBACK_MAIL_ADDRESS)
      : FALLBACK_MAIL_ADDRESS;
  const trimmedSubject = typeof fallbackSubject === 'string' ? cutSafe(fallbackSubject.trim(), 1000).trim() : '';
  const safeReason = reasonCode.replace(/[^\w.-]/g, '_').slice(0, 64) || 'unknown';

  return zMailSyncMessageItem.parse({
    providerMessageId,
    providerThreadId,
    providerFolderIds: sanitizeFolderIds(rawMsg.providerFolderIds),
    providerUid: normalizeProviderUid(rawMsg.providerUid),
    rfcMessageId: null,
    inReplyTo: null,
    referencesIds: [],
    direction,
    fromAddress,
    fromName: null,
    toAddresses: [],
    ccAddresses: [],
    bccAddresses: [],
    replyToAddresses: [],
    subject: trimmedSubject.length > 0 ? trimmedSubject : '[Unreadable message]',
    bodyText: `[Message content could not be parsed: ${safeReason}]`,
    sanitizedHtmlKey: null,
    hasRemoteImages: false,
    isRead: Boolean(rawMsg.isRead),
    isFlagged: Boolean(rawMsg.isFlagged),
    isImportant: Boolean(rawMsg.isImportant),
    labels: sanitizeLabels(rawMsg.labels),
    sentAt: normalizeIsoDatetime(rawMsg.internalDate) ?? new Date().toISOString(),
    attachments: [],
  });
}

function isInvoiceCandidateAttachment(filename: string, contentType: string): boolean {
  const ct = contentType.toLowerCase();
  const name = filename.toLowerCase();
  if (ct === 'application/xml' || ct === 'text/xml' || name.endsWith('.xml')) return true;
  if (ct === 'application/pdf' || name.endsWith('.pdf')) {
    return /(hoa.?don|invoice|vat|gtgt|e-?inv)/i.test(name);
  }
  return false;
}

function unsealMailboxSecret(
  broker: CredentialBroker | null,
  orgId: string,
  ctx: MailMailboxWorkerContextView,
): WebmailSecret | null {
  if (ctx.provider === 'sandbox') {
    return { kind: 'sandbox', tag: ctx.mailboxId };
  }
  if (!ctx.credential || !broker || broker.id === 'none') {
    return null;
  }
  const envelope = Buffer.from(ctx.credential.envelope, 'base64');
  const plain = broker.open(
    { keyId: ctx.credential.keyId, envelope },
    mailCredentialBinding(orgId, ctx.mailboxId, ctx.provider),
  );
  const parsedJson: unknown = JSON.parse(plain);
  return zWebmailSecret.parse(parsedJson);
}

function sealMailboxSecret(
  broker: CredentialBroker,
  orgId: string,
  ctx: MailMailboxWorkerContextView,
  secret: WebmailSecret,
): { keyId: string; envelope: string; tokenExpiresAt: string | null } {
  const sealed = broker.seal(
    JSON.stringify(secret),
    mailCredentialBinding(orgId, ctx.mailboxId, ctx.provider),
  );
  return {
    keyId: sealed.keyId,
    envelope: sealed.envelope.toString('base64'),
    tokenExpiresAt: secret.kind === 'oauth' ? secret.expiresAt : null,
  };
}

function needsOAuthRefresh(secret: WebmailOAuthSecret, nowMs = Date.now()): boolean {
  if (!secret.refreshToken) return false;
  if (!secret.expiresAt) return false;
  const expiresMs = Date.parse(secret.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs - nowMs <= OAUTH_REFRESH_SKEW_MS;
}

async function ensureFreshOAuthSecret(
  deps: { broker: CredentialBroker | null; mailProviders: MailProvidersBundle },
  orgId: string,
  ctx: MailMailboxWorkerContextView,
  secret: WebmailOAuthSecret,
): Promise<{
  secret: WebmailOAuthSecret;
  refreshedCredential?: { keyId: string; envelope: string; tokenExpiresAt: string | null };
}> {
  if (!needsOAuthRefresh(secret) || !secret.refreshToken) {
    return { secret };
  }
  let nextSecret: WebmailOAuthSecret;
  if (ctx.provider === 'gmail') {
    if (!deps.mailProviders.gmail) {
      throw new DomainError('MAILBOX_PROVIDER_UNCONFIGURED', 503, 'Gmail connector is not configured');
    }
    nextSecret = await deps.mailProviders.gmail.refreshToken(secret.refreshToken);
  } else if (ctx.provider === 'outlook') {
    if (!deps.mailProviders.outlook) {
      throw new DomainError('MAILBOX_PROVIDER_UNCONFIGURED', 503, 'Outlook connector is not configured');
    }
    nextSecret = await deps.mailProviders.outlook.refreshToken(secret.refreshToken);
  } else {
    return { secret };
  }

  if (!deps.broker || deps.broker.id === 'none') {
    return { secret: nextSecret };
  }
  const refreshedCredential = sealMailboxSecret(deps.broker, orgId, ctx, nextSecret);
  return { secret: nextSecret, refreshedCredential };
}

function imapConfigFromContext(ctx: MailMailboxWorkerContextView): WebmailImapSmtpConfig {
  if (!ctx.imapHost || ctx.imapPort !== 993 || !ctx.smtpHost || (ctx.smtpPort !== 465 && ctx.smtpPort !== 587)) {
    throw new DomainError('MAILBOX_CONFIG_INVALID', 422, 'IMAP/SMTP mailbox configuration is incomplete');
  }
  return {
    imapHost: ctx.imapHost,
    imapPort: 993,
    smtpHost: ctx.smtpHost,
    smtpPort: ctx.smtpPort,
  };
}

async function handleDisconnectingMailbox(
  deps: MailSyncWorkerDeps,
  orgId: string,
  mailboxId: string,
): Promise<void> {
  const revokeCtx = await deps.runtime.query<MailMailboxWorkerContextView | null>(
    'mail.mailbox.worker_context',
    { mailboxId, purpose: 'revoke' },
    { actor: SYSTEM_SYNC_ACTOR, orgId },
  );
  if (!revokeCtx || revokeCtx.status !== 'disconnecting') return;

  try {
    const secret = unsealMailboxSecret(deps.broker, orgId, revokeCtx);
    if (secret) {
      if (revokeCtx.provider === 'gmail' && secret.kind === 'oauth' && deps.mailProviders.gmail) {
        const token = secret.refreshToken ?? secret.accessToken;
        await deps.mailProviders.gmail.revokeOAuthToken(token);
      } else if (revokeCtx.provider === 'outlook' && secret.kind === 'oauth' && deps.mailProviders.outlook) {
        const token = secret.refreshToken ?? secret.accessToken;
        await deps.mailProviders.outlook.revokeOAuthToken(token);
      } else if (revokeCtx.provider === 'sandbox') {
        await deps.mailProviders.sandbox.revokeOAuthToken();
      }
    }
  } catch (error) {
    // Best-effort upstream revocation: always complete local credential wipe in finish_disconnect.
    console.warn(
      `[mail-sync] upstream revoke failed for mailbox ${mailboxId.slice(0, 8)}:`,
      error instanceof Error ? error.message : String(error),
    );
  }

  await deps.runtime.execute(
    'mail.mailbox.finish_disconnect',
    { mailboxId },
    { actor: SYSTEM_SYNC_ACTOR, orgId },
  );
}

async function extractAndStoreRawMessage(
  deps: MailSyncWorkerDeps,
  orgId: string,
  mailboxEmail: string,
  rawMsg: WebmailSyncedRawMessage,
  maxTransientRetries: number,
): Promise<MailSyncApplyInput['messages'][number]> {
  const isRetryableExtractCode = (code: ExtractErrorCode): boolean =>
    INPUT_LIMIT_EXTRACT_ERROR_CODES.has(code) || SERVICE_EXTRACT_ERROR_CODES.has(code);

  let extracted = await deps.extract.extract('mail_mime', rawMsg.rawRfc822);
  let retryCount = 0;
  while (!extracted.ok && isRetryableExtractCode(extracted.code) && retryCount < maxTransientRetries) {
    retryCount += 1;
    console.warn(
      `[mail-sync] retryable mail_mime extract failure (${extracted.code}) for ${cutSafe(rawMsg.providerMessageId, 64)}; retrying (${retryCount}/${maxTransientRetries})`,
    );
    extracted = await deps.extract.extract('mail_mime', rawMsg.rawRfc822);
  }

  if (!extracted.ok) {
    if (SERVICE_EXTRACT_ERROR_CODES.has(extracted.code)) {
      console.warn(
        `[mail-sync] extract service failure persisted (${extracted.code}) for ${cutSafe(rawMsg.providerMessageId, 64)}; holding cursor`,
      );
      throw new DomainError(
        'MAIL_EXTRACT_TRANSIENT',
        503,
        `Transient mail_mime extraction service failure (${extracted.code}); sync cursor held for retry`,
        { extractCode: extracted.code },
      );
    }
    console.warn(
      `[mail-sync] unreadable mail_mime extract failure (${extracted.code}) for ${cutSafe(rawMsg.providerMessageId, 64)}; storing placeholder`,
    );
    // Store a contract-valid metadata placeholder across ALL providers (Gmail, Outlook, IMAP, Sandbox)
    // for deterministic input failures (invalid, too_large) and exhausted per-input limits (timeout, memory),
    // so the user sees the envelope notice and one crafted email can never permanently stall sync or starve the parser.
    return buildPlaceholderSyncMessage(rawMsg, mailboxEmail, extracted.code);
  }

  const mail = extracted.message;
  let sanitizedHtmlKey: string | null = null;
  if (mail.sanitizedHtml && mail.sanitizedHtml.length > 0) {
    const htmlBytes = Buffer.from(mail.sanitizedHtml, 'utf8');
    const htmlSha = sha256Hex(htmlBytes);
    sanitizedHtmlKey = mailKey(orgId, htmlSha);
    await deps.store.put(sanitizedHtmlKey, htmlBytes, 'text/html; charset=utf-8');
  }

  const attachments: MailSyncApplyInput['messages'][number]['attachments'] = [];
  for (const att of mail.attachments.slice(0, 50)) {
    if (att.truncated || !att.contentBase64) continue;
    const bytes = Buffer.from(att.contentBase64, 'base64');
    const actualSha = sha256Hex(bytes);
    if (actualSha !== att.sha256.toLowerCase()) {
      console.warn(
        `[mail-sync] attachment sha256 mismatch from sandbox for ${cutSafe(rawMsg.providerMessageId, 64)}`,
      );
      continue;
    }
    const storageKey = mailKey(orgId, actualSha);
    const parsedAtt = zMailSyncAttachmentItem.safeParse({
      filename: cutSafe(att.filename.trim(), 512).trim() || 'attachment',
      contentType: cutSafe(att.contentType.trim(), 255).trim() || 'application/octet-stream',
      sizeBytes: bytes.byteLength,
      sha256: actualSha,
      storageKey,
      isInline: att.isInline,
      contentId: att.contentId ? cutSafe(att.contentId, 255) : null,
      invoiceCandidate: isInvoiceCandidateAttachment(att.filename, att.contentType),
    });
    if (!parsedAtt.success) {
      console.warn(
        `[mail-sync] skipping attachment failing contract validation for ${cutSafe(rawMsg.providerMessageId, 64)}`,
      );
      continue;
    }
    await deps.store.put(storageKey, bytes, parsedAtt.data.contentType);
    attachments.push(parsedAtt.data);
  }

  const normalizedMailboxEmail = sanitizeMailEmail(mailboxEmail);
  const parsedFromEmail = sanitizeMailEmail(mail.from?.address);
  const fromAddress =
    parsedFromEmail ??
    (rawMsg.direction === 'outbound' ? (normalizedMailboxEmail ?? FALLBACK_MAIL_ADDRESS) : FALLBACK_MAIL_ADDRESS);
  const direction =
    rawMsg.direction ??
    (parsedFromEmail !== null && normalizedMailboxEmail !== null && parsedFromEmail === normalizedMailboxEmail
      ? 'outbound'
      : 'inbound');

  const fallbackMsgId = `msg:${sha256Hex(rawMsg.rawRfc822).slice(0, 32)}`;
  const providerMessageId = safeProviderId(rawMsg.providerMessageId, fallbackMsgId);
  const providerThreadId = safeProviderId(rawMsg.providerThreadId, providerMessageId);

  const seenInboundRefs = new Set<string>();
  const sanitizedInboundRefs: string[] = [];
  for (const rawRef of mail.references.slice(0, 100)) {
    const safeRef = sanitizeInboundMessageIdToken(rawRef);
    if (safeRef && !seenInboundRefs.has(safeRef)) {
      seenInboundRefs.add(safeRef);
      sanitizedInboundRefs.push(safeRef);
    }
  }

  const candidate = {
    providerMessageId,
    providerThreadId,
    providerFolderIds: sanitizeFolderIds(rawMsg.providerFolderIds),
    providerUid: normalizeProviderUid(rawMsg.providerUid),
    rfcMessageId: sanitizeInboundMessageIdToken(mail.messageId),
    inReplyTo: sanitizeInboundMessageIdToken(mail.inReplyTo),
    referencesIds: sanitizedInboundRefs,
    direction,
    fromAddress,
    fromName: sanitizeDisplayName(mail.from?.name),
    toAddresses: sanitizeMailAddressList(mail.to),
    ccAddresses: sanitizeMailAddressList(mail.cc),
    bccAddresses: sanitizeMailAddressList(mail.bcc),
    replyToAddresses: sanitizeMailAddressList(mail.replyTo).slice(0, MAIL_REPLY_TO_MAX),
    subject: cutSafe(mail.subject ?? '', 1000),
    bodyText: cutSafe(mail.bodyText ?? '', 200_000),
    sanitizedHtmlKey,
    hasRemoteImages: mail.hasRemoteImages,
    isRead: Boolean(rawMsg.isRead),
    isFlagged: Boolean(rawMsg.isFlagged),
    isImportant: Boolean(rawMsg.isImportant),
    labels: sanitizeLabels(rawMsg.labels),
    sentAt: normalizeIsoDatetime(mail.sentAt) ?? normalizeIsoDatetime(rawMsg.internalDate),
    attachments,
  };

  const validated = zMailSyncMessageItem.safeParse(candidate);
  if (validated.success) {
    return validated.data;
  }

  console.warn(
    `[mail-sync] sync message failed contract validation for ${cutSafe(providerMessageId, 64)}: ${validated.error.issues.map((issue) => `${issue.path.map(String).join('.')}:${issue.code}`).join(', ')}`,
  );
  return buildPlaceholderSyncMessage(rawMsg, mailboxEmail, 'validation_fallback', candidate.subject);
}

async function applyParsedSyncBatch(args: {
  deps: MailSyncWorkerDeps;
  orgId: string;
  mailboxId: string;
  mailboxEmail: string;
  rawUpserts: WebmailSyncedRawMessage[];
  initialFolders: MailSyncApplyInput['folders'];
  finalFolders?: MailSyncApplyInput['folders'];
  singleFlushFolders?: MailSyncApplyInput['folders'];
  deletedProviderMessageIds: string[];
  deletedProviderUids: Array<{ providerFolderId: string; uid: number }>;
  flagUpdates: WebmailSyncBatchResult['flagUpdates'];
  clearedDeltaFolderIds?: string[];
  pruneMissingCustomFolders?: boolean;
  presentProviderFolderIds?: string[];
  expectedSyncCursor?: string | null;
  expectedLastSyncedAt?: string | null;
  nextCursor: string | null | undefined;
  refreshedCredential?: { keyId: string; envelope: string; tokenExpiresAt: string | null } | undefined;
  maxRawBufferBytes: number;
}): Promise<void> {
  const {
    deps,
    orgId,
    mailboxId,
    mailboxEmail,
    rawUpserts,
    initialFolders,
    finalFolders,
    singleFlushFolders,
    deletedProviderMessageIds,
    deletedProviderUids,
    flagUpdates,
    clearedDeltaFolderIds,
    pruneMissingCustomFolders,
    presentProviderFolderIds,
    expectedSyncCursor,
    expectedLastSyncedAt,
    nextCursor,
    refreshedCredential,
    maxRawBufferBytes,
  } = args;

  let isFirstFlush = true;
  let pendingMessages: MailSyncApplyInput['messages'] = [];
  let bufferedRawBytes = 0;

  const hasBulkTail =
    deletedProviderMessageIds.length > 0 ||
    deletedProviderUids.length > 0 ||
    flagUpdates.length > 0 ||
    (clearedDeltaFolderIds !== undefined && clearedDeltaFolderIds.length > 0) ||
    (pruneMissingCustomFolders === true && presentProviderFolderIds !== undefined && presentProviderFolderIds.length > 0);

  const selectFoldersForFlush = (isFirst: boolean, isLast: boolean): MailSyncApplyInput['folders'] => {
    if (isFirst && isLast) return singleFlushFolders ?? finalFolders ?? initialFolders;
    if (isFirst) return initialFolders;
    if (isLast) return finalFolders ?? [];
    return [];
  };

  const maxTransientRetries =
    deps.extractTransientRetries !== undefined &&
    Number.isInteger(deps.extractTransientRetries) &&
    deps.extractTransientRetries >= 0
      ? Math.min(deps.extractTransientRetries, MAX_TRANSIENT_EXTRACT_RETRIES)
      : EXTRACT_LIMIT_RETRIES;

  // Strictly outside DB transactions: parse MIME and sanitize HTML in crove-extract,
  // releasing each raw buffer immediately after extraction and flushing within the raw-byte RAM budget.
  while (rawUpserts.length > 0) {
    const rawMsg = rawUpserts.shift()!;
    const rawSize = rawMsg.rawRfc822.byteLength;
    let item: MailSyncApplyInput['messages'][number];
    try {
      item = await extractAndStoreRawMessage(deps, orgId, mailboxEmail, rawMsg, maxTransientRetries);
    } catch (error) {
      // On transient extraction/service failure, preserve already-parsed earlier messages (and any rotated OAuth
      // credential) WITHOUT advancing nextCursor or final IMAP watermarks so the failed message retries next run.
      if (pendingMessages.length > 0 || (isFirstFlush && refreshedCredential)) {
        try {
          await deps.runtime.execute(
            'mail.sync.apply',
            {
              mailboxId,
              folders: pendingMessages.length > 0 && isFirstFlush ? initialFolders : [],
              messages: pendingMessages,
              deletedProviderMessageIds: [],
              ...(deletedProviderMessageIds.length > 0
                ? { pendingDeletedProviderMessageIds: deletedProviderMessageIds.slice(0, 500) }
                : {}),
              deletedProviderUids: [],
              ...(deletedProviderUids.length > 0
                ? { pendingDeletedProviderUids: deletedProviderUids.slice(0, 500) }
                : {}),
              flagUpdates: [],
              ...(expectedSyncCursor !== undefined ? { expectedSyncCursor } : {}),
              ...(expectedLastSyncedAt !== undefined ? { expectedLastSyncedAt } : {}),
              ...(isFirstFlush && refreshedCredential ? { refreshedCredential } : {}),
            },
            { actor: SYSTEM_SYNC_ACTOR, orgId },
          );
        } catch (flushError) {
          console.warn(
            `[mail-sync] best-effort pre-abort flush failed for mailbox ${mailboxId.slice(0, 8)}:`,
            flushError instanceof Error ? flushError.message : String(flushError),
          );
        }
      }
      throw error;
    }
    pendingMessages.push(item);
    bufferedRawBytes += rawSize;

    const reachedCap =
      pendingMessages.length >= SYNC_APPLY_MESSAGE_CHUNK_SIZE ||
      (pendingMessages.length > 0 && bufferedRawBytes >= maxRawBufferBytes);

    if (reachedCap) {
      const isFinalFlush = rawUpserts.length === 0 && !hasBulkTail;
      const pendingDeletedHint = !isFinalFlush && deletedProviderUids.length > 0 ? deletedProviderUids.slice(0, 500) : undefined;
      const pendingDeletedMsgIdHint =
        !isFinalFlush && deletedProviderMessageIds.length > 0 ? deletedProviderMessageIds.slice(0, 500) : undefined;
      await deps.runtime.execute(
        'mail.sync.apply',
        {
          mailboxId,
          folders: selectFoldersForFlush(isFirstFlush, isFinalFlush),
          messages: pendingMessages,
          deletedProviderMessageIds: [],
          ...(pendingDeletedMsgIdHint ? { pendingDeletedProviderMessageIds: pendingDeletedMsgIdHint } : {}),
          deletedProviderUids: [],
          ...(pendingDeletedHint ? { pendingDeletedProviderUids: pendingDeletedHint } : {}),
          flagUpdates: [],
          ...(expectedSyncCursor !== undefined ? { expectedSyncCursor } : {}),
          ...(expectedLastSyncedAt !== undefined ? { expectedLastSyncedAt } : {}),
          ...(isFinalFlush && clearedDeltaFolderIds && clearedDeltaFolderIds.length > 0
            ? { clearedDeltaFolderIds: clearedDeltaFolderIds.slice(0, 500) }
            : {}),
          ...(isFinalFlush && pruneMissingCustomFolders === true && presentProviderFolderIds && presentProviderFolderIds.length > 0
            ? { pruneMissingCustomFolders: true, presentProviderFolderIds: presentProviderFolderIds.slice(0, 500) }
            : {}),
          ...(isFinalFlush && nextCursor !== undefined ? { nextCursor } : {}),
          ...(isFirstFlush && refreshedCredential ? { refreshedCredential } : {}),
        },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      isFirstFlush = false;
      pendingMessages = [];
      bufferedRawBytes = 0;
      if (isFinalFlush) {
        return;
      }
    }
  }

  // Flush any remaining parsed messages, deletions, flag updates, and commit nextCursor on the final chunk.
  const totalChunks = Math.max(
    1,
    Math.ceil(pendingMessages.length / SYNC_APPLY_MESSAGE_CHUNK_SIZE),
    Math.ceil(deletedProviderMessageIds.length / SYNC_APPLY_BULK_CHUNK_SIZE),
    Math.ceil(deletedProviderUids.length / SYNC_APPLY_BULK_CHUNK_SIZE),
    Math.ceil(flagUpdates.length / SYNC_APPLY_BULK_CHUNK_SIZE),
  );
  for (let i = 0; i < totalChunks; i += 1) {
    const msgChunk = pendingMessages.slice(
      i * SYNC_APPLY_MESSAGE_CHUNK_SIZE,
      (i + 1) * SYNC_APPLY_MESSAGE_CHUNK_SIZE,
    );
    const delIdChunk = deletedProviderMessageIds.slice(
      i * SYNC_APPLY_BULK_CHUNK_SIZE,
      (i + 1) * SYNC_APPLY_BULK_CHUNK_SIZE,
    );
    const delUidChunk = deletedProviderUids.slice(
      i * SYNC_APPLY_BULK_CHUNK_SIZE,
      (i + 1) * SYNC_APPLY_BULK_CHUNK_SIZE,
    );
    const flagChunk = flagUpdates.slice(
      i * SYNC_APPLY_BULK_CHUNK_SIZE,
      (i + 1) * SYNC_APPLY_BULK_CHUNK_SIZE,
    );
    const isLast = i === totalChunks - 1;
    const nextDeletedOffset = (i + 1) * SYNC_APPLY_BULK_CHUNK_SIZE;
    const pendingDeletedHint =
      !isLast && msgChunk.length > 0 && nextDeletedOffset < deletedProviderUids.length
        ? deletedProviderUids.slice(nextDeletedOffset, nextDeletedOffset + 500)
        : undefined;
    const pendingDeletedMsgIdHint =
      !isLast && msgChunk.length > 0 && nextDeletedOffset < deletedProviderMessageIds.length
        ? deletedProviderMessageIds.slice(nextDeletedOffset, nextDeletedOffset + 500)
        : undefined;
    await deps.runtime.execute(
      'mail.sync.apply',
      {
        mailboxId,
        folders: selectFoldersForFlush(isFirstFlush, isLast),
        messages: msgChunk,
        deletedProviderMessageIds: delIdChunk,
        ...(pendingDeletedMsgIdHint ? { pendingDeletedProviderMessageIds: pendingDeletedMsgIdHint } : {}),
        deletedProviderUids: delUidChunk,
        ...(pendingDeletedHint ? { pendingDeletedProviderUids: pendingDeletedHint } : {}),
        flagUpdates: flagChunk,
        ...(expectedSyncCursor !== undefined ? { expectedSyncCursor } : {}),
        ...(expectedLastSyncedAt !== undefined ? { expectedLastSyncedAt } : {}),
        ...(isLast && clearedDeltaFolderIds && clearedDeltaFolderIds.length > 0
          ? { clearedDeltaFolderIds: clearedDeltaFolderIds.slice(0, 500) }
          : {}),
        ...(isLast && pruneMissingCustomFolders === true && presentProviderFolderIds && presentProviderFolderIds.length > 0
          ? { pruneMissingCustomFolders: true, presentProviderFolderIds: presentProviderFolderIds.slice(0, 500) }
          : {}),
        ...(isLast && nextCursor !== undefined ? { nextCursor } : {}),
        ...(isFirstFlush && refreshedCredential ? { refreshedCredential } : {}),
      },
      { actor: SYSTEM_SYNC_ACTOR, orgId },
    );
    isFirstFlush = false;
  }
}

async function flushPendingWritebacks(args: {
  deps: MailSyncWorkerDeps;
  orgId: string;
  mailboxId: string;
  ctx: MailMailboxWorkerContextView;
  activeSecret: WebmailSecret;
  imapSessionRef: { current: ImapSyncSession | null };
  refreshedCredential: { keyId: string; envelope: string; tokenExpiresAt: string | null } | undefined;
}): Promise<{
  refreshedCredential: { keyId: string; envelope: string; tokenExpiresAt: string | null } | undefined;
  authFailed: boolean;
}> {
  const { deps, orgId, mailboxId, ctx, activeSecret, imapSessionRef } = args;
  let refreshedCredential = args.refreshedCredential;
  if (ctx.provider === 'hosted_jmap') {
    return { refreshedCredential, authFailed: false };
  }

  const executeWithCredential = async <T>(command: string, input: Record<string, unknown>): Promise<T> => {
    const cred = refreshedCredential;
    const result = await deps.runtime.execute<T>(
      command,
      { ...input, ...(cred ? { refreshedCredential: cred } : {}) },
      { actor: SYSTEM_SYNC_ACTOR, orgId },
    );
    if (cred) {
      refreshedCredential = undefined;
    }
    return result;
  };

  // Claim one thread at a time so each thread gets a fresh 300 s lease right before its provider calls
  // and large threads advance cleanly across 500-message cursor pages (#13642).
  // Track pendingMoveGen per thread across pagination pages when an earlier page had unlocated moved
  // messages so a clean later page cannot falsely ack appliedMoveGen before folder sync reconciles (#14447).
  const unlocatedMoveGenByThread = new Map<string, number>();
  const MAX_WRITEBACK_CLAIMS_PER_PASS = 50;
  for (let claimIter = 0; claimIter < MAX_WRITEBACK_CLAIMS_PER_PASS; claimIter += 1) {
    let pending: MailSyncWritebackPendingView;
    try {
      pending = await deps.runtime.execute<MailSyncWritebackPendingView>(
        'mail.sync.writeback_claim',
        { mailboxId, limit: 1 },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
    } catch (error) {
      console.warn(
        `[mail-writeback] failed to claim pending writebacks for mailbox ${mailboxId.slice(0, 8)}:`,
        error instanceof Error ? error.message : String(error),
      );
      return { refreshedCredential, authFailed: false };
    }

    const item = pending.items[0];
    if (!item) break;
    {
      const moveTo =
        item.pendingMoveFolderId &&
        !item.targetFolderMissing &&
        item.targetFolderKind &&
        item.targetProviderFolderId
          ? {
              folderKind: item.targetFolderKind,
              providerFolderId: item.targetProviderFolderId,
              ...(item.removeProviderFolderIds.length > 0
                ? { removeProviderFolderIds: item.removeProviderFolderIds }
                : {}),
            }
          : null;

      const hasAction =
        moveTo !== null || item.pendingRead !== null || item.pendingFlag !== null;

      const claimedLeaseField =
        item.claimedLeaseUntil !== undefined ? { claimedLeaseUntil: item.claimedLeaseUntil } : {};
      const incompleteMove = item.hasMoreMessages === true && item.nextMessageCursor !== null;
      const recordedUnlocatedMoveGen = unlocatedMoveGenByThread.get(item.threadId);
      const priorUnlocatedMoved =
        moveTo !== null &&
        item.pendingMoveGen !== null &&
        (item.hasPriorUnlocatedMove === true || recordedUnlocatedMoveGen === item.pendingMoveGen);
      if (
        recordedUnlocatedMoveGen !== undefined &&
        (moveTo === null || item.pendingMoveGen === null || recordedUnlocatedMoveGen !== item.pendingMoveGen)
      ) {
        unlocatedMoveGenByThread.delete(item.threadId);
      }
      if (!hasAction || (item.messages.length === 0 && !incompleteMove)) {
        const failForPriorUnlocated = hasAction && priorUnlocatedMoved;
        await executeWithCredential('mail.sync.writeback_ack', {
          mailboxId,
          threadId: item.threadId,
          expectedWritebackGen: item.writebackGen,
          ...claimedLeaseField,
          appliedMoveGen: failForPriorUnlocated ? null : item.pendingMoveGen,
          appliedReadGen: item.pendingReadGen,
          appliedFlagGen: item.pendingFlagGen,
          nextMessageCursor: null,
        });
        if (failForPriorUnlocated) {
          unlocatedMoveGenByThread.delete(item.threadId);
          await executeWithCredential('mail.sync.writeback_fail', {
            mailboxId,
            threadId: item.threadId,
            ...claimedLeaseField,
            errorCode: 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
            permanent: false,
            appliedMoveGen: item.pendingMoveGen,
            appliedReadGen: null,
            appliedFlagGen: null,
          }).catch(() => undefined);
        }
        continue;
      }
      if (item.messages.length === 0 && incompleteMove) {
        await executeWithCredential('mail.sync.writeback_ack', {
          mailboxId,
          threadId: item.threadId,
          expectedWritebackGen: item.writebackGen,
          ...claimedLeaseField,
          appliedMoveGen: null,
          appliedReadGen: null,
          appliedFlagGen: null,
          nextMessageCursor: item.nextMessageCursor,
          ...(priorUnlocatedMoved && item.pendingMoveGen !== null
            ? { unlocatedMoveGen: item.pendingMoveGen }
            : {}),
        });
        continue;
      }

      const request: WebmailWritebackRequest = {
        providerThreadId: item.providerThreadId,
        messages: item.messages.map((m) => ({
          messageId: m.messageId,
          providerFolderId: m.providerFolderId,
          folderKind: m.folderKind,
          providerMessageId: m.providerMessageId,
          providerUid: m.providerUid,
          expectedUidvalidity: m.expectedUidvalidity ?? null,
          rfcMessageId: m.rfcMessageId ?? null,
          eligibleForMove: m.eligibleForMove,
          eligibleForRead: m.eligibleForRead,
          duplicateUids: m.duplicateUids,
        })),
        moveTo,
        isRead: item.pendingRead,
        isFlagged: item.pendingFlag,
      };

      const mapMoved = (
        rawMoved: WebmailWritebackResult['movedMessages'],
      ): MailSyncWritebackMovedMessage[] =>
        rawMoved.map((m) => {
          if (
            ctx.provider === 'imap_smtp' &&
            moveTo !== null &&
            m.providerUid != null &&
            m.destinationUidvalidity
          ) {
            return {
              messageId: m.messageId,
              providerUid: m.providerUid,
              providerMessageId: normalizeImapProviderMessageId(
                moveTo.providerFolderId,
                m.destinationUidvalidity,
                String(m.providerUid),
              ),
            };
          }
          return {
            messageId: m.messageId,
            ...(m.providerMessageId !== undefined ? { providerMessageId: m.providerMessageId } : {}),
            ...(m.providerUid !== undefined ? { providerUid: m.providerUid } : {}),
          };
        });

      const releaseClaimedLease = async () => {
        await executeWithCredential('mail.sync.writeback_fail', {
          mailboxId,
          threadId: item.threadId,
          ...claimedLeaseField,
          errorCode: 'MAILBOX_WRITEBACK_PROVIDER_UNAVAILABLE',
          permanent: false,
          appliedMoveGen: null,
          appliedReadGen: null,
          appliedFlagGen: null,
        }).catch(() => undefined);
      };

      try {
        let result: WebmailWritebackResult;
        if (ctx.provider === 'gmail') {
          if (!deps.mailProviders.gmail || activeSecret.kind !== 'oauth' || typeof deps.mailProviders.gmail.applyThreadChanges !== 'function') {
            await releaseClaimedLease();
            return { refreshedCredential, authFailed: false };
          }
          result = await deps.mailProviders.gmail.applyThreadChanges(activeSecret.accessToken, request);
        } else if (ctx.provider === 'outlook') {
          if (!deps.mailProviders.outlook || activeSecret.kind !== 'oauth' || typeof deps.mailProviders.outlook.applyThreadChanges !== 'function') {
            await releaseClaimedLease();
            return { refreshedCredential, authFailed: false };
          }
          result = await deps.mailProviders.outlook.applyThreadChanges(activeSecret.accessToken, request);
        } else if (ctx.provider === 'imap_smtp') {
          if (activeSecret.kind !== 'imap_smtp') {
            await releaseClaimedLease();
            return { refreshedCredential, authFailed: false };
          }
          const imapConfig = imapConfigFromContext(ctx);
          const imapSecret: WebmailImapSmtpSecret = activeSecret;
          if (!imapSessionRef.current && typeof deps.mailProviders.imapSmtp.openSyncSession === 'function') {
            imapSessionRef.current = deps.mailProviders.imapSmtp.openSyncSession(imapConfig, imapSecret);
          }
          if (imapSessionRef.current && typeof imapSessionRef.current.applyThreadChanges === 'function') {
            result = await imapSessionRef.current.applyThreadChanges(request);
          } else if (typeof deps.mailProviders.imapSmtp.applyThreadChanges === 'function') {
            result = await deps.mailProviders.imapSmtp.applyThreadChanges(imapConfig, imapSecret, request);
          } else {
            await releaseClaimedLease();
            return { refreshedCredential, authFailed: false };
          }
        } else if (ctx.provider === 'sandbox') {
          if (typeof deps.mailProviders.sandbox.applyThreadChanges !== 'function') {
            await releaseClaimedLease();
            return { refreshedCredential, authFailed: false };
          }
          result = await deps.mailProviders.sandbox.applyThreadChanges(mailboxId, request);
        } else {
          await releaseClaimedLease();
          return { refreshedCredential, authFailed: false };
        }

        const movedMessages = mapMoved(result.movedMessages);
        const deferred = result.hasDeferredMessages === true;
        const pageUnlocatedMoved = result.hasUnlocatedMovedMessages === true;
        const unlocatedMoved = pageUnlocatedMoved || priorUnlocatedMoved;
        const shouldFailForUnlocated = unlocatedMoved && !incompleteMove;
        const deferMoveAck = incompleteMove || deferred || unlocatedMoved;
        const deferFlagAck = incompleteMove || deferred;
        const shouldRecordFail = deferred || shouldFailForUnlocated;
        // When an earlier page had unlocated moved messages and this page ends the pass (final page or deferred
        // backoff), rewind nextMessageCursor to null so the next retry re-verifies earlier pages instead of
        // resuming on a clean trailing page and falsely acking appliedMoveGen (#14447).
        const nextMessageCursorField =
          priorUnlocatedMoved && (deferred || !incompleteMove)
            ? { nextMessageCursor: null }
            : deferred || shouldFailForUnlocated
              ? {}
              : { nextMessageCursor: incompleteMove ? item.nextMessageCursor : null };
        if (pageUnlocatedMoved && incompleteMove && !deferred) {
          console.warn(
            `[mail-writeback] advancing past unlocated moved UID(s) for thread ${item.threadId.slice(0, 8)}; next folder sync will reconcile`,
          );
        }
        const persistedUnlocatedMoveGen =
          unlocatedMoved && incompleteMove && !deferred && moveTo !== null && item.pendingMoveGen !== null
            ? item.pendingMoveGen
            : null;
        await executeWithCredential('mail.sync.writeback_ack', {
          mailboxId,
          threadId: item.threadId,
          expectedWritebackGen: item.writebackGen,
          ...claimedLeaseField,
          appliedMoveGen: deferMoveAck ? null : item.pendingMoveGen,
          movedFolderId: moveTo !== null ? item.pendingMoveFolderId : null,
          movedMessages,
          appliedReadGen: deferFlagAck ? null : item.pendingReadGen,
          appliedFlagGen: deferFlagAck ? null : item.pendingFlagGen,
          ...nextMessageCursorField,
          ...(persistedUnlocatedMoveGen !== null ? { unlocatedMoveGen: persistedUnlocatedMoveGen } : {}),
        });
        if (persistedUnlocatedMoveGen !== null) {
          unlocatedMoveGenByThread.set(item.threadId, persistedUnlocatedMoveGen);
        } else {
          unlocatedMoveGenByThread.delete(item.threadId);
        }
        if (shouldRecordFail) {
          await executeWithCredential('mail.sync.writeback_fail', {
            mailboxId,
            threadId: item.threadId,
            ...claimedLeaseField,
            errorCode: deferred ? 'MAILBOX_WRITEBACK_DEFERRED_ID' : 'MAILBOX_WRITEBACK_UNLOCATED_MOVE',
            permanent: false,
            appliedMoveGen: item.pendingMoveGen,
            appliedReadGen: deferred ? item.pendingReadGen : null,
            appliedFlagGen: deferred ? item.pendingFlagGen : null,
          }).catch(() => undefined);
        }
      } catch (error) {
        const failedMoveOnly = error instanceof DomainError && error.details?.failedMoveOnly === true;
        const flagsApplied = error instanceof DomainError && error.details?.flagsApplied === true;
        // Persist any partial message moves (and applied flags on final-page move-only failures) confirmed before the error.
        const partialMoved =
          error instanceof DomainError && Array.isArray(error.details?.movedMessages)
            ? (error.details.movedMessages as WebmailWritebackResult['movedMessages'])
            : [];
        if (partialMoved.length > 0 || (failedMoveOnly && flagsApplied && !incompleteMove) || priorUnlocatedMoved) {
          await executeWithCredential('mail.sync.writeback_ack', {
            mailboxId,
            threadId: item.threadId,
            expectedWritebackGen: item.writebackGen,
            ...claimedLeaseField,
            appliedMoveGen: null,
            movedFolderId: partialMoved.length > 0 && moveTo !== null ? item.pendingMoveFolderId : null,
            movedMessages: partialMoved.length > 0 ? mapMoved(partialMoved) : [],
            appliedReadGen: failedMoveOnly && flagsApplied && !incompleteMove ? item.pendingReadGen : null,
            appliedFlagGen: failedMoveOnly && flagsApplied && !incompleteMove ? item.pendingFlagGen : null,
            ...(priorUnlocatedMoved ? { nextMessageCursor: null } : {}),
          }).catch(() => undefined);
        }
        if (priorUnlocatedMoved) {
          unlocatedMoveGenByThread.delete(item.threadId);
        }

        if (isPermanentAuthError(error)) {
          // mail.sync.apply atomically clears held writeback_lease_until leases when setting needs_reauth.
          await executeWithCredential('mail.sync.apply', {
            mailboxId,
            mailboxStatus: 'needs_reauth',
          });
          return { refreshedCredential, authFailed: true };
        }
        const permanent = error instanceof DomainError && error.details?.permanent === true;
        const errorCode =
          error instanceof DomainError
            ? error.code
            : error instanceof EgressError
              ? `EGRESS_${error.code.toUpperCase()}`
              : 'MAILBOX_WRITEBACK_FAILED';
        await executeWithCredential('mail.sync.writeback_fail', {
          mailboxId,
          threadId: item.threadId,
          ...claimedLeaseField,
          errorCode,
          permanent,
          appliedMoveGen: item.pendingMoveGen,
          appliedReadGen: failedMoveOnly ? null : item.pendingReadGen,
          appliedFlagGen: failedMoveOnly ? null : item.pendingFlagGen,
        }).catch((failErr) => {
          console.warn(
            `[mail-writeback] failed to record writeback failure for thread ${item.threadId.slice(0, 8)}:`,
            failErr instanceof Error ? failErr.message : String(failErr),
          );
        });
      }
    }
  }

  return { refreshedCredential, authFailed: false };
}

async function syncSingleMailbox(
  deps: MailSyncWorkerDeps,
  orgId: string,
  mailboxId: string,
  opts?: { writebackOnly?: boolean },
): Promise<void> {
  const imapSessionRef: { current: ImapSyncSession | null } = { current: null };
  try {
    await syncSingleMailboxInner(deps, orgId, mailboxId, imapSessionRef, opts?.writebackOnly === true);
  } finally {
    if (imapSessionRef.current) {
      await imapSessionRef.current.close();
    }
  }
}

async function syncSingleMailboxInner(
  deps: MailSyncWorkerDeps,
  orgId: string,
  mailboxId: string,
  imapSessionRef: { current: ImapSyncSession | null },
  writebackOnly: boolean,
): Promise<void> {
  const maxRawBufferBytes =
    deps.maxRawBufferBytes !== undefined && Number.isFinite(deps.maxRawBufferBytes) && deps.maxRawBufferBytes > 0
      ? Math.floor(deps.maxRawBufferBytes)
      : MAIL_SYNC_MAX_RAW_BUFFER_BYTES;

  const ctx = await deps.runtime.query<MailMailboxWorkerContextView | null>(
    'mail.mailbox.worker_context',
    { mailboxId, purpose: 'sync' },
    { actor: SYSTEM_SYNC_ACTOR, orgId },
  );
  if (!ctx) return;

  if (ctx.status === 'disconnecting') {
    await handleDisconnectingMailbox(deps, orgId, mailboxId);
    return;
  }
  if (ctx.status !== 'active') return;

  const appOn = await deps.runtime.appOn(orgId, 'mail').catch(() => false);
  if (!appOn) return;

  const secret = unsealMailboxSecret(deps.broker, orgId, ctx);
  if (!secret) {
    // Hosted JMAP mailboxes provisioned via Stalwart/external_imap may not yet carry a per-mailbox Ludy JMAP token
    // (transport token binding lands in Phase 2 Slice 5c); keep their provisioned status intact instead of marking needs_reauth.
    if (ctx.provider !== 'sandbox' && ctx.provider !== 'hosted_jmap') {
      await deps.runtime.execute(
        'mail.sync.apply',
        { mailboxId, mailboxStatus: 'needs_reauth' },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
    }
    return;
  }

  let refreshedCredential: { keyId: string; envelope: string; tokenExpiresAt: string | null } | undefined;
  let activeSecret: WebmailSecret = secret;
  if (secret.kind === 'oauth') {
    try {
      const fresh = await ensureFreshOAuthSecret(deps, orgId, ctx, secret);
      activeSecret = fresh.secret;
      refreshedCredential = fresh.refreshedCredential;
    } catch (error) {
      if (isPermanentAuthError(error)) {
        await deps.runtime.execute(
          'mail.sync.apply',
          { mailboxId, mailboxStatus: 'needs_reauth' },
          { actor: SYSTEM_SYNC_ACTOR, orgId },
        );
        return;
      }
      throw error;
    }
  }

  const writebackOutcome = await flushPendingWritebacks({
    deps,
    orgId,
    mailboxId,
    ctx,
    activeSecret,
    imapSessionRef,
    refreshedCredential,
  });
  refreshedCredential = writebackOutcome.refreshedCredential;
  if (writebackOutcome.authFailed) return;

  if (writebackOnly) {
    if (refreshedCredential) {
      await deps.runtime.execute(
        'mail.sync.apply',
        { mailboxId, refreshedCredential },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
    }
    return;
  }

  if (ctx.provider === 'imap_smtp') {
    if (activeSecret.kind !== 'imap_smtp') return;
    const imapConfig = imapConfigFromContext(ctx);
    const imapSecret: WebmailImapSmtpSecret = activeSecret;
    const stateView = await deps.runtime.query<MailSyncImapStateView>(
      'mail.sync.imap_state',
      { mailboxId },
      { actor: SYSTEM_SYNC_ACTOR, orgId },
    );

    const imapSession =
      imapSessionRef.current ??
      (typeof deps.mailProviders.imapSmtp.openSyncSession === 'function'
        ? deps.mailProviders.imapSmtp.openSyncSession(imapConfig, imapSecret)
        : null);
    imapSessionRef.current = imapSession;

    let discovered: Awaited<ReturnType<LudyMailImapSmtpConnector['verifyAndListFolders']>>;
    let foldersComplete = false;
    try {
      if (imapSession) {
        const listed = await imapSession.listFoldersDetailed();
        discovered = listed.folders;
        foldersComplete = listed.foldersComplete;
      } else if (typeof deps.mailProviders.imapSmtp.verifyAndListFoldersDetailed === 'function') {
        const listed = await deps.mailProviders.imapSmtp.verifyAndListFoldersDetailed(imapConfig, imapSecret);
        discovered = listed.folders;
        foldersComplete = listed.foldersComplete;
      } else {
        discovered = await deps.mailProviders.imapSmtp.verifyAndListFolders(imapConfig, imapSecret);
      }
    } catch (error) {
      if (isPermanentAuthError(error)) {
        await deps.runtime.execute(
          'mail.sync.apply',
          { mailboxId, mailboxStatus: 'needs_reauth' },
          { actor: SYSTEM_SYNC_ACTOR, orgId },
        );
        return;
      }
      throw error;
    }

    const discoveredById = new Map(discovered.map((f) => [f.providerFolderId, f]));
    const stateByProviderId = new Map(stateView.folders.map((f) => [f.providerFolderId, f]));

    // Prune deleted or renamed IMAP custom folders BEFORE syncing the remaining folders so a renamed folder B
    // does not alias its messages onto stale rows from dead folder A (#13850).
    let prunedCustomFolders = false;
    if (
      foldersComplete &&
      discovered.length > 0 &&
      discovered.length <= 500 &&
      stateView.folders.some((f) => f.kind === 'custom' && !discoveredById.has(f.providerFolderId))
    ) {
      await deps.runtime.execute(
        'mail.sync.apply',
        {
          mailboxId,
          folders: [],
          messages: [],
          deletedProviderMessageIds: [],
          deletedProviderUids: [],
          flagUpdates: [],
          pruneMissingCustomFolders: true,
          presentProviderFolderIds: discovered.map((f) => f.providerFolderId),
        },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      prunedCustomFolders = true;
    }
    // Always sync discovered IMAP system folders first (merging any saved UID/MODSEQ state), ignoring
    // synthetic local-only folders that do not exist on the IMAP server. User folders (kind: 'custom')
    // are synced in bounded rotating batches after system folders so the Inbox stays on time (#13850).
    const toFolderEntry = (f: (typeof discovered)[number]) => {
      const prev = stateByProviderId.get(f.providerFolderId);
      return {
        folderId: prev?.folderId ?? '',
        providerFolderId: f.providerFolderId,
        kind: f.kind,
        imapUidvalidity: prev?.imapUidvalidity ?? null,
        imapUidnext: prev?.imapUidnext ?? null,
        imapHighestmodseq: prev?.imapHighestmodseq ?? null,
        knownUids: prev?.knownUids ?? [],
      };
    };
    const systemFoldersToSync = discovered
      .filter((f) => ['inbox', 'sent', 'archive', 'trash', 'spam'].includes(f.kind))
      .slice(0, 6)
      .map(toFolderEntry);
    const customFoldersToSync = discovered
      .filter((f) => f.kind === 'custom')
      .map(toFolderEntry);

    const priorFlagOffsets: Record<string, number> = {};
    const priorCondstoreAfterUids: Record<string, number> = {};
    const priorCondstoreTargets: Record<string, string> = {};
    const priorCondstoreSynced = new Set<string>();
    const priorCondstoreFullSweeps = new Set<string>();
    let priorNextFolderIndex = 0;
    let priorCustomFolderOffset = 0;
    let priorCustomTurnDue = false;
    if (ctx.syncCursor) {
      try {
        const parsed = JSON.parse(ctx.syncCursor) as {
          v?: unknown;
          flagOffsets?: Record<string, unknown>;
          condstoreAfterUids?: Record<string, unknown>;
          condstoreTargets?: Record<string, unknown>;
          condstoreSynced?: unknown;
          condstoreFullSweeps?: unknown;
          nextFolderIndex?: unknown;
          customFolderOffset?: unknown;
          customTurnDue?: unknown;
        };
        if (parsed && parsed.v === 1) {
          if (parsed.flagOffsets && typeof parsed.flagOffsets === 'object') {
            for (const [k, v] of Object.entries(parsed.flagOffsets)) {
              if (discoveredById.has(k) && typeof v === 'number' && Number.isInteger(v) && v >= 0) {
                priorFlagOffsets[k] = v;
              }
            }
          }
          if (parsed.condstoreAfterUids && typeof parsed.condstoreAfterUids === 'object') {
            for (const [k, v] of Object.entries(parsed.condstoreAfterUids)) {
              if (discoveredById.has(k) && typeof v === 'number' && Number.isInteger(v) && v > 0) {
                priorCondstoreAfterUids[k] = v;
              }
            }
          }
          if (parsed.condstoreTargets && typeof parsed.condstoreTargets === 'object') {
            for (const [k, v] of Object.entries(parsed.condstoreTargets)) {
              if (discoveredById.has(k) && typeof v === 'string' && /^[1-9]\d*$/.test(v)) {
                priorCondstoreTargets[k] = v;
              }
            }
          }
          if (Array.isArray(parsed.condstoreSynced)) {
            for (const k of parsed.condstoreSynced) {
              if (typeof k === 'string' && discoveredById.has(k)) {
                priorCondstoreSynced.add(k);
              }
            }
          }
          if (Array.isArray(parsed.condstoreFullSweeps)) {
            for (const k of parsed.condstoreFullSweeps) {
              if (typeof k === 'string' && discoveredById.has(k)) {
                priorCondstoreFullSweeps.add(k);
              }
            }
          }
          if (typeof parsed.nextFolderIndex === 'number' && Number.isInteger(parsed.nextFolderIndex) && parsed.nextFolderIndex >= 0) {
            priorNextFolderIndex = parsed.nextFolderIndex;
          }
          if (
            typeof parsed.customFolderOffset === 'number' &&
            Number.isInteger(parsed.customFolderOffset) &&
            parsed.customFolderOffset >= 0
          ) {
            priorCustomFolderOffset = parsed.customFolderOffset;
          }
          if (typeof parsed.customTurnDue === 'boolean') {
            priorCustomTurnDue = parsed.customTurnDue;
          }
        }
      } catch {
        // Ignore legacy or non-JSON sync_cursor values.
      }
    }
    const nextFlagOffsets: Record<string, number> = { ...priorFlagOffsets };
    const nextCondstoreAfterUids: Record<string, number> = { ...priorCondstoreAfterUids };
    const nextCondstoreTargets: Record<string, string> = { ...priorCondstoreTargets };
    const nextCondstoreSynced = new Set<string>(priorCondstoreSynced);
    const nextCondstoreFullSweeps = new Set<string>(priorCondstoreFullSweeps);
    let nextFolderIndex = 0;
    let nextCustomFolderOffset =
      customFoldersToSync.length > 0 ? priorCustomFolderOffset % customFoldersToSync.length : 0;
    let nextCustomTurnDue = false;
    const initialCustomFolderOffset = nextCustomFolderOffset;
    const serializeImapCursor = (
      folderIndexValue = nextFolderIndex,
      customFolderOffsetValue = nextCustomFolderOffset,
      customTurnDueValue = nextCustomTurnDue,
    ) => {
      const sortedCondstoreSynced = [...nextCondstoreSynced].sort();
      const sortedCondstoreFullSweeps = [...nextCondstoreFullSweeps].sort();
      const build = (
        flagOffsets: Record<string, number>,
        condstoreSynced: string[],
        condstoreFullSweeps: string[],
      ) =>
        JSON.stringify({
          v: 1,
          flagOffsets,
          ...(Object.keys(nextCondstoreAfterUids).length > 0 ? { condstoreAfterUids: nextCondstoreAfterUids } : {}),
          ...(Object.keys(nextCondstoreTargets).length > 0 ? { condstoreTargets: nextCondstoreTargets } : {}),
          ...(condstoreSynced.length > 0 ? { condstoreSynced } : {}),
          ...(condstoreFullSweeps.length > 0 ? { condstoreFullSweeps } : {}),
          ...(folderIndexValue > 0 ? { nextFolderIndex: folderIndexValue } : {}),
          ...(customFolderOffsetValue > 0 ? { customFolderOffset: customFolderOffsetValue } : {}),
          ...(customTurnDueValue ? { customTurnDue: true } : {}),
        });
      const full = build(nextFlagOffsets, sortedCondstoreSynced, sortedCondstoreFullSweeps);
      if (full.length <= MAIL_MAX_CURSOR_CHARS) return full;
      const trimmedOffsets: Record<string, number> = { ...nextFlagOffsets };
      for (const key of Object.keys(trimmedOffsets)) {
        delete trimmedOffsets[key];
        const candidate = build(trimmedOffsets, sortedCondstoreSynced, sortedCondstoreFullSweeps);
        if (candidate.length <= MAIL_MAX_CURSOR_CHARS) return candidate;
      }
      const trimmedCondstore = [...sortedCondstoreSynced];
      while (trimmedCondstore.length > 0) {
        trimmedCondstore.pop();
        const candidate = build({}, trimmedCondstore, sortedCondstoreFullSweeps);
        if (candidate.length <= MAIL_MAX_CURSOR_CHARS) return candidate;
      }
      const trimmedFullSweeps = [...sortedCondstoreFullSweeps];
      while (trimmedFullSweeps.length > 0) {
        trimmedFullSweeps.pop();
        const candidate = build({}, [], trimmedFullSweeps);
        if (candidate.length <= MAIL_MAX_CURSOR_CHARS) return candidate;
      }
      return build({}, [], []);
    };

    if (systemFoldersToSync.length === 0 && customFoldersToSync.length === 0) {
      await deps.runtime.execute(
        'mail.sync.apply',
        {
          mailboxId,
          folders: [],
          messages: [],
          deletedProviderMessageIds: [],
          deletedProviderUids: [],
          flagUpdates: [],
          nextCursor: serializeImapCursor(),
        },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      return;
    }

    // Share one bounded per-mailbox wall-clock budget across all IMAP folders so a single slow host
    // cannot starve up to 50 other mailboxes in a sequential mail-sync sweep. Rotate starting system folder
    // via `nextFolderIndex` so Sent/Archive/Spam/Trash are never starved by a busy Inbox, and rotate user
    // folders separately via `customFolderOffset` (bounded per pass) after system folders finish (#13850).
    const mailboxBudgetMs =
      deps.imapMailboxSyncBudgetMs !== undefined &&
      Number.isFinite(deps.imapMailboxSyncBudgetMs) &&
      deps.imapMailboxSyncBudgetMs > 0
        ? Math.floor(deps.imapMailboxSyncBudgetMs)
        : MAIL_IMAP_MAILBOX_SYNC_BUDGET_MS;
    const minFolderSliceMs =
      deps.imapMinFolderSliceMs !== undefined &&
      Number.isFinite(deps.imapMinFolderSliceMs) &&
      deps.imapMinFolderSliceMs >= 0
        ? Math.floor(deps.imapMinFolderSliceMs)
        : MAIL_IMAP_MIN_FOLDER_SLICE_MS;
    const mailboxSyncDeadline = Date.now() + mailboxBudgetMs;
    const startFolderIdx =
      systemFoldersToSync.length > 0 && priorNextFolderIndex < systemFoldersToSync.length
        ? priorNextFolderIndex
        : 0;
    const orderedSystemFolders = [
      ...systemFoldersToSync.slice(startFolderIdx),
      ...systemFoldersToSync.slice(0, startFolderIdx),
    ];

    let processedAnyFolder = false;
    let flushedAnyChange = prunedCustomFolders;
    let lastFlushedCursor: string | null = ctx.syncCursor ?? null;
    let systemFoldersCompleted = systemFoldersToSync.length === 0;
    const syncAndApplyOneImapFolder = async (
      f: (typeof systemFoldersToSync)[number],
      remainingMailboxMs: number,
      allowSkipOnExamineFailure: boolean,
      treatAuthAsThrottle = false,
    ): Promise<'ok' | 'skipped' | 'timeout_stop' | 'throttle_stop' | 'auth_failed'> => {
      let res: Awaited<ReturnType<LudyMailImapSmtpConnector['syncFolder']>>;
      try {
        const priorState = {
          uidvalidity: f.imapUidvalidity,
          uidnext: f.imapUidnext,
          highestmodseq: f.imapHighestmodseq,
          knownUids: f.knownUids,
          flagSweepOffset: priorFlagOffsets[f.providerFolderId] ?? 0,
          condstoreAfterUid: priorCondstoreAfterUids[f.providerFolderId] ?? 0,
          condstoreTargetModseq: priorCondstoreTargets[f.providerFolderId] ?? null,
          condstoreSynced: priorCondstoreSynced.has(f.providerFolderId),
          condstoreFullSweep: priorCondstoreFullSweeps.has(f.providerFolderId),
        };
        const syncOpts = {
          maxMessages: 50,
          maxRawBytes: maxRawBufferBytes,
          isSentFolder: f.kind === 'sent',
          isCustomFolder: f.kind === 'custom',
          syncCeilingMs: Math.max(1, remainingMailboxMs),
        };
        res = imapSession
          ? await imapSession.syncFolder(f.providerFolderId, priorState, syncOpts)
          : await deps.mailProviders.imapSmtp.syncFolder(
              imapConfig,
              imapSecret,
              f.providerFolderId,
              priorState,
              syncOpts,
            );
      } catch (error) {
        if (
          allowSkipOnExamineFailure &&
          (processedAnyFolder || treatAuthAsThrottle) &&
          error instanceof DomainError &&
          error.code === 'MAILBOX_AUTH_FAILED'
        ) {
          // A login NO (e.g. NO [LIMIT] throttle) or 503 greeting on a custom folder after verifyAndListFolders
          // (or system folders) just authenticated cleanly must stop the custom loop without marking the whole
          // mailbox needs_reauth (#13850, #14304).
          console.warn(
            `[mail-sync] stopping IMAP custom folders on auth/throttle error for ${cutSafe(f.providerFolderId, 64)}: ${error.message}`,
          );
          return 'throttle_stop';
        }
        if (isPermanentAuthError(error)) {
          await deps.runtime.execute(
            'mail.sync.apply',
            { mailboxId, mailboxStatus: 'needs_reauth' },
            { actor: SYSTEM_SYNC_ACTOR, orgId },
          );
          return 'auth_failed';
        }
        // If at least one earlier folder already committed and the shared mailbox deadline expired on a later folder,
        // stop cleanly (the cursor from the previous flush already points to this folder for the next pass).
        if (processedAnyFolder && error instanceof EgressError && error.code === 'timeout' && Date.now() >= mailboxSyncDeadline) {
          return 'timeout_stop';
        }
        const errnoCode =
          error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : '';
        const isSkippableSocketError =
          errnoCode === 'ECONNRESET' ||
          errnoCode === 'EPIPE' ||
          errnoCode === 'ETIMEDOUT' ||
          errnoCode === 'ECONNABORTED' ||
          errnoCode === 'ENETRESET' ||
          errnoCode === 'ECONNREFUSED' ||
          errnoCode === 'EHOSTUNREACH';
        if (
          allowSkipOnExamineFailure &&
          (error instanceof EgressError ||
            isSkippableSocketError ||
            (error instanceof DomainError &&
              (error.code === 'MAILBOX_SYNC_FAILED' ||
                error.code === 'MAILBOX_PROTOCOL_OVERFLOW' ||
                error.code === 'MAILBOX_PROTOCOL_INVALID' ||
                error.code === 'MAILBOX_CONNECTION_CLOSED')))
        ) {
          console.warn(
            `[mail-sync] skipping IMAP custom folder ${cutSafe(f.providerFolderId, 64)}: ${error instanceof Error ? error.message : String(error)}`,
          );
          return 'skipped';
        }
        throw error;
      }

      nextFlagOffsets[f.providerFolderId] = res.nextFlagSweepOffset;
      if (res.nextCondstoreAfterUid > 0) {
        nextCondstoreAfterUids[f.providerFolderId] = res.nextCondstoreAfterUid;
      } else {
        delete nextCondstoreAfterUids[f.providerFolderId];
      }
      if (res.nextCondstoreTargetModseq) {
        nextCondstoreTargets[f.providerFolderId] = res.nextCondstoreTargetModseq;
      } else {
        delete nextCondstoreTargets[f.providerFolderId];
      }
      if (res.condstoreSynced === true) {
        nextCondstoreSynced.add(f.providerFolderId);
      } else if (res.condstoreSynced === false) {
        nextCondstoreSynced.delete(f.providerFolderId);
      }
      if (res.nextCondstoreFullSweep === true) {
        nextCondstoreFullSweeps.add(f.providerFolderId);
      } else if (res.nextCondstoreFullSweep === false) {
        nextCondstoreFullSweeps.delete(f.providerFolderId);
      }
      const meta = discoveredById.get(f.providerFolderId);
      const baseFolderMeta = {
        providerFolderId: f.providerFolderId,
        name: meta?.name ?? f.providerFolderId,
        kind: meta?.kind ?? f.kind,
        sortOrder: meta?.sortOrder ?? (f.kind === 'custom' ? 100 : 10),
      };
      const initialFolderApply: MailSyncApplyInput['folders'] = [
        {
          ...baseFolderMeta,
          imapUidvalidity: res.state.uidvalidity,
          // When UIDVALIDITY resets across multiple flushes, clear stale old-epoch watermarks on the first flush
          // so an interrupted multi-flush sync never sends CHANGEDSINCE with a stale MODSEQ on retry.
          ...(res.state.uidvalidityReset ? { imapUidnext: null, imapHighestmodseq: null } : {}),
          uidvalidityReset: res.state.uidvalidityReset ?? false,
        },
      ];
      const singleFlushFolderApply: MailSyncApplyInput['folders'] = [
        {
          ...baseFolderMeta,
          imapUidvalidity: res.state.uidvalidity,
          imapUidnext: res.state.uidnext,
          imapHighestmodseq: res.state.highestmodseq,
          uidvalidityReset: res.state.uidvalidityReset ?? false,
        },
      ];
      // When a folder splits across multiple flushes, run uidvalidityReset only on the first flush
      // and commit imapUidnext / imapHighestmodseq strictly on the final flush.
      const finalMultiFlushFolderApply: MailSyncApplyInput['folders'] = [
        {
          ...baseFolderMeta,
          imapUidvalidity: res.state.uidvalidity,
          imapUidnext: res.state.uidnext,
          imapHighestmodseq: res.state.highestmodseq,
          uidvalidityReset: false,
        },
      ];
      const prevState = stateByProviderId.get(f.providerFolderId);
      const uidvalidityReset = res.state.uidvalidityReset ?? false;
      const normalizedName = baseFolderMeta.name.slice(0, 200);
      const hasFolderChange =
        !prevState ||
        uidvalidityReset ||
        res.upserts.length > 0 ||
        res.deletedUids.length > 0 ||
        res.flagUpdates.length > 0 ||
        prevState.kind !== baseFolderMeta.kind ||
        (prevState.name !== undefined && prevState.name !== normalizedName) ||
        (prevState.sortOrder !== undefined && prevState.sortOrder !== baseFolderMeta.sortOrder) ||
        (prevState.imapUidvalidity ?? null) !== (res.state.uidvalidity ?? null) ||
        (prevState.imapUidnext ?? null) !== (res.state.uidnext ?? null) ||
        (prevState.imapHighestmodseq ?? null) !== (res.state.highestmodseq ?? null);

      if (!hasFolderChange) {
        processedAnyFolder = true;
        return 'ok';
      }

      const deletedProviderUids = res.deletedUids.map((uid) => ({
        providerFolderId: f.providerFolderId,
        uid,
      }));
      // Persist the pass-start rotation offsets on per-folder flushes so a single changed folder does not
      // trigger an extra empty cursor-reset apply at pass end when the remaining folders finish idle (#14295).
      // Mid-pass budget stops and custom-folder batch rotations still commit via the single post-loop flush.
      const cursorToSave = treatAuthAsThrottle
        ? serializeImapCursor(startFolderIdx, nextCustomFolderOffset, false)
        : serializeImapCursor(startFolderIdx, initialCustomFolderOffset, false);

      await applyParsedSyncBatch({
        deps,
        orgId,
        mailboxId,
        mailboxEmail: ctx.emailAddress,
        rawUpserts: res.upserts,
        initialFolders: initialFolderApply,
        finalFolders: finalMultiFlushFolderApply,
        singleFlushFolders: singleFlushFolderApply,
        deletedProviderMessageIds: [],
        deletedProviderUids,
        flagUpdates: res.flagUpdates,
        nextCursor: cursorToSave,
        maxRawBufferBytes,
      });
      processedAnyFolder = true;
      flushedAnyChange = true;
      lastFlushedCursor = cursorToSave;
      return 'ok';
    };

    // Sync, extract, and flush one IMAP folder at a time within maxRawBufferBytes so raw payloads
    // never accumulate across multiple folders in worker RAM. When a previous slow pass could not
    // finish all system folders or ran out of budget before custom folders, give custom folders a
    // bounded first slice so they are never starved (#14304).
    let authFailed = false;
    let stoppedByThrottle = false;
    let ranCustomFolderFirst = false;
    let customFirstError: unknown;
    let needsCustomCursorFlush = false;
    if (priorCustomTurnDue && customFoldersToSync.length > 0) {
      const customStart = nextCustomFolderOffset;
      const customBudgetMs = Math.max(minFolderSliceMs, Math.floor(mailboxBudgetMs / 2));
      const customDeadline = Math.min(mailboxSyncDeadline, Date.now() + customBudgetMs);
      nextFolderIndex = startFolderIdx;
      nextCustomTurnDue = false;
      for (
        let i = 0;
        i < customFoldersToSync.length && i < MAIL_IMAP_MAX_CUSTOM_FOLDERS_PER_PASS;
        i += 1
      ) {
        const remainingCustomMs = customDeadline - Date.now();
        if (i > 0 && remainingCustomMs < minFolderSliceMs) {
          break;
        }
        const idx = (customStart + i) % customFoldersToSync.length;
        const f = customFoldersToSync[idx]!;
        const prevCustomOffset = nextCustomFolderOffset;
        nextCustomFolderOffset = (idx + 1) % customFoldersToSync.length;
        const hadFlagOffset = Object.hasOwn(nextFlagOffsets, f.providerFolderId);
        const prevFlagOffset = nextFlagOffsets[f.providerFolderId];
        const hadCondstoreAfter = Object.hasOwn(nextCondstoreAfterUids, f.providerFolderId);
        const prevCondstoreAfter = nextCondstoreAfterUids[f.providerFolderId];
        const hadCondstoreTarget = Object.hasOwn(nextCondstoreTargets, f.providerFolderId);
        const prevCondstoreTarget = nextCondstoreTargets[f.providerFolderId];
        const hadCondstoreSynced = nextCondstoreSynced.has(f.providerFolderId);
        const hadCondstoreFullSweep = nextCondstoreFullSweeps.has(f.providerFolderId);
        let outcome: Awaited<ReturnType<typeof syncAndApplyOneImapFolder>>;
        try {
          outcome = await syncAndApplyOneImapFolder(f, Math.max(1, remainingCustomMs), true, true);
        } catch (error) {
          // Do not let an extraction/apply error in a custom-first slice trap Inbox/Sent behind
          // customTurnDue=true: restore this folder's watermarks, advance past it, flush the
          // cursor before entering the system loop, sync system folders, and then rethrow.
          if (hadFlagOffset) nextFlagOffsets[f.providerFolderId] = prevFlagOffset!;
          else delete nextFlagOffsets[f.providerFolderId];
          if (hadCondstoreAfter) nextCondstoreAfterUids[f.providerFolderId] = prevCondstoreAfter!;
          else delete nextCondstoreAfterUids[f.providerFolderId];
          if (hadCondstoreTarget) nextCondstoreTargets[f.providerFolderId] = prevCondstoreTarget!;
          else delete nextCondstoreTargets[f.providerFolderId];
          if (hadCondstoreSynced) nextCondstoreSynced.add(f.providerFolderId);
          else nextCondstoreSynced.delete(f.providerFolderId);
          if (hadCondstoreFullSweep) nextCondstoreFullSweeps.add(f.providerFolderId);
          else nextCondstoreFullSweeps.delete(f.providerFolderId);
          customFirstError = error;
          ranCustomFolderFirst = true;
          needsCustomCursorFlush = true;
          break;
        }
        if (outcome === 'ok') {
          ranCustomFolderFirst = true;
          needsCustomCursorFlush = false;
        } else if (outcome === 'skipped') {
          ranCustomFolderFirst = true;
          needsCustomCursorFlush = true;
        } else {
          nextCustomFolderOffset = prevCustomOffset;
          if (outcome === 'auth_failed') {
            authFailed = true;
          } else if (outcome === 'throttle_stop') {
            stoppedByThrottle = true;
            if (!processedAnyFolder) needsCustomCursorFlush = true;
          }
          break;
        }
      }
      // Persist cleared customTurnDue and advanced customFolderOffset BEFORE entering the system loop
      // so a subsequent timeout/throw from INBOX cannot trap the next pass in the custom-first slice.
      const customFirstCursor = serializeImapCursor();
      if (!authFailed && (needsCustomCursorFlush || (ranCustomFolderFirst && customFirstCursor !== lastFlushedCursor))) {
        await deps.runtime.execute(
          'mail.sync.apply',
          {
            mailboxId,
            folders: [],
            messages: [],
            deletedProviderMessageIds: [],
            deletedProviderUids: [],
            flagUpdates: [],
            nextCursor: customFirstCursor,
          },
          { actor: SYSTEM_SYNC_ACTOR, orgId },
        );
        flushedAnyChange = true;
        lastFlushedCursor = customFirstCursor;
        needsCustomCursorFlush = false;
      }
    }

    if (!authFailed && !stoppedByThrottle) {
      for (let pos = 0; pos < orderedSystemFolders.length; pos += 1) {
        const f = orderedSystemFolders[pos]!;
        const remainingMailboxMs = mailboxSyncDeadline - Date.now();
        if ((pos > 0 || processedAnyFolder || ranCustomFolderFirst) && remainingMailboxMs < minFolderSliceMs) {
          systemFoldersCompleted = false;
          break;
        }
        // Record the next folder index (and customTurnDue when system folders remain) so if we stop
        // early after this folder, the post-loop flush grants custom folders a turn before resuming
        // the remaining system folders; once all finish in this pass, reset both.
        const prevNextFolderIndex = nextFolderIndex;
        const prevNextCustomTurnDue = nextCustomTurnDue;
        nextFolderIndex =
          pos + 1 < orderedSystemFolders.length ? (startFolderIdx + pos + 1) % systemFoldersToSync.length : 0;
        nextCustomTurnDue =
          pos + 1 < orderedSystemFolders.length && customFoldersToSync.length > 0;
        const outcome = await syncAndApplyOneImapFolder(f, remainingMailboxMs, false);
        if (outcome === 'auth_failed') {
          authFailed = true;
          systemFoldersCompleted = false;
          break;
        }
        if (outcome === 'timeout_stop' || outcome === 'throttle_stop') {
          nextFolderIndex = prevNextFolderIndex;
          nextCustomTurnDue = prevNextCustomTurnDue;
          systemFoldersCompleted = false;
          if (outcome === 'throttle_stop') stoppedByThrottle = true;
          break;
        }
        if (pos + 1 === orderedSystemFolders.length) {
          systemFoldersCompleted = true;
        }
      }
    }

    let ranCustomFolderAfterSystem = false;
    if (!authFailed && !stoppedByThrottle && systemFoldersCompleted && !ranCustomFolderFirst && customFoldersToSync.length > 0) {
      const customStart = nextCustomFolderOffset;
      for (
        let i = 0;
        i < customFoldersToSync.length && i < MAIL_IMAP_MAX_CUSTOM_FOLDERS_PER_PASS;
        i += 1
      ) {
        const remainingMailboxMs = mailboxSyncDeadline - Date.now();
        if (processedAnyFolder && remainingMailboxMs < minFolderSliceMs) {
          break;
        }
        const idx = (customStart + i) % customFoldersToSync.length;
        const f = customFoldersToSync[idx]!;
        const prevCustomOffset = nextCustomFolderOffset;
        nextCustomFolderOffset = (idx + 1) % customFoldersToSync.length;
        const outcome = await syncAndApplyOneImapFolder(f, remainingMailboxMs, true);
        if (outcome === 'ok' || outcome === 'skipped') {
          ranCustomFolderAfterSystem = true;
          continue;
        } else {
          nextCustomFolderOffset = prevCustomOffset;
          if (outcome === 'auth_failed') authFailed = true;
          else if (outcome === 'throttle_stop') stoppedByThrottle = true;
          break;
        }
      }
    }
    if (
      !authFailed &&
      !stoppedByThrottle &&
      customFoldersToSync.length > 0 &&
      !ranCustomFolderFirst &&
      !ranCustomFolderAfterSystem &&
      !nextCustomTurnDue
    ) {
      nextCustomTurnDue = true;
    }
    if (!authFailed) {
      const finalCursor = serializeImapCursor();
      const cursorChanged = finalCursor !== lastFlushedCursor;
      const shouldAdvanceLastSyncedAt = !flushedAnyChange && (processedAnyFolder || cursorChanged);
      if (cursorChanged || shouldAdvanceLastSyncedAt) {
        await deps.runtime.execute(
          'mail.sync.apply',
          {
            mailboxId,
            folders: [],
            messages: [],
            deletedProviderMessageIds: [],
            deletedProviderUids: [],
            flagUpdates: [],
            ...(cursorChanged ? { nextCursor: finalCursor } : {}),
          },
          { actor: SYSTEM_SYNC_ACTOR, orgId },
        );
      }
    }
    if (!authFailed && customFirstError !== undefined) {
      throw customFirstError;
    }
    return;
  }

  let batch: WebmailSyncBatchResult;
  const folderApplyItems: MailSyncApplyInput['folders'] = [];
  const outlookSingleFlushFolderApply: MailSyncApplyInput['folders'] = [];
  const outlookFinalFolderApply: MailSyncApplyInput['folders'] = [];
  const clearedDeltaFolderIds: string[] = [];
  let expectedSyncCursor: string | null | undefined;
  let expectedLastSyncedAt: string | null | undefined;

  try {
    if (ctx.provider === 'gmail') {
      if (!deps.mailProviders.gmail || activeSecret.kind !== 'oauth') return;
      batch = await deps.mailProviders.gmail.syncIncremental(activeSecret.accessToken, ctx.syncCursor, {
        maxMessages: 50,
        maxRawBytes: maxRawBufferBytes,
      });
      for (const f of batch.folders ?? []) {
        folderApplyItems.push({
          providerFolderId: f.providerFolderId,
          name: f.name,
          kind: f.kind,
          sortOrder: f.sortOrder,
        });
      }
    } else if (ctx.provider === 'outlook') {
      if (!deps.mailProviders.outlook || activeSecret.kind !== 'oauth') return;
      const outlookState = await deps.runtime.query<MailSyncOutlookStateView>(
        'mail.sync.outlook_state',
        { mailboxId },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      expectedSyncCursor = outlookState.syncCursor;
      expectedLastSyncedAt = outlookState.lastSyncedAt;
      const storedFolderDeltaLinks: Record<string, string> = {};
      for (const f of outlookState.folders) {
        if (f.deltaLink) storedFolderDeltaLinks[f.providerFolderId] = f.deltaLink;
      }
      batch = await deps.mailProviders.outlook.syncIncremental(activeSecret.accessToken, outlookState.syncCursor, {
        maxMessages: 50,
        maxRawBytes: maxRawBufferBytes,
        folderDeltaLinks: storedFolderDeltaLinks,
      });
      const skippedIds = new Set(batch.skippedProviderFolderIds ?? []);
      const discoveredIds = new Set<string>();
      for (const f of batch.folders ?? []) {
        if (skippedIds.has(f.providerFolderId)) continue;
        discoveredIds.add(f.providerFolderId);
        const baseItem = {
          providerFolderId: f.providerFolderId,
          name: f.name,
          kind: f.kind,
          sortOrder: f.sortOrder,
        };
        folderApplyItems.push(baseItem);
        const deltaUpdate =
          batch.folderDeltaLinks && Object.hasOwn(batch.folderDeltaLinks, f.providerFolderId)
            ? batch.folderDeltaLinks[f.providerFolderId]
            : undefined;
        const withDelta = deltaUpdate !== undefined ? { ...baseItem, deltaLink: deltaUpdate } : baseItem;
        outlookSingleFlushFolderApply.push(withDelta);
        if (deltaUpdate !== undefined) {
          outlookFinalFolderApply.push(withDelta);
        }
      }
      if (batch.folderDeltaLinks) {
        for (const [folderId, value] of Object.entries(batch.folderDeltaLinks)) {
          if (value === null && !discoveredIds.has(folderId)) {
            clearedDeltaFolderIds.push(folderId);
          }
        }
      }
    } else if (ctx.provider === 'sandbox') {
      batch = await deps.mailProviders.sandbox.syncIncremental(mailboxId, ctx.syncCursor);
      for (const f of batch.folders ?? []) {
        folderApplyItems.push({
          providerFolderId: f.providerFolderId,
          name: f.name,
          kind: f.kind,
          sortOrder: f.sortOrder,
        });
      }
    } else {
      return;
    }
  } catch (error) {
    if (isPermanentAuthError(error)) {
      await deps.runtime.execute(
        'mail.sync.apply',
        { mailboxId, mailboxStatus: 'needs_reauth' },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      return;
    }
    // Persist any newly rotated OAuth refresh/access token before rethrowing a transient sync failure,
    // otherwise providers with single-use refresh tokens would lose the rotated token and fail next run.
    if (refreshedCredential) {
      try {
        await deps.runtime.execute(
          'mail.sync.apply',
          { mailboxId, refreshedCredential },
          { actor: SYSTEM_SYNC_ACTOR, orgId },
        );
      } catch (persistError) {
        console.warn(
          `[mail-sync] best-effort refreshedCredential persist failed for mailbox ${mailboxId.slice(0, 8)}:`,
          persistError instanceof Error ? persistError.message : String(persistError),
        );
      }
    }
    throw error;
  }

  await applyParsedSyncBatch({
    deps,
    orgId,
    mailboxId,
    mailboxEmail: ctx.emailAddress,
    rawUpserts: batch.upserts,
    initialFolders: folderApplyItems,
    ...(ctx.provider === 'outlook'
      ? { finalFolders: outlookFinalFolderApply, singleFlushFolders: outlookSingleFlushFolderApply }
      : {}),
    ...(clearedDeltaFolderIds.length > 0 ? { clearedDeltaFolderIds } : {}),
    ...(ctx.provider === 'outlook' && batch.foldersComplete === true && batch.folders && batch.folders.length > 0
      ? (() => {
          const skippedIds = new Set(batch.skippedProviderFolderIds ?? []);
          const present = batch.folders
            .filter((f) => !skippedIds.has(f.providerFolderId))
            .map((f) => f.providerFolderId);
          return present.length > 0
            ? { pruneMissingCustomFolders: true, presentProviderFolderIds: present }
            : {};
        })()
      : {}),
    ...(expectedSyncCursor !== undefined ? { expectedSyncCursor } : {}),
    ...(expectedLastSyncedAt !== undefined ? { expectedLastSyncedAt } : {}),
    deletedProviderMessageIds: batch.deletedProviderMessageIds,
    deletedProviderUids: batch.deletedProviderUids ?? [],
    flagUpdates: batch.flagUpdates,
    nextCursor: batch.nextCursor,
    ...(refreshedCredential ? { refreshedCredential } : {}),
    maxRawBufferBytes,
  });
}

export async function runMailSyncJob(deps: MailSyncWorkerDeps, job: MailSyncJob): Promise<void> {
  if (job.sweep === true) {
    const { rows } = await sql<{
      org_id: string;
      mailbox_id: string;
      provider: string;
      status: string;
    }>`SELECT org_id, mailbox_id, provider, status FROM ludy_mail.mailboxes_due_for_sync(${MAIL_SWEEP_BATCH_LIMIT}::int)`.execute(
      deps.workerDb,
    );
    for (const row of rows) {
      try {
        await syncSingleMailbox(deps, row.org_id, row.mailbox_id);
      } catch (error) {
        console.error(
          `[mail-sync] sweep failed for mailbox ${row.mailbox_id.slice(0, 8)}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return;
  }

  if (!job.orgId || !job.mailboxId) return;
  await syncSingleMailbox(deps, job.orgId, job.mailboxId, { writebackOnly: job.writebackOnly === true });
}

function classifySendError(error: unknown): { outcome: 'failed' | 'ambiguous'; errorCode: string } {
  if (error instanceof EgressError && error.code === 'blocked') {
    return { outcome: 'failed', errorCode: 'EGRESS_BLOCKED' };
  }
  if (isPermanentAuthError(error)) {
    return { outcome: 'failed', errorCode: (error as DomainError).code };
  }
  if (error instanceof DomainError && DEFINITE_SEND_FAILURE_CODES.has(error.code)) {
    return { outcome: 'failed', errorCode: error.code };
  }
  if (error instanceof DomainError && error.code === 'MAILBOX_SEND_FAILED' && error.details?.definite === true) {
    return { outcome: 'failed', errorCode: 'MAILBOX_SEND_FAILED' };
  }
  return { outcome: 'ambiguous', errorCode: 'SEND_OUTCOME_AMBIGUOUS' };
}

export async function runMailSendJob(deps: MailSendWorkerDeps, job: MailSendJob): Promise<void> {
  const { orgId, messageId } = job;
  const plan = await deps.runtime.execute<MailMessageBeginSendResult>(
    'mail.message.begin_send',
    { messageId },
    { actor: SYSTEM_SEND_ACTOR, orgId },
  );
  if (plan.action === 'noop' || !plan.mailboxId || !plan.externalCallKey || !plan.rfcMessageId) {
    return;
  }

  const recordOutcome = async (input: {
    outcome: 'sent' | 'ambiguous' | 'failed';
    providerMessageId?: string | null;
    providerThreadId?: string | null;
    errorCode?: string | null;
    sentAt?: string | null;
  }) => {
    await deps.runtime.execute(
      'mail.message.record_send',
      {
        messageId,
        externalCallKey: plan.externalCallKey!,
        outcome: input.outcome,
        ...(input.providerMessageId !== undefined ? { providerMessageId: input.providerMessageId } : {}),
        ...(input.providerThreadId !== undefined ? { providerThreadId: input.providerThreadId } : {}),
        ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
        ...(input.sentAt !== undefined ? { sentAt: input.sentAt } : {}),
      },
      { actor: SYSTEM_SEND_ACTOR, orgId },
    );
  };

  const recordSentOutcome = async (input: {
    providerMessageId: string | null;
    providerThreadId: string | null;
    sentAt: string;
  }) => {
    const retryDelays = deps.recordSentRetryDelaysMs ?? RECORD_SENT_RETRY_DELAYS_MS;
    const sleepFn = deps.sleep ?? defaultSleep;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await recordOutcome({
          outcome: 'sent',
          providerMessageId: input.providerMessageId,
          providerThreadId: input.providerThreadId,
          sentAt: input.sentAt,
        });
        return;
      } catch (error) {
        const isClientError = error instanceof DomainError && error.status >= 400 && error.status < 500;
        const delayMs = retryDelays[attempt];
        if (isClientError || delayMs === undefined) {
          throw error;
        }
        if (delayMs > 0) {
          await sleepFn(delayMs);
        }
      }
    }
  };

  const ctx = await deps.runtime.query<MailMailboxWorkerContextView | null>(
    'mail.mailbox.worker_context',
    { mailboxId: plan.mailboxId, purpose: 'sync' },
    { actor: SYSTEM_SEND_ACTOR, orgId },
  );
  if (!ctx || ctx.status !== 'active') {
    await recordOutcome({
      outcome: plan.action === 'reconcile_only' ? 'ambiguous' : 'failed',
      errorCode: 'MAILBOX_INACTIVE',
    });
    return;
  }

  const secret = unsealMailboxSecret(deps.broker, orgId, ctx);
  if (!secret) {
    await recordOutcome({
      outcome: plan.action === 'reconcile_only' ? 'ambiguous' : 'failed',
      errorCode: 'MAILBOX_AUTH_FAILED',
    });
    return;
  }

  let activeSecret: WebmailSecret = secret;
  if (secret.kind === 'oauth') {
    try {
      const fresh = await ensureFreshOAuthSecret(deps, orgId, ctx, secret);
      activeSecret = fresh.secret;
      if (fresh.refreshedCredential) {
        await deps.runtime
          .execute(
            'mail.sync.apply',
            { mailboxId: ctx.mailboxId, refreshedCredential: fresh.refreshedCredential },
            { actor: SYSTEM_SYNC_ACTOR, orgId },
          )
          .catch(() => undefined);
      }
    } catch (error) {
      const classified =
        plan.action === 'reconcile_only'
          ? { outcome: 'ambiguous' as const, errorCode: 'SEND_OUTCOME_AMBIGUOUS' }
          : classifySendError(error);
      await recordOutcome(classified);
      return;
    }
  }

  // Crash recovery path: external_call was already marked 'started' by a prior worker attempt.
  // NEVER re-send; only reconcile via idempotent Message-ID lookup when supported, else mark ambiguous.
  if (plan.action === 'reconcile_only') {
    let lookup:
      | { kind: 'found'; providerMessageId: string; providerThreadId: string | null }
      | { kind: 'not_found' }
      | { kind: 'unsupported' } = { kind: 'unsupported' };
    try {
      if (ctx.provider === 'gmail' && deps.mailProviders.gmail && activeSecret.kind === 'oauth') {
        lookup = await deps.mailProviders.gmail.findSentByRfcMessageId(
          activeSecret.accessToken,
          plan.rfcMessageId,
        );
      } else if (ctx.provider === 'outlook' && deps.mailProviders.outlook && activeSecret.kind === 'oauth') {
        lookup = await deps.mailProviders.outlook.findSentByRfcMessageId(
          activeSecret.accessToken,
          plan.rfcMessageId,
        );
      } else if (ctx.provider === 'sandbox') {
        lookup = await deps.mailProviders.sandbox.findSentByRfcMessageId(
          ctx.mailboxId,
          plan.rfcMessageId,
        );
      } else if (ctx.provider === 'imap_smtp') {
        lookup = await deps.mailProviders.imapSmtp.findSentByRfcMessageId();
      }
    } catch (error) {
      console.warn(
        `[mail-send] reconcile lookup failed for ${messageId.slice(0, 8)}:`,
        error instanceof Error ? error.message : String(error),
      );
    }

    if (lookup.kind === 'found') {
      // Outside the lookup try/catch so a transient DB error never downgrades a verified sent message to ambiguous.
      await recordSentOutcome({
        providerMessageId: lookup.providerMessageId,
        providerThreadId: lookup.providerThreadId ?? plan.providerThreadId,
        sentAt: new Date().toISOString(),
      });
      return;
    }

    await recordOutcome({
      outcome: 'ambiguous',
      errorCode: 'SEND_OUTCOME_AMBIGUOUS',
    });
    return;
  }

  // Normal send path: load optional sanitized HTML + verified attachments, build RFC 5322, transmit once.
  const orgMailPrefix = `mail/${orgId.toLowerCase()}/`;
  let bodyHtml: string | null = null;
  const loadedAttachments: OutboundRfc822Attachment[] = [];

  try {
    if (plan.sanitizedHtmlKey) {
      const keyLower = plan.sanitizedHtmlKey.toLowerCase();
      const expectedSha = keyLower.startsWith(orgMailPrefix) ? keyLower.slice(orgMailPrefix.length) : '';
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa lưu trữ HTML không hợp lệ');
      }
      const htmlBytes = await deps.store.get(plan.sanitizedHtmlKey, null, MAX_HTML_READ_BYTES);
      if (sha256Hex(htmlBytes) !== expectedSha) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Nội dung HTML không khớp mã băm');
      }
      bodyHtml = Buffer.from(htmlBytes).toString('utf8');
    }

    let totalAttachmentBytes = 0;
    for (const att of plan.attachments) {
      const attKeyLower = att.storageKey.toLowerCase();
      if (!attKeyLower.startsWith(orgMailPrefix)) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa tệp đính kèm không hợp lệ');
      }
      const remainingBytes = MAX_ATTACHMENT_READ_BYTES - totalAttachmentBytes;
      if (remainingBytes < 0) {
        throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
      }
      let bytes: Uint8Array;
      try {
        bytes = await deps.store.get(att.storageKey, null, remainingBytes);
      } catch (error) {
        if (
          error instanceof Error &&
          /too large|exceed|maxBytes|BlobTooLarge/i.test(`${error.name} ${error.message}`)
        ) {
          throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
        }
        throw error;
      }
      totalAttachmentBytes += bytes.byteLength;
      if (totalAttachmentBytes > MAX_ATTACHMENT_READ_BYTES) {
        throw new DomainError('MAIL_ATTACHMENT_TOO_LARGE', 422, 'Tổng dung lượng tệp đính kèm vượt quá 25 MB');
      }
      if (sha256Hex(bytes) !== att.sha256.toLowerCase()) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Tệp đính kèm không khớp mã băm');
      }
      loadedAttachments.push({
        filename: att.filename,
        contentType: att.contentType,
        content: bytes,
        isInline: att.isInline,
        contentId: att.contentId,
      });
    }
  } catch (error) {
    const classified = classifySendError(error);
    await recordOutcome({ outcome: 'failed', errorCode: classified.errorCode });
    return;
  }

  let built: { rawRfc822: string; envelopeRecipients: string[]; rfcMessageId: string };
  let sentCopyRaw: string;
  try {
    const outbound = {
      from: {
        email: plan.fromAddress ?? ctx.emailAddress,
        name: plan.fromName,
      },
      to: plan.toAddresses,
      cc: plan.ccAddresses,
      bcc: plan.bccAddresses,
      subject: plan.subject,
      bodyText: plan.bodyText,
      bodyHtml,
      rfcMessageId: plan.rfcMessageId,
      inReplyTo: plan.inReplyTo,
      references: plan.referencesIds,
      attachments: loadedAttachments,
    };
    built = buildOutboundRfc822({
      ...outbound,
      // Gmail API & Graph API accept Bcc in raw MIME and strip it server-side before delivery;
      // SMTP receives Bcc strictly via envelope RCPT TO and must never emit a Bcc header.
      includeBccHeader: ctx.provider === 'gmail' || ctx.provider === 'outlook',
    });
    // The copy for the sender's own Sent folder names the Bcc recipients (#13942). It must never go to sendRaw.
    sentCopyRaw =
      ctx.provider === 'imap_smtp' && plan.bccAddresses.length > 0
        ? buildOutboundRfc822({ ...outbound, includeBccHeader: true }).rawRfc822
        : built.rawRfc822;
  } catch (error) {
    const classified = classifySendError(error);
    await recordOutcome({ outcome: 'failed', errorCode: classified.errorCode });
    return;
  }

  // Validate provider configuration before entering the transmit try/catch so a transient DB
  // failure while recording a pre-send failure is never misclassified as ambiguous.
  if (ctx.provider === 'gmail' && (!deps.mailProviders.gmail || activeSecret.kind !== 'oauth')) {
    await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNCONFIGURED' });
    return;
  }
  if (ctx.provider === 'outlook' && (!deps.mailProviders.outlook || activeSecret.kind !== 'oauth')) {
    await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNCONFIGURED' });
    return;
  }
  if (ctx.provider === 'imap_smtp' && activeSecret.kind !== 'imap_smtp') {
    await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_AUTH_FAILED' });
    return;
  }
  if (
    ctx.provider !== 'gmail' &&
    ctx.provider !== 'outlook' &&
    ctx.provider !== 'imap_smtp' &&
    ctx.provider !== 'sandbox'
  ) {
    await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNSUPPORTED' });
    return;
  }

  let providerMessageId: string | null = null;
  let providerThreadId: string | null = plan.providerThreadId;
  let sendError: unknown = null;
  let sendFailed = false;

  try {
    if (ctx.provider === 'gmail' && deps.mailProviders.gmail && activeSecret.kind === 'oauth') {
      const sent = await deps.mailProviders.gmail.sendRaw({
        accessToken: activeSecret.accessToken,
        rawRfc822: built.rawRfc822,
        providerThreadId: plan.providerThreadId,
      });
      providerMessageId = sent.providerMessageId;
      providerThreadId = sent.providerThreadId ?? plan.providerThreadId;
    } else if (ctx.provider === 'outlook' && deps.mailProviders.outlook && activeSecret.kind === 'oauth') {
      await deps.mailProviders.outlook.sendMime({
        accessToken: activeSecret.accessToken,
        rawRfc822: built.rawRfc822,
      });
      providerMessageId = built.rfcMessageId;
    } else if (ctx.provider === 'imap_smtp' && activeSecret.kind === 'imap_smtp') {
      const imapConfig = imapConfigFromContext(ctx);
      const sent = await deps.mailProviders.imapSmtp.sendRaw(imapConfig, activeSecret, {
        fromAddress: plan.fromAddress ?? ctx.emailAddress,
        recipients: built.envelopeRecipients,
        rawRfc822: built.rawRfc822,
        providerThreadId: plan.providerThreadId,
      });
      providerMessageId = sent.providerMessageId;
      providerThreadId = sent.providerThreadId ?? plan.providerThreadId;
    } else if (ctx.provider === 'sandbox') {
      const sent = await deps.mailProviders.sandbox.sendRaw(
        {
          fromAddress: plan.fromAddress ?? ctx.emailAddress,
          recipients: built.envelopeRecipients,
          rawRfc822: built.rawRfc822,
          providerThreadId: plan.providerThreadId,
        },
        ctx.mailboxId,
      );
      providerMessageId = sent.providerMessageId;
      providerThreadId = sent.providerThreadId ?? plan.providerThreadId;
    }
  } catch (error) {
    sendFailed = true;
    sendError = error;
  }

  if (sendFailed) {
    const classified = classifySendError(sendError);
    await recordOutcome(classified);
    return;
  }

  // Strictly outside the provider-send try/catch: a transient DB failure after provider send
  // succeeds must NEVER be caught and downgraded to 'ambiguous' (dropping providerMessageId).
  await recordSentOutcome({
    providerMessageId,
    providerThreadId,
    sentAt: new Date().toISOString(),
  });

  // SMTP files no copy in the mailbox's Sent folder (#13942). Only after the outcome is recorded: a restart or a failure
  // here can cost the copy, but never makes a delivered email look unclear.
  if (ctx.provider === 'imap_smtp' && activeSecret.kind === 'imap_smtp') {
    const imapConfig = imapConfigFromContext(ctx);
    // Capture only non-secret identity fields so deferred copies never retain credentials in memory.
    const originalMailboxId = ctx.mailboxId;
    const originalImapHost = imapConfig.imapHost.toLowerCase();
    const originalImapPort = imapConfig.imapPort;
    const originalEmailAddress = ctx.emailAddress.toLowerCase();
    const originalImapUsername = activeSecret.username;
    const originalOwnerUserId = ctx.ownerUserId;
    const originalScope = ctx.scope;
    const saveWith = async (cfg: WebmailImapSmtpConfig, sec: WebmailImapSmtpSecret) => {
      try {
        await deps.mailProviders.imapSmtp.saveSentCopy(cfg, sec, sentCopyRaw);
      } catch (error) {
        const reason = error instanceof DomainError || error instanceof EgressError ? error.code : 'UNKNOWN';
        console.warn(`[mail-send] no copy saved in the IMAP Sent folder for ${messageId.slice(0, 8)}: ${reason}`);
      }
    };
    // Deferred copies do not hold decrypted IMAP passwords in memory and re-check mailbox liveness and identity before connecting.
    const deferredSaveTask = async () => {
      try {
        if (!(await deps.runtime.appOn(orgId, 'mail', { fresh: true }))) {
          return;
        }
        const freshCtx = await deps.runtime.query<MailMailboxWorkerContextView | null>(
          'mail.mailbox.worker_context',
          { mailboxId: originalMailboxId, purpose: 'sync' },
          { actor: SYSTEM_SEND_ACTOR, orgId },
        );
        if (
          !freshCtx ||
          freshCtx.status !== 'active' ||
          freshCtx.provider !== 'imap_smtp' ||
          freshCtx.imapHost?.toLowerCase() !== originalImapHost ||
          freshCtx.imapPort !== originalImapPort
        ) {
          return;
        }
        if (
          freshCtx.emailAddress.toLowerCase() !== originalEmailAddress ||
          freshCtx.ownerUserId !== originalOwnerUserId ||
          freshCtx.scope !== originalScope
        ) {
          console.warn(
            `[mail-send] skipped deferred Sent copy for ${messageId.slice(0, 8)}: mailbox identity changed`,
          );
          return;
        }
        const freshSecret = unsealMailboxSecret(deps.broker, orgId, freshCtx);
        if (!freshSecret || freshSecret.kind !== 'imap_smtp') {
          return;
        }
        if (freshSecret.username !== originalImapUsername) {
          console.warn(
            `[mail-send] skipped deferred Sent copy for ${messageId.slice(0, 8)}: mailbox identity changed`,
          );
          return;
        }
        await saveWith(imapConfigFromContext(freshCtx), freshSecret);
      } catch (error) {
        const reason = error instanceof DomainError || error instanceof EgressError ? error.code : 'UNKNOWN';
        console.warn(`[mail-send] no copy saved in the IMAP Sent folder for ${messageId.slice(0, 8)}: ${reason}`);
      }
    };
    if (deps.scheduleSentCopy) {
      const scheduled = deps.scheduleSentCopy({
        hostKey: originalImapHost,
        messageId,
        estimatedBytes: Buffer.byteLength(sentCopyRaw, 'utf8'),
        save: deferredSaveTask,
      });
      if (!scheduled) {
        // Fall back inline when the scheduler backlog is full so bursts never drop a Sent copy (#13943).
        await saveWith(imapConfig, activeSecret);
      }
    } else {
      await saveWith(imapConfig, activeSecret);
    }
  }
}

export async function runMailRevokeJob(deps: MailRevokeWorkerDeps, job: MailRevokeJob): Promise<void> {
  await deps.runtime.execute(
    'mail.mailbox.revoke_for_member',
    { userId: job.userId },
    { actor: SYSTEM_REVOKE_ACTOR, orgId: job.orgId },
  );
}

function triageFailureCodeOf(error: unknown): MemberVyRunErrorCode {
  if (error instanceof AiBudgetExhaustedError) return 'AI_BUDGET_EXHAUSTED';
  if (error instanceof AiMeterMissingError) return 'TRANSCRIBE_FAILED';
  let code = 'TRANSCRIBE_FAILED';
  if (error instanceof DomainError) {
    if (error.code === 'BUDGET_EXHAUSTED' || error.code === 'AI_BUDGET_EXHAUSTED') code = 'AI_BUDGET_EXHAUSTED';
    else if (error.code === 'KILL_SWITCH_ON' || error.code === 'KILL_SWITCH' || error.code === 'MODULE_OFF') {
      code = 'AI_STOPPED';
    } else if (error.code === 'VY_NOT_ALLOWED') code = 'VY_NOT_ALLOWED';
    else if (error.code === 'VY_RUN_NOT_LIVE') code = 'AGENT_RUN_NOT_LIVE';
    else if (error.code === 'USER_DISABLED') code = 'MEMBER_NOT_ACTIVE';
    else code = error.code;
  }
  return (MEMBER_VY_RUN_ERROR_CODES as readonly string[]).includes(code)
    ? (code as MemberVyRunErrorCode)
    : 'TRANSCRIBE_FAILED';
}

/**
 * Background Vy email triage worker (`QUEUES.mailAiTriage`):
 * - Preflights strictly via metadata-only `mail.ai.triage_meta` (zero email bodies/subjects/addresses read).
 * - Private mailboxes MUST enter a real `member_vy` context (ADR-0049, checking active member, `vy.use`,
 *   opt-in `auto_ai_triage_enabled`, org/module/agent/global kill switches, and budget) BEFORE loading
 *   private message content or invoking AI, and verify result storage before persisting triage metadata.
 * - Re-checks mailbox/thread eligibility + kill switches both before and after AI admission, and inside
 *   `mail.ai.triage_apply`.
 * - Shared mailboxes read strictly shared non-draft messages and run under org/module kill switches & budget.
 * - With AI off or budget exhausted, degrades cleanly to deterministic `buildFallbackMailTriage` flagging
 *   `.xml` / invoice-named `.pdf` attachments with zero errors.
 */
export async function runMailAiTriageJob(
  deps: MailAiTriageWorkerDeps,
  job: MailAiTriageJob,
): Promise<MailAiTriageRunOutcome> {
  const { orgId, mailboxId, threadId } = job;
  const appOn = await deps.runtime.appOn(orgId, 'mail').catch(() => false);
  if (!appOn) {
    return { status: 'skipped', mode: 'skipped', reason: 'MODULE_OFF' };
  }

  // Metadata-only preflight: never reads private message bodies, subjects, recipients, or attachment names.
  const meta = await deps.runtime.query<MailAiTriageMetaView>(
    'mail.ai.triage_meta',
    { mailboxId, threadId },
    { actor: SYSTEM_TRIAGE_ACTOR, orgId },
  );
  if (!meta.eligible || !meta.mailboxScope) {
    return { status: 'skipped', mode: 'skipped', reason: meta.skipReason ?? 'not_eligible' };
  }

  const checkMailTriageBlocked = async (agentId: string | null): Promise<boolean> => {
    const live = await deps.runtime.query<MailAiTriageMetaView>(
      'mail.ai.triage_meta',
      { mailboxId, threadId, agentId },
      { actor: SYSTEM_TRIAGE_ACTOR, orgId },
    );
    return !live.eligible || live.aiStopped;
  };

  let triageData: MailTriageData | null = null;
  let mode: 'ai' | 'deterministic' = 'deterministic';
  let privateAgentId: string | null = null;
  let sourceDigest: string | undefined;

  if (meta.mailboxScope === 'private') {
    if (!meta.ownerUserId) {
      return { status: 'skipped', mode: 'skipped', reason: 'MISSING_PRIVATE_OWNER' };
    }

    let started: { agentId: string; runId: string; resultId: string; expiresAt: string } | null = null;
    let vy: ReturnType<typeof memberVyRuntime> | null = null;
    let aiBlockedByGate = meta.aiStopped || !deps.triageWriter;
    let memberVyErrorCode: MemberVyRunErrorCode | null = null;
    let storedResultFailed = false;

    try {
      try {
        started = await deps.runtime.execute<{ agentId: string; runId: string; resultId: string; expiresAt: string }>(
          'kernel.member_vy.run.start_daily',
          { userId: meta.ownerUserId, feature: 'mail.triage_and_extract', subjectId: meta.threadId },
          { actor: SYSTEM_TRIAGE_ACTOR, orgId },
        );
        privateAgentId = started.agentId;
        vy = memberVyRuntime(deps.runtime, orgId, { agentId: started.agentId, runId: started.runId });
        await vy.query('kernel.member_vy.run.check', {});
      } catch (error: unknown) {
        if (error instanceof DomainError) {
          if (error.code === 'VY_RUN_BUSY') {
            return { status: 'deferred', mode: 'skipped', reason: 'VY_RUN_BUSY' };
          }
          if (
            error.code === 'VY_NOT_ALLOWED' ||
            error.code === 'MEMBER_NOT_ACTIVE' ||
            error.code === 'USER_DISABLED' ||
            error.code === 'FORBIDDEN' ||
            error.code === 'AGENT_RUN_NOT_LIVE' ||
            error.code === 'VY_RUN_NOT_LIVE'
          ) {
            memberVyErrorCode = triageFailureCodeOf(error);
            return { status: 'skipped', mode: 'skipped', reason: error.code };
          }
          if (error.code === 'MODULE_OFF') {
            return { status: 'skipped', mode: 'skipped', reason: 'MODULE_OFF' };
          }
          if (error.code === 'AI_BUDGET_EXHAUSTED' || error.code === 'AI_STOPPED') {
            aiBlockedByGate = true;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }

      // Load private thread messages ONLY AFTER member_vy run start/check (or verified active-member fallback).
      const source = await deps.runtime.query<MailAiTriageSourceView>(
        'mail.ai.triage_source',
        { mailboxId, threadId },
        { actor: SYSTEM_TRIAGE_ACTOR, orgId },
      );
      if (!source.eligible) {
        return { status: 'skipped', mode: 'skipped', reason: source.skipReason ?? 'not_eligible' };
      }
      sourceDigest = source.sourceDigest;

      const triageInput: MailTriageInput = {
        language: 'vi',
        threadSubject: source.threadSubject,
        messages: source.messages,
        candidateLinks: source.candidateLinks,
      };
      triageData = buildFallbackMailTriage(triageInput);

      if (!aiBlockedByGate && deps.triageWriter && vy && started) {
        try {
          await vy.query('kernel.member_vy.run.check', {});
          const blockedNow = await checkMailTriageBlocked(started.agentId);
          if (!blockedNow) {
            const baseMeter = memberVyRunMeter({
              runtime: deps.runtime,
              vy,
              actor: SYSTEM_TRIAGE_ACTOR,
              orgId,
              agentId: started.agentId,
              price: deps.price,
              billingSnapshot: deps.billingSnapshot,
            });
            const guarded = guardAiMeter(baseMeter, {
              isStopped: () => checkMailTriageBlocked(started!.agentId),
              stoppedError: () => new DomainError('AI_STOPPED', 422, 'Công tắc dừng AI hoặc điều kiện phân loại của hộp thư đã thay đổi'),
              checkStoppedAfterAdmit: true,
            });
            const res = await withAiScope(
              { orgId, agentId: started.agentId, memberRunId: started.runId, meter: guarded },
              () => deps.triageWriter!(triageInput),
            );
            if (res.kind === 'ok') {
              triageData = res.data;
              mode = 'ai';
            }
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          if (
            error instanceof DomainError &&
            (error.code === 'VY_NOT_ALLOWED' ||
              error.code === 'MEMBER_NOT_ACTIVE' ||
              error.code === 'USER_DISABLED' ||
              error.code === 'AGENT_RUN_NOT_LIVE' ||
              error.code === 'VY_RUN_NOT_LIVE')
          ) {
            memberVyErrorCode = triageFailureCodeOf(error);
            return { status: 'skipped', mode: 'skipped', reason: error.code };
          }
          // AI-off / budget exhausted / kill switch / transient model failure: deterministic fallback.
          if (
            !(error instanceof AiBudgetExhaustedError) &&
            !(error instanceof MailAiDisabledError) &&
            !(error instanceof DomainError && error.code === 'AI_STOPPED')
          ) {
            console.warn(
              `[mail-ai-triage] fallback for thread ${threadId.slice(0, 8)}:`,
              error instanceof Error ? error.name : typeof error,
            );
          }
        }
      }

      if (vy && started) {
        const stored = await vy.execute<{ stored: boolean; status: 'ready' | 'failed' }>(
          'kernel.member_vy.result.store',
          {
            runId: started.runId,
            outcome: {
              status: 'ready',
              body: JSON.stringify({
                v: 1,
                facts: source.messages.length,
                lines: triageData.actionItems.length,
                dropped: 0,
              }),
            },
          },
        );
        if (!stored.stored) {
          memberVyErrorCode = 'AI_STOPPED';
          storedResultFailed = true;
          return { status: 'skipped', mode: 'skipped', reason: 'AI_STOPPED' };
        }
      }
    } catch (error: unknown) {
      memberVyErrorCode = triageFailureCodeOf(error);
      throw error;
    } finally {
      if (vy && started) {
        const startedRunId = started.runId;
        if (memberVyErrorCode !== null && !storedResultFailed) {
          await vy
            .execute('kernel.member_vy.result.store', {
              runId: startedRunId,
              outcome: { status: 'failed', errorCode: memberVyErrorCode },
            })
            .catch(() => undefined);
        }
        await deps.runtime
          .execute(
            'kernel.member_vy.run.finish',
            { runId: startedRunId, errorCode: memberVyErrorCode },
            { actor: SYSTEM_TRIAGE_ACTOR, orgId },
          )
          .catch(() => undefined);
      }
    }
  } else {
    // Shared mailbox: strictly non-draft shared messages, metered via systemMeter under mail kill switches.
    const source = await deps.runtime.query<MailAiTriageSourceView>(
      'mail.ai.triage_source',
      { mailboxId, threadId },
      { actor: SYSTEM_TRIAGE_ACTOR, orgId },
    );
    if (!source.eligible) {
      return { status: 'skipped', mode: 'skipped', reason: source.skipReason ?? 'not_eligible' };
    }
    sourceDigest = source.sourceDigest;

    const triageInput: MailTriageInput = {
      language: 'vi',
      threadSubject: source.threadSubject,
      messages: source.messages,
      candidateLinks: source.candidateLinks,
    };
    triageData = buildFallbackMailTriage(triageInput);

    if (!source.aiStopped && deps.triageWriter) {
      const blockedNow = await checkMailTriageBlocked(null);
      if (!blockedNow) {
        const baseMeter = systemMeter(deps.runtime, {
          price: deps.price,
          defaultMonthlyBudget: deps.defaultMonthlyBudget,
          billingSnapshot: deps.billingSnapshot,
        });
        const guarded = guardAiMeter(baseMeter, {
          isStopped: () => checkMailTriageBlocked(null),
          stoppedError: () => new DomainError('AI_STOPPED', 422, 'Công tắc dừng AI hoặc điều kiện phân loại của hộp thư đã thay đổi'),
          checkStoppedAfterAdmit: true,
        });
        try {
          const res = await withAiScope({ orgId, meter: guarded }, () => deps.triageWriter!(triageInput));
          if (res.kind === 'ok') {
            triageData = res.data;
            mode = 'ai';
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          // Budget exhausted / AI off / kill switch / model failure: deterministic fallback.
          if (
            !(error instanceof AiBudgetExhaustedError) &&
            !(error instanceof MailAiDisabledError) &&
            !(error instanceof DomainError && error.code === 'AI_STOPPED')
          ) {
            console.warn(
              `[mail-ai-triage] shared fallback for thread ${threadId.slice(0, 8)}:`,
              error instanceof Error ? error.name : typeof error,
            );
          }
        }
      }
    }
  }

  if (!triageData) {
    return { status: 'skipped', mode: 'skipped', reason: 'not_eligible' };
  }

  try {
    await deps.runtime.execute(
      'mail.ai.triage_apply',
      {
        mailboxId: meta.mailboxId,
        threadId: meta.threadId,
        priority: triageData.priority,
        category: triageData.category,
        intent: triageData.intent,
        reason: triageData.reason,
        actionItems: triageData.actionItems,
        invoiceAttachmentNames: triageData.invoiceAttachmentNames,
        mode,
        agentId: privateAgentId,
        ...(sourceDigest ? { sourceDigest } : {}),
      },
      { actor: SYSTEM_TRIAGE_ACTOR, orgId },
    );
  } catch (error: unknown) {
    if (
      error instanceof DomainError &&
      (error.code === 'MAIL_TRIAGE_NOT_ELIGIBLE' ||
        error.code === 'MAIL_THREAD_NOT_FOUND' ||
        error.code === 'MAIL_THREAD_CHANGED' ||
        error.code === 'AI_STOPPED')
    ) {
      return { status: 'skipped', mode: 'skipped', reason: error.code };
    }
    throw error;
  }

  return {
    status: 'applied',
    mode,
    category: triageData.category,
  };
}
