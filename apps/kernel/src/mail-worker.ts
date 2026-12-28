// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071):
// Worker handlers for mail-sync (incremental Gmail/Outlook/IMAP/Sandbox sync + disconnect revocation),
// mail-send (crash-safe external_call idempotent outbound send), and mail-revoke (member removal cleanup).
// Zero MIME/HTML parsing in the worker (delegates strictly to crove-extract `mail_mime` outside DB tx).
// Zero raw network calls here (all provider I/O goes through deps.mailProviders).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import type {
  MailMailboxWorkerContextView,
  MailMessageBeginSendResult,
  MailSyncApplyInput,
  MailSyncImapStateView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  mailKey,
  parseSealed,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
  type SystemActor,
} from '@ludy/kernel-runtime';
import {
  buildOutboundRfc822,
  mailCredentialBinding,
  zWebmailSecret,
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
} from '@ludy/mail';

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
}

export interface MailSendJob {
  orgId: string;
  messageId: string;
}

export interface MailRevokeJob {
  orgId: string;
  userId: string;
}

export interface MailSyncWorkerDeps {
  workerDb: Db;
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
  broker: CredentialBroker | null;
  mailProviders: MailProvidersBundle;
}

export interface MailSendWorkerDeps {
  runtime: Runtime;
  store: BlobStore;
  broker: CredentialBroker | null;
  mailProviders: MailProvidersBundle;
}

export interface MailRevokeWorkerDeps {
  runtime: Runtime;
}

const SYSTEM_SYNC_ACTOR: SystemActor = { type: 'system', component: 'mail.sync' };
const SYSTEM_SEND_ACTOR: SystemActor = { type: 'system', component: 'mail.send' };
const SYSTEM_REVOKE_ACTOR: SystemActor = { type: 'system', component: 'mail.revoke' };

const MAIL_SWEEP_BATCH_LIMIT = 50;
const OAUTH_REFRESH_SKEW_MS = 5 * 60 * 1000;
const MAX_HTML_READ_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_READ_BYTES = 25 * 1024 * 1024;
const SYNC_APPLY_CHUNK_SIZE = 50;

const AUTH_FAILURE_CODES = new Set(['OAUTH_EXPIRED', 'OAUTH_REFRESH_FAILED', 'MAILBOX_AUTH_FAILED']);
const DEFINITE_SEND_FAILURE_CODES = new Set([
  'OAUTH_EXPIRED',
  'OAUTH_REFRESH_FAILED',
  'MAILBOX_AUTH_FAILED',
  'MAILBOX_SEND_INVALID',
  'MAIL_INVALID_RECIPIENT',
  'MAIL_HEADER_INJECTION',
  'MAIL_TOO_MANY_RECIPIENTS',
  'MAIL_RECIPIENT_REQUIRED',
  'MAILBOX_INACTIVE',
  'MAIL_STORAGE_KEY_FORBIDDEN',
]);

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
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
  const sealed = parseSealed(ctx.credential.envelope);
  const plain = broker.open(sealed, mailCredentialBinding(orgId, ctx.mailboxId, ctx.provider));
  try {
    const parsedJson: unknown = JSON.parse(plain.toString('utf8'));
    return zWebmailSecret.parse(parsedJson);
  } finally {
    plain.fill(0);
  }
}

function sealMailboxSecret(
  broker: CredentialBroker,
  orgId: string,
  ctx: MailMailboxWorkerContextView,
  secret: WebmailSecret,
): { keyId: string; envelope: string; tokenExpiresAt: string | null } {
  const bytes = Buffer.from(JSON.stringify(secret), 'utf8');
  try {
    const sealed = broker.seal(bytes, mailCredentialBinding(orgId, ctx.mailboxId, ctx.provider));
    return {
      keyId: sealed.keyId,
      envelope: sealed.envelope,
      tokenExpiresAt: secret.kind === 'oauth' ? secret.expiresAt : null,
    };
  } finally {
    bytes.fill(0);
  }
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
        await deps.mailProviders.gmail.revokeToken(token);
      } else if (revokeCtx.provider === 'outlook' && secret.kind === 'oauth' && deps.mailProviders.outlook) {
        const token = secret.refreshToken ?? secret.accessToken;
        await deps.mailProviders.outlook.revokeToken(token);
      } else if (revokeCtx.provider === 'sandbox') {
        await deps.mailProviders.sandbox.revokeToken();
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
): Promise<MailSyncApplyInput['messages'][number] | null> {
  const extracted = await deps.extract.extract('mail_mime', rawMsg.rawRfc822);
  if (!extracted.ok) {
    console.warn(
      `[mail-sync] mail_mime extract failed for ${rawMsg.providerMessageId}: ${extracted.code}`,
    );
    return null;
  }

  const mail = extracted.mail;
  let sanitizedHtmlKey: string | null = null;
  if (mail.sanitizedHtml && mail.sanitizedHtml.length > 0) {
    const htmlBytes = Buffer.from(mail.sanitizedHtml, 'utf8');
    const htmlSha = sha256Hex(htmlBytes);
    sanitizedHtmlKey = mailKey(orgId, htmlSha);
    await deps.store.put(sanitizedHtmlKey, htmlBytes, 'text/html; charset=utf-8');
  }

  const attachments: MailSyncApplyInput['messages'][number]['attachments'] = [];
  for (const att of mail.attachments) {
    if (att.truncated || !att.contentBase64) continue;
    const bytes = Buffer.from(att.contentBase64, 'base64');
    const actualSha = sha256Hex(bytes);
    if (actualSha !== att.sha256.toLowerCase()) {
      console.warn(
        `[mail-sync] attachment sha256 mismatch from sandbox for ${rawMsg.providerMessageId}`,
      );
      continue;
    }
    const storageKey = mailKey(orgId, actualSha);
    await deps.store.put(storageKey, bytes, att.contentType);
    attachments.push({
      filename: att.filename,
      contentType: att.contentType,
      sizeBytes: bytes.byteLength,
      sha256: actualSha,
      storageKey,
      isInline: att.isInline,
      contentId: att.contentId,
      invoiceCandidate: isInvoiceCandidateAttachment(att.filename, att.contentType),
    });
  }

  const fromAddress = (mail.from?.address ?? mailboxEmail).trim().toLowerCase();
  const direction =
    rawMsg.direction ??
    (fromAddress === mailboxEmail.trim().toLowerCase() ? 'outbound' : 'inbound');

  return {
    providerMessageId: rawMsg.providerMessageId,
    providerThreadId: rawMsg.providerThreadId,
    providerFolderIds: rawMsg.providerFolderIds,
    providerUid: rawMsg.providerUid ?? null,
    rfcMessageId: mail.messageId,
    inReplyTo: mail.inReplyTo,
    referencesIds: mail.references,
    direction,
    fromAddress,
    fromName: mail.from?.name ?? null,
    toAddresses: mail.to.map((a) => ({ email: a.address, name: a.name })),
    ccAddresses: mail.cc.map((a) => ({ email: a.address, name: a.name })),
    bccAddresses: mail.bcc.map((a) => ({ email: a.address, name: a.name })),
    subject: mail.subject ?? '',
    bodyText: mail.bodyText ?? '',
    sanitizedHtmlKey,
    hasRemoteImages: mail.hasRemoteImages,
    isRead: rawMsg.isRead,
    isFlagged: rawMsg.isFlagged,
    labels: rawMsg.labels ?? [],
    sentAt: mail.sentAt ?? rawMsg.internalDate ?? null,
    attachments,
  };
}

async function syncSingleMailbox(
  deps: MailSyncWorkerDeps,
  orgId: string,
  mailboxId: string,
): Promise<void> {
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
    if (ctx.provider !== 'sandbox') {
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
      if (error instanceof DomainError && AUTH_FAILURE_CODES.has(error.code)) {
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

  let batch: WebmailSyncBatchResult;
  const folderApplyItems: MailSyncApplyInput['folders'] = [];

  try {
    if (ctx.provider === 'gmail') {
      if (!deps.mailProviders.gmail || activeSecret.kind !== 'oauth') return;
      batch = await deps.mailProviders.gmail.syncIncremental(activeSecret.accessToken, ctx.syncCursor, {
        maxMessages: 50,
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
      batch = await deps.mailProviders.outlook.syncIncremental(activeSecret.accessToken, ctx.syncCursor, {
        maxMessages: 50,
      });
      for (const f of batch.folders ?? []) {
        folderApplyItems.push({
          providerFolderId: f.providerFolderId,
          name: f.name,
          kind: f.kind,
          sortOrder: f.sortOrder,
        });
      }
    } else if (ctx.provider === 'imap_smtp') {
      if (activeSecret.kind !== 'imap_smtp') return;
      const imapConfig = imapConfigFromContext(ctx);
      const imapSecret: WebmailImapSmtpSecret = activeSecret;
      const stateView = await deps.runtime.query<MailSyncImapStateView>(
        'mail.sync.imap_state',
        { mailboxId },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );

      let foldersToSync = stateView.folders.filter((f) =>
        ['inbox', 'sent', 'archive', 'trash', 'spam'].includes(f.kind),
      );
      const discovered = await deps.mailProviders.imapSmtp.verifyAndListFolders(imapConfig, imapSecret);
      const discoveredById = new Map(discovered.map((f) => [f.providerFolderId, f]));
      if (foldersToSync.length === 0) {
        foldersToSync = discovered
          .filter((f) => ['inbox', 'sent', 'archive', 'trash', 'spam'].includes(f.kind))
          .slice(0, 6)
          .map((f) => ({
            folderId: '',
            providerFolderId: f.providerFolderId,
            kind: f.kind,
            imapUidvalidity: null,
            imapUidnext: null,
            imapHighestmodseq: null,
            knownUids: [],
          }));
      }

      const upserts: WebmailSyncedRawMessage[] = [];
      const deletedProviderUids: Array<{ providerFolderId: string; uid: number }> = [];
      const flagUpdates: WebmailSyncBatchResult['flagUpdates'] = [];

      for (const f of foldersToSync.slice(0, 6)) {
        const res = await deps.mailProviders.imapSmtp.syncFolder(
          imapConfig,
          imapSecret,
          f.providerFolderId,
          {
            uidvalidity: f.imapUidvalidity,
            uidnext: f.imapUidnext,
            highestmodseq: f.imapHighestmodseq,
            knownUids: f.knownUids,
          },
          { maxMessages: 50, isSentFolder: f.kind === 'sent' },
        );
        const meta = discoveredById.get(f.providerFolderId);
        folderApplyItems.push({
          providerFolderId: f.providerFolderId,
          name: meta?.name ?? f.providerFolderId,
          kind: meta?.kind ?? f.kind,
          sortOrder: meta?.sortOrder ?? 10,
          imapUidvalidity: res.state.uidvalidity,
          imapUidnext: res.state.uidnext,
          imapHighestmodseq: res.state.highestmodseq,
          uidvalidityReset: res.state.uidvalidityReset ?? false,
        });
        upserts.push(...res.upserts);
        for (const uid of res.deletedUids) {
          deletedProviderUids.push({ providerFolderId: f.providerFolderId, uid });
        }
        flagUpdates.push(...res.flagUpdates);
      }

      batch = {
        upserts,
        deletedProviderMessageIds: [],
        deletedProviderUids,
        flagUpdates,
        nextCursor: null,
      };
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
    if (error instanceof DomainError && AUTH_FAILURE_CODES.has(error.code)) {
      await deps.runtime.execute(
        'mail.sync.apply',
        { mailboxId, mailboxStatus: 'needs_reauth' },
        { actor: SYSTEM_SYNC_ACTOR, orgId },
      );
      return;
    }
    throw error;
  }

  // Strictly outside DB transactions: parse MIME and sanitize HTML in crove-extract, then persist blobs.
  const parsedMessages: MailSyncApplyInput['messages'] = [];
  for (const rawMsg of batch.upserts) {
    const item = await extractAndStoreRawMessage(deps, orgId, ctx.emailAddress, rawMsg);
    if (item) parsedMessages.push(item);
  }

  // Apply folders, deletions, flag updates, and parsed messages via Runtime.execute in bounded chunks.
  const totalChunks = Math.max(1, Math.ceil(parsedMessages.length / SYNC_APPLY_CHUNK_SIZE));
  for (let i = 0; i < totalChunks; i += 1) {
    const chunk = parsedMessages.slice(i * SYNC_APPLY_CHUNK_SIZE, (i + 1) * SYNC_APPLY_CHUNK_SIZE);
    const isFirst = i === 0;
    const isLast = i === totalChunks - 1;
    await deps.runtime.execute(
      'mail.sync.apply',
      {
        mailboxId,
        folders: isFirst ? folderApplyItems : [],
        messages: chunk,
        deletedProviderMessageIds: isFirst ? batch.deletedProviderMessageIds : [],
        deletedProviderUids: isFirst ? (batch.deletedProviderUids ?? []) : [],
        flagUpdates: isFirst ? batch.flagUpdates : [],
        ...(isLast && batch.nextCursor !== undefined ? { nextCursor: batch.nextCursor } : {}),
        ...(isFirst && refreshedCredential ? { refreshedCredential } : {}),
      },
      { actor: SYSTEM_SYNC_ACTOR, orgId },
    );
  }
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
  await syncSingleMailbox(deps, job.orgId, job.mailboxId);
}

function classifySendError(error: unknown): { outcome: 'failed' | 'ambiguous'; errorCode: string } {
  if (error instanceof EgressError && error.code === 'blocked') {
    return { outcome: 'failed', errorCode: 'EGRESS_BLOCKED' };
  }
  if (error instanceof DomainError && DEFINITE_SEND_FAILURE_CODES.has(error.code)) {
    return { outcome: 'failed', errorCode: error.code };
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
    try {
      let lookup = { kind: 'unsupported' as const } as
        | { kind: 'found'; providerMessageId: string; providerThreadId: string | null }
        | { kind: 'not_found' }
        | { kind: 'unsupported' };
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

      if (lookup.kind === 'found') {
        await recordOutcome({
          outcome: 'sent',
          providerMessageId: lookup.providerMessageId,
          providerThreadId: lookup.providerThreadId ?? plan.providerThreadId,
          sentAt: new Date().toISOString(),
        });
        return;
      }
    } catch (error) {
      console.warn(
        `[mail-send] reconcile lookup failed for ${messageId.slice(0, 8)}:`,
        error instanceof Error ? error.message : String(error),
      );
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
      if (!plan.sanitizedHtmlKey.toLowerCase().startsWith(orgMailPrefix)) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa lưu trữ HTML không hợp lệ');
      }
      const htmlBytes = await deps.store.get(plan.sanitizedHtmlKey, null, MAX_HTML_READ_BYTES);
      bodyHtml = Buffer.from(htmlBytes).toString('utf8');
    }

    for (const att of plan.attachments) {
      if (!att.storageKey.toLowerCase().startsWith(orgMailPrefix)) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa tệp đính kèm không hợp lệ');
      }
      const bytes = await deps.store.get(att.storageKey, null, MAX_ATTACHMENT_READ_BYTES);
      if (sha256Hex(bytes) !== att.sha256.toLowerCase()) {
        throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Tệp đính kèm không khớp mã băm');
      }
      loadedAttachments.push({
        filename: att.filename,
        contentType: att.contentType,
        content: bytes,
      });
    }
  } catch (error) {
    const classified = classifySendError(error);
    await recordOutcome({ outcome: 'failed', errorCode: classified.errorCode });
    return;
  }

  let built: { rawRfc822: string; envelopeRecipients: string[]; rfcMessageId: string };
  try {
    built = buildOutboundRfc822({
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
    });
  } catch (error) {
    const classified = classifySendError(error);
    await recordOutcome({ outcome: 'failed', errorCode: classified.errorCode });
    return;
  }

  try {
    let providerMessageId: string | null = null;
    let providerThreadId: string | null = plan.providerThreadId;

    if (ctx.provider === 'gmail') {
      if (!deps.mailProviders.gmail || activeSecret.kind !== 'oauth') {
        await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNCONFIGURED' });
        return;
      }
      const sent = await deps.mailProviders.gmail.sendRaw({
        accessToken: activeSecret.accessToken,
        rawRfc822: built.rawRfc822,
        providerThreadId: plan.providerThreadId,
      });
      providerMessageId = sent.providerMessageId;
      providerThreadId = sent.providerThreadId ?? plan.providerThreadId;
    } else if (ctx.provider === 'outlook') {
      if (!deps.mailProviders.outlook || activeSecret.kind !== 'oauth') {
        await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNCONFIGURED' });
        return;
      }
      await deps.mailProviders.outlook.sendMime({
        accessToken: activeSecret.accessToken,
        rawRfc822: built.rawRfc822,
      });
      providerMessageId = built.rfcMessageId;
    } else if (ctx.provider === 'imap_smtp') {
      if (activeSecret.kind !== 'imap_smtp') {
        await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_AUTH_FAILED' });
        return;
      }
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
    } else {
      await recordOutcome({ outcome: 'failed', errorCode: 'MAILBOX_PROVIDER_UNSUPPORTED' });
      return;
    }

    await recordOutcome({
      outcome: 'sent',
      providerMessageId,
      providerThreadId,
      sentAt: new Date().toISOString(),
    });
  } catch (error) {
    const classified = classifySendError(error);
    await recordOutcome(classified);
  }
}

export async function runMailRevokeJob(deps: MailRevokeWorkerDeps, job: MailRevokeJob): Promise<void> {
  await deps.runtime.execute(
    'mail.mailbox.revoke_for_member',
    { userId: job.userId },
    { actor: SYSTEM_REVOKE_ACTOR, orgId: job.orgId },
  );
}
